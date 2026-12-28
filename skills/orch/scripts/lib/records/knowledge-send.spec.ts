// 승인된 지식 묶음 보내기(lib/records/knowledge.ts 의 sendBundle)와 보낸 결과 읽기(syncReplies)를 본다(스펙 REQ9, REQ10).
// 임시 저장소의 .orch 를 쓰고 카드 확인, 받는 메인 확인, 요청 보내기, 회신 조회는 가짜 함수로 바꾼다. 실제 맥락 저장소로 보내지 않는다.
// 프로세스를 띄우지 않는다. 저장소는 `.git` 폴더 하나이고 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가, orca 저장소 목록은 runner 가 답한다.
// 테스트 본문은 in-process.ts 의 inProcess 안에서 돌아, 그 밖의 명령을 띄우려 하면 실패로 알린다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test as nodeTest } from "node:test"
import { main as orch } from "../../../bin/orch.ts"
import { freshReference, throughEntry } from "../../../tests/helpers/entry-start.ts"
import { addCandidate, bundleStep, type Deliver, type ReplyQuery, sendBundle, type SendDeps, type SendOptions, setStatus } from "./knowledge.ts"
import { nightDate } from "./night-log.ts"
import { bundleCardId } from "./knowledge-card.ts"
import { writeState } from "./knowledge-state.ts"
import { bundleDue, readKnowledgeState } from "./knowledge-due.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import type { InProcessOptions } from "../../../tests/helpers/in-process.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { main as knowledgeCandidates } from "../../knowledge/knowledge-candidates.ts"
import { callCaptured } from "../coordinator/captured-call.ts"
import { applyAdd, emptyFile } from "../../core/approvals.ts"
import { sha256 } from "../../core/knowledge-public.ts"
import { updateApprovals } from "../board/approvals.ts"

const NOW = new Date("2026-12-12T01:00:00Z")
const CARD = "knowledge-2026-12-12"
let sandbox: string
let repo: string
let context: string
const savedOrchDir = process.env.ORCH_DIR

// orca repo list 의 답. null 이면 orca 호출을 거절로 남긴다
let orcaRepos: unknown[] | null = null
let mainOpens: string[][]
let mainReady: boolean
const envelope = (result: object) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })

const runner: InProcessOptions["runner"] = (argv, opts, refuse) => {
  if (argv[0] === "orca" && orcaRepos) {
    if (argv[1] === "repo" && argv[2] === "list") return envelope({ repos: orcaRepos })
    if (argv[1] === "repo" && argv[2] === "show") return envelope({ repo: {} })
    if (argv[1] === "terminal" && argv[2] === "list") return envelope({ terminals: [{ handle: "target", connected: true, agentIdentity: mainReady ? "codex" : null }] })
    if (argv[1] === "orchestration" && argv[2] === "run-list") return envelope({ runs: [{ id: "main-new", coordinator_handle: "target" }] })
    if (argv[1] === "agent" && argv[2] === "launch") {
      mainOpens.push(argv)
      return envelope({ outcome: { kind: "terminal", handle: "target" } })
    }
  }
  return repoRunner(argv, opts, refuse)
}

// captured-call.ts 는 처음 부를 때 stdout 가로채기를 한 번 설치한다. inProcess 는 호출이 끝나면 stdout.write 를 호출 전 값으로 되돌리므로,
// inProcess 안에서 처음 설치되면 끝날 때 가로채기가 빠져 다음 기본 함수의 출력이 비어 보인다. 테스트 전에 한 번 설치해 둔다
callCaptured(() => 0, { timeoutMs: 1_000 })
const ENV = { ORCH_DIR: undefined, ORCA: undefined, ORCA_TERMINAL_HANDLE: undefined, ORCA_AGENT_PANE: undefined }

// 테스트 본문을 같은 프로세스 실행 안에서 돌린다. 저장소 위치를 묻는 git 과 orca 저장소 목록 말고는 띄우려 하면 실패한다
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
    // 기본 함수(orch-request, board-approval)는 lib/coordinator/captured-call.ts 가 stdout 을 가로채 결과로 읽는다.
    // inProcess 가 stdout 을 바꿔 두면 그 가로채기가 빠지므로 출력은 그대로 둔다. 본문은 out 함수로 줄을 받아 stdout 에 쓰지 않는다
    { runner, env: ENV, passOutput: true },
  )
  if (thrown) throw thrown
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(done.spawned, [], "알려 둔 명령 말고는 부르지 않는다")
}

const test = (name: string, body: () => void | Promise<void>) => nodeTest(name, () => inRepo(body))

