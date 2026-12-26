// 지식 후보를 적고, 묶고, 승인받은 만큼만 보내고, 회신을 읽는 조건(lib/records/knowledge.ts)을 본다.
// 정상 흐름은 knowledge-bundle.spec.ts 와 knowledge-send.spec.ts 가 본다. 여기서는 승인하지 않은 내용을 보내거나, 같은 후보를 다시 보내거나, 후보를 잃는 경우를 막는 조건을 본다.
// 임시 저장소의 .orch 를 쓰고 카드 확인, 받는 메인 찾기, 요청 보내기, 회신 조회, 겹침 검색은 가짜 함수로 바꾼다.
// 프로세스를 띄우지 않고 시계는 NOW 에 멈춘다. 저장소는 `.git` 폴더 하나이고 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test as nodeTest } from "node:test"
import { inProcess, type InProcessOptions } from "../../../tests/helpers/in-process.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { applyAdd, applyPress, latest, stateReason } from "../../core/approvals.ts"
import type { Approval } from "../../core/approvals.schema.ts"
import { docPath, parseDoc, PUBLIC_LAYER, renderDoc, sha256 } from "../../core/knowledge-public.ts"
import { readApprovals, updateApprovals } from "../board/approvals.ts"
import { callCaptured } from "../coordinator/captured-call.ts"
import { parse as parseFeedback } from "./feedback.ts"
import {
  addCandidate,
  type AddInput,
  bundleStep,
  type BundleOptions,
  type CardCheck,
  configuredLayers,
  type Deliver,
  type ReplyQuery,
  sendBundle,
  type SendOptions,
  setStatus,
  syncReplies,
} from "./knowledge.ts"
import { readKnowledgeState } from "./knowledge-due.ts"
import type { PublicFile } from "./knowledge-public-read.ts"
import type { KnowledgeDay } from "./knowledge-state.schema.ts"
import { writeState } from "./knowledge-state.ts"

const DAY = "2026-12-12"
const NOW = new Date(`${DAY}T01:00:00Z`)
const NEXT = new Date("2026-12-13T01:00:00Z")
const RUN = "run-a"
let sandbox: string
let repo: string
let context: string

// 카드 확인의 기본 함수는 captured-call.ts 가 가로챈 stdout 을 읽는다. inProcess 안에서 처음 설치되면 함께 되돌려지므로 먼저 한 번 설치한다
callCaptured(() => 0, { timeoutMs: 1_000 })

function test(name: string, body: () => void | Promise<void>, opts: InProcessOptions = {}) {
  nodeTest(name, async () => {
    let thrown: unknown
    const done = await inProcess(
      async () => {
        try {
          await body()
        } catch (error) {
          thrown = error
        }
        return 0
      },
      { runner: repoRunner, now: NOW.getTime(), passOutput: true, ...opts, env: { ORCH_DIR: undefined, ...opts.env } },
    )
    if (thrown) throw thrown
    assert.deepEqual(done.spawned, [], "저장소 위치를 묻는 git 말고는 부르지 않는다")
  })
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "knowledge-conditions-")))
  repo = join(sandbox, "repo")
  context = join(sandbox, "context-docs")
  for (const dir of [repo, context]) mkdirSync(join(dir, ".git"), { recursive: true })
  config({ repo: context })
})
afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

function config(knowledge: Record<string, unknown>) {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge }))
}

function put(topic: string, more: Partial<AddInput> = {}) {
  const kind = more.repoDoc ? "저장소 문서" : more.fix ? "기존 쪽 고침" : "새 사실"
  return addCandidate(repo, { layer: "team", topic, fact: `${topic} 사실`, source: "실측 가짜 명령", kind, from: "코디네이터", ...more })
}

const add = (topic: string, more: Partial<AddInput> = {}) => put(topic, more).id

const fileOf = (id: string) => join(repo, ".orch/knowledge", `${id}.md`)
const text = (id: string) => readFileSync(fileOf(id), "utf8")
const status = (id: string) => /^상태: (.*)$/m.exec(text(id))?.[1] ?? ""

const ids = () =>
  readdirSync(join(repo, ".orch/knowledge"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -3))

// 글이 든 후보의 id
const withText = (fact: string) => ids().filter((id) => text(id).includes(fact))
const days = () => readKnowledgeState(repo).days
const bundled = (key = DAY) => Object.keys(days()[key]?.candidates ?? {}).sort()
const bundleText = (key = DAY) => readFileSync(join(repo, `.orch/previews/knowledge-${key}/bundle.md`), "utf8")

function changeDay(key: string, change: (day: KnowledgeDay) => void) {
  const state = readKnowledgeState(repo)
  change(state.days[key])
  writeState(repo, state)
}

function bundle(opts: Omit<BundleOptions, "out" | "warn"> = {}) {
  const lines: string[] = []
  const code = bundleStep(repo, { now: NOW, mode: "explicit", ...opts, out: (line) => lines.push(line), warn: () => {} })
  return { code, lines }
}

const setState = (id: string, version: number, state: Approval["state"]) =>
  updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => (entry.id === id && entry.version === version ? { ...entry, state } : entry)) }, result: null }))

// 보드 창에서 버튼을 누른 것과 같은 기록을 남긴다
const press = (id: string, version: number, action: "approve" | "decline") =>
  updateApprovals(repo, (file, now) => {
    const next = applyPress(file, { id, version, action, origin: "person", terminal: "term_person", nonce: "n", note: null }, now)
    assert.ok("entry" in next)
    return { file: next.file, result: null }
  })

// 보드 등록이 하는 일이다. 지금 묶음의 확인본을 카드 버전에 묶는다
function card(key = DAY, state: Approval["state"] = "open", bind = true): number {
  const id = `knowledge-${key}`
  const path = join(sandbox, `${key}-${readApprovals(repo).seq}.html`)
  writeFileSync(path, path)
  const preview = { path, sha256: sha256(path) }
  const input = { id, title: id, kind: "post" as const, run: "r", terminal: null, preview, item: null, step: null, then: null, real: null, command: null, links: [], replace: true }
  const version = updateApprovals(repo, (file, now) => {
    const added = applyAdd(file, input, now)
    assert.ok("entry" in added)
    return { file: added.file, result: added.entry.version }
  })
  if (bind) changeDay(key, (day) => (day.bindings = { ...day.bindings, [version]: { sha256: preview.sha256, snapshot: day.snapshot! } }))
  if (state === "declined") press(id, version, "decline")
  else if (state !== "open") setState(id, version, state)
  return version
}

