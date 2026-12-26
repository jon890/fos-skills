// 임시 저장소와 가짜 Orca 로 명령 경계의 거절, 우회, 기존 기록 호환을 본다.
// 프로세스를 띄우지 않는다. 가짜 Orca 와 git, ps 는 함수로 답하고(lib/proc.ts 의 withRun), 명령은 진입점(bin/orch.ts)의 main 을
// 이 프로세스에서 불러 진입점이 고른 스크립트의 main 까지 돈다(tests/helpers/entry-start.ts 의 startScript).
// 자식 프로세스로 우회를 넘기는 체인은 같은 프로세스 경계(withInProcessChild)로 부른다. 다른 pid 의 영수증 확인은 "자식 우회는 비밀값" 테스트가 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { after, beforeEach } from "node:test"
import { test, withRepoPathGit } from "../../../tests/helpers/repo-path-test.ts"
import { inheritOverride, loopCaller, overrideHash, withInProcessChild, withLoopCaller } from "./main-guard-context.ts"
import { callerRun, dispatchRepo, guardWrite, mainDoctorLines } from "./main-guard.ts"
import { allLaunches, forgetLaunch, readLaunch, recordLaunch } from "../launch/launched.ts"
import { recordHistory } from "../launch/launch-history.ts"
import { registerRun, writeLoop } from "./loop.ts"
import { orchDir } from "../paths.ts"
import { childEnv, withRun, withRunAsync } from "../proc.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { portCallLine } from "../../../tests/fixtures/github-memory.ts"
import { memoryOf } from "../../../tests/fixtures/github-spec.ts"
import { withGitHub } from "../github/port.ts"
import type { PrFacts } from "../github/port.ts"
import { main as orch } from "../../../bin/orch.ts"
import { main as boardEdit } from "../../board/board-edit.ts"
import { main as boardSync } from "../../board/board-sync.ts"
import { freshReference, SCRIPTS, startScript } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import type { InProcessResult } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import type { GitExecOptions } from "../../../../../modules/kit/git-exec.ts"

const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-main-guard-")))
const originalEnv = { ...process.env }
const orca = join(root, "orca")
const state = join(root, "state.json")
const log = join(root, "calls.jsonl")
// 진입점이 부르는 명령의 홈. 보드 위치를 찾지 못해도 사용자의 홈 보드에 닿지 않는다
const home = join(root, "home")

type GuardState = {
  caller?: string | null
  worktree?: string
  runs?: unknown[]
  terminals?: unknown[]
  mismatch?: boolean
  slowOnce?: boolean
  showFailOnce?: boolean
  offline?: boolean
  fail?: string
}

// 가짜 Orca. 받은 인자를 log 에 남기고 state 파일의 설정대로 답한다.
// slowOnce 는 run-current 가 한 번 3초 멈추는 Orca 다. 호출자가 그보다 짧은 시간 한도를 주면 시간 초과로 답한다
function fakeOrca(argv: string[], opts: RunOptions): RunResult {
  const a = argv.slice(1)
  const s = JSON.parse(readFileSync(state, "utf8")) as GuardState
  writeFileSync(log, JSON.stringify(a) + "\n", { flag: "a" })
  const reply = (code: number, body: unknown, stderr = ""): RunResult => ({ code, stdout: body === undefined ? "" : JSON.stringify(body), stderr, timedOut: false })
  if (a[1] === "worker-show" && s.showFailOnce) {
    writeFileSync(state, JSON.stringify({ ...s, showFailOnce: false }))
    return reply(1, { ok: false, error: "transient" })
  }
  let result: unknown = {}
  if (a[1] === "run-list")
    result = {
      runs: s.runs ?? [
        { id: "main", coordinator_handle: "tm" },
        { id: "other", coordinator_handle: "to" },
      ],
    }
  else if (a[0] === "terminal" && a[1] === "list")
    result = {
      terminals: s.terminals ?? [
        { handle: "tm", agentIdentity: "codex" },
        { handle: "to", agentIdentity: "codex" },
      ],
    }
  else if (a[1] === "run-current" && s.mismatch) return reply(1, undefined, "TERMINAL-HANDLE-MISMATCH 현재 창: focused. export ORCA_TERMINAL_HANDLE=focused\n")
  else if (a[1] === "run-current" && s.slowOnce) {
    writeFileSync(state, JSON.stringify({ ...s, slowOnce: false }))
    if (opts.timeoutMs !== undefined && opts.timeoutMs < 3_000) return { code: 124, stdout: "", stderr: "", timedOut: true }
  } else if (a[1] === "run-current") result = { run: s.caller === null ? null : { id: s.caller } }
  else if (a[1] === "send") result = { message: { id: "notice" } }
  else if (a[1] === "worker-show") result = { dispatch: { id: "old", runId: "other", status: "running" }, worker: { worktreeId: s.worktree, agentTerminalHandle: "tw" } }
  if (s.offline || s.fail === a[1]) return reply(1, { ok: false, error: "fake failure" })
  return reply(0, { ok: true, result })
}