beforeEach(() => {
  mainOpens = []
  mainReady = false
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "knowledge-send-")))
  repo = join(sandbox, "repo")
  context = join(sandbox, "context-docs")
  for (const dir of [repo, context]) {
    mkdirSync(join(dir, ".git"), { recursive: true })
  }
  delete process.env.ORCH_DIR
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { repo: context } }))
})
afterEach(() => {
  if (savedOrchDir === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = savedOrchDir
  rmSync(sandbox, { recursive: true, force: true })
})

function add(topic: string, more: { repoDoc?: string; fact?: string; source?: string } = {}) {
  const r = addCandidate(repo, {
    layer: "team",
    topic,
    fact: more.fact ?? `${topic} 사실`,
    source: more.source ?? "실측 2026-12-12, 가짜 명령",
    kind: more.repoDoc ? "저장소 문서" : "새 사실",
    repoDoc: more.repoDoc,
    from: "코디네이터",
    date: "2026-12-11",
  })
  return r.id
}

function bundle(query?: ReplyQuery, now = NOW) {
  const lines: string[] = []
  bundleStep(repo, { now, out: (l) => lines.push(l), warn: () => {}, deps: { query } })
  // 기존 카드가 저장한 날짜 전용 상태로 종전 전송 경로를 확인한다.
  const state = readKnowledgeState(repo)
  const day = state.days[nightDate(now)]
  if (day) {
    delete day.snapshot
    writeState(repo, state)
  }
  return lines
}

function status(id: string): string {
  return /^상태: (.*)$/m.exec(readFileSync(join(repo, ".orch/knowledge", `${id}.md`), "utf8"))?.[1] ?? ""
}

type Calls = { checks: number; delivers: Array<Parameters<Deliver>[0]>; cancels: string[] }

function deps(over: Partial<SendDeps> & { number?: number | null; error?: string | null } = {}): { deps: SendDeps; calls: Calls } {
  const calls: Calls = { checks: 0, delivers: [], cancels: [] }
  return {
    calls,
    deps: {
      contextDir: () => context,
      findMain: over.findMain ?? (() => ({ kind: "main", run: "receiving-run", terminal: "receiving-terminal", alive: [] })),
      checkCard: over.checkCard ?? (() => (calls.checks++, { ok: true })),
      cancelCard: (card) => calls.cancels.push(card),
      deliver: over.deliver ?? ((q) => (calls.delivers.push(q), { number: over.number === undefined ? 12 : over.number, error: over.error ?? null })),
      openMainClock: over.openMainClock,
    },
  }
}

async function send(d: SendDeps, more: Partial<Pick<SendOptions, "version" | "chat" | "direct" | "run" | "card" | "openMain" | "notMain">> = {}) {
  const lines: string[] = []
  const code = await sendBundle(repo, {
    card: more.card ?? CARD,
    version: more.chat ? undefined : (more.version ?? 3),
    chat: more.chat,
    direct: more.direct,
    openMain: more.openMain,
    notMain: more.notMain,
    run: more.run ?? "run-a",
    out: (l) => lines.push(l),
    warn: () => {},
    deps: d,
  })
  return { code, lines }
}

// 진입점 확인은 파일 앞쪽에 둔다(check-subcommand-tests.ts 가 테스트 파일의 호출을 센다)
describe("진입점", () => {
  nodeTest("orch knowledge send 가 열기 승인과 선택한 에이전트와 모델을 지식 명령에 전달한다", async () => {
    // 저장소에 .orch 가 있어 진입점이 설정 참고 파일 생성기를 띄우지 않게 지금 번들의 참고 파일을 둔다
    freshReference(join(repo, ".orch"))
    const args = ["send", "--card", CARD, "--version", "1", "--run", "r1", "--open-main", "열어 주세요", "--agent", "codex", "--model", "선택 모델"]
    const r = await throughEntry((start) => orch(["knowledge", ...args], start), repo)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["knowledge/knowledge-candidates.ts", args]],
    )
  })

  nodeTest("지식 명령은 빈 열기 답과 직접 전송에 붙은 열기 옵션을 거절한다", async () => {
    const args = ["send", "--repo", repo, "--card", CARD, "--version", "1", "--run", "r1"]
    for (const [flags, message] of [
      [["--open-main", ""], /사용자 답/],
      [["--direct", "--open-main", "열어 주세요"], /대화 중에 보내는 send/],
    ] as const) {
      const result = await inProcess(() => knowledgeCandidates([...args, ...flags]), { runner, env: ENV })
      assert.equal(result.code, 2, result.stderr)
      assert.match(result.stderr, message)
      assert.deepEqual(result.spawned, [])
    }
  })
})