// board approval check 처럼 누른 카드만 받고, 엿보기가 아니면 승인을 쓴다
const checkCard: CardCheck = (id, version, peek) => {
  const entry = latest(readApprovals(repo), id)
  const reason = entry?.version === version ? stateReason(entry) : "버전이 다름"
  if (reason) return { ok: false, reason }
  if (!peek) setState(id, version, "used")
  return { ok: true }
}

const selfMain = () => ({ kind: "main" as const, run: RUN, terminal: "self", alive: [] })
const otherMain = () => ({ kind: "main" as const, run: "receiving-run", terminal: "receiving", alive: [] })
const noMain = () => ({ kind: "none" as const, stale: [] })
const lost: Deliver = () => ({ number: null, error: "수신 불가" })

type Sent = Parameters<Deliver>[0] & { body: string }
type Ask = Partial<Omit<SendOptions, "deps">> & { key?: string; deps?: SendOptions["deps"] }

async function send(version: number | undefined, { key = DAY, deps, ...more }: Ask = {}) {
  const lines: string[] = []
  const delivered: Sent[] = []
  const deliver: Deliver = (q) => (delivered.push({ ...q, body: readFileSync(q.bodyFile, "utf8") }), { number: 12, error: null })
  const code = await sendBundle(repo, {
    card: `knowledge-${key}`,
    version,
    run: RUN,
    ...more,
    out: (line) => lines.push(line),
    warn: () => {},
    deps: { contextDir: () => context, findMain: otherMain, checkCard, deliver, ...deps },
  })
  return { code, lines, delivered }
}

const SENT = ["KNOWLEDGE-SENT R12 1"]

const answer =
  (state: string, summary: string | null = null): ReplyQuery =>
  () => ({ ok: true, state, reason: null, summary })

describe("적기와 상태 바꾸기", () => {
  test("보내기를 다시 시도할 후보에 같은 주제의 사실이 오면 그 파일에 섞지 않고 새 후보로 적는다", async () => {
    const id = add("배포 절차")
    bundle()
    await send(card(DAY, "approved"), { deps: { deliver: lost } })
    const before = text(id)
    const next = put("배포 절차", { fact: "나중에 안 사실" })
    assert.equal(next.action, "added")
    assert.equal(text(id), before)
  })

  test("승인을 쓴 직후 끊긴 후보에 같은 주제의 사실이 와도 새 후보로 적는다", async () => {
    const id = add("배포 절차")
    bundle()
    const version = card(DAY, "used")
    changeDay(DAY, (day) => (day.pending = { version, binding: day.bindings![version] }))
    assert.equal(put("배포 절차", { fact: "나중에 안 사실" }).action, "added")
    assert.doesNotMatch(text(id), /나중에 안 사실/)
  })

  test("직접 처리해 넘긴 후보는 다시 뺌으로 바꾸지 못한다", async () => {
    const id = add("배포 절차")
    bundle()
    await send(card(), { chat: true, deps: { findMain: selfMain } })
    assert.equal(setStatus(repo, id, "넘김", "PR 1").ok, true)
    assert.equal(setStatus(repo, id, "뺌", "잘못 넘겼다").ok, false)
    assert.equal(status(id), "넘김: PR 1")
  })

  test("카드 확인본이 없는 묶음을 직접 처리하려다 빼면 뺀 사실이 새 후보로 되살아나지 않는다", async () => {
    const id = add("배포 절차")
    bundle()
    changeDay(DAY, (day) => delete day.snapshot)
    await send(undefined, { chat: true, deps: { findMain: selfMain } })
    assert.equal(setStatus(repo, id, "뺌", "필요 없다").ok, true)
    assert.deepEqual(ids(), [id])
    assert.match(text(id), /배포 절차 사실/)
  })

  test("직접 처리한 뒤 새 카드에 보인 사실은 처리하지 않았으므로 넘김으로 함께 닫지 않는다", async () => {
    const id = add("배포 절차")
    bundle()
    await send(card(), { chat: true, deps: { findMain: selfMain } })
    add("배포 절차", { fact: "둘째 사실" })
    bundle()
    card()
    assert.equal(setStatus(repo, id, "넘김", "PR 1").ok, true)
    const [left, ...rest] = withText("둘째 사실")
    assert.deepEqual(rest, [])
    assert.notEqual(left, id)
    assert.equal(status(left), "후보")
  })

  test("카드를 올린 뒤 다시 묶었어도 승인한 카드로 직접 처리한 본문에 없던 사실은 넘김으로 함께 닫지 않는다", async () => {
    const id = add("배포 절차")
    bundle()
    const version = card()
    add("배포 절차", { fact: "카드에 없던 사실" })
    bundle()
    setState(`knowledge-${DAY}`, version, "approved")
    await send(version, { deps: { findMain: selfMain } })
    assert.equal(setStatus(repo, id, "넘김", "PR 1").ok, true)
    const [left, ...rest] = withText("카드에 없던 사실")
    assert.deepEqual(rest, [])
    assert.notEqual(left, id)
    assert.equal(status(left), "후보")
  })

  test("이틀에 걸쳐 직접 처리할 본문을 만들었으면 마지막 본문에 든 사실까지 넘김으로 닫는다", async () => {
    const id = add("배포 절차")
    bundle()
    await send(card(), { chat: true, deps: { findMain: selfMain } })
    add("배포 절차", { fact: "둘째 사실" })
    bundle({ now: NEXT })
    await send(card("2026-12-13"), { key: "2026-12-13", chat: true, deps: { findMain: selfMain } })
    assert.equal(setStatus(repo, id, "넘김", "PR 1").ok, true)
    assert.deepEqual(withText("둘째 사실"), [id])
  })

  test("승인받은 카드가 없는 저장소 문서 후보를 넘겨도 사실이 새 후보로 되살아나지 않는다", () => {
    const id = add("문서 규칙", { repoDoc: "docs/x.md" })
    assert.equal(setStatus(repo, id, "넘김", "PR 1").ok, true)
    assert.deepEqual(ids(), [id])
    assert.match(text(id), /문서 규칙 사실/)
  })

  test("카드를 올린 뒤 다시 묶었어도 승인한 카드에 없던 저장소 문서 사실은 넘김으로 함께 닫지 않는다", () => {
    const id = add("문서 규칙", { repoDoc: "docs/x.md" })
    bundle()
    const version = card()
    add("문서 규칙", { repoDoc: "docs/x.md", fact: "카드에 없던 사실" })
    bundle()
    setState(`knowledge-${DAY}`, version, "approved")
    setStatus(repo, id, "넘김", "PR 1")
    const [left] = withText("카드에 없던 사실")
    assert.notEqual(left, id)
    assert.equal(status(left), "후보")
  })

  test("진행 표시가 깨져도 뺌과 저장소 문서의 넘김은 적는다", () => {
    const fact = add("배포 절차")
    const doc = add("문서 규칙", { repoDoc: "docs/x.md" })
    bundle()
    writeFileSync(join(repo, ".orch/state/knowledge.json"), "{")
    assert.equal(setStatus(repo, fact, "뺌", "필요 없다").ok, true)
    assert.equal(setStatus(repo, doc, "넘김", "PR 1").ok, true)
    assert.deepEqual([status(fact), status(doc)], ["뺌: 필요 없다", "넘김: PR 1"])
  })

  for (const [name, sources, want] of [
    ["모두 출처가 없으면 보류로", ["", ""], "보류"],
    ["하나라도 출처가 있으면 후보로", ["", "실측 가짜 명령"], "후보"],
  ] as const)
    test(`같은 날 승인 뒤 더해진 사실이 ${name} 떼어 내고, 보낸 후보를 덮어쓰지 않는다`, async () => {
      const id = add("배포 절차")
      bundle()
      const version = card(DAY, "approved")
      sources.forEach((source, at) => add("배포 절차", { fact: `더한 사실 ${at}`, source }))
      assert.deepEqual((await send(version)).lines, SENT)
      const [left, ...rest] = ids().filter((other) => other !== id)
      assert.deepEqual(rest, [])
      assert.equal(status(left), want)
      assert.match(text(left), /더한 사실 0[^]*더한 사실 1/)
      assert.match(text(id), /배포 절차 사실/)
      assert.match(status(id), /^보냄: R12 /)
    })

  test("같은 이유로 두 번 뺐을 때 만드는 개선 후보에 이유가 다른 후보는 적지 않는다", () => {
    const [other, first, second] = ["가", "나", "다"].map((topic) => add(topic))
    setStatus(repo, other, "뺌", "낡았다")
    setStatus(repo, first, "뺌", "도구 사용법이다")
    const done = setStatus(repo, second, "뺌", "도구 사용법이다")
    assert.ok(done.ok && done.criteria)
    const problem = parseFeedback(readFileSync(join(repo, ".orch/feedback", `${done.criteria}.md`), "utf8")).values["문제"] ?? ""
    assert.ok(problem.includes(first) && problem.includes(second), problem)
    assert.ok(!problem.includes(other), problem)
  })
})

