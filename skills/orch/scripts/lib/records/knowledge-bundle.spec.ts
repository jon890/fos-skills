// 지식 후보의 아침 묶음 단계(lib/records/knowledge.ts 의 bundleStep)와 할 일 판정(lib/records/knowledge-due.ts 의 bundleDue), 오래된 쪽 고침 후보를 본다(스펙 REQ6~REQ8, REQ11).
// 임시 저장소의 .orch 를 쓰고, 겹침 검색은 가짜 맥락 폴더와 TSV 를 내는 가짜 검색 함수로 돈다. 실제 맥락 저장소는 읽지 않는다.
// 프로세스를 띄우지 않는다. 저장소는 `.git` 폴더 하나이고 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다.
// 테스트 본문은 in-process.ts 의 inProcess 안에서 돌아, 그 밖의 명령을 띄우려 하면 실패로 알린다.
// 설정한 검색 명령을 실제로 띄우는 일(knowledge.ts 의 runSearch, spawnSync)은 운영체제의 동작이라 보지 않고, 그 명령에 넘기는 인자와 폴더를 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test as nodeTest } from "node:test"
import { main as orch } from "../../../bin/orch.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { applyAdd, latest } from "../../core/approvals.ts"
import { readApprovals, updateApprovals } from "../board/approvals.ts"
import { addCandidate, bundleStep, type BundleDeps, setStatus } from "./knowledge.ts"
import { bundleDue, readKnowledgeState } from "./knowledge-due.ts"
import { bundleCardId } from "./knowledge-card.ts"
import { docPath, parseDoc, renderDoc } from "../../core/knowledge-public.ts"
import { check as checkReadability, isLong, shownBlocks } from "../../../../../export-only-skills/korean-check/scripts/check-readability.ts"
import { buildMatchers, loadTerms, rulesPath, scan as scanWords } from "../../../../../export-only-skills/korean-check/scripts/korean-style-check.ts"
import type { PublicFile, PublicRead } from "./knowledge-public-read.ts"

const NOW = new Date("2026-12-12T01:00:00Z") // 한국 시간 10:00, 묶음 날짜 2026-12-12
let sandbox: string
let repo: string
let context: string
const savedOrchDir = process.env.ORCH_DIR

// 테스트 본문을 같은 프로세스 실행 안에서 돌린다. 저장소 위치를 묻는 git 밖의 명령을 띄우려 하면 실패한다
async function inRepo(body: () => void | Promise<void>): Promise<void> {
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
    { runner: repoRunner, env: { ORCH_DIR: undefined } },
  )
  if (thrown) throw thrown
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.spawned, [], "저장소 위치를 묻는 git 말고는 부르지 않는다")
}

const test = (name: string, body: () => void | Promise<void>) => nodeTest(name, () => inRepo(body))

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "knowledge-bundle-")))
  repo = join(sandbox, "repo")
  context = join(sandbox, "context-docs")
  for (const dir of [repo, context]) {
    mkdirSync(join(dir, ".git"), { recursive: true })
  }
  delete process.env.ORCH_DIR
})
afterEach(() => {
  if (savedOrchDir === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = savedOrchDir
  rmSync(sandbox, { recursive: true, force: true })
})

function config(knowledge: Record<string, unknown>) {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge }))
}

function add(layer: string, topic: string, source = "실측 2026-12-12, 가짜 명령", more: { repoDoc?: string; date?: string } = {}) {
  const r = addCandidate(repo, {
    layer,
    topic,
    fact: `${topic} 사실`,
    source,
    kind: more.repoDoc ? "저장소 문서" : "새 사실",
    repoDoc: more.repoDoc,
    from: "코디네이터",
    date: more.date ?? "2026-12-11",
  })
  assert.notEqual(r.action, "dropped")
  return r.id
}

function bundle(deps: BundleDeps = {}, more: { rebuild?: boolean; now?: Date } = {}) {
  const lines: string[] = []
  const code = bundleStep(repo, { now: more.now ?? NOW, rebuild: more.rebuild, out: (l) => lines.push(l), warn: () => {}, deps })
  return { code, lines }
}

function addCard(id: string, at = repo) {
  updateApprovals(at, (file, now) => ({
    file: applyAdd(file, { id, title: id, kind: "post", run: "r1", terminal: null, preview: null, item: null, step: null, then: "보낸다", real: null, command: null, links: [] }, now).file as never,
    result: null,
  }))
}

const fakeSearch = (hits: Record<string, string>): BundleDeps => ({
  contextDir: () => context,
  search: (argv) => {
    const topic = argv[argv.length - 1]
    const out = hits[topic]
    if (out === "FAIL") return { code: 3, stdout: "", timedOut: false }
    if (out === "SLOW") return { code: null, stdout: "", timedOut: true }
    return { code: 0, stdout: out ?? "", timedOut: false }
  },
})