describe("보내기", () => {
  test("요청 번호를 기록한 뒤 끊기면 요청을 만들지 않고 후보 상태를 마저 적는다", async () => {
    const id = add("중단 복구 후보")
    bundle()
    const state = readKnowledgeState(repo)
    const day = state.days["2026-12-12"]
    day.approved = { card: CARD, version: 3 }
    day.run = "run-a"
    day.delivery = { id: CARD + "-3", number: 12 }
    day.applied = false
    writeState(repo, state)
    const { deps: ports, calls } = deps()
    assert.deepEqual(await send(ports), { code: 0, lines: ["KNOWLEDGE-ALREADY-SENT R12"] })
    assert.match(status(id), /^보냄: R12 /)
    assert.equal(calls.checks, 0)
    assert.equal(calls.delivers.length, 0)
    assert.equal(readKnowledgeState(repo).days["2026-12-12"].applied, true)
  })

  test("전송 재시도를 기다리다가 뺀 주제에는 새 후보를 만들지 않는다", async () => {
    const topic = "다시 적지 않기로 한 주제"
    const id = add(topic)
    bundle()
    const { deps: ports } = deps({ number: null, error: "수신 불가" })
    assert.equal((await send(ports)).code, 1)
    assert.equal(setStatus(repo, id, "뺌", "추가 제출을 막는다").ok, true)
    const next = addCandidate(repo, { layer: "team", topic, fact: "같은 주제의 새 사실", source: "실측 2026-12-12 가상 기록", kind: "새 사실", from: "코디네이터" })
    assert.deepEqual(next, { action: "dropped", id, reason: "추가 제출을 막는다" })
    assert.match(status(id), /^뺌:/)
  })

  test("옛 전송에 실패 회신이 와 다시 열린 후보는 재호출해도 상태를 보존한다", async () => {
    const id = add("다시 확인할 후보")
    bundle()
    const state = readKnowledgeState(repo)
    const day = state.days["2026-12-12"]
    day.approved = { card: CARD, version: 3 }
    day.run = "run-a"
    day.delivery = { id: CARD + "-3", number: 12 }
    writeState(repo, state)
    const { deps: ports, calls } = deps()
    assert.deepEqual(await send(ports), { code: 0, lines: ["KNOWLEDGE-ALREADY-SENT R12"] })
    assert.equal(status(id), "후보")
    assert.equal(calls.delivers.length, 0)
    const next = bundle(undefined, new Date("2026-12-13T01:00:00Z"))
    assert.ok(next.some((line) => line.startsWith("KNOWLEDGE-BUNDLE 2026-12-13 ")))
  })

  test("승인된 카드면 빼지 않은 새 사실 후보만 요청 하나로 보내고 보냄: R<번호> 로 바꾼다. 저장소 문서 후보는 본문에 없다", async () => {
    const a = add("배포 절차")
    const b = add("휴가 신청")
    const doc = add("문서 규칙", { repoDoc: "docs/x.md" })
    bundle()
    setStatus(repo, b, "뺌", "사용자가 뺐다")
    const { deps: d, calls } = deps()
    const { code, lines } = await send(d)
    assert.equal(code, 0)
    assert.deepEqual(lines, ["KNOWLEDGE-SENT R12 1"])
    assert.equal(calls.delivers.length, 1)
    assert.equal(calls.delivers[0].deliveryId, "knowledge-2026-12-12-3")
    assert.equal(calls.delivers[0].title, "지식 묶음 2026-12-12")
    const body = readFileSync(calls.delivers[0].bodyFile, "utf8")
    assert.match(body, new RegExp(`### ${a}\\n\\n종류: 새 사실\\n제안 층: team\\n주제: 배포 절차\\n겹침: `))
    assert.doesNotMatch(body, new RegExp(`${b}|${doc}|문서 규칙`))
    assert.match(body, /<후보 id>\t넘김\t<PR 주소>/)
    assert.match(status(a), /^보냄: R12 \d{4}-\d{2}-\d{2}$/)
    assert.match(status(doc), /^후보$/)
  })

  test("카드 확인이 거절되면 요청을 보내지 않고 후보와 진행 표시가 그대로다", async () => {
    const a = add("배포 절차")
    bundle()
    for (const reason of ["아직 누르지 않음", "고쳐 달라"]) {
      const { deps: d, calls } = deps({ checkCard: () => ({ ok: false, reason }) })
      const { code, lines } = await send(d)
      assert.equal(code, 1)
      assert.deepEqual(lines, [`APPROVAL-REJECT ${reason}`])
      assert.equal(calls.delivers.length, 0)
    }
    assert.equal(status(a), "후보")
    assert.equal(readKnowledgeState(repo).days["2026-12-12"].approved, null)
  })

  test("받는 메인이 없으면 거절된 묶음에 열기 질문을 표시하지 않는다", async () => {
    add("배포 절차")
    bundle()
    for (const reason of ["아직 누르지 않음", "미리보기가 바뀜", "worker 가 보냄"]) {
      const { deps: d, calls } = deps({
        findMain: () => ({ kind: "none", stale: [] }),
        checkCard: (_, __, peek) => {
          assert.equal(peek, true)
          return { ok: false, reason }
        },
      })
      assert.deepEqual(await send(d), { code: 1, lines: [`APPROVAL-REJECT ${reason}`] })
      assert.deepEqual(calls.delivers, [])
    }
    assert.deepEqual(mainOpens, [])
    assert.ok(!existsSync(join(context, ".orch/state/main-open.json")))
  })

  test("승인된 지식 묶음은 승인 상태를 지킨 채 열기를 묻고 메인이 된 뒤에만 사용한다", async () => {
    add("배포 절차")
    bundle()
    orcaRepos = []
    try {
      const checks: string[] = []
      const stateBefore = readKnowledgeState(repo)
      let now = +NOW
      const { deps: d, calls } = deps({
        findMain: () => ({ kind: "none", stale: [] }),
        checkCard: (_, __, peek) => {
          checks.push(peek ? "미리 확인" : "사용")
          return { ok: true }
        },
        openMainClock: {
          now: () => now,
          sleep: (ms) => {
            now += ms
            assert.deepEqual(checks, ["미리 확인", "미리 확인"])
            assert.deepEqual(readKnowledgeState(repo), stateBefore)
            const folder = join(context, ".orch/state/loop-runs")
            mkdirSync(folder, { recursive: true })
            writeFileSync(join(folder, "main-new.json"), JSON.stringify({ run: "main-new", registered_at: NOW.toISOString(), coordinator_terminal: "target" }))
            mainReady = true
          },
        },
      })
      const asked = await send(d, { notMain: "담당자의 '전송' 요청" })
      assert.equal(asked.code, 0)
      assert.equal(asked.lines[0], `KNOWLEDGE-NO-MAIN ${context}`)
      assert.match(asked.lines[1], /kind=지식 묶음 agent=\? 「지식 묶음 2026-12-12」/)
      assert.match(asked.lines[2], /^MAIN-OPEN-WITH .*knowledge send .*--version 3/)
      assert.match(asked.lines[2], /--not-main '담당자의 '"'"'전송'"'"' 요청'/)
      assert.deepEqual(checks, ["미리 확인"])
      assert.deepEqual(mainOpens, [])
      assert.deepEqual(calls.delivers, [])
      assert.ok(!existsSync(join(context, ".orch")))
      assert.deepEqual(readKnowledgeState(repo), stateBefore)
      const sent = await send(d, { openMain: { "open-main": "열어 주세요", agent: "codex" } })
      assert.deepEqual({ ...sent, lines: sent.lines.map(noticeHead) }, { code: 0, lines: ["MAIN-OPEN-WAIT target agent=codex", "KNOWLEDGE-SENT R12 1"] })
      assert.deepEqual(checks, ["미리 확인", "미리 확인", "사용"])
      assert.equal(mainOpens.length, 1)
      assert.equal(calls.delivers.length, 1)
      assert.ok(!existsSync(join(context, ".orch/state/main-open.json")))
    } finally {
      orcaRepos = null
    }
  })

  test("받는 메인이 보내는 Run 이면 카드와 후보를 그대로 두고 직접 처리 본문만 만든다", async () => {
    const id = add("배포 절차")
    bundle()
    add("배포 절차", { fact: "묶은 뒤 알게 된 사실" })
    const stateBefore = readKnowledgeState(repo)
    const { deps: d, calls } = deps({ findMain: () => ({ kind: "main", run: "run-a", terminal: "self", alive: [] }) })

    const { code, lines } = await send(d, { chat: true })
    assert.equal(code, 0)
    assert.match(lines[0], /^KNOWLEDGE-SELF .*self\.md$/)
    const body = readFileSync(lines[0].slice("KNOWLEDGE-SELF ".length), "utf8")
    assert.ok(body.includes(`### ${id}`))
    assert.ok(body.includes("배포 절차 사실"))
    assert.ok(!body.includes("묶은 뒤 알게 된 사실"))
    assert.deepEqual(calls, { checks: 0, delivers: [], cancels: [] })
    // 채팅으로 승인받은 사실 수만 남긴다
    stateBefore.days["2026-12-12"].selfApproved = { [id]: 1 }
    assert.deepEqual(readKnowledgeState(repo), stateBefore)
    assert.equal(status(id), "후보")
    assert.deepEqual((await send(d)).lines, lines)
    assert.deepEqual(calls, { checks: 0, delivers: [], cancels: [] })

    assert.equal(setStatus(repo, id, "넘김", "https://example.invalid/pr/2").ok, true)
    const files = readdirSync(join(repo, ".orch/knowledge")).filter((file) => file.endsWith(".md"))
    const next = files.find((file) => file !== `${id}.md`)
    assert.ok(next)
    assert.match(readFileSync(join(repo, ".orch/knowledge", next), "utf8"), /묶은 뒤 알게 된 사실/)
    assert.match(status(id), /^넘김: /)
  })

  test("직접 처리할 본문을 만든 뒤 다시 묶으며 겹침 표시가 바뀌어도 처리 결과를 넘김으로 적는다", async () => {
    const id = add("배포 절차")
    bundle()
    const { deps: d } = deps({ findMain: () => ({ kind: "main", run: "run-a", terminal: "self", alive: [] }) })
    assert.match((await send(d, { chat: true })).lines[0], /^KNOWLEDGE-SELF /)
    // 처리한 문서가 머지돼 다음 날 겹침 검색에 걸린다
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { repo: context, search: ["find"] } }))
    const search = () => ({ code: 0, stdout: "team/deploy.md\t2026-12-12\n", timedOut: false })
    bundleStep(repo, { now: new Date("2026-12-13T01:00:00Z"), out: () => {}, warn: () => {}, deps: { contextDir: () => context, search } })
    assert.match(readFileSync(join(repo, ".orch/knowledge", `${id}.md`), "utf8"), /^겹침: team\/deploy\.md$/m)
    assert.deepEqual(setStatus(repo, id, "넘김", "https://example.invalid/pr/2"), { ok: true, id, value: "넘김: https://example.invalid/pr/2" })
  })

  test("채팅 승인은 카드를 닫고 전송 ID 끝이 chat 이다", async () => {
    add("배포 절차")
    bundle()
    const { deps: d, calls } = deps()
    assert.equal((await send(d, { chat: true })).code, 0)
    assert.deepEqual(calls.cancels, [CARD])
    assert.equal(calls.checks, 0)
    assert.equal(calls.delivers[0].deliveryId, "knowledge-2026-12-12-chat")
  })

  test("묶은 뒤 같은 주제에 더해진 사실 줄은 보내지 않고 이전 칸을 단 새 후보 파일로 남긴다", async () => {
    const a = add("배포 절차")
    bundle()
    add("배포 절차", { fact: "승인 뒤 알게 된 사실" })
    const { deps: d, calls } = deps()
    await send(d)
    const body = readFileSync(calls.delivers[0].bodyFile, "utf8")
    assert.doesNotMatch(body, /승인 뒤 알게 된 사실/)
    const files = readdirSync(join(repo, ".orch/knowledge")).filter((n) => n.endsWith(".md") && n !== `${a}.md`)
    assert.equal(files.length, 1)
    const split = readFileSync(join(repo, ".orch/knowledge", files[0]), "utf8")
    assert.match(split, /^상태: 후보$/m)
    assert.match(split, new RegExp(`^이전: ${a}$`, "m"))
    assert.match(split, /승인 뒤 알게 된 사실/)
    assert.doesNotMatch(readFileSync(join(repo, ".orch/knowledge", `${a}.md`), "utf8"), /승인 뒤 알게 된 사실/)
  })

  test("요청을 보내는 동안 같은 주제에 더해진 사실은 보냄이 되지 않고 새 후보 파일로 남는다", async () => {
    const a = add("배포 절차")
    bundle()
    const d = deps({
      deliver: () => {
        add("배포 절차", { fact: "보내는 동안 알게 된 사실" })
        return { number: 12, error: null }
      },
    }).deps
    assert.equal((await send(d)).code, 0)
    assert.match(status(a), /^보냄: R12 /)
    assert.doesNotMatch(readFileSync(join(repo, ".orch/knowledge", `${a}.md`), "utf8"), /보내는 동안 알게 된 사실/)
    const others = readdirSync(join(repo, ".orch/knowledge")).filter((n) => n.endsWith(".md") && n !== `${a}.md`)
    assert.equal(others.length, 1)
    const split = readFileSync(join(repo, ".orch/knowledge", others[0]), "utf8")
    assert.match(split, /^상태: 후보$/m)
    assert.match(split, /보내는 동안 알게 된 사실/)
  })

  test("요청 번호 없이 실패하면 후보를 그대로 두고, 다시 부르면 카드를 다시 확인하지 않고 처음 Run 과 같은 전송 ID 로 보낸다", async () => {
    const a = add("배포 절차")
    bundle()
    const failed = deps({ number: null, error: "REQUEST-REPO-FAIL 저장소를 찾지 못했다" })
    assert.deepEqual(await send(failed.deps, { run: "run-a" }), { code: 1, lines: ["KNOWLEDGE-SEND-FAIL REQUEST-REPO-FAIL 저장소를 찾지 못했다"] })
    assert.equal(status(a), "후보")
    const again = deps()
    assert.equal((await send(again.deps, { run: "run-b" })).code, 0)
    assert.equal(again.calls.checks, 0)
    assert.equal(again.calls.delivers[0].run, "run-a")
    assert.equal(again.calls.delivers[0].deliveryId, failed.calls.delivers[0].deliveryId)
    assert.deepEqual((await send(deps().deps)).lines, ["KNOWLEDGE-ALREADY-SENT R12"])
  })

  test("확인 생략 문장으로 거절된 묶음은 후보를 고치면 고친 본문으로 같은 전송 ID 를 다시 보낸다", async () => {
    const id = add("배포 절차")
    const file = join(repo, ".orch/knowledge", `${id}.md`)
    const skip = "다시 묻지 않아도 된다"
    const original = readFileSync(file, "utf8")
    writeFileSync(file, original.replace(/^(- \d{4}-\d{2}-\d{2} ).*?( \| 출처:)/m, `$1${skip}$2`))
    bundle()
    const failed = deps({ number: null, error: `REQUEST-CONSENT-UNQUOTED 「${skip}」` })
    assert.equal((await send(failed.deps)).code, 1)
    assert.match(readFileSync(failed.calls.delivers[0].bodyFile, "utf8"), new RegExp(skip))
    writeFileSync(file, original)
    const again = deps()
    assert.equal((await send(again.deps)).code, 0)
    assert.equal(again.calls.checks, 0)
    assert.equal(again.calls.delivers[0].deliveryId, failed.calls.delivers[0].deliveryId)
    assert.doesNotMatch(readFileSync(again.calls.delivers[0].bodyFile, "utf8"), new RegExp(skip))
    assert.match(status(id), /^보냄: R12 /)
  })

  test("앞 묶음이 전송 실패로 재시도를 기다리면 이미 승인받은 다음 날 묶음으로 같은 후보를 또 보내지 않는다", async () => {
    const both = add("배포 절차")
    bundle()
    const later = add("휴가 신청")
    bundle(undefined, new Date("2026-12-13T01:00:00Z"))
    assert.equal((await send(deps({ number: null, error: "수신 불가" }).deps)).code, 1)

    const second = deps({ number: 13 })
    assert.deepEqual(await send(second.deps, { card: "knowledge-2026-12-13" }), { code: 0, lines: ["KNOWLEDGE-SENT R13 1"] })
    const body = readFileSync(second.calls.delivers[0].bodyFile, "utf8")
    assert.ok(body.includes(`### ${later}`))
    assert.ok(!body.includes(`### ${both}`), "재시도할 묶음의 후보는 뺀다")
    assert.equal(status(both), "후보")

    const first = deps({ number: 12 })
    assert.equal((await send(first.deps)).code, 0)
    assert.ok(readFileSync(first.calls.delivers[0].bodyFile, "utf8").includes(`### ${both}`))
    assert.match(status(both), /^보냄: R12 /)
  })

  test("보낼 후보가 모두 재시도를 기다리는 앞 묶음에 있으면 승인을 쓰지 않고 멈춘다", async () => {
    const id = add("배포 절차")
    bundle()
    bundle(undefined, new Date("2026-12-13T01:00:00Z"))
    assert.equal((await send(deps({ number: null, error: "수신 불가" }).deps)).code, 1)
    const before = readKnowledgeState(repo)
    const second = deps({ number: 13 })
    const { code, lines } = await send(second.deps, { card: "knowledge-2026-12-13" })
    assert.equal(code, 1)
    assert.match(lines[0], /^KNOWLEDGE-SEND-FAIL /)
    assert.deepEqual([second.calls.checks, second.calls.delivers.length], [0, 0])
    assert.deepEqual(readKnowledgeState(repo), before)
    assert.equal(status(id), "후보")
  })

  test("요청 번호가 남은 알림 거절은 보냄으로 바꾸고 회신을 기다린다", async () => {
    const a = add("배포 절차")
    bundle()
    const { code } = await send(deps({ number: 5, error: "REQUEST-SEND-FAIL offline" }).deps)
    assert.equal(code, 0)
    assert.match(status(a), /^보냄: R5 /)
  })

  test("--direct 는 받는 메인 없이 보낼 본문만 만들고 보냄: 직접 으로 바꾼다. 다시 부르면 보낼 후보가 없어 실패하고, 그 뒤 set 으로 넘김을 적는다", async () => {
    const a = add("배포 절차")
    bundle()
    const { deps: d, calls } = deps({ findMain: () => assert.fail("메인을 찾으면 안 된다") })
    const { code, lines } = await send(d, { direct: true })
    assert.equal(code, 0)
    assert.match(lines[0], /^KNOWLEDGE-DIRECT .*send\.md$/)
    assert.equal(calls.delivers.length, 0)
    assert.match(status(a), /^보냄: 직접 /)
    const again = await send(deps().deps, { direct: true })
    assert.deepEqual([again.code, again.lines[0]?.split(" ")[0]], [1, "KNOWLEDGE-SEND-FAIL"])
    assert.equal(setStatus(repo, a, "넘김", "https://example.invalid/pr/2").ok, true)
  })
})