describe("설정", () => {
  test("설정 파일이 깨져도 알리고 후보를 묶고, 보내지는 않고 설정 방법을 알린다", async () => {
    writeFileSync(join(repo, ".orch", "config.json"), "{")
    const warned: string[] = []
    assert.equal(
      configuredLayers(repo, (line) => warned.push(line)),
      null,
    )
    assert.match(warned.join("\n"), /층 값을 보지 않는다/)
    const id = add("배포 절차")
    assert.equal(bundle().code, 0)
    assert.deepEqual(bundled(), [id])
    const { code, lines, delivered } = await send(1)
    assert.equal(code, 0)
    assert.match(lines[0], /^KNOWLEDGE-NO-CONFIG /)
    assert.deepEqual(delivered, [])
  })

  test("층 목록에 문자열이 아닌 값이 섞이면 알리고 층을 검사하지 않으며, 이름 앞뒤 빈칸은 뗀다", () => {
    const warned: string[] = []
    config({ layers: ["team", 3] })
    assert.equal(
      configuredLayers(repo, (line) => warned.push(line)),
      null,
    )
    assert.equal(warned.length, 1)
    config({ layers: [" team ", "company"] })
    assert.deepEqual(configuredLayers(repo, assert.fail), ["team", "company"])
  })
})