// 루프 프로세스로 보이는 pid. 정해 두면 ps 가 그 pid 를 부모 없는 orch-loop 프로세스로 답한다(main-guard-context.ts 의 loopAncestor)
let loopPid: number | null = null
const LOOP_IDENTITY = "Mon Dec 14 00:00:00 2026 node fake-orch-loop.ts"

// 가짜 Orca, 저장소 위치를 묻는 git, 브랜치 이름 검사, 루프 pid 의 ps 에 답한다. 나머지는 refuse 로 넘긴다
function answer(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  if (argv[0] === orca) return fakeOrca(argv, opts)
  const name = basename(argv[0])
  if (name === "git" && argv[1] === "check-ref-format") return { code: 0, stdout: `${argv.at(-1)}\n`, stderr: "", timedOut: false }
  if (name === "ps" && loopPid !== null && argv[argv.indexOf("-p") + 1] === String(loopPid)) return { code: 0, stdout: `1 ${LOOP_IDENTITY}\n`, stderr: "", timedOut: false }
  return repoGit(refuse)(argv, opts)
}

// 거절한 자식 실행. 제품 코드가 몰래 프로세스를 띄우려 하면 남는다
let refused: string[][] = []

const refuse: Runner = (argv) => {
  refused.push(argv)
  return { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
}

const runner: Runner = (argv, opts = {}) => answer(argv, opts, refuse)
// 보드 위치를 찾는 가벼운 git(modules/kit/git-exec.ts)도 같은 가짜로 답한다. 실제 git 이 가짜 저장소를 밖으로 읽어 사용자의 홈 보드를 쓰지 않게 한다
const gitExec = (args: string[], opts: GitExecOptions) => runner(["git", ...args], { cwd: opts.cwd })
const faked = <T>(action: () => T): T => withGitExec(gitExec, () => withRun(runner, () => withRunAsync(async (argv, opts) => runner(argv, opts), action)))

// 테스트 몸통을 가짜 실행 안에서 부른다
function it(name: string, body: () => unknown): void {
  test(name, async () => {
    await faked(body)
    assert.deepEqual(refused, [], "제품 코드가 프로세스를 띄우려 하지 않는다")
  })
}

// 진입점의 main 을 이 프로세스에서 부르고 진입점이 고른 스크립트의 main 까지 돈다.
// 작업 폴더는 --repo 의 저장소(없으면 이 테스트의 저장소)다. 진입점은 작업 폴더의 설정으로 문맥을 채우므로 실제 checkout 에서 부르지 않는다
async function cli(args: string[]): Promise<InProcessResult> {
  const at = args.indexOf("--repo")
  const cwd = at >= 0 ? args[at + 1] : repo
  // 진입점은 설정 참고 파일이 없으면 생성기를 자식 프로세스로 띄운다. 지금 번들의 참고 파일을 미리 둔다
  freshReference(join(cwd, ".orch"))
  const r = await inProcess(() => withGitExec(gitExec, () => orch(args, startScript)), {
    cwd: at >= 0 ? args[at + 1] : repo,
    runner: answer,
    env: { HOME: home, ORCH_SCRIPTS_DIR: SCRIPTS, ORCH_ENTRY_HOP: undefined, ORCH_CONTEXT: undefined, ORCH_OUTPUT: undefined },
  })
  assert.deepEqual(r.spawned, [], `${args.slice(0, 2).join(" ")} 가 프로세스를 띄우려 하지 않는다`)
  return r
}

let repo: string
let counter = 0
const settings = (extra: GuardState = {}) => writeFileSync(state, JSON.stringify({ caller: "other", worktree: repo, ...extra }))

const calls = () =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    : []

// git init 대신 .git 폴더 하나로 저장소를 만든다(tests/helpers/repo-git.ts)
const gitRepo = (dir: string) => mkdirSync(join(dir, ".git"), { recursive: true })

beforeEach(() => {
  repo = join(root, `repo-${counter++}`)
  gitRepo(repo)
  withRepoPathGit(() => {
    registerRun(repo, "main", null, false, "tm", "2026-11-17T00:00:00Z")
    registerRun(repo, "other", null, false, "to", "2026-11-17T01:00:00Z")
  })
  settings()
  writeFileSync(log, "")
  refused = []
  loopPid = null
  delete process.env.ORCH_MAIN_GUARD_RECEIPT
  delete process.env.ORCH_LOOP_CALLER
  delete process.env.ORCA_AGENT_PANE
  delete process.env.ORCA_PANE_KEY
  delete process.env.ORCH_LOOP_BOUND
  delete process.env.CLAUDE_ENV_FILE
  process.env.ORCA_TERMINAL_HANDLE = "bound-coordinator"
  process.env.ORCA = orca
})
after(() => {
  process.env = originalEnv
  rmSync(root, { recursive: true, force: true })
})

it("다른 Run 의 쓰기는 메인과 요청 명령을 알리고 쓰기 없이 거절한다", () => {
  const gate = guardWrite(repo, "worker launch", undefined)
  assert.equal(gate.code, 1)
  assert.equal(
    calls().some((a) => a[1] === "send"),
    false,
  )
  assert.deepEqual(allLaunches(repo), [])
})

it("메인과 Run 없는 사람 셸은 통과하며 메인 조회 실패도 사람 셸은 막지 않는다", () => {
  for (const caller of ["main", null]) {
    settings({ caller })
    assert.equal(guardWrite(repo, "board set", undefined).code, 0)
  }
  settings({ caller: null, fail: "run-list" })
  assert.equal(guardWrite(repo, "board set", undefined).code, 0)
})

it("등록 없는 저장소는 Orca 조회 없이 허용하고 새 기록 표지의 main 은 null 이다", () => {
  const empty = join(root, "empty")
  mkdirSync(empty, { recursive: true })
  const gate = guardWrite(empty, "worker launch", undefined)
  assert.equal(gate.code, 0)
  if (gate.code === 0) assert.equal(gate.stamp.main, null)
  assert.deepEqual(calls(), [])
})

it("Run 이 묶인 세션의 메인 조회 실패와 호출자 조회 실패는 쓰기를 막는다", () => {
  settings({ fail: "run-list" })
  assert.equal(guardWrite(repo, "board set", undefined).code, 1)
  settings({ fail: "run-current" })
  assert.equal(guardWrite(repo, "board set", undefined).code, 1)
})

const paneRow = (handle: string, tabId: string, leafId: string, worktreePath: string) => ({ handle, tabId, leafId, worktreePath, connected: true, agentIdentity: "codex" })

it("핸들이 어긋나면 run-current 를 이 세션 pane 의 핸들로 부르고 화면의 창으로 묶지 않는다", () => {
  process.env.ORCA_AGENT_PANE = "agent-tab:agent-leaf"
  process.env.ORCA_PANE_KEY = "screen-tab:agent-leaf"
  settings({ terminals: [paneRow("focused", "screen-tab", "agent-leaf", repo), paneRow("own", "agent-tab", "agent-leaf", repo)] })
  const caller = callerRun()
  assert.equal(caller.kind, "caller")
  if (caller.kind !== "caller") return
  assert.equal(caller.run, "other")
  assert.equal(process.env.ORCA_TERMINAL_HANDLE, "own")
  const current = calls().filter((row) => row[1] === "run-current")
  assert.equal(current.length, 1)
  assert.equal(current[0][current[0].indexOf("--from") + 1], "own")
  assert.equal(
    calls().some((row) => row[1] === "run-use" || row.includes("focused")),
    false,
  )
})

it("이 세션의 pane 을 확인할 수 없으면 다른 터미널로 Run 을 옮기기 전에 사람에게 확인하도록 안내한다", () => {
  process.env.ORCA_AGENT_PANE = "agent-tab:agent-leaf"
  process.env.ORCA_PANE_KEY = "screen-tab:agent-leaf"
  settings({ mismatch: true, terminals: [paneRow("focused", "screen-tab", "agent-leaf", repo)] })
  const caller = callerRun()
  assert.equal(caller.kind, "unknown")
  if (caller.kind !== "unknown") return
  assert.match(caller.error, /다른 터미널로 run-use 하지 말고 사람에게 확인/)
  assert.doesNotMatch(caller.error, /focused|export/)
  assert.equal(process.env.ORCA_TERMINAL_HANDLE, "bound-coordinator")
  assert.equal(
    calls().some((row) => row[1] === "run-current"),
    true,
  )
  assert.equal(
    calls().some((row) => row[1] === "run-list" || row[1] === "run-use"),
    false,
  )
})

it("Orca 가 핸들 어긋남을 직접 반환해도 화면의 핸들을 복구 안내에 옮기지 않는다", () => {
  settings({ mismatch: true })
  const caller = callerRun()
  assert.equal(caller.kind, "unknown")
  if (caller.kind !== "unknown") return
  assert.match(caller.error, /사람에게 확인/)
  assert.doesNotMatch(caller.error, /focused|export/)
})

it("이 세션의 핸들이 다른 Run 의 메인이면 그 Run 과 저장소를 알리고 쓰기를 멈춘다", () => {
  const foreignRepo = join(root, "foreign-repo")
  gitRepo(foreignRepo)
  process.env.ORCA_AGENT_PANE = "agent-tab:agent-leaf"
  settings({
    mismatch: true,
    terminals: [paneRow("own", "agent-tab", "agent-leaf", foreignRepo)],
    runs: [{ id: "foreign-run", coordinator_handle: "own" }],
  })
  const caller = callerRun()
  assert.equal(caller.kind, "unknown")
  if (caller.kind !== "unknown") return
  assert.match(caller.error, /Run foreign-run 의 코디네이터/)
  assert.ok(caller.error.includes(foreignRepo))
  assert.equal(guardWrite(repo, "board set", undefined).code, 1)
})

it("run-current 가 시간 초과로 한 번 느려도 다시 조회해 쓰기를 통과시킨다", () => {
  process.env.ORCH_RUN_CURRENT_TIMEOUT_SEC = "1"
  settings({ caller: "main", slowOnce: true })
  try {
    assert.equal(guardWrite(repo, "board set", undefined).code, 0)
    assert.equal(calls().filter((call) => call[1] === "run-current").length, 2)
  } finally {
    delete process.env.ORCH_RUN_CURRENT_TIMEOUT_SEC
  }
})

it("Orca 가 꺼져도 터미널 handle 없는 사람 셸의 쓰기는 통과한다", async () => {
  delete process.env.ORCA_TERMINAL_HANDLE
  settings({ offline: true })
  assert.equal(guardWrite(repo, "board set", undefined).code, 0)
  assert.equal(guardWrite(repo, "board set", "복구 작업").code, 0)
  const board = join(repo, ".orch", "board.json")
  mkdirSync(dirname(board), { recursive: true })
  writeFileSync(board, JSON.stringify({ items: [{ id: "item", title: "일", status: "wait", details: [], next: [] }] }))
  const done = await cli(["board", "set", "item", "done", "--repo", repo])
  assert.equal(done.code, 0, done.stderr)
  assert.equal(JSON.parse(readFileSync(board, "utf8")).items[0].status, "done")
})

it("공백 이유와 다음 옵션을 이유로 준 우회는 거절한다", () => {
  for (const reason of ["", "   ", "--repo"]) assert.equal(guardWrite(repo, "board set", reason).code, 2)
  assert.deepEqual(calls(), [])
})

it("우회는 가짜 dispatch 없이 이유를 저장하고 메인 Run 에 알린다", () => {
  const gate = guardWrite(repo, "board set", "긴급 복구")
  assert.equal(gate.code, 0)
  const dir = join(join(orchDir(repo), "state"), "launched-workers", "not-main")
  const files = readdirSync(dir)
  assert.equal(files.length, 1)
  const saved = JSON.parse(readFileSync(join(dir, files[0]), "utf8"))
  const { receipt_hash, ...event } = saved
  assert.match(receipt_hash, /^[a-f0-9]{64}$/)
  assert.deepEqual({ ...event, at: null }, { repo, caller_run: "other", main_run: "main", command: "board set", reason: "긴급 복구", at: null, notified: true })
  assert.ok(Number.isFinite(Date.parse(saved.at)))
  assert.deepEqual(allLaunches(repo), [])
  const sent = calls().find((a) => a[1] === "send")!
  assert.ok(sent.includes("run:main"))
  assert.match(sent[sent.indexOf("--body") + 1], /긴급 복구/)
})

it("메인에게 알림을 보내지 못하면 기록을 남기고 쓰기는 거절한다", () => {
  settings({ fail: "send" })
  assert.equal(guardWrite(repo, "queue merge", "복구").code, 1)
  const dir = join(join(orchDir(repo), "state"), "launched-workers", "not-main")
  assert.equal(JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8")).notified, false)
})

function launch(dispatch: string, run = "other", main?: string | null) {
  recordLaunch(repo, {
    dispatch,
    terminal: "tw",
    worktree: repo,
    branch: dispatch,
    run,
    spec: join(repo, "spec.md"),
    ...(main === undefined ? {} : { main_guard: { version: 1, main, caller_repo: root, target_repo: repo } }),
  })
}

it("옛 worker 와 메인 없을 때 띄운 worker 의 원래 Run 만 지시·정리할 수 있다", () => {
  launch("old")
  assert.equal(guardWrite(repo, "worker send", undefined, { dispatch: "old" }).code, 0)
  assert.equal(guardWrite(repo, "cleanup worktree", undefined, { worktree: repo }).code, 0)
  launch("bootstrap", "other", null)
  assert.equal(guardWrite(repo, "worker send", undefined, { dispatch: "bootstrap" }).code, 0)
  launch("someone", "someone")
  assert.equal(guardWrite(repo, "worker send", undefined, { dispatch: "someone" }).code, 1)
  launch("new", "other", "main")
  assert.equal(guardWrite(repo, "worker send", undefined, { dispatch: "new" }).code, 1)
})

it("worker 예외는 보드 쓰기와 새 worker 생성 권한이 되지 않는다", () => {
  launch("old")
  assert.equal(guardWrite(repo, "board set", undefined).code, 1)
  assert.equal(guardWrite(repo, "worker launch", undefined).code, 1)
  const gate = guardWrite(repo, "cleanup sweep", undefined, { sweepRun: "other" })
  assert.equal(gate.code, 0)
  if (gate.code === 0) assert.deepEqual([...gate.worktrees!], [repo])
  assert.equal(guardWrite(repo, "cleanup sweep", undefined, { sweepRun: "main" }).code, 1)
  const implicit = guardWrite(repo, "cleanup sweep", undefined, { sweepRun: undefined })
  assert.equal(implicit.code, 0)
  if (implicit.code === 0) assert.equal(implicit.ownerRun, "other")
})

it("PR 예외는 지정한 모든 PR 의 브랜치가 원래 Run worker 여야 한다", () => {
  launch("owned")
  // PR 1 은 원래 Run worker 의 브랜치, PR 2 는 남의 브랜치다
  const memory = new MemoryGitHub({ prs: { 1: { headRefName: "owned" }, 2: { headRefName: "foreign" } } })
  withGitHub(memory, () => {
    assert.equal(guardWrite(repo, "queue merge", undefined, { prs: [1] }).code, 0)
    assert.equal(guardWrite(repo, "queue merge", undefined, { prs: [1, 2] }).code, 1)
  })
  assert.deepEqual(
    memory.calls.map((c) => [c.method, c.args[0], c.args[1]]),
    [
      ["pulls.viewJson", "1", "headRefName"],
      ["pulls.viewJson", "1", "headRefName"],
      ["pulls.viewJson", "2", "headRefName"],
    ],
  )
})

it("실제 보드 명령은 --run 사칭 대신 실제 호출 Run 을 보고 읽기는 통과한다", async () => {
  const denied = await cli(["board", "set", "item", "doing", "--repo", repo])
  assert.equal(denied.code, 1, denied.stderr)
  assert.match(denied.stderr, /NOT-MAIN main=main caller=other/)
  assert.match(denied.stderr, /orch request send --to/)
  const request = await cli(["request", "accept", "--id", "R1", "--run", "main", "--repo", repo])
  assert.equal(request.code, 1, request.stderr)
  assert.match(request.stderr, /caller=other/)
  const read = await cli(["board", "list", "--repo", repo])
  assert.doesNotMatch(read.stderr, /NOT-MAIN/)
  assert.equal(
    calls().some((a) => a[1] === "send"),
    false,
  )
})

// 진입점을 거치지 않고 스크립트의 main 을 부른다
it("직접 스크립트의 빈 우회·이유 없는 우회와 help 는 사용법 경계를 지킨다", async () => {
  for (const args of [["--not-main"], ["--not-main="], ["--not-main", "   "]]) {
    assert.equal((await inProcess(() => withGitExec(gitExec, () => boardEdit(["set", "item", "doing", "--repo", repo, ...args])), { runner: answer, env: { HOME: home } })).code, 2)
  }
  const help = await inProcess(() => boardEdit(["--help"]), { runner: answer, env: { HOME: home } })
  assert.equal(help.code, 0)
  assert.doesNotMatch(help.stderr, /NOT-MAIN/)
})

it("worker·큐·정리·보드 쓰기의 실제 진입점은 부수 효과 전에 거절한다", async () => {
  const spec = join(repo, "spec.md")
  writeFileSync(spec, "# 테스트\n브랜치: `feat/test`\n허락: 고치기\n")
  const cases = [
    await cli(["worker", "launch", "--repo", repo, "--name", "test", "--spec", spec]),
    await cli(["worker", "worktree", "--repo", repo, "--name", "test", "--spec", spec]),
    await cli(["worker", "send", "--dispatch", "old", "--body", "지시"]),
    await cli(["worker", "continue", "--repo", repo, "--dispatch", "old"]),
    await cli(["worker", "resume", "--repo", repo, "--dispatch", "old"]),
    await cli(["worker", "adopt", "--repo", repo, "--apply", "tw", "--run", "other"]),
    await cli(["queue", "merge", "--repo", repo, "123"]),
    await cli(["queue", "run", "--repo", repo, "123"]),
    await cli(["queue", "stop", "--repo", repo]),
    await cli(["queue", "finish", "--repo", repo, "123"]),
    await cli(["queue", "conflicts", "--repo", repo]),
    await cli(["queue", "reserve", "prune", "--repo", repo]),
    await cli(["cleanup", "sweep", "--repo", repo, "--apply"]),
    await cli(["cleanup", "worktree", repo]),
    await cli(["cleanup", "handoff", "--repo", repo, "--apply"]),
    await cli(["board", "sync", "--repo", repo]),
    await cli(["board", "follow", "--repo", repo]),
    await cli(["board", "ignore", "item", "5", "--repo", repo]),
    await cli(["board", "release", "--repo", repo, "--pr", "123"]),
    await cli(["board", "approval", "add", "id", "--repo", repo]),
  ]
  for (const [i, done] of cases.entries()) {
    assert.equal(done.code, 1, `${i}\n${done.stderr}\n${done.stdout}`)
    assert.match(done.stderr, /NOT-MAIN main=main caller=other/, String(i))
  }
  assert.equal(
    calls().some((a) => ["send", "worker-start", "reply", "close", "release"].includes(a[1])),
    false,
  )
  assert.deepEqual(allLaunches(repo), [])
})

it("새 CLI 와 옛 CLI 이름도 같은 스크립트에서 거절한다", async () => {
  for (const done of [await cli(["board", "set", "id", "doing", "--repo", repo]), await cli(["board-edit", "set", "id", "doing", "--repo", repo])]) {
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stderr, /NOT-MAIN main=main caller=other/)
  }
})

it("doctor 는 Run 옵션 없이 비메인 등록과 옛·다른 저장소 worker 의 경로를 알린다", () => {
  launch("old")
  launch("cross", "main", null)
  const lines = mainDoctorLines(repo).join("\n")
  assert.match(lines, /NON-MAIN-RUN other main=main/)
  assert.match(lines, /FOREIGN-WORKER old run=other/)
  assert.match(lines, /FOREIGN-WORKER cross run=main/)
  assert.ok(lines.includes(`worktree=${repo} spec=${join(repo, "spec.md")}`))
  forgetLaunch(repo, "old")
  assert.doesNotMatch(mainDoctorLines(repo).join("\n"), /FOREIGN-WORKER old /)
  settings({ fail: "run-list" })
  assert.match(mainDoctorLines(repo).join("\n"), /SKIP-MAIN/)
})

it("명시한 repo 보다 실제 dispatch 대상과 명시·설정 보드의 소유 저장소를 검사한다", async () => {
  const other = join(root, "other-repo")
  mkdirSync(other, { recursive: true })
  gitRepo(other)
  launch("old", "main", "main")
  for (const done of [await cli(["worker", "resume", "--repo", other, "--dispatch", "old"]), await cli(["worker", "continue", "--repo", other, "--dispatch", "old"])]) {
    assert.equal(done.code, 1, done.stderr + done.stdout)
    assert.match(done.stderr, /NOT-MAIN main=main caller=other/)
  }
  const board = join(repo, ".orch", "board.json")
  const explicit = await cli(["board", "set", "id", "doing", "--repo", other, "--board", board])
  assert.equal(explicit.code, 1)
  assert.match(explicit.stderr, /NOT-MAIN main=main/)
  mkdirSync(join(other, ".orch"), { recursive: true })
  writeFileSync(join(other, ".orch", "config.json"), JSON.stringify({ finish: { board } }))
  const configured = await cli(["board", "set", "id", "doing", "--repo", other])
  assert.equal(configured.code, 1)
  assert.match(configured.stderr, /NOT-MAIN main=main/)
})

it("worker 의 워크트리가 지워졌어도 지워진 폴더 대신 띄우기 기록의 저장소에서 메인을 확인한다", async () => {
  const gone = join(repo, "wt-gone")
  recordLaunch(repo, {
    dispatch: "old",
    terminal: "tw",
    worktree: gone,
    branch: "old",
    run: "other",
    spec: join(repo, "spec.md"),
    main_guard: { version: 1, main: "main", caller_repo: repo, target_repo: repo },
  })
  settings({ worktree: `repo-id::${gone}` })
  // 띄우기 기록이 없는 저장소에서는 어느 저장소의 worker 인지 모른다
  assert.equal(dispatchRepo(root, "old"), null)
  // 둘째는 git 등록이 지워지고 빈 폴더만 남은 워크트리다
  for (const husk of [false, true]) {
    if (husk) mkdirSync(gone)
    for (const verb of ["continue", "resume"]) {
      const done = await cli(["worker", verb, "--repo", repo, "--dispatch", "old"])
      assert.equal(done.code, 1, done.stderr + done.stdout)
      assert.match(done.stderr, /NOT-MAIN main=main caller=other/, `${verb} ${husk}`)
    }
  }
})

it("worker-show 의 첫 조회가 실패하면 repo 로 대신하지 않고 재개를 거절한다", async () => {
  settings({ showFailOnce: true })
  const done = await cli(["worker", "resume", "--repo", root, "--dispatch", "old"])
  assert.equal(done.code, 1)
  assert.match(done.stderr, /MAIN-TARGET-UNKNOWN/)
  assert.equal(calls().filter((a) => a[1] === "worker-show").length, 1)
  assert.equal(
    calls().some((a) => ["worker-start", "create", "close"].includes(a[1])),
    false,
  )
})

it("깨진 최신 main_guard 표지가 같은 워크트리의 옛 소유 예외를 되살리지 않는다", () => {
  launch("old")
  const file = join(join(orchDir(repo), "state"), "launched-workers", "newer.json")
  writeFileSync(file, JSON.stringify({ dispatch: "newer", worktree: repo, run: "other", main_guard: { version: 1 } }))
  // 같은 초에 쓰면 수정 시각이 같아 dispatch id 순이 되므로, newer 가 더 최신임을 시각으로 못 박는다
  const later = new Date(Date.now() + 3_600_000)
  utimesSync(file, later, later)
  assert.equal(readLaunch(repo, "newer")?.invalid_main_guard, true)
  assert.equal(guardWrite(repo, "cleanup worktree", undefined, { worktree: repo }).code, 1)
  assert.equal(guardWrite(repo, "worker send", undefined, { dispatch: "newer" }).code, 1)
})

it("띄우기 기록의 표지와 우회 이유는 다시 읽어도 보존된다", () => {
  const stamp = { version: 1 as const, main: "main", caller_repo: root, target_repo: repo }
  recordLaunch(repo, { dispatch: "d", run: "other", terminal: null, worktree: repo, main_guard: stamp, not_main: "승인받은 복구" })
  assert.deepEqual(readLaunch(repo, "d")?.main_guard, stamp)
  assert.equal(readLaunch(repo, "d")?.not_main, "승인받은 복구")
})

it("루프 밖에서 만든 표시는 등록된 메인이나 다른 Run 도 신뢰하지 않는다", () => {
  settings({ offline: true })
  for (const marker of [
    { repo: root, run: "main" },
    { repo, run: "missing" },
    { repo, run: "other" },
    { repo, run: "main", pid: process.pid, identity: "forged orch-loop" },
  ]) {
    process.env.ORCH_LOOP_CALLER = JSON.stringify(marker)
    assert.equal(guardWrite(repo, "board set", undefined).code, 1)
  }
})

it("루프의 자식이 다른 TZ 로 돌아도 이 저장소의 루프가 띄운 자식으로 알아본다", async () => {
  const saved = process.env.TZ
  // 받은 TZ 로 시작 시각을 적는 ps. TZ 가 없으면 이 맥의 시간대를 쓴다
  const ps: Runner = (argv, opts = {}) =>
    basename(argv[0]) === "ps" ? { code: 0, stdout: `1 시작 시각(${childEnv(opts.env)?.TZ ?? "맥의 시간대"}) node fake-orch-loop.ts\n`, stderr: "", timedOut: false } : runner(argv, opts)
  const now = new Date().toISOString()
  writeLoop(repo, { pid: process.pid, run: "main", repo, tick_sec: 60, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} })
  process.env.TZ = "Asia/Seoul"
  try {
    const seen = await withRun(ps, () =>
      withLoopCaller(repo, "main", async () => {
        process.env.TZ = "UTC"
        return loopCaller(repo)
      }),
    )
    assert.equal(seen, "main")
  } finally {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  }
})