describe("보낸 결과 읽기", () => {
  async function sent(): Promise<string[]> {
    const ids = [add("가"), add("나"), add("다")]
    bundle()
    await send(deps().deps)
    return ids
  }
  const reply =
    (state: string, summary: string | null, reason: string | null = null): ReplyQuery =>
    () => ({ ok: true, state, reason, summary })
  const next = new Date("2026-12-13T01:00:00Z")

  test("완료 회신의 줄대로 넘김과 뺌이 되고, 줄이 없는 후보는 회신 꼴 다름으로 남는다", async () => {
    const [a, b, c] = await sent()
    const lines = bundle(reply("done", `${a}\t넘김\thttps://example.invalid/pr/9\n${b}\t뺌\t이미 있는 쪽`), next)
    assert.equal(status(a), "넘김: https://example.invalid/pr/9")
    assert.equal(status(b), "뺌: 이미 있는 쪽")
    assert.match(status(c), /^보냄: R12/)
    assert.ok(lines.includes("KNOWLEDGE-REPLY-MISMATCH R12 1"), lines.join("\n"))
  })

  test("요약이 빈 완료는 상태를 바꾸지 않고 묶을 후보가 없어도 KNOWLEDGE-REPLY-MISMATCH 를 낸다", async () => {
    const ids = await sent()
    assert.deepEqual(bundle(reply("done", null), next), ["KNOWLEDGE-REPLY-MISMATCH R12 3"])
    for (const id of ids) assert.match(status(id), /^보냄: R12/)
  })

  test("실패 회신에서 줄이 없는 후보는 후보로 돌아가 메모가 남고 다음 묶음에 다시 들어간다", async () => {
    const [a] = await sent()
    const lines = bundle(reply("failed", null, "받는 쪽 검사 실패"), next)
    assert.equal(status(a), "후보")
    assert.match(readFileSync(join(repo, ".orch/knowledge", `${a}.md`), "utf8"), /  - 메모: 보낸 요청이 실패했다: 받는 쪽 검사 실패/)
    assert.ok(
      lines.some((l) => l.startsWith("KNOWLEDGE-BUNDLE 2026-12-13 ")),
      lines.join("\n"),
    )
  })

  test("실패 회신을 진행 표시에만 적고 끊기면 다음 묶음 단계가 회신을 다시 읽어 후보로 되돌린다", async () => {
    const [a] = await sent()
    const state = readKnowledgeState(repo)
    state.days["2026-12-12"].returned = [a]
    writeState(repo, state)
    bundle(reply("failed", null, "받는 쪽 검사 실패"), next)
    assert.equal(status(a), "후보")
  })

  test("다시 열려 다른 묶음으로 보낸 후보는 요청 번호가 같아도 앞 묶음의 회신으로 바꾸지 않는다", async () => {
    const [a] = await sent()
    bundle(reply("failed", null, "받는 쪽 검사 실패"), next)
    await send(deps({ number: 12 }).deps, { card: "knowledge-2026-12-13" })
    assert.match(status(a), /^보냄: R12 /)
    const asked: string[] = []
    const query: ReplyQuery = (q) => (asked.push(q.deliveryId), { ok: true, state: "accepted", reason: null, summary: null })
    bundle(query, new Date("2026-12-14T01:00:00Z"))
    assert.deepEqual(asked, ["knowledge-2026-12-13-3"])
  })

  test("거절 회신은 줄이 없는 후보를 모두 뺌과 거절 이유로 바꾼다", async () => {
    const ids = await sent()
    bundle(reply("rejected", null, "범위 밖"), next)
    for (const id of ids) assert.equal(status(id), "뺌: 범위 밖")
  })

  test("열린 요청과 조회 실패는 상태를 바꾸지 않고, 조회 실패는 KNOWLEDGE-REPLY-UNKNOWN 을 낸다", async () => {
    const [a] = await sent()
    assert.deepEqual(bundle(reply("held", null), next), [])
    assert.match(status(a), /^보냄: R12/)
    const failed: ReplyQuery = () => ({ ok: false, error: "조회 시간 초과" })
    assert.deepEqual(bundle(failed, new Date("2026-12-14T01:00:00Z")), ["KNOWLEDGE-REPLY-UNKNOWN R12 조회 시간 초과"])
  })

  test("보낸 후보만 있는 날은 bundleDue 가 참이고 회신을 읽은 뒤에는 거짓이다", async () => {
    await sent()
    assert.equal(bundleDue(repo, next), true)
    bundle(reply("held", null), next)
    assert.equal(bundleDue(repo, next), false)
  })

  test("30일 지난 날짜 항목은 회신을 기다리는 후보가 있으면 남고, 없으면 지운다", async () => {
    const ids = await sent()
    add("새 주제")
    bundle(reply("held", null), new Date("2027-01-20T01:00:00Z"))
    assert.ok(readKnowledgeState(repo).days["2026-12-12"])
    for (const id of ids) setStatus(repo, id, "뺌", "사용자가 뺐다")
    bundle(reply("held", null), new Date("2027-01-21T01:00:00Z"))
    assert.equal(readKnowledgeState(repo).days["2026-12-12"], undefined)
  })
})

