// relaunch-worker.ts 를 임시 저장소와 상태 파일로 움직이는 가짜 orca 로 본다. Orca 에는 닿지 않는다.
// 다시 띄우기와 띄우기 전 검사는 각 명령의 main 을 같은 프로세스에서 부른다.

import assert from "node:assert/strict"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as limitClear } from "./limit-clear.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { launchInProcess } from "../../tests/helpers/launch-worker-inproc.ts"
import { launchRunner } from "../../tests/fixtures/launch-worker-run.ts"
import { withLocker } from "../lib/flock.ts"
import { run, withRun, type AsyncRunner } from "../lib/proc.ts"
import { retryLaunchWaits } from "../loop/steps/launch-queue.ts"
import { REPLAY_ID, TAKES_OVER } from "../lib/launch/launch-queue.ts"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { main as orch } from "../../bin/orch.ts"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { readLaunch as readLaunchRecord, recordLaunch as writeLaunchRecord } from "../lib/launch/launched.ts"
import { recordHistory } from "../lib/launch/launch-history.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import { fixedSelectionLine, main } from "./relaunch-worker.ts"
import { claudeProfile, codexUsage, CREATOR, rollout, session, token, turn, window } from "../../tests/fixtures/usage-limits.ts"
import { workerPathWithOrch } from "../../tests/fixtures/worker-orch.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { FAKE_LINT_ENV, fakeLintValue } from "../../tests/fixtures/fake-spec-lint.ts"
import { WORKER_HELP } from "../lib/help/worker.ts"
import { recordLimitReset, recordWorkerLimited } from "../lib/worker/worker-limited.ts"

const LAUNCH = fileURLToPath(new URL("./launch-worker.ts", import.meta.url))

// 상태 파일로 움직이는 가짜 orca. 받은 인자를 한 줄씩 기록한다. 확장자가 없어 타입 문법 없이 쓴다.
// worker-abandon 은 dispatch 를 abandoned 로, Task 를 after_abandon 상태로 바꾸고 opened 의 터미널을 목록에 더한다. terminal close 는 목록에서 뺀다.
// terminal read 는 state.screen 을 화면으로 낸다. 기본은 사용 한도 안내다
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const file = process.env.FAKE_STATE
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
const args = process.argv.slice(2).filter((a) => a !== '--json' && a !== '--full')
fs.appendFileSync(process.env.FAKE_LOG, 'orca ' + args.join(' ') + '\\n')
function out(result, code = 0) {
  fs.writeFileSync(file, JSON.stringify(state))
  fs.writeSync(1, JSON.stringify({ ok: code === 0, result, ...(code ? { error: { code: 'boom', message: 'boom' } } : {}) }) + '\\n')
  process.exit(code)
}
function opt(name) {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : null
}
const is = (a, b) => args[0] === a && args[1] === b
if (is('account', 'list') && state.accounts) out(state.accounts[opt('--agent')] ?? { ...state.accounts, rateLimits: { claude: state.accounts.claude?.rateLimits, codex: state.accounts.codex?.rateLimits } })
if (is('worktree', 'list')) out({ worktrees: [{ path: state.worktree }] })
if (is('orchestration', 'run-list')) out({ runs: [] })
if (is('orchestration', 'worker-list')) out({ workers: [] })
if (is('repo', 'show')) out({ repo: {} })
// terminals_default 는 --limit 을 주지 않았을 때, terminals_max 는 언제나 낼 수 있는 가장 큰 수다
// terminals_lost 는 옛 dispatch 를 abandon 한 뒤의 목록 읽기를 실패시킨다
// late_shell 은 다시 연 빈 셸을 옛 터미널을 닫은 뒤 두 번째 목록부터 낸다
// shell_list_fails 는 옛 터미널을 닫은 뒤의 첫 목록 읽기를 실패시킨다
if (is('terminal', 'list')) {
  if (state.shell_list_fails && !state.terminals.some((t) => t.handle === 'term_old')) { state.shell_list_fails = false; out({}, 1) }
  if (state.late && --state.late.reads < 0) { state.terminals.push(state.late.shell); state.late = null }
  if (state.terminals_lost && state.dispatches.ctx_old.status === 'abandoned') out({}, 1)
  const shown = state.terminals.slice(0, Math.min(Number(opt('--limit') || state.terminals_default || 1000), state.terminals_max || Infinity))
  out({ terminals: shown, truncated: shown.length < state.terminals.length })
}
if (is('terminal', 'read')) out({ terminal: { tail: state.screen } }, state.read_fails ? 1 : 0)
if (is('terminal', 'close')) {
  if (state.close_fails) { state.close_fails = false; out({}, 1) }
  if (state.close_fails_for === opt('--terminal')) out({}, 1)
  state.terminals = state.terminals.filter((t) => t.handle !== opt('--terminal'))
  // Orca 는 worker 터미널을 닫으면 그 탭에 빈 셸을 다시 연다
  if (state.late_shell) state.late = { reads: 1, shell: { handle: 'term_shell', worktreePath: state.worktree } }
  state.late_shell = false
  if (state.reopen_shell && opt('--terminal') === 'term_old') state.terminals.push({ handle: 'term_shell', title: 'Terminal 1', worktreePath: state.shell_path || state.worktree, ...state.shell })
  out({})
}
if (is('orchestration', 'worker-show')) {
  const id = opt('--dispatch')
  const d = state.dispatches[id]
  if (!d) out({}, 1)
  out({ dispatch: Object.assign({ id }, d), worker: { agentTerminalHandle: d.terminal, worktreeId: 'repo::' + state.worktree, startOptions: { launch: { effective: d.effective } }, stage: 'input_accepted', ...d.worker } })
}
if (is('orchestration', 'dispatch-show') && state.latest_fails) out({}, 1)
if (is('orchestration', 'dispatch-show')) out({ dispatch: { id: state.latest, status: (state.dispatches[state.latest] || {}).status } })
if (is('orchestration', 'task-list')) {
  if (state.task_list_fails && state.dispatches.ctx_old.status === 'abandoned') { state.task_list_fails = false; out({}, 1) }
  out({ tasks: [...(state.other_tasks || []), { id: 'task_1', status: state.task }] })
}
if (is('orchestration', 'worker-abandon')) {
  if (state.abandon_fails) out({}, 1)
  if (state.abandon_errors_after) {
    state.dispatches[opt('--dispatch')].status = 'abandoned'
    out({}, 1)
  }
  state.dispatches[opt('--dispatch')].status = 'abandoned'
  state.task = state.after_abandon
  if (state.opened) state.terminals.push(state.opened)
  if (state.accounts_after_abandon) state.accounts = state.accounts_after_abandon
  out({})
}
if (is('orchestration', 'worker-start')) {
  if (state.start_fails) out({ failedStage: 'agent_readiness' }, 1)
  // 새 dispatch 를 만든 뒤 연결이 끊겨 receipt 에 dispatch id 가 없는 실패
  if (state.start_loses) {
    const lost = state.start_loses
    state.start_loses = null
    state.dispatches[lost] = { runId: 'run_1', taskId: state.lost_task || 'task_1', status: 'failed', terminal: null }
    state.latest = lost
    state.task = 'failed'
    out({}, 1)
  }
  const id = state.next_ids.shift()
  state.dispatches[id] = { runId: 'run_1', taskId: 'task_1', status: 'dispatched', terminal: 'term_new' }
  state.latest = id
  out({ dispatch: { id, taskId: 'task_1' }, launch: { effective: {} } })
}
process.exit(3)
`

const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
}

let binDir: string
let tmp: string
let repo: string
let wt: string
let spec: string
let log: string
let stateFile: string
let env: NodeJS.ProcessEnv
let memory: MemoryGit
// 워크트리의 git 상태 읽기를 실패시킨다
let statusFails: boolean

function withRepo<T>(action: () => T): T {
  return withRun((argv, opts) => {
    assert.equal(argv[0], "git")
    return memory.run(argv.slice(1), opts)
  }, action)
}

const readLaunch = (...args: Parameters<typeof readLaunchRecord>) => withRepo(() => readLaunchRecord(...args))
const recordLaunch = (...args: Parameters<typeof writeLaunchRecord>) => withRepo(() => writeLaunchRecord(...args))

// 테스트 프로세스가 쓰는 띄우기 기록이 임시 저장소의 .orch 에 가게 한다
delete process.env.ORCH_DIR

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), "relaunch-bin-")))
  linkBin(binDir, "orca", FAKE_ORCA.replace(/^#![^\n]*\n/, ""))
})
after(() => rmSync(binDir, { recursive: true, force: true }))

function git(...args: string[]): void {
  const done = memory.run(args, { env })
  assert.equal(done.code, 0, done.stderr)
}

// impl-explore 행의 worker 는 codex 다. 사용 한도로 바꾼 claude 는 후보 밖 이유를 단다
const selectionLine = (agent: string, model: string, effort: string) =>
  `worker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: impl-explore. 이유: 테스트.${agent === "codex" ? "" : " 후보 밖: codex 사용 한도."}`

function writeSpec(agent: string, model: string, effort: string): void {
  // 할 일 절은 실제로 띄운 launch-worker 의 진짜 지시서 검사를 통과하게 둔다
  writeFileSync(spec, `# 일\n\n브랜치: \`feat/a\`\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n${selectionLine(agent, model, effort)}\n## 할 일\n루프 없이: 테스트 지시서다\n`)
}