describe("묶기", () => {
  const COMMIT = "c".repeat(40)
  const REMOTE = "https://github.com/o/fos-skills.git"
  const publicDoc = (key: string, topic: string, verified: string): PublicFile => {
    const body = renderDoc({ topic, verified, context: [`${topic} 은 Settings 에 있다`], evidence: ["https://example.com/docs 공식 문서"] })
    return { path: docPath(key), key, text: body, doc: parseDoc(body), verified }
  }
  const docs = (...files: PublicFile[]) => ({ publicDocs: () => ({ ok: true as const, commit: COMMIT, branch: "main", files }) })
  const found = (stdout: string) => ({ contextDir: () => context, search: () => ({ code: 0, stdout, timedOut: false }) })
  const fixes = () => ids().filter((id) => /^종류: 기존 쪽 고침$/m.test(text(id)))

  test("지난 날 카드를 닫을 때 다른 승인 카드와 보드를 함께 쓰는 다른 저장소의 카드는 닫지 않는다", () => {
    add("배포 절차")
    bundle({ mode: "morning" })
    const own = `knowledge-${DAY}`
    const others = ["deploy-prod", `knowledge-0123abcd-${DAY}`]
    card()
    for (const id of others)
      updateApprovals(repo, (file, now) => {
        const added = applyAdd(file, { id, title: id, kind: "post", run: "r", terminal: null, preview: null, item: null, step: null, then: null, real: null, command: null }, now)
        return { file: added.file, result: null }
      })
    bundle({ mode: "morning", now: NEXT })
    const stateOf = (id: string) => latest(readApprovals(repo), id)?.state
    assert.equal(stateOf(own), "cancelled")
    assert.deepEqual(others.map(stateOf), ["open", "open"])
  })

  test("같은 날 같은 주제의 후보가 있어도 오래된 공개 문서의 고침이 그 파일을 덮어쓰지 않는다", () => {
    config({ repo: context, public_remote: REMOTE })
    const id = add("Codex 설정", { layer: PUBLIC_LAYER, fact: "사용자가 적은 사실" })
    bundle({ mode: "morning", deps: docs(publicDoc("codex", "Codex 설정", "2025-01-01")) })
    assert.match(text(id), /사용자가 적은 사실/)
    assert.equal(fixes().length, 1)
  })

  test("오늘 넘긴 고침의 쪽이 아직 오래된 채로 다시 걸려도 넘긴 기록을 덮어쓰지 않는다", () => {
    config({ repo: context, search: ["find"] })
    add("배포 절차")
    const deps = found("team/deploy.md\t2024-01-01\n")
    bundle({ deps })
    const [first] = fixes()
    writeFileSync(fileOf(first), text(first).replace(/^상태: .*$/m, "상태: 넘김: PR 1"))
    bundle({ deps, rebuild: true })
    assert.equal(status(first), "넘김: PR 1")
    assert.equal(fixes().length, 2)
  })

  test("비밀값 꼴이나 사실 줄 구분자가 든 쪽은 오래됐어도 고침 후보로 적지 않는다", () => {
    config({ repo: context, search: ["find"] })
    add("배포 절차")
    bundle({ deps: found("team/someone@example.com.md\t2024-01-01\nteam/a | b.md\t2024-01-01\nteam/ok.md\t2024-01-01\n") })
    assert.deepEqual(
      fixes().map((id) => /^고칠 쪽: (.*)$/m.exec(text(id))?.[1]),
      ["team/ok.md"],
    )
  })

  test("오래된 공개 문서의 주제에 비밀값 꼴이나 구분자가 들었거나 공개 층을 쓰지 않으면 고침 후보로 적지 않는다", () => {
    const old = "2025-01-01"
    const deps = docs(publicDoc("a", "문의 someone@example.com", old), publicDoc("b", "가 | 나", old), publicDoc("c", "옛 설정", old))
    config({ repo: context, public_remote: REMOTE, layers: ["team"] })
    bundle({ mode: "morning", deps })
    assert.equal(existsSync(join(repo, ".orch/knowledge")) ? fixes().length : 0, 0)
    config({ repo: context, public_remote: REMOTE, layers: ["team", PUBLIC_LAYER] })
    bundle({ mode: "morning", deps })
    assert.deepEqual(
      fixes().map((id) => /^주제: (.*)$/m.exec(text(id))?.[1]),
      ["옛 설정"],
    )
  })

  test("직접 부른 묶기는 회신을 읽지 않고, 오래된 공개 문서의 고침도 만들지 않는다", async () => {
    add("배포 절차")
    bundle()
    await send(card(DAY, "approved"))
    config({ repo: context, public_remote: REMOTE })
    add("Codex 설정", { layer: PUBLIC_LAYER })
    bundle({ deps: { ...docs(publicDoc("old", "옛 설정", "2025-01-01")), query: () => assert.fail("회신은 아침 처리만 읽는다") } })
    assert.equal(bundled(`${DAY}-2`).length, 1)
    assert.deepEqual(fixes(), [])
  })

  test("공개 원격이 있어도 다른 층 후보는 맥락 문서에서, 공개 원격이 없으면 공개 층 후보도 맥락 문서에서 겹침을 찾는다", () => {
    const deps = { ...docs(publicDoc("deploy", "배포 절차", DAY)), ...found("team/deploy.md\t2026-12-01\n") }
    config({ repo: context, search: ["find"], public_remote: REMOTE })
    const id = add("배포 절차")
    bundle({ deps })
    assert.match(text(id), /^겹침: team\/deploy\.md$/m)
    config({ repo: context, search: ["find"] })
    const open = add("Codex 설정", { layer: PUBLIC_LAYER })
    bundle({ deps })
    assert.match(text(open), /^겹침: team\/deploy\.md$/m)
  })

  test("맥락 문서 저장소를 찾지 못해도 이유를 적고 후보를 묶는다", () => {
    config({ repo: "없는 저장소", search: ["find"] })
    const id = add("배포 절차")
    bundle({ deps: { contextDir: () => ({ error: "후보 둘" }), search: () => assert.fail("찾지 못한 곳에서 검색하지 않는다") } })
    assert.deepEqual(bundled(), [id])
    assert.match(text(id), /^겹침: 겹침 확인 못 함: 맥락 문서 저장소를 찾지 못했다\(후보 둘\)$/m)
  })

  test("맥락 문서 저장소 설정이 없으면 검색 명령이 있어도 저장소를 찾거나 검색하지 않고 후보를 묶는다", () => {
    config({ search: ["find"] })
    const id = add("배포 절차")
    bundle({ deps: { contextDir: () => assert.fail("설정하지 않은 저장소를 찾지 않는다"), search: () => assert.fail("검색하지 않는다") } })
    assert.deepEqual(bundled(), [id])
    assert.match(bundleText(), /- 겹침: 확인 안 함\(설정 없음\)/)
  })

  test("검색 한 번에는 설정한 시간과 묶음 전체에 남은 시간 가운데 짧은 쪽만 준다", () => {
    add("배포 절차")
    const given: number[] = []
    const search = (_argv: string[], _cwd: string, timeoutMs: number) => (given.push(timeoutMs), { code: 0, stdout: "", timedOut: false })
    config({ repo: context, search: ["find"], search_timeout_sec: 3 })
    bundle({ deps: { contextDir: () => context, search } })
    bundle({ rebuild: true, deps: { contextDir: () => context, search, searchBudgetMs: 1_000 } })
    assert.deepEqual(given, [3_000, 1_000])
  })

  test("종류를 모르는 후보 파일은 다른 후보와 함께 묶이지 않는다", () => {
    const id = add("배포 절차")
    writeFileSync(fileOf("2026-12-11-deadbeef"), "---\n종류: 모르는 종류\n층: team\n주제: 깨진 후보\n상태: 후보\n---\n- 2026-12-11 사실 | 출처: x | 적은 곳: 코디네이터\n")
    bundle()
    assert.deepEqual(bundled(), [id])
  })

  test("아직 누르지 않은 카드는 승인된 것으로 보지 않아 저장소 문서만 있어도 같은 카드를 갱신한다", () => {
    const id = add("문서 규칙", { repoDoc: "docs/x.md" })
    bundle()
    card()
    add("문서 규칙", { repoDoc: "docs/x.md", fact: "둘째 사실" })
    bundle()
    assert.deepEqual(Object.keys(days()), [DAY])
    assert.deepEqual(days()[DAY].candidates, { [id]: 2 })
  })

  test("같은 내용의 카드가 열려 있으면 다시 묶어도 새로 묻지 않고, 그 카드를 고쳐 달라고 했으면 다시 묶는다", () => {
    add("배포 절차")
    bundle()
    const version = card()
    assert.deepEqual(bundle(), { code: 0, lines: [] })
    setState(`knowledge-${DAY}`, version, "revise")
    assert.notDeepEqual(bundle().lines, [])
  })

  for (const [name, change] of [
    ["다시 묶은 내용을 아직 카드로 올리지 않았으면", () => add("배포 절차", { fact: "둘째 사실" })],
    ["카드에 보인 후보를 뺐으면", (id: string) => setStatus(repo, id, "뺌", "필요 없다")],
  ] as const)
    test(`${name} 카드가 열려 있어도 다시 묶은 결과를 알려 새 카드를 올리게 한다`, () => {
      const id = add("배포 절차")
      add("휴가 신청")
      bundle()
      card()
      change(id)
      assert.notDeepEqual(bundle().lines, [])
      assert.notDeepEqual(bundle().lines, [])
    })

  test("승인한 뒤 사실이 더해진 저장소 문서 후보를 빼면 다음 묶음이 그 사실을 되살리지 않는다", () => {
    const id = add("문서 규칙", { repoDoc: "docs/x.md" })
    bundle()
    card(DAY, "approved")
    add("문서 규칙", { repoDoc: "docs/x.md", fact: "둘째 사실" })
    setStatus(repo, id, "뺌", "필요 없다")
    const next = add("새 주제")
    bundle()
    assert.deepEqual(bundled(`${DAY}-2`), [next])
    assert.deepEqual(withText("둘째 사실"), [id])
  })

  for (const [name, more] of [
    ["새 문서 후보가", () => add("새 규칙", { repoDoc: "docs/y.md" })],
    ["승인한 문서 후보에 더해진 사실이", () => add("문서 규칙", { repoDoc: "docs/x.md", fact: "둘째 사실" })],
  ] as const)
    test(`채팅으로 승인한 뒤 다시 묶은 카드에 승인받지 않은 ${name} 남았으면 새 카드를 만들지 않고 그 카드로 묻는다`, async () => {
      const sent = add("배포 절차")
      add("문서 규칙", { repoDoc: "docs/x.md" })
      bundle()
      await send(card(), { chat: true, deps: { findMain: selfMain } })
      more()
      bundle()
      setStatus(repo, sent, "넘김", "PR 1")
      bundle()
      assert.deepEqual(Object.keys(days()), [DAY])
    })

  test("--rebuild 는 오늘 묶음이 없으면 새로 만들고, 모두 보냈으면 새 묶음을 만들지 않고 거절한다", async () => {
    const id = add("배포 절차")
    assert.equal(bundle({ rebuild: true }).code, 0)
    assert.deepEqual(bundled(), [id])
    await send(card(DAY, "approved"))
    add("새 주제")
    assert.deepEqual(bundle({ rebuild: true }), { code: 1, lines: [`KNOWLEDGE-REBUILD-REFUSED ${DAY}`] })
    assert.deepEqual(Object.keys(days()), [DAY])
  })

  // 묶음 날짜가 2026-12-12 이므로 2026-11-12 가 꼭 30일 전이다
  const OLD = "2026-11-01"
  const binding = (id: string) => ({ sha256: sha256("html"), snapshot: { hash: sha256("md"), candidates: { [id]: 1 } } })
  const approved = { card: `knowledge-${OLD}`, version: 1 }
  const delivery = (number: number | null) => ({ id: `knowledge-${OLD}-1`, number })
  for (const [name, keep, key, value, day] of [
    ["번호를 받지 못해 다시 보낼 묶음은 남긴다", true, OLD, "후보", { approved, delivery: delivery(null) }],
    ["번호를 받고 후보에 적기 전에 끊긴 묶음은 남긴다", true, OLD, "후보", { approved, delivery: delivery(12), applied: false }],
    ["꼭 30일 된 묶음은 남긴다", true, "2026-11-12", "뺌: x", {}],
    ["31일 된 묶음은 지운다", false, "2026-11-11", "뺌: x", {}],
    ["승인받지 않은 묶음은 지운다", false, OLD, "후보", {}],
    ["요청 없이 직접 처리한 묶음은 지운다", false, OLD, "넘김: PR 1", { approved, delivery: delivery(null), applied: true }],
    ["다른 묶음의 회신을 기다리는 후보만 있으면 지운다", false, OLD, "보냄: R13 2026-11-02", { approved, delivery: delivery(12), applied: true }],
  ] as const)
    test(`30일이 지난 기록을 지울 때 ${name}`, () => {
      const id = add("옛 주제")
      writeFileSync(fileOf(id), text(id).replace(/^상태: .*$/m, `상태: ${value}`))
      writeState(repo, { syncedOn: null, days: { [key]: { candidates: { [id]: 1 }, approved: null, delivery: null, run: RUN, ...day } } })
      add("새 주제")
      bundle()
      assert.equal(key in days(), keep)
    })

  test("승인을 쓴 직후 끊긴 묶음은 30일이 지나도 남겨 이어 보낼 수 있게 한다", () => {
    const id = add("옛 주제")
    writeState(repo, { syncedOn: null, days: { [OLD]: { candidates: { [id]: 1 }, approved: null, delivery: null, run: null, snapshot: binding(id).snapshot } } })
    const version = card(OLD, "used")
    changeDay(OLD, (day) => (day.pending = { version, binding: day.bindings![version] }))
    const next = add("새 주제")
    bundle()
    assert.ok(OLD in days())
    assert.deepEqual(bundled(), [next])
  })
})