// 바깥 명령이 우회로 통과하면 다음 명령을 자식으로 부르는 체인이다. 자식은 같은 프로세스 경계(withInProcessChild)에서 부른다
it("머지 명령의 자식 체인은 바깥 우회 기록과 알림을 한 번만 남긴다", () => {
  const commands = ["queue merge", "queue finish", "cleanup sweep", "cleanup worktree"]
  const codes: number[] = []
  const step = (n: number): void => {
    const result = guardWrite(repo, commands[n], n === 0 ? "긴급 복구" : undefined)
    codes.push(result.code)
    if (result.code === 0 && n + 1 < commands.length) withInProcessChild(() => step(n + 1))
  }
  step(0)
  const dir = join(join(orchDir(repo), "state"), "launched-workers", "not-main")
  assert.equal(readdirSync(dir).length, 1)
  assert.equal(calls().filter((args) => args[1] === "send").length, 1)
  assert.deepEqual(codes, [0, 0, 0, 0])
})

it("자식 우회는 비밀값과 같은 저장소·이유·명령 체인이 맞아야 한다", () => {
  const dir = join(join(orchDir(repo), "state"), "launched-workers", "not-main")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "receipt.json")
  const token = "a".repeat(64)
  const marker = { file, token, command: "queue finish", pid: process.pid + 1 }
  const row = { repo, main_run: "main", caller_run: "other", reason: "복구", notified: true, receipt_hash: overrideHash(token), at: new Date().toISOString() }
  const read = (target = repo, command = "cleanup sweep", reason: unknown = undefined) => {
    process.env.ORCH_MAIN_GUARD_RECEIPT = JSON.stringify(marker)
    return inheritOverride(target, command, reason)
  }
  writeFileSync(file, JSON.stringify(row))
  assert.deepEqual(read(), { main: "main", reason: "복구" })
  assert.equal(read(root), null)
  assert.equal(read(repo, "board set"), null)
  assert.equal(read(repo, "cleanup sweep", "다른 이유"), null)
  for (const changed of [{ notified: false }, { receipt_hash: overrideHash("b".repeat(64)) }]) {
    writeFileSync(file, JSON.stringify({ ...row, ...changed }))
    assert.equal(read(), null)
  }
  writeFileSync(file, JSON.stringify({ ...row, at: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() }))
  assert.deepEqual(read(), { main: "main", reason: "복구" }) // 긴 CI·배포 대기 뒤에도 같은 체인은 이어진다.
  for (const forged of [
    { file, pid: process.pid + 1 },
    { ...marker, token: "b".repeat(64) },
    { ...marker, pid: process.pid },
  ]) {
    process.env.ORCH_MAIN_GUARD_RECEIPT = JSON.stringify(forged)
    assert.equal(inheritOverride(repo, "cleanup sweep", undefined), null)
  }
})