beforeEach(() => {
  memory = new MemoryGit()
  statusFails = false
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "relaunch-")))
  repo = join(tmp, "repo")
  wt = join(tmp, "wt")
  spec = join(tmp, "spec.md")
  log = join(tmp, "log.txt")
  stateFile = join(tmp, "state.json")
  writeFileSync(join(tmp, "spec-common.md"), `${ownMark()}\n`)
  writeFileSync(join(tmp, "template.md"), "- 공통 규칙이다. <!-- orch-rule: verify -->\n")
  env = {
    ...process.env,
    SPEC_TEMPLATE: join(tmp, "template.md"),
    ...GIT_ENV,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
    GIT_CEILING_DIRECTORIES: tmp,
    ORCA: join(binDir, "orca"),
    CODEX_BIN: join(tmp, "no-codex"),
    // Orca 계정 조회(orca account list)를 부르지 않고 셸의 codex 환경을 쓴다. 계정 홈 판정은 model-generation.spec.ts 가 본다
    ORCH_WORKER_CODEX_HOME: "",
    // 감지 기록도 이 기계의 것을 읽지 않는다
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_MACHINE_CONFIG: join(tmp, "machine.json"),
    ORCH_CAPACITY_FORCE: "open",
    FAKE_STATE: stateFile,
    FAKE_LOG: log,
    // 같은 프로세스에서 부르는 launch-worker 의 지시서 검사는 발견 없음이다. 실제로 띄운 launch-worker 는 진짜 검사를 쓴다
    [FAKE_LINT_ENV]: fakeLintValue([]),
    ORCA_CLAUDE_PROFILES: join(tmp, "no-profiles"),
    // Grok 요금제 한도도 이 기계의 계정으로 읽지 않는다. 이 기계의 Grok 이 소진되면 Grok 으로 넘기는 테스트가 깨진다
    GROK_HOME: join(tmp, "no-grok-home"),
    GROK_BIN: join(tmp, "no-grok"),
    ORCH_WORKER_PATH: workerPathWithOrch(tmp),
    LAUNCH_POLL: "0",
    // 실제 Claude 세션 기록을 기다리지 않는다. 계열 이름으로 띄운 뒤의 모델 ID 읽기는 「모델 세대」 에서 본다
    LAUNCH_MODEL_WAIT: "0",
    LAUNCH_WT_POLL: "0",
    LAUNCH_WT_WAIT: "3",
    RELAUNCH_SHELL_WAIT_MS: "0",
  }
  delete env.ORCH_DIR
  delete env.ORCH_OUTPUT
  git("init", "-q", "-b", "main", repo)
  writeFileSync(join(repo, "a.txt"), "a\n")
  git("-C", repo, "add", "a.txt")
  git("-C", repo, "commit", "-qm", "init")
  git("-C", repo, "worktree", "add", "-q", wt, "-b", "feat/a")
  writeSpec("codex", "gpt-6.1-sol", "medium")
  recordLaunch(repo, { dispatch: "ctx_old", task: "task_1", terminal: "term_old", worktree: wt, branch: "feat/a", run: "run_1", spec, agent: "codex", model: "gpt-6.1-sol", effort: "medium" })
  state({})
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function state(values: Record<string, unknown>): void {
  writeFileSync(
    stateFile,
    JSON.stringify({
      worktree: wt,
      terminals: [{ handle: "term_old", worktreePath: wt }],
      dispatches: { ctx_old: { runId: "run_1", taskId: "task_1", status: "running", terminal: "term_old" } },
      latest: "ctx_old",
      task: "dispatched",
      after_abandon: "ready",
      screen: ["작업 로그", "You've hit your usage limit. Upgrade to Pro or try again in 3 hours."],
      next_ids: ["ctx_new"],
      ...values,
    }),
  )
}

const result = (code = 0, stdout = "", stderr = "") => ({ code, stdout, stderr, timedOut: false })
const evaluate = launchRunner(() => result(127))

// 실제 띄우기를 부를 때마다 받은 TAKES_OVER
let takenOver: (string | null)[] = []

const execute: AsyncRunner = (argv, opts = {}) => {
  if (argv[2] === LAUNCH) return launchInProcess(argv.slice(3), { ...opts, env: { ...process.env, ...opts.env }, asyncRunner: execute })
  if (process.env.LAUNCH_WORKER && argv[2] === process.env.LAUNCH_WORKER) {
    const args = argv.slice(3)
    const called = ["launcher", ...args].join(" ")
    appendFileSync(log, `${called}\n`)
    if (args.includes("--preflight")) return Promise.resolve(result(Number(process.env.FAKE_PREFLIGHT_CODE ?? "0"), process.env.FAKE_PREFLIGHT_OUT ?? "PREFLIGHT-OK\n"))
    takenOver.push((opts.env ?? {})[TAKES_OVER] ?? null)
    const output = process.env.FAKE_LAUNCH_OUT
    return Promise.resolve(result(Number(process.env.FAKE_LAUNCH_CODE ?? "0"), output ? `${output}\n` : ""))
  }
  return Promise.resolve(run(argv, opts))
}

function inRelaunch(action: () => Promise<number>, callEnv = env) {
  return callIn(
    () => withLocker(async (_file, work) => work(), action),
    callEnv,
    {
      git: (argv, opts) => {
        const zero = argv.includes("--porcelain") && argv.includes("--untracked-files=all")
        if (zero && statusFails) return result(128, "", "fatal: index file corrupt\n")
        const r = memory.run(zero ? [...argv.slice(1), "-z"] : argv.slice(1), opts)
        return zero ? { ...r, stdout: r.stdout.replaceAll("\0", "\n") } : r
      },
      orca: evaluate,
      codex: evaluate,
      "no-codex": () => result(127, "", `spawnSync ${env.CODEX_BIN} ENOENT`),
      "no-grok": () => result(127),
      "grok-usage": evaluate,
      "ssh-add": () => result(1),
      lsof: () => result(),
      ps: (argv) => (argv.includes("-p") ? fakePs(() => result(1))(argv) : result()),
      node: (argv) => {
        if (argv[2]?.endsWith("/codex-hook-trust.ts")) return result(1)
        if (argv[1] === "--input-type=module" && argv[4]?.endsWith("/usage-api.js")) {
          const match = /\? '([^']+)' : null/.exec(readFileSync(fileURLToPath(argv[4]), "utf8"))
          assert.ok(match)
          return result(0, match[1])
        }
        throw new Error(`가짜가 없는 명령: ${argv.join(" ")}`)
      },
    },
    { cwd: repo },
  )
}

async function relaunch(extra: string[] = [], worker = ["--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium"], callEnv = env, dispatch = "ctx_old") {
  rmSync(join(env.ORCH_MACHINE_DIR!, "worker-launch"), { recursive: true, force: true })
  const done = await inRelaunch(() => main(["--dispatch", dispatch, "--run", "run_1", ...extra, "--", ...worker], execute), callEnv)
  return { code: done.code, out: done.stdout + done.stderr, stdout: done.stdout }
}

function relaunchFake(output: string, code: number, extra: string[] = []) {
  return relaunch(extra, undefined, { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: output, FAKE_LAUNCH_CODE: String(code) })
}

function orcaCalls(): string[] {
  return existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("orca "))
    : []
}

const launcherCalls = () =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("launcher "))

const holdFile = () => join(repo, ".orch/state/relaunch-hold/ctx_old.json")
const touched = (calls: string[]) => calls.filter((c) => /worker-abandon|terminal close|worker-start/.test(c))