describe("승인한 범위만 보내기", () => {
  test("카드를 올린 뒤 다시 묶었어도 승인한 버전에 보인 사실만 보내고 나머지는 새 후보로 남긴다", async () => {
    const id = add("배포 절차")
    bundle()
    const version = card()
    add("배포 절차", { fact: "카드에 없던 사실" })
    const late = add("카드에 없던 주제")
    bundle()
    setState(`knowledge-${DAY}`, version, "approved")
    const { lines, delivered } = await send(version)
    assert.deepEqual(lines, SENT)
    assert.doesNotMatch(delivered[0].body, /카드에 없던/)
    assert.equal(status(late), "후보")
    const [left] = withText("카드에 없던 사실")
    assert.notEqual(left, id)
    assert.equal(status(left), "후보")
  })

  test("승인한 카드에 없던 공개 층 후보가 다시 묶을 때 섞였어도 승인한 카드는 보낸다", async () => {
    add("배포 절차")
    bundle()
    const version = card()
    add("Codex 설정", { layer: PUBLIC_LAYER })
    bundle()
    setState(`knowledge-${DAY}`, version, "approved")
    assert.deepEqual((await send(version)).lines, SENT)
  })

  test("공개 전송 데이터에는 카드에 보인 사실만 담고 출처 없음은 빈 출처로, 고침은 고칠 쪽과 함께 담는다", async () => {
    const fix = docPath("codex")
    const id = add("Codex 설정", { layer: PUBLIC_LAYER, fix })
    add("Codex 설정", { layer: PUBLIC_LAYER, fix, fact: "출처 없는 사실", source: "" })
    bundle()
    const version = card(DAY, "approved")
    add("Codex 설정", { layer: PUBLIC_LAYER, fix, fact: "카드에 없던 사실" })
    const { delivered } = await send(version)
    assert.doesNotMatch(delivered[0].body, /카드에 없던 사실/)
    const [sent, ...rest] = days()[DAY].public!.candidates
    assert.deepEqual(rest, [])
    assert.equal(sent.id, id)
    assert.equal(sent.fix, fix)
    assert.deepEqual(
      sent.facts.map(({ fact, source }) => [fact, source]),
      [
        ["Codex 설정 사실", "실측 가짜 명령"],
        ["출처 없는 사실", ""],
      ],
    )
  })

  test("보낼 본문은 고침 후보에만 고칠 쪽을 적는다", async () => {
    add("배포 절차")
    add("배포 담당", { fix: "team/deploy.md" })
    bundle()
    const { delivered } = await send(card(DAY, "approved"))
    assert.match(delivered[0].body, /주제: 배포 담당\n겹침: .*\n고칠 쪽: team\/deploy\.md\n/)
    assert.match(delivered[0].body, /주제: 배포 절차\n겹침: .*\n고칠 쪽: \n/)
  })

  for (const state of ["declined", "revise", "cancelled"] as const)
    test(`${state} 상태로 닫힌 카드는 채팅 승인으로도 보내지 않는다`, async () => {
      add("배포 절차")
      bundle()
      const { code, lines, delivered } = await send(card(DAY, state), { chat: true })
      assert.deepEqual([code, delivered], [1, []])
      assert.match(lines[0], /^APPROVAL-REJECT /)
      assert.equal(days()[DAY].approved, null)
    })

  test("누른 승인을 쓴 직후 끊긴 묶음을 채팅 승인으로 바꿔 보내지 않는다", async () => {
    add("배포 절차")
    bundle()
    const version = card(DAY, "used")
    changeDay(DAY, (day) => (day.pending = { version, binding: day.bindings![version] }))
    const { code, delivered } = await send(version, { chat: true })
    assert.deepEqual([code, delivered], [1, []])
    assert.equal(days()[DAY].approved, null)
  })

  test("채팅으로 승인하기 전에 사용자가 본 미리보기가 바뀌었으면 보내지 않는다", async () => {
    add("배포 절차")
    bundle()
    const version = card()
    writeFileSync(latest(readApprovals(repo), `knowledge-${DAY}`)!.preview!.path, "바뀐 본문")
    const { lines, delivered } = await send(version, { chat: true })
    assert.deepEqual([lines, delivered], [["APPROVAL-REJECT 미리보기가 바뀌었다"], []])
  })

  for (const chat of [false, true])
    test(`확인본이 묶이지 않은 카드는 무엇을 승인했는지 알 수 없어 ${chat ? "채팅 승인으로도" : "승인했어도"} 보내지 않는다`, async () => {
      add("배포 절차")
      bundle()
      const { code, delivered } = await send(card(DAY, chat ? "open" : "approved", false), { chat })
      assert.deepEqual([code, delivered], [1, []])
    })

  test("카드 확인이 통과했다고 답해도 승인을 쓴 기록이 없으면 보내지 않는다", async () => {
    add("배포 절차")
    bundle()
    const { code, delivered } = await send(card(DAY, "approved"), { deps: { checkCard: () => ({ ok: true }) } })
    assert.deepEqual([code, delivered], [1, []])
    assert.equal(days()[DAY].approved, null)
  })

  test("승인한 뒤 후보를 모두 뺐으면 빈 요청을 보내거나 빈 본문을 만들지 않는다", async () => {
    const id = add("배포 절차")
    bundle()
    const version = card(DAY, "approved")
    setStatus(repo, id, "뺌", "필요 없다")
    for (const findMain of [selfMain, otherMain]) {
      const { code, lines, delivered } = await send(version, { deps: { findMain } })
      assert.deepEqual([code, delivered], [1, []])
      assert.match(lines[0], /^KNOWLEDGE-SEND-FAIL 보낼 후보가 없다/)
    }
  })

  test("만든 적 없는 묶음의 카드는 보내지 않고 1 로 끝난다", async () => {
    const { code, delivered } = await send(1)
    assert.deepEqual([code, delivered], [1, []])
  })

  test("채팅으로 승인해 보내면 열린 카드를 닫아 다시 누르지 못하게 한다", async () => {
    add("배포 절차")
    bundle()
    assert.deepEqual((await send(card(), { chat: true })).lines, SENT)
    const entry = latest(readApprovals(repo), `knowledge-${DAY}`)
    assert.deepEqual([entry?.state, entry?.reason], ["cancelled", "chat"])
  })
})