it("자식 프로세스 대신 함수로 부르는 경계 안에서는 같은 프로세스가 남긴 영수증도 승계한다", () => {
  const dir = join(join(orchDir(repo), "state"), "launched-workers", "not-main")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "receipt-inproc.json")
  const token = "c".repeat(64)
  writeFileSync(file, JSON.stringify({ repo, main_run: "main", caller_run: "other", reason: "이어 보내기", notified: true, receipt_hash: overrideHash(token), at: new Date().toISOString() }))
  const marker = (command: string, value = token) => JSON.stringify({ file, token: value, command, pid: process.pid })
  // worker continue 가 같은 프로세스에서 sendToWorker 를 부르면 worker send 가 그 우회를 다시 기록하고 알리지 않는다
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker("worker continue")
  assert.equal(inheritOverride(repo, "worker send", undefined), null)
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker("worker continue")
  assert.deepEqual(
    withInProcessChild(() => inheritOverride(repo, "worker send", undefined)),
    { main: "main", reason: "이어 보내기" },
  )
  // 경계 안이어도 토큰과 명령 전이는 그대로 확인한다
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker("worker continue", "d".repeat(64))
  assert.equal(
    withInProcessChild(() => inheritOverride(repo, "worker send", undefined)),
    null,
  )
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker("queue run")
  assert.equal(
    withInProcessChild(() => inheritOverride(repo, "worker send", undefined)),
    null,
  )
})