describe("띄우기 전 확인", () => {
  test("등급의 조합과 다른 인자를 주면 고칠 줄을 내고 옛 worker 를 건드리지 않는다", async () => {
    const r = await relaunch([], ["--agent", "claude", "--model", "claude-opus-5-5", "--effort", "high"])
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, new RegExp(`^RELAUNCH-FIX ${spec}:5 worker 선택: \`claude\` \`claude-opus-5-5\` effort \`high\`\\. 행: impl-explore\\. 이유: 테스트\\. 다음: `, "m"))
    assert.deepEqual(touched(orcaCalls()), [])
    assert.ok(!existsSync(holdFile()))
  })

  test("다른 Run 의 dispatch 는 거부한다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ dispatches: { ctx_old: { runId: "run_other", taskId: "task_1", status: "running", terminal: "term_old" } } })
    const r = await relaunch()
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED .*Run run_other 의 worker 다/m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("이 저장소에 띄우기 기록이 없으면 거부한다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    rmSync(join(repo, ".orch/state/launched-workers"), { recursive: true })
    const r = await relaunch()
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED .*띄우기 기록이 없다/m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("잘린 터미널 목록이나 링크로 적은 경로 때문에 워크트리의 다른 터미널을 놓치지 않는다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const link = join(tmp, "링크 폴더")
    symlinkSync(wt, link)
    const old = { handle: "term_old", worktreePath: wt }
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ terminals: [old, { handle: "term_user", worktreePath: wt }], terminals_default: 1 }, /옛 worker 밖의 터미널이 있다[\s\S]*term_user/],
      [{ terminals: [old, { handle: "term_user", worktreePath: wt }], terminals_max: 1 }, /남은 터미널을 확인하지 못했다.*잘렸/],
      [{ terminals: [old, { handle: "term_user", worktreePath: link }] }, /옛 worker 밖의 터미널이 있다[\s\S]*term_user/],
    ]
    for (const [values, refusal] of cases) {
      state(values)
      const r = await relaunchFake("LAUNCHED ctx_new", 0)
      assert.equal(r.code, 3, r.out)
      assert.match(r.stdout, refusal)
      assert.deepEqual(touched(orcaCalls()), [])
    }
  })

  test("같은 Task 에 더 새 dispatch 가 있거나 completed 면 거부한다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ latest: "ctx_newer" })
    assert.match((await relaunch()).stdout, /^RELAUNCH-REFUSED 같은 Task 에 더 새 dispatch ctx_newer/m)
    state({ dispatches: { ctx_old: { runId: "run_1", taskId: "task_1", status: "completed", terminal: "term_old" } } })
    const r = await relaunch()
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /worker continue --dispatch/)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("옛 터미널 밖의 터미널이 있으면 목록을 내고 거부한다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({
      terminals: [
        { handle: "term_old", worktreePath: wt },
        { handle: "term_user", title: "사람 셸", worktreePath: wt },
      ],
    })
    const r = await relaunch()
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^ {2}term_user 사람 셸$/m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  // 가짜 orca 와 자식 launch-worker 까지 실제 프로세스로 띄워 거절(종료 코드 3)과 띄우기 성공의 인자, 출력 경계를 본다
  test("커밋 안 된 변경은 --dirty-ack 없이 거부하고, 주면 이유를 넘겨 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    writeFileSync(join(wt, "draft.md"), "초안\n")
    const refused = await relaunch()
    assert.equal(refused.code, 3, refused.out)
    assert.match(refused.stdout, /커밋 안 된 변경이 1개/)
    assert.match(refused.stdout, /^ {2}\?\? draft\.md$/m)
    assert.deepEqual(touched(orcaCalls()), [])
    const r = await relaunch(["--dirty-ack", "앞 worker 의 스펙 초안을 이어받는다"])
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /dirty-ack: 앞 worker 의 스펙 초안을 이어받는다/)
  })

  test("git 상태를 읽지 못하면 변경이 없다고 보지 않고 거부하고, --dirty-ack 을 주면 이유를 넘겨 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    writeFileSync(join(wt, "draft.md"), "초안\n")
    statusFails = true
    const refused = await relaunch()
    assert.equal(refused.code, 3, refused.out)
    assert.match(refused.stdout, /^RELAUNCH-REFUSED 워크트리의 git 상태를 읽지 못해 .*fatal: index file corrupt.*--dirty-ack <이유>/m)
    assert.deepEqual(touched(orcaCalls()), [])
    assert.ok(!existsSync(holdFile()))
    const r = await relaunch(["--dirty-ack", "변경을 직접 확인했다"])
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^RELAUNCHED ctx_old ctx_new$/m)
  })

  test("등호로 붙여 고른 조합도 고른 것으로 보고 --agent, --model, --effort 를 한 벌만 넘긴다", async () => {
    // 지시서와 같은 조합이라 고른 것으로 보지 않으면 한도에 걸린 codex 를 건너뛰어 다른 제공자로 뜬다
    writeSpec("codex", "gpt-6.2-sol", "medium")
    const r = await relaunch([], ["--agent=codex", "--model=gpt-6.2-sol", "--effort=medium"])
    assert.equal(r.code, 0, r.out)
    const started = orcaCalls().find((line) => line.includes("worker-start")) ?? ""
    assert.match(started, / --agent codex --model gpt-6\.2-sol --effort medium$/)
    for (const name of ["--agent", "--model", "--effort"]) assert.equal(started.split(name).length, 2, started)
  })

  test("등호로 붙인 조합이 지시서와 다르면 띄어 적은 것처럼 고칠 줄을 내고 멈춘다", async () => {
    const r = await relaunch([], ["--agent=claude", "--model=claude-opus-5-5", "--effort=high"])
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FIX .*`claude` `claude-opus-5-5` effort `high`/m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("다른 저장소를 --repo 로 주면 이 저장소의 기록을 대신 쓰지 않고 거부한다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const other = join(tmp, "other")
    git("init", "-q", "-b", "main", other)
    const r = await relaunch(["--repo", other])
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED .*띄우기 기록이 없다/m)
  })

  test("같은 Task 의 더 새 dispatch 가 살아 있으면 새 worker 가 이미 떠 있다고 알린다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({
      latest: "ctx_newer",
      dispatches: { ctx_old: { runId: "run_1", taskId: "task_1", status: "abandoned", terminal: "term_old" }, ctx_newer: { runId: "run_1", taskId: "task_1", status: "running", terminal: "term_n" } },
    })
    const r = await relaunch()
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED 새 worker 가 이미 떠 있다\(같은 Task 의 dispatch ctx_newer, 상태 running\)/m)
    assert.match(r.stdout, /orca orchestration worker-show --dispatch ctx_newer 로 그 worker 를 본다/)
    // 거절 글이 안내하는 orch worker 명령은 모두 실제로 있어야 한다
    for (const [, name] of readFileSync(new URL("./relaunch-worker.ts", import.meta.url), "utf8").matchAll(/orch(?:Word\(\)\})? worker ([a-z-]+)/g))
      assert.ok(`worker ${name}` in WORKER_HELP, `없는 명령 orch worker ${name}`)
  })

  test("살아 있는 dispatch 의 화면이 사용 한도가 아니면 거부하고, --working-ack 이면 넘긴다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ screen: ["테스트를 고치는 중", "• Working (12s • esc to interrupt)"] })
    const refused = await relaunch()
    assert.equal(refused.code, 3, refused.out)
    assert.match(refused.stdout, /^RELAUNCH-REFUSED 살아 있는 dispatch 가 사용 한도 화면에서 멈춰 있지 않다/m)
    assert.match(refused.stdout, /^ {2}테스트를 고치는 중$/m)
    assert.deepEqual(touched(orcaCalls()), [])
    const r = await relaunch(["--working-ack", "사용자가 모델을 바꾸라고 했다"])
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^working-ack: 사용자가 모델을 바꾸라고 했다$/m)
  })

  test("돌던 worker 를 끄고 띄우면 자리를 이어받는다고 알리고, 이미 끝난 worker 면 알리지 않는다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    takenOver = []
    await relaunchFake("거부: 한 번 실패한다", 1)
    // 이미 끈 뒤라 상태는 abandoned 지만, 다시 부르면 그 자리를 이어받는다
    await relaunchFake("LAUNCH-QUEUED w1 기다린다", 0)
    rmSync(holdFile())
    state({ dispatches: { ctx_old: { runId: "run_1", taskId: "task_1", status: "failed", terminal: "term_old" } }, task: "failed" })
    await relaunchFake("LAUNCH-QUEUED w2 기다린다", 0)
    assert.deepEqual(takenOver, ["1", "1", null])
  })

  test("codex 에 없는 모델은 abandon 전에 거부한다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    linkBin(tmp, "codex", `console.log('{"models":[{"slug":"gpt-6-luna","visibility":"list","supported_reasoning_levels":[{"effort":"medium"}]}]}')`)
    env = { ...env, CODEX_BIN: join(tmp, "codex") }
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED MODEL-UNAVAILABLE gpt-6\.2-sol/m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("사전 모델 검사는 launch 가 세대를 바꾼 뒤의 모델을 본다", async () => {
    // 목록에 새 세대만 남아도 옛 세대가 적힌 지시서를 MODEL-UNAVAILABLE 로 거부하지 않는다
    writeSpec("codex", "gpt-6.2-sol", "medium")
    linkBin(tmp, "codex", `console.log('{"models":[{"slug":"gpt-6.3-sol","visibility":"list","description":"New.","supported_reasoning_levels":[{"effort":"medium"}]}]}')`)
    env = { ...env, CODEX_BIN: join(tmp, "codex") }
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.doesNotMatch(r.out, /MODEL-UNAVAILABLE/)
    assert.equal(r.code, 0, r.out)
  })

  test("REQ1: 다시 띄우기는 옛 교대 차례 파일이 남아 있어도 지시서의 조합으로 띄우고 차례 파일을 건드리지 않는다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    const file = join(env.ORCH_MACHINE_DIR!, "model-turns.json")
    writeFileSync(file, '{"opus":"claude"}')
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.equal(r.code, 0, r.out)
    assert.ok(
      orcaCalls().some((line) => /worker-start .*--agent codex --model gpt-6\.2-sol --effort medium/.test(line)),
      r.out,
    )
    assert.equal(readFileSync(file, "utf8"), '{"opus":"claude"}')
    assert.equal(readLaunch(repo, "ctx_new")?.effective?.alternation, undefined)
  })

  for (const used of [0, 100]) {
    test(`옛 교대 기록이 있는 dispatch 를 다시 띄우면 지시서 조합의 한도를 보고 바닥났을 때만 같은 등급으로 바꾼다: 사용률 ${used}`, async () => {
      writeSpec("codex", "gpt-6.2-sol", "medium")
      recordLaunch(repo, {
        dispatch: "ctx_old",
        task: "task_1",
        terminal: "term_old",
        worktree: wt,
        run: "run_1",
        spec,
        agent: "claude",
        model: "opus",
        effort: "medium",
        effective: { alternation: { grade: "opus", agent: "claude", reason: "번갈아", from: { agent: "codex", model: "gpt-6.2-sol", effort: "medium" } } },
      })
      mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
      const file = join(env.ORCH_MACHINE_DIR!, "model-turns.json")
      writeFileSync(file, '{"opus":"claude"}')
      env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
      codexUsage(env.ORCH_SYSTEM_CODEX_HOME, used)
      state({
        accounts: {
          codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } },
          claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0),
        },
      })

      const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
      assert.equal(r.code, 0, r.out)
      const started = orcaCalls().find((line) => line.includes("worker-start")) ?? ""
      assert.match(started, used === 100 ? /--agent claude --model sonnet/ : /--agent codex --model gpt-6\.2-sol/)
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { opus: "claude" })
      const effective = readLaunch(repo, "ctx_new")?.effective
      assert.equal(effective?.alternation, undefined)
      if (used === 100) assert.match(effective?.candidateOverride?.reason ?? "", /^한도:/)
      else assert.equal(effective?.candidateOverride, undefined)
    })
  }

  test("`후보 밖:` 으로 직접 고른 옛 세대는 abandon 전에 MODEL-OUTDATED 로 거부한다", async () => {
    writeFileSync(
      spec,
      `# 일\n\n브랜치: \`feat/a\`\n허락: push 와 draft PR 생성은 사용자가 허락했다.\nworker 선택: \`codex\` \`gpt-6.1-sol\` effort \`medium\`. 행: impl-explore. 이유: 테스트. 후보 밖: 옛 세대.\n`,
    )
    linkBin(
      tmp,
      "codex",
      `console.log('{"models":[{"slug":"gpt-6.2-sol","visibility":"list","description":"New.","supported_reasoning_levels":[{"effort":"medium"}]},{"slug":"gpt-6.1-sol","visibility":"list","description":"Previous generation.","supported_reasoning_levels":[{"effort":"medium"}]}]}')`,
    )
    env = { ...env, CODEX_BIN: join(tmp, "codex") }
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"])
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED MODEL-OUTDATED gpt-6\.1-sol → gpt-6\.2-sol/m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  function exhaustGrok() {
    const reset = new Date(Date.now() + 3_600_000).toISOString()
    env.GROK_BIN = linkBin(tmp, "grok-usage", `console.log(${JSON.stringify(JSON.stringify({ status: "ok", period: "weekly", usedPercent: 100, resetsAt: reset }))})`)
  }

  test("한도 표의 대체 후보가 모두 소진되면 사전 검사가 이전 실행을 포기하기 전에 멈춘다", async () => {
    exhaustGrok()
    writeSpec("codex", "gpt-6.2-sol", "medium")
    writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore", "행: design"))
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    state({
      accounts: {
        codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } },
        claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100),
      },
    })
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED /m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: grok-4\.7 주간 100%/m)
    assert.match(r.stdout, /^USAGE-RESET /m)
    assert.deepEqual(touched(orcaCalls()), [])
    assert.ok(!existsSync(holdFile()))
  })

  test("탐색 구현 행은 Codex 와 Claude 가 소진되면 한도 표 끝의 Grok grok-4.7 high 로 다시 띄운다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    state({
      accounts: {
        codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } },
        claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100),
      },
    })
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.equal(r.code, 0, r.out)
    const started = orcaCalls().find((line) => line.includes("worker-start")) ?? ""
    assert.match(started, /--agent grok --model grok-4\.7 --effort high/)
    const override = readLaunch(repo, "ctx_new")?.effective?.candidateOverride
    assert.equal(override?.agent, "grok")
    assert.equal(override?.effort, "high")
  })

  // 두 번째 턴부터 걸린 한도는 한도 기록에 보이지 않는다. 이 테스트들의 Codex 사용률은 0 이다
  function codexLooksFine(claudeUsed = 0) {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 0)
    return { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } }, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, claudeUsed) }
  }
  const startedLine = () => orcaCalls().find((line) => line.includes("worker-start")) ?? ""

  test("조합을 주지 않으면 방금 한도에 걸린 Codex 를 건너뛰고 다음 제공자 Claude 로 띄우며 지시서를 고치지 않는다", async () => {
    state({ accounts: codexLooksFine() })
    const before = readFileSync(spec, "utf8")
    const r = await relaunch([], [])
    assert.equal(r.code, 0, r.out)
    assert.match(startedLine(), /--agent claude --model sonnet --effort high/)
    assert.equal(readLaunch(repo, "ctx_new")?.effective?.candidateOverride?.reason, "한도: gpt-6.2-sol 실행 중 한도 소진, 풀리는 시각 모름")
    assert.equal(readFileSync(spec, "utf8"), before)
  })

  test("조합을 주지 않고 Claude 도 소진이면 세 번째 제공자 Grok 으로 띄운다", async () => {
    state({ accounts: codexLooksFine(100) })
    const r = await relaunch([], [])
    assert.equal(r.code, 0, r.out)
    assert.match(startedLine(), /--agent grok --model grok-4\.7 --effort high/)
  })

  test("쓸 제공자가 하나도 없으면 옛 worker 를 건드리지 않고 사용자에게 알리라고 안내한다", async () => {
    exhaustGrok()
    state({ accounts: codexLooksFine(100) })
    const r = await relaunch([], [])
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED 지금 띄울 수 있는 제공자가 없다\. .*사용자에게 알린다/m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: gpt-6\.2-sol 실행 중 한도 소진/m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("Codex 주간 상한에 걸려 다시 띄울 제공자가 없으면 실제 사용량과 상한을 알린다", async () => {
    exhaustGrok()
    state({ accounts: codexLooksFine(100) })
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME!, 80)
    writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ limits: { codex_weekly: 70 } }))
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, /^RELAUNCH-REFUSED 지금 띄울 수 있는 제공자가 없다\./m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: gpt-6\.2-sol 주간 사용량 80% \(설정 상한 70%\), /m)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("Codex 주간 상한 때문에 루프가 바꾸면 일하던 worker 를 Claude 로 잇고 커밋과 커밋 안 된 변경을 그대로 둔다", async () => {
    state({ accounts: codexLooksFine(), screen: ["• Working (12s • esc to interrupt)"] })
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME!, 80)
    writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ limits: { codex_weekly: 70 } }))
    writeFileSync(join(wt, "done.txt"), "커밋한 일\n")
    git("-C", wt, "add", "done.txt")
    git("-C", wt, "commit", "-qm", "work")
    const head = () => memory.run(["-C", wt, "rev-parse", "HEAD"], { env }).stdout
    const before = head()
    writeFileSync(join(wt, "a.txt"), "고치던 내용\n")
    writeFileSync(join(wt, "staged.txt"), "스테이지한 일\n")
    git("-C", wt, "add", "staged.txt")
    writeFileSync(join(wt, "draft.md"), "초안\n")
    const r = await relaunch(["--working-ack", "Codex 주간 상한", "--dirty-ack", "이어받는다"], [])
    assert.equal(r.code, 0, r.out)
    assert.match(startedLine(), /--agent claude --model sonnet --effort high/)
    assert.equal(head(), before)
    assert.equal(readFileSync(join(wt, "a.txt"), "utf8"), "고치던 내용\n")
    assert.equal(readFileSync(join(wt, "draft.md"), "utf8"), "초안\n")
    assert.equal(memory.run(["-C", wt, "diff", "--cached", "--name-only"], { env }).stdout, "staged.txt\n")
  })

  test("Codex 뒤에 Claude 까지 실행 중에 걸리면 한도 기록이 정상으로 보여도 Codex 로 되돌아가지 않고 Grok 으로 띄운다", async () => {
    const accounts = codexLooksFine()
    state({ accounts })
    const first = await relaunch([], [])
    assert.equal(first.code, 0, first.out)
    assert.match(startedLine(), /--agent claude /)
    rmSync(log)
    state({
      accounts,
      latest: "ctx_new",
      terminals: [{ handle: "term_old", worktreePath: wt }],
      dispatches: { ctx_new: { runId: "run_1", taskId: "task_1", status: "running", terminal: "term_old" } },
      next_ids: ["ctx_third"],
    })
    // 앞 띄우기의 간격 제한에 걸려 대기열로 가지 않게 한다
    rmSync(join(env.ORCH_MACHINE_DIR!, "worker-launch"), { recursive: true, force: true })
    const second = await inRelaunch(() => main(["--dispatch", "ctx_new", "--run", "run_1"], execute))
    assert.equal(second.code, 0, second.stdout + second.stderr)
    assert.match(second.stdout, /^RELAUNCHED ctx_new ctx_third$/m)
    assert.match(startedLine(), /--agent grok --model grok-4\.7 --effort high/)
  })

  test("limit-clear 로 푼 제공자는 다음 다시 띄우기에서 다시 후보가 된다", async () => {
    const accounts = codexLooksFine()
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    const file = join(env.ORCH_MACHINE_DIR!, "worker-limited.json")
    const at = Date.now()
    const check = (provider: string) => [JSON.stringify(["run_1", provider]), { run: "run_1", provider, at }]
    writeFileSync(file, JSON.stringify({ at, checks: Object.fromEntries([check("codex"), check("claude")]) }))
    await callIn(async () => limitClear(["claude", "--run", "run_1"]), env)
    state({ accounts })
    const r = await relaunch([], [])
    assert.equal(r.code, 0, r.out)
    assert.match(startedLine(), /--agent claude /)
  })

  // 한 시간 전에 걸린 Codex 한도 기록. 지금 고른 Codex 계정은 system-default 이고 사용률은 0 이다
  const limitFile = () => join(env.ORCH_MACHINE_DIR!, "worker-limited.json")
  function codexLimited(edit: Record<string, unknown> = {}) {
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    const at = Date.now() - 3_600_000
    writeFileSync(limitFile(), JSON.stringify({ at, checks: { [JSON.stringify(["run_1", "codex"])]: { run: "run_1", provider: "codex", at, dispatches: ["ctx_old"], ...edit } } }))
  }
  const launchedWith = (account: string, dispatch = "ctx_old") =>
    withRepo(() =>
      recordHistory(repo, {
        dispatch,
        task: "task_1",
        terminal: "term_old",
        worktree: wt,
        branch: "feat/a",
        run: "run_1",
        spec,
        agent: "codex",
        model: "gpt-6.1-sol",
        effort: "medium",
        account,
        at: new Date(Date.now() - 7_200_000).toISOString(),
        title: null,
        row: "impl-explore",
        retry_of: null,
      }),
    )

  for (const [name, prepare, agent] of [
    ["초기화 시각이 지났으면 실제 한도를 따라 Codex 로 띄운다", () => codexLimited({ until: Date.now() - 60_000 }), "codex"],
    ["걸린 뒤 Codex 계정을 바꿨으면 실제 한도를 따라 Codex 로 띄운다", () => (codexLimited(), launchedWith("codex-other")), "codex"],
    ["초기화 시각이 아직이면 Codex 를 건너뛴다", () => codexLimited({ until: Date.now() + 3_600_000 }), "claude"],
    ["초기화 시각을 모르고 계정도 그대로면 Codex 를 건너뛴다", () => (codexLimited(), launchedWith("system-default")), "claude"],
    // 이 줄의 옛 worker 는 Grok 이라 Codex 는 앞서 적힌 기록으로만 건너뛴다
    [
      "걸린 dispatch 를 적지 않은 옛 기록이면 계정을 바꿨다고 보지 않고 Codex 를 건너뛴다",
      () => (codexLimited({ dispatches: undefined }), recordLaunch(repo, { ...readLaunch(repo, "ctx_old")!, agent: "grok" })),
      "claude",
    ],
    ["걸린 dispatch 가운데 띄운 계정을 모르는 것이 있으면 Codex 를 건너뛴다", () => (codexLimited({ dispatches: ["ctx_old", "ctx_unknown"] }), launchedWith("codex-other")), "claude"],
    [
      "지금 Codex 계정을 읽지 못하면 계정을 바꿨다고 보지 않고 Codex 를 건너뛴다",
      () => {
        codexLimited()
        launchedWith("codex-other")
        const saved = JSON.parse(readFileSync(stateFile, "utf8"))
        delete saved.accounts.codex
        writeFileSync(stateFile, JSON.stringify(saved))
      },
      "claude",
    ],
  ] as const) {
    test(`한도 기록이 24시간 안이어도 ${name}`, async () => {
      state({ accounts: codexLooksFine() })
      prepare()
      const r = await relaunch([], [])
      assert.equal(r.code, 0, r.out)
      assert.match(startedLine(), new RegExp(`--agent ${agent} `))
    })
  }

  test("이미 적힌 dispatch 의 한도는 다시 적어 건너뛰는 시간을 늘리지 않는다", async () => {
    state({ accounts: codexLooksFine() })
    codexLimited()
    const before = readFileSync(limitFile(), "utf8")
    const r = await relaunch([], [])
    assert.equal(r.code, 0, r.out)
    assert.equal(readFileSync(limitFile(), "utf8"), before)
  })

  test("초기화 시각이 지난 기록이 24시간을 넘었어도 새 한도로 다시 적지 않는다", async () => {
    state({ accounts: codexLooksFine() })
    codexLimited({ at: Date.now() - 30 * 3_600_000, until: Date.now() - 3_600_000 })
    const before = readFileSync(limitFile(), "utf8")
    const r = await relaunch([], [])
    assert.equal(r.code, 0, r.out)
    assert.match(startedLine(), /--agent codex /)
    assert.equal(readFileSync(limitFile(), "utf8"), before)
  })

  test("초기화 시각이 지났어도 지금 계정의 실제 한도가 소진이면 다음 제공자로 띄운다", async () => {
    const accounts = codexLooksFine()
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME!, 100)
    state({ accounts })
    codexLimited({ until: Date.now() - 60_000 })
    const r = await relaunch([], [])
    assert.equal(r.code, 0, r.out)
    assert.match(startedLine(), /--agent claude /)
  })

  test("조합을 직접 주면 한도에 걸렸던 제공자라도 건너뛰지 않는다", async () => {
    state({ accounts: codexLooksFine() })
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.equal(r.code, 0, r.out)
    assert.match(startedLine(), /--agent codex --model gpt-6\.2-sol/)
  })

  test("띄우기에 실패하면 NEXT 가 한도에 걸렸다는 사실을 이어 준다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    const failed = await relaunch([], [], { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: "", FAKE_LAUNCH_CODE: "1" })
    assert.match(failed.stdout, /^RELAUNCH-FAIL launch .*NEXT .*worker relaunch --dispatch ctx_old --limited$/m)
    assert.match(readFileSync(log, "utf8"), /^launcher .*--limited-provider codex/m)
  })

  test("낮은 리뷰 모델을 허락한 이유를 띄우기에 넘기고 실패하면 NEXT 에도 이어 준다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    const failed = await relaunch(["--grade-ack", "문구만 바꾼 PR"], [], { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: "", FAKE_LAUNCH_CODE: "1" })
    assert.match(failed.stdout, /^RELAUNCH-FAIL launch .*NEXT .*--grade-ack '문구만 바꾼 PR'$/m)
    assert.match(readFileSync(log, "utf8"), /^launcher .*--grade-ack 문구만 바꾼 PR/m)
  })

  test("리뷰할 PR 을 구현한 쪽을 몰라 거절되면 옛 worker 를 두고 그 이유를 거부 줄에 적는다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    const why = "리뷰 PR #5 을 구현한 쪽을 모른다. --impl-agent claude|codex|grok 로 알려 주면 띄운다"
    const r = await relaunch([], [], { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_PREFLIGHT_OUT: `USAGE-LIMIT codex\n거부: ${why}`, FAKE_PREFLIGHT_CODE: "1" })
    assert.equal(r.code, 3, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^RELAUNCH-REFUSED ${why.replaceAll("|", "\\|")}$`, "m"))
  })

  test("알려 준 구현 제공자도 띄우기에 넘기고 실패하면 NEXT 에 이어 준다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    const failed = await relaunch(["--impl-agent", "claude"], [], { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: "", FAKE_LAUNCH_CODE: "1" })
    assert.match(failed.stdout, /^RELAUNCH-FAIL launch .*NEXT .*--impl-agent claude$/m)
    assert.match(readFileSync(log, "utf8"), /^launcher .*--impl-agent claude/m)
  })

  test("사전 검사 뒤 계정이 바뀌고 대체 후보까지 소진됐으면 새 실행을 멈추고 재시도 경로를 남긴다", async () => {
    exhaustGrok()
    writeSpec("codex", "gpt-6.2-sol", "medium")
    writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore", "행: design"))
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    const claude = claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100)
    const account = (id: string) => ({ activeAccountId: null, systemDefault: { providerAccountId: id } })
    state({
      accounts: { codex: account("creator-before"), claude },
      accounts_after_abandon: { codex: account(CREATOR), claude },
    })
    const r = await relaunch([], ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"])
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^USAGE-RESET /m)
    assert.match(r.stdout, /^RELAUNCH-FAIL launch .*NEXT /m)
    assert.equal(touched(orcaCalls()).filter((line) => line.includes("worker-abandon")).length, 1)
    assert.ok(!touched(orcaCalls()).some((line) => line.includes("worker-start")))
    assert.ok(existsSync(holdFile()))
  })

  test("launch-worker 의 띄우기 전 검사에 걸리면 옛 worker 를 건드리지 않는다", async () => {
    writeFileSync(spec, `# 일\n\n브랜치: \`feat/a\`\n${selectionLine("claude", "claude-opus-5-5", "medium")}\n`)
    const r = await relaunch()
    assert.equal(r.code, 3, r.out)
    assert.match(r.out, /허락:/)
    assert.match(r.stdout, /^RELAUNCH-REFUSED launch-worker 의 띄우기 전 검사가 종료 코드 1 로 멈췄다/m)
    assert.deepEqual(touched(orcaCalls()), [])
    assert.ok(!existsSync(holdFile()))
  })

  test("같은 dispatch 를 다시 띄우는 다른 실행이 살아 있으면 거부한다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    mkdirSync(join(repo, ".orch/state/relaunch-lock"), { recursive: true })
    writeFileSync(join(repo, ".orch/state/relaunch-lock/ctx_old.lock"), `${process.pid}\n`)
    const r = await relaunch()
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, new RegExp(`^RELAUNCH-REFUSED 같은 dispatch 를 다시 띄우는 다른 실행\\(pid ${process.pid}\\)`, "m"))
    assert.deepEqual(touched(orcaCalls()), [])
    // 죽은 pid 의 잠금은 치우고 띄운다
    writeFileSync(join(repo, ".orch/state/relaunch-lock/ctx_old.lock"), "99999999\n")
    assert.equal((await relaunch()).code, 0)
    assert.ok(!existsSync(join(repo, ".orch/state/relaunch-lock/ctx_old.lock")))
  })
})