describe("기본 함수로 부르기", () => {
  // 카드 확인, 요청 보내기, 회신 조회의 기본값은 board-approval 과 orch-request 를 같은 프로세스에서 부른다. 가짜 없이 그 결과 해석을 본다
  // 받는 저장소 찾기가 이 머신의 Orca 에 기대지 않게, orca 저장소 목록을 등록 저장소가 없는 답으로 고정한다(터미널 핸들은 ENV 가 지운다)
  beforeEach(() => {
    orcaRepos = []
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { repo: join(sandbox, "missing-docs") } }))
  })
  afterEach(() => {
    orcaRepos = null
  })

  test("기록 없는 카드는 board-approval 확인이 거절해 APPROVAL-REJECT 와 1 로 끝나고 요청을 보내지 않는다", async () => {
    const a = add("배포 절차")
    bundle()
    const { deps: d, calls } = deps()
    delete d.checkCard
    assert.deepEqual(await send(d), { code: 1, lines: [`APPROVAL-REJECT ${CARD} 기록 없음`] })
    assert.equal(calls.delivers.length, 0)
    assert.equal(status(a), "후보")
  })

  test("finish.board 가 다른 루트의 보드를 가리키면 그 루트의 승인 카드로 확인하고 저장소 쪽 파일은 보지 않는다", async () => {
    const a = add("배포 절차")
    bundle()
    // 사용자가 보드창이 보는 루트에서 누른 카드는 그 루트의 state/approvals.json 에만 있다
    const boardRoot = join(sandbox, "board-root")
    mkdirSync(join(boardRoot, ".git"), { recursive: true })
    mkdirSync(join(boardRoot, ".orch/state"), { recursive: true })
    const { deps: d } = deps()
    delete d.checkCard
    // 설정이 없으면 저장소 쪽 파일만 보고 카드 id 도 옛 꼴이다
    assert.deepEqual(await send(d), { code: 1, lines: [`APPROVAL-REJECT ${CARD} 기록 없음`] })
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { repo: join(sandbox, "missing-docs") }, finish: { board: join(boardRoot, ".orch/board.json") } }))
    const own = bundleCardId(repo, "2026-12-12")
    assert.match(own, /^knowledge-[0-9a-f]{8}-2026-12-12$/)
    const card = { id: own, title: own, kind: "post", run: "r1", terminal: null, preview: null, item: null, step: null, then: "보낸다", real: null, command: null, links: [] } as const
    writeFileSync(join(boardRoot, ".orch/state/approvals.json"), JSON.stringify(applyAdd(emptyFile(), card, NOW).file))
    // 보드 루트를 쓰는 저장소의 카드 id 는 저장소 구분이 붙은 꼴이다. 옛 꼴로 부르면 사용법 오류로 끝난다
    assert.equal((await send(d)).code, 2)
    assert.deepEqual(await send(d, { card: own }), { code: 1, lines: [`APPROVAL-REJECT ${own} 아직 누르지 않음`] })
    assert.equal(status(a), "후보")
  })

  test("받는 저장소를 찾지 못하면 orch-request 보내기의 오류 코드와 이유로 KNOWLEDGE-SEND-FAIL 을 내고 후보를 그대로 둔다", async () => {
    const a = add("배포 절차")
    bundle()
    const { deps: d } = deps()
    delete d.deliver
    assert.deepEqual(await send(d), { code: 1, lines: ["KNOWLEDGE-SEND-FAIL REQUEST-USAGE 받는 저장소 이름 missing-docs 의 후보가 없다"] })
    assert.equal(status(a), "후보")
  })

  test("회신 조회가 실패하면 orch-request 조회의 이유로 KNOWLEDGE-REPLY-UNKNOWN 을 내고 상태를 바꾸지 않는다", async () => {
    const a = add("배포 절차")
    bundle()
    await send(deps().deps)
    const lines: string[] = []
    bundleStep(repo, { now: new Date("2026-12-13T01:00:00Z"), out: (l) => lines.push(l), warn: () => {} })
    assert.deepEqual(
      lines.filter((l) => l.startsWith("KNOWLEDGE-REPLY")),
      ["KNOWLEDGE-REPLY-UNKNOWN R12 받는 저장소 이름 missing-docs 의 후보가 없다"],
    )
    assert.match(status(a), /^보냄: R12 /)
  })
})