// 진입점 확인은 파일 앞쪽에 둔다(check-subcommand-tests.ts 가 테스트 파일의 호출을 센다)
describe("진입점", () => {
  nodeTest("orch knowledge bundle 은 knowledge-candidates.ts 에 같은 인자로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["knowledge", "bundle", "--rebuild"], start), repo)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["knowledge/knowledge-candidates.ts", ["bundle", "--rebuild"]]],
    )
  })
})

describe("묶음 본문과 겹침 검색", () => {
  test("후보마다 TSV 검색 결과의 층 경로가 겹침에, 빈 출력은 새 쪽, 실패와 시간 초과는 겹침 확인 못 함과 이유로 보이고 묶음은 만들어진다", () => {
    config({ repo: context, search: ["find"], layers: ["team", "company"] })
    const hit = add("team", "배포 절차")
    const fresh = add("company", "휴가 신청")
    const fail = add("team", "빌드 서버")
    const slow = add("team", "로그 보관")
    const { code, lines } = bundle(fakeSearch({ "배포 절차": "team/deploy.md\t2026-01-02\nteam/deploy.md\t-\n", "휴가 신청": "", "빌드 서버": "FAIL", "로그 보관": "SLOW" }))
    assert.equal(code, 0)
    const line = lines.find((l) => l.startsWith("KNOWLEDGE-BUNDLE "))
    assert.ok(line, lines.join("\n"))
    assert.match(line, /층별 company=1,team=3 새 쪽 1 겹침 1 확인 못 함 2 고침 0 보류 0 저장소 문서 0 회신 기다림 0 회신 형식 다름 0/)
    const body = readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8")
    assert.match(body, new RegExp(`#### ${hit} 배포 절차\\n\\n- 겹침: team/deploy.md\\n`))
    assert.match(body, new RegExp(`#### ${fresh} 휴가 신청\\n\\n- 겹침: 새 쪽`))
    assert.match(body, new RegExp(`#### ${fail} 빌드 서버\\n\\n- 겹침: 겹침 확인 못 함: 종료 코드 3`))
    assert.match(body, new RegExp(`#### ${slow} 로그 보관\\n\\n- 겹침: 겹침 확인 못 함: 시간 한도를 넘겼다`))
    assert.match(readFileSync(join(repo, ".orch/knowledge", `${hit}.md`), "utf8"), /^겹침: team\/deploy.md$/m)
  })

  test("비지 않았는데 층 경로 꼴이 아닌 검색 출력은 겹침 확인 못 함이다", () => {
    config({ repo: context, search: ["find"] })
    add("team", "배포 절차")
    bundle(fakeSearch({ "배포 절차": '{"results": []}\n' }))
    assert.match(readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8"), /겹침 확인 못 함: 출력 형식이 다르다/)
  })

  test("도구가 묶음에 넣는 글은 표기 검사를 통과하고, 찾은 쪽이 많아도 한 줄이 문단 길이를 넘지 않는다", () => {
    config({ repo: context, search: ["find"], layers: ["team", "company"] })
    const id = add("team", "배포 절차")
    for (const topic of ["휴가 신청", "빌드 서버", "로그 보관", "장비 신청"]) add("team", topic)
    add("team", "설치 문서", undefined, { repoDoc: "docs/setup.md" })
    const many = Array.from({ length: 12 }, (_, n) => `team/deploy/service-number-${n + 1}/release-guide.md`)
    bundle(fakeSearch({ "배포 절차": many.map((one) => `${one}\t2026-12-01\n`).join(""), "빌드 서버": "FAIL", "로그 보관": "SLOW", "장비 신청": '{"results": []}\n' }))

    const file = join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md")
    const body = readFileSync(file, "utf8")
    assert.ok(body.includes(`#### ${id} 배포 절차\n\n- 겹침: 12곳\n${many.map((one) => `  - ${one}\n`).join("")}`), body)
    assert.deepEqual(scanWords(file, buildMatchers(loadTerms(rulesPath())))[0], [], "금지어")
    assert.deepEqual(checkReadability(file), [], "읽기 검사")
    assert.deepEqual(shownBlocks(body.split("\n")).filter(isLong), [], "긴 문단")
  })

  test("묶음 전체 검색 시간 한도를 넘기면 남은 후보는 겹침 확인 못 함: 검색 시간 한도다", () => {
    config({ repo: context, search: ["find"] })
    add("team", "가")
    add("team", "나")
    const deps = { ...fakeSearch({}), searchBudgetMs: 0 }
    bundle(deps)
    const body = readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8")
    assert.equal(body.match(/겹침 확인 못 함: 검색 시간 한도/g)?.length, 2)
  })

  test("설정한 검색 명령에 주제를 맨 뒤 인자로 붙여 맥락 저장소 주 checkout 에서 부르고 TSV 를 읽는다", () => {
    config({ repo: context, search: ["node", "find.mjs", "--tsv"] })
    const id = add("team", "배포 절차")
    const calls: Array<{ argv: string[]; cwd: string }> = []
    // 맥락 폴더는 기본 찾기(설정 knowledge.repo 의 경로)로 둔다
    bundle({ search: (argv, cwd) => (calls.push({ argv, cwd }), { code: 0, stdout: "team/a.md\t2026-01-01\n", timedOut: false }) })
    assert.deepEqual(calls, [{ argv: ["node", "find.mjs", "--tsv", "배포 절차"], cwd: context }])
    assert.match(readFileSync(join(repo, ".orch/knowledge", `${id}.md`), "utf8"), /^겹침: team\/a.md$/m)
  })

  test("설정이 없으면 검색하지 않고 본문 첫 안내와 알림 줄에 설정 없음을 붙인다", () => {
    add("team", "배포 절차")
    const { code, lines } = bundle({ search: () => assert.fail("검색하면 안 된다") })
    assert.equal(code, 0)
    assert.match(lines.find((l) => l.startsWith("KNOWLEDGE-BUNDLE")) ?? "", /맥락 문서 저장소 설정이 없다/)
    assert.match(readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8"), /^# 지식 묶음 2026-12-12\n\n맥락 문서 저장소 설정이 없다/)
  })

  test("저장소 문서 후보는 검색하지 않고 이 저장소 문서 고침 절에만 보인다", () => {
    config({ repo: context, search: ["find"] })
    const doc = add("team", "문서 규칙", "실측", { repoDoc: "docs/x.md" })
    const searched: string[] = []
    const { lines } = bundle({ contextDir: () => context, search: (argv) => (searched.push(argv[argv.length - 1]), { code: 0, stdout: "", timedOut: false }) })
    assert.deepEqual(searched, [])
    const body = readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8")
    assert.match(body, new RegExp(`## 이 저장소 문서 고침\\n\\n#### ${doc} 문서 규칙\\n\\n- 원본 문서: docs/x.md`))
    assert.match(body, /## 새 사실\n\n- 없음/)
    assert.match(lines.join("\n"), /저장소 문서 1/)
  })

  test("넘긴 주제의 새 후보는 겹침 앞에 이전 후보와 그 상태가 보인다", () => {
    config({ repo: context, search: ["find"] })
    const first = add("team", "배포 절차")
    setStatus(repo, first, "뺌", "x")
    // 뺀 후보는 다시 적지 않으므로 보냄 상태를 직접 만든다
    const file = join(repo, ".orch/knowledge", `${first}.md`)
    writeFileSync(file, readFileSync(file, "utf8").replace(/^상태: .*$/m, "상태: 넘김: https://example.invalid/pr/1"))
    const second = add("team", "배포 절차", "실측", { date: "2026-12-12" })
    bundle(fakeSearch({}))
    assert.match(
      readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8"),
      new RegExp(`#### ${second} 배포 절차\\n\\n- 겹침: 이전 후보 ${first} 넘김: https://example.invalid/pr/1; 새 쪽`),
    )
  })
})

describe("하루 한 번", () => {
  test("넘길 후보가 없거나 보류만 있으면 아무것도 쓰거나 내지 않는다", () => {
    assert.deepEqual(bundle(), { code: 0, lines: [] })
    add("team", "출처 없는 사실", "")
    assert.deepEqual(bundle(), { code: 0, lines: [] })
    assert.equal(existsSync(join(repo, ".orch/state/knowledge.json")), false)
    assert.equal(bundleDue(repo, NOW), false)
  })

  test("종류 칸을 모르는 후보 파일은 묶지 않고 할 일로도 세지 않는다", () => {
    mkdirSync(join(repo, ".orch/knowledge"), { recursive: true })
    writeFileSync(join(repo, ".orch/knowledge/2026-12-11-deadbeef.md"), "---\n종류: 모르는 종류\n층: team\n주제: 깨진 후보\n상태: 후보\n---\n- 2026-12-11 사실 | 출처: x | 적은 곳: 코디네이터\n")
    assert.equal(bundleDue(repo, NOW), false)
    assert.deepEqual(bundle(), { code: 0, lines: [] })
  })

  test("주제 칸이 빠진 후보 파일은 묶지 못하므로 할 일로도 세지 않는다", () => {
    mkdirSync(join(repo, ".orch/knowledge"), { recursive: true })
    writeFileSync(join(repo, ".orch/knowledge/2026-12-11-deadbeef.md"), "---\n종류: 새 사실\n층: team\n상태: 후보\n---\n- 2026-12-11 사실 | 출처: x | 적은 곳: 코디네이터\n")
    assert.deepEqual(bundle(), { code: 0, lines: [] })
    assert.equal(bundleDue(repo, NOW), false)
  })

  test("카드를 올리기 전 두 번째 실행은 본문과 알림을 다시 내고, 카드를 올린 뒤에는 KNOWLEDGE-BUNDLED 만 낸다", () => {
    add("team", "배포 절차")
    assert.equal(bundleDue(repo, NOW), true)
    assert.equal(bundle().lines.filter((l) => l.startsWith("KNOWLEDGE-BUNDLE ")).length, 1)
    assert.equal(bundleDue(repo, NOW), true)
    assert.equal(bundle().lines.filter((l) => l.startsWith("KNOWLEDGE-BUNDLE ")).length, 1)
    addCard("knowledge-2026-12-12")
    assert.equal(bundleDue(repo, NOW), false)
    assert.deepEqual(bundle().lines, ["KNOWLEDGE-BUNDLED 2026-12-12"])
  })

  test("finish.board 가 다른 루트의 보드를 가리키면 그 루트에 올린 카드로 할 일 판정을 끝내고 카드 id 에 저장소 구분이 붙는다", () => {
    const boardRoot = join(sandbox, "board-root")
    mkdirSync(join(boardRoot, ".git"), { recursive: true })
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board: join(boardRoot, ".orch/board.json") } }))
    add("team", "배포 절차")
    const line = bundle().lines.find((l) => l.startsWith("KNOWLEDGE-BUNDLE "))!
    const card = bundleCardId(repo, "2026-12-12")
    assert.match(card, /^knowledge-[0-9a-f]{8}-2026-12-12$/)
    assert.ok(line.endsWith(` 카드 ${card}`), line)
    assert.equal(bundleDue(repo, NOW), true)
    addCard(card)
    assert.equal(existsSync(join(boardRoot, ".orch/state/approvals.json")), true)
    assert.equal(bundleDue(repo, NOW), false)
    assert.deepEqual(bundle().lines, ["KNOWLEDGE-BUNDLED 2026-12-12"])
  })

  test("같은 보드를 쓰는 저장소 둘이 같은 날 각자 묶음을 만들면 서로 다른 카드로 올라가 각자 자기 카드만 본다", () => {
    const boardRoot = join(sandbox, "board-root")
    const other = join(sandbox, "repo-b")
    mkdirSync(join(boardRoot, ".git"), { recursive: true })
    mkdirSync(join(other, ".git"), { recursive: true })
    for (const dir of [repo, other]) {
      mkdirSync(join(dir, ".orch"), { recursive: true })
      writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify({ finish: { board: join(boardRoot, ".orch/board.json") } }))
    }
    add("team", "배포 절차")
    addCandidate(other, { layer: "team", topic: "로그 위치", fact: "로그 위치 사실", source: "실측 2026-12-12, 가짜 명령", kind: "새 사실", from: "코디네이터", date: "2026-12-11" })
    const cardA = bundleCardId(repo, "2026-12-12")
    const cardB = bundleCardId(other, "2026-12-12")
    assert.notEqual(cardA, cardB)
    assert.equal(bundleStep(other, { now: NOW, out: () => {}, warn: () => {}, deps: {} }), 0)
    addCard(cardB, other)
    // 상대 저장소의 카드가 같은 승인 파일에 있어도 이 저장소는 자기 묶음을 만들고 카드를 올린다
    assert.equal(bundleDue(repo, NOW), true)
    assert.ok(bundle().lines.some((l) => l.startsWith("KNOWLEDGE-BUNDLE ")))
    addCard(cardA)
    assert.equal(bundleDue(repo, NOW), false)
    assert.equal(bundleDue(other, NOW), false)
    const ids = JSON.parse(readFileSync(join(boardRoot, ".orch/state/approvals.json"), "utf8")).entries.map((e: { id: string }) => e.id)
    assert.deepEqual(ids.sort(), [cardA, cardB].sort())
  })

  test("승인 파일이 저장소 자신의 루트에 있으면 카드 id 는 knowledge-<묶음 키> 그대로고 KNOWLEDGE-BUNDLE 줄에 카드 id 를 덧붙이지 않는다", () => {
    add("team", "배포 절차")
    assert.equal(bundleCardId(repo, "2026-12-12"), "knowledge-2026-12-12")
    const line = bundle().lines.find((l) => l.startsWith("KNOWLEDGE-BUNDLE "))!
    assert.doesNotMatch(line, / 카드 /)
  })

  test("후보가 모두 닫힌 날 다시 돌아도 두 번째 묶음을 만들지 않는다", () => {
    const id = add("team", "배포 절차")
    bundle()
    addCard("knowledge-2026-12-12")
    setStatus(repo, id, "뺌", "사용자가 뺐다")
    assert.deepEqual(bundle().lines, ["KNOWLEDGE-BUNDLED 2026-12-12"])
  })

  test("지난 날 묶음에서 정하지 않은 후보는 다음 날 묶음에 다시 들어가고 지난 날의 열린 카드는 replaced 로 닫힌다", () => {
    const id = add("team", "배포 절차")
    bundle()
    addCard("knowledge-2026-12-12")
    const next = new Date("2026-12-13T01:00:00Z")
    assert.equal(bundleDue(repo, next), true)
    const { lines } = bundle({}, { now: next })
    assert.ok(
      lines.some((l) => l.startsWith("KNOWLEDGE-BUNDLE 2026-12-13 ")),
      lines.join("\n"),
    )
    assert.deepEqual(Object.keys(readKnowledgeState(repo).days["2026-12-13"].candidates), [id])
    const card = latest(readApprovals(repo), "knowledge-2026-12-12")
    assert.equal(card?.state, "cancelled")
    assert.equal(card?.reason, "replaced")
  })

  test("한국 시간 06시 전 실행은 전날 묶음, 06시 뒤 실행은 그날 묶음이다", () => {
    add("team", "배포 절차")
    const early = bundle({}, { now: new Date("2026-12-11T20:59:00Z") })
    assert.ok(early.lines[0].startsWith("KNOWLEDGE-BUNDLE 2026-12-11 "), early.lines.join("\n"))
    const late = bundle({}, { now: new Date("2026-12-11T21:00:00Z") })
    assert.ok(late.lines[0].startsWith("KNOWLEDGE-BUNDLE 2026-12-12 "), late.lines.join("\n"))
  })

  test("보내기 시작한 묶음은 제외하고 명시 호출끼리는 같은 추가 키를 사용한다", () => {
    const first = add("team", "아침 후보")
    bundle()
    const state = readKnowledgeState(repo)
    state.days["2026-12-12"].approved = { card: "knowledge-2026-12-12", version: 1 }
    writeFileSync(join(repo, ".orch/state/knowledge.json"), JSON.stringify(state))
    const second = add("team", "나중 후보")
    assert.deepEqual(bundle().lines, ["KNOWLEDGE-BUNDLED 2026-12-12"])
    for (let i = 0; i < 2; i++) {
      const lines: string[] = []
      assert.equal(bundleStep(repo, { now: NOW, mode: "explicit", out: (line) => lines.push(line) }), 0)
      assert.match(lines[0], /^KNOWLEDGE-BUNDLE 2026-12-12-2 /)
    }
    const days = readKnowledgeState(repo).days
    assert.deepEqual(Object.keys(days), ["2026-12-12", "2026-12-12-2"])
    assert.deepEqual(Object.keys(days["2026-12-12"].candidates), [first])
    assert.deepEqual(Object.keys(days["2026-12-12-2"].candidates), [second])
  })

  test("승인받고 보내지 않은 카드가 있으면 보내라고 알리고, 보내지 못한 채 승인만 쓰인 카드의 후보는 새 카드에 담는다", () => {
    const first = add("team", "아침 후보")
    bundle()
    addCard("knowledge-2026-12-12")
    const mark = (state: "approved" | "used") => updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => ({ ...entry, state })) }, result: null }))
    const explicit = () => {
      const lines: string[] = []
      assert.equal(bundleStep(repo, { now: NOW, mode: "explicit", out: (line) => lines.push(line), warn: () => {} }), 0)
      return lines
    }
    mark("approved")
    assert.deepEqual(explicit(), ["KNOWLEDGE-APPROVED knowledge-2026-12-12 1"])
    mark("used")
    assert.match(explicit()[0], /^KNOWLEDGE-BUNDLE 2026-12-12-2 /)
    assert.deepEqual(Object.keys(readKnowledgeState(repo).days["2026-12-12-2"].candidates), [first])
  })

  for (const status of ["넘김", "뺌"] as const)
    test(`승인한 카드의 후보가 모두 ${status} 으로 끝났으면 같은 날 새 후보를 새 카드에 담는다`, () => {
      const first = add("team", "아침 후보")
      bundle()
      addCard("knowledge-2026-12-12")
      updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => ({ ...entry, state: "approved" as const })) }, result: null }))
      const file = join(repo, ".orch/knowledge", `${first}.md`)
      writeFileSync(file, readFileSync(file, "utf8").replace(/^상태: .*$/m, `상태: ${status}: 직접 처리했다`))
      const second = add("team", "나중 후보")
      const lines: string[] = []
      assert.equal(bundleStep(repo, { now: NOW, mode: "explicit", out: (line) => lines.push(line), warn: () => {} }), 0)
      assert.match(lines[0], /^KNOWLEDGE-BUNDLE 2026-12-12-2 /)
      assert.deepEqual(Object.keys(readKnowledgeState(repo).days["2026-12-12-2"].candidates), [second])
    })

  test("승인한 카드에 저장소 문서 후보만 남았으면 그 후보를 다시 묶지 않고, 새 후보만 새 카드에 담는다", () => {
    add("team", "문서 규칙", "실측", { repoDoc: "docs/x.md" })
    bundle()
    addCard("knowledge-2026-12-12")
    updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => ({ ...entry, state: "approved" as const })) }, result: null }))
    const explicit = () => {
      const lines: string[] = []
      assert.equal(bundleStep(repo, { now: NOW, mode: "explicit", out: (line) => lines.push(line), warn: () => {} }), 0)
      return lines
    }
    assert.deepEqual(explicit(), [])
    // 승인 확인이 승인을 쓴 뒤에도 같다
    updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => ({ ...entry, state: "used" as const })) }, result: null }))
    assert.deepEqual(explicit(), [])
    assert.deepEqual(Object.keys(readKnowledgeState(repo).days), ["2026-12-12"])
    const second = add("team", "나중 후보")
    assert.match(explicit()[0], /^KNOWLEDGE-BUNDLE 2026-12-12-2 /)
    assert.deepEqual(Object.keys(readKnowledgeState(repo).days["2026-12-12-2"].candidates), [second])
  })

  const approveDocCard = () => {
    const id = add("team", "문서 규칙", "실측", { repoDoc: "docs/x.md" })
    bundle()
    addCard("knowledge-2026-12-12")
    updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => ({ ...entry, state: "approved" as const })) }, result: null }))
    add("team", "문서 규칙", "승인 뒤 실측", { repoDoc: "docs/x.md" })
    return id
  }
  const candidateText = (id: string) => readFileSync(join(repo, ".orch", "knowledge", `${id}.md`), "utf8")

  test("승인한 저장소 문서 후보에 사실이 더해지면 그 사실만 새 후보로 떼어 새 카드에 담는다", () => {
    const id = approveDocCard()
    const lines: string[] = []
    assert.equal(bundleStep(repo, { now: NOW, mode: "explicit", out: (line) => lines.push(line), warn: () => {} }), 0)
    assert.match(lines[0], /^KNOWLEDGE-BUNDLE 2026-12-12-2 /)
    const [extra, ...rest] = Object.keys(readKnowledgeState(repo).days["2026-12-12-2"].candidates)
    assert.deepEqual(rest, [])
    assert.notEqual(extra, id)
    assert.match(candidateText(extra), /승인 뒤 실측/)
    assert.doesNotMatch(candidateText(id), /승인 뒤 실측/)
  })

  test("승인한 저장소 문서 후보를 넘김으로 닫아도 승인 뒤 더해진 사실은 후보로 남는다", () => {
    const id = approveDocCard()
    assert.equal(setStatus(repo, id, "넘김", "PR").ok, true)
    assert.doesNotMatch(candidateText(id), /승인 뒤 실측/)
    const left = readdirSync(join(repo, ".orch", "knowledge")).filter(
      (name) => name.endsWith(".md") && name !== `${id}.md` && /승인 뒤 실측/.test(readFileSync(join(repo, ".orch", "knowledge", name), "utf8")),
    )
    assert.equal(left.length, 1)
    assert.match(candidateText(left[0].slice(0, -3)), /^상태: 후보$/m)
  })

  test("다음 날 카드에 보인 사실까지 빼면 새 후보로 되살아나지 않는다", () => {
    const id = approveDocCard()
    const next = new Date("2026-12-13T01:00:00Z")
    bundle({}, { now: next })
    addCard("knowledge-2026-12-13")
    assert.equal(setStatus(repo, id, "뺌", "필요 없다").ok, true)
    assert.deepEqual(bundle({}, { now: next, rebuild: true }).lines, [])
  })

  test("--rebuild 는 카드가 있어도 지금 후보로 다시 만들지만 승인을 받은 뒤에는 거절하고 전송 기록을 그대로 둔다", () => {
    add("team", "배포 절차")
    bundle()
    addCard("knowledge-2026-12-12")
    add("team", "새 주제", "실측", { date: "2026-12-12" })
    const again = bundle({}, { rebuild: true })
    assert.ok(again.lines.some((l) => l.startsWith("KNOWLEDGE-BUNDLE ")))
    assert.equal(Object.keys(readKnowledgeState(repo).days["2026-12-12"].candidates).length, 2)
    const file = join(repo, ".orch/state/knowledge.json")
    const state = JSON.parse(readFileSync(file, "utf8"))
    state.days["2026-12-12"].approved = { card: "knowledge-2026-12-12", version: 1 }
    state.days["2026-12-12"].delivery = { id: "knowledge-2026-12-12-1", number: 7 }
    writeFileSync(file, JSON.stringify(state))
    const refused = bundle({}, { rebuild: true })
    assert.equal(refused.code, 1)
    assert.deepEqual(refused.lines, ["KNOWLEDGE-REBUILD-REFUSED 2026-12-12"])
    assert.deepEqual(readKnowledgeState(repo).days["2026-12-12"].delivery, { id: "knowledge-2026-12-12-1", number: 7 })
  })
})