describe("보낼 수 없을 때 승인을 지키기", () => {
  async function refused(deps: SendOptions["deps"], line: RegExp, code: number) {
    add("배포 절차")
    bundle()
    const version = card(DAY, "approved")
    const done = await send(version, { deps })
    assert.equal(done.code, code)
    assert.match(done.lines[0], line)
    assert.equal(done.lines.length, 1, done.lines.join("\n"))
    assert.deepEqual(done.delivered, [])
    assert.equal(latest(readApprovals(repo), `knowledge-${DAY}`)?.state, "approved")
  }
  test("맥락 문서 저장소를 찾지 못하면 승인을 쓰지 않고 멈춘다", () => refused({ contextDir: () => ({ error: "후보 둘" }) }, /^KNOWLEDGE-SEND-FAIL .*후보 둘/, 1))
  test("받는 메인이 있는지 알 수 없으면 승인을 쓰거나 메인을 열자고 묻지 않고 멈춘다", () =>
    refused({ findMain: () => ({ kind: "unknown", error: "조회 실패" }) }, /^KNOWLEDGE-SEND-FAIL .*조회 실패/, 1))
  test("받는 저장소가 자기 저장소인데 메인이 없으면 승인을 쓰거나 메인을 열자고 묻지 않는다", () => refused({ contextDir: () => repo, findMain: noMain }, /^KNOWLEDGE-NO-MAIN /, 0))

  // 받는 메인을 열지 물을 때와 카드 확인의 기본 함수가 부르는 Orca 를 가짜로 답한다. signal 은 보드 창에서 누른 신호다
  let signal: object | null = null
  const reply = (result: object) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
  const orca: InProcessOptions = {
    env: { ORCA: "fake-orca", ORCA_TERMINAL_HANDLE: "term_sender" },
    runner(argv, opts, refuse) {
      if (argv[0] !== "fake-orca") return repoRunner(argv, opts, refuse)
      const action = argv.slice(1, 3).join(" ")
      if (action === "repo list") return reply({ repos: [] })
      if (action === "repo show") return reply({ repo: {} })
      if (action === "terminal list") return reply({ terminals: [] })
      if (action === "orchestration run-list") return reply({ runs: [] })
      if (action === "orchestration worker-list") return reply({ workers: [], scope: { source: "all" }, page: {} })
      if (action === "orchestration inbox") return reply({ messages: signal ? [signal] : [] })
      return refuse(argv, opts)
    },
  }
  const ASKED = /^KNOWLEDGE-NO-MAIN .*\nMAIN-OPEN-ASK /

  test(
    "받는 메인이 없어 열지 물을 때 기본 카드 확인은 승인을 보기만 하고 쓰지 않는다",
    async () => {
      add("배포 절차")
      bundle()
      const version = card()
      const id = `knowledge-${DAY}`
      press(id, version, "approve")
      signal = { from_handle: "term_person", payload: { source: "board-approval", action: "approve", id, version, nonce: "n" } }
      const { lines } = await send(version, { deps: { findMain: noMain, checkCard: undefined } })
      assert.match(lines.join("\n"), ASKED)
      assert.equal(latest(readApprovals(repo), id)?.state, "approved")
    },
    orca,
  )

  const never: CardCheck = () => assert.fail("카드를 다시 확인하지 않는다")
  test(
    "승인을 쓴 뒤 보내지 못한 묶음은 받는 메인이 사라져도 카드를 다시 확인하지 않고 메인을 열지 묻는다",
    async () => {
      add("배포 절차")
      bundle()
      const version = card(DAY, "approved")
      await send(version, { deps: { deliver: lost } })
      const { lines } = await send(version, { deps: { findMain: noMain, checkCard: never } })
      assert.match(lines.join("\n"), ASKED)
    },
    orca,
  )

  test(
    "승인을 쓴 직후 끊긴 묶음도 받는 메인이 없으면 카드를 다시 확인하지 않고 메인을 열지 묻는다",
    async () => {
      add("배포 절차")
      bundle()
      const version = card(DAY, "used")
      changeDay(DAY, (day) => (day.pending = { version, binding: day.bindings![version] }))
      const { lines } = await send(version, { deps: { findMain: noMain, checkCard: never } })
      assert.match(lines.join("\n"), ASKED)
    },
    orca,
  )

  test(
    "채팅 승인인데 받는 메인이 없으면 카드 확인 없이 묻고 이어 부를 명령에 --chat 을 남긴다. 버전이 다르면 묻지 않고 거절한다",
    async () => {
      add("배포 절차")
      bundle()
      const version = card()
      const deps = { findMain: noMain, checkCard: never }
      const asked = await send(version, { chat: true, deps })
      assert.match(asked.lines.find((line) => line.startsWith("MAIN-OPEN-WITH ")) ?? "", / --chat /)
      const wrong = await send(version + 1, { chat: true, deps })
      assert.equal(wrong.code, 1)
      assert.match(wrong.lines.join("\n"), /^APPROVAL-REJECT .*$/)
    },
    orca,
  )
})