describe("다시 띄우기", () => {
  test("정리하지 않은 저장소면 옛 worker 와 터미널을 그대로 두고 정리 명령을 알린다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    writeFileSync(join(tmp, "spec-common.md"), "정리하지 않은 사본")
    const r = await relaunch()
    assert.notEqual(r.code, 0, r.out)
    assert.match(r.out, /orch spec common-migrate/)
    assert.deepEqual(touched(orcaCalls()), [], "abandon, 터미널 닫기, 시작을 부르지 않는다")
    assert.ok(!existsSync(holdFile()))
  })

  test("살아 있는 dispatch 는 abandon, 터미널 닫기 뒤 같은 워크트리의 같은 Task 로 띄우고 보존 표시를 지운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const r = await relaunch()
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^LAUNCHED ctx_new /m)
    assert.match(r.stdout, /^RELAUNCHED ctx_old ctx_new$/m)
    const order = touched(orcaCalls())
    assert.equal(order.length, 3, order.join("\n"))
    assert.match(order[0], /worker-abandon --dispatch ctx_old/)
    assert.match(order[1], /terminal close --terminal term_old/)
    // abandon 뒤 Task 가 ready 라 --retry-of 를 붙이지 않는다
    assert.match(order[2], /worker-start --run run_1 --task task_1 --worktree path:.*--agent claude --model claude-opus-5-5 --effort medium/)
    assert.doesNotMatch(order[2], /--retry-of/)
    assert.ok(!existsSync(holdFile()))
  })

  test("꺼진 채 목록에 남은 옛 터미널도 닫는다. 자식 launch-worker 가 상태와 상관없이 남은 터미널로 세기 때문이다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ terminals: [{ handle: "term_old", worktreePath: wt, status: "exited", connected: false }] })
    const r = await relaunch()
    assert.equal(r.code, 0, r.out)
    assert.ok(orcaCalls().some((c) => /terminal close --terminal term_old/.test(c)))
  })

  test("Task 가 failed 면 --retry-of 로 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ dispatches: { ctx_old: { runId: "run_1", taskId: "task_1", status: "failed", terminal: "term_old" } }, task: "failed", terminals: [] })
    const r = await relaunch()
    assert.equal(r.code, 0, r.out)
    const order = touched(orcaCalls())
    assert.deepEqual(
      order.map((c) => c.split(" ").slice(1, 3).join(" ")),
      ["orchestration worker-start"],
    )
    assert.match(order[0], /--task task_1 --retry-of ctx_old/)
  })

  test("띄우지 못하면 보존 표시를 남기고, 같은 명령을 다시 부르면 abandon 을 건너뛰고 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ start_fails: true })
    const failed = await relaunch()
    assert.equal(failed.code, 1, failed.out)
    assert.match(failed.stdout, /^RELAUNCH-FAIL launch .*NEXT .*worker relaunch --dispatch ctx_old -- --agent claude/m)
    const hold = JSON.parse(readFileSync(holdFile(), "utf8"))
    assert.equal(hold.worktree, wt)
    assert.equal(hold.spec, spec)
    const saved = JSON.parse(readFileSync(stateFile, "utf8"))
    writeFileSync(stateFile, JSON.stringify({ ...saved, start_fails: false }))
    writeFileSync(log, "")
    const r = await relaunch()
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^RELAUNCH-TARGET ctx_old task=task_1 status=abandoned/m)
    const order = touched(orcaCalls())
    assert.equal(order.length, 1, order.join("\n"))
    assert.match(order[0], /worker-start/)
    assert.ok(!existsSync(holdFile()))
  })

  test("시작이 dispatch id 없이 실패해 기록이 없어도 Orca 에 남은 새 dispatch 로 같은 Task 를 다시 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ start_loses: "ctx_lost" })
    const failed = await relaunch()
    assert.equal(failed.code, 1, failed.out)
    assert.match(failed.stdout, /^RELAUNCH-FAIL launch /m)
    assert.equal(readLaunch(repo, "ctx_lost"), null, "시작이 실패한 dispatch 의 기록이 없어야 이 상황이다")
    const old = await relaunch()
    assert.equal(old.code, 3, old.out)
    assert.match(old.stdout, /더 새 dispatch ctx_lost 가 있다/)
    writeFileSync(log, "")
    const r = await relaunch([], undefined, env, "ctx_lost")
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^RELAUNCHED ctx_lost ctx_new$/m)
    const order = touched(orcaCalls())
    assert.equal(order.length, 1, order.join("\n"))
    assert.match(order[0], /--task task_1 --retry-of ctx_lost /)
    assert.equal(readLaunch(repo, "ctx_new")?.worktree, wt)
    assert.ok(!existsSync(holdFile()), "첫 실행이 옛 dispatch 로 남긴 보존 표시도 지운다")
  })

  for (const agent of ["codex", null])
    test(`기록 없는 dispatch 의 한도는 앞 worker 가 아니라 Orca 가 답한 제공자로 적는다: ${agent ?? "모름"}`, async () => {
      recordLaunch(repo, { dispatch: "ctx_old", task: "task_1", terminal: "term_old", worktree: wt, branch: "feat/a", run: "run_1", spec, agent: "claude", model: "claude-opus-5-5", effort: "medium" })
      writeSpec("claude", "claude-opus-5-5", "medium")
      state({
        dispatches: { ctx_lost: { runId: "run_1", taskId: "task_1", status: "running", terminal: "term_old", ...(agent ? { effective: { agent } } : {}) } },
        latest: "ctx_lost",
      })
      const r = await relaunch([], undefined, env, "ctx_lost")
      assert.equal(r.code, 0, r.out)
      const file = join(env.ORCH_MACHINE_DIR!, "worker-limited.json")
      const checks = existsSync(file) ? Object.values(JSON.parse(readFileSync(file, "utf8")).checks as Record<string, { provider: string }>) : []
      assert.deepEqual(
        checks.map((check) => check.provider),
        agent ? [agent] : [],
      )
    })

  test("abandon 이 실패하면 보존 표시를 거두고 아무것도 띄우지 않는다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ abandon_fails: true })
    const r = await relaunch()
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL abandon /m)
    assert.ok(!existsSync(holdFile()))
    assert.ok(!orcaCalls().some((c) => /terminal close|worker-start/.test(c)))
  })
})

