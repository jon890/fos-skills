// 상태 있는 가짜 orca 와 임시 저장소로 orch worker resume 의 대상 판정, 단계 순서, 단계별 실패를 검증한다.
// 가짜 orca 는 FAKE_STATE(JSON)로 답하고 호출마다 FAKE_LOG 에 인자와 그때 요청 폴더에 go 가 있었는지를 적는다.
// terminal create 는 사례가 정한 found.json 을 요청 폴더에 쓰고 새 터미널을 목록에 더한다(실행기 대신). 실제 Orca 에는 닿지 않는다.
// 프로세스를 띄우지 않는다. main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) 명령은 run 가짜가 받는다.
//   orca: 가짜 orca 원본을 이 프로세스에서 평가한다(modules/testkit/inproc-bin.ts)
//   ps: 옛 claude 를 찾는 목록은 아래 fakePs, 자리 기록의 주인 확인은 tests/helpers/fake-ps.ts 가 답한다. codex debug models: 사례가 정한 출력과 종료 코드로 답한다
//   git: 저장소 위치는 repo-git.ts, worktree list 는 아래 gitRunner 가 답한다(`.git` 폴더 저장소와 연결된 워크트리 feat/old)
// 두 실행이 같은 낡은 잠금을 동시에 회수하는 다툼은 O_EXCL 파일 만들기(운영체제)가 가른다. 테스트는 잠금 판단을 차례로 본다:
// 죽은 pid 의 잠금은 회수하고, 살아 있는 pid 의 잠금과 회수 중 표시(reclaim)는 거부한다.
// 진입점(bin/orch.ts)이 `orch worker resume` 을 resume-worker.ts 로 푸는지 함수로 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, afterEach, beforeEach } from "node:test"
import { assign, cancel, fail, pass, putRecord, recordEvents, request, stopped } from "../../tests/fixtures/verification-events.ts"
import { verifySpec } from "../../tests/fixtures/verification-specs.ts"
import { verificationState } from "../core/verification.ts"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { readLaunch, recordLaunch } from "../lib/launch/launched.ts"
import { accountSwitches } from "../lib/usage/account-switches.ts"
import { LAUNCHER_MARK } from "../lib/commands.ts"
import { type Locker, withLocker } from "../lib/flock.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { codexWeekly } from "../../tests/fixtures/codex-cap.ts"
import { workerPathWithOrch } from "../../tests/fixtures/worker-orch.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { cloudSpec } from "../../tests/helpers/cloud-world.ts"
import { fakePs as identityPs } from "../../tests/helpers/fake-ps.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { linkedWorktree, repoGit, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { evalNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { main as resumeMain } from "./resume-worker.ts"
import { writeRecord } from "../lib/distribution/handoff-records.ts"
import { dropLaunchWaitsOfItem, REPLAY_FROM, REPLAY_ID, START_FENCED } from "../lib/launch/launch-queue.ts"