describe("오래된 쪽 고침 후보", () => {
  const body = () => readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8")
  const fixSection = () => body().split("## 기존 쪽 고침")[1].split("## 이 저장소 문서 고침")[0]
  const fixFiles = () =>
    readdirSync(join(repo, ".orch/knowledge"))
      .filter((n) => n.endsWith(".md"))
      .map((n) => readFileSync(join(repo, ".orch/knowledge", n), "utf8"))
      .filter((t) => /^종류: 기존 쪽 고침$/m.test(t))

  test("마지막 확인이 기준 날수보다 오래된 쪽만 고침 후보가 되고, 기준과 같은 날수와 날짜 모름 쪽은 되지 않는다", () => {
    config({ repo: context, search: ["find"] })
    add("team", "배포 절차")
    // 2026-12-12 기준 2025-12-11 은 366일 전, 2025-12-12 는 365일 전이다
    bundle(fakeSearch({ "배포 절차": "team/old.md\t2025-12-11\nteam/edge.md\t2025-12-12\nteam/unknown.md\t-\n" }))
    const fixes = fixFiles()
    assert.equal(fixes.length, 1)
    assert.match(fixes[0], /^고칠 쪽: team\/old\.md$/m)
    assert.match(fixes[0], /^층: team$/m)
    assert.match(fixes[0], /^상태: 후보$/m)
    assert.match(fixes[0], /마지막 확인 2025-12-11, 기준 365일 \| 출처: 실측 2026-12-12, team\/old\.md 의 검색 결과 \| 적은 곳: 묶음 단계/)
    const section = fixSection()
    assert.match(section, /- 고칠 쪽: team\/old\.md/)
    assert.match(section, /마지막 확인 2025-12-11, 기준 365일/)
    assert.doesNotMatch(section, /edge\.md|unknown\.md/)
    assert.match(body(), /고침 1 .* 날짜 모름 1/)
  })

  test("설정 stale_days 로 기준 날수를 바꾼다", () => {
    config({ repo: context, search: ["find"], stale_days: 30 })
    add("team", "배포 절차")
    const { lines } = bundle(fakeSearch({ "배포 절차": "team/deploy.md\t2026-11-01\n" }))
    assert.match(lines.join("\n"), /고침 1/)
    assert.match(fixFiles()[0], /기준 30일/)
  })

  test("여러 후보의 검색에 같은 쪽이 걸려도 고침 후보는 하나이고, 다음 묶음도 열린 고침이 있으면 다시 만들지 않는다", () => {
    config({ repo: context, search: ["find"] })
    add("team", "배포 절차")
    add("team", "배포 승인")
    const search = fakeSearch({ "배포 절차": "team/deploy.md\t2024-01-01\n", "배포 승인": "team/deploy.md\t2024-01-01\n", "team/deploy.md": "team/deploy.md\t2024-01-01\n" })
    bundle(search)
    assert.equal(fixFiles().length, 1)
    bundle(search, { rebuild: true })
    bundle(search, { now: new Date("2026-12-13T01:00:00Z") })
    assert.equal(fixFiles().length, 1)
  })

  test("자동 고침 후보를 뺀 뒤 --rebuild 는 같은 쪽의 고침을 다시 만들지 않는다", () => {
    config({ repo: context, search: ["find"] })
    add("team", "배포 절차")
    const search = fakeSearch({ "배포 절차": "team/deploy.md\t2024-01-01\n" })
    const first = bundle(search)
    assert.match(first.lines.join("\n"), /고침 1/)
    const id = readdirSync(join(repo, ".orch/knowledge")).find((n) => /^종류: 기존 쪽 고침$/m.test(readFileSync(join(repo, ".orch/knowledge", n), "utf8")))
    assert.ok(id)
    assert.equal(setStatus(repo, id.slice(0, -3), "뺌", "사용자가 뺐다").ok, true)
    const again = bundle(search, { rebuild: true })
    assert.match(again.lines.join("\n"), /고침 0/)
    assert.equal(fixFiles().length, 1)
    assert.doesNotMatch(fixSection(), /team\/deploy\.md/)
  })

  test("에이전트가 같은 쪽을 --fix 로 적어 두었으면 자동 고침 후보를 따로 만들지 않고, 적은 고침은 고침 절에 사실과 출처가 보인다", () => {
    config({ repo: context, search: ["find"] })
    const r = addCandidate(repo, {
      layer: "team",
      topic: "배포 담당",
      fact: "배포 승인은 운영 담당이 한다",
      source: "공지 링크",
      kind: "기존 쪽 고침",
      fix: "team/deploy.md",
      from: "코디네이터",
      date: "2026-12-11",
    })
    assert.equal(r.action, "added")
    bundle(fakeSearch({ "배포 담당": "team/deploy.md\t2024-01-01\n" }))
    assert.equal(fixFiles().length, 1)
    const section = fixSection()
    assert.match(section, /- 고칠 쪽: team\/deploy\.md/)
    assert.match(section, /배포 승인은 운영 담당이 한다 \| 출처: 공지 링크/)
  })

  test("설정 knowledge.layers 밖의 층 쪽은 고침 후보로 만들지 않는다", () => {
    config({ repo: context, search: ["find"], layers: ["team", "company"] })
    add("team", "배포 절차")
    bundle(fakeSearch({ "배포 절차": "personal/note.md\t2024-01-01\n" }))
    assert.equal(fixFiles().length, 0)
  })
})