it("이미 허용된 호출의 이유는 우회 기록과 알림을 만들지 않는다", () => {
  for (const caller of ["main", null]) {
    settings({ caller })
    const result = guardWrite(repo, "board set", "복구")
    assert.equal(result.code, 0)
    if (result.code === 0) assert.equal(result.reason, undefined)
  }
  settings({ offline: true })
  const empty = join(root, "allowed-empty")
  mkdirSync(empty, { recursive: true })
  assert.equal(guardWrite(empty, "board set", "복구").code, 0)
  assert.equal(existsSync(join(join(orchDir(repo), "state"), "launched-workers", "not-main")), false)
  assert.equal(existsSync(join(join(orchDir(empty), "state"), "launched-workers", "not-main")), false)
  assert.equal(
    calls().some((args) => args[1] === "send"),
    false,
  )
})

// 보드를 다른 저장소(shared)에 두고, 루프 밖과 루프 한 틱 안에서 board-sync 의 main 을 한 번씩 부른다.
// 루프는 이 프로세스의 pid 를 루프 상태에 적고 ps 가 그 pid 를 orch-loop 프로세스로 답한다. GitHub 는 prs 의 메모리 모델이 답한다.
// 포트 호출은 루프 안 호출의 것이 남는다
async function sharedBoardSync(items: unknown[], prs: Record<string, PrFacts> = {}) {
  const shared = join(root, `shared-board-${counter++}`)
  mkdirSync(join(shared, ".orch"), { recursive: true })
  gitRepo(shared)
  registerRun(shared, "other", null, false, "to", "2026-11-17T00:00:00Z")
  const board = join(shared, ".orch", "board.json")
  writeFileSync(board, JSON.stringify({ items }))
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board } }))
  settings({ caller: "main" })
  loopPid = process.pid
  const now = new Date().toISOString()
  writeLoop(repo, { pid: process.pid, run: "main", repo, tick_sec: 60, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} })
  let memory = memoryOf({ state: { prs } })
  const child = () => {
    memory = memoryOf({ state: { prs } })
    return inProcess(() => withGitExec(gitExec, () => withGitHub(memory, () => boardSync(["--repo", repo]))), { runner: answer, env: { HOME: home } })
  }
  const outside = await child()
  const inside = await withRun(runner, () => withLoopCaller(repo, "main", () => child()))
  // 포트를 거치지 않은 gh 호출이 없어야 한다
  for (const done of [outside, inside])
    assert.deepEqual(
      done.spawned.filter((argv) => basename(argv[0]) === "gh"),
      [],
    )
  return { outside: [outside.code, outside.stderr], inside: [inside.code, inside.stderr], portLines: memory.calls.map(portCallLine) }
}