describe("다시 띄우기의 갈래", () => {
  test("Task 가 blocked 면 --retry-of 로 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ dispatches: { ctx_old: { runId: "run_1", taskId: "task_1", status: "failed", terminal: "term_old" } }, task: "blocked", terminals: [] })
    const r = await relaunch()
    assert.equal(r.code, 0, r.out)
    assert.match(touched(orcaCalls())[0], /--task task_1 --retry-of ctx_old/)
  })

  test("자식이 STALLED-START 로 끝나면 표시를 지우고 자식의 종료 코드를 낸다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const r = await relaunchFake("STALLED-START ctx_new - watch=90s,no-signs-of-life", 1)
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^STALLED-START ctx_new/m)
    assert.doesNotMatch(r.stdout, /RELAUNCHED|RELAUNCH-FAIL/)
    assert.ok(!existsSync(holdFile()))
  })

  test("자식이 대기 목록에 섰다는 줄을 내고도 실패로 끝나면 띄우지 못한 것으로 알린다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const r = await relaunchFake("LAUNCH-QUEUED wait_1 자리 없음", 1)
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL launch /m)
  })

  test("자식이 대기 목록에 서면 대기 결과를 내고 워크트리 보존 표시를 남긴다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const r = await relaunchFake("LAUNCH-QUEUED wait_id 맥 전체 worker 상한", 0)
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^LAUNCH-QUEUED wait_id /m)
    assert.doesNotMatch(r.stdout, /RELAUNCHED|RELAUNCH-FAIL/)
    assert.ok(existsSync(holdFile()))
  })

  test("대기한 다시 띄우기가 시작되면 워크트리 보존 표시를 지운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    env.ORCH_CAPACITY_FORCE = "memory"
    const waiting = await relaunch()
    assert.equal(waiting.code, 0, waiting.out)
    assert.match(waiting.stdout, /^LAUNCH-QUEUED /m)
    assert.ok(existsSync(holdFile()))
    const done = await inRelaunch(
      async () => {
        await retryLaunchWaits(repo, "run_1", {
          notify: () => ({ ok: true, id: "sent" }),
          replay: (row) =>
            execute([process.execPath, "--disable-warning=ExperimentalWarning", LAUNCH, ...row.args], {
              cwd: row.cwd,
              env: { [REPLAY_ID]: row.id, ORCH_OUTPUT: "short" },
            }),
        })
        return 0
      },
      { ...env, ORCH_CAPACITY_FORCE: "open" },
    )
    assert.equal(done.code, 0, done.stderr)
    assert.equal(existsSync(holdFile()), false)
    assert.equal(touched(orcaCalls()).filter((line) => line.includes("worker-start")).length, 1)
  })

  test("대기 목록에 들어간 띄우기는 지시서의 보드 항목을 함께 적어 분배가 기능을 알아보게 한다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    writeFileSync(spec, readFileSync(spec, "utf8").replace("# 일\n", "# 일\n\n보드 항목 id: feat-a\n"))
    env.ORCH_CAPACITY_FORCE = "memory"
    const waiting = await relaunch()
    assert.equal(waiting.code, 0, waiting.out)
    assert.match(waiting.stdout, /^LAUNCH-QUEUED /m)
    const [row] = JSON.parse(readFileSync(join(repo, ".orch", "queue", "launch-wait.json"), "utf8"))
    assert.equal(row.item, "feat-a")
    assert.ok(row.args.includes("--retry-of") || row.args.includes("--task"), "다시 띄우기는 분배가 새 띄우기로 보지 않는 인자를 갖는다")
  })

  test("지시서에 항목 id 가 없어도 브랜치가 같은 기존 보드 항목을 대기 항목에 적는다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const configFile = join(repo, ".orch", "config.json")
    const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {}
    const board = join(tmp, "board.json")
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(configFile, JSON.stringify({ ...config, finish: { ...config.finish, board } }))
    writeFileSync(board, JSON.stringify({ items: [{ id: "feat-b", title: "기능 B", status: "wait", branch: "feat/a" }] }))
    env.ORCH_CAPACITY_FORCE = "memory"
    const waiting = await relaunch()
    assert.equal(waiting.code, 0, waiting.out)
    assert.match(waiting.stdout, /^LAUNCH-QUEUED /m)
    const [row] = JSON.parse(readFileSync(join(repo, ".orch", "queue", "launch-wait.json"), "utf8"))
    assert.equal(row.item, "feat-b")
  })

  test("자식이 첫 화면의 사람 대기로 끝나면 띄운 것으로 보고 표시를 지운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const r = await relaunchFake("LAUNCH-WAITING-PERSON ctx_new term_new /wt agent-trust-workspace", 1)
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^LAUNCH-WAITING-PERSON ctx_new/m)
    assert.doesNotMatch(r.stdout, /RELAUNCHED|RELAUNCH-FAIL/)
    assert.ok(!existsSync(holdFile()))
  })

  test("자식이 띄우지 못하면 자식의 종료 코드를 그대로 낸다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const r = await relaunchFake("REFUSED before-launch", 5)
    assert.equal(r.code, 5, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL launch launch-worker 가 종료 코드 5 로/m)
    assert.ok(existsSync(holdFile()))
  })

  test("터미널을 닫지 못하면 멈추고, 다시 부르면 abandon 없이 닫고 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ close_fails: true })
    const failed = await relaunch()
    assert.equal(failed.code, 1, failed.out)
    assert.match(failed.stdout, /^RELAUNCH-FAIL close 옛 터미널 term_old .*NEXT orca terminal close --terminal term_old 뒤 .*worker relaunch/m)
    assert.ok(existsSync(holdFile()))
    writeFileSync(log, "")
    const r = await relaunch()
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(
      touched(orcaCalls()).map((c) => c.split(" ").slice(1, 3).join(" ")),
      ["terminal close", "orchestration worker-start"],
    )
  })

  test("옛 터미널을 닫은 뒤 Orca 가 다시 연 빈 셸을 닫고 띄운다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ reopen_shell: true })
    const r = await relaunch()
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^RELAUNCH-SHELL term_shell /m)
    assert.deepEqual(
      touched(orcaCalls()).map((c) => c.split(" ").slice(1, 4).join(" ")),
      ["orchestration worker-abandon --dispatch", "terminal close --terminal", "terminal close --terminal", "orchestration worker-start --run"],
    )
    assert.match(r.stdout, /^RELAUNCHED ctx_old ctx_new$/m)
  })

  test("다시 연 빈 셸이 링크로 적은 경로로 와도 닫고, 다른 폴더의 셸은 닫지 않는다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    const link = join(tmp, "wt-link")
    symlinkSync(wt, link)
    for (const [path, closed] of [
      [tmp, false],
      [link, true],
    ] as const) {
      state({ reopen_shell: true, shell_path: path })
      const r = await relaunch()
      assert.equal(r.code, 0, r.out)
      assert.equal(/^RELAUNCH-SHELL term_shell /m.test(r.stdout), closed, r.out)
    }
  })

  test("Task 목록을 읽지 못하면 멈추고 표시를 남긴다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ task_list_fails: true })
    const r = await relaunch()
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL task Task task_1 의 상태를 읽지 못했다/m)
    assert.ok(existsSync(holdFile()))
    assert.ok(!orcaCalls().some((c) => /worker-start/.test(c)))
  })

  test("Task 가 다시 띄울 수 없는 상태면 자식을 부르지 않는다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ after_abandon: "completed" })
    const r = await relaunch()
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL task Task task_1 의 상태 completed 에서는 다시 띄울 수 없다/m)
    assert.ok(!orcaCalls().some((c) => /worker-start/.test(c)))
  })

  test("abandon 이 오류를 냈어도 dispatch 가 끝났으면 표시를 남긴다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    state({ abandon_errors_after: true })
    const r = await relaunch()
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL abandon .*dispatch 상태 abandoned\. 워크트리 보존 표시는 남겼다/m)
    assert.ok(existsSync(holdFile()))
  })
})

