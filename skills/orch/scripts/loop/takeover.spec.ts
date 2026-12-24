// loop/takeover.ts 의 worker 옮기기를 임시 저장소와 가짜 orca, 가짜 git 으로 본다. 자식 프로세스를 띄우지 않고 Orca 에도 닿지 않는다.
// 가짜 git 은 저장소 위치와 `worktree list --porcelain` 만 답한다. 워크트리 목록은 setup 이 만든 두 워크트리(a, b)다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { assign, pass, putRecord, recordEvents, request, stopped } from "../../tests/fixtures/verification-events.ts"
import { verifySpec } from "../../tests/fixtures/verification-specs.ts"
import { verificationState } from "../core/verification.ts"
import { readLaunch, recordLaunch } from "../lib/launch/launched.ts"
import { withRun } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { repoGit, repoTop } from "../../tests/helpers/repo-git.ts"
import { moveWorkers, notifyOldWorkers, oldWorkerReports, pendingRuns, settlePending, writePending } from "./takeover.ts"

const out = (value: unknown, code = 0): RunResult => ({ code, stdout: `${JSON.stringify(value)}\n`, stderr: "", timedOut: false })
// 가짜가 모르는 명령. 테스트마다 비었는지 본다
let refused: string[][] = []
// 가짜 git 의 워크트리 목록. detached 는 rebase 중처럼 브랜치 줄이 없는 것, fail 은 목록 조회 실패다
let worktrees: "ok" | "detached" | "fail" = "ok"
const refuse = (argv: string[]): RunResult => (refused.push(argv), { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false })

// orca.json 의 상태로 답하는 가짜 orca. 받은 인자는 calls 에 남긴다
let orcaCalls: string[][] = []
function fakeOrca(argv: string[]): RunResult {
  orcaCalls.push(argv)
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