// 확장자 없는 실행 파일은 타입 제거 대상이 아니라 타입 문법을 쓰지 않는다
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const file = process.env.FAKE_STATE
const s = JSON.parse(fs.readFileSync(file, 'utf8'))
const save = () => fs.writeFileSync(file, JSON.stringify(s))
const args = process.argv.slice(2)
const go = fs.existsSync(path.join(s.reqDir, 'go'))
const entry = { args, go }
const val = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const say = (result) => { fs.writeSync(1, JSON.stringify({ ok: true, result }) + '\\n') }
const fail = (text, code) => { fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + '\\n'); fs.writeSync(1, JSON.stringify({ ok: false, error: { message: text, code } }) + '\\n'); process.exit(1) }
const has = (...words) => words.every((w) => args.includes(w))
// 에이전트를 출발시킨 뒤 이 terminal 명령이 한 번 실패한다
if (go && s.fail.onceAfterGo && has('terminal', s.fail.onceAfterGo)) { delete s.fail.onceAfterGo; save(); fail('잠깐 읽지 못했다') }
if (has('terminal', 'create')) {
  if (s.fail.create) fail('create failed')
  entry.request = JSON.parse(fs.readFileSync(path.join(s.reqDir, 'request.json'), 'utf8'))
  if (s.found) fs.writeFileSync(path.join(s.reqDir, 'found.json'), JSON.stringify(s.found))
  s.terminals.push({ handle: s.newHandle, worktreePath: s.worktree, agentIdentity: null, connected: true })
  save()
}
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + '\\n')
if (has('account', 'list') && s.account) say({ claude: { activeAccountId: s.account, accounts: [{ id: s.account, authMethod: 'subscription-oauth', home: '/homes/' + s.account }] } })
else if (has('run-list')) say({ runs: s.capacity ? [{ id: s.dispatch.runId }] : [] })
else if (has('worker-list')) say({
  scope: { source: 'flag' },
  workers: s.dispatch.status === 'running' ? [{ dispatchId: s.dispatch.id, workerState: 'ready', agentTerminalHandle: 'term_old' }] : [],
  ...(s.twins ? { workers: s.twins } : {}),
})
else if (has('terminal', 'create')) say(s.created || { terminal: { handle: s.newHandle } })
else if (has('terminal', 'list') && s.fail.list) fail('list failed')
else if (has('terminal', 'list')) say({ terminals: s.terminals.map((t) => t.handle === s.newHandle && go ? { ...t, agentIdentity: s.newIdentity } : t) })
else if (has('terminal', 'read')) {
  const h = val('--terminal')
  if (s.fail.read) fail('read failed')
  say({ terminal: { source: 'screen', tail: s.sendEnded && s.latest === 'ctx_new' ? ['✻ Working… (12s · esc to interrupt)'] : h === s.newHandle ? (go ? s.newScreen : ['$']) : (s.screens[h] || []) } })
} else if (has('terminal', 'close')) {
  const h = val('--terminal')
  if (s.fail.close && h !== s.newHandle) fail('close failed')
  if (s.fail.closeFresh && h === s.newHandle) fail('새 터미널을 닫지 못했다')
  s.terminals = s.terminals.filter((t) => t.handle !== h)
  save(); say({ closed: h })
} else if (has('worker-abandon') && val('--dispatch') !== s.dispatch.id) {
  if (s.fail.abandonTwin) fail('abandon failed')
  if (s.twinSettled) { say({ state: 'succeeded', alreadySettled: true }); process.exit(0) }
  s.twins = s.twins.filter((w) => w.dispatchId !== val('--dispatch')); save(); say({})
} else if (has('task-update')) { if (s.fail.cancel) fail('update failed'); say({}) }
else if (has('orchestration', 'send')) { if (s.sendEnded) { say({}); process.exit(0) } if (s.fail.send) fail(s.fail.send === 'lost' ? 'the request may already have taken effect' : 'send failed', s.fail.send === 'lost' ? undefined : 'send_failed'); say({ message: { id: 'msg_1' } }) }
else if (has('run-current')) say({ run: null })
else if (has('worker-abandon')) {
  if (s.fail.abandon) fail('abandon failed')
  s.dispatch.status = 'abandoned'; save(); say({ dispatch: s.dispatch })
} else if (has('worker-show') && val('--dispatch') !== s.dispatch.id) {
  if (s.fail.showTwin) fail('show failed')
  say(val('--dispatch') === 'ctx_new' ? { dispatch: { id: 'ctx_new', status: s.sendEnded ? 'completed' : 'running', runId: 'run_a' }, worker: { worktreeId: 'ws::' + s.worktree, ...(s.sendEnded ? { agentTerminalHandle: 'term_twin' } : {}) } } : { dispatch: { id: val('--dispatch'), followUpOf: s.followUpOf }, worker: {} })
} else if (has('worker-show')) { if (s.fail.show) fail('show failed'); say({ dispatch: s.dispatch, worker: s.worker, terminal: s.shownTerminal }) }
else if (has('task-list')) { if (s.fail.tasks || (s.fail.tasksAfterGo && go)) fail('tasks failed'); say({ tasks: s.tasks }) }
else if (has('dispatch-show')) say({ dispatch: { id: s.latest, status: s.dispatch.status } })
else if (has('worker-start')) {
  if (s.fail.startFence) fail('코디네이터가 바뀌었다', 'consumer_fenced')
  if (s.fail.start) fail('outcome_unknown')
  // 응답을 쓰기 전에 끊겼다. 이어졌는지 모른다
  if (s.fail.startSilent) process.exit(1)
  // 새 dispatch id 를 냈지만 시작은 실패했다
  if (s.halfStarted) { fs.writeSync(1, JSON.stringify({ ok: s.halfStarted.ok, result: { dispatch: { id: 'ctx_new' } } })); process.exit(s.halfStarted.code) }
  s.latest = 'ctx_new'; save()
  say(s.started || { dispatch: { id: 'ctx_new', taskId: s.dispatch.taskId } })
} else { fs.writeSync(2, 'unknown ' + args.join(' ')); process.exit(9) }
`

const bin = realpathSync(mkdtempSync(join(tmpdir(), "resume-worker-bin-")))
const ORCA = join(bin, "orca")
writeFileSync(ORCA, FAKE_ORCA)
after(() => rmSync(bin, { recursive: true, force: true }))

// 가짜 ps. -E 목록에는 환경이 붙은 claude 줄을, -p 에는 환경 없는 실행 줄을 낸다. 그 밖의 ps 는 답하지 않는다
function fakePs(argv: string[]): RunResult | null {
  const out = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
  if (argv.includes("-E") && psFails) return { code: 1, stdout: "", stderr: "ps failed", timedOut: false }
  if (argv.includes("-E"))
    return out(
      [
        "  10 /bin/zsh -l ORCA_TERMINAL_HANDLE=term_old",
        `  11 claude --plugin-dir ${view} --model m ORCA_TERMINAL_HANDLE=term_other`,
        `  12 claude --plugin-dir ${view} --permission-mode auto --model m HOME=/h ORCA_TERMINAL_HANDLE=term_old SECRET_TOKEN=x`,
        ...psLines,
        "",
      ].join("\n"),
    )
  if (argv.includes("-p") && argv[argv.indexOf("-p") + 1] === "10") return out("/bin/zsh -c claude --plugin-dir /shell\n")
  if (argv.includes("-p") && argv[argv.indexOf("-p") + 1] === "12") return out(`claude --plugin-dir ${view} --permission-mode auto --model m\n`)
  return null
}

// 같은 세션을 도는 프로세스 줄과 ps 실패. 사례가 정하고 beforeEach 가 비운다
let psLines: string[] = []
let psFails = false
// 이 말이 든 orca 명령부터 모든 명령이 예외를 던진다. 실행이 그 자리에서 죽은 것을 흉내 낸다
let dieAt = ""
let dead = false
// 이 말이 든 orca 명령이 답한 뒤 한 번 부른다. 실행하는 사이에 다른 쪽이 바꾼 상태를 흉내 낸다
let afterOrca: { word: string; change: () => void } | null = null
let root: string, repo: string, worktree: string, stateFile: string, logFile: string, reqDir: string, view: string
// codex debug models 의 답. 실행 파일 이름마다 다르다. 모델 목록은 한 프로세스에서 실행 파일마다 한 번만 읽혀(캐시) 사례마다 새 이름을 쓴다
const codexModels = new Map<string, { stdout: string; code: number }>()
type State = Record<string, any>

function baseState(): State {
  return {
    reqDir,
    worktree,
    dispatch: { id: "ctx_old", runId: "run_a", taskId: "task_a", status: "running", assigneeHandle: "term_old" },
    worker: {
      agentTerminalHandle: "term_old",
      worktreeId: `ws::${worktree}`,
      startOptions: { mode: { mode: "terminal" }, launch: { effective: { agent: "claude", model: "claude-haiku-5-5", effort: "low" } } },
    },
    tasks: [{ id: "task_a", status: "dispatched" }],
    latest: "ctx_old",
    terminals: [{ handle: "term_old", worktreePath: worktree, agentIdentity: "claude", connected: true }],
    screens: { term_old: ["⎿ You've hit your weekly limit · resets 9am", "❯"] },
    newHandle: "term_new",
    newIdentity: "claude",
    newScreen: ["⎿ API Error: limit", "❯"],
    found: { ok: true, session: "sess-1", home: "/h", terminal: "term_new" },
    fail: {},
  }
}

function setState(patch: (s: State) => void): void {
  const s = baseState()
  patch(s)
  writeFileSync(stateFile, JSON.stringify(s))
}

beforeEach(() => {
  psLines = []
  psFails = false
  dieAt = ""
  dead = false
  afterOrca = null
  root = realpathSync(mkdtempSync(join(tmpdir(), "resume-worker-")))
  repo = join(root, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  worktree = join(repo, "worktrees", "old")
  linkedWorktree(repo, worktree)
  reqDir = join(repo, ".orch", "state", "resume", "ctx_old")
  stateFile = join(root, "state.json")
  logFile = join(root, "log.jsonl")
  view = join(root, "agent view", "orca-agent-view")
  setState(() => {})
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

// 주 저장소는 main, 워크트리는 feat/old 다. 그 밖의 git 은 repo-git.ts 가 위치만 답한다
function gitRunner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  const at = argv.indexOf("-C")
  const args = at >= 0 ? argv.slice(at + 2) : argv.slice(1)
  if (args.join(" ") !== "worktree list --porcelain") return repoGit(refuse)(argv, opts)
  const head = "a".repeat(40)
  const stdout = [`worktree ${repo}`, `HEAD ${head}`, "branch refs/heads/main", "", `worktree ${worktree}`, `HEAD ${head}`, "branch refs/heads/feat/old", "", ""].join("\n")
  return { code: 0, stdout, stderr: "", timedOut: false }
}

function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  dead = dieAt !== "" && (dead || argv.includes(dieAt))
  if (dead) throw new Error("실행이 죽었다")
  if (argv[0] === ORCA) {
    const answer = evalNodeBin(argv, { cwd: opts.cwd, env: opts.env })
    if (afterOrca && argv.includes(afterOrca.word)) {
      const { change } = afterOrca
      afterOrca = null
      change()
    }
    return answer
  }
  // 자리 기록이 주인을 확인하는 ps -p <pid> -o lstart= 는 tests/helpers/fake-ps.ts 가 답한다
  if (argv[0] === "ps") return fakePs(argv) ?? identityPs(refuse)(argv, opts)
  if (argv[1] === "debug" && argv[2] === "models") {
    const answer = codexModels.get(argv[0]) ?? { stdout: "", code: 1 }
    return { ...answer, stderr: "", timedOut: false }
  }
  return gitRunner(argv, opts, refuse)
}

// 띄우기 대기열의 flock(lib/flock.ts)은 운영체제가 맡는다. 테스트는 잠금 없이 차례로 부른다
const inOrder: Locker = async (_file, fn) => fn()

async function run(args: string[] = ["--dispatch", "ctx_old"], extra: Record<string, string> = {}) {
  rmSync(join(root, "machine", "worker-launch"), { recursive: true, force: true })
  // lib/proc.ts 를 거치지 않는 git(modules/kit/git-exec.ts, 보드 위치 찾기)은 저장소 최상위만 답하고 나머지는 기록해 실패로 본다
  const direct: string[][] = []
  const gitExec = (argv: string[], opts: { cwd?: string }) => {
    const top = argv.join(" ") === "rev-parse --show-toplevel" ? repoTop(opts.cwd ?? process.cwd()) : null
    if (top) return { code: 0, stdout: `${top}\n`, stderr: "" }
    direct.push(argv)
    return { code: 128, stdout: "", stderr: "not a git repository" }
  }
  const r = await inProcess(() => withLocker(inOrder, () => withGitExec(gitExec, () => resumeMain(["--repo", repo, ...args]))), {
    runner,
    env: {
      ORCH_WORKER_CODEX_HOME: "",
      ORCA,
      FAKE_STATE: stateFile,
      FAKE_LOG: logFile,
      ORCH_MACHINE_DIR: join(root, "machine"),
      ORCH_MACHINE_CONFIG: join(root, "machine.json"),
      ORCH_CAPACITY_FORCE: "open",
      CLAUDE_CONFIG_DIR: join(root, "config"),
      ORCA_CLAUDE_PROFILES: join(root, "profiles"),
      ORCH_OUTPUT: "",
      ORCH_WORKER_PATH: workerPathWithOrch(root),
      CODEX_BIN: "codex-none",
      ORCA_TERMINAL_HANDLE: undefined,
      ...extra,
    },
  })
  assert.deepEqual(r.spawned, [], "가짜가 모르는 명령")
  assert.deepEqual(direct, [], "git-exec 로 부른 git")
  return { status: r.code, stdout: r.stdout, stderr: r.stderr }
}

type Entry = { args: string[]; go: boolean; request?: Record<string, unknown> }

function log(): Entry[] {
  return existsSync(logFile)
    ? readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : []
}

const is = (e: Entry, ...words: string[]) => words.every((w) => e.args.includes(w))
const calls = (...words: string[]) => log().filter((e) => is(e, ...words))
const writes = () => log().filter((e) => is(e, "terminal", "create") || is(e, "worker-abandon") || is(e, "terminal", "close") || is(e, "worker-start"))

test("메모리가 모자라면 기존 dispatch 를 건드리지 않고 재개를 대기 목록에 둔다", async () => {
  const r = await run(["--dispatch", "ctx_old"], { ORCH_CAPACITY_FORCE: "memory" })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^LAUNCH-QUEUED /m)
  assert.deepEqual(writes(), [])
  const [waiting] = JSON.parse(readFileSync(join(repo, ".orch", "queue", "launch-wait.json"), "utf8"))
  assert.equal(waiting.command, "resume")
  assert.ok(waiting.args.includes("ctx_old"))
  assert.equal(waiting.worktree, worktree)
  assert.equal(waiting.replaceTerminal, "term_old")
})

test("이미 끝난 dispatch 의 재개를 대기 목록에 두면 옛 터미널의 자리를 이어받는다고 적지 않는다", async () => {
  lost()
  const r = await run(["--dispatch", "ctx_old"], { ORCH_CAPACITY_FORCE: "memory" })
  assert.match(r.stdout, /^LAUNCH-QUEUED /m, r.stdout + r.stderr)
  const [waiting] = JSON.parse(readFileSync(join(repo, ".orch", "queue", "launch-wait.json"), "utf8"))
  assert.equal(waiting.replaceTerminal, undefined)
})

const boardRow = (dispatch: string) => ({ role: "impl", dispatch, worktree: "old", branch: "feat/old", pr: null, status: "lost", at: "2026-12-01T00:00:00Z", endedAt: "2026-12-01T01:00:00Z" })
for (const [name, items, expected] of [
  [
    "그 dispatch 의 worker 줄이 있는 보드 항목을",
    [
      { id: "item-a", workers: [boardRow("ctx_old")] },
      { id: "item-b", workers: [boardRow("ctx_else")] },
    ],
    "item-a",
  ],
  ["worker 줄이 없으면 지시서가 적은 보드 항목을", [{ id: "item-a" }, { id: "item-b" }], "item-b"],
  [
    "둘 이상의 항목에 걸리면 항목을 정하지 않고",
    [
      { id: "item-a", workers: [boardRow("ctx_old")] },
      { id: "item-b", workers: [boardRow("ctx_old")] },
    ],
    undefined,
  ],
] as const) {
  test(`이어 띄우기를 대기 목록에 둘 때 ${name} 적어, 그 기능을 넘기면 함께 빠진다`, async () => {
    const spec = join(root, "old.md")
    writeFileSync(spec, "# 일\n브랜치: `feat/old`\n보드 항목 id: `item-b`\n")
    recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec })
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch", "board.json"), JSON.stringify({ items: items.map((item) => ({ status: "doing", title: item.id, ...item })) }))
    const r = await run(["--dispatch", "ctx_old"], { ORCH_CAPACITY_FORCE: "memory" })
    assert.match(r.stdout, /^LAUNCH-QUEUED /m, r.stdout + r.stderr)
    const file = join(repo, ".orch", "queue", "launch-wait.json")
    const [waiting] = JSON.parse(readFileSync(file, "utf8"))
    assert.deepEqual([waiting.item, waiting.spec], [expected, spec])
    if (expected) await withLocker(inOrder, () => dropLaunchWaitsOfItem(repo, expected))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).length, expected ? 0 : 1)
  })
}

test("항목을 적지 못한 이어 띄우기는 기다리는 사이 그 브랜치를 넘겼으면 다시 띄우기 직전에 멈춘다", async () => {
  recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md" })
  await run(["--dispatch", "ctx_old"], { ORCH_CAPACITY_FORCE: "memory" })
  const [{ id, item }] = JSON.parse(readFileSync(join(repo, ".orch", "queue", "launch-wait.json"), "utf8"))
  assert.equal(item, undefined)
  writeRecord(repo, {
    version: 1,
    id: "ho-20261224000000-abcd",
    role: "send",
    state: "done",
    issue: "",
    item: "item-a",
    peer: { id: "env-b", environment: "mac-b", coordinator: "term_b" },
    branch: "feat/old",
    commit: "",
    summary: "",
    messages: [],
    verificationTargets: [{ branch: "feat/old", prs: [] }],
    recordedAt: new Date(Date.now() + 1000).toISOString(),
    updatedAt: "",
  })
  const r = await run(["--dispatch", "ctx_old"], { [REPLAY_ID]: id, [REPLAY_FROM]: "term_main" })
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL target .*feat\/old.*ho-20261224000000-abcd.*다른 인스턴스\(mac-b\)에 넘겼다/m)
  assert.deepEqual(writes(), [])
})

for (const [name, extra] of [
  ["직접 부르면", {}],
  ["대기 목록의 항목을 루프가 다시 부르면", { [REPLAY_ID]: "w1", [REPLAY_FROM]: "term_main" }],
] as const) {
  test(`클라우드에서만 시작하는 지시서의 worker 는 resume 을 ${name} 새 터미널을 열지 않고 cloud 줄을 지우라고 안내한다`, async () => {
    const spec = cloudSpec(root, "only", { lines: ["cloud: only"] })
    recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, run: "run_a", spec })
    const r = await run(["--dispatch", "ctx_old"], extra)
    assert.equal(r.status, 3, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-FAIL target .*cloud: only.*맥에서 이어 띄우지 않는다/m)
    assert.match(r.stdout, /^NEXT 지시서의 cloud 줄을 지운 뒤 .*worker resume --dispatch ctx_old/m)
    assert.deepEqual(writes(), [])
    cloudSpec(root, "only", { lines: [] })
    assert.match((await run()).stdout, /^RESUMED ctx_new /m)
  })
}

test("CPU 여유가 없어도 메모리가 넉넉하면 끊긴 worker 를 기다리지 않고 이어 띄운다", async () => {
  const r = await run(["--dispatch", "ctx_old"], { ORCH_CAPACITY_FORCE: "cpu" })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUMED ctx_new /m)
  assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED/)
})

test("상한에 찬 사용 한도 worker 는 옛 터미널을 닫은 뒤 같은 자리에서 재개한다", async () => {
  setState((s) => {
    s.capacity = true
  })
  writeFileSync(join(root, "machine.json"), JSON.stringify({ capacity: { worker_max: 1 } }))
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUMED ctx_new /m)
  assert.equal(calls("terminal", "close")[0].go, false)
  assert.equal(calls("worker-start")[0].go, true)
})

// 새 터미널의 셸이 orch 를 못 찾는 조건: worker PATH 에 실행기가 없다. HOME 은 임시 폴더라 ~/.local/bin 사본이 있는지는 테스트가 정한다
function withoutOrchOnPath(copy: boolean): Record<string, string> {
  const home = join(root, "home")
  mkdirSync(join(home, ".local", "bin"), { recursive: true })
  if (copy) writeFileSync(join(home, ".local", "bin", "orch"), `#!/usr/bin/env node\n// ${LAUNCHER_MARK}\n`)
  return { ORCH_WORKER_PATH: "/usr/bin:/bin", HOME: home }
}