describe("옛 worker 를 확인하지 못하면 건드리지 않는다", () => {
  const old = (values: Record<string, unknown> = {}) => ({ runId: "run_1", taskId: "task_1", status: "running", terminal: "term_old", ...values })
  const launched = "LAUNCHED ctx_new term_new /wt"
  const record = (values: Record<string, unknown> = {}) =>
    recordLaunch(repo, {
      dispatch: "ctx_old",
      task: "task_1",
      terminal: "term_old",
      worktree: wt,
      branch: "feat/a",
      run: "run_1",
      spec,
      agent: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      ...values,
    })
  beforeEach(() => writeSpec("claude", "claude-opus-5-5", "medium"))

  async function refuses(reason: RegExp, extra: string[] = []) {
    const r = await relaunchFake(launched, 0, extra)
    assert.equal(r.code, 3, r.out)
    assert.match(r.stdout, reason)
    assert.deepEqual(touched(orcaCalls()), [])
    assert.ok(!existsSync(holdFile()))
  }

  test("Orca 가 Run 이나 Task 를 알려 주지 않거나 다시 띄울 상태가 아니면 거부한다", async () => {
    for (const [values, reason] of [
      [{ runId: undefined }, /Run 이나 Task 를 읽지 못했다/],
      [{ taskId: undefined }, /Run 이나 Task 를 읽지 못했다/],
      [{ status: "queued" }, /dispatch 상태 queued 는 다시 띄울 대상이 아니다/],
      [{ status: undefined }, /dispatch 상태 - 는 다시 띄울 대상이 아니다/],
    ] as const) {
      state({ dispatches: { ctx_old: old(values) } })
      await refuses(reason)
    }
  })

  test("워크트리가 없거나 띄우기 기록과 다른 폴더면 거부하고, 시작 옵션에만 적힌 워크트리도 알아본다", async () => {
    for (const [worker, reason] of [
      [{ worktreeId: `repo::${join(tmp, "gone")}` }, /워크트리 .*gone 가 없다/],
      [{ worktreeId: null }, /워크트리 - 가 없다/],
      [{ worktreeId: `repo::${repo}` }, /워크트리 .* 와 다르다/],
      [{ worktreeId: null, startOptions: { resolvedWorktreeId: `repo::${repo}` } }, /워크트리 .* 와 다르다/],
      [{ worktreeId: null, startOptions: { worktree: `path:${repo}` } }, /워크트리 .* 와 다르다/],
    ] as const) {
      state({ dispatches: { ctx_old: old({ worker }) } })
      await refuses(reason)
    }
    state({ dispatches: { ctx_old: old({ worker: { worktreeId: null, startOptions: { worktree: `path:${wt}` } } }) } })
    assert.equal((await relaunchFake(launched, 0)).code, 0)
  })

  test("띄우기 기록의 Run 이 다르거나 지시서가 없으면 거부하고, Run 을 적지 않은 옛 기록은 받는다", async () => {
    record({ run: "run_other" })
    await refuses(/띄우기 기록의 Run run_other 이 이 Run\(run_1\)과 다르다/)
    for (const missing of [null, join(tmp, "gone.md")]) {
      record({ spec: missing })
      await refuses(/띄우기 기록의 지시서 .* 가 없다/)
    }
    record({ run: null })
    assert.equal((await relaunchFake(launched, 0)).code, 0)
  })

  test("옛 터미널은 Orca 가 답한 handle, 맡은 handle, 띄우기 기록 순으로 정하고 그 터미널만 닫는다", async () => {
    for (const [values, terminal] of [
      [{ terminal: "term_agent", assigneeHandle: "term_assigned" }, "term_agent"],
      [{ terminal: undefined, assigneeHandle: "term_assigned" }, "term_assigned"],
      [{ terminal: undefined }, "term_recorded"],
    ] as const) {
      record({ terminal: "term_recorded" })
      state({ dispatches: { ctx_old: old(values) }, terminals: [{ handle: terminal, worktreePath: wt }] })
      if (existsSync(log)) rmSync(log)
      const r = await relaunchFake(launched, 0)
      assert.equal(r.code, 0, r.out)
      assert.deepEqual(
        orcaCalls().filter((c) => c.includes("terminal close")),
        [`orca terminal close --terminal ${terminal}`],
      )
    }
  })

  test("같은 Task 의 마지막 dispatch 를 모르면 더 새 worker 가 있다고 보지 않는다", async () => {
    state({ latest: null })
    assert.equal((await relaunchFake(launched, 0)).code, 0)
  })

  test("같은 Task 의 마지막 dispatch 조회가 실패하면 더 새 worker 가 없다고 보지 않고 거부한다", async () => {
    state({ latest_fails: true })
    await refuses(/^RELAUNCH-REFUSED orca orchestration dispatch-show 를 읽지 못했다/m)
  })

  // 새 지시서에는 쓰지 못하는 비교 칸이 남은 옛 지시서
  const oldSelection = (effort: string) =>
    writeFileSync(spec, readFileSync(spec, "utf8").replace(/^worker 선택:.*$/m, `worker 선택: \`codex\` \`gpt-6.1-sol\` effort \`${effort}\`. 행: impl-explore. 비교: 없음. 이유: 테스트.`))
  const inherited = { agent: "claude", model: "claude-opus-5-5", effort: "low" }
  const chosen = { agent: "codex", model: "gpt-6.1-sol", effort: "medium" }
  const withLauncher = (worker: string[]) => relaunch([], worker, { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: launched })
  const options = (values: Record<string, string | null>) => Object.entries(values).flatMap(([name, value]) => (value === null ? [] : [`--${name}`, value]))

  test("앞 worker 와 조합이 모두 같을 때만 옛 형식의 지시서를 그대로 이어 쓴다", async () => {
    oldSelection("medium")
    for (const [values, code] of [
      [chosen, 0],
      [{ ...chosen, agent: "claude" }, 3],
      [{ ...chosen, model: "gpt-6.2-sol" }, 3],
      [{ ...chosen, effort: "high" }, 3],
      [{ ...inherited, effective: { ...inherited, alternation: { grade: "중", agent: "claude", reason: "교대", from: chosen } } }, 0],
      [{ ...inherited, effective: { ...inherited, candidateOverride: { row: null, ...inherited, reason: "한도", from: chosen } } }, 0],
    ] as const) {
      record(values)
      state({})
      const r = await withLauncher(options(chosen))
      assert.equal(r.code, code, r.out)
      if (code) assert.match(r.stdout, /선택 검사를 통과하지 못한다.*비교/)
    }
    oldSelection("기본")
    record({ effort: null })
    state({})
    const plain = await withLauncher(options({ ...chosen, effort: null }))
    assert.equal(plain.code, 0, plain.out)
  })

  test("지시서와 다른 조합을 주면 고칠 줄을, 조합이 같거나 선택 줄이 없으면 거부하는 이유를 낸다", async () => {
    oldSelection("medium")
    record(inherited)
    for (const [values, code] of [
      [chosen, 3],
      [{ ...chosen, agent: "grok" }, 1],
      [{ ...chosen, model: "gpt-6.2-sol" }, 1],
      [{ ...chosen, effort: "high" }, 1],
    ] as const) {
      const r = await withLauncher(options(values))
      assert.equal(r.code, code, r.out)
      assert.match(r.stdout, code === 1 ? /^RELAUNCH-FIX /m : /^RELAUNCH-REFUSED /m)
    }
    oldSelection("기본")
    assert.equal((await withLauncher(options({ ...chosen, effort: null }))).code, 3)
    writeFileSync(spec, readFileSync(spec, "utf8").replace(/^worker 선택:.*\n/m, ""))
    const none = await withLauncher(options(chosen))
    assert.equal(none.code, 3, none.out)
    assert.deepEqual(touched(orcaCalls()), [])
  })

  test("살아 있는 worker 의 한도를 볼 수 없으면 거부한다", async () => {
    state({ read_fails: true })
    await refuses(/화면을 읽지 못해 사용 한도인지 볼 수 없다/)
    record({ terminal: null })
    state({ dispatches: { ctx_old: old({ terminal: undefined }) } })
    await refuses(/터미널을 몰라 사용 한도 화면인지 볼 수 없다/)
  })

  test("구조화 worker 는 화면 대신 마지막 오류가 한도일 때만 넘긴다", async () => {
    const structured = (lastError?: string) => ({ ctx_old: old({ terminal: "structworker_1", worker: { lastError } }) })
    state({ dispatches: structured(), terminals: [] })
    await refuses(/살아 있는 구조화 worker 가 사용 한도로 멈추지 않았다/)
    state({ dispatches: structured("You've hit your usage limit."), terminals: [] })
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 0, r.out)
    assert.ok(!orcaCalls().some((c) => c.includes("terminal read")))
  })

  test("띄우기 전 검사가 종료 코드 0 이어도 통과 줄이 없거나, 통과 줄이 있어도 실패로 끝나면 거부한다", async () => {
    env.FAKE_PREFLIGHT_OUT = "검사 결과를 알 수 없다\n"
    await refuses(/띄우기 전 검사가 종료 코드 0 로 멈췄다/)
    env.FAKE_PREFLIGHT_OUT = "PREFLIGHT-OK\n"
    env.FAKE_PREFLIGHT_CODE = "1"
    await refuses(/띄우기 전 검사가 종료 코드 1 로 멈췄다/)
  })

  test("메인 표지를 통과하지 못하거나 보존 표시를 쓰지 못하면 abandon 하기 전에 멈춘다", async () => {
    const guarded = await relaunchFake(launched, 0, ["--not-main", " "])
    assert.equal(guarded.code, 2, guarded.out)
    mkdirSync(join(repo, ".orch/state"), { recursive: true })
    writeFileSync(join(repo, ".orch/state/relaunch-hold"), "")
    const unheld = await relaunchFake(launched, 0)
    assert.equal(unheld.code, 1, unheld.out)
    assert.match(unheld.stdout, /^RELAUNCH-FAIL hold /m)
    assert.deepEqual(touched(orcaCalls()), [])
  })
})