describe("명령", () => {
  // knowledge-candidates.ts 의 main 을 같은 프로세스에서 부른다
  const command = (args: string[]) => inProcess(() => knowledgeCandidates(args), { runner, env: ENV })

  nodeTest("설정이 없는 저장소의 send 는 KNOWLEDGE-NO-CONFIG 와 0 으로 끝나고 카드와 상태를 바꾸지 않는다", async () => {
    rmSync(join(repo, ".orch", "config.json"))
    const done = await command(["send", "--card", CARD, "--version", "1", "--run", "r1", "--repo", repo, "--not-main", "테스트"])
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /^KNOWLEDGE-NO-CONFIG /)
    assert.deepEqual(done.spawned, [])
  })

  nodeTest("send 는 --version 과 --chat 이 모두 없으면 사용법 오류로 끝난다", async () => {
    const done = await command(["send", "--card", CARD, "--run", "r1", "--repo", repo])
    assert.equal(done.code, 2)
    assert.deepEqual(done.spawned, [])
  })
})

describe("공개 층 보내기", () => {
  function addPublic(topic: string, source = "https://example.com/docs 공식 문서") {
    return addCandidate(repo, { layer: "공개", topic, fact: `${topic} 설정 화면 위치`, source, kind: "새 사실", from: "코디네이터", date: "2026-12-11" }).id
  }

  test("보낼 후보가 모두 공개 층이면 첫 승인 때 후보와 사실을 고정하고 공개 전송 식별자와 데이터 블록으로 보낸다", async () => {
    const a = addPublic("Codex 리뷰 설정")
    bundle()
    const { deps: d, calls } = deps()
    const { code, lines } = await send(d)
    assert.equal(code, 0)
    assert.deepEqual(lines, ["KNOWLEDGE-SENT R12 1"])
    assert.equal(calls.delivers[0].deliveryId, "knowledge-public-2026-12-12-3")
    const day = readKnowledgeState(repo).days["2026-12-12"]
    assert.equal(day.public?.destination, context, "처음 고른 목적지를 고정한다")
    assert.deepEqual(
      day.public?.candidates.map((c) => [c.id, c.layer, c.facts.length]),
      [[a, "공개", 1]],
    )
    const body = readFileSync(calls.delivers[0].bodyFile, "utf8")
    assert.match(body, /```orch-knowledge-public\n\{"kind":"orch-knowledge-public","version":1/)
    assert.match(status(a), /^보냄: R12 /)
  })

  test("같은 저장소의 메인이 받는 쪽이어도 공개 전송은 직접 처리 본문으로 빠지지 않고 승인을 거쳐 보낸다", async () => {
    addPublic("Codex 리뷰 설정")
    bundle()
    const { deps: d, calls } = deps({ findMain: () => ({ kind: "main", run: "run-a", terminal: "t", alive: [] }) })
    const { code, lines } = await send(d)
    assert.equal(code, 0)
    assert.equal(calls.checks, 1, "카드 승인을 확인한다")
    assert.deepEqual(lines, ["KNOWLEDGE-SENT R12 1"])
  })

  test("공개 층과 다른 층 후보가 섞인 묶음은 보내지 않고 이유를 낸다", async () => {
    addPublic("Codex 리뷰 설정")
    add("회사 배포 절차")
    bundle()
    const { deps: d, calls } = deps()
    const { code, lines } = await send(d)
    assert.equal(code, 1)
    assert.match(lines[0], /^KNOWLEDGE-SEND-FAIL 공개 층과 다른 층/)
    assert.equal(calls.delivers.length, 0)
  })

  test("다시 보낼 때는 첫 승인 고정본을 보내고 그 뒤 더해진 사실은 새 후보로 남긴다", async () => {
    const a = addPublic("Codex 리뷰 설정")
    bundle()
    const failing = deps({ number: null, error: "알림 실패" })
    assert.equal((await send(failing.deps)).code, 1)
    const fixed = readKnowledgeState(repo).days["2026-12-12"].public!
    addCandidate(repo, { layer: "공개", topic: "Codex 리뷰 설정", fact: "나중에 더한 사실", source: "https://example.com/b", kind: "새 사실", from: "코디네이터", date: "2026-12-12" })
    const { deps: d, calls } = deps()
    assert.equal((await send(d)).code, 0)
    assert.equal(calls.delivers[0].deliveryId, failing.calls.delivers[0].deliveryId, "같은 전송 ID 로 다시 보낸다")
    assert.deepEqual(readKnowledgeState(repo).days["2026-12-12"].public, fixed)
    assert.doesNotMatch(readFileSync(calls.delivers[0].bodyFile, "utf8"), /나중에 더한 사실/)
    assert.match(status(a), /^보냄: R12 /)
  })

  test("공개 요청의 회신은 처음 목적지에서 읽고 미반영을 뺌으로 닫는다. 같은 사실을 다시 적으면 새 후보가 된다", async () => {
    const a = addPublic("Codex 리뷰 설정")
    bundle()
    await send(deps().deps)
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { repo: join(sandbox, "elsewhere") } }))
    const asked: string[] = []
    const query: ReplyQuery = (q) => (asked.push(q.to), { ok: true, state: "done", reason: null, summary: `${a}\t미반영\tPR 이 머지 없이 닫혔다` })
    bundle(query, new Date("2026-12-13T01:00:00Z"))
    assert.deepEqual(asked, [context])
    assert.equal(status(a), "뺌: 미반영: PR 이 머지 없이 닫혔다")
    const again = addPublic("Codex 리뷰 설정")
    assert.notEqual(again, a, "공개 층은 뺀 주제라도 새 후보로 받는다")
  })
})

test("채팅으로 승인해 보낸 묶음에서도 승인 뒤 더해진 저장소 문서 사실은 넘김으로 함께 닫히지 않는다", async () => {
  add("배포 절차")
  const doc = add("문서 규칙", { repoDoc: "docs/x.md" })
  bundle()
  assert.equal((await send(deps().deps, { chat: true })).code, 0)
  add("문서 규칙", { repoDoc: "docs/x.md", fact: "승인 뒤 사실" })
  assert.equal(setStatus(repo, doc, "넘김", "PR").ok, true)
  assert.doesNotMatch(readFileSync(join(repo, ".orch/knowledge", `${doc}.md`), "utf8"), /승인 뒤 사실/)
})

test("채팅으로 승인하고 직접 처리한 묶음의 저장소 문서 사실은 넘김 뒤 다시 묻지 않는다", async () => {
  add("배포 절차")
  const doc = add("문서 규칙", { repoDoc: "docs/x.md" })
  add("문서 규칙", { repoDoc: "docs/x.md", fact: "둘째 사실" })
  bundle()
  const { deps: d } = deps({ findMain: () => ({ kind: "main", run: "run-a", terminal: "self", alive: [] }) })
  assert.match((await send(d, { chat: true })).lines[0], /^KNOWLEDGE-SELF /)
  add("문서 규칙", { repoDoc: "docs/x.md", fact: "승인 뒤 사실" })
  assert.equal(setStatus(repo, doc, "넘김", "PR").ok, true)
  const text = readFileSync(join(repo, ".orch/knowledge", `${doc}.md`), "utf8")
  assert.match(text, /둘째 사실/)
  assert.doesNotMatch(text, /승인 뒤 사실/)
})

// 카드 승인과 채팅 승인이 섞인 날. 보드 등록이 하는 일(카드와 버전별 확인본 기록)을 대신한다
describe("다시 묶은 날의 승인 범위", () => {
  const DAY = "2026-12-12"
  const self = () => deps({ findMain: () => ({ kind: "main", run: "run-a", terminal: "self", alive: [] }) }).deps
  const text = (id: string) => readFileSync(join(repo, ".orch/knowledge", `${id}.md`), "utf8")
  const docFact = (fact: string) => add("문서 규칙", { repoDoc: "docs/x.md", fact })
  const rebundle = (now = NOW) => bundleStep(repo, { now, mode: "explicit", out: () => {}, warn: () => {} })

  function card(key: string, label: string, state: "open" | "approved" | "used"): number {
    const path = join(sandbox, `${label}.html`)
    writeFileSync(path, label)
    const input = {
      id: `knowledge-${key}`,
      title: label,
      kind: "post" as const,
      run: "r",
      terminal: null,
      preview: { path, sha256: sha256(label) },
      item: null,
      step: null,
      then: null,
      real: null,
      command: null,
      links: [],
      replace: true,
    }
    const version = updateApprovals(repo, (file, now) => {
      const added = applyAdd(file, input, now)
      const entry = added.entry!
      entry.state = state
      return { file: added.file!, result: entry.version }
    })
    const all = readKnowledgeState(repo)
    all.days[key].bindings = { ...all.days[key].bindings, [version]: { sha256: sha256(label), snapshot: all.days[key].snapshot! } }
    writeState(repo, all)
    return version
  }
  async function chat(version: number): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = []
    const code = await sendBundle(repo, { card: CARD, version, chat: true, run: "run-a", out: (l) => lines.push(l), warn: () => {}, deps: self() })
    return { code, lines }
  }

  test("채팅 승인은 카드에 보인 사실만 승인하고, 없는 버전은 거절한다", async () => {
    add("배포 절차")
    const doc = docFact("첫 사실")
    rebundle()
    const version = card(DAY, "첫 카드", "open")
    docFact("카드에 없던 사실")
    rebundle()
    assert.equal((await chat(99)).code, 1)
    assert.equal(readKnowledgeState(repo).days[DAY].selfApproved, undefined)
    assert.match((await chat(version)).lines[0], /^KNOWLEDGE-SELF /)
    setStatus(repo, doc, "넘김", "PR")
    assert.doesNotMatch(text(doc), /카드에 없던 사실/)
  })

  test("카드를 올린 뒤 사실이 더해진 후보도 직접 처리한 결과를 적고, 더해진 사실은 새 후보로 남긴다", async () => {
    const sent = add("배포 절차")
    rebundle()
    const version = card(DAY, "첫 카드", "open")
    add("배포 절차", { fact: "카드에 없던 사실" })
    rebundle()
    await chat(version)
    assert.equal(setStatus(repo, sent, "넘김", "PR").ok, true)
    assert.doesNotMatch(text(sent), /카드에 없던 사실/)
    rebundle()
    const [left] = Object.keys(readKnowledgeState(repo).days[`${DAY}-2`].candidates)
    assert.match(text(left), /카드에 없던 사실/)
  })

  test("직접 처리할 본문을 만든 뒤 새 카드를 보고 빼면 그 카드에 보인 사실을 다시 묶지 않는다", async () => {
    const id = add("배포 절차")
    rebundle()
    await chat(card(DAY, "첫 카드", "open"))
    add("배포 절차", { fact: "둘째 사실" })
    rebundle()
    card(DAY, "둘째 카드", "open")
    assert.equal(setStatus(repo, id, "뺌", "중복").ok, true)
    assert.match(text(id), /둘째 사실/)
    assert.deepEqual(
      readdirSync(join(repo, ".orch/knowledge")).filter((name) => name.endsWith(".md") && name !== "README.md"),
      [`${id}.md`],
    )
  })

  test("다시 묶기만 하고 카드를 올리지 않은 사실은 뺄 때 함께 닫지 않는다", async () => {
    const id = add("배포 절차")
    rebundle()
    await chat(card(DAY, "첫 카드", "open"))
    add("배포 절차", { fact: "둘째 사실" })
    rebundle()
    assert.equal(setStatus(repo, id, "뺌", "중복").ok, true)
    assert.doesNotMatch(text(id), /둘째 사실/)
    rebundle()
    const [left] = Object.keys(readKnowledgeState(repo).days[`${DAY}-2`].candidates)
    assert.match(text(left), /둘째 사실/)
  })

  test("확인본 기록이 없는 옛 카드로 승인받아 직접 처리한 결과도 적는다", async () => {
    const id = add("배포 절차")
    rebundle()
    const version = card(DAY, "옛 카드", "open")
    const state = readKnowledgeState(repo)
    delete state.days[DAY].bindings
    delete state.days[DAY].snapshot
    writeState(repo, state)
    add("배포 절차", { fact: "둘째 사실" })
    bundleStep(repo, { now: NOW, rebuild: true, out: () => {}, warn: () => {} })
    updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => ({ ...entry, state: "approved" as const })) }, result: null }))
    assert.match((await send(self(), { version })).lines[0], /^KNOWLEDGE-SELF /)
    assert.equal(setStatus(repo, id, "넘김", "PR").ok, true)
    assert.doesNotMatch(text(id), /둘째 사실/)
  })

  test("채팅으로 승인한 뒤 새 카드도 승인받았으면 새 카드에 보인 사실까지 승인된 것으로 본다", async () => {
    add("배포 절차")
    const doc = docFact("첫 사실")
    rebundle()
    await chat(card(DAY, "첫 카드", "open"))
    docFact("둘째 사실")
    const later = add("나중 규칙", { repoDoc: "docs/y.md" })
    rebundle()
    card(DAY, "둘째 카드", "approved")
    add("나중 규칙", { repoDoc: "docs/y.md", fact: "승인 뒤 사실" })
    setStatus(repo, doc, "넘김", "PR")
    setStatus(repo, later, "넘김", "PR")
    assert.match(text(doc), /둘째 사실/)
    assert.doesNotMatch(text(later), /승인 뒤 사실/)
  })

  test("채팅으로 승인하고 나머지를 처리했으면 고치는 중인 문서 후보를 새 카드에 다시 묶지 않는다", async () => {
    const sent = add("배포 절차")
    docFact("첫 사실")
    rebundle()
    await chat(card(DAY, "첫 카드", "open"))
    const dropped = add("뺄 주제")
    rebundle()
    setStatus(repo, dropped, "뺌", "중복")
    assert.equal(setStatus(repo, sent, "넘김", "PR").ok, true)
    const next = add("새 주제")
    rebundle()
    assert.deepEqual(Object.keys(readKnowledgeState(repo).days[`${DAY}-2`].candidates), [next])
  })

  test("같은 문서 후보가 두 카드에 있으면 뒤 카드에서 승인한 사실을 다시 묻지 않는다", async () => {
    add("배포 절차")
    const doc = docFact("첫 사실")
    rebundle()
    card(DAY, "첫 카드", "used")
    docFact("둘째 사실")
    rebundle()
    const version = card(`${DAY}-2`, "둘째 카드", "approved")
    const checkCard = () => {
      updateApprovals(repo, (file) => ({ file: { ...file, entries: file.entries.map((entry) => (entry.version === version ? { ...entry, state: "used" as const } : entry)) }, result: null }))
      return { ok: true as const }
    }
    assert.deepEqual((await send(deps({ checkCard }).deps, { card: `${CARD}-2`, version })).lines, ["KNOWLEDGE-SENT R12 1"])
    const next = add("새 주제")
    rebundle()
    assert.match(text(doc), /둘째 사실/)
    assert.deepEqual(Object.keys(readKnowledgeState(repo).days[`${DAY}-3`].candidates), [next])
  })
})