// Codex 로 끊긴 worker. Claude 는 --plugin-dir 로 플러그인 bin/ 이 PATH 에 들어가 이 확인을 받지 않는다
function codexTarget(model = "gpt-6-luna"): void {
  setState((s) => {
    s.worker.startOptions.launch.effective = { agent: "codex", model, effort: "medium" }
    s.terminals[0].agentIdentity = "codex"
    s.newIdentity = "codex"
    s.newScreen = ["› "]
  })
  recordLaunch(repo, { completion: "none", dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md" })
}

const createCommand = () => {
  const args = calls("terminal", "create")[0].args
  return args[args.indexOf("--command") + 1]
}

let codexCount = 0

function fakeModels(output: string, code = 0): string {
  const name = `codex-${++codexCount}`
  codexModels.set(name, { stdout: output, code })
  return name
}

test("Codex 모델이 선택 목록에 없으면 기존 dispatch 와 터미널을 건드리지 않는다", async () => {
  codexTarget()
  const fake = fakeModels('{"models":[{"slug":"gpt-6-sol","visibility":"list","supported_reasoning_levels":[{"effort":"medium"}]}]}')
  const r = await run(undefined, { CODEX_BIN: fake })
  assert.equal(r.status, 4, r.stdout + r.stderr)
  assert.match(r.stdout, /MODEL-UNAVAILABLE gpt-6-luna medium/)
  assert.deepEqual(writes(), [])
})

test("Codex 주간 상한에 이르렀으면 Codex 세션을 이어 띄우지 않고 relaunch 를 안내하며, Claude 세션은 그대로 잇는다", async () => {
  codexTarget()
  codexWeekly({ ORCH_MACHINE_DIR: join(root, "machine"), ORCH_MACHINE_CONFIG: join(root, "machine.json") })
  const r = await run()
  assert.notEqual(r.status, 0)
  assert.match(r.stdout + r.stderr, /설정 상한 70% 에 이르렀다[^]* worker relaunch --dispatch ctx_old/)
  assert.deepEqual(writes(), [])
  setState(() => {})
  const claude = await run()
  assert.equal(claude.status, 0, claude.stdout + claude.stderr)
})

test("Codex effort 가 목록에 없으면 재개 전에 거부한다", async () => {
  codexTarget("gpt-6-sol")
  const fake = fakeModels('{"models":[{"slug":"gpt-6-sol","visibility":"list","supported_reasoning_levels":[{"effort":"low"}]}]}')
  const r = await run(undefined, { CODEX_BIN: fake })
  assert.equal(r.status, 4, r.stdout + r.stderr)
  assert.match(r.stdout, /EFFORT-UNAVAILABLE gpt-6-sol medium/)
  assert.match(r.stdout, /같은 등급 대체 모델: claude claude-sonnet-5-6 high, grok grok-4\.7 high/)
  assert.deepEqual(writes(), [])
})

test("Codex 모델 조회 실패는 경고하고 재개한다", async () => {
  codexTarget()
  const r = await run(undefined, { CODEX_BIN: fakeModels("", 1) })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /RESUME-WARN .*종료 코드 1/)
  assert.equal(calls("terminal", "create").length, 1)
})

test("worker 셸의 PATH 에 orch 가 있으면 터미널 명령에 PATH 를 더하지 않는다", async () => {
  codexTarget()
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.doesNotMatch(createCommand(), /PATH/)
})

test("Codex: worker 셸의 PATH 에 orch 가 없고 ~/.local/bin 사본이 있으면 터미널 명령 앞에서 PATH 에 더한다", async () => {
  codexTarget()
  const r = await run(["--dispatch", "ctx_old"], withoutOrchOnPath(true))
  assert.equal(r.status, 0, r.stdout + r.stderr)
  // shQuote 는 안전한 경로를 따옴표로 감싸지 않는다
  assert.match(createCommand(), new RegExp(`^export PATH='?${join(root, "home", ".local", "bin")}'?:"\\$PATH"; `))
})

test("Codex: worker 셸의 PATH 에 orch 가 없고 사본도 없으면 터미널을 열지 않고 find 단계로 멈춘다", async () => {
  codexTarget()
  const r = await run(["--dispatch", "ctx_old"], withoutOrchOnPath(false))
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL find 새 터미널에서 orch 를 부를 수 없다/m)
  assert.match(r.stdout, /doctor install-cli/)
  assert.equal(calls("terminal", "create").length, 0)
})

test("Claude: worker 셸의 PATH 에 orch 가 없어도 확인하지 않고 PATH 도 더하지 않는다", async () => {
  recordLaunch(repo, { completion: "none", dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md" })
  const r = await run(["--dispatch", "ctx_old"], withoutOrchOnPath(false))
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.doesNotMatch(createCommand(), /PATH/)
})

test("limited Claude: 새 터미널, abandon, 옛 터미널 닫기, 잇기 순서이고 정리는 go 전에 한다", async () => {
  recordLaunch(repo, { completion: "none", dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md" })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const order = writes()
  assert.deepEqual(
    order.map((e) => e.args.slice(0, 2).join(" ")),
    ["terminal create", "orchestration worker-abandon", "terminal close", "orchestration worker-start"],
  )
  assert.equal(order[0].go, false)
  assert.equal(order[1].go, false)
  assert.equal(order[2].go, false)
  assert.equal(order[2].args[order[2].args.indexOf("--terminal") + 1], "term_old")
  assert.equal(order[3].go, true)
  const start = order[3].args
  assert.equal(start[start.indexOf("--terminal") + 1], "term_new")
  assert.equal(start[start.indexOf("--task") + 1], "task_a")
  assert.equal(start[start.indexOf("--run") + 1], "run_a")
  assert.equal(start[start.indexOf("--worktree") + 1], `path:${worktree}`)
  assert.ok(!start.includes("--retry-of") && !start.includes("--agent") && !start.includes("--model"))
  assert.match(r.stdout, new RegExp(`^RESUME-TARGET ctx_old kind=limited task=task_a worktree=${worktree} agent=claude$`, "m"))
  assert.match(r.stdout, /^RESUME-SCREEN\n {2}⎿ You've hit your weekly limit/m)
  assert.match(r.stdout, /^RESUME-SESSION sess-1 home=\/h terminal=term_new$/m)
  assert.match(r.stdout, /^RESUMED ctx_new term_new sess-1$/m)
  // 출력 순서: 화면과 세션이 정리보다 앞이다(정리 호출은 출력이 없으므로 줄 순서로 본다)
  assert.ok(r.stdout.indexOf("RESUME-SCREEN") < r.stdout.indexOf("RESUME-SESSION"))
  assert.equal(order[0].request!.pluginDir, view)
  assert.equal(order[0].request!.agent, "claude")
  assert.equal(order[0].request!.model, "claude-haiku-5-5")
  const command = order[0].args[order[0].args.indexOf("--command") + 1]
  assert.match(command, /resume-exec\.ts'? '?[^ ]*ctx_old'? --nonce=[\w-]+ && \. '?[^ ]*ctx_old\/launch\.sh'?$/)
  assert.ok(command.includes(process.execPath))
  assert.ok(command.includes(`--nonce=${order[0].request!.nonce} `), command)
  const launch = readLaunch(repo, "ctx_new")!
  assert.equal(launch.completion, "none")
  assert.equal(launch.branch, "feat/old")
  assert.equal(launch.spec, "/specs/old.md")
  assert.equal(launch.terminal, "term_new")
  // 다음 resume 이 쓸 실행 설정을 옮겨 적는다
  assert.equal(launch.agent, "claude")
  assert.equal(launch.model, "claude-haiku-5-5")
  assert.equal(launch.effort, "low")
  assert.ok(!existsSync(reqDir), "성공하면 요청 폴더를 지운다")
  // ps -E 의 환경 문자열은 출력과 요청 파일에 남지 않는다
  assert.doesNotMatch(r.stdout + r.stderr + JSON.stringify(order[0].request), /SECRET_TOKEN|HOME=\/h/)
})

test("같은 dispatch 를 다시 띄우는 실행이 도는 동안에는 이어 띄우지 않고, 끝나면 이어 띄우고 잠금을 남기지 않는다", async () => {
  const relaunch = join(repo, ".orch", "state", "relaunch-lock", "ctx_old.lock")
  mkdirSync(relaunch, { recursive: true })
  writeFileSync(join(relaunch, "owner"), `${process.pid} other`)
  const busy = await run()
  assert.equal(busy.status, 3, busy.stdout)
  assert.match(busy.stdout, /^RESUME-FAIL target .*다시 띄우고 있다/m)
  assert.deepEqual(writes(), [])
  rmSync(relaunch, { recursive: true })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(existsSync(relaunch), false)
})

test("limited Codex: 같은 흐름이고 pluginDir 이 null 이다. 앞 기록이 없으면 RESUME-WARN", async () => {
  setState((s) => {
    s.worker.startOptions.launch.effective = { agent: "codex", model: "gpt-6-luna", effort: "medium" }
    s.terminals[0].agentIdentity = "codex"
    s.newIdentity = "codex"
    s.newScreen = ["› "]
  })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const create = calls("terminal", "create")[0]
  assert.equal(create.request!.agent, "codex")
  assert.equal(create.request!.pluginDir, null)
  assert.match(r.stdout, /^RESUME-WARN spec 기록 없음$/m)
  assert.match(r.stdout, /^RESUMED ctx_new term_new sess-1$/m)
})

test("resume 으로 이은 dispatch 는 Orca 의 launch 가 비어도 기록의 실행 설정으로 다시 resume 한다", async () => {
  // worker-start --terminal 로 이은 dispatch 처럼 launch 와 agent 가 없다
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
    s.worker.startOptions = { mode: { mode: "terminal" } }
    s.newIdentity = "codex"
    s.newScreen = ["› "]
  })
  recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: null, agent: "codex", model: "gpt-6-luna", effort: "high" })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /agent=codex/)
  const req = calls("terminal", "create")[0].request!
  assert.equal(req.model, "gpt-6-luna")
  assert.equal(req.effort, "high")
  assert.equal(readLaunch(repo, "ctx_new")!.model, "gpt-6-luna")
})

// 검증 worker 를 이어 띄운 뒤의 기록. end 는 이어 띄우기 전에 검증이 끝난 사건이다
async function resumeVerifier(...end: VerificationEvent[]) {
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
  })
  const spec = join(root, "verify.md")
  writeFileSync(spec, verifySpec("pr: 1"))
  recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "verify/x", run: "run_a", spec, agent: "claude", model: "m", effort: "low" })
  const orch = join(repo, ".orch")
  putRecord(orch, "feat/x", [request(1), assign(1, "r1", "ctx_old"), ...end])
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const { status, round, assignee } = verificationState(recordEvents(orch, "feat/x"), 1)
  return { status, opened: round !== "r1", holder: assignee?.kind === "worker" ? assignee.dispatch : null, out: r.stdout + r.stderr }
}