describe("끊기거나 겹친 보내기", () => {
  test("카드 확인이 승인을 쓴 뒤 실패로 답해도 쓴 기록을 보고 이어 보낸다", async () => {
    add("배포 절차")
    bundle()
    const late: CardCheck = (...args) => (checkCard(...args), { ok: false, reason: "시간 한도를 넘겼다" })
    assert.deepEqual((await send(card(DAY, "approved"), { deps: { checkCard: late } })).lines, SENT)
  })

  test("누르기 전에 보내려다 거절된 카드도 채팅으로 승인하면 보낸다", async () => {
    add("배포 절차")
    bundle()
    const version = card()
    assert.deepEqual((await send(version)).lines, ["APPROVAL-REJECT 아직 누르지 않음"])
    assert.deepEqual((await send(version, { chat: true })).lines, SENT)
  })

  test("카드 승인을 확인하는 사이 같은 버전을 채팅 승인으로 또 보내지 않는다", async () => {
    add("배포 절차")
    bundle()
    const version = card()
    let inner: Awaited<ReturnType<typeof send>> | null = null
    const during: CardCheck = async (...args) => {
      inner = await send(version, { chat: true })
      return checkCard(...args)
    }
    await send(version, { deps: { checkCard: during } })
    assert.deepEqual([inner!.code, inner!.delivered], [1, []])
  })

  test("카드를 확인하는 사이 다른 세션이 같은 묶음을 보냈으면 다시 보내지 않는다", async () => {
    add("배포 절차")
    bundle()
    const version = card(DAY, "approved")
    let first: Awaited<ReturnType<typeof send>> | null = null
    const checked: CardCheck = async () => {
      first = await send(version)
      return { ok: true }
    }
    const outer = await send(version, { deps: { checkCard: checked } })
    assert.deepEqual(first!.lines, SENT)
    assert.deepEqual([outer.lines, outer.delivered], [["KNOWLEDGE-ALREADY-SENT R12"], []])
  })

  // 같은 후보가 든 두 날의 묶음이 모두 보내지 못하고 다시 보내기를 기다린다
  async function bothLost() {
    const both = add("배포 절차")
    bundle({ mode: "morning" })
    const one = card()
    const later = add("휴가 신청")
    bundle({ mode: "morning", now: NEXT })
    const two = card("2026-12-13", "approved")
    // 지난 날 카드는 다음 날 묶을 때 닫힌다. 그 전에 누른 카드로 되돌린다
    setState(`knowledge-${DAY}`, one, "approved")
    for (const [version, key] of [
      [one, DAY],
      [two, "2026-12-13"],
    ] as const)
      assert.equal((await send(version, { key, deps: { deliver: lost } })).code, 1)
    return { both, later, one, two }
  }

  test("두 묶음이 모두 다시 보내기를 기다려도 처음 담은 후보를 각자 보낸다", async () => {
    const { both, later, one, two } = await bothLost()
    const first = await send(one)
    const second = await send(two, { key: "2026-12-13" })
    assert.deepEqual([first.lines, second.lines], [SENT, SENT])
    assert.ok(first.delivered[0].body.includes(both) && !first.delivered[0].body.includes(later))
    assert.ok(second.delivered[0].body.includes(later) && !second.delivered[0].body.includes(both))
  })

  test("다시 보낼 묶음을 직접 전달로 바꾸면 본문에 없는 다른 묶음의 후보까지 보냄으로 적지 않는다", async () => {
    const { both, later, two } = await bothLost()
    assert.equal((await send(two, { key: "2026-12-13", direct: true })).code, 0)
    assert.match(status(later), /^보냄: 직접 /)
    assert.equal(status(both), "후보")
  })

  test("요청 번호를 후보에 적기 전에 끊긴 묶음의 후보를 다른 묶음으로 또 보내지 않는다", async () => {
    const id = add("배포 절차")
    bundle({ mode: "morning" })
    bundle({ mode: "morning", now: NEXT })
    const version = card("2026-12-13", "approved")
    changeDay(DAY, (day) => Object.assign(day, { approved: { card: `knowledge-${DAY}`, version: 1 }, delivery: { id: `knowledge-${DAY}-1`, number: 7 }, run: RUN, applied: false }))
    const { code, delivered } = await send(version, { key: "2026-12-13" })
    assert.deepEqual([code, delivered], [1, []])
    assert.equal(status(id), "후보")
  })

  test("요청을 보내는 사이 사용자가 뺀 후보는 보냄으로 되돌리지 않는다", async () => {
    const id = add("배포 절차")
    bundle()
    const deliver: Deliver = () => (setStatus(repo, id, "뺌", "필요 없다"), { number: 12, error: null })
    await send(card(DAY, "approved"), { deps: { deliver } })
    assert.equal(status(id), "뺌: 필요 없다")
  })

  for (const chat of [false, true])
    test(`${chat ? "채팅" : "카드"} 승인 뒤 보내지 못했으면 같은 버전으로만 다시 보낸다`, async () => {
      add("배포 절차")
      bundle()
      const version = card(DAY, chat ? "open" : "approved")
      assert.equal((await send(version, { chat, deps: { deliver: lost } })).code, 1)
      const other = await send(version + 1, { chat })
      assert.deepEqual([other.code, other.delivered], [1, []])
      assert.match(other.lines[0], /^APPROVAL-REJECT /)
      assert.deepEqual((await send(version, { chat })).lines, SENT)
    })

  for (const layer of ["team", PUBLIC_LAYER])
    test(`${layer} 층 묶음은 보내지 못한 뒤 설정의 저장소가 바뀌거나 지워져도 처음 정한 곳에서 메인을 찾아 다시 보낸다`, async () => {
      add("배포 절차", { layer })
      bundle()
      const version = card(DAY, "approved")
      await send(version, { deps: { deliver: lost } })
      const asked: string[] = []
      const contextDir = (to: string) => (asked.push(to), context)
      config({ repo: join(sandbox, "elsewhere") })
      await send(version, { deps: { contextDir, deliver: lost } })
      config({})
      const { lines, delivered } = await send(version, { deps: { contextDir } })
      assert.deepEqual(asked, [context, context])
      assert.deepEqual(lines, SENT)
      assert.equal(delivered[0].to, context)
    })

  test("앞서 보내려던 Run 이 받는 메인이면 다른 Run 에서 불러도 자기에게 보내지 않고 직접 처리할 본문을 만든다", async () => {
    add("배포 절차")
    bundle()
    const version = card(DAY, "approved")
    await send(version, { deps: { deliver: lost } })
    const { lines, delivered } = await send(version, { run: "run-b", deps: { findMain: selfMain } })
    assert.match(lines[0], /^KNOWLEDGE-SELF /)
    assert.deepEqual(delivered, [])
  })
})