describe("공개 지식 문서와 아침 묶음", () => {
  const body = () => readFileSync(join(repo, ".orch/previews/knowledge-2026-12-12/bundle.md"), "utf8")
  const COMMIT = "c".repeat(40)
  const file = (key: string, topic: string, verified: string | null): PublicFile => {
    const text = renderDoc({ topic, verified: verified ?? "모름", context: [`${topic} 은 Settings 에 있다`], evidence: ["https://example.com/docs 공식 문서"] })
    const doc = parseDoc(text)
    return { path: docPath(key), key, text, doc, verified }
  }
  const docs = (files: PublicFile[]): BundleDeps => ({ publicDocs: () => ({ ok: true, commit: COMMIT, branch: "main", files }) })
  const publicFixes = () =>
    readdirSync(join(repo, ".orch/knowledge"))
      .filter((n) => n.endsWith(".md"))
      .map((n) => readFileSync(join(repo, ".orch/knowledge", n), "utf8"))
      .filter((t) => /^종류: 기존 쪽 고침$/m.test(t) && /^층: 공개$/m.test(t))

  test("공개 층 후보의 겹침 칸에 공개 문서 경로와 마지막 확인 날짜를 보이고, 무결과와 조회 실패를 나눈다", () => {
    config({ repo: context, public_remote: "https://github.com/o/fos-skills.git" })
    add("공개", "Codex 리뷰 설정", "https://example.com/docs 공식 문서")
    add("공개", "배포 알림", "https://example.com/docs 공식 문서")
    bundle(docs([file("codex-리뷰-설정", "Codex 리뷰 설정", "2026-12-01"), file("기타", "기타", "2026-12-01")]))
    assert.match(body(), /- 겹침: docs\/knowledge\/public\/codex-리뷰-설정\.md 확인 2026-12-01/)
    assert.match(body(), new RegExp(`- 겹침: 공개 문서 없음\\(커밋 ${COMMIT.slice(0, 12)}\\)`))
    const failed: PublicRead = { ok: false, error: "원격 조회 실패: offline" }
    bundle({ publicDocs: () => failed }, { rebuild: true })
    assert.match(body(), /- 겹침: 공개 문서 조회 실패\(원격 조회 실패: offline\)/)
  })

  test("오늘 후보가 없어도 오래된 공개 문서는 다시 확인할 고침 후보로 묶고, 날짜 모름 문서는 세기만 한다", () => {
    config({ repo: context, public_remote: "https://github.com/o/fos-skills.git" })
    const { code, lines } = bundle(docs([file("old", "옛 설정", "2025-12-01"), file("fresh", "새 설정", "2026-12-01"), file("unknown", "모르는 설정", null)]))
    assert.equal(code, 0)
    const fixes = publicFixes()
    assert.equal(fixes.length, 1)
    assert.match(fixes[0], /^주제: 옛 설정$/m)
    assert.match(fixes[0], /^고칠 쪽: docs\/knowledge\/public\/old\.md$/m)
    assert.match(fixes[0], /마지막 확인 2025-12-01, 기준 365일 \| 출처: 실측 2026-12-12, docs\/knowledge\/public\/old\.md 의 공개 문서/)
    assert.match(body(), /- 겹침: docs\/knowledge\/public\/old\.md 확인 2025-12-01/)
    assert.match(lines.join("\n"), /^KNOWLEDGE-BUNDLE 2026-12-12 /m)
    assert.match(body(), /고침 1 .* 날짜 모름 1/)
  })

  test("뺀 다시 확인 고침은 같은 확인 날짜로는 다시 만들지 않고, 문서를 다시 확인해 날짜가 바뀐 뒤 또 오래되면 만든다", () => {
    config({ repo: context, public_remote: "https://github.com/o/fos-skills.git" })
    bundle(docs([file("old", "옛 설정", "2025-12-01")]))
    const [fix] = readdirSync(join(repo, ".orch/knowledge")).filter((n) => n.endsWith(".md"))
    assert.equal(setStatus(repo, fix.replace(/\.md$/, ""), "뺌", "다음에 확인한다").ok, true)
    bundle(docs([file("old", "옛 설정", "2025-12-01")]), { rebuild: true })
    assert.equal(publicFixes().filter((t) => /^상태: 후보$/m.test(t)).length, 0)
    bundle(docs([file("old", "옛 설정", "2025-12-05")]), { now: new Date("2026-12-13T01:00:00Z") })
    assert.equal(publicFixes().filter((t) => /^상태: 후보$/m.test(t)).length, 1)
  })

  test("다른 층 후보가 있는 날은 공개 문서의 다시 확인 고침을 만들지 않아 한 묶음에 섞지 않는다", () => {
    config({ repo: context, search: ["find"], public_remote: "https://github.com/o/fos-skills.git" })
    add("team", "배포 절차")
    bundle({ ...docs([file("old", "옛 설정", "2025-12-01")]), ...fakeSearch({ "배포 절차": "" }) })
    assert.equal(publicFixes().length, 0)
  })
})