test("검증 worker 를 이어 띄우면 진행 중인 검증의 담당자가 새 dispatch 로 바뀐다", async () => {
  const kept = await resumeVerifier()
  assert.deepEqual([kept.status, kept.opened, kept.holder], ["running", false, "ctx_new"])
  // 번호 없이 띄운 옛 기록은 앞 dispatch 가 번호를 대신해 루프가 새 검증으로 등록하지 않는다
  assert.equal(readLaunch(repo, "ctx_new")?.verification, "ctx_old")
})

for (const [name, end, expected] of [
  ["중단", stopped(1, "r1", "ctx_old"), ["running", true, "ctx_new"]],
  ["통과", pass(1, "a".repeat(40)), ["passed", false, "ctx_old"]],
  ["실패", fail(1, "a".repeat(40)), ["failed", false, "ctx_old"]],
  ["취소", cancel(1), ["cancelled", false, "ctx_old"]],
] as const) {
  test(`${name}된 검증의 worker 를 이어 띄우면 ${expected[1] ? "새 검증을 연다" : "검증을 바꾸지 않는다"}`, async () => {
    const got = await resumeVerifier(end)
    assert.deepEqual([got.status, got.opened, got.holder], expected)
  })
}

test("담당자를 바꾸지 못해도 이어진 worker 를 되돌리지 않고 경고한다", async () => {
  writeFileSync(putRecord(join(repo, ".orch"), "feat/broken", []), "{")
  const got = await resumeVerifier()
  assert.match(got.out, /RESUME-WARN 독립 검증의 담당자를 바꾸지 못했다.*깨졌다/)
  assert.match(got.out, /^RESUMED ctx_new/m)
})

test("이어진 뒤 띄우기 기록이나 보드를 고치지 못해도 실패로 알리지 않고 경고한다", async () => {
  // 새 dispatch 의 기록 자리에 폴더가 있어 쓰지 못한다
  mkdirSync(join(repo, ".orch", "state", "launched-workers", "ctx_new.json"), { recursive: true })
  writeFileSync(join(repo, ".orch", "board.json"), "{")
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-WARN launched-workers 기록을 쓰지 못했다/m)
  assert.match(r.stdout, /^RESUME-WARN 보드를 읽지 못했다/m)
  assert.match(r.stdout, /^RESUMED ctx_new term_new sess-1$/m)
})

test("계정이 바뀐 기록을 쓰지 못해도 다음 이어 띄우기에 쓸 실행 설정은 남긴다", async () => {
  setState((s) => (s.account = "acct-b"))
  mkdirSync(join(repo, ".orch", "state", "account-switches.jsonl"), { recursive: true })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-WARN 계정 바뀜을 기록하지 못했다/m)
  assert.equal(readLaunch(repo, "ctx_new")!.model, "claude-haiku-5-5")
})

test("후속 dispatch 가 맡던 검증 기록이 깨졌어도 이은 worker 를 실패로 알리지 않고 받은 지시를 전한다", async () => {
  revived()
  writeFileSync(putRecord(join(repo, ".orch"), "feat/broken", []), "{")
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-WARN 후속 dispatch 의 독립 검증 담당자를 바꾸지 못했다/m)
  assert.match(r.stdout, /^RESUMED ctx_new term_twin sess-1$/m)
  assert.equal(calls("orchestration", "send").length, 1)
})

test("보드의 옛 dispatch 줄을 새 dispatch 로 바꿔 옛 것이 failed 로 닫혀도 끊김으로 남지 않게 한다", async () => {
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
  })
  recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md" })
  const board = join(repo, ".orch", "board.json")
  mkdirSync(dirname(board), { recursive: true })
  writeFileSync(
    board,
    JSON.stringify({
      items: [
        {
          id: "item-a",
          status: "doing",
          title: "a",
          progress: "0/1",
          workers: [{ role: "impl", dispatch: "ctx_old", worktree: "old", branch: "feat/old", pr: null, status: "lost", at: "2026-12-01T00:00:00Z", endedAt: "2026-12-01T01:00:00Z" }],
        },
      ],
    }),
  )
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /RESUME-WARN 보드/)
  const rows = JSON.parse(readFileSync(board, "utf8")).items[0].workers
  assert.equal(rows.length, 1, JSON.stringify(rows))
  assert.equal(rows[0].dispatch, "ctx_new")
  assert.equal(rows[0].status, "working")
  assert.equal(rows[0].branch, "feat/old")
})

test("restart: 터미널 없는 failed dispatch 는 abandon 과 닫기 없이 잇고, 옛 터미널이 열려 있으면 거부한다", async () => {
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
  })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /kind=restart/)
  assert.equal(calls("worker-abandon").length, 0)
  assert.equal(calls("terminal", "close").length, 0)
  assert.doesNotMatch(r.stdout, /RESUME-SCREEN/)
  assert.ok(!calls("worker-start")[0].args.includes("--retry-of"))
  rmSync(logFile)
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
  })
  const open = await run()
  assert.equal(open.status, 3)
  assert.match(open.stdout, /^RESUME-FAIL target /m)
  assert.equal(calls("terminal", "create").length, 0)
})

test("settled: abandoned dispatch 를 받고 Task 가 failed 면 --retry-of 를 붙인다", async () => {
  setState((s) => {
    s.dispatch.status = "abandoned"
    s.tasks[0].status = "failed"
    s.terminals = []
  })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /kind=settled/)
  const start = calls("worker-start")[0].args
  assert.equal(start[start.indexOf("--retry-of") + 1], "ctx_old")
})

test("정상 작업 중인 dispatch, 구조화 worker, 다른 에이전트, 더 새 dispatch, 다른 --run 은 target 에서 거부한다", async () => {
  const cases: [string, (s: State) => void, string[]?][] = [
    [
      "working",
      (s) => {
        s.screens.term_old = ["⏺ 고친다.", "✳ Thinking… (4s · esc to interrupt)"]
      },
    ],
    [
      "structured",
      (s) => {
        s.worker.startOptions.mode.mode = "structured"
      },
    ],
    [
      "cursor",
      (s) => {
        s.worker.startOptions.launch.effective.agent = "cursor"
      },
    ],
    [
      "newer",
      (s) => {
        s.latest = "ctx_newer"
      },
    ],
    ["run", () => {}, ["--dispatch", "ctx_old", "--run", "run_b"]],
  ]
  for (const [name, patch, args] of cases) {
    setState(patch)
    rmSync(logFile, { force: true })
    const r = await run(args)
    assert.equal(r.status, 3, `${name}: ${r.stdout}${r.stderr}`)
    assert.match(r.stdout, /^RESUME-FAIL target /m, name)
    assert.match(r.stdout, /^NEXT /m, name)
    assert.equal(writes().length, 0, name)
  }
})

test("죽은 실행의 낡은 잠금은 회수해 새 터미널을 하나 연다", async (t) => {
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
  })
  // 끝난 프로세스의 pid 를 가진 낡은 잠금. pid 900004242 는 없는 프로세스로 답한다
  const kill = process.kill.bind(process)
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === 900_004_242) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" })
    return kill(pid, signal)
  })
  mkdirSync(reqDir, { recursive: true })
  writeFileSync(join(reqDir, "lock"), JSON.stringify({ pid: 900_004_242, startedAt: "2026-01-01T00:00:00Z", terminal: null }))
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(calls("terminal", "create").length, 1)
  assert.ok(!existsSync(join(reqDir, "reclaim")), "회수 표시는 회수가 끝나면 지운다")
})

test("살아 있는 실행이 잡은 잠금은 회수하지 않는다. 동시에 돈 두 실행 가운데 뒤 실행이 받는 판정이다", async () => {
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
  })
  mkdirSync(reqDir, { recursive: true })
  writeFileSync(join(reqDir, "lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), terminal: null }))
  const r = await run()
  assert.equal(r.status, 3)
  assert.match(r.stdout, /^RESUME-FAIL target 앞 실행이 진행 중이거나 결과 터미널 - 이 열려 있다/m)
  assert.equal(JSON.parse(readFileSync(join(reqDir, "lock"), "utf8")).pid, process.pid)
  assert.equal(calls("terminal", "create").length, 0)
})

test("낡은 잠금을 정리하던 실행이 살아 있으면 회수하지 않는다", async () => {
  mkdirSync(reqDir, { recursive: true })
  writeFileSync(join(reqDir, "lock"), JSON.stringify({ pid: 99_999_999, terminal: null }))
  writeFileSync(join(reqDir, "reclaim"), JSON.stringify({ pid: process.pid }))
  const r = await run()
  assert.equal(r.status, 3)
  assert.match(r.stdout, /^RESUME-FAIL target 다른 실행이 낡은 잠금을 정리하고 있다/m)
  assert.equal(JSON.parse(readFileSync(join(reqDir, "lock"), "utf8")).pid, 99_999_999)
  assert.equal(calls("terminal", "create").length, 0)
})