describe("옛 worker 를 멈춘 뒤 새 worker 를 띄우기까지", () => {
  const launched = "LAUNCHED ctx_new term_new /wt"
  const starts = () => launcherCalls().filter((line) => !line.includes("--preflight"))
  beforeEach(() => writeSpec("claude", "claude-opus-5-5", "medium"))

  test("터미널 목록을 읽지 못하면 옛 터미널이 닫혔다고 보지 않고 멈춘다", async () => {
    state({ terminals_lost: true })
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL close 터미널 목록을 읽지 못했다/m)
    assert.deepEqual(starts(), [])
    assert.ok(existsSync(holdFile()))
  })

  test("목록에 없는 옛 터미널은 닫으려 하지 않는다", async () => {
    state({ terminals: [] })
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 0, r.out)
    assert.ok(!orcaCalls().some((c) => c.includes("terminal close")))
  })

  test("다시 열린 빈 셸을 닫지 못하면 멈추고, 에이전트가 붙은 새 터미널은 닫지 않는다", async () => {
    state({ reopen_shell: true, close_fails_for: "term_shell" })
    const stuck = await relaunchFake(launched, 0)
    assert.equal(stuck.code, 1, stuck.out)
    assert.match(stuck.stdout, /^RELAUNCH-FAIL close .*생긴 터미널 term_shell 을 닫지 못했다/m)
    assert.deepEqual(starts(), [])
    assert.ok(existsSync(holdFile()))
    rmSync(log)
    state({ reopen_shell: true, shell: { agentIdentity: "claude" } })
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 0, r.out)
    assert.ok(!orcaCalls().some((c) => c.includes("terminal close --terminal term_shell")))
  })

  test("옛 터미널을 닫기 전에 이미 있던 터미널과 워크트리를 모르는 터미널은 다시 열린 셸로 보고 닫지 않는다", async () => {
    state({ opened: { handle: "term_user", worktreePath: wt }, reopen_shell: true, shell: { worktreePath: null } })
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(
      orcaCalls().filter((c) => c.includes("terminal close")),
      ["orca terminal close --terminal term_old"],
    )
  })

  test("빈 셸이 늦게 다시 열려도 기다리는 시간 안이면 닫고 띄운다", async () => {
    state({ late_shell: true })
    env.RELAUNCH_SHELL_WAIT_MS = "300"
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 0, r.out)
    assert.match(r.stdout, /^RELAUNCH-SHELL term_shell /m)
  })

  test("옛 터미널을 닫은 뒤 목록을 한 번 읽지 못해도 멈춘 worker 를 그대로 두지 않고 새 worker 를 띄운다", async () => {
    state({ shell_list_fails: true })
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 0, r.out)
    assert.equal(starts().length, 1)
  })

  for (const [name, path] of [
    ["한도 기록이", () => join(env.ORCH_MACHINE_DIR!, "worker-limited.json")],
    ["띄우기 이력이", () => join(repo, ".orch/state/launch-history.jsonl")],
  ] as const)
    test(`${name} 깨져 읽지 못해도 방금 걸린 제공자를 건너뛰고 다시 띄운다`, async () => {
      writeSpec("codex", "gpt-6.2-sol", "medium")
      mkdirSync(path(), { recursive: true })
      const r = await relaunch([], [], { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: launched })
      assert.equal(r.code, 0, r.out)
      assert.equal(starts().length, 1)
      for (const line of launcherCalls()) assert.match(line, /--limited-provider codex/)
    })

  test("Task 상태는 목록의 다른 Task 가 아니라 이 Task 의 것으로 정한다", async () => {
    state({ other_tasks: [{ id: "task_0", status: "failed" }] })
    const r = await relaunchFake(launched, 0)
    assert.equal(r.code, 0, r.out)
    assert.equal(starts().length, 1)
    assert.doesNotMatch(starts()[0], /--retry-of/)
  })

  test("받은 이유와 옵션을 자식에 넘기고, 실패하면 NEXT 가 같은 옵션을 다시 준다", async () => {
    const extra = ["--repo", repo, "--dirty-ack", "이어받는다", "--working-ack", "모델을 바꾼다", "--lint-ack", "검사 이유", "--watch", "30", "--not-main", "테스트"]
    const r = await relaunchFake("", 0, extra)
    assert.equal(r.code, 1, r.out)
    assert.match(r.stdout, /^RELAUNCH-FAIL launch /m)
    const [preflight, start] = launcherCalls()
    assert.match(preflight, / --retry-of ctx_old .*--lint-ack 검사 이유 --not-main 테스트 --preflight /)
    assert.match(start, / --lint-ack 검사 이유 --not-main 테스트 --watch 30 --dirty-ack 이어받는다 -- /)
    const next = r.stdout.split(" NEXT ")[1]
    for (const [name, value] of [
      ["--repo", repo],
      ["--dirty-ack", "이어받는다"],
      ["--working-ack", "'모델을 바꾼다'"],
      ["--lint-ack", "'검사 이유'"],
      ["--watch", "30"],
      ["--not-main", "테스트"],
    ])
      assert.ok(next.includes(`${name} ${value}`) || next.includes(`${name} '${value}'`), `${name}: ${next}`)
    assert.ok(existsSync(holdFile()))
  })

  test("주지 않은 옵션은 자식에도 NEXT 에도 넣지 않는다", async () => {
    const r = await relaunchFake("", 0)
    const texts = [...launcherCalls(), r.stdout.split(" NEXT ")[1]]
    for (const line of texts) assert.doesNotMatch(line, /--(?:dirty-ack|working-ack|lint-ack|grade-ack|watch|not-main|limited)\b/)
  })

  test("새 worker 를 지켜보는 시간이 끝나기 전에 띄우는 자식을 끊지 않는다", async () => {
    const fake = { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: launched }
    for (const [extra, seconds] of [
      [[], 90],
      [["--watch", "3600"], 3600],
    ] as const) {
      state({})
      const limits: (number | undefined)[] = []
      const timed: AsyncRunner = (argv, opts) => {
        if (!argv.includes("--preflight")) limits.push(opts?.timeoutMs)
        return execute(argv, opts)
      }
      const r = await inRelaunch(() => main(["--dispatch", "ctx_old", "--run", "run_1", ...extra, "--", "--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium"], timed), fake)
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.equal(limits.length, 1)
      assert.ok((limits[0] ?? 0) > seconds * 1000, `${seconds}초를 지켜보는 자식을 ${limits[0]}ms 에 끊는다`)
    }
  })

  test("끝난 dispatch 라도 --limited 를 주면 그 제공자를 건너뛰고 한도 기록에 적는다", async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    const file = join(env.ORCH_MACHINE_DIR!, "worker-limited.json")
    const fake = { ...env, LAUNCH_WORKER: join(binDir, "fake-launcher.ts"), FAKE_LAUNCH_OUT: launched }
    const finished = { dispatches: { ctx_old: { runId: "run_1", taskId: "task_1", status: "failed", terminal: "term_old" } }, task: "failed", terminals: [] }
    state(finished)
    assert.equal((await relaunch([], [], fake)).code, 0)
    assert.doesNotMatch(launcherCalls().join("\n"), /--limited-provider/)
    assert.equal(existsSync(file), false)
    state(finished)
    const failed = await relaunch([], [], { ...fake, FAKE_LAUNCH_OUT: "" })
    assert.match(failed.stdout, /^RELAUNCH-FAIL launch .*NEXT /m)
    assert.doesNotMatch(failed.stdout, /--limited/, "한도로 끝나지 않은 worker 를 한도로 적는 명령을 주지 않는다")
    rmSync(log)
    state(finished)
    assert.equal((await relaunch(["--limited"], [], fake)).code, 0)
    for (const line of launcherCalls()) assert.match(line, /--limited-provider codex/)
    const [check] = Object.values(JSON.parse(readFileSync(file, "utf8")).checks as Record<string, { provider: string; dispatches: string[] }>)
    assert.deepEqual([check.provider, check.dispatches], ["codex", ["ctx_old"]])
    // 실제로 돈 제공자가 지시서의 것과 다르면 돈 쪽을, 한도 표에 없는 제공자는 넘기지 않는다
    for (const [effective, skipped] of [
      [{ agent: "claude" }, "claude,codex"],
      [{ agent: "gemini" }, "codex"],
    ] as const) {
      recordLaunch(repo, { ...readLaunch(repo, "ctx_old")!, effective })
      rmSync(log)
      state(finished)
      assert.equal((await relaunch(["--limited"], [], fake)).code, 0)
      for (const line of launcherCalls()) assert.ok(line.includes(`--limited-provider ${skipped} `), line)
    }
  })
})

