// loop/takeover.ts 의 worker 옮기기를 임시 저장소와 가짜 orca, 가짜 git 으로 본다. 자식 프로세스를 띄우지 않고 Orca 에도 닿지 않는다.
// 가짜 git 은 저장소 위치와 `worktree list --porcelain` 만 답한다. 워크트리 목록은 setup 이 만든 두 워크트리(a, b)다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { assign, pass, putRecord, recordEvents, request, stopped } from "../../tests/fixtures/verification-events.ts"
import { codexWeekly } from "../../tests/fixtures/codex-cap.ts"
import { verifySpec } from "../../tests/fixtures/verification-specs.ts"
import { verificationState } from "../core/verification.ts"
import { readLaunch, recordLaunch } from "../lib/launch/launched.ts"
import { withRun } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { repoGit, repoTop } from "../../tests/helpers/repo-git.ts"
import { announce, coordinatorActivity, judgeActivity, moveWorkers, notifyMoved, notifyOldWorkers, oldWorkerReports, pendingRuns, settlePending, writePending } from "./takeover.ts"

const out = (value: unknown, code = 0): RunResult => ({ code, stdout: `${JSON.stringify(value)}\n`, stderr: "", timedOut: false })
// 가짜가 모르는 명령. 테스트마다 비었는지 본다
let refused: string[][] = []
// 가짜 git 의 워크트리 목록. detached 는 rebase 중처럼 브랜치 줄이 없는 것, fail 은 목록 조회 실패다
let worktrees: "ok" | "detached" | "fail" = "ok"
const refuse = (argv: string[]): RunResult => (refused.push(argv), { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false })

// orca.json 의 상태로 답하는 가짜 orca. 받은 인자는 calls 에 남긴다
let orcaCalls: string[][] = []
// 테스트가 바꿔 끼운 답. 하위 명령 이름(`orca <묶음> <이름>` 의 이름, 도움말은 "help")마다 하나다
let answers: Record<string, RunResult> = {}
const offline = out({ ok: false, error: { code: "x", message: "offline" } }, 1)

function fakeOrca(argv: string[]): RunResult {
  orcaCalls.push(argv)
  const answer = answers[argv.includes("--help") ? "help" : argv[1]]
  if (answer) return answer
  const st = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8"))
  const value = (flag: string) => argv[argv.indexOf(flag) + 1]
  if (argv[0] === "terminal" && argv[1] === "list") return out({ ok: true, result: { terminals: st.terminals } })
  if (argv[0] === "terminal" && argv[1] === "read") return out({ ok: true, result: { terminal: { tail: st.screens[value("--terminal")] || [] } } })
  if (argv[1] === "worker-list") {
    const rows = st.workers[value("--run")]
    return rows ? out({ ok: true, result: { workers: rows, page: {} } }) : out({ ok: false, error: { code: "x", message: "offline" } }, 1)
  }
  if (argv[1] === "inbox") return out({ ok: true, result: { messages: (st.inboxes?.[value("--terminal")] || []).slice(0, Number(value("--limit"))) } })
  if (argv[1] === "send") return out({ ok: true, result: { message: { id: "msg_1" } } })
  if (argv[1] === "worker-start" && argv.includes("--help")) return { code: 0, stdout: "Usage: worker-start --terminal <handle> --worktree <sel>\n", stderr: "", timedOut: false }
  if (argv[1] === "worker-abandon") return out({ ok: true, result: { dispatch: { id: value("--dispatch"), status: "abandoned" } } })
  if (argv[1] === "worker-start") return out({ ok: true, result: { dispatch: { id: "new_" + value("--terminal"), taskId: "task_new" } } })
  return out({ ok: false, error: { code: "x", message: argv.join(" ") } }, 1)
}

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] === process.env.ORCA) return fakeOrca(argv.slice(1))
  const at = argv.indexOf("worktree")
  if (argv[0] === "git" && at >= 0 && argv[at + 1] === "list") {
    if (worktrees === "fail") return { code: 128, stdout: "", stderr: "fatal: 잠깐 읽지 못함", timedOut: false }
    const lines = [`worktree ${repo}`, "branch refs/heads/main", ""]
    for (const name of ["a", "b"]) lines.push(`worktree ${join(repo, "worktrees", name)}`, worktrees === "detached" ? "detached" : `branch refs/heads/feat/${name}`, "")
    return { code: 0, stdout: lines.join("\n"), stderr: "", timedOut: false }
  }
  return repoGit(refuse)(argv, opts)
}

// 테스트 본문을 가짜 실행과 보드 위치(.git 폴더로 찾는다) 안에서 돌린다
function world(body: () => void): () => void {
  return () => withRun(runner, () => withGitTop((cwd) => repoTop(cwd) ?? "", body))
}

const IDLE = ["⏺ 끝났다.", "───────────────", "❯", "───────────────", "  ⏵⏵ auto mode on"]
const WORKING = ["⏺ 고치는 중이다.", "✻ Cooking… (12s · esc to interrupt)"]