test("잘못된 --dispatch 는 2 이고 요청 폴더를 만들지 않는다", async () => {
  for (const bad of ["../x", ".hidden", ""]) {
    const r = await run(["--dispatch", bad])
    assert.equal(r.status, 2, bad)
  }
  assert.ok(!existsSync(join(repo, ".orch", "state", "resume")))
})

test("find 실패: 새 터미널을 닫고 옛 dispatch 를 건드리지 않는다", async () => {
  setState((s) => {
    s.found = { ok: false, reason: "세션 기록이 없다" }
  })
  const r = await run()
  assert.equal(r.status, 3)
  assert.match(r.stdout, /^RESUME-FAIL find 세션 기록이 없다$/m)
  assert.match(r.stdout, /^NEXT 계정을 옛 worker 의 계정으로 되돌린 뒤 .*worker resume --dispatch ctx_old/m)
  assert.equal(calls("worker-abandon").length, 0)
  const closed = calls("terminal", "close")
  assert.deepEqual(
    closed.map((e) => e.args[e.args.indexOf("--terminal") + 1]),
    ["term_new"],
  )
  assert.ok(existsSync(join(reqDir, "request.json")), "실패하면 진단을 위해 남긴다")
})

test("실패한 뒤 새 터미널을 닫지 못하면 남은 터미널과 닫는 명령을 알린다", async () => {
  setState((s) => {
    s.found = { ok: false, reason: "세션 기록이 없다" }
    s.fail.closeFresh = true
  })
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-WARN 새 터미널 term_new 을 닫지 못했다\. orca terminal close --terminal term_new /m)
  assert.match(r.stdout, /^RESUME-FAIL find 세션 기록이 없다$/m)
})

test("cleanup 실패: abandon 이 실패하면 새 터미널을 닫고 go 를 쓰지 않는다", async () => {
  setState((s) => {
    s.fail.abandon = true
  })
  const r = await run()
  assert.equal(r.status, 3)
  assert.match(r.stdout, /^RESUME-FAIL cleanup /m)
  assert.ok(!existsSync(join(reqDir, "go")))
  assert.deepEqual(
    calls("terminal", "close").map((e) => e.args[e.args.indexOf("--terminal") + 1]),
    ["term_new"],
  )
  assert.equal(calls("worker-start").length, 0)
})

test("cleanup 실패: 옛 터미널 닫기가 실패하면 그 닫기부터 하라는 NEXT 를 낸다", async () => {
  setState((s) => {
    s.fail.close = true
  })
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL cleanup 옛 터미널을 닫지 못했다/m)
  assert.match(r.stdout, /^NEXT orca terminal close --terminal term_old && .*worker resume --dispatch ctx_old$/m)
  assert.ok(!existsSync(join(reqDir, "go")))
  assert.ok(calls("terminal", "close").some((e) => e.args.includes("term_new")))
})

test("새 터미널을 열지 못하면 find 실패로 옛 dispatch 를 건드리지 않는다", async () => {
  setState((s) => {
    s.fail.create = true
  })
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL find 새 터미널을 열지 못했다/m)
  assert.equal(calls("worker-abandon").length, 0)
  assert.equal(calls("terminal", "close").length, 0)
})

test("start-agent: 화면이 계속 working 이면 닫고 3, error 화면은 통과한다", async (t) => {
  // 화면을 다시 보기까지의 대기를 실제로 기다리지 않는다. 시계는 멈추고 쉬겠다고 한 만큼만 앞으로 간다
  const waits: number[] = []
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  t.mock.method(globalThis, "setTimeout", (resume: () => void, ms: number) => {
    waits.push(ms)
    now += ms
    return setImmediate(resume)
  })
  setState((s) => {
    s.newScreen = ["✳ Thinking… (4s · esc to interrupt)"]
  })
  const r = await run(["--dispatch", "ctx_old", "--timeout-ms", "600"])
  assert.equal(r.status, 3, r.stdout + r.stderr)
  // 600ms 기한 안에 화면을 한 번 보고, 1초 쉰 뒤 한 번 더 보고 그만둔다
  assert.deepEqual(waits, [1000])
  t.mock.restoreAll()
  assert.match(r.stdout, /^RESUME-FAIL start-agent .*마지막 상태 working/m)
  assert.match(r.stdout, /^ {2}✳ Thinking/m)
  assert.ok(calls("terminal", "close").some((e) => e.args.includes("term_new")))
  assert.equal(calls("worker-start").length, 0)
})

const OTHER_ACCOUNT = [" This session belongs to another account", "", " ❯ 1. 가", "   2. 나"]

for (const [taskStatus, retry] of [
  ["ready", ""],
  ["failed", " --retry-of ctx_old"],
  ["blocked", " --retry-of ctx_old"],
]) {
  test(`start-agent: 다른 계정의 세션이라는 창이 뜨면 고르지 않고 바로 멈추고 launch 로 이어받게 한다(Task ${taskStatus})`, async () => {
    recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, run: "run_a", spec: "/specs/old.md" })
    setState((s) => {
      s.newScreen = OTHER_ACCOUNT
      s.tasks[0].status = taskStatus
      s.tasks.unshift({ id: "task_else", status: taskStatus === "ready" ? "failed" : "ready" })
    })
    const started = Date.now()
    const r = await run(["--dispatch", "ctx_old", "--timeout-ms", "60000"])
    assert.ok(Date.now() - started < 20_000, "시한까지 기다리지 않는다")
    assert.equal(r.status, 3, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-FAIL start-agent .*다른 계정의 세션/m)
    assert.match(r.stdout, /^ {3}This session belongs to another account/m)
    const next = /^NEXT (.*)$/m.exec(r.stdout)?.[1] ?? ""
    assert.match(next, new RegExp(` (?:orch|\\S+/orch\\.ts) worker launch --spec /specs/old\\.md --repo \\S+ --task task_a --run run_a${retry}$`))
    assert.doesNotMatch(next, /worker resume --dispatch/)
    assert.doesNotMatch(next, /--terminal/)
    // 창에 아무것도 보내지 않고 새 터미널만 닫는다
    assert.equal(calls("terminal", "send").length, 0)
    assert.equal(calls("worker-start").length, 0)
    assert.ok(calls("terminal", "close").some((e) => e.args.includes("term_new")))
  })
}

test("start-agent: 다른 계정의 창에서 Task 상태를 읽지 못하면 --retry-of 를 붙이는 조건을 함께 적는다", async () => {
  setState((s) => {
    s.newScreen = OTHER_ACCOUNT
    s.fail.tasksAfterGo = true
  })
  const r = await run(["--dispatch", "ctx_old", "--timeout-ms", "60000"])
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^NEXT .*failed, blocked 면 --retry-of ctx_old 를 붙여 .*worker launch --spec .*--task task_a --run run_a$/m)
})

test("link 실패: 새 터미널을 남기고 launch 명령 하나를 낸다. 같은 명령은 잠금으로 거부한다", async () => {
  recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, run: "run_a", spec: "/specs/old.md" })
  setState((s) => {
    s.fail.start = true
  })
  const r = await run()
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL link /m)
  assert.match(r.stdout, /^NEXT (?:orch|\S+\/orch\.ts) worker launch --spec \/specs\/old\.md --repo \S+ --task task_a --run run_a -- --terminal term_new$/m)
  assert.ok(!calls("terminal", "close").some((e) => e.args.includes("term_new")))
  const again = await run()
  assert.equal(again.status, 3)
  assert.match(again.stdout, /^RESUME-FAIL target 앞 실행이 진행 중이거나 결과 터미널 term_new 이 열려 있다/m)
})

for (const keepTerminal of [false, true]) {
  const title = keepTerminal ? "재개한 터미널을 닫지 못하면 자리를 보존하고 그 터미널을 잇는 명령을 안내한다" : "대기열에서 재개 연결이 거절되면 새 터미널을 닫고 자리를 반환한다"
  test(title, async () => {
    setState((s) => {
      s.fail.startFence = true
      s.fail.closeFresh = keepTerminal
    })
    recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, run: "run_a", spec: "/specs/old.md" })
    const queue = join(repo, ".orch", "queue")
    mkdirSync(queue, { recursive: true })
    const args = ["--dispatch", "ctx_old"]
    writeFileSync(
      join(queue, "launch-wait.json"),
      JSON.stringify([
        {
          id: "wait_resume",
          command: "resume",
          resumeDispatch: "ctx_old",
          run: "run_a",
          spec: "/specs/old.md",
          args: ["--repo", repo, ...args],
          cwd: repo,
          registeredAt: Date.now(),
          notifiedAt: null,
        },
      ]),
    )
    const r = await run(args, { [REPLAY_ID]: "wait_resume", [REPLAY_FROM]: "term_coordinator" })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, new RegExp(START_FENCED))
    const start = calls("worker-start")[0].args
    assert.equal(start[start.indexOf("--from") + 1], "term_coordinator")
    assert.ok(calls("terminal", "close").some((e) => e.args.includes("term_new")))
    const dir = join(root, "machine", "worker-launch")
    const files = readdirSync(dir).filter((name) => name.startsWith("start-"))
    if (keepTerminal) {
      assert.match(r.stdout, /^NEXT .* --terminal term_new$/m)
      assert.equal(files.length, 1)
      assert.equal(JSON.parse(readFileSync(join(dir, files[0]), "utf8")).terminal, "term_new")
    } else {
      assert.match(r.stdout, /^NEXT .*worker resume --dispatch ctx_old --run run_a --repo /m)
      assert.deepEqual(files, [])
    }
  })
}

// 끊긴 dispatch(ctx_old)에 후속 지시가 먼저 가서 Orca 가 같은 세션을 term_twin 에서 다시 연 상태다
function revived(patch: (s: State) => void = () => {}, line = "claude --model m --resume sess-1 --plugin-dir /p HOME=/h ORCA_TERMINAL_HANDLE=term_twin SECRET_TOKEN=x"): void {
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = [{ handle: "term_twin", worktreePath: worktree, agentIdentity: "claude", connected: true }]
    s.screens = { term_twin: ["⏺ 끝났다", "❯"] }
    s.twins = [
      {
        dispatchId: "ctx_twin",
        taskId: "task_twin",
        dispatchStatus: "dispatched",
        workerState: "ready",
        agentTerminalHandle: "term_twin",
        resource: { worktreeId: `ws::${worktree}`, ownershipState: "owned" },
      },
    ]
    s.followUpOf = "ctx_old"
    patch(s)
  })
  psLines = [`  21 ${line}`]
  recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md" })
  recordLaunch(repo, { dispatch: "ctx_twin", task: "task_twin", terminal: "term_twin", worktree, branch: "feat/old", run: "run_a", spec: "/specs/next.md" })
}

// 같은 dispatch 를 다시 이어 띄울 때의 상태. 되살아났던 터미널은 닫혔다. 띄우기 기록은 바꾸지 않는다
function revivedAgain(): void {
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
  })
  psLines = []
}