describe("회신 읽기", () => {
  const sync = (query: ReplyQuery, to: string | null = context) => syncReplies(repo, { now: NEXT, to, query })
  async function sent(topic = "배포 절차") {
    const id = add(topic)
    bundle()
    assert.deepEqual((await send(card(DAY, "approved"))).lines, SENT)
    return id
  }

  test("사용자가 요청 번호를 적어 뺀 후보는 회신이 와도 상태를 바꾸지 않고, 기다리는 후보가 없으면 다시 묻지 않는다", async () => {
    const id = await sent()
    setStatus(repo, id, "뺌", "R12 와 겹친다")
    assert.deepEqual(sync(() => assert.fail("닫힌 후보의 회신을 묻지 않는다")).lines, [])
    assert.equal(status(id), "뺌: R12 와 겹친다")
  })

  test("회신을 조회하는 사이 사용자가 뺀 후보를 회신으로 덮어쓰지 않는다", async () => {
    const id = await sent()
    sync((q) => {
      setStatus(repo, id, "뺌", "필요 없다")
      return answer("done", `${id}\t넘김\tPR 9`)(q)
    })
    assert.equal(status(id), "뺌: 필요 없다")
  })

  test("설정의 저장소가 바뀌어도 일반 요청의 회신은 처음 보낸 곳에서 읽는다", async () => {
    await sent()
    const asked: string[] = []
    sync((q) => (asked.push(q.to), answer("accepted")(q)), join(sandbox, "elsewhere"))
    assert.deepEqual(asked, [context])
  })

  test("보낸 곳을 적지 않은 옛 묶음은 설정이 없으면 회신을 묻지 않고 기다린다", async () => {
    const id = await sent()
    changeDay(DAY, (day) => delete day.plain)
    sync(() => assert.fail("물을 곳이 없다"), null)
    assert.match(status(id), /^보냄: R12 /)
  })

  test("일반 요청의 미반영 줄은 뺌으로 닫지 않고 회신 꼴 다름으로 알린다", async () => {
    const id = await sent()
    assert.deepEqual(sync(answer("done", `${id}\t미반영\tPR 이 닫혔다`)).lines, ["KNOWLEDGE-REPLY-MISMATCH R12 1"])
    assert.match(status(id), /^보냄: R12 /)
  })

  for (const [name, query, shown] of [
    ["열린 요청", answer("held"), "held"],
    ["회신 꼴이 다른 요청", answer("done"), "done"],
    ["조회하지 못한 요청", () => ({ ok: false as const, error: "시간 초과" }), "조회 실패"],
  ] as const)
    test(`${name}은 다음 날 묶음의 회신 기다림에 요청 상태를 함께 보인다`, async () => {
      const id = await sent()
      add("새 주제")
      bundle({ mode: "morning", now: NEXT, deps: { query } })
      assert.match(bundleText("2026-12-13"), new RegExp(`- ${id} 배포 절차: 보냄: R12 ${DAY} \\(요청 상태 ${shown}\\)`))
    })
})