type Json = Record<string, any>
let tmp: string
let repo: string
const saved = { ORCA: process.env.ORCA, ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "takeover-")))
  repo = join(tmp, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  for (const name of ["a", "b"]) mkdirSync(join(repo, "worktrees", name), { recursive: true })
  process.env.GIT_CEILING_DIRECTORIES = tmp
  process.env.ORCA = join(tmp, "orca")
  orcaCalls = []
  answers = {}
  refused = []
  worktrees = "ok"
  delete process.env.ORCH_DIR
})
afterEach(() => {
  assert.deepEqual(refused, [], "가짜가 모르는 명령을 부르지 않는다")
  rmSync(tmp, { recursive: true, force: true })
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const row = (dispatch: string, path: string, handle: string): Json => ({
  dispatchId: dispatch,
  taskId: `task_${dispatch}`,
  dispatchStatus: "running",
  agentTerminalHandle: handle,
  resource: { worktreeId: `w::${path}` },
})

function calls(): string[][] {
  return orcaCalls
}

// 이름이 name 인 orca 호출. 도움말 조회는 뺀다
const called = (name: string) => orcaCalls.filter((argv) => argv[1] === name && !argv.includes("--help"))

// scene() 이 만든 orca.json 을 고친다
function editOrca(edit: (state: Json) => void): void {
  const file = join(tmp, "orca.json")
  const state = JSON.parse(readFileSync(file, "utf8"))
  edit(state)
  writeFileSync(file, JSON.stringify(state))
}

function scene(): string {
  const spec = join(tmp, "spec-a.md")
  writeFileSync(spec, "# a\n브랜치: `feat/a`\n")
  const a = join(repo, "worktrees", "a")
  const b = join(repo, "worktrees", "b")
  recordLaunch(repo, { dispatch: "d1", task: "task_d1", terminal: "h1", worktree: a, run: "r_old", spec, branch: "feat/a" })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(
    join(repo, ".orch/board.json"),
    JSON.stringify({
      items: [
        {
          id: "item-a",
          status: "doing",
          title: "a",
          progress: "0/1",
          workers: [{ role: "impl", dispatch: "d1", worktree: "a", branch: "feat/a", pr: null, status: "working", at: "2026-11-17T00:00:00Z", endedAt: null }],
        },
      ],
    }),
  )
  writeFileSync(
    join(tmp, "orca.json"),
    JSON.stringify({
      terminals: [
        { handle: "h1", agentIdentity: "claude" },
        { handle: "h2", agentIdentity: "claude" },
        { handle: "h3", agentIdentity: "codex" },
      ],
      screens: { h1: IDLE, h2: WORKING, h3: IDLE },
      workers: { r_old: [row("d1", a, "h1"), row("d2", b, "h2"), row("d3", join(tmp, "other", "wt"), "h3"), { ...row("d4", a, "h1"), dispatchStatus: "completed" }] },
    }),
  )
  return a
}

test(
  "쉬는 worker 는 앞 dispatch 를 끊고 새 Run 에 이어 붙이며, 작업 중이거나 다른 저장소 worker 는 옮기지 않는다",
  world(() => {
    const a = scene()
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.deepEqual(moved.lines, ["WORKER-MOVED h1 d1 new_h1", "WORKER-NOT-MOVED h2 d2 작업 중(working)", `WORKER-OTHER-REPO h3 d3 ${join(tmp, "other", "wt")}`])
    assert.deepEqual(moved.remaining, ["r_old"])
    const all = calls()
    const abandon = all.filter((argv) => argv[1] === "worker-abandon")
    assert.deepEqual(
      abandon.map((argv) => argv[argv.indexOf("--dispatch") + 1]),
      ["d1"],
    )
    const start = all.find((argv) => argv[1] === "worker-start" && !argv.includes("--help"))!
    assert.equal(start[start.indexOf("--terminal") + 1], "h1")
    assert.equal(start[start.indexOf("--worktree") + 1], `path:${a}`)
    assert.equal(start[start.indexOf("--run") + 1], "r_new")
    // 띄우기 기록과 보드의 worker 줄이 새 dispatch 를 가리킨다
    assert.equal(readLaunch(repo, "d1"), null)
    assert.equal(readLaunch(repo, "new_h1")?.run, "r_new")
    const item = (JSON.parse(readFileSync(join(repo, ".orch/board.json"), "utf8")).items as Json[])[0]
    assert.ok(
      item.workers.some((w: Json) => w.dispatch === "new_h1" && w.status === "working"),
      JSON.stringify(item.workers),
    )
  }),
)

test(
  "검증 worker 를 새 Run 으로 옮기면 진행 중인 검증은 담당자만 바뀌고, 중단이면 새 검증을 열고, 통과면 그대로 둔다",
  world(() => {
    for (const [end, expected] of [
      [[], ["running", false, "new_h1"]],
      [[stopped(1, "r1", "d1")], ["running", true, "new_h1"]],
      [[pass(1, "a".repeat(40))], ["passed", false, "d1"]],
    ] as const) {
      scene()
      writeFileSync(join(tmp, "spec-a.md"), verifySpec("pr: 1"))
      const orch = join(repo, ".orch")
      putRecord(orch, "feat/x", [request(1), assign(1, "r1", "d1"), ...end])
      assert.equal(moveWorkers(repo, ["r_old"], "r_new").lines[0], "WORKER-MOVED h1 d1 new_h1")
      const { status, round, assignee } = verificationState(recordEvents(orch, "feat/x"), 1)
      assert.deepEqual([status, round !== "r1", assignee?.kind === "worker" && assignee.dispatch], expected)
      assert.equal(readLaunch(repo, "new_h1")?.verification, "d1")
    }
  }),
)

test(
  "Codex 주간 상한에 이르렀으면 쉬는 Codex worker 를 새 Run 에 이어 붙이지 않는다",
  world(() => {
    scene()
    editOrca((state) => (state.workers.r_old = [{ ...row("d1", join(repo, "worktrees", "a"), "h1"), projection: { provider: { id: "codex" } } }]))
    const before = { ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR, ORCH_MACHINE_CONFIG: process.env.ORCH_MACHINE_CONFIG }
    const machine = { ORCH_MACHINE_DIR: join(tmp, "machine"), ORCH_MACHINE_CONFIG: join(tmp, "machine.json") }
    Object.assign(process.env, machine)
    try {
      codexWeekly(machine)
      assert.match(moveWorkers(repo, ["r_old"], "r_new").lines[0], /^WORKER-NOT-MOVED h1 d1 Codex 주간 사용량 88%.*orch worker relaunch/)
      assert.deepEqual(called("worker-abandon"), [])
      assert.deepEqual(called("worker-start"), [])
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }),
)

test(
  "지시서를 모르는 worker 는 끊지 않는다",
  world(() => {
    scene()
    rmSync(join(tmp, "spec-a.md"))
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.equal(moved.lines[0], "WORKER-NOT-MOVED h1 d1 지시서 모름")
    assert.equal(
      calls().some((argv) => argv[1] === "worker-abandon"),
      false,
    )
  }),
)

test(
  "현재 띄우기 기록이 없으면 같은 브랜치와 워크트리의 이전 지시서를 찾는다",
  world(() => {
    scene()
    const previous = readLaunch(repo, "d1")!
    rmSync(join(repo, ".orch/state/launched-workers/d1.json"))
    recordLaunch(repo, { ...previous, dispatch: "d_before" })
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.equal(moved.lines[0], "WORKER-MOVED h1 d1 new_h1")
    assert.equal(readLaunch(repo, "new_h1")?.spec, previous.spec)
  }),
)

test(
  "브랜치나 워크트리가 다른 이전 지시서는 사용하지 않는다",
  world(() => {
    scene()
    const previous = readLaunch(repo, "d1")!
    rmSync(join(repo, ".orch/state/launched-workers/d1.json"))
    recordLaunch(repo, { ...previous, dispatch: "d_wrong_branch", branch: "feat/b" })
    recordLaunch(repo, { ...previous, dispatch: "d_wrong_worktree", worktree: join(repo, "worktrees", "b") })
    assert.equal(moveWorkers(repo, ["r_old"], "r_new").lines[0], "WORKER-NOT-MOVED h1 d1 지시서 모름")
    assert.ok(!calls().some((argv) => argv[1] === "worker-abandon"))
  }),
)

test(
  "새 dispatch 가 끝까지 읽을 이어받기 파일에 원래 지시서와 워크트리를 적어 둔다",
  world(() => {
    const a = scene()
    moveWorkers(repo, ["r_old"], "r_new")
    const [start] = called("worker-start")
    const file = JSON.parse(/지시서 (".*") 를/.exec(start[start.indexOf("--spec") + 1])![1]) as string
    const text = readFileSync(file, "utf8")
    assert.ok(text.includes(join(tmp, "spec-a.md")), text)
    assert.ok(text.includes(a), text)
  }),
)

test(
  "주 checkout 에서 도는 worker 는 지시서를 알아도 끊지 않는다",
  world(() => {
    scene()
    recordLaunch(repo, { ...readLaunch(repo, "d1")!, worktree: repo, branch: "main" })
    editOrca((state) => (state.workers.r_old = [row("d1", repo, "h1")]))
    assert.deepEqual(moveWorkers(repo, ["r_old"], "r_new").lines, [`WORKER-OTHER-REPO h1 d1 ${repo}`])
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

// 저장소로 가는 심볼릭 링크. 가짜 git 은 실제 git 처럼 링크를 푼 경로로 답한다
function linkToRepo(): string {
  const link = join(tmp, "link")
  symlinkSync(repo, link)
  return link
}

test(
  "링크를 거친 경로로 열린 worker 도 이 저장소의 것으로 보고 옮기며, 옮기지 못하면 남겨 마지막 보고를 보인다",
  world(() => {
    const a = scene()
    const link = linkToRepo()
    editOrca((state) => (state.workers.r_old = [row("d1", join(link, "worktrees", "a"), "h1"), row("d2", join(link, "worktrees", "b"), "h2")]))
    writePending(repo, ["r_old"])
    assert.equal(oldWorkerReports(repo).lines.length, 2, "추적 기록이 없어도 이 저장소의 worker 로 찾는다")
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.deepEqual(moved.lines, ["WORKER-MOVED h1 d1 new_h1", "WORKER-NOT-MOVED h2 d2 작업 중(working)"])
    const [start] = called("worker-start")
    assert.equal(start[start.indexOf("--worktree") + 1], `path:${join(link, "worktrees", "a")}`, "Orca 가 준 표기로 워크트리를 가리킨다")
    assert.equal(readLaunch(repo, "new_h1")?.worktree, a)
    settlePending(repo, ["r_old"], moved.remaining, moved.workers)
    assert.deepEqual(pendingRuns(repo), ["r_old"])
    // 가짜 orca 는 끊은 dispatch 의 상태를 스스로 바꾸지 않는다
    editOrca((state) => (state.workers.r_old[0].dispatchStatus = "abandoned"))
    assert.match(oldWorkerReports(repo).lines.join("\n"), /^OLD-RUN-WORKER run=r_old dispatch=d2 [^\n]*$/)
  }),
)

test(
  "워크트리 폴더가 이미 없어도 git 목록에 남아 있으면 링크를 거친 경로의 worker 를 잃지 않는다",
  world(() => {
    const a = scene()
    const link = linkToRepo()
    editOrca((state) => {
      state.terminals = []
      state.workers.r_old = [row("d1", join(link, "worktrees", "a"), "h1")]
    })
    rmSync(a, { recursive: true })
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.deepEqual(moved.lines, ["WORKER-NOT-MOVED - d1 터미널 없음"])
    settlePending(repo, ["r_old"], moved.remaining, moved.workers)
    assert.deepEqual(pendingRuns(repo), ["r_old"])
    assert.match(oldWorkerReports(repo).lines.join("\n"), /^OLD-RUN-WORKER run=r_old dispatch=d1 [^\n]*$/)
  }),
)

test(
  "주 checkout 의 worker 는 worker 나 저장소의 경로가 링크를 거쳐도 끊지 않는다",
  world(() => {
    scene()
    const link = linkToRepo()
    recordLaunch(repo, { ...readLaunch(repo, "d1")!, worktree: repo, branch: "main" })
    for (const [given, at] of [
      [repo, link],
      [link, repo],
    ]) {
      editOrca((state) => (state.workers.r_old = [row("d1", at, "h1")]))
      assert.deepEqual(moveWorkers(given, ["r_old"], "r_new").lines, [`WORKER-OTHER-REPO h1 d1 ${at}`])
    }
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "띄우기 기록 폴더를 읽지 못하면 worker 를 끊지 않고 남겨 다음에 옮긴다",
  world(() => {
    const a = scene()
    editOrca((state) => (state.workers.r_old = [row("d1", a, "h1")]))
    const launched = join(repo, ".orch/state/launched-workers")
    rmSync(launched, { recursive: true })
    writeFileSync(launched, "")
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.match(moved.lines.join("\n"), /^WORKER-NOT-MOVED h1 d1 띄우기 기록 읽기 실패: [^\n]*ENOTDIR/)
    assert.deepEqual(moved.remaining, ["r_old"])
    assert.deepEqual(moved.workers, { r_old: [{ dispatch: "d1", worktree: a }] })
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "옛 Run 에 남은 worker 의 마지막 보고를 보여 주고 새 메인에 바뀐 보고만 알린다",
  world(() => {
    scene()
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    settlePending(repo, ["r_old"], moved.remaining, moved.workers)
    const file = join(tmp, "orca.json")
    const state = JSON.parse(readFileSync(file, "utf8"))
    // 마무리 직후에도 옛 Run 에 남은 완료 보고를 읽는다.
    state.workers.r_old = state.workers.r_old.filter((worker: Json) => worker.dispatchId !== "d1")
    state.workers.r_old[0].dispatchStatus = "completed"
    state.inboxes = {
      "run:r_old": [
        ...Array.from({ length: 200 }, () => ({ type: "status", dispatch_id: "d3", body: "다른 저장소" })),
        { id: "msg_stop_idle", type: "escalation", dispatch_id: "d2", payload: { stopReason: "finished" }, body: "Orca 가 만든 대기 알림" },
        { type: "heartbeat", dispatch_id: "d2", body: "보고가 아님" },
        { id: "msg_done", type: "worker_done", payload: { dispatchId: "d2" }, body: "준비됨 #42" },
        { type: "status", dispatch_id: "d2", body: "오래된 보고" },
      ],
    }
    writeFileSync(file, JSON.stringify(state))
    const report = oldWorkerReports(repo)
    assert.deepEqual(report.errors, [])
    assert.equal(report.lines.length, 1)
    assert.match(report.lines[0], /^OLD-RUN-WORKER run=r_old dispatch=d2 worktree=.*\/b" 마지막 보고=worker_done msg_done 준비됨 #42$/)
    assert.deepEqual(notifyOldWorkers(repo, "r_new"), [])
    assert.deepEqual(notifyOldWorkers(repo, "r_new"), [])
    assert.equal(calls().filter((argv) => argv[1] === "send").length, 1)
    state.inboxes["run:r_old"].unshift({ id: "msg_ready", type: "status", from_handle: "h2", body: "새 보고" })
    writeFileSync(file, JSON.stringify(state))
    assert.deepEqual(notifyOldWorkers(repo, "r_new"), [])
    const sends = calls().filter((argv) => argv[1] === "send")
    assert.equal(sends.length, 2)
    assert.equal(sends[1][sends[1].indexOf("--to") + 1], "run:r_new")
    assert.match(sends[1][sends[1].indexOf("--body") + 1], /msg_ready 새 보고/)
    // 같은 터미널을 앞 dispatch 가 썼다면 id 가 빠진 보고를 어느 쪽에도 붙이지 않는다.
    state.workers.r_old.push({ ...row("d_before", join(repo, "worktrees", "b"), "h2"), dispatchStatus: "completed" })
    writeFileSync(file, JSON.stringify(state))
    assert.match(oldWorkerReports(repo).lines[0], /worker_done msg_done 준비됨 #42$/)
    assert.ok(!calls().some((argv) => argv[1] === "check"))
  }),
)

test(
  "앞 Run 의 worker 목록을 읽지 못하면 그 Run 을 남겨 다시 옮긴다",
  world(() => {
    scene()
    writePending(repo, ["r_gone", "r_keep"])
    const moved = moveWorkers(repo, ["r_gone"], "r_new")
    assert.match(moved.lines[0], /^WORKER-LIST-FAIL r_gone /)
    settlePending(repo, ["r_gone"], moved.remaining)
    assert.deepEqual(pendingRuns(repo).sort(), ["r_gone", "r_keep"])
    settlePending(repo, ["r_gone"], [])
    assert.deepEqual(pendingRuns(repo), ["r_keep"])
    assert.equal(existsSync(join(repo, ".orch/state/takeover.json")), true)
  }),
)

test(
  "브랜치 줄이 없는 이 저장소 워크트리의 worker 는 다른 저장소로 보지 않고 남겨 다음에 옮긴다",
  world(() => {
    scene()
    worktrees = "detached"
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.deepEqual(moved.lines, [
      "WORKER-NOT-MOVED h1 d1 워크트리의 브랜치를 모른다(rebase 중이거나 detached)",
      "WORKER-NOT-MOVED h2 d2 워크트리의 브랜치를 모른다(rebase 중이거나 detached)",
      `WORKER-OTHER-REPO h3 d3 ${join(tmp, "other", "wt")}`,
    ])
    settlePending(repo, ["r_old"], moved.remaining, moved.workers)
    assert.deepEqual(pendingRuns(repo), ["r_old"])
    assert.equal(oldWorkerReports(repo).lines.length, 2)
    worktrees = "ok"
    assert.equal(moveWorkers(repo, pendingRuns(repo), "r_new").lines[0], "WORKER-MOVED h1 d1 new_h1")
  }),
)

test(
  "워크트리 목록을 읽지 못하면 worker 를 다른 저장소로 보지 않고 Run 을 남겨 다시 옮긴다",
  world(() => {
    scene()
    worktrees = "fail"
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.deepEqual(moved.lines, ["WORKER-LIST-FAIL worktrees fatal: 잠깐 읽지 못함"])
    settlePending(repo, ["r_old"], moved.remaining, moved.workers)
    assert.deepEqual(pendingRuns(repo), ["r_old"])
    assert.deepEqual(oldWorkerReports(repo).errors, ["OLD-RUN-READ-FAIL worktrees fatal: 잠깐 읽지 못함"])
    worktrees = "ok"
    assert.equal(moveWorkers(repo, pendingRuns(repo), "r_new").lines[0], "WORKER-MOVED h1 d1 new_h1")
  }),
)

test(
  "워크트리 목록을 읽지 못하면 옮길 Run 을 모두 남기고, 앞서 추적하던 worker 를 잃지 않는다",
  world(() => {
    const a = scene()
    editOrca((state) => (state.workers.r_older = [row("d5", a, "h1")]))
    // d_ended 는 worker 목록에서는 이미 끝나 추적 기록에만 남은 dispatch 다
    writePending(repo, ["r_old", "r_older"], { r_old: [{ dispatch: "d_ended", worktree: a }] })
    worktrees = "fail"
    const moved = moveWorkers(repo, pendingRuns(repo), "r_new")
    assert.deepEqual(moved.lines, ["WORKER-LIST-FAIL worktrees fatal: 잠깐 읽지 못함"], "Run 마다 같은 실패를 되풀이하지 않는다")
    settlePending(repo, pendingRuns(repo), moved.remaining, moved.workers)
    assert.deepEqual(pendingRuns(repo), ["r_old", "r_older"])
    assert.match(oldWorkerReports(repo).lines.join("\n"), / dispatch=d_ended /)
  }),
)

test(
  "넘겨받는 Run 자신의 worker 는 옮길 목록에 들어 있어도 끊지 않는다",
  world(() => {
    scene()
    assert.deepEqual(moveWorkers(repo, ["r_old"], "r_old"), { lines: [], remaining: [], workers: {} })
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "옮길 Run 이 없으면 터미널 목록을 읽지 못해도 실패로 알리지 않는다",
  world(() => {
    scene()
    answers.list = offline
    assert.deepEqual(moveWorkers(repo, [], "r_new"), { lines: [], remaining: [], workers: {} })
  }),
)

test(
  "터미널 목록을 읽지 못하면 worker 를 끊지 않고 넘겨받는 Run 을 뺀 모두를 남긴다",
  world(() => {
    scene()
    answers.list = offline
    const moved = moveWorkers(repo, ["r_old", "r_new"], "r_new")
    assert.match(moved.lines[0], /^WORKER-LIST-FAIL terminals /)
    assert.deepEqual(moved.remaining, ["r_old"])
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "dispatch id 를 읽지 못한 행은 건너뛰고, 워크트리를 읽지 못한 행은 지금 폴더의 worker 로 보지 않는다",
  world(() => {
    const a = scene()
    editOrca((state) => {
      state.workers.r_old = [{ ...row("", a, "h1"), dispatchId: 5 }, row("", a, "h1"), { ...row("d5", a, "h1"), resource: {} }]
    })
    const cwd = process.cwd()
    process.chdir(a)
    try {
      assert.deepEqual(moveWorkers(repo, ["r_old"], "r_new").lines, ["WORKER-OTHER-REPO h1 d5 -"])
    } finally {
      process.chdir(cwd)
    }
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "에이전트가 없거나 끊긴 터미널의 worker 는 끊지 않고 남긴다",
  world(() => {
    for (const terminal of [{ handle: "h1" }, { handle: "h1", agentIdentity: "claude", connected: false }, { handle: "h9", agentIdentity: "claude" }]) {
      const a = scene()
      editOrca((state) => {
        state.terminals = [terminal]
        state.workers.r_old = [row("d1", a, "h1")]
      })
      const moved = moveWorkers(repo, ["r_old"], "r_new")
      assert.deepEqual(moved.lines, ["WORKER-NOT-MOVED - d1 터미널 없음"])
      assert.deepEqual(moved.workers, { r_old: [{ dispatch: "d1", worktree: a }] })
    }
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "화면을 읽지 못한 worker 는 쉬는 것으로 보지 않고 끊지 않는다",
  world(() => {
    scene()
    answers.read = offline
    assert.equal(moveWorkers(repo, ["r_old"], "r_new").lines[0], "WORKER-NOT-MOVED h1 d1 작업 중(unknown)")
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "띄우기 기록의 브랜치나 워크트리가 지금과 다르면 그 지시서로 이어 붙이지 않는다",
  world(() => {
    scene()
    const recorded = readLaunch(repo, "d1")!
    for (const wrong of [{ branch: "feat/b" }, { worktree: join(repo, "worktrees", "b") }]) {
      recordLaunch(repo, { ...recorded, ...wrong })
      assert.equal(moveWorkers(repo, ["r_old"], "r_new").lines[0], "WORKER-NOT-MOVED h1 d1 지시서 모름", JSON.stringify(wrong))
    }
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "브랜치를 적지 않은 띄우기 기록도 워크트리가 같으면 그 지시서를 쓴다",
  world(() => {
    scene()
    recordLaunch(repo, { ...readLaunch(repo, "d1")!, branch: null })
    assert.equal(moveWorkers(repo, ["r_old"], "r_new").lines[0], "WORKER-MOVED h1 d1 new_h1")
  }),
)

test(
  "자기 띄우기 기록의 지시서를 같은 브랜치의 더 새 기록보다 먼저 쓴다",
  world(() => {
    scene()
    const own = readLaunch(repo, "d1")!
    const newer = join(tmp, "spec-newer.md")
    writeFileSync(newer, "# newer\n브랜치: `feat/a`\n")
    recordLaunch(repo, { ...own, dispatch: "d_newer", spec: newer })
    moveWorkers(repo, ["r_old"], "r_new")
    assert.equal(readLaunch(repo, "new_h1")?.spec, own.spec)
  }),
)

test(
  "worker-start 가 --terminal 과 --worktree 를 모두 받는다고 답할 때만 앞 dispatch 를 끊는다",
  world(() => {
    scene()
    const help = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
    for (const answer of [help("--worktree <sel>"), help("--terminal <handle>"), help("--terminal <handle> --worktree <sel>", 1)]) {
      answers.help = answer
      assert.equal(moveWorkers(repo, ["r_old"], "r_new").lines[0], "WORKER-NOT-MOVED h1 d1 CLI 가 이어 붙이기를 모른다", answer.stdout)
    }
    assert.deepEqual(called("worker-abandon"), [])
  }),
)

test(
  "앞 dispatch 를 끊지 못하면 새 dispatch 를 띄우지 않는다",
  world(() => {
    scene()
    answers["worker-abandon"] = offline
    const moved = moveWorkers(repo, ["r_old"], "r_new")
    assert.match(moved.lines[0], /^WORKER-NOT-MOVED h1 d1 abandon 실패: /)
    assert.deepEqual(called("worker-start"), [])
    assert.equal(readLaunch(repo, "d1")?.run, "r_old")
  }),
)

test(
  "worker-start 가 실패했거나 새 dispatch id 를 답하지 않으면 옮긴 것으로 적지 않고 남긴다",
  world(() => {
    const a = scene()
    editOrca((state) => (state.workers.r_old = [row("d1", a, "h1")]))
    for (const answer of [out({ ok: true, result: { dispatch: { id: "new_h1" } } }, 1), out({ ok: true, result: { dispatch: { id: 5 } } }), out({ ok: true, result: {} })]) {
      answers["worker-start"] = answer
      const moved = moveWorkers(repo, ["r_old"], "r_new")
      assert.match(moved.lines[0], /^WORKER-MOVE-FAIL h1 /, answer.stdout)
      assert.equal(moved.lines.length, 1, "옮겼다는 줄이 함께 나오지 않는다")
      assert.deepEqual(moved.remaining, ["r_old"])
      assert.deepEqual(moved.workers, { r_old: [{ dispatch: "d1", worktree: a }] })
      assert.equal(readLaunch(repo, "d1")?.run, "r_old")
    }
  }),
)

test(
  "새 dispatch id 와 task id 를 답의 다른 칸에서도 읽고, task id 가 없으면 비워 둔다",
  world(() => {
    for (const [result, task] of [
      [{ dispatch: { id: "" }, dispatchId: "new_h1", taskId: "t9" }, "t9"],
      [{ dispatchId: "new_h1" }, null],
    ] as const) {
      scene()
      answers["worker-start"] = out({ ok: true, result })
      assert.equal(moveWorkers(repo, ["r_old"], "r_new").lines[0], "WORKER-MOVED h1 d1 new_h1")
      assert.equal(readLaunch(repo, "new_h1")?.task, task)
    }
  }),
)

test(
  "추적 기록이 없는 Run 도 이 저장소의 살아 있는 worker 만 찾아 마지막 보고를 보인다",
  world(() => {
    const a = scene()
    editOrca((state) => {
      state.workers.r_old.unshift({ dispatchStatus: "running", resource: { worktreeId: `w::${a}` } })
      state.inboxes = { "run:r_old": [null, { id: "m1", type: "status", from_handle: "dispatch:d2", body: "반쯤 했다" }] }
    })
    writePending(repo, ["r_old"])
    const { lines, errors } = oldWorkerReports(repo)
    assert.deepEqual(errors, [])
    assert.equal(lines.length, 2)
    assert.match(lines[0], / dispatch=d1 .* 마지막 보고=-$/)
    assert.match(lines[1], / dispatch=d2 .* 마지막 보고=status m1 반쯤 했다$/)
  }),
)

test(
  "두 dispatch 가 함께 쓴 터미널의 id 없는 보고는 어느 쪽에도 붙이지 않고, 같은 dispatch 의 행이 겹치면 붙인다",
  world(() => {
    scene()
    const b = join(repo, "worktrees", "b")
    writePending(repo, ["r_old"])
    for (const [first, expected] of [
      [{ ...row("d_before", b, "h2"), dispatchStatus: "completed" }, "-"],
      [row("d2", b, "h2"), "status m1 누구의 것인가"],
    ] as const) {
      editOrca((state) => {
        state.workers.r_old = [first, row("d2", b, "h2")]
        state.inboxes = { "run:r_old": [{ id: "m1", type: "status", from_handle: "h2", body: "누구의 것인가" }] }
      })
      assert.deepEqual(
        oldWorkerReports(repo).lines.map((line) => line.split("마지막 보고=")[1]),
        [expected],
      )
    }
  }),
)

test(
  "옛 Run 의 worker 목록이나 메일함을 읽지 못하면 보고가 없는 것으로 보지 않고 실패를 알린다",
  world(() => {
    const a = scene()
    writePending(repo, ["r_gone"], { r_gone: [{ dispatch: "d1", worktree: a }] })
    const gone = oldWorkerReports(repo)
    assert.equal(gone.lines.length, 1, "추적하던 worker 는 그대로 보인다")
    assert.match(gone.errors.join("\n"), /^OLD-RUN-READ-FAIL r_gone workers .*offline/)
    writePending(repo, ["r_old"])
    for (const answer of [offline, out({ ok: true, result: {} })]) {
      answers.inbox = answer
      const { lines, errors } = oldWorkerReports(repo)
      assert.equal(lines.length, 2)
      assert.match(errors.join("\n"), /^OLD-RUN-READ-FAIL r_old inbox [^\n]+$/, answer.stdout)
    }
    editOrca((state) => (state.workers.r_old = []))
    assert.deepEqual(oldWorkerReports(repo), { lines: [], errors: [] }, "볼 worker 가 없으면 메일함을 읽지 않는다")
  }),
)

test(
  "워크트리 목록을 읽지 못해도 살아 있는 worker 가 모두 추적 기록에 있으면 실패로 알리지 않는다",
  world(() => {
    const a = scene()
    editOrca((state) => (state.workers.r_old = [row("d1", a, "h1")]))
    writePending(repo, ["r_old"], { r_old: [{ dispatch: "d1", worktree: a }] })
    worktrees = "fail"
    assert.deepEqual(oldWorkerReports(repo).errors, [])
  }),
)

test(
  "옛 Run 의 worker 알림을 보내지 못하면 보낸 것으로 적지 않고 다음에 다시 보낸다",
  world(() => {
    scene()
    writePending(repo, ["r_old"])
    answers.send = offline
    assert.match(notifyOldWorkers(repo, "r_new").join("\n"), /^NOTICE-FAIL OLD-RUN-WORKER /)
    answers = {}
    const failed = called("send").length
    assert.deepEqual(notifyOldWorkers(repo, "r_new"), [])
    assert.equal(called("send").length, failed + 1)
  }),
)

test(
  "옛 Run 에 남은 worker 가 그대로여도 메인이 바뀌면 새 메인에게 다시 알린다",
  world(() => {
    scene()
    writePending(repo, ["r_old"])
    for (const main of ["r_new", "r_newer"]) assert.deepEqual(notifyOldWorkers(repo, main), [])
    assert.deepEqual(
      called("send").map((argv) => argv[argv.indexOf("--to") + 1]),
      ["run:r_new", "run:r_newer"],
    )
  }),
)

test(
  "옛 Run 의 worker 목록을 한때 읽지 못해도 오류만 알리거나, 다시 읽힌 뒤 같은 목록을 또 알리지 않는다",
  world(() => {
    scene()
    writePending(repo, ["r_old"])
    notifyOldWorkers(repo, "r_new")
    answers["worker-list"] = offline
    assert.match(notifyOldWorkers(repo, "r_new").join("\n"), /^OLD-RUN-READ-FAIL r_old workers /)
    answers = {}
    assert.deepEqual(notifyOldWorkers(repo, "r_new"), [])
    assert.equal(called("send").length, 1)
  }),
)

test(
  "옛 Run 의 worker 가 모두 사라지면 빈 알림을 보내지 않고, 다시 나타나면 다시 알린다",
  world(() => {
    scene()
    writePending(repo, ["r_old"])
    const { r_old: rows } = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")).workers
    for (const [now, sent] of [
      [rows, 1],
      [[], 1],
      [rows, 2],
    ] as const) {
      editOrca((state) => (state.workers.r_old = now))
      assert.deepEqual(notifyOldWorkers(repo, "r_new"), [])
      assert.equal(called("send").length, sent)
    }
  }),
)

test(
  "앞 메인에게는 사용자 확인을 받고 넘겨받은 때만 알리고, 알림 실패를 결과에 남긴다",
  world(() => {
    scene()
    const main = "MAIN-TAKEN r_new from=r_old"
    assert.deepEqual(announce(repo, "r_new", ["r_old"], null, "r_old"), [main], "메인이 없어 자동으로 넘겨받았다")
    assert.deepEqual(announce(repo, "r_new", ["r_old"], "네", null), [main], "알릴 앞 메인이 없다")
    assert.deepEqual(called("send"), [])
    assert.deepEqual(announce(repo, "r_new", ["r_old"], "네", "r_old"), [main])
    const [sent] = called("send")
    assert.equal(sent[sent.indexOf("--to") + 1], "run:r_old")
    answers.send = offline
    const [, failed] = announce(repo, "r_new", ["r_old"], "네", "r_old")
    assert.match(failed ?? "", /^NOTICE-FAIL MAIN-TAKEN /)
  }),
)

test("앞 코디네이터 터미널은 끝난 것만 없는 것으로 보고, 일하는 화면이거나 마지막 출력 시각을 모르면 일하는 것으로 본다", () => {
  const now = 10_000_000
  const quiet = { agentIdentity: "claude", connected: true, status: "running", lastOutputAt: 1 }
  const kind = (row: Json, screen: string | null = "idle") => judgeActivity({ ...quiet, ...row }, screen, now, 60_000).kind
  assert.equal(kind({}), "idle")
  assert.equal(kind({ status: "exited" }), "gone")
  assert.equal(kind({}, "working"), "active")
  assert.equal(kind({}, "permission"), "active")
  for (const lastOutputAt of [undefined, "1", Number.NaN, 0]) assert.equal(kind({ lastOutputAt }), "active", String(lastOutputAt))
  for (const agentIdentity of [undefined, null, ""]) assert.equal(kind({ agentIdentity }), "gone", String(agentIdentity))
  assert.equal(kind({ connected: false }), "gone")
  assert.equal(judgeActivity(undefined, null, now, 60_000).kind, "gone", "터미널 목록에 없다")
  assert.equal(kind({ lastOutputAt: now - 59_999 }), "active")
  assert.equal(kind({ lastOutputAt: now - 60_000 }), "idle", "한도를 채웠다")
})

test(
  "터미널 목록을 읽지 못하면 앞 코디네이터가 끝난 것으로 보지 않고, 읽었는데 없으면 끝난 것으로 본다",
  world(() => {
    scene()
    for (const answer of [offline, out({ ok: true, result: {} })]) {
      answers.list = answer
      assert.equal(coordinatorActivity("h1").kind, "unknown", answer.stdout)
    }
    answers.list = out({ ok: true, result: { terminals: [null, { handle: "h2", agentIdentity: "claude", lastOutputAt: Date.now() }] } })
    // 닫힌 터미널은 화면도 읽지 못한다. 그래도 끝난 것이다
    answers.read = offline
    assert.equal(coordinatorActivity("h1").kind, "gone")
  }),
)

test(
  "잘린 터미널 목록에 앞 코디네이터가 없으면 끝난 것으로 보지 않고, 있으면 그 행으로 판단한다",
  world(() => {
    scene()
    const list = (...terminals: Json[]) => out({ ok: true, result: { terminals, truncated: true } })
    answers.list = list({ handle: "h2", agentIdentity: "claude", lastOutputAt: Date.now() })
    assert.equal(coordinatorActivity("h1").kind, "unknown")
    for (const [found, kind] of [
      [{ lastOutputAt: Date.now() }, "active"],
      [{ lastOutputAt: 1 }, "idle"],
      [{ connected: false }, "gone"],
    ] as const) {
      answers.list = list({ handle: "h1", agentIdentity: "claude", ...found })
      assert.equal(coordinatorActivity("h1").kind, kind)
    }
  }),
)

test(
  "출력이 멈춘 앞 코디네이터의 화면을 읽지 못하면 쉬는 것으로 보지 않는다",
  world(() => {
    scene()
    editOrca((state) => (state.terminals = [{ handle: "h1", agentIdentity: "claude", lastOutputAt: 1 }]))
    assert.equal(coordinatorActivity("h1").kind, "idle")
    answers.read = offline
    assert.equal(coordinatorActivity("h1").kind, "unknown")
  }),
)

test(
  "앞 코디네이터에게 옮긴 것을 알렸으면 이유가 없고, 알리지 못했으면 이유를 돌려준다",
  world(() => {
    scene()
    assert.equal(notifyMoved("h1", "h2", "r_old", repo), null)
    answers.send = offline
    assert.match(notifyMoved("h1", "h2", "r_old", repo) ?? "", /offline/)
  }),
)