const closed = () => calls("terminal", "close").map((e) => e.args[e.args.indexOf("--terminal") + 1])

for (const agent of ["claude", "codex"])
  test(`${agent}: 같은 세션을 이미 도는 후속 터미널이 쉬고 있으면 새로 띄우지 않고 그 터미널을 원래 Task 에 잇는다`, async () => {
    revived(
      (s) => {
        s.worker.startOptions.launch.effective.agent = agent
        s.terminals[0].agentIdentity = agent
        if (agent === "codex") s.screens.term_twin = ["› "]
      },
      agent === "codex" ? "/opt/bin/codex resume sess-1 -m m ORCA_TERMINAL_HANDLE=term_twin" : undefined,
    )
    const r = await run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-ATTACHED term_twin ctx_twin$/m)
    assert.match(r.stdout, /^RESUMED ctx_new term_twin sess-1$/m)
    assert.deepEqual(closed(), ["term_new"])
    assert.ok(
      log().every((e) => !e.go),
      "두 번째 에이전트를 출발시키지 않는다",
    )
    const start = calls("worker-start")[0].args
    assert.equal(start[start.indexOf("--terminal") + 1], "term_twin")
    assert.equal(start[start.indexOf("--task") + 1], "task_a")
    // 후속 dispatch 와 Task 를 끝내 살아 있는 worker 로 두 번 세지 않는다
    assert.deepEqual(
      calls("worker-abandon").map((e) => e.args[e.args.indexOf("--dispatch") + 1]),
      ["ctx_twin"],
    )
    const update = calls("task-update")[0].args
    assert.equal(update[update.indexOf("--id") + 1], "task_twin")
    assert.equal(readLaunch(repo, "ctx_twin"), null)
    assert.equal(readLaunch(repo, "ctx_new")!.terminal, "term_twin")
    assert.doesNotMatch(r.stdout + r.stderr, /SECRET_TOKEN/)
  })

test("이미 돌던 터미널을 이으면 후속 dispatch 가 받았던 지시서를 새 dispatch 에 전하고, 못 전하면 경로를 알린다", async () => {
  revived()
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const send = calls("orchestration", "send")[0].args
  assert.equal(send[send.indexOf("--to") + 1], "dispatch:ctx_new")
  assert.match(send[send.indexOf("--body") + 1], /\/specs\/next\.md/)
  assert.doesNotMatch(r.stdout, /지시를 전하지 못했다/)
  assert.equal(readLaunch(repo, "ctx_new")!.spec, "/specs/old.md", "원래 일의 기록은 후속 지시서로 바꾸지 않는다")

  rmSync(logFile)
  revived((s) => (s.fail.send = true))
  const failed = await run()
  assert.equal(failed.status, 0, failed.stdout + failed.stderr)
  assert.match(failed.stdout, /^RESUME-WARN .*전하지 못했다.*\/specs\/next\.md/m)
  assert.doesNotMatch(failed.stdout, /갔는지 모른다/)
})

for (const [name, patch] of [
  ["이미 반영됐을 수 있다는 답", (s) => (s.fail.send = "lost")],
  // 이은 worker 가 그사이 끝나 터미널만 일한다
  ["메시지 id 와 dispatch 가 없는 답", (s) => (s.sendEnded = true)],
] as [string, (s: State) => void][])
  test(`후속 지시서가 갔는지 모르면 worker 화면을 확인하고 받지 않았을 때만 보내라고 한다: ${name}`, async () => {
    revived(patch)
    const r = await run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-WARN .*갔는지 모른다.*화면을 확인하고 받지 않았을 때만.*\/specs\/next\.md.* worker send --dispatch ctx_new/m)
    assert.doesNotMatch(r.stdout, /전하지 못했다/)
    for (const dispatch of ["ctx_old", "ctx_new"]) assert.equal(readLaunch(repo, dispatch)!.undelivered, undefined)
  })

test("이미 돌던 터미널의 Task 연결이 실패하면 터미널을 닫지 않고 후속 지시서 경로를 알린다", async () => {
  revived((s) => (s.fail.start = true))
  const r = await run()
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-WARN .*Task 연결 실패.*\/specs\/next\.md/m)
  assert.match(r.stdout, /^NEXT .* --terminal term_twin$/m)
  assert.deepEqual(closed(), ["term_new"])
})

// 실행하는 사이나 다음 실행 전에 실패할 명령만 바꾼다
const setFail = (fail: Record<string, boolean>) => writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), fail }))

for (const [name, breakLink] of [
  ["연결이 실패하면", () => revived((s) => (s.fail.start = true))],
  [
    "Task 상태를 읽지 못하면",
    () => {
      revived()
      afterOrca = { word: "task-update", change: () => setFail({ tasks: true }) }
    },
  ],
] as const)
  test(`이미 돌던 터미널의 ${name} 사람에게 맡긴 지시를 루프가 또 보내지 않게 기록에서 빼고, 다시 불러도 그 터미널을 두고 새로 띄우지 않는다`, async () => {
    breakLink()
    const r = await run()
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-FAIL link /m)
    assert.match(r.stdout, /^RESUME-WARN .*Task 연결 실패.*\/specs\/next\.md/m)
    assert.equal(readLaunch(repo, "ctx_old")!.undelivered, undefined)
    setFail({})
    const again = await run()
    assert.equal(again.status, 3, again.stdout + again.stderr)
    assert.match(again.stdout, /^RESUME-FAIL target .*결과 터미널 term_twin 이 열려 있다/m)
    assert.equal(calls("terminal", "create").length, 1)
  })

test("끝낸 후속 dispatch 의 Task 를 취소하지 못하면 두 번 세는 Task 가 남았다고 알리고 잇는다", async () => {
  revived((s) => (s.fail.cancel = true))
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-WARN 후속 Task task_twin 를 취소하지 못했다/m)
  assert.match(r.stdout, /^RESUMED ctx_new term_twin sess-1$/m)
})

test("앞 worker 에게 전하지 못한 지시는 이어 띄운 dispatch 의 기록으로 옮긴다", async () => {
  revived((s) => {
    s.twins = []
    s.terminals = []
  })
  psLines = []
  const undelivered = [{ dispatch: "ctx_x", task: "task_x", terminal: "term_x", spec: "/specs/x.md" }]
  recordLaunch(repo, { ...readLaunch(repo, "ctx_old")!, undelivered })
  assert.equal((await run()).status, 0)
  assert.deepEqual(readLaunch(repo, "ctx_new")!.undelivered, undelivered)
  assert.equal(readLaunch(repo, "ctx_old")!.undelivered, undefined)
})

for (const recorded of [true, false])
  test(`후속 dispatch 를 끝낸 뒤 지시를 전하기 전에 죽어도 지시서 경로가 남아 다음 실행이 새 dispatch 로 옮긴다(옛 기록 ${recorded ? "있음" : "없음"})`, async () => {
    revived()
    if (!recorded) rmSync(join(repo, ".orch", "state", "launched-workers", "ctx_old.json"))
    // 후속을 끝낸 뒤의 명령부터 모두 예외로 끝난다. 죽은 실행처럼 뒤처리를 하지 못한다
    dieAt = "task-update"
    await run()
    dieAt = ""
    const left = [{ dispatch: "ctx_twin", task: "task_twin", terminal: "term_twin", spec: "/specs/next.md", ending: "keep" as const }]
    assert.deepEqual(readLaunch(repo, "ctx_old")!.undelivered, left)
    // 사용자가 남은 터미널을 닫고 다시 부른다
    rmSync(reqDir, { recursive: true, force: true })
    revivedAgain()
    const r = await run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.deepEqual(readLaunch(repo, "ctx_new")!.undelivered, left)
    assert.equal(readLaunch(repo, "ctx_old")!.undelivered, undefined)
  })

test("지시를 전하고 나면 전할 지시를 어느 기록에도 남기지 않는다", async () => {
  revived()
  assert.equal((await run()).status, 0)
  for (const dispatch of ["ctx_old", "ctx_new"]) assert.equal(readLaunch(repo, dispatch)!.undelivered, undefined)
})

test("후속 dispatch 가 그사이 스스로 끝났으면 그 터미널을 잇되 Task 결과를 바꾸거나 지시를 다시 전하지 않는다", async () => {
  revived((s) => (s.twinSettled = true))
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUMED ctx_new term_twin sess-1$/m)
  assert.deepEqual([...calls("task-update"), ...calls("orchestration", "send")], [])
  assert.equal(readLaunch(repo, "ctx_twin")!.spec, "/specs/next.md")
  for (const dispatch of ["ctx_old", "ctx_new"]) assert.equal(readLaunch(repo, dispatch)!.undelivered, undefined)
  revived((s) => ((s.twinSettled = true), (s.fail.start = true)))
  const failed = await run()
  assert.equal(failed.status, 1, failed.stdout + failed.stderr)
  assert.doesNotMatch(failed.stdout, /\/specs\/next\.md/, "이미 끝낸 지시를 다시 보내라고 하지 않는다")
})

test("이어 띄우면 상주 루프가 볼 옛 dispatch 와 세션을 기록에 남긴다", async () => {
  revived((s) => {
    s.twins = []
    s.terminals = []
  })
  psLines = []
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const { from, session, at } = readLaunch(repo, "ctx_new")!.resumed!
  assert.deepEqual([from, session], ["ctx_old", "sess-1"])
  assert.ok(Date.parse(at) > 0)
})

for (const [name, now, switched] of [
  ["같은 계정으로 이어 띄우면 계정이 바뀐 기록을 남기지 않는다", "acct-a", []],
  ["다른 계정으로 이어 띄우면 계정이 바뀐 기록을 한 줄 남긴다", "acct-b", [["ctx_new", "ctx_old", "acct-b"]]],
  ["지금 계정을 읽지 못하면 바뀐 기록 없이 앞 계정을 옮긴다", null, []],
] as const)
  test(name, async () => {
    setState((s) => (s.account = now))
    recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md", account: "acct-a" })
    const r = await run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.deepEqual(
      accountSwitches(repo).map((row) => [row.dispatch, row.from, row.account]),
      switched,
    )
    assert.equal(readLaunch(repo, "ctx_new")!.account, now ?? "acct-a")
  })