// 2026-11-18 오탐: 보드를 나눠 쓰는 저장소의 루프가 보드 저장소의 메인과 Run 이 달라 board sync 가 틱마다 NOT-MAIN 이었다
it("루프 한 틱의 보드 동기화는 보드 파일이 다른 저장소에 있어도 루프 저장소의 메인으로 본다", async () => {
  const { outside, inside } = await sharedBoardSync([])
  assert.equal(outside[0], 1, "루프 밖 호출은 보드 저장소의 메인 기준 그대로 거절한다")
  assert.match(outside[1], /NOT-MAIN main=other caller=main/)
  assert.equal(inside[0], 0, inside[1])
})

it("나눠 쓰는 보드에서 루프는 이 저장소가 띄운 worker 의 항목만 PR 상태를 조회한다", async () => {
  // 항목의 PR 번호는 루프 저장소 기준으로 조회한다. 남의 항목 번호가 이 저장소 PR 과 겹치면 done 으로 잘못 닫을 수 있다
  recordHistory(repo, { dispatch: "dmine", terminal: "tw", worktree: join(repo, "wt-mine"), run: "main", at: "2026-11-17T00:00:00Z", title: null, row: null, retry_of: null })
  const row = (dispatch: string) => ({ role: "impl", worktree: `wt-${dispatch}`, dispatch, status: "working" })
  const { inside, portLines } = await sharedBoardSync(
    [
      { id: "mine", title: "내 일", status: "doing", pr: "5", workers: [row("dmine")] },
      { id: "theirs", title: "남의 일", status: "doing", pr: "7", workers: [row("dtheirs")] },
    ],
    { 5: { state: "OPEN", isDraft: false }, 7: { state: "OPEN", isDraft: false } },
  )
  assert.equal(inside[0], 0, inside[1])
  const viewed = portLines
    .map((line) => line.split(" "))
    .filter((parts) => parts[0] === "pulls.viewJson")
    .map((parts) => parts[1])
  assert.ok(viewed.includes("5"), JSON.stringify(viewed))
  assert.ok(!viewed.includes("7"), JSON.stringify(viewed))
})