for (const [title, account, hoursAgo, expectedAgent] of [
  ["같은 계정의 주간 한도가 일찍 풀리면 이전 경보를 건너뛰고 Codex 로 다시 띄운다", "system-default", 1, "codex"],
  ["하루가 넘은 기간 경보도 사전 검사와 실제 재실행에서 같은 시각으로 비교한다", "system-default", 4 * 24, "codex"],
  ["경보가 어느 계정의 것인지 모르면 새 기간 조회가 정상이더라도 Claude 로 다시 띄운다", undefined, 1, "claude"],
] as const) {
  test(title, async () => {
    writeSpec("codex", "gpt-6.2-sol", "medium")
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    const now = Date.now()
    const at = now - hoursAgo * 3_600_000
    const reset = Math.floor(now / 1000) + 3600
    rollout(env.ORCH_SYSTEM_CODEX_HOME, "early-reset", [
      session(),
      turn("task_started"),
      token(new Date(at).toISOString(), { limit_id: "codex", primary: window(99, reset) }),
      token(new Date(at + 1).toISOString(), { limit_id: "premium", primary: null, secondary: null, rate_limit_reached_type: "workspace_member_credits_depleted" }),
    ])
    const history = readLaunch(repo, "ctx_old")!
    withRepo(() => recordHistory(repo, { ...history, account, at: new Date(at).toISOString(), title: null, row: null, retry_of: null }))
    await inRelaunch(async () => {
      recordWorkerLimited(at + 2, { run: "run_1", provider: "codex", dispatch: "ctx_old" })
      recordLimitReset("run_1", "ctx_old", reset * 1000, at + 2)
      return 0
    })
    state({
      accounts: {
        claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0),
        codex: {
          activeAccountId: null,
          systemDefault: { providerAccountId: CREATOR },
          rateLimits: {
            status: "ok",
            updatedAt: now - 1000,
            weekly: { usedPercent: 0, windowMinutes: 10080, resetsAt: (reset + 3600) * 1000 },
            usageMetadata: { readingAccount: { accountId: null, runtime: "host" } },
          },
        },
      },
    })
    const r = await relaunch([], [])
    assert.equal(r.code, 0, r.out)
    assert.match(orcaCalls().find((line) => line.startsWith("orca orchestration worker-start ")) ?? "", new RegExp(`--agent ${expectedAgent} `))
  })
}

describe("사용법", () => {
  test("필요한 값이 없거나 형식이 틀리면 Orca 를 부르지 않고 2 로 끝난다", async () => {
    const good = ["--dispatch", "ctx_old", "--run", "run_1"]
    for (const args of [
      ["--run", "run_1"],
      ["--dispatch", "ctx_old"],
      ["--dispatch", "a/b", "--run", "run_1"],
      ["--dispatch", ".hidden", "--run", "run_1"],
      [...good, "--unknown"],
      [...good, "--dirty-ack", " "],
      [...good, "--working-ack", " "],
      [...good, "--lint-ack", " "],
      [...good, "--grade-ack", " "],
      [...good, "--watch", "1m"],
      [...good, "--", "--task", "task_2"],
    ]) {
      const r = await inRelaunch(() => main(args, execute))
      assert.equal(r.code, 2, `${args.join(" ")}\n${r.stderr}`)
      assert.match(r.stderr, /relaunch-worker: /)
    }
    assert.equal((await inRelaunch(() => main(["--help"], execute))).code, 0, "도움말은 오류가 아니다")
    assert.deepEqual(orcaCalls(), [])
  })

  test("orch worker relaunch 가 다시 띄우기 도움말을 호출한다", async () => {
    const scripts = fileURLToPath(new URL("../", import.meta.url))
    const done = await inRelaunch(
      () =>
        orch(["worker", "relaunch", "--help"], async (file, args) => {
          assert.equal(file, fileURLToPath(new URL("./relaunch-worker.ts", import.meta.url)))
          assert.deepEqual(args, ["--help"])
          return main(args)
        }),
      { ...env, ORCH_SCRIPTS_DIR: scripts },
    )
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout + done.stderr, /--dispatch/)
  })

  test("에이전트나 모델 가운데 하나만 주거나 relaunch 가 정하는 옵션을 주면 사용법 오류다", async () => {
    assert.equal((await relaunch([], ["--agent", "claude"])).code, 2)
    assert.equal((await relaunch([], ["--model", "claude-opus-5-5"])).code, 2)
    assert.equal((await relaunch([], ["--effort", "high"])).code, 2)
    assert.equal((await relaunch([], ["--agent", "claude", "--model", "m", "--terminal", "t"])).code, 2)
    assert.deepEqual(orcaCalls(), [])
  })

  for (const name of ["--terminal", "--task", "--retry-of", "--worktree", "--spec"])
    test(`relaunch 가 정하는 ${name} 는 등호로 붙여도 옛 worker 를 건드리기 전에 사용법 오류다`, async () => {
      writeSpec("claude", "claude-opus-5-5", "medium")
      for (const given of [[`${name}=x`], [`${name}=`], [name, "x"]]) {
        const r = await relaunch([], ["--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium", ...given])
        assert.equal(r.code, 2, `${given.join(" ")}\n${r.out}`)
        assert.ok(r.out.includes(`${name} 는 relaunch 가 정한다`), r.out)
        assert.deepEqual(orcaCalls(), [])
      }
    })

  test("등호로 하나만 고르거나 같은 선택 옵션을 두 번 주면 사용법 오류다", async () => {
    writeSpec("claude", "claude-opus-5-5", "medium")
    for (const given of [
      ["--agent=claude"],
      ["--model=claude-opus-5-5"],
      ["--effort=high"],
      ["--agent=", "--model=claude-opus-5-5"],
      ["--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium", "--model=claude-sonnet-5-5"],
      ["--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium", "--effort", "high"],
    ]) {
      const r = await relaunch([], given)
      assert.equal(r.code, 2, `${given.join(" ")}\n${r.out}`)
    }
    assert.deepEqual(orcaCalls(), [])
  })

  test("고칠 줄은 에이전트, 모델, effort 만 바꾸고 나머지 칸은 그대로 둔다", async () => {
    const line = "worker 선택: `codex` `gpt-6.1-sol` effort `high`. 행: impl-explore. 이유: x. 후보 밖: y."
    assert.equal(fixedSelectionLine(line, "claude", "claude-sonnet-5-5", null), "worker 선택: `claude` `claude-sonnet-5-5` effort `기본`. 행: impl-explore. 이유: x. 후보 밖: y.")
    assert.equal(fixedSelectionLine("worker 선택: 없음", "claude", "m", null), null)
  })
})