const refusals: [string, () => void, RegExp][] = [
  ["후속 터미널이 작업 중이면", () => revived((s) => (s.screens.term_twin = ["✻ Working… (12s · esc to interrupt)"])), /이미 다른 터미널에서 돈다: term_twin/],
  ["사용자가 연 터미널일 수 있으면(소유가 owned 가 아님)", () => revived((s) => (s.twins[0].resource.ownershipState = "external")), /이미 다른 터미널에서 돈다: term_twin/],
  ["사용자가 열어 두기로 한 터미널이면", () => revived((s) => (s.twins[0].resource.retainedReason = "user_requested")), /이미 다른 터미널에서 돈다: term_twin/],
  ["이 dispatch 의 후속이 아니면", () => revived((s) => (s.followUpOf = null)), /이미 다른 터미널에서 돈다: term_twin/],
  [
    "쉬는 후속 터미널이 둘이면",
    () => {
      revived((s) => {
        s.terminals.push({ ...s.terminals[0], handle: "term_twin2" })
        s.screens.term_twin2 = s.screens.term_twin
        s.twins.push({ ...s.twins[0], dispatchId: "ctx_twin2", agentTerminalHandle: "term_twin2" })
      })
      psLines.push(psLines[0].replace("21", "22").replace("term_twin", "term_twin2"))
    },
    /이미 다른 터미널에서 돈다: term_twin\(.*, term_twin2\(/,
  ],
  ["dispatch 없는 터미널이면", () => revived((s) => (s.twins = [])), /이미 다른 터미널에서 돈다: term_twin/],
  ["다른 워크트리의 터미널이 같은 세션을 돌면", () => revived((s) => ((s.twins = []), (s.terminals[0].worktreePath = "/elsewhere"))), /이 워크트리의 터미널이 아니거나/],
  ["후속 dispatch 는 살아 있는데 프로세스가 아직 보이지 않으면", () => (revived(), (psLines = [])), /프로세스를 확인하지 못했다/],
  ["프로세스를 조회하지 못하면", () => (revived(), (psFails = true)), /프로세스를 조회하지 못해/],
  ["후속 dispatch 를 읽지 못하면", () => revived((s) => (s.fail.showTwin = true)), /ctx_twin 를 읽지 못했다/],
]
for (const [name, prepare, reason] of refusals)
  test(`${name} 두 번째를 띄우지도 그 터미널을 닫지도 않고, 고를 명령을 낸다`, async () => {
    prepare()
    const r = await run()
    assert.equal(r.status, 3, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-FAIL find /m)
    assert.match(r.stdout, reason)
    assert.match(r.stdout, /^NEXT .*orca terminal close --terminal term_twin/m)
    assert.deepEqual(closed(), ["term_new"])
    assert.deepEqual([...calls("worker-abandon"), ...calls("worker-start"), ...calls("task-update")], [])
    assert.ok(log().every((e) => !e.go))
  })

test("같은 워크트리의 다른 세션과 이름이 앞부분만 같은 세션은 막지 않는다", async () => {
  revived((s) => (s.twins = []))
  psLines = ["  21 claude --resume sess-10 ORCA_TERMINAL_HANDLE=term_twin", "  22 claude --resume other ORCA_TERMINAL_HANDLE=term_twin", "  23 vim --resume sess-1 ORCA_TERMINAL_HANDLE=term_twin"]
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUMED ctx_new term_new sess-1$/m)
  assert.deepEqual(closed(), [])
})

test("한도로 멈춘 worker 의 옛 터미널은 같은 세션이어도 막지 않고, 다른 터미널이 돌면 옛 dispatch 를 건드리지 않는다", async () => {
  psLines = ["  21 claude --resume sess-1 ORCA_TERMINAL_HANDLE=term_old"]
  assert.equal((await run()).status, 0)
  rmSync(logFile)
  setState((s) => s.terminals.push({ handle: "term_twin", worktreePath: worktree, agentIdentity: "claude", connected: true }))
  psLines.push("  22 claude --resume sess-1 ORCA_TERMINAL_HANDLE=term_twin")
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.deepEqual(closed(), ["term_new"])
  assert.deepEqual(calls("worker-abandon"), [])
})

test("한도로 멈춘 worker 는 이 dispatch 의 쉬는 후속 터미널이 있어도 그 터미널에 잇지 않는다", async () => {
  revived((s) => {
    s.dispatch.status = "running"
    s.terminals.push({ handle: "term_old", worktreePath: worktree, agentIdentity: "claude", connected: true })
    s.screens.term_old = baseState().screens.term_old
  })
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /이미 다른 터미널에서 돈다: term_twin/)
  assert.deepEqual([...calls("worker-abandon"), ...calls("worker-start")], [])
})

test("옛 dispatch 를 정리하는 사이 같은 세션이 다른 터미널에서 되살아나면 두 번째를 출발시키지 않는다", async () => {
  afterOrca = {
    word: "worker-abandon",
    change: () => {
      const s = JSON.parse(readFileSync(stateFile, "utf8")) as State
      s.terminals.push({ handle: "term_twin", worktreePath: worktree, agentIdentity: "claude", connected: true })
      writeFileSync(stateFile, JSON.stringify(s))
      psLines = ["  21 claude --resume sess-1 ORCA_TERMINAL_HANDLE=term_twin"]
    },
  }
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL find .*이미 다른 터미널에서 돈다: term_twin/m)
  assert.deepEqual(closed(), ["term_old", "term_new"])
  assert.deepEqual(calls("worker-start"), [])
  assert.ok(log().every((e) => !e.go))
})

// 터미널이 사라진 failed dispatch. 바로 이어 띄울 수 있는 상태다
const lost = (patch: (s: State) => void = () => {}) =>
  setState((s) => {
    s.dispatch.status = "failed"
    s.tasks[0].status = "ready"
    s.terminals = []
    patch(s)
  })

const recorded = () => recordLaunch(repo, { dispatch: "ctx_old", task: "task_a", terminal: "term_old", worktree, branch: "feat/old", run: "run_a", spec: "/specs/old.md" })

const untouched: [string, () => void, RegExp, number?][] = [
  ["Run 을 모르면", () => lost((s) => delete s.dispatch.runId), /Run 이나 Task 를 읽지 못했다/],
  ["Task 를 모르면", () => lost((s) => delete s.dispatch.taskId), /Run 이나 Task 를 읽지 못했다/],
  ["모델을 모르면", () => lost((s) => delete s.worker.startOptions.launch.effective.model), /모델이 없다/],
  ["워크트리가 사라졌으면", () => (recorded(), lost((s) => (s.worker.worktreeId = "ws::/gone/wt"))), /워크트리 \/gone\/wt 가 없다/],
  ["워크트리를 모르면", () => (recorded(), lost((s) => delete s.worker.worktreeId)), /워크트리 - 가 없다/],
  ["마지막 dispatch 를 모르면", () => lost((s) => (s.latest = null)), /더 새 dispatch - 가 있다/],
  ["살아 있는 dispatch 의 터미널이 목록에 없으면", () => setState((s) => (s.terminals = [])), /터미널이 열려 있지 않다/],
  ["터미널 목록을 읽지 못해 옛 터미널이 닫혔는지 모르면", () => lost((s) => (s.fail.list = true)), /list failed/, 1],
  ["살아 있는 dispatch 의 화면을 읽지 못하면", () => setState((s) => (s.fail.read = true)), /화면을 읽지 못했다/, 1],
  ["failed 인데 Task 가 ready 가 아니면", () => lost((s) => (s.tasks[0].status = "completed")), /상태 failed, Task 상태 completed 는 resume 대상이 아니다/],
  [
    "다른 Task 만 ready 면",
    () =>
      lost(
        (s) =>
          (s.tasks = [
            { id: "task_x", status: "ready" },
            { id: "task_a", status: "completed" },
          ]),
      ),
    /Task 상태 completed 는 resume 대상이 아니다/,
  ],
  ["끝난 dispatch 면", () => lost((s) => (s.dispatch.status = "completed")), /상태 completed, Task 상태 ready 는 resume 대상이 아니다/],
  [
    "끝난 dispatch 의 맡은 handle 은 닫혔어도 Orca 가 답한 터미널이 열려 있으면",
    () => lost((s) => ((s.dispatch.assigneeHandle = "term_gone"), (s.terminals = [{ handle: "term_old", worktreePath: worktree }]))),
    /터미널 term_old 이 아직 열려 있다/,
  ],
  [
    "끝난 dispatch 의 터미널을 맡은 handle 로만 알 때 그 터미널이 열려 있으면",
    () => lost((s) => (delete s.worker.agentTerminalHandle, (s.terminals = [{ handle: "term_old", worktreePath: worktree }]))),
    /터미널 term_old 이 아직 열려 있다/,
  ],
  [
    "끝난 dispatch 의 터미널을 터미널 칸으로만 알 때 그 터미널이 열려 있으면",
    () =>
      lost((s) => {
        delete s.worker.agentTerminalHandle
        delete s.dispatch.assigneeHandle
        s.shownTerminal = { handle: "term_seen" }
        s.terminals = [{ handle: "term_seen", worktreePath: worktree }]
      }),
    /터미널 term_seen 이 아직 열려 있다/,
  ],
]
for (const [name, prepare, reason, code = 3] of untouched)
  test(`${name} 새 터미널을 열지 않고 거부한다`, async () => {
    prepare()
    const r = await run()
    assert.equal(r.status, code, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-FAIL target /m)
    assert.match(r.stdout, reason)
    assert.deepEqual(writes(), [])
  })

test("실제 실행 설정이 없으면 요청한 설정, 시작 옵션의 에이전트 순으로 쓰고 워크트리도 시작 옵션에서 찾는다", async () => {
  for (const [options, expected] of [
    [{ launch: { requested: { agent: "claude", model: "m-req", effort: "high" } }, resolvedWorktreeId: `ws::${worktree}` }, ["claude", "m-req", "high"]],
    [{ agent: "claude", launch: { requested: { model: "m-req" } }, worktree: `path:${worktree}` }, ["claude", "m-req", null]],
  ] as const) {
    lost((s) => {
      delete s.worker.worktreeId
      s.worker.startOptions = options
    })
    rmSync(logFile, { force: true })
    const r = await run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const { agent, model, effort, worktree: at } = calls("terminal", "create")[0].request!
    assert.deepEqual([agent, model, effort, at], [...expected, worktree])
  }
})

test("옛 claude 의 --plugin-dir 를 읽지 못해도 이어 띄우고, 한도로 멈춘 worker 가 아니면 찾지 않는다", async () => {
  psFails = true
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(calls("terminal", "create")[0].request!.pluginDir, null)
  psFails = false
  // Orca 가 준 플러그인 폴더가 아니어도 옛 worker 가 쓰던 값을 그대로 쓴다
  view = "/opt/view"
  rmSync(logFile)
  setState(() => {})
  assert.equal((await run()).status, 0)
  assert.equal(calls("terminal", "create")[0].request!.pluginDir, view)
  rmSync(logFile)
  lost()
  assert.equal((await run()).status, 0)
  assert.equal(calls("terminal", "create")[0].request!.pluginDir, null)
})

test("옛 터미널과 이름이 앞부분만 같은 터미널의 --plugin-dir 는 쓰지 않는다", async () => {
  setState((s) => {
    s.dispatch.assigneeHandle = s.worker.agentTerminalHandle = s.terminals[0].handle = "term_ol"
    s.screens.term_ol = s.screens.term_old
  })
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(calls("terminal", "create")[0].request!.pluginDir, null)
})

test("새 터미널의 handle 을 바깥 칸으로 받아도 쓰고, 받지 못하면 옛 dispatch 를 건드리지 않는다", async () => {
  setState((s) => (s.created = { handle: "term_new" }))
  assert.match((await run()).stdout, /^RESUMED ctx_new term_new /m)
  rmSync(logFile)
  setState((s) => (s.created = { terminal: {} }))
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL find .*응답에 handle 이 없다/m)
  assert.deepEqual([...calls("worker-abandon"), ...calls("worker-start"), ...calls("terminal", "close")], [])
})

test("새 터미널의 실행기가 시한 안에 답하지 않으면 새 터미널만 닫고 옛 dispatch 를 건드리지 않는다", async () => {
  setState((s) => (s.found = null))
  const r = await run(["--dispatch", "ctx_old", "--timeout-ms", "1"])
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL find 새 터미널의 실행기가 시한 안에 결과를 쓰지 않았다/m)
  assert.deepEqual(closed(), ["term_new"])
  assert.deepEqual(calls("worker-abandon"), [])
})

test("새 터미널의 실행기는 이 명령의 시한보다 먼저 출발 신호를 포기하지 않는다", async () => {
  const before = Date.now()
  assert.equal((await run(["--dispatch", "ctx_old", "--timeout-ms", "50000"])).status, 0)
  const { goDeadline } = calls("terminal", "create")[0].request!
  assert.ok(Number(goDeadline) > Date.now() + 50_000, `시한 ${Number(goDeadline) - before}ms`)
})

test("새 터미널의 실행기가 늦게 답해도 시한 안이면 이어 띄운다", async () => {
  setState((s) => (s.found = null))
  setTimeout(() => writeFileSync(join(reqDir, "found.json"), JSON.stringify(baseState().found)), 100)
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUMED ctx_new term_new sess-1$/m)
})

test("에이전트가 늦게 붙어도 시한 안이면 기다렸다가 잇는다", async (t) => {
  const later = setTimeout
  t.mock.method(globalThis, "setTimeout", (done: () => void, ms = 0) => later(done, ms / 100))
  setState((s) => (s.newIdentity = null))
  later(() => {
    const s = JSON.parse(readFileSync(stateFile, "utf8")) as State
    writeFileSync(stateFile, JSON.stringify({ ...s, newIdentity: "claude" }))
  }, 150)
  const r = await run()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUMED ctx_new term_new sess-1$/m)
})

for (const [name, command] of [
  ["화면을", "read"],
  ["터미널 목록을", "list"],
] as const)
  test(`출발한 뒤 ${name} 한 번 읽지 못해도 출발한 에이전트를 닫지 않고 기다렸다가 잇는다`, async (t) => {
    const later = setTimeout
    t.mock.method(globalThis, "setTimeout", (done: () => void, ms = 0) => later(done, ms / 100))
    setState((s) => (s.fail.onceAfterGo = command))
    const r = await run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUMED ctx_new term_new sess-1$/m)
    assert.deepEqual(closed(), ["term_old"])
  })

test("새 터미널에 다른 에이전트가 붙어 있거나 다른 터미널에만 에이전트가 있으면 준비된 것으로 보지 않는다", async () => {
  for (const [identity, seen] of [
    ["codex", "codex"],
    [null, "-"],
  ]) {
    setState((s) => {
      s.newIdentity = identity
      s.terminals.unshift({ handle: "term_else", worktreePath: "/elsewhere", agentIdentity: "claude", connected: true })
    })
    const r = await run(["--dispatch", "ctx_old", "--timeout-ms", "1"])
    assert.equal(r.status, 3, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^RESUME-FAIL start-agent .*마지막 상태 agentIdentity=${seen}`, "m"))
    // 앞 실행의 잠금은 이 프로세스의 pid 라 살아 있는 것으로 보인다
    rmSync(reqDir, { recursive: true })
  }
  assert.deepEqual(calls("worker-start"), [])
})

test("에이전트가 뜬 뒤 Task 상태를 읽지 못하면 잇지 않고 새 터미널을 남긴다", async () => {
  setState((s) => (s.fail.tasksAfterGo = true))
  const r = await run()
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL link Task 상태를 읽지 못했다\(터미널 term_new 은 남긴다\)/m)
  assert.deepEqual(calls("worker-start"), [])
  assert.deepEqual(closed(), ["term_old"])
})

test("Task 가 blocked 면 --retry-of 를 붙이고, 직접 부른 실행은 --from 을 붙이지 않는다", async () => {
  lost((s) => {
    s.dispatch.status = "abandoned"
    s.tasks = [
      { id: "task_x", status: "ready" },
      { id: "task_a", status: "blocked" },
    ]
  })
  // 대기 항목 없이 남은 REPLAY_FROM 은 쓰지 않는다. dispatch 와 같은 --run 은 받는다
  const r = await run(["--dispatch", "ctx_old", "--run", "run_a"], { [REPLAY_FROM]: "term_other" })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const start = calls("worker-start")[0].args
  assert.equal(start[start.indexOf("--retry-of") + 1], "ctx_old")
  assert.ok(!start.includes("--from"))
})

test("시작 응답의 dispatch id 가 어느 칸에 있어도 이은 것으로 보고, 없으면 이었다고 알리지 않는다", async () => {
  for (const [started, code] of [
    [{ dispatchId: "ctx_new" }, 0],
    [{ worker: { dispatchId: "ctx_new" } }, 0],
    [{ worker: {} }, 1],
  ] as const) {
    lost((s) => (s.started = started))
    const r = await run()
    assert.equal(r.status, code, r.stdout + r.stderr)
    assert.equal(/^RESUMED ctx_new /m.test(r.stdout), code === 0)
  }
})

test("시작이 실패로 끝났으면 응답에 dispatch id 가 있어도 이었다고 알리지 않고, 그 id 로 자리를 적어 둔다", async () => {
  for (const halfStarted of [
    { ok: false, code: 0 },
    { ok: true, code: 1 },
  ]) {
    lost((s) => (s.halfStarted = halfStarted))
    const r = await run()
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^RESUME-FAIL link /m)
    assert.doesNotMatch(r.stdout, /^RESUMED /m)
    const dir = join(root, "machine", "worker-launch")
    const starts = readdirSync(dir).filter((name) => name.startsWith("start-"))
    assert.deepEqual(
      starts.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")).dispatch),
      ["ctx_new"],
    )
    rmSync(reqDir, { recursive: true, force: true })
  }
})

test("시작 응답을 읽지 못하면 이었는지 모르는 새 터미널을 남기고, 다시 이어 띄우는 대신 그 터미널을 잇는 명령을 낸다", async () => {
  lost((s) => (s.fail.startSilent = true))
  const r = await run()
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL link /m)
  assert.match(r.stdout, /^NEXT .* worker launch .* --terminal term_new$/m)
  assert.deepEqual(closed(), [])
})

test("직접 부른 실행의 연결이 거절되면 새 터미널을 남겨 두고 잇는 명령을 낸다", async () => {
  lost((s) => (s.fail.startFence = true))
  const r = await run()
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^NEXT .* --terminal term_new$/m)
  assert.deepEqual(closed(), [])
})

// 대기 목록의 항목으로 다시 부른 실행
async function replayed() {
  const queue = join(repo, ".orch", "queue")
  mkdirSync(queue, { recursive: true })
  const args = ["--dispatch", "ctx_old"]
  const row = {
    id: "wait_resume",
    command: "resume",
    resumeDispatch: "ctx_old",
    run: "run_a",
    spec: "/specs/old.md",
    args: ["--repo", repo, ...args],
    cwd: repo,
    registeredAt: Date.now(),
    notifiedAt: null,
  }
  writeFileSync(join(queue, "launch-wait.json"), JSON.stringify([row]))
  return run(args, { [REPLAY_ID]: "wait_resume", [REPLAY_FROM]: "term_coordinator" })
}

test("대기열에서 띄웠어도 코디네이터가 바뀐 거절이 아니면 이었는지 모르는 새 터미널을 닫지 않는다", async () => {
  lost((s) => (s.fail.start = true))
  const r = await replayed()
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.doesNotMatch(r.stderr, new RegExp(START_FENCED))
  assert.deepEqual(closed(), [])
})

test("대기열에서 이미 돌던 터미널의 연결이 거절돼도 그 터미널은 닫지 않는다", async () => {
  revived((s) => (s.fail.startFence = true))
  const r = await replayed()
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /이미 돌던 터미널이라 닫지 않는다/)
  assert.deepEqual(closed(), ["term_new"])
})

test("후속 dispatch 를 끝내지 못하면 그 터미널을 잇지 않고 새 터미널만 닫는다", async () => {
  revived((s) => (s.fail.abandonTwin = true))
  const r = await run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /^RESUME-FAIL cleanup 같은 세션을 도는 후속 dispatch ctx_twin 를 abandon 하지 못했다/m)
  assert.deepEqual(closed(), ["term_new"])
  assert.deepEqual([...calls("worker-start"), ...calls("task-update")], [])
})

test("후속 dispatch 가 맡던 검증은 새 dispatch 가 이어받고, 스스로 끝난 후속의 검증은 그대로 둔다", async () => {
  const orchDir = join(repo, ".orch")
  for (const [settled, holder] of [
    [false, "ctx_new"],
    [true, "ctx_twin"],
  ] as const) {
    revived((s) => (s.twinSettled = settled))
    putRecord(orchDir, "feat/x", [request(1), assign(1, "r1", "ctx_twin")])
    const r = await run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const { assignee } = verificationState(recordEvents(orchDir, "feat/x"), 1)
    assert.equal(assignee?.kind === "worker" ? assignee.dispatch : null, holder)
  }
})

test("worker 의 저장소를 확인하지 못하거나 메인 표지를 통과하지 못하면 아무것도 하지 않는다", async () => {
  setState((s) => (s.fail.show = true))
  const unread = await run()
  assert.equal(unread.status, 1, unread.stdout + unread.stderr)
  assert.match(unread.stderr, /MAIN-TARGET-UNKNOWN/)
  setState(() => {})
  assert.equal((await run(["--dispatch", "ctx_old", "--not-main", " "])).status, 2)
  assert.deepEqual(writes(), [])
})

test("모르는 옵션과 잘못된 시한은 2 로, 도움말은 0 으로 끝나고 Orca 를 부르지 않는다", async () => {
  const good = ["--dispatch", "ctx_old"]
  for (const args of [
    [...good, "--unknown"],
    [...good, "--timeout-ms", "0"],
    [...good, "--timeout-ms", "1.5"],
    [...good, "--timeout-ms", "x"],
  ])
    assert.equal((await run(args)).status, 2, args.join(" "))
  const help = await run(["--help"])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--dispatch/)
  assert.deepEqual(log(), [])
})

test("orch worker resume 은 resume-worker.ts 를 dispatch 와 저장소로 부른다", async () => {
  const r = await throughEntry((start) => orch(["worker", "resume", "--dispatch", "ctx_old", "--repo", repo], start), root)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["worker/resume-worker.ts", ["--dispatch", "ctx_old", "--repo", repo]]],
  )
})
