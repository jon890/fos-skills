// send-to-worker.ts 를 가짜 orca, 가짜 launch-worker 로 본다. Orca 에는 닿지 않는다.
// 프로세스를 띄우지 않는다. CLI 입구(cliMain)와 함수(sendToWorker)를 이 프로세스에서 부른다(tests/helpers/in-process.ts).
//   orca: 상태 파일로 움직이는 가짜 orca 원본을 이 프로세스에서 평가한다(modules/testkit/inproc-bin.ts)
//   launch-worker: 아래 launchFake 함수가 받은 인자를 기록하고 답한다. CLI 는 출력을 그대로 흘리는 실행(withInherit),
//     함수는 출력을 모으는 실행(runAsync 의 runner)으로 부른다. 두 길 모두 같은 가짜가 답한다
// 인자 전달, 종료 코드, stdout 꼴 같은 프로세스 경계는 운영체제의 동작이라 보지 않는다.
// 진입점(bin/orch.ts)이 `orch worker send` 와 `orch worker launch` 를 어느 스크립트로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { unanswered } from "../lib/coordinator/questions.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { RECEIPT_ENV } from "../lib/coordinator/main-guard-context.ts"
import { parseQuestions } from "../../../../extensions/work-board/hooks/register.js"
import { RunDeadline, withRun } from "../lib/proc.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { evalNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { main as orch } from "../../bin/orch.ts"
import { freshReference, SCRIPTS, startScript, throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { withHookExec } from "../lib/coordinator/events.ts"
import type { HookExec } from "../lib/coordinator/events.ts"
import { cloudLine, cloudRecords, editCloudRecords, type CloudRecord } from "../lib/cloud/records.ts"
import { sendOrder } from "../lib/cloud/resend.ts"
import { cloudClone } from "../lib/cloud/start.ts"
import { editLaunchWaits, launchWaits, nextLaunchWait, type LaunchWait } from "../lib/launch/launch-queue.ts"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import { cloudRow, cloudWorld, waitRow, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { DECISION_ACK, DECISION_HOLD } from "../core/decisions.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import { CLAUDE_LIMIT_QUOTED, CLAUDE_RECOVERED, CODEX_APPROVAL, CODEX_LIMIT_QUOTED, CODEX_LIMIT_REQUEST, CODEX_RECOVERED } from "../../tests/fixtures/worker-screens.ts"
import { assign, pass, putRecord, recordEvents, recordFile, request, stopped } from "../../tests/fixtures/verification-events.ts"
import { verifySpec, workSpec } from "../../tests/fixtures/verification-specs.ts"
import { verificationState } from "../core/verification.ts"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { lostReason } from "../lib/pr/conflicts.ts"
import { cliMain, sendToWorker, takeCapRefusals, withInherit } from "./send-to-worker.ts"
import type { SentResult } from "./send-to-worker.ts"
import { splitNext } from "../lib/help/next.ts"
import { readOrcaArgs } from "../../tests/fixtures/orca-args.ts"
import { codexWeekly } from "../../tests/fixtures/codex-cap.ts"
// 다시 띄우라는 안내 줄이 가리키는 명령. 실행 규칙의 꼴이다
const LAUNCH_HINT = `node --disable-warning=ExperimentalWarning ${fileURLToPath(new URL("./launch-worker.ts", import.meta.url))}`

// 상태 파일로 움직이는 가짜 orca. 받은 인자를 한 줄씩 기록한다. 확장자가 없어 타입 문법 없이 쓴다.
// macOS 에서 파이프로 가는 process.stdout 쓰기는 비동기라 process.exit 가 출력을 자를 수 있어 writeSync 로 쓴다.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const file = process.env.FAKE_STATE
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
const args = process.argv.slice(2).filter((a) => a !== '--json' && a !== '--full')
fs.appendFileSync(process.env.FAKE_LOG, 'orca ' + args.join(' ') + '\\n')
if (process.env.FAKE_CWD_LOG) fs.appendFileSync(process.env.FAKE_CWD_LOG, process.cwd() + '\\n')
// --full 없이 부른 orchestration 명령은 따로 적는다. Orca 1.4.246 의 줄인 보기는 판정에 쓰는 키를 뺀다
if (args[0] === 'orchestration' && !process.argv.includes('--full')) fs.appendFileSync(process.env.FAKE_LOG + '.concise', args.join(' ') + '\\n')
function print(text, code) {
  fs.writeSync(1, text + '\\n')
  process.exit(code)
}
function out(result, code = 0) {
  fs.writeFileSync(file, JSON.stringify(state))
  print(JSON.stringify({ ok: code === 0, result }), code)
}
function opt(name) {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : null
}
const is = (a, b) => args[0] === a && args[1] === b
if (state.fail) print('boom', 1)
// 목록이 잘리면 --limit 을 준 만큼만 낸다. terminals_max 는 --limit 을 주지 않았을 때와 줄 수 있는 가장 큰 수다
if (is('terminal', 'list')) {
  const all = state.terminals || []
  const shown = all.slice(0, Math.min(Number(opt('--limit') || state.terminals_default || 1000), state.terminals_max || Infinity))
  out({ terminals: shown, truncated: shown.length < all.length })
}
if (is('terminal', 'read') && state.read_fails) out({}, 1)
// --screen 없이 읽으면 지금 화면이 아니라 지나간 출력까지 온다
if (is('terminal', 'read')) out({ terminal: { tail: (!args.includes('--screen') && state.scrollback) || state.screen || [] } })
if (is('terminal', 'close')) out({}, state.close_fails ? 1 : 0)
if (is('orchestration', 'worker-show')) {
  const d = state.dispatches[opt('--dispatch')]
  // gone 은 Orca 가 지운 dispatch, 그 밖에 없는 것은 응답을 받지 못한 조회다
  if ((state.gone || []).includes(opt('--dispatch'))) print(JSON.stringify({ ok: false, error: { code: 'dispatch_not_found', message: 'gone' } }), 1)
  if (!d && state.show_error) print(JSON.stringify({ ok: false, error: state.show_error }), 1)
  if (!d) out({}, 1)
  out({ dispatch: d.dispatch, worker: d.worker || {}, resource: d.resource || {}, terminalResource: d.terminalResource || {} })
}
// latest_of 와 task_fails 는 Task 마다의 답이다. gone 은 Orca 가 지운 Task, 그 밖은 응답을 받지 못한 조회다
if (is('orchestration', 'dispatch-show')) {
  const failed = (state.task_fails || {})[opt('--task')]
  if (failed) print(failed === 'gone' ? JSON.stringify({ ok: false, error: { code: 'task_not_found', message: 'gone' } }) : 'connection lost', 1)
  out({ dispatch: (state.latest_of || {})[opt('--task')] || state.latest || null })
}
if (is('orchestration', 'task-list')) {
  if (opt('--cursor') && state.follow_later_fails) print('다음 페이지 조회 실패', 1)
  if (state.follow_cursor && !opt('--cursor')) out({ tasks: [{ id: 'task_other' }], page: { nextCursor: 'next' } })
  if (state.follow_later_fails && !opt('--cursor')) out({ tasks: state.follow_tasks || [], page: { nextCursor: 'next' } })
  out({ tasks: state.follow_tasks || [] })
}
if (is('orchestration', 'run-current')) out({ runId: state.current_run ?? null })
// mailboxes 는 메일함(--terminal)마다의 글이다. 주지 않으면 어느 메일함에나 inbox 가 있다
if (is('orchestration', 'inbox')) out({ messages: state.mailboxes ? state.mailboxes[opt('--terminal')] || [] : state.inbox || [] })
if (is('orchestration', 'check') && state.check_fenced) {
  print(JSON.stringify({ ok: false, error: { code: 'consumer_fenced', message: 'This caller is not bound to Run ' + opt('--run') + '. Nothing changed.' } }), 1)
}
if (is('orchestration', 'check')) out({ messages: args.includes('--types') ? state.questions || state.inbox || [] : state.inbox || [] })
if (is('orchestration', 'reply')) {
  if (state.no_pane || (state.no_pane_scoped && (args.includes('--run') || args.includes('--from')))) {
    print(JSON.stringify({ ok: false, error: { code: 'stable_pane_required', message: 'The coordinator terminal has no stable pane identity' } }), 1)
  }
  if ((state.inactive || []).includes(opt('--id'))) {
    print(JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'Dispatch ctx_1 is completed; its worker will never read that mailbox.' } }), 1)
  }
  if ((state.answered || []).includes(opt('--id'))) {
    print(JSON.stringify({ ok: false, error: { message: 'Question ' + opt('--id') + ' already has a different answer' } }), 1)
  }
  if ((state.conflicts || []).includes(opt('--id'))) {
    print(JSON.stringify({ ok: false, error: { code: 'answer_conflict', message: 'The answer differs from the recorded one' } }), 1)
  }
  if (state.fenced && args.includes('--from')) {
    print(JSON.stringify({ ok: false, error: { code: 'consumer_fenced', message: 'run consumer is fenced to another terminal' } }), 1)
  }
  out({ message: { id: 'msg_new' } })
}
if (is('orchestration', 'send')) {
  if (state.send_error) print(JSON.stringify({ ok: false, error: { code: 'dispatch_run_mismatch', message: 'Dispatch ctx_1 belongs to Run run_x, not run_y.' } }, null, 2), 1)
  if (state.send_rejected && (opt('--body') || '').startsWith('지시서 ')) print(JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'remote finished worker refuses follow-up' } }), 1)
  if (state.send_ambiguous) print('connection lost', 1)
  if (state.fenced && args.includes('--from')) {
    print(JSON.stringify({ ok: false, error: { code: 'consumer_fenced', message: 'run consumer is fenced to another terminal' } }), 1)
  }
  if (state.receipt?.delivery === 'started_fresh' && state.follow_tasks === undefined) {
    state.follow_tasks = [{ id: 'task_new', run_id: opt('--run'), spec: opt('--body') }]
  }
  out(state.receipt || { message: { id: 'msg_sent' } })
}
if (is('orchestration', 'worker-list')) {
  if (state.worker_pages && state.worker_pages.length) out(state.worker_pages.shift())
  out({ workers: state.workers || [] })
}
process.exit(3)
`

// 가짜 launch-worker. 받은 인자와 그때의 환경(FAKE_LOG, FAKE_OUT, FAKE_EXIT, ORCH_OUTPUT)으로 답한다
type LaunchFake = (args: string[], env: Record<string, string | undefined>) => { code: number; stdout: string; stderr?: string }
const logLaunch = (args: string[], env: Record<string, string | undefined>) => writeFileSync(env.FAKE_LOG!, `launch ${args.join(" ")}\n`, { flag: "a" })

// 받은 인자를 FAKE_LOG 에 「launch 인자...」 로 적고 FAKE_OUT 을 낸 뒤 FAKE_EXIT 로 끝난다
const LAUNCH_RECORDER: LaunchFake = (args, env) => {
  logLaunch(args, env)
  return { code: Number(env.FAKE_EXIT || 0), stdout: `${env.FAKE_OUT || "ok"}\n` }
}

// launch-worker 가 --terminal 로 이어 쓸 때만 agent_unconfigured(3)로 끝나게 한다
const LAUNCH_UNCONFIGURED: LaunchFake = (args, env) => {
  logLaunch(args, env)
  return { code: args.includes("--terminal") ? 3 : 0, stdout: "" }
}

let launchFake: LaunchFake

let binDir: string
let tmp: string
let stateFile: string
let log: string
let launch: string
// 가짜 orca 가 받은 인자 배열. 보낸 본문을 원문 그대로 비교한다
let received: string[][]
// 이 orchestration 명령이 시간을 넘긴다. answered 면 끝나지 않았을 뿐 응답은 온전하다. error 면 시간을 넘기지 않고 그 오류 봉투로 실패한다
// deadline 이면 그 명령에서 부른 쪽의 시한이 끝난다
let stalled: { action: string; answered?: boolean; error?: { code: string; message: string }; deadline?: true; once?: true } | null
// 가짜 git 이 답할, 워크트리가 지금 연 브랜치. 비우면 저장소 밖으로 답한다
let openBranch: string
// Orca 가 보내기를 받은 순간에 할 일. 보내는 사이 기록이 바뀐 것을 만든다
let duringSend: (() => void) | null
// 호출 동안 지금 환경 위에 덮는 값. 값이 undefined 인 키는 지운다
let env: Record<string, string | undefined>

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), "send-to-worker-bin-")))
  writeFileSync(join(binDir, "orca"), FAKE_ORCA)
})
after(() => rmSync(binDir, { recursive: true, force: true }))

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "send-to-worker-")))
  // 후속 지시서 옆의 정리한 공통 지시서와 칸이 없는 틀
  writeFileSync(join(tmp, "spec-common.md"), `${ownMark()}\n- 저장소 고유 규칙\n`)
  writeFileSync(join(tmp, "template.md"), "- 공통 규칙이다. <!-- orch-rule: verify -->\n")
  stateFile = join(tmp, "state.json")
  log = join(tmp, "log.txt")
  launch = join(tmp, "launch.sh")
  launchFake = LAUNCH_RECORDER
  hookFake = null
  direct = []
  received = []
  stalled = null
  openBranch = ""
  duringSend = null
  env = {
    HOME: tmp,
    ORCA: join(binDir, "orca"),
    FAKE_STATE: stateFile,
    SPEC_TEMPLATE: join(tmp, "template.md"),
    FAKE_LOG: log,
    ORCH_DIR: join(tmp, "orch"),
    LAUNCH_WORKER: launch,
    // 닫은 질문 기록(lib/coordinator/questions.ts)을 이 머신의 폴더에 쓰지 않게 한다
    ORCH_MACHINE_DIR: join(tmp, "machine"),
  }
  writeFileSync(join(tmp, "next.md"), "# 후속 작업\n브랜치: `feat/next`\n허락: 로컬 검증을 허락했다.\nworker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-explore. 이유: 구현.\n")
  env.FAKE_OUT = undefined
  env.FAKE_EXIT = undefined
  env.ORCH_OUTPUT = undefined
  env.FAKE_CWD_LOG = undefined
})
afterEach(() => {
  // 보드 위치는 HOME(임시 폴더)의 보드로 읽힌다. 그 밖의 git-exec 호출은 없어야 한다
  assert.deepEqual(
    direct.filter((argv) => argv.join(" ") !== "rev-parse --show-toplevel"),
    [],
    "git-exec 로 부른 git",
  )
  // 모든 테스트에서 orchestration 명령은 --full 로 불려야 한다(lib/orca.ts 의 withFull)
  const concise = `${log}.concise`
  const leaked = existsSync(concise) ? readFileSync(concise, "utf8") : ""
  rmSync(tmp, { recursive: true, force: true })
  assert.equal(leaked, "", "--full 없이 부른 orchestration 명령")
})

type Json = Record<string, any>

function state(values: Json): void {
  // 기존 복구 사례는 send 가 거절된 서버를 나타낸다. 후속 일 사례는 receipt 를 명시한다.
  writeFileSync(
    stateFile,
    JSON.stringify({ send_rejected: !!values.dispatches?.ctx_1 && !["pending", "dispatched", "running"].includes(values.dispatches.ctx_1.dispatch.status) && !values.receipt, ...values }),
  )
}

function readState(): Json {
  return JSON.parse(readFileSync(stateFile, "utf8")) as Json
}

// send-to-worker 가 모든 본문 끝에 붙이는 줄들. 다른 테스트는 본문 한 줄로 기록을 보므로 logText 가 떼어 낸다
const TURN = [
  "할 일: 위 답이나 지시를 이 턴에서 실행한다. 확인 답만으로 턴을 끝내지 않는다.",
  "완료 조건: 코디네이터가 이어서 처리할 결과는 orch worker report --body 로 보낸다. 맡은 일이 모두 끝났으면 worker_done 을, 판단이 필요하면 ask 를 보낸다.",
  "중간 진행과 의도한 대기는 orca orchestration task-update --note 로 기록한다.",
].join("\n")

function rawLog(): string {
  return existsSync(log) ? readFileSync(log, "utf8") : ""
}

function logText(): string {
  return rawLog().replaceAll(`\n\n${TURN}`, "")
}

function lines(prefix: string): string[] {
  return logText()
    .split("\n")
    .filter((line) => line.startsWith(prefix))
}

function worker(status: string): Json {
  return { ctx_1: { dispatch: { id: "ctx_1", status, runId: "run_x" }, worker: { agentTerminalHandle: "term_w", worktreeId: "repo::/w/feat" } } }
}

function message(id: string, sender: string, type = "status", sequence = 1): Json {
  return { id, from_handle: sender, type, sequence, payload: null }
}

type Result = { code: number; stdout: string; stderr: string }

// 가짜 orca 는 이 프로세스에서 평가하고, launch-worker 는 launchFake 가 받는다.
// git 은 저장소 위치만 답한다(tests/helpers/repo-git.ts). 작업 폴더와 dispatch 의 워크트리(/w/feat)는 저장소 밖이다. 그 밖의 명령은 거절로 남긴다
function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  if (argv[0] === env.ORCA) {
    received.push(argv.slice(1))
    const args = argv.slice(1)
    const { refusal } = readOrcaArgs(args)
    if ((args[1] === "send" || args[1] === "reply") && refusal) return { code: 1, stdout: `${refusal}\n`, stderr: "", timedOut: false }
    if (args[1] === "send") duringSend?.()
    if (stalled && args[0] === "orchestration" && args[1] === stalled.action) {
      if (stalled.deadline) {
        if (stalled.once) stalled = null
        throw new RunDeadline()
      }
      if (stalled.error) return { code: 1, stdout: `${JSON.stringify({ ok: false, error: stalled.error }, null, 2)}\n`, stderr: "", timedOut: false }
      const stdout = stalled.answered ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env }).stdout : ""
      return { code: 124, stdout, stderr: "", timedOut: true }
    }
    return evalNodeBin(argv, { cwd: opts.cwd, env: opts.env })
  }
  if (argv[1] === launch) {
    const done = launchFake(argv.slice(2), { ...process.env, ...opts.env })
    return { stderr: "", ...done, timedOut: false }
  }
  if (openBranch && argv.join(" ").endsWith("branch --show-current")) return { code: 0, stdout: `${openBranch}\n`, stderr: "", timedOut: false }
  // PR 에 연결하지 않은 검증이 있으면 그 브랜치의 PR 을 찾는다. 아직 열지 않았다
  if (argv.slice(0, 3).join(" ") === "gh pr list") return { code: 0, stdout: "[]", stderr: "", timedOut: false }
  // 검증 worker 를 보낼 자리가 구현에 쓰였는지 볼 때 읽는다. 브랜치를 연 다른 워크트리는 없다
  if (argv.join(" ").endsWith("worktree list --porcelain")) return { code: 0, stdout: `worktree /w/main\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\n`, stderr: "", timedOut: false }
  // 저장소로 준비한 폴더(main)에서만 부르는 조회. 원격과 추적하는 파일은 없다
  if (argv[0] === "git" && argv[2] === join(tmp, "main") && ["symbolic-ref", "ls-files", "remote"].includes(argv[3]))
    return { code: argv[3] === "ls-files" ? 0 : 1, stdout: "", stderr: "", timedOut: false }
  return repoGit(refuse)(argv, opts)
}

// CLI 의 launch-worker 는 출력을 이 프로세스의 stdout 으로 그대로 흘린다
async function inherited(argv: string[], opts: { env: Record<string, string> }): Promise<{ code: number }> {
  if (argv[1] !== launch) throw new Error(`모르는 명령: ${argv.join(" ")}`)
  const done = launchFake(argv.slice(2), { ...process.env, ...opts.env })
  process.stdout.write(done.stdout)
  return { code: done.code }
}

// 이벤트 훅(lib/coordinator/events.ts)의 핸들러 실행. 사례가 정하지 않았으면 불린 것을 실패로 본다
let hookFake: HookExec | null
// lib/proc.ts 를 거치지 않는 git(modules/kit/git-exec.ts, 보드 위치 찾기)은 저장소 밖으로 답하고 부른 인자를 남긴다
let direct: string[][]
const gitOutside = (argv: string[]) => (direct.push(argv), { code: 128, stdout: "", stderr: "fatal: not a git repository\n" })

// 가짜를 끼운 채로 action 을 부른다. CLI 의 launch-worker 와 훅, git-exec 를 함께 바꾼다
function faked<T>(action: () => Promise<T>): Promise<T> {
  const hooks: HookExec = async (argv, opts) => {
    if (!hookFake) throw new Error(`정하지 않은 훅 실행: ${argv.join(" ")}`)
    return hookFake(argv, opts)
  }
  return withGitExec(gitOutside, () => withHookExec(hooks, () => withInherit(inherited, action)))
}

// CLI 입구(orch worker send)로 보낸다
async function send(...args: string[]): Promise<Result> {
  const r = await inProcess(() => faked(() => cliMain(["--dispatch", "ctx_1", ...args])), { env, runner, cwd: tmp })
  assert.deepEqual(r.spawned, [], "가짜가 모르는 명령")
  return { code: r.code, stdout: r.stdout, stderr: r.stderr }
}

function both(r: Result): string {
  return r.stdout + r.stderr
}

// 다른 orch 스크립트가 부르는 함수(sendToWorker)로 보낸다. 짧은 출력은 환경 변수가 아니라 옵션으로 준다
function sendCalled(short: boolean, ...args: string[]): Promise<Result> {
  return sendCalledIn(undefined, short, ...args)
}

// 시한이 끝날 수 있는 호출. 결과를 그대로 낸다
async function sendTimed(...args: string[]): Promise<SentResult> {
  let result: SentResult | undefined
  await inProcess(
    () =>
      faked(async () => {
        result = await sendToWorker(["--dispatch", "ctx_1", ...args], { timeoutMs: 600_000 })
        return 0
      }),
    { env, runner, cwd: tmp },
  )
  return result!
}

// 부른 프로세스의 작업 폴더(binDir)와 다른 cwd 옵션으로 부른다
async function sendCalledIn(cwd: string | undefined, short: boolean, ...args: string[]): Promise<Result> {
  let result: RunResult | undefined
  const r = await inProcess(
    () =>
      faked(async () => {
        result = await sendToWorker(["--dispatch", "ctx_1", ...args], { timeoutMs: 60_000, short, cwd })
        return 0
      }),
    { env, runner, cwd: cwd ? binDir : tmp },
  )
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.spawned, [], "가짜가 모르는 명령")
  assert.equal(result!.timedOut, false)
  return { code: result!.code, stdout: result!.stdout, stderr: result!.stderr }
}

describe("`-` 로 시작하는 본문", () => {
  const sentBy = (action: string) => readOrcaArgs(received.find((args) => args[0] === "orchestration" && args[1] === action)!).flags

  for (const body of ["--long 은 긴 출력이다\n둘째 줄", "-x 를 켠다"]) {
    const head = JSON.stringify(body.split(" ")[0])

    test(`${head} 로 시작하는 새 지시가 원문 그대로 간다`, async () => {
      state({ dispatches: worker("running"), terminals: [] })
      const r = await send(`--body=${body}`, "--no-reply")
      assert.equal(r.code, 0, both(r))
      assert.ok(sentBy("send").get("body")!.startsWith(`${body}\n\n${TURN}`), sentBy("send").get("body"))
      assert.equal(sentBy("send").get("subject"), body.split("\n")[0])
    })

    test(`${head} 로 시작하는 질문의 답이 원문 그대로 간다`, async () => {
      state({ dispatches: worker("running"), terminals: [] })
      const r = await send("--body", body, "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
      assert.ok(sentBy("reply").get("body")!.startsWith(`${body}\n\n${TURN}`), sentBy("reply").get("body"))
    })
  }
})

// 예전에는 다른 스크립트가 send-to-worker 를 자식 프로세스로 띄웠다. 지금은 함수로 부른다. 같은 상태에서 두 길의 종료 코드와 출력이 같아야 한다
describe("함수로 부르기", () => {
  const cases: Array<[string, number, () => void, string[]]> = [
    ["살아 있는 dispatch 에 전달하면", 0, () => state({ dispatches: worker("running"), terminals: [] }), ["--body", "확인해 줘", "--no-reply"]],
    ["살아 있는 dispatch 에 --spec 만 주면", 2, () => state({ dispatches: worker("running") }), ["--spec", "next.md"]],
    ["끝났고 터미널도 없으면", 3, () => state({ dispatches: worker("completed"), terminals: [] }), ["--body", "확인해 줘"]],
    ["Orca 가 보내기를 거절하면", 5, () => state({ dispatches: worker("running"), send_error: true }), ["--body", "확인해 줘", "--no-reply", "--run", "run_y"]],
    [
      "끝난 dispatch 를 다시 띄우지 못하면",
      1,
      () => {
        state({ dispatches: worker("completed"), terminals: [] })
        env.FAKE_EXIT = "1"
      },
      ["--spec", "next.md"],
    ],
  ]
  for (const [label, code, setup, raw] of cases) {
    for (const short of [false, true]) {
      test(`${label} CLI 와 함수 모두 ${code} 이고 stdout, stderr 가 같다${short ? " (짧은 출력)" : ""}`, async () => {
        const args = raw.map((arg) => (arg === "next.md" ? join(tmp, "next.md") : arg))
        if (short) env.ORCH_OUTPUT = "short"
        setup()
        const cli = await send(...args)
        env.ORCH_OUTPUT = undefined
        setup()
        const called = await sendCalled(short, ...args)
        assert.equal(cli.code, code, both(cli))
        assert.deepEqual(called, cli)
      })
    }
  }
})

test("함수로 부를 때 cwd 옵션의 폴더에서 상대 경로를 읽고 Orca 를 띄운다", async () => {
  writeFileSync(join(tmp, "body.txt"), "본문 파일\n")
  state({ dispatches: worker("running"), terminals: [] })
  env.FAKE_CWD_LOG = join(tmp, "cwd.log")
  const r = await sendCalledIn(tmp, false, "--body-file", "body.txt", "--no-reply")
  env.FAKE_CWD_LOG = undefined
  assert.equal(r.code, 0, both(r))
  assert.match(logText(), /--body 본문 파일/)
  const cwds = new Set(readFileSync(join(tmp, "cwd.log"), "utf8").trim().split("\n"))
  assert.deepEqual([...cwds], [tmp])
})

test("함수로 부른 보내기를 메인 확인이 막으면 막힌 이유가 부른 쪽 화면이 아니라 결과에 남는다", async () => {
  // 출력을 가로채는 일은 모듈마다 한 번 건다. 앞 테스트가 이미 걸었다 되돌린 모듈 대신 새로 불러온다
  const fresh = (await import(`${new URL("./send-to-worker.ts", import.meta.url).href}?outputs`)) as typeof import("./send-to-worker.ts")
  state({ dispatches: worker("running") })
  await inProcess(() => (registerRun(tmp, "run_main", null), 0), { env, runner, cwd: tmp })
  env.ORCA_TERMINAL_HANDLE = "term_other"
  stalled = { action: "run-current", error: { code: "runtime_unavailable", message: "fake" } }
  let result: SentResult | undefined
  const caller = await inProcess(
    async () => {
      result = await fresh.sendToWorker(["--dispatch", "ctx_1", "--body", "이어서 한다", "--no-reply"], { timeoutMs: 60_000 })
      process.stderr.write("부른 쪽의 줄\n")
      return 0
    },
    { env, runner, cwd: tmp },
  )
  assert.equal(result!.code, 1)
  assert.match(result!.stderr, /^MAIN-CALLER-UNKNOWN /m)
  assert.doesNotMatch(result!.stderr, /부른 쪽의 줄/)
  assert.equal(caller.stderr, "부른 쪽의 줄\n")
})

test("함수로 부른 보내기가 새 worker 를 띄우다 실패하면 띄우기의 오류와 짧은 출력이 결과에 남는다", async () => {
  launchFake = (args, fakeEnv) => (logLaunch(args, fakeEnv), { code: 1, stdout: `STALLED-START out=${fakeEnv.ORCH_OUTPUT ?? ""}\n`, stderr: "띄우기가 실패한 이유\n" })
  for (const short of [true, false]) {
    state({ dispatches: worker("completed"), terminals: [] })
    const r = await sendCalled(short, "--spec", join(tmp, "next.md"))
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, short ? /^STALLED-START out=short$/m : /^STALLED-START out=$/m)
    assert.match(r.stderr, /띄우기가 실패한 이유/)
  }
})

describe("Orca 명령 하나의 시간 초과", () => {
  const tried = (action: string) => received.filter((args) => args[0] === "orchestration" && args[1] === action).length

  test("글을 넣는 명령이 시간을 넘기면 갔는지 모른다고 4 로 끝나고 다시 넣지 않는다", async () => {
    for (const [action, args] of [
      ["send", ["--body", "확인해 줘", "--no-reply"]],
      ["reply", ["--body", "그렇게 한다", "--reply-to", "m_q"]],
      // 후보가 둘이어도 다음 후보에 답하지 않는다
      ["reply", ["--body", "그렇게 한다"]],
      ["reply", ["--body", DECISION_ACK, "--reply-to", "m_q"]],
    ] as const) {
      state({ dispatches: worker("running"), inbox: [message("m_p", "dispatch:ctx_1", "question", 4), message("m_q", "dispatch:ctx_1", "question", 5)] })
      stalled = { action }
      received = []
      const r = await send(...args)
      assert.equal(r.code, 4, both(r))
      assert.match(r.stdout, new RegExp(`^send-to-worker: orca orchestration ${action} 이 시간을 넘겨 글이 갔는지 모른다.*자동으로 다시 보내지 않는다`, "m"))
      assert.equal(tried("send") + tried("reply"), 1)
    }
  })

  lockTest("끝난 dispatch 에 후속 지시서를 넣다 시간을 넘기면 4 이고 새 worker 를 띄우지 않는다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }], receipt: {} })
    mkdirSync(join(tmp, "orch/queue"), { recursive: true })
    writeFileSync(join(tmp, "orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
    const row = { id: "next", command: "launch", spec: join(tmp, "next.md"), args: ["--spec", "next.md"], cwd: tmp, registeredAt: 1, notifiedAt: null }
    writeFileSync(join(tmp, "orch/queue/launch-wait.json"), JSON.stringify([row]))
    stalled = { action: "send" }
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 4, both(r))
    assert.equal(tried("send"), 1)
    assert.deepEqual(lines("launch"), [])
    assert.match(r.stdout, /대기 항목 next 를 자동으로 띄우지 않는다.*orch worker wait-drop next/)
  })

  test("끝난 dispatch 의 작업 중인 화면에 짧은 글을 넣다 시간을 넘겨도 4 다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }], screen: ["✻ Working… (12s · esc to interrupt)"] })
    stalled = { action: "send" }
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 4, both(r))
    assert.equal(tried("send"), 1)
  })

  test("부른 쪽의 시한이 글을 넣기 전에 끝났을 때만 보내지 않은 것이 확실하다고 알린다", async () => {
    for (const [action, unsent] of [
      ["worker-show", true],
      ["send", undefined],
    ] as const) {
      state({ dispatches: worker("running") })
      stalled = { action, deadline: true }
      const r = await sendTimed("--body", "확인해 줘", "--no-reply")
      assert.deepEqual([r.code, r.timedOut, r.unsent], [124, true, unsent], both(r))
    }
  })

  test("새 worker 를 띄우는 동안 시한이 끝나면 보내지 않은 것이 확실하다고 알리지 않는다", async (t) => {
    const now = performance.now.bind(performance)
    t.mock.method(performance, "now", () => now() + (lines("launch").length ? 3_600_000 : 0))
    state({ dispatches: worker("completed"), terminals: [] })
    const r = await sendTimed("--spec", join(tmp, "next.md"))
    assert.deepEqual([r.code, r.unsent, lines("launch").length], [124, undefined, 1], both(r))
  })

  test("시간을 넘겼어도 온전한 성공 응답을 받았으면 보낸 것이다", async () => {
    state({ dispatches: worker("running") })
    stalled = { action: "send", answered: true }
    const r = await send("--body", "확인해 줘", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.equal(tried("send"), 1)
  })

  test("글을 넣기 앞의 조회가 시간을 넘기면 보내지 않은 것이라 5 다", async () => {
    for (const action of ["worker-show", "inbox"]) {
      state({ dispatches: worker("running") })
      stalled = { action }
      received = []
      const r = await send("--body", "확인해 줘")
      assert.equal(r.code, 5, both(r))
      assert.equal(tried("send") + tried("reply"), 0)
    }
  })
})

describe("Orca 가 이미 반영됐을 수 있다고 답한 보내기", () => {
  const MAYBE = "The orchestration mutation may already have taken effect; do not assume it failed."
  const tried = () => received.filter((args) => args[0] === "orchestration" && (args[1] === "send" || args[1] === "reply")).length
  const cases = [
    { label: "연결하지 못함", unknown: false, error: { code: "runtime_unavailable", message: "Could not connect to the Orca runtime. Nothing was sent." } },
    { label: "보낸 뒤 연결이 끊김", unknown: true, error: { code: "runtime_unavailable", message: `The Orca runtime closed the connection before responding. ${MAYBE}` } },
    { label: "delivery_in_progress", unknown: true, error: { code: "delivery_in_progress", message: "Another delivery of this message is still running." } },
    { label: "agent_session_operation_unknown", unknown: true, error: { code: "agent_session_operation_unknown", message: "The agent session operation outcome is unknown." } },
  ]

  for (const { label, unknown, error } of cases) {
    test(`살아 있는 worker: ${label} 이면 ${unknown ? "갔는지 몰라 4 다" : "보내지 못해 5 다"}`, async () => {
      for (const [action, args] of [
        ["send", ["--no-reply"]],
        ["reply", ["--reply-to", "m_q"]],
      ] as const) {
        state({ dispatches: worker("running"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
        stalled = { action, error }
        received = []
        // 보낸 글에 같은 말이 있어도 Orca 의 답으로 읽지 않는다
        const r = await send("--body", `로그: ${MAYBE}`, ...args)
        assert.equal(r.code, unknown ? 4 : 5, both(r))
        assert.equal(/글이 갔는지 모른다/.test(r.stdout), unknown)
        assert.match(r.stdout, new RegExp(error.code))
        assert.equal(tried(), 1)
      }
    })

    lockTest(`끝난 worker: ${label} 이면 새 worker 를 ${unknown ? "띄우지 않고 4 다" : "띄운다"}`, async () => {
      state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }], receipt: {} })
      stalled = { action: "send", error }
      const r = await send("--spec", join(tmp, "next.md"))
      if (unknown) assert.equal(r.code, 4, both(r))
      assert.equal(tried(), 1)
      assert.equal(lines("launch").length, unknown ? 0 : 1, both(r))
    })
  }
})

describe("답할 메시지 고르기", () => {
  const replied = () => lines("orca orchestration reply").map((line) => line.split(" ")[4])

  for (const [label, row] of [
    ["다른 터미널이 보낸 보고", message("m_1", "term_x")],
    ["이 터미널을 앞서 쓴 dispatch 의 질문", { ...message("m_1", "term_w", "question"), payload: { dispatchId: "ctx_old" } }],
    ["다른 Run 에서 온 질문", { ...message("m_1", "term_w", "question"), run_id: "run_other" }],
    ["코디네이터가 이 dispatch 에 보낸 글", { ...message("m_1", "run:run_x"), payload: { dispatchId: "ctx_1" } }],
  ] as const)
    test(`${label}만 있으면 그 메시지에 답하지 않고 이 dispatch 에 새 메시지로 보낸다`, async () => {
      state({ dispatches: worker("running"), inbox: [row] })
      const r = await send("--body", "이어서 한다")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(replied(), [])
      assert.match(lines("orca orchestration send")[0], /--to dispatch:ctx_1 /)
    })

  test("앞 터미널에서 보냈어도 이 dispatch 의 질문이면 답하고, worker 가 같은 스레드에 덧붙인 글은 답으로 세지 않는다", async () => {
    const question = { ...message("m_q", "term_before", "question", 2), payload: { dispatchId: "ctx_1" }, thread_id: "m_q" }
    const more = { ...message("m_more", "term_w", "status", 3), thread_id: "m_q" }
    state({ dispatches: worker("running"), inbox: [question, more] })
    assert.equal((await send("--body", "그렇게 한다")).code, 0)
    assert.deepEqual(replied(), ["m_q"])
  })

  test("질문이 없으면 heartbeat 보다 보고에, 보고끼리는 순번보다 나중에 온 것에 답한다", async () => {
    const at = (id: string, sequence: number, created_at: string) => ({ ...message(id, "term_w", "status", sequence), created_at })
    const inbox = [at("m_late", 3, "2026-12-02"), at("m_early", 8, "2026-12-01"), { ...at("m_beat", 9, "2026-12-03"), type: "heartbeat" }]
    for (const order of [inbox, inbox.toReversed()]) {
      state({ dispatches: worker("running"), inbox: order })
      assert.equal((await send("--body", "확인했다")).code, 0)
    }
    assert.deepEqual(replied(), ["m_late", "m_late"])
  })

  test("Run 을 모르는 dispatch 에는 --run 으로 준 Run 을, 그것도 없으면 전체 메일함과 Run 없는 답을 쓴다", async () => {
    const dispatches = worker("running")
    delete dispatches.ctx_1.dispatch.runId
    delete dispatches.ctx_1.worker.agentTerminalHandle
    // 보낸 곳을 모르는 글은 터미널을 모르는 이 worker 의 글로 보지 않는다
    const inbox = [{ ...message("m_q", "dispatch:ctx_1", "question"), run_id: "run_y" }, { ...message("m_none", "", "question", 9) }]
    state({ dispatches, inbox })
    assert.equal((await send("--body", "답", "--run", "run_y")).code, 0)
    assert.equal((await send("--body", "답")).code, 0)
    assert.equal((await send("--body", "새 지시", "--no-reply")).code, 0)
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_q --body 답 --run run_y --from run:run_y", "orca orchestration reply --id m_q --body 답"])
    assert.deepEqual(lines("orca orchestration send"), ["orca orchestration send --to dispatch:ctx_1 --subject 새 지시 --body 새 지시"])
  })

  test("Run 의 질문을 읽지 못한 것이 권한 때문이 아니면 질문이 없다고 보지 않고 보내지 않는다", async () => {
    state({ dispatches: worker("running"), inbox: [] })
    stalled = { action: "check", error: { code: "runtime_unavailable", message: "fake" } }
    const r = await send("--body", "이어서 한다")
    assert.equal(r.code, 5, both(r))
    assert.deepEqual([...replied(), ...lines("orca orchestration send")], [])
  })

  test("답이 worker 의 dispatch 메일함이나 터미널 메일함 가운데 한 곳에만 있어도 그 질문에 다시 답하지 않는다", async () => {
    const question = { ...message("m_q", "term_w", "question", 5), thread_id: "m_q" }
    const answer = { ...message("m_a", "run:run_x", "status", 6), thread_id: "m_q" }
    for (const mailbox of ["dispatch:ctx_1", "term_w"]) {
      rmSync(log, { force: true })
      state({ dispatches: worker("running"), inbox: [question], mailboxes: { [mailbox]: [answer] } })
      const r = await send("--body", "이어서 한다")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual([replied(), lines("orca orchestration send").length], [[], 1], mailbox)
    }
  })

  test("worker 가 자기 Run 의 메시지를 읽지 못하게 막혀도 메일함에서 질문을 찾아 답한다", async () => {
    state({ dispatches: worker("running"), inbox: [message("m_q", "term_w", "question")] })
    stalled = { action: "check", error: { code: "worker_cannot_coordinate_own_run", message: "fake" } }
    const r = await send("--body", "답")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(replied(), ["m_q"])
  })

  test("answer_conflict 로 거절된 질문도 닫고 다음 후보에 답한다", async () => {
    state({ dispatches: worker("running"), inbox: [message("m_q", "term_w", "question", 5), message("m_st", "term_w", "status", 3)], conflicts: ["m_q"] })
    const r = await send("--body", "답")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(replied(), ["m_q", "m_st"])
  })
})

describe("--reply-to 로 준 질문을 보낸 worker", () => {
  const replied = () => lines("orca orchestration reply").map((line) => line.split(" ")[4])
  const QUESTION = message("m_q", "dispatch:ctx_2", "question", 5)
  const other = (more: Json = {}): Json => ({
    dispatch: { id: "ctx_2", status: "dispatched", runId: "run_x", taskId: "task_2", ...more.dispatch },
    worker: { agentTerminalHandle: "term_2", ...more.worker },
  })
  function store(name: string, ...rows: (Json | string)[]): void {
    mkdirSync(join(tmp, "orch/state"), { recursive: true })
    writeFileSync(join(tmp, "orch/state", name), rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + "\n")
  }

  for (const status of ["running", "completed"])
    test(`다른 worker 의 질문이면 답하지 않고 그 질문을 보낸 dispatch 를 알린다: ${status}`, async () => {
      for (const row of [QUESTION, { ...QUESTION, type: "escalation" }, { ...message("m_q", "term_2", "question"), payload: { dispatchId: "ctx_2" } }])
        for (const args of [[], ["--spec", join(tmp, "next.md")]]) {
          state({ dispatches: { ...worker(status), ctx_2: other() }, terminals: [{ handle: "term_w" }], inbox: [row] })
          const r = await send("--body", "그렇게 한다", "--reply-to", "m_q", ...args)
          assert.equal(r.code, 5, both(r))
          assert.match(r.stdout, /^send-to-worker: m_q 는 ctx_1 가 아니라 ctx_2 가 보낸 질문이라 답하지 않았다/m)
          // 가지 않은 것이 분명해 부르는 쪽이 갔는지 모르는 것으로 보지 않는다
          assert.equal(lostReason(r), null)
        }
      assert.deepEqual([...replied(), ...lines("orca orchestration send"), ...lines("launch")], [])
    })

  test("보낸 dispatch 를 Orca 가 이미 지웠어도 다른 worker 의 질문이면 답하지 않는다", async () => {
    state({ dispatches: worker("running"), gone: ["ctx_2"], inbox: [QUESTION] })
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 5, both(r))
    assert.deepEqual(replied(), [])
  })

  test("보낸 dispatch 의 조회가 실패해 다른 worker 인지 모르면 경고하고 답한다", async () => {
    for (const error of [undefined, { code: "runtime_unavailable", message: "offline" }]) {
      state({ dispatches: worker("running"), inbox: [QUESTION], show_error: error })
      const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /^경고: m_q 를 보낸 ctx_2 가 ctx_1 와 같은 worker 인지 확인하지 못해 그대로 답한다: .*worker-show 실패/m)
    }
    assert.deepEqual(replied(), ["m_q", "m_q"])
  })

  test("이어 띄운 기록에 읽을 수 없는 줄이 있어 다른 worker 인지 모르면 경고하고 답한다", async () => {
    store("dispatch-links.jsonl", '{"at":"2026-')
    state({ dispatches: { ...worker("running"), ctx_2: other() }, inbox: [QUESTION] })
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /^경고: m_q 를 보낸 ctx_2 가 ctx_1 와 같은 worker 인지 확인하지 못해 그대로 답한다: 이어 띄운 기록에 손상된 줄이 있어/m)
    assert.deepEqual(replied(), ["m_q"])
  })

  test("이 Run 의 메일함에 없고 다른 Run 에서 온 질문도 다른 worker 의 것이면 답하지 않는다", async () => {
    state({ dispatches: { ...worker("running"), ctx_2: other() }, mailboxes: { null: [{ ...QUESTION, run_id: "run_other" }] } })
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 5, both(r))
    assert.deepEqual(replied(), [])
  })

  test("결정 질문의 수락 답도 다른 worker 의 질문에는 보내지 않는다", async () => {
    state({ dispatches: { ...worker("running"), ctx_2: other() }, inbox: [QUESTION] })
    const r = await send("--body", DECISION_ACK, "--reply-to", "m_q", "--hold", DECISION_HOLD)
    assert.equal(r.code, 5, both(r))
    assert.deepEqual(replied(), [])
  })

  const link = (before: string, after: string) => ({ at: "2026-12-01T00:00:00Z", before, after })
  const retry = (dispatch: string, retry_of: string) => ({ dispatch, retry_of, task: `task_${dispatch}`, worktree: "/w/feat", run: "run_x", at: "2026-12-01T00:00:00Z" })
  for (const [label, links, history] of [
    ["질문한 dispatch 에서 이어 띄운 worker 에게 답한다", [link("ctx_2", "ctx_1")], []],
    ["앞 dispatch 를 적어도 이어 띄운 dispatch 의 질문에 답한다", [link("ctx_1", "ctx_2")], []],
    ["후속 지시로 이어진 dispatch 의 질문에 답한다", [], [retry("ctx_1", "ctx_2")]],
    ["두 기록에 나뉘어 이어진 dispatch 의 질문에 답한다", [link("ctx_m", "ctx_1")], [retry("ctx_m", "ctx_2")]],
    ["같은 dispatch 에서 따로 이어 띄운 dispatch 의 질문에 답한다", [link("ctx_0", "ctx_1"), link("ctx_0", "ctx_2")], []],
  ] as [string, (Json | string)[], Json[]][])
    test(`같은 worker 일 수 있으면 막지 않는다: ${label}`, async () => {
      store("dispatch-links.jsonl", ...links)
      store("launch-history.jsonl", ...history)
      state({ dispatches: { ...worker("running"), ctx_2: other() }, inbox: [QUESTION] })
      const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(replied(), ["m_q"])
    })

  test("기록이 없어도 Orca 에서 Task 나 터미널이 같으면 같은 worker 의 질문으로 보고 답한다", async () => {
    for (const same of [{ dispatch: { taskId: "task_1" } }, { worker: { agentTerminalHandle: "term_w" } }]) {
      const dispatches = { ...worker("running"), ctx_2: other(same) }
      dispatches.ctx_1.dispatch.taskId = "task_1"
      state({ dispatches, inbox: [QUESTION] })
      const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
    }
    assert.deepEqual(replied(), ["m_q", "m_q"])
  })

  const cut = (row: Json, end: string) => JSON.stringify(row).split(end)[0] + end
  const partial = { at: "2026-12-01T00:00:00Z", before: "ctx_2" }
  for (const [label, links, history, reason] of [
    ["질문한 dispatch 에서 이어진 연결 줄이 끊겼다", [cut(link("ctx_2", "ctx_1"), '"after":"ctx')], [], "이어 띄운 기록에 손상된 줄이 있어"],
    ["두 연결 가운데 뒤의 줄이 끊겼다", [link("ctx_2", "ctx_m"), cut(link("ctx_m", "ctx_1"), '"after":"ctx')], [], "이어 띄운 기록에 손상된 줄이 있어"],
    ["연결 줄에 새 dispatch 가 없다", [partial], [], "이어 띄운 기록에 손상된 줄이 있어"],
    ["띄우기 이력의 줄이 손상됐다", [], [cut(retry("ctx_1", "ctx_2"), '"retry_of":"ctx_2"')], "띄우기 이력에 손상된 줄이 있어"],
  ] as [string, (Json | string)[], (Json | string)[], string][])
    test(`기록이 손상돼 같은 worker 인지 모르면 경고하고 답한다: ${label}`, async () => {
      store("dispatch-links.jsonl", ...links)
      store("launch-history.jsonl", ...history)
      state({ dispatches: { ...worker("running"), ctx_2: other() }, inbox: [QUESTION] })
      const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, new RegExp(`^경고: m_q 를 보낸 ctx_2 가 ctx_1 와 같은 worker 인지 확인하지 못해 그대로 답한다: ${reason}`, "m"))
      assert.deepEqual(replied(), ["m_q"])
    })

  // 값은 dispatch 마다의 followUpOf 다
  for (const [label, follows, links] of [
    ["질문한 dispatch 가 이 dispatch 의 후속이다", { ctx_2: "ctx_1" }, []],
    ["이 dispatch 가 질문한 dispatch 의 후속이다", { ctx_1: "ctx_2" }, []],
    ["같은 dispatch 의 후속 둘이다", { ctx_1: "ctx_0", ctx_2: "ctx_0" }, []],
    ["두 단계로 이어졌다", { ctx_1: "ctx_m", ctx_m: "ctx_2" }, []],
    ["한쪽은 연결 기록에만 있다", { ctx_m: "ctx_2" }, [link("ctx_m", "ctx_1")]],
  ] as [string, Record<string, string>, Json[]][])
    test(`기록이 없어도 Orca 의 followUpOf 로 이어지면 같은 worker 의 질문으로 보고 답한다: ${label}`, async () => {
      store("dispatch-links.jsonl", ...links)
      const dispatches: Json = { ...worker("running"), ctx_2: other() }
      for (const [id, followUpOf] of Object.entries(follows)) {
        dispatches[id] ??= { dispatch: { id, status: "completed", runId: "run_x", taskId: `task_${id}` } }
        dispatches[id].dispatch.followUpOf = followUpOf
      }
      state({ dispatches, gone: ["ctx_0"], inbox: [QUESTION] })
      const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stderr, /경고/)
      assert.deepEqual(replied(), ["m_q"])
    })

  test("질문한 dispatch 를 Orca 가 지웠어도 이 dispatch 가 그 후속이면 답한다", async () => {
    const dispatches: Json = worker("running")
    dispatches.ctx_1.dispatch.followUpOf = "ctx_2"
    state({ dispatches, gone: ["ctx_2"], inbox: [QUESTION] })
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(replied(), ["m_q"])
  })

  test("온전한 기록과 followUpOf 가 다른 worker 로만 이어지면 답하지 않는다", async () => {
    store("dispatch-links.jsonl", link("ctx_0", "ctx_1"))
    store("launch-history.jsonl", retry("ctx_2", "ctx_9"))
    const dispatches: Json = { ...worker("running"), ctx_2: other({ dispatch: { followUpOf: "ctx_8" } }) }
    // 서로를 가리켜도 되풀이해 묻지 않는다
    dispatches.ctx_8 = { dispatch: { id: "ctx_8", status: "completed", followUpOf: "ctx_2" } }
    state({ dispatches, gone: ["ctx_0", "ctx_9"], inbox: [QUESTION] })
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 5, both(r))
    assert.match(r.stdout, /ctx_2 가 보낸 질문이라 답하지 않았다/)
    assert.deepEqual(replied(), [])
  })

  test("보낸 dispatch 를 확인하지 못했거나 질문이 아니면 그대로 답한다", async () => {
    for (const inbox of [[], [message("m_q", "term_2", "question")], [message("m_q", "dispatch:ctx_2", "status")]]) {
      state({ dispatches: { ...worker("running"), ctx_2: other() }, inbox })
      const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
    }
    stalled = { action: "inbox", error: { code: "runtime_unavailable", message: "fake" } }
    state({ dispatches: { ...worker("running"), ctx_2: other() }, inbox: [] })
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(replied(), ["m_q", "m_q", "m_q", "m_q"])
  })
})

describe("결정 질문의 수락 답", () => {
  const holds = () => {
    const directory = join(tmp, "machine", "worker-holds")
    return existsSync(directory) ? readdirSync(directory).map((file) => JSON.parse(readFileSync(join(directory, file), "utf8")).condition) : []
  }
  const ack = (...args: string[]) => send("--body", DECISION_ACK, "--reply-to", "m_q", ...args)
  const inThread = (id: string, to: string, body: string, thread = "m_q") => ({ ...message(id, "run:run_x"), thread_id: thread, to_handle: to, body })

  test("답이 없는 질문에 한 번 답하고 그 worker 를 사용자 답을 기다리는 것으로 적는다", async () => {
    // 질문 자신, 코디네이터에게 온 글, 받는 곳을 모르는 글, 다른 스레드의 답은 이 질문의 답이 아니다
    const inbox = [inThread("m_q", "dispatch:ctx_1", "결정: 형식"), inThread("m_1", "run:run_x", "덧붙인다"), inThread("m_2", "", "답"), inThread("m_3", "dispatch:ctx_1", "답", "m_other")]
    state({ dispatches: worker("running"), inbox })
    const r = await ack()
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca orchestration reply").length, 1)
    assert.match(lines("orca orchestration reply")[0], /--id m_q /)
    assert.deepEqual(holds(), [DECISION_HOLD])
    assert.equal((await ack("--hold", "배포 승인")).code, 0)
    assert.deepEqual(holds(), ["배포 승인"])
  })

  for (const [label, body, code] of [
    ["수락 답을 이미 보냈으면 0 으로", DECISION_ACK, 0],
    ["사용자 답을 이미 보냈으면 3 으로", "JSON 으로 한다", 3],
  ] as const)
    test(`${label} 끝내고 다시 보내지 않는다`, async () => {
      state({ dispatches: worker("running"), inbox: [inThread("m_a", "dispatch:ctx_1", body)] })
      const r = await ack()
      assert.equal(r.code, code, both(r))
      assert.deepEqual([lines("orca orchestration reply"), holds()], [[], []])
    })

  test("사용자 답이 dispatch 메일함이나 터미널 메일함 가운데 한 곳에만 있어도 수락 답을 보내지 않는다", async () => {
    for (const mailbox of ["dispatch:ctx_1", "term_w"]) {
      state({ dispatches: worker("running"), mailboxes: { [mailbox]: [inThread("m_a", mailbox, "JSON 으로 한다")] } })
      const r = await ack()
      assert.equal(r.code, 3, both(r))
    }
    assert.deepEqual(lines("orca orchestration reply"), [])
  })

  test("수락 답이 갔는지 모르면 Orca 오류에 거절 코드가 있어도 이미 답한 질문으로 닫지 않고 4 다", async () => {
    for (const code of ["dispatch_inactive", "answer_conflict"]) {
      state({ dispatches: worker("running"), inbox: [] })
      stalled = { action: "reply", error: { code, message: "The orchestration mutation may already have taken effect" } }
      const r = await ack()
      assert.equal(r.code, 4, both(r))
    }
  })

  test("그 사이 답이 달렸거나 dispatch 가 끝나 거절되면 3 이고, 다른 거절은 실패로 알린다", async () => {
    for (const refused of [{ answered: ["m_q"] }, { conflicts: ["m_q"] }, { inactive: ["m_q"] }]) {
      state({ dispatches: worker("running"), inbox: [], ...refused })
      const r = await ack()
      assert.equal(r.code, 3, both(r))
    }
    state({ dispatches: worker("running"), inbox: [] })
    stalled = { action: "reply", error: { code: "runtime_unavailable", message: "fake" } }
    assert.equal((await ack()).code, 5)
    assert.deepEqual(holds(), [])
  })

  test("끝난 dispatch 의 결정 질문에는 보내지 않고 3 이다", async () => {
    state({ dispatches: worker("completed"), terminals: [], inbox: [] })
    const r = await ack()
    assert.equal(r.code, 3, both(r))
    assert.deepEqual(lines("orca orchestration reply"), [])
  })
})

describe("보내기 전에 막는 것", () => {
  const moved = () => [...lines("orca orchestration reply"), ...lines("orca orchestration send"), ...lines("launch")]

  test("이 저장소의 메인인지 확인하지 못하면 worker 에게 보내지 않는다", async () => {
    state({ dispatches: worker("running") })
    const registered = await inProcess(() => (registerRun(tmp, "run_main", null), 0), { env, runner, cwd: tmp })
    assert.equal(registered.code, 0, registered.stderr)
    env.ORCA_TERMINAL_HANDLE = "term_other"
    stalled = { action: "run-current", error: { code: "runtime_unavailable", message: "fake" } }
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^MAIN-CALLER-UNKNOWN /m)
    assert.deepEqual(moved(), [])
  })

  test("메인인지는 부른 저장소가 아니라 worker 워크트리의 저장소에서 본다", async () => {
    env.ORCH_DIR = undefined
    const main = join(tmp, "main")
    mkdirSync(join(main, ".git"), { recursive: true })
    const registered = await inProcess(() => (registerRun(main, "run_main", null), 0), { env, runner, cwd: tmp })
    assert.equal(registered.code, 0, registered.stderr)
    env.ORCA_TERMINAL_HANDLE = "term_other"
    const codes: number[] = []
    for (const worktreeId of [`repo::${main}`, undefined]) {
      const dispatches = worker("running")
      dispatches.ctx_1.worker.worktreeId = worktreeId
      state({ dispatches, current_run: "run_other" })
      codes.push((await send("--body", "이어서 한다", "--no-reply")).code)
    }
    assert.deepEqual(codes, [1, 0])
    assert.equal(moved().length, 1)
  })

  test("PR 수정 요청은 PR 번호와 워크트리가 있는 활성 worker 가 아니면 보내지 않는다", async () => {
    const homeless = worker("running")
    delete homeless.ctx_1.worker.worktreeId
    for (const [dispatches, pr] of [
      [worker("running"), "x7"],
      [worker("completed"), "7"],
      [homeless, "7"],
    ] as const) {
      state({ dispatches })
      const r = await send("--body", "고친다", "--no-reply", "--fix-pr", pr)
      assert.equal(r.code, 2, both(r))
    }
    assert.deepEqual(moved(), [])
  })

  test("dispatch 를 주지 않으면 사용법 오류고 --help 는 보내지 않고 0 이다", async () => {
    state({ dispatches: worker("running") })
    const missing = await inProcess(() => cliMain(["--body", "x"]), { env, runner, cwd: tmp })
    assert.equal(missing.code, 2, missing.stderr)
    assert.equal((await send("--body", "x", "--help")).code, 0)
    assert.equal(logText(), "")
  })

  test("Orca 오류에 거절 코드가 들어 있어도 이미 반영됐을 수 있으면 다시 보내지 않는다", async () => {
    for (const [action, code] of [
      ["send", "consumer_fenced"],
      ["reply", "consumer_fenced"],
      ["reply", "stable_pane_required"],
      ["reply", "dispatch_inactive"],
      ["reply", "answer_conflict"],
    ]) {
      state({ dispatches: worker("running"), inbox: [message("m_q", "term_w", "question", 5), message("m_st", "term_w", "status", 3)] })
      stalled = { action, error: { code, message: "The orchestration mutation may already have taken effect" } }
      received = []
      const r = await send("--body", "답", ...(action === "send" ? ["--no-reply"] : []))
      assert.equal(r.code, 4, `${code} ${both(r)}`)
      assert.equal(received.filter((args) => args[1] === "send" || args[1] === "reply").length, 1, code)
    }
    assert.equal(existsSync(join(tmp, "machine", "questions-dismissed.json")), false)
  })

  test("메시지를 전달한 뒤 대기 기록을 쓰지 못하면 경고만 하고 전달됨 0 으로 끝난다", async () => {
    mkdirSync(join(tmp, "machine"))
    writeFileSync(join(tmp, "machine", "worker-holds"), "폴더가 아니다")
    for (const args of [
      ["--body", "CI 를 기다린다", "--no-reply", "--hold", "CI 통과"],
      ["--body", DECISION_ACK, "--reply-to", "m_q"],
    ]) {
      state({ dispatches: worker("running"), inbox: [] })
      const r = await send(...args)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^warning: 메시지는 전달했으나 대기 기록을 갱신하지 못했다/m)
    }
    assert.equal(moved().length, 2)
  })

  test("글을 넣거나 다시 띄우기 직전에 시한이 끝나면 보내지 않은 것이 확실하다고 알린다", async (t) => {
    const now = performance.now.bind(performance)
    // 마지막 조회 뒤에 시한이 지난다
    let last = ""
    t.mock.method(performance, "now", () => now() + (received.some((args) => args.slice(0, 2).join(" ") === last) ? 3_600_000 : 0))
    for (const [status, until, args] of [
      ["running", "terminal read", ["--body", "이어서 한다", "--no-reply"]],
      ["completed", "terminal list", ["--spec", join(tmp, "next.md")]],
    ] as const) {
      state({ dispatches: worker(status), terminals: [{ handle: "term_w" }] })
      received = []
      last = until
      const r = await sendTimed(...args)
      assert.deepEqual([r.code, r.unsent], [124, true], both(r))
    }
    assert.deepEqual(lines("launch"), [])
  })
})

describe("한도 화면과 선택 창", () => {
  const LIMITED = "■ You've hit your usage limit.\n› Ask Codex to do anything"
  const sent = () => [...lines("orca orchestration reply"), ...lines("orca orchestration send")]
  const ways: Array<[string, string[]]> = [
    ["질문의 답", ["--body", "그렇게 한다", "--reply-to", "m_q"]],
    ["새 지시", ["--body", "이어서 한다", "--no-reply"]],
    ["결정 수락 답", ["--body", DECISION_ACK, "--reply-to", "m_q"]],
    // Draft 전환이 먼저 돌면 저장소가 아닌 워크트리라 1 로 끝난다
    ["PR 수정 요청", ["--body", "고친다", "--fix-pr", "7"]],
  ]
  for (const [label, args] of ways) {
    test(`한도 증액 요청 창이 뜬 worker 에는 보내지 않고 6 과 다음에 할 일을 낸다: ${label}`, async () => {
      state({ dispatches: worker("running"), screen: CODEX_LIMIT_REQUEST.split("\n"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
      const r = await send(...args)
      assert.equal(r.code, 6, both(r))
      assert.match(r.stdout, /사용 한도 화면.*orch worker relaunch --dispatch ctx_1/)
      assert.deepEqual(sent(), [])
    })
  }

  test("한도 안내에서 멈춘 worker 에는 입력란이 비어 있어도 보내지 않는다", async () => {
    state({ dispatches: worker("running"), screen: LIMITED.split("\n") })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 6, both(r))
    assert.deepEqual(sent(), [])
  })

  test("끝난 dispatch 에 지시서 없이 보내면 한도 화면이어도 relaunch 대신 끝났다고 알린다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }], screen: LIMITED.split("\n") })
    const r = await send("--body", "이어서 한다")
    assert.equal(r.code, 3, both(r))
    assert.deepEqual(sent(), [])
  })

  test("살아 있는 worker 가 한도 화면이면 --spec 을 함께 줘도 그 터미널을 닫으라고 하지 않는다", async () => {
    state({ dispatches: worker("running"), screen: LIMITED.split("\n") })
    const r = await send("--body", "이어서 한다", "--spec", join(tmp, "next.md"))
    assert.equal(r.code, 6, both(r))
    assert.doesNotMatch(r.stdout, /terminal close/)
  })

  test("Orca 가 답한 터미널과 맡은 터미널이 다르면 답한 터미널의 화면을 본다", async () => {
    const dispatches = worker("running")
    dispatches.ctx_1.dispatch.assigneeHandle = "term_assigned"
    state({ dispatches, screen: LIMITED.split("\n") })
    assert.equal((await send("--body", "이어서 한다")).code, 6)
    assert.deepEqual(
      lines("orca terminal read").map((line) => line.split(" ")[4]),
      ["term_w"],
    )
  })

  test("터미널을 모르는 worker 는 다른 터미널의 화면을 읽지 않고 보낸다", async () => {
    const dispatches = worker("running")
    delete dispatches.ctx_1.worker.agentTerminalHandle
    state({ dispatches, screen: LIMITED.split("\n") })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca terminal read"), [])
  })

  test("resume 을 받지 않는 Grok worker 가 한도 화면이면 relaunch 와 창을 닫는 방법만 알린다", async () => {
    const dispatches = worker("running")
    dispatches.ctx_1.worker.startOptions = { launch: { effective: { agent: "grok", model: "grok-code" } } }
    state({ dispatches, screen: LIMITED.split("\n") })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 6, both(r))
    assert.match(r.stdout, /orch worker relaunch --dispatch ctx_1.*orca terminal read --terminal term_w --screen/)
    assert.doesNotMatch(r.stdout, /worker resume/)
  })

  test("Claude, Codex 와 에이전트를 모르는 worker 가 한도 화면이면 한도가 풀린 뒤 resume 으로 이어 가라고 알린다", async () => {
    for (const agent of ["claude", "codex", undefined]) {
      const dispatches = worker("running")
      dispatches.ctx_1.worker.startOptions = { agent }
      state({ dispatches, screen: LIMITED.split("\n") })
      const r = await send("--body", "이어서 한다", "--no-reply")
      assert.equal(r.code, 6, both(r))
      assert.match(r.stdout, /한도가 풀렸으면 orch worker resume --dispatch ctx_1 로 이어 간다/, String(agent))
    }
  })

  test("지나간 출력에만 한도 안내나 작업 중 표시가 있으면 지금 화면으로 판정한다", async () => {
    state({ dispatches: worker("running"), screen: CLAUDE_RECOVERED.split("\n"), scrollback: LIMITED.split("\n") })
    const active = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(active.code, 0, both(active))
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }], screen: ["› "], scrollback: ["✻ Cooking… (12s · esc to interrupt)"] })
    const ended = await send("--body", "이어서 한다")
    assert.equal(ended.code, 3, both(ended))
    assert.equal(sent().length, 1)
  })

  test("명령 승인 창이 뜬 worker 에는 보내지 않고 창을 닫은 뒤 다시 보내라고 알린다", async () => {
    state({ dispatches: worker("running"), screen: CODEX_APPROVAL.split("\n") })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 6, both(r))
    assert.match(r.stdout, /선택 창\(Would you like to run.*orca terminal read --terminal term_w --screen/)
    assert.deepEqual(sent(), [])
  })

  test("끝난 dispatch 의 터미널에 선택 창이 떠 있으면 후속 지시서도 보내지 않고 다시 띄우지 않는다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }], screen: CODEX_LIMIT_REQUEST.split("\n") })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 6, both(r))
    assert.deepEqual([...sent(), ...lines("launch")], [])
  })

  test("끝난 dispatch 가 한도 화면이면 거절될 relaunch, resume, continue 대신 터미널을 닫고 새로 띄우는 명령을 알린다", async () => {
    const dispatches = worker("completed")
    dispatches.ctx_1.worker.startOptions = { launch: { effective: { agent: "codex", model: "gpt-6.1-sol" } } }
    state({ dispatches, terminals: [{ handle: "term_w" }], screen: LIMITED.split("\n") })
    const spec = join(tmp, "next.md")
    const r = await send("--spec", spec)
    assert.equal(r.code, 6, both(r))
    assert.doesNotMatch(r.stdout, /worker (?:relaunch|resume|continue)/)
    assert.ok(r.stdout.includes("orca terminal close --terminal term_w"), r.stdout)
    assert.ok(r.stdout.includes(`orch worker launch --spec ${spec} --worktree /w/feat --limited-provider codex`), r.stdout)
    assert.deepEqual([...sent(), ...lines("launch")], [])
  })

  test("끝난 worker 의 한도 화면에서 안내하는 띄우기 명령은 그 제공자를 빼고, 모르는 값은 빈 옵션으로 적지 않는다", async () => {
    for (const [agent, worktreeId, tail] of [
      ["claude", "repo::/w/feat", "--worktree /w/feat --limited-provider claude 로"],
      ["grok", "repo::/w/feat", "--worktree /w/feat --limited-provider grok 로"],
      [undefined, undefined, "--worktree <워크트리> 로"],
    ]) {
      const dispatches = worker("completed")
      dispatches.ctx_1.worker = { ...dispatches.ctx_1.worker, worktreeId, startOptions: { agent } }
      state({ dispatches, terminals: [{ handle: "term_w" }], screen: LIMITED.split("\n") })
      const spec = join(tmp, "next.md")
      const r = await send("--spec", spec)
      assert.equal(r.code, 6, both(r))
      assert.ok(r.stdout.includes(`orch worker launch --spec ${spec} ${tail}`), r.stdout)
    }
  })

  test("끝난 dispatch 의 한도 터미널을 닫은 뒤 같은 명령을 다시 부르면 후속 지시서를 보낸다", async () => {
    state({ dispatches: worker("completed"), terminals: [], screen: LIMITED.split("\n"), read_fails: true, receipt: { delivery: "delivered", message: { id: "msg_sent" } } })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.equal(sent().length, 1)
  })

  test("한도에서 회복한 worker 와 답변에 한도 문구를 인용한 worker 에는 보낸다", async () => {
    for (const screen of [CODEX_RECOVERED, CLAUDE_RECOVERED, CODEX_LIMIT_QUOTED, CLAUDE_LIMIT_QUOTED]) {
      rmSync(log, { force: true })
      state({ dispatches: worker("running"), screen: screen.split("\n") })
      const r = await send("--body", "이어서 한다", "--no-reply")
      assert.equal(r.code, 0, both(r))
      assert.equal(sent().length, 1, screen)
    }
  })

  test("짧은 출력은 FAIL 한 줄이다", async () => {
    env.ORCH_OUTPUT = "short"
    state({ dispatches: worker("running"), screen: CODEX_LIMIT_REQUEST.split("\n") })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 6, both(r))
    assert.match(r.stdout, /^FAIL ctx_1 가 사용 한도 화면[^\n]*\n$/)
  })

  test("화면을 읽지 못하면 지금처럼 보낸다", async () => {
    state({ dispatches: worker("running"), screen: CODEX_LIMIT_REQUEST.split("\n"), read_fails: true })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.equal(sent().length, 1)
  })

  test("구조화 worker 는 화면을 읽지 않고 보낸다", async () => {
    const dispatches = worker("running")
    dispatches.ctx_1.worker.agentTerminalHandle = "structworker_1"
    state({ dispatches, screen: CODEX_LIMIT_REQUEST.split("\n") })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca terminal read"), [])
  })
})

describe("살아 있는 dispatch", () => {
  // 가짜 orca 를 실제 프로세스로 띄워 성공, 거절(종료 코드 5), 답장 경로의 인자와 출력 경계를 함께 본다
  test("본문에 rebase 가 있으면 기준 브랜치를 merge 하라고 경고하고 원문을 보낸다", async () => {
    state({ dispatches: worker("running") })
    const body = "develop 위로 REBASE 해"
    const result = await send("--body", body, "--no-reply")
    assert.equal(result.code, 0, both(result))
    assert.match(result.stderr, /공통 지시서.*merge/)
    assert.ok(lines("orca orchestration send")[0]?.includes(`--body ${body}`), logText())
  })

  test("본문 파일에 리베이스가 있으면 경고하고 다른 지시에는 경고하지 않는다", async () => {
    state({ dispatches: worker("running") })
    const file = join(tmp, "body.txt")
    writeFileSync(file, "develop 위로 리베이스해\n")
    const warned = await send("--body-file", file, "--no-reply")
    assert.equal(warned.code, 0, both(warned))
    assert.match(warned.stderr, /공통 지시서.*merge/)
    assert.ok(lines("orca orchestration send")[0]?.includes("--body develop 위로 리베이스해"), logText())

    const clean = await send("--body", "develop 을 merge 해", "--no-reply")
    assert.equal(clean.code, 0, both(clean))
    assert.doesNotMatch(clean.stderr, /공통 지시서.*merge/)
  })

  test("대기 메시지가 전달되면 조건을 남기고 다음 지시가 전달되면 대기를 푼다", async () => {
    const directory = join(tmp, "machine", "worker-holds")
    state({ dispatches: worker("running") })
    const hold = await send("--no-reply", "--body", "CI를 기다린다", "--hold", " CI 통과 ")
    assert.equal(hold.code, 0, both(hold))
    const [file] = readdirSync(directory)
    const record = join(directory, file)
    assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), { condition: "CI 통과" })

    state({ dispatches: worker("running"), send_error: true })
    assert.equal((await send("--no-reply", "--body", "계속한다")).code, 5)
    assert.ok(existsSync(record))

    state({ dispatches: worker("running"), inbox: [message("q_only", "term_w", "question")] })
    const resume = await send("--reply-to", "q_only", "--body", "계속한다")
    assert.equal(resume.code, 0, both(resume))
    assert.equal(existsSync(record), false)
  })

  test("빈 대기 조건과 끝난 worker 의 대기 요청은 전송 전에 거절한다", async () => {
    state({ dispatches: worker("completed") })
    assert.equal((await send("--body", "기다린다", "--hold", " ")).code, 2)
    assert.equal((await send("--body", "기다린다", "--hold", "CI 통과")).code, 2)
    assert.deepEqual(lines("orca orchestration send"), [])
    assert.deepEqual(lines("orca orchestration reply"), [])
  })

  for (const type of ["question", "escalation"]) {
    test(`--reply-to 를 빠뜨리고 미답변 ${type} 이 하나면 원래 질문 ID 를 안내한다`, async () => {
      state({ dispatches: worker("dispatched"), inbox: [message("q_only", "term_w", type, 2)] })
      const r = await send("--body", "답")
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /warning: .*--reply-to.*q_only/)
      assert.match(r.stdout, /orch worker send --dispatch ctx_1 --reply-to q_only/)
      assert.match(r.stdout, /--no-reply/)
      assert.match(lines("orca orchestration reply")[0], /--id q_only /)
    })

    test(`요청문대로 ${type} 스레드에 답하면 보드의 미답변에서 빠진다`, async () => {
      const question = { ...message("q_only", "term_w", type), run_id: "run_x", to_handle: "run:run_x", thread_id: "q_only" }
      state({ dispatches: worker("dispatched"), inbox: [question] })
      const pending = (messages: Json[]) => parseQuestions(JSON.stringify({ messages }), "run_x")
      assert.equal(pending([question]).length, 1)
      const r = await send("--body", "답", "--reply-to", question.id)
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stdout, /warning:/)
      const args = lines("orca orchestration reply")[0].split(" ")
      const answer = { id: "msg_new", type: "reply", run_id: "run_x", from_handle: args[args.indexOf("--from") + 1], to_handle: "dispatch:ctx_1", thread_id: args[args.indexOf("--id") + 1] }
      assert.deepEqual(pending([question, answer]), [])
    })
  }

  test("미답변이 여러 개면 하나로 추정하는 경고를 내지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("q1", "term_w", "question", 1), message("q2", "term_w", "escalation", 2)] })
    const r = await send("--body", "답")
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /warning:/)
  })

  for (const id of ["msg_stop_auto", "msg_chaterr_auto"]) {
    test(`자동 알림 ${id} 만 있으면 질문 ID 경고를 내지 않는다`, async () => {
      state({ dispatches: worker("dispatched"), inbox: [message(id, "term_w", "escalation")] })
      const r = await send("--body", "확인")
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stdout, /warning:/)
    })
  }

  test("다른 dispatch 의 질문과 자동 알림은 단일 질문 경고의 수에 넣지 않는다", async () => {
    state({
      dispatches: worker("dispatched"),
      inbox: [
        { ...message("q_other", "dispatch:ctx_other", "question"), payload: { dispatchId: "ctx_other" } },
        { ...message("q_only", "term_w", "escalation", 2), subject: "Worker stopped without reporting" },
        message("msg_stop_auto", "term_w", "escalation", 3),
        message("msg_chaterr_auto", "term_w", "escalation", 4),
      ],
    })
    env.ORCH_OUTPUT = "short"
    const r = await send("--body", "답")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^NOTE .*--reply-to.*q_only/m)
    assert.equal(r.stdout.split("\n").filter((line) => line.startsWith("NOTE ")).length, 1)
  })

  test("모든 제공자의 worker 에게 보내는 본문 끝에 할 일, 완료 조건, 대기 표시 줄을 붙인다", async () => {
    const turn = TURN
    // 가짜 orca 의 기록은 인자를 공백으로 이어 적으므로 본문의 줄바꿈이 기록에도 그대로 남는다
    for (const agent of ["codex", "claude"]) {
      rmSync(log, { force: true })
      const dispatches = worker("dispatched")
      dispatches.ctx_1.worker.startOptions = { launch: { effective: { agent, model: "m", effort: "medium" } } }
      state({ dispatches })
      const r = await send("--body", "테스트를 고친다", "--no-reply")
      assert.equal(r.code, 0, both(r))
      assert.ok(rawLog().includes(`--body 테스트를 고친다\n\n${turn} `), `${agent}\n${rawLog()}`)
      // 제목은 본문 첫 줄 그대로다
      assert.match(lines("orca orchestration send")[0], /--subject 테스트를 고친다 /, agent)
    }
    // 질문에 답할 때도 붙인다. 이미 붙은 본문에는 다시 붙이지 않는다
    const dispatches = worker("dispatched")
    dispatches.ctx_1.worker.startOptions = { agent: "claude" }
    state({ dispatches, inbox: [message("q_only", "term_w", "question", 2)] })
    rmSync(log, { force: true })
    const r = await send("--body", `답\n\n${turn}`, "--reply-to", "q_only")
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration reply")[0], /--id q_only /)
    assert.equal(rawLog().split(turn).length - 1, 1, rawLog())
  })

  test("본문과 --spec 을 함께 주면 본문만 보내고 무시한 옵션을 알린다", async () => {
    state({ dispatches: worker("dispatched") })
    const r = await send("--body", "답", "--spec", join(tmp, "없는-지시서.md"), "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /note: 살아 있는 dispatch 에는 본문만 보낸다.*--spec.*무시했다/)
    assert.match(lines("orca orchestration send")[0], /--body 답/)
    assert.deepEqual(lines("launch"), [])
  })
  test("status 에 밀린 질문은 Run 질문 조회로 찾고 전역 inbox 는 읽지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("status", "term_w", "status", 20)], questions: [{ ...message("q", "term_w", "question", 2), payload: { dispatchId: "ctx_1" } }] })
    const r = await send("--body", "답")
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration reply")[0], /--id q /)
    assert.ok(
      lines("orca orchestration inbox").every((line) => line.includes("--terminal")),
      logText(),
    )
  })

  test("최신 질문에 답했으면 앞선 재전송 질문에 다시 답하지 않는다", async () => {
    const old = message("old", "term_w", "question", 2)
    const latest = message("latest", "term_w", "question", 4)
    const answer = { ...message("answer", "run:run_x", "status", 5), thread_id: "latest" }
    state({ dispatches: worker("dispatched"), inbox: [old, latest, answer, message("progress", "term_w", "status", 10)] })
    const r = await send("--body", "계속 진행")
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration reply")[0], /--id progress /)
    assert.doesNotMatch(r.stdout, /warning:/)
  })

  test("질문 뒤에 status 가 와도 최신 미답변 질문에 답한다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("old", "term_w", "question", 2), message("latest", "term_w", "question", 4), message("progress", "term_w", "status", 10)] })
    const r = await send("--body", "권장안으로 한다")
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration reply")[0], /--id latest /)
    assert.match(r.stdout, /replied: latest/)
  })

  test("--no-reply 는 열린 질문이 있어도 새 메시지로 보내고 질문을 건드리지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("q", "term_w", "question", 3)] })
    const r = await send("--body", "별도 진행 지시", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca orchestration reply").length, 0)
    assert.doesNotMatch(r.stdout, /warning:/)
    assert.equal(lines("orca orchestration send").length, 1)
  })

  test("--no-reply 와 --reply-to 를 함께 주면 보내기 전에 멈춘다", async () => {
    const r = await send("--body", "x", "--no-reply", "--reply-to", "q")
    assert.equal(r.code, 2, both(r))
    assert.equal(logText(), "")
  })

  test("구조화 worker 는 답만 달고 nudge-worker 를 부르지 않는다", async () => {
    const dispatches = worker("dispatched")
    dispatches.ctx_1.worker = { agentTerminalHandle: "structworker_1", worktreeId: "repo::/w/feat", startOptions: { mode: { mode: "structured" } } }
    state({ dispatches, inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
    const r = await send("--body", "그렇게 한다")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_q --body 그렇게 한다 --run run_x --from run:run_x"])
    assert.match(r.stdout, /^delivered: Orca 가 msg_new 로 깨운다/m)
    assert.deepEqual(lines("nudge"), [])
  })

  test("handle 이 structworker_ 면 실행 방식이 없어도 구조화 worker 로 본다", async () => {
    const dispatches = worker("dispatched")
    dispatches.ctx_1.worker = { agentTerminalHandle: "structworker_2", worktreeId: "repo::/w/feat" }
    state({ dispatches, inbox: [] })
    const r = await send("--body", "이어 간다", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^delivered: /m)
    assert.deepEqual(lines("nudge"), [])
  })

  test("그 worker 의 마지막 메시지에 reply 하고 깨운다", async () => {
    const inbox = [
      message("m_hb", "term_w", "heartbeat", 9),
      message("m_q", "dispatch:ctx_1", "question", 5),
      message("m_st", "term_w", "status", 3),
      message("m_other", "term_x", "status", 8),
      message("m_coord", "run:run_x", "status", 7),
    ]
    state({ dispatches: worker("dispatched"), inbox })
    const r = await send("--body", "그렇게 한다")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_q --body 그렇게 한다 --run run_x --from run:run_x"])
    assert.deepEqual(lines("nudge"), [])
  })

  test("이미 답한 question 으로 거부되면 다음 후보에 답한다", async () => {
    const inbox = [message("m_q", "dispatch:ctx_1", "question", 5), message("m_st", "term_w", "status", 3)]
    state({ dispatches: worker("dispatched"), inbox, answered: ["m_q"] })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /skipped: m_q/)
    assert.deepEqual(
      lines("orca orchestration reply").map((line) => line.split(" ").slice(3, 5).join(" ")),
      ["--id m_q", "--id m_st"],
    )
    assert.deepEqual(lines("nudge"), [])
  })

  test("이미 답한 question 은 닫은 질문으로 적어 루프가 다시 알리지 않게 한다", async () => {
    const inbox = [message("m_q", "dispatch:ctx_1", "question", 5), message("m_st", "term_w", "status", 3)]
    state({ dispatches: worker("dispatched"), inbox, answered: ["m_q"] })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^closed: m_q 는 answer_conflict 로 답할 수 없어 닫은 질문으로 적었다/m)
    assert.deepEqual(JSON.parse(readFileSync(join(tmp, "machine", "questions-dismissed.json"), "utf8")), { m_q: "answer_conflict" })
  })

  test("답이 보이는 question 은 시도하지 않는다", async () => {
    const answer = { ...message("m_ans", "run:run_x", "status", 6), thread_id: "m_q" }
    const question = { ...message("m_q", "dispatch:ctx_1", "question", 5), thread_id: "m_q" }
    state({ dispatches: worker("dispatched"), inbox: [question, answer, message("m_st", "term_w", "status", 3)] })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_st --body x --run run_x --from run:run_x"])
  })

  test("두 번째 후보도 거부되면 더 reply 하지 않고 새 메시지로 보내 깨운다", async () => {
    const inbox = [message("m_a", "term_w", "question", 5), message("m_b", "term_w", "question", 4), message("m_c", "term_w", "question", 3)]
    state({ dispatches: worker("dispatched"), inbox, answered: ["m_a", "m_b"] })
    const r = await send("--body", "후속 지시\n둘째 줄")
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca orchestration reply").length, 2)
    // 본문의 줄바꿈 때문에 기록이 두 줄로 나뉜다. 제목은 첫 줄이다
    assert.deepEqual(lines("orca orchestration send"), ["orca orchestration send --run run_x --to dispatch:ctx_1 --subject 후속 지시 --body 후속 지시"])
    assert.match(r.stdout, /^sent: 후보가 모두 이미 답한 question 이라 reply 대신 dispatch:ctx_1 에 새 메시지로 보냈다 \(msg_sent\)$/m)
    assert.deepEqual(lines("nudge"), [])
  })

  test("--reply-to 로 준 질문이 이미 답했으면 새 메시지로 보낸다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [], answered: ["m_done"] })
    const r = await send("--body", "x", "--reply-to", "m_done")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^sent: .*dispatch:ctx_1 에 새 메시지로 보냈다 \(msg_sent\)$/m)
    assert.deepEqual(lines("nudge"), [])
  })

  test("--reply-to 와 --body-file 을 쓰고 nudge-worker 를 부르지 않고 끝난다", async () => {
    state({ dispatches: worker("dispatched") })
    env.FAKE_EXIT = "4"
    const body = join(tmp, "body.txt")
    writeFileSync(body, "파일 본문\n")
    const r = await send("--body-file", body, "--reply-to", "m_given")
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("orca orchestration reply")[0].includes("--id m_given --body 파일 본문"), logText())
  })

  test("- 로 시작하는 --body 도 본문으로 보낸다", async () => {
    state({ dispatches: worker("dispatched") })
    const r = await send("--body", "- 첫 항목", "--reply-to", "m_given")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_given --body=- 첫 항목 --run run_x --from run:run_x"])
  })

  test("worker 가 보낸 메시지가 없으면 reply 없이 새 메시지로 보내고 깨운다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [] })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), [])
    assert.deepEqual(lines("orca orchestration send"), ["orca orchestration send --run run_x --to dispatch:ctx_1 --subject x --body x --from run:run_x"])
    assert.match(r.stdout, /^sent: 보낸 메시지가 없어 reply 대신 dispatch:ctx_1 에 새 메시지로 보냈다 \(msg_sent\)$/m)
    assert.deepEqual(lines("nudge"), [])
  })

  test("새 메시지의 --from run:<run> 이 consumer_fenced 면 --from 없이 다시 보낸다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [], fenced: true })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration send"), [
      "orca orchestration send --run run_x --to dispatch:ctx_1 --subject x --body x --from run:run_x",
      "orca orchestration send --run run_x --to dispatch:ctx_1 --subject x --body x",
    ])
    assert.match(r.stdout, /^retry: .*consumer_fenced/m)
  })

  test("영수증의 메시지 id 가 어느 칸에 있어도 보낸 것으로 보고, 하나도 없으면 깨우지 못했다고 5 로 알린다", async () => {
    for (const [receipt, code] of [
      [{ messageId: "msg_a" }, 0],
      [{ id: "msg_b" }, 0],
      [{ message: {} }, 5],
    ] as const) {
      state({ dispatches: worker("dispatched"), receipt })
      const r = await send("--body", "x", "--no-reply")
      assert.equal(r.code, code, both(r))
      assert.equal(/^delivered: /m.test(r.stdout), code === 0)
    }
  })

  test("첫 줄이 빈 본문의 제목은 기본 제목이다", async () => {
    state({ dispatches: worker("dispatched") })
    assert.equal((await send("--body", "\n둘째 줄", "--no-reply")).code, 0)
    assert.match(lines("orca orchestration send")[0], /--subject 코디네이터 후속 지시 /)
  })

  test("답할 후보가 있으면 새 메시지를 보내지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_st", "term_w")] })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration send"), [])
    assert.match(r.stdout, /^replied: m_st 에 답했다/m)
  })

  test("아직 시작하는 중인 dispatch 도 끝난 것으로 보지 않고 보낸다", async () => {
    state({ dispatches: worker("pending"), terminals: [{ handle: "term_w" }] })
    const r = await send("--body", "이어서 한다", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^delivered: /m)
  })

  test("첫 줄이 길면 제목은 120자까지만 쓰고 본문은 자르지 않는다", async () => {
    const body = "🙂".repeat(121)
    const titleOf = () => readOrcaArgs(received.filter((args) => args[1] === "send").at(-1)!).flags
    state({ dispatches: worker("dispatched") })
    assert.equal((await send("--body", `  ${body}`, "--no-reply")).code, 0)
    assert.equal(titleOf().get("subject"), "🙂".repeat(120))
    assert.ok(titleOf().get("body")!.includes(body))
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "term_w", "question")], no_pane: true })
    assert.equal((await send("--body", `  ${body}`)).code, 0)
    assert.equal(titleOf().get("subject"), `answer: ${"🙂".repeat(120)}`)
  })

  test("답할 수 없는 질문을 닫은 질문으로 적지 못해도 worker 에게 새 메시지로 보낸다", async () => {
    mkdirSync(join(tmp, "machine", "questions-dismissed.json"), { recursive: true })
    state({ dispatches: worker("dispatched"), inbox: [], answered: ["m_done"] })
    const r = await send("--body", "x", "--reply-to", "m_done")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /m_done 를 닫은 질문으로 적지 못했다/)
    assert.equal(lines("orca orchestration send").length, 1)
  })

  test("--spec 만 주면 보낼 글이 없어 2 다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_st", "term_w")] })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /아직 살아 있어/)
    assert.deepEqual(lines("orca orchestration reply"), [])
    assert.deepEqual(lines("launch"), [])
  })
})

describe("끝난 dispatch", () => {
  test("--reply-to 로 준 메시지에 --from run:<run> 으로 답하고 깨우지 않고 0 이다", async () => {
    state({ dispatches: worker("succeeded"), terminals: [{ handle: "term_w" }] })
    const r = await send("--body", "이렇게 한다", "--reply-to", "m_esc")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_esc --body 이렇게 한다 --run run_x --from run:run_x"])
    assert.match(r.stdout, /^replied: m_esc 에 답했다 \(msg_new\)\. 끝난 dispatch 라 깨우지 않았다/m)
    assert.deepEqual(lines("nudge"), [])
    assert.deepEqual(lines("launch"), [])
  })

  test("--reply-to 가 없으면 미답변 question 과 escalation 중 마지막에 답한다", async () => {
    const inbox = [message("m_hb", "term_w", "heartbeat", 9), message("m_q", "dispatch:ctx_1", "question", 5), message("m_esc", "term_w", "escalation", 7), message("m_st", "term_w", "status", 8)]
    state({ dispatches: worker("succeeded"), terminals: [], inbox })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_esc --body x --run run_x --from run:run_x"])
  })

  test("--no-reply 면 미답변 질문이 있어도 그 질문에 답하지 않는다", async () => {
    state({ dispatches: worker("completed"), terminals: [], inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
    const r = await send("--body", "x", "--no-reply")
    assert.equal(r.code, 3, both(r))
    assert.deepEqual(lines("orca orchestration reply"), [])
  })

  test("보낼 글 없이 --spec 만 주면 남은 질문에 빈 답을 달지 않고, 본문 파일이 비었으면 아무것도 보내지 않는다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }], inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    assert.deepEqual(lines("orca orchestration reply"), [])
    rmSync(log)
    writeFileSync(join(tmp, "empty.md"), "\n")
    assert.equal((await send("--body-file", join(tmp, "empty.md"))).code, 2)
    assert.deepEqual([...lines("orca orchestration reply"), ...lines("orca orchestration send"), ...lines("launch")], [])
  })

  test("--reply-to 와 --spec 을 주면 답을 단 뒤 이어 띄운다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
    const r = await send("--body", "답", "--reply-to", "m_esc", "--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca orchestration reply").length, 1)
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --follows ctx_1 -- --terminal term_w`])
    assert.doesNotMatch(r.stdout, /note:/)
  })

  test("답할 메시지도 --spec 도 없으면 3 이다", async () => {
    const answer = { ...message("m_ans", "run:run_x", "status", 6), thread_id: "m_q" }
    const question = { ...message("m_q", "dispatch:ctx_1", "question", 5), thread_id: "m_q" }
    state({ dispatches: worker("completed"), terminals: [], inbox: [question, answer, message("m_st", "term_w", "status", 3)] })
    const r = await send("--body", "x")
    assert.equal(r.code, 3, both(r))
    assert.match(r.stdout, /^ended:/m)
    assert.deepEqual(lines("orca orchestration reply"), [])
  })

  test("reply 가 dispatch_inactive 로 거절되면 닫은 질문으로 적고 답할 곳이 없는 것으로 다룬다", async () => {
    state({ dispatches: worker("completed"), terminals: [], inbox: [message("m_old", "dispatch:ctx_1", "question", 5)], inactive: ["m_old"] })
    const r = await send("--body", "정리한다")
    assert.equal(r.code, 3, both(r))
    assert.match(r.stdout, /^closed: m_old 는 dispatch_inactive 로 답할 수 없어 닫은 질문으로 적었다/m)
    assert.match(r.stdout, /^ended:/m)
    assert.deepEqual(JSON.parse(readFileSync(join(tmp, "machine", "questions-dismissed.json"), "utf8")), { m_old: "dispatch_inactive" })
  })

  test("이 답을 unanswered() 가 답으로 세어 그 메시지를 뺀다", async () => {
    state({ dispatches: worker("succeeded"), terminals: [] })
    await send("--body", "x", "--reply-to", "m_esc")
    const sent = lines("orca orchestration reply")[0].split(" ")
    const from = sent[sent.indexOf("--from") + 1]
    const escalation = { id: "m_esc", run_id: "run_x", type: "escalation", from_handle: "term_w", to_handle: "run:run_x", thread_id: "m_esc" }
    const answer = { id: "msg_new", run_id: "run_x", type: "reply", from_handle: from, to_handle: "dispatch:ctx_1", thread_id: "m_esc" }
    assert.deepEqual(
      unanswered([escalation], "run_x").map((m) => m.id),
      ["m_esc"],
    )
    assert.deepEqual(unanswered([escalation, answer], "run_x"), [])
  })

  test("--from run:<run> 이 consumer_fenced 로 거부되면 --from 없이 한 번 다시 보낸다", async () => {
    state({ dispatches: worker("succeeded"), terminals: [], fenced: true })
    const r = await send("--body", "x", "--reply-to", "m_esc")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_esc --body x --run run_x --from run:run_x", "orca orchestration reply --id m_esc --body x --run run_x"])
    assert.match(r.stdout, /^retry: .*consumer_fenced/m)
    assert.match(r.stdout, /^replied: m_esc 에 답했다 \(msg_new\)/m)
  })

  test("터미널이 남았어도 --spec 이 없으면 3 으로 --spec 을 요구한다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
    const r = await send("--body", "x")
    assert.equal(r.code, 3, both(r))
    assert.match(r.stdout, /--spec/)
    assert.deepEqual(lines("orca orchestration reply"), [])
    assert.deepEqual(lines("launch"), [])
  })

  test("아직 일하는 터미널도 입력하지 않고 Orca 메시지로 보낸다", async () => {
    state({ dispatches: worker("succeeded"), terminals: [{ handle: "term_w" }], screen: ["• Working (1s)"], send_rejected: false })
    const r = await send("--body", "main 을 합쳐라")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /띄우기 기록에 남지 않는다/)
    assert.equal(lines("orca orchestration send").length, 1)
    assert.deepEqual(lines("nudge"), [])
    assert.deepEqual(lines("orca terminal send"), [])
    assert.deepEqual(lines("launch"), [])
  })

  test("남은 터미널에 후속 지시서로 이어 띄운다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
    const r = await send("--body", "x", "--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --follows ctx_1 -- --terminal term_w`])
    assert.match(r.stdout, /--body 가 가지 않는다/)
  })

  test("이어 맡기기의 까닭은 다시 띄우는 길에도 launch-worker 로 넘긴다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
    const r = await send("--spec", join(tmp, "next.md"), "--origin", "returned")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --origin returned --continued-from ctx_1 -- --terminal term_w`])
  })

  test("--spec 만 주면 본문 없이 이어 띄우고 note 를 내지 않는다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --follows ctx_1 -- --terminal term_w`])
    assert.doesNotMatch(r.stdout, /note:/)
  })

  test("--body 도 --spec 도 없으면 사용법 오류다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
    assert.equal((await send()).code, 2)
  })

  test("worker 칸에 터미널이 없으면 dispatch 가 맡긴 터미널을 이어 쓰고 옆에 새 worker 를 띄우지 않는다", async () => {
    const dispatches = worker("completed")
    delete dispatches.ctx_1.worker.agentTerminalHandle
    dispatches.ctx_1.dispatch.assigneeHandle = "term_a"
    state({ dispatches, terminals: [{ handle: "term_a" }] })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --follows ctx_1 -- --terminal term_a`])
  })

  test("워크트리를 모르면 다른 폴더에 띄우지 않고 1 이다", async () => {
    const dispatches = worker("completed")
    delete dispatches.ctx_1.worker.worktreeId
    state({ dispatches, terminals: [{ handle: "term_w" }] })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /워크트리를 몰라/)
    assert.deepEqual(lines("launch"), [])
  })

  test("터미널이 닫혔으면 처음 띄운 에이전트와 모델로, 준 옵션은 그 값으로 새로 띄운다", async () => {
    const dispatches = worker("completed")
    dispatches.ctx_1.worker = { ...dispatches.ctx_1.worker, worktreeId: "/w/plain", startOptions: { agent: "claude", launch: { effective: { model: "first-model" } } } }
    state({ dispatches, terminals: [] })
    const r = await send("--spec", join(tmp, "next.md"), "--effort", "low", "--not-main", "직접 한다")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/plain --run run_x --follows ctx_1 --not-main 직접 한다 -- --agent claude --model first-model --effort low`])
  })

  test("Run 과 실행 설정을 모르면 빈 값을 옵션으로 넘기지 않고 새로 띄운다", async () => {
    const dispatches = worker("completed")
    delete dispatches.ctx_1.dispatch.runId
    state({ dispatches, terminals: [] })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/feat --follows ctx_1 --`])
  })

  test("터미널도 없으면 새로 띄우라고 안내하고 3 이다", async () => {
    state({ dispatches: worker("failed"), terminals: [{ handle: "term_other" }] })
    const r = await send("--body", "x")
    assert.equal(r.code, 3, both(r))
    assert.ok(r.stdout.includes(`${LAUNCH_HINT} --spec <지시서> --worktree /w/feat 로 새로 띄운다`), r.stdout)
    assert.deepEqual(lines("launch"), [])
  })

  test("터미널이 많아도 목록 뒤쪽의 살아 있는 터미널을 찾아 이어 쓴다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_other" }, { handle: "term_w" }], terminals_default: 1 })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("launch"), [`launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --follows ctx_1 -- --terminal term_w`])
  })

  test("잘린 터미널 목록에 없다고 터미널이 닫힌 것으로 보지 않고 5 로 멈춘다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_other" }, { handle: "term_w" }], terminals_max: 1 })
    for (const args of [
      ["--spec", join(tmp, "next.md")],
      ["--body", "x"],
    ]) {
      const r = await send(...args)
      assert.equal(r.code, 5, both(r))
      assert.match(r.stdout, /터미널 목록이 잘렸/)
      assert.doesNotMatch(r.stdout, /터미널도 없다/)
    }
    assert.deepEqual(lines("launch"), [])
  })

  test("상태가 없는 dispatch 는 옛 명령처럼 (None) 으로 보인다", async () => {
    const dispatches = worker("completed")
    delete dispatches.ctx_1.dispatch.status
    state({ dispatches, terminals: [] })
    const r = await send("--body", "x")
    assert.equal(r.code, 3, both(r))
    assert.match(r.stdout, /^ended: ctx_1 가 끝났고\(None\) 터미널도 없다/m)
  })
})

describe("코디네이터 터미널의 pane 신원이 없을 때", () => {
  const STATUS = "orca orchestration send --run run_x --type status --thread-id m_q --to dispatch:ctx_1 --subject"

  test("question 에는 같은 스레드에 status answer 로 보내고 알린 뒤 깨운다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)], no_pane: true })
    const r = await send("--body", "그렇게 한다")
    assert.equal(r.code, 0, both(r))
    // plain reply 도 거부돼야 status 로 바꾼다
    assert.equal(lines("orca orchestration reply").length, 2)
    assert.deepEqual(lines(STATUS), [`${STATUS} answer: 그렇게 한다 --body 그렇게 한다 --from run:run_x`])
    assert.match(r.stdout, /^fallback: reply 가 stable_pane_required 로 거부돼 m_q 스레드에 status answer 로 보냈다 \(msg_sent\)$/m)
    assert.deepEqual(lines("nudge"), [])
  })

  test("--run 과 --from 을 뺀 plain reply 가 받아들여지면 status 로 바꾸지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)], no_pane_scoped: true })
    const r = await send("--body", "그렇게 한다")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_q --body 그렇게 한다 --run run_x --from run:run_x", "orca orchestration reply --id m_q --body 그렇게 한다"])
    assert.deepEqual(lines("orca orchestration send"), [])
    assert.match(r.stdout, /^retry: reply 가 stable_pane_required 로 거부돼 --run 과 --from 없이 다시 보냈다$/m)
    assert.match(r.stdout, /^replied: m_q 에 답했다 \(msg_new\)$/m)
    assert.deepEqual(lines("nudge"), [])
  })

  test("Orca 가 코드 없이 pane 신원이 없다는 글로만 거절해도 질문에 status 로 답한다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
    stalled = { action: "reply", error: { code: "invalid_state", message: "The coordinator terminal has no stable pane identity" } }
    const r = await send("--body", "답")
    assert.equal(r.code, 0, both(r))
    assert.equal(lines(STATUS).length, 1)
  })

  test("메일함에서 밀려난 질문도 그 Run 의 질문 조회로 찾아 status 로 답한다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [], questions: [message("m_q", "dispatch:ctx_1", "question", 5)], no_pane: true })
    const r = await send("--body", "답", "--reply-to", "m_q")
    assert.equal(r.code, 0, both(r))
    assert.equal(lines(STATUS).length, 1)
  })

  test("여러 줄 본문은 첫 줄만 제목에 쓰고 본문은 그대로 보낸다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)], no_pane: true })
    const r = await send("--body", "첫째 줄\n둘째 줄")
    assert.equal(r.code, 0, both(r))
    // 본문의 줄바꿈 때문에 기록이 두 줄로 나뉜다
    assert.deepEqual(lines(STATUS), [`${STATUS} answer: 첫째 줄 --body 첫째 줄`])
    assert.ok(logText().includes("둘째 줄 --from run:run_x"), logText())
  })

  test("question 이 아닌 메시지에는 전환하지 않고 5 로 실패한다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_st", "term_w", "status", 3)], no_pane: true })
    const r = await send("--body", "x")
    assert.equal(r.code, 5, both(r))
    assert.match(r.stdout, /stable_pane_required/)
    assert.deepEqual(lines("orca orchestration send"), [])
    assert.deepEqual(lines("nudge"), [])
  })

  test("다른 질문이 있어도 --reply-to 로 준 메시지가 질문이 아니면 전환하지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "term_w", "question", 5), message("m_st", "term_w", "status", 3)], no_pane: true })
    const r = await send("--body", "x", "--reply-to", "m_st")
    assert.equal(r.code, 5, both(r))
    assert.deepEqual(lines("orca orchestration send"), [])
  })

  test("Run 을 모르는 dispatch 의 질문에는 한 번만 답하고 Run 없는 status 로 바꾼다", async () => {
    const dispatches = worker("dispatched")
    delete dispatches.ctx_1.dispatch.runId
    state({ dispatches, inbox: [message("m_q", "dispatch:ctx_1", "question", 5)], no_pane: true })
    const r = await send("--body", "답")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_q --body 답"])
    assert.deepEqual(lines("orca orchestration check"), [], "빈 Run 으로 메시지를 찾지 않는다")
    assert.deepEqual(lines("orca orchestration send"), ["orca orchestration send --type status --thread-id m_q --to dispatch:ctx_1 --subject answer: 답 --body 답"])
  })

  test("plain reply 가 이미 답한 질문으로 거절되면 같은 스레드에 답을 하나 더 보내지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)], no_pane_scoped: true, answered: ["m_q"] })
    const r = await send("--body", "답", "--reply-to", "m_q")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^skipped: m_q /m)
    assert.deepEqual(lines(STATUS), [])
  })

  test("--reply-to 가 inbox 에 없으면 종류를 몰라 전환하지 않는다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [], no_pane: true })
    const r = await send("--body", "x", "--reply-to", "m_gone")
    assert.equal(r.code, 5, both(r))
    assert.deepEqual(lines("orca orchestration send"), [])
  })

  test("끝난 dispatch 의 question 에도 status answer 로 보내고 깨우지 않는다", async () => {
    state({ dispatches: worker("completed"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)], no_pane: true })
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines(STATUS), [`${STATUS} answer: 그렇게 한다 --body 그렇게 한다 --from run:run_x`])
    assert.match(r.stdout, /^fallback: /m)
    assert.match(r.stdout, /끝난 dispatch 라 깨우지 않았다/)
    assert.deepEqual(lines("nudge"), [])
  })

  test("보낸 status 가 unanswered() 에서 그 질문을 답한 것으로 세어진다", async () => {
    const question = { id: "m_q", type: "question", run_id: "run_x", to_handle: "run:run_x", from_handle: "dispatch:ctx_1", thread_id: "m_q" }
    // send 가 만드는 메시지의 꼴: 스레드가 그 질문이고 받는 곳이 worker 의 dispatch 다
    const answer = { id: "msg_sent", type: "status", run_id: "run_x", to_handle: "dispatch:ctx_1", from_handle: "run:run_x", thread_id: "m_q" }
    assert.deepEqual(
      unanswered([question], "run_x").map((m) => m.id),
      ["m_q"],
    )
    assert.deepEqual(unanswered([question, answer], "run_x"), [])
  })
})

describe("Orca 후속 일과 기록", () => {
  const sent = () => lines("orca orchestration send")
  // 이어 띄운 기록의 `<앞 dispatch> <새 dispatch>`
  const linked = () =>
    readFileSync(join(tmp, "orch/state/dispatch-links.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { before: string; after: string })
      .map(({ before, after }) => `${before} ${after}`)
  function follow(delivery = "follow_up", extra: Json = {}): void {
    state({
      dispatches: {
        ...worker("completed"),
        ctx_new: {
          dispatch: { id: "ctx_new", status: "dispatched" },
          worker: {
            agentTerminalHandle: "term_new",
            startOptions: { launch: { effective: { agent: "codex", model: "gpt-6.1-sol", effort: "medium" } } },
          },
        },
      },
      terminals: [],
      receipt: { delivery, dispatchId: "ctx_new", taskId: "task_new" },
      ...extra,
    })
  }

  function freshFollowUp(change: (state: Json) => void = () => {}): void {
    follow("started_fresh")
    const st = readState()
    st.dispatches.ctx_1.dispatch.taskId = "task_1"
    Object.assign(st.dispatches.ctx_new.dispatch, { runId: "run_x", taskId: "task_new", followUpOf: "ctx_1" })
    st.dispatches.ctx_new.worker.worktreeId = st.dispatches.ctx_1.worker.worktreeId
    change(st)
    state(st)
  }

  test("새로 시작한 후속 작업의 배정과 지시서를 확인해 띄우기 기록을 남긴다", async () => {
    freshFollowUp()
    const source = join(tmp, "next.md")
    const result = await send("--spec", source)
    assert.equal(result.code, 0, both(result))
    assert.match(result.stdout, /^FOLLOW-UP ctx_1 ctx_new task_new$/m)
    const record = JSON.parse(readFileSync(join(tmp, "orch/state/launched-workers/ctx_new.json"), "utf8"))
    assert.equal(record.run, "run_x")
    assert.equal(record.spec, source)
    assert.equal(record.worktree, "/w/feat")
    assert.equal(record.terminal, "term_new")
    assert.deepEqual(linked(), ["ctx_1 ctx_new"])
    assert.equal(sent().length, 1)
    assert.deepEqual(lines("launch"), [])
  })

  test("새로 시작한 후속 작업이 Task 목록의 둘째 페이지에 있어도 기록한다", async () => {
    freshFollowUp((st) => (st.follow_cursor = true))
    const result = await send("--spec", join(tmp, "next.md"))
    assert.equal(result.code, 0, both(result))
    assert.deepEqual(linked(), ["ctx_1 ctx_new"])
    assert.equal(sent().length, 1)
  })

  test("첫 페이지에서 시작한 후속 작업을 찾으면 뒤 페이지가 실패해도 기록한다", async () => {
    freshFollowUp((st) => (st.follow_later_fails = true))
    const result = await send("--spec", join(tmp, "next.md"))
    assert.equal(result.code, 0, both(result))
    assert.deepEqual(linked(), ["ctx_1 ctx_new"])
    assert.equal(lines("orca orchestration task-list").length, 1)
    assert.equal(sent().length, 1)
  })

  for (const [reason, change] of [
    ["작업을 찾기 전 목록 조회가 실패하면", (st: Json) => Object.assign(st, { follow_cursor: true, follow_later_fails: true })],
    ["배정 조회에 실패하면", (st: Json) => delete st.dispatches.ctx_new],
    ["다른 배정을 조회하면", (st: Json) => (st.dispatches.ctx_new.dispatch.id = "ctx_other")],
    ["다른 작업에 속하면", (st: Json) => (st.dispatches.ctx_new.dispatch.taskId = "task_other")],
    ["다른 Run에 속하면", (st: Json) => (st.dispatches.ctx_new.dispatch.runId = "run_other")],
    ["다른 배정의 후속이면", (st: Json) => (st.dispatches.ctx_new.dispatch.followUpOf = "ctx_other")],
    ["워크트리가 다르면", (st: Json) => (st.dispatches.ctx_new.worker.worktreeId = "repo::/w/other")],
    ["작업 목록에 없으면", (st: Json) => (st.follow_tasks = [])],
    ["작업의 지시가 다르면", (st: Json) => (st.follow_tasks = [{ id: "task_new", run_id: "run_x", spec: "다른 지시" }])],
  ] as const) {
    test(`새로 시작한 후속 작업이 ${reason} 기록하거나 다시 보내지 않는다`, async () => {
      freshFollowUp(change)
      const result = await send("--spec", join(tmp, "next.md"))
      assert.equal(result.code, 5, both(result))
      assert.match(result.stdout, /중복 전송하지 말고/)
      assert.equal(existsSync(join(tmp, "orch/state/launched-workers/ctx_new.json")), false)
      assert.equal(existsSync(join(tmp, "orch/state/dispatch-links.jsonl")), false)
      assert.equal(sent().length, 1)
      assert.deepEqual(lines("launch"), [])
    })
  }

  test("이어 맡기기의 까닭(--origin)을 영구 이력에 남기고 지시서 없는 --origin 은 사용법 오류다", async () => {
    follow()
    const prior = join(tmp, "orch/state/launched-workers/ctx_1.json")
    mkdirSync(dirname(prior), { recursive: true })
    writeFileSync(prior, JSON.stringify({ dispatch: "ctx_1", worktree: "/w/feat", work_id: "first-assignment" }))
    const r = await send("--spec", join(tmp, "next.md"), "--origin", "returned")
    assert.equal(r.code, 0, both(r))
    const history = JSON.parse(readFileSync(join(tmp, "orch/state/launch-history.jsonl"), "utf8"))
    assert.equal(history.origin, "returned")
    assert.equal(history.work_id, "first-assignment")
    // 멈춘 worker 를 이어 맡기는 까닭도 받는다
    const stopped = await send("--spec", join(tmp, "next.md"), "--origin", "stopped")
    assert.equal(stopped.code, 0, both(stopped))
    const rows = readFileSync(join(tmp, "orch/state/launch-history.jsonl"), "utf8").trim().split("\n")
    assert.deepEqual(
      rows.map((line) => JSON.parse(line).origin),
      ["returned", "stopped"],
    )
    assert.equal((await send("--body", "x", "--origin", "returned")).code, 2)
    assert.equal((await send("--spec", join(tmp, "next.md"), "--origin", "other")).code, 2)
  })

  for (const agent of ["claude", "codex", "grok"])
    test(`${agent} 후속 지시서는 저장소가 정리되지 않았어도 처음 받은 공통 지시서를 가리키고 원본 경로를 남긴다`, async () => {
      follow()
      const st = readState()
      st.dispatches.ctx_1.worker.worktreeId = `repo::${tmp}`
      st.dispatches.ctx_1.worker.startOptions = { launch: { effective: { agent, model: "m", effort: "medium" } } }
      state(st)
      const common = join(tmp, ".orch", "worker-specs", "spec-common.md")
      mkdirSync(dirname(common), { recursive: true })
      writeFileSync(common, "처음 받은 문서")
      writeFileSync(join(tmp, "spec-common.md"), "정리하지 않은 사본")
      const spec = join(tmp, "next.md")
      const r = await send("--spec", spec)
      assert.equal(r.code, 0, both(r))
      const sent = lines("orca orchestration send")[0]
      assert.match(sent, /지시서 .*\/\.orch\/worker-specs\/[^ ]+\.md 를 끝까지 읽고/)
      assert.ok(sent.includes(`공통 지시서는 ${common} 이다`), sent)
      assert.ok(sent.includes(`원본 지시서 경로(정리용): ${JSON.stringify(spec)}`), sent)
      assert.equal(readFileSync(common, "utf8"), "처음 받은 문서")
    })

  // 처음 받은 공통 지시서가 남아 있지 않은 워크트리로 이어 보낸다
  function withoutReceived(common: string): string {
    follow()
    const worktree = join(tmp, "wt")
    mkdirSync(worktree)
    const st = readState()
    st.dispatches.ctx_1.worker.worktreeId = `repo::${worktree}`
    state(st)
    writeFileSync(join(tmp, "spec-common.md"), common)
    return worktree
  }

  test("처음 받은 공통 지시서가 없으면 저장소의 것을 워크트리에 만들어 가리킨다", async () => {
    const worktree = withoutReceived(`${ownMark()}\n`)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    const common = /공통 지시서는 (\S+) 이다/.exec(lines("orca orchestration send")[0])?.[1] ?? ""
    assert.ok(common.startsWith(`${worktree}/`), lines("orca orchestration send")[0])
    assert.ok(existsSync(common))
  })

  test("처음 받은 공통 지시서가 없고 저장소에서도 만들지 못하면 보내지 않는다", async () => {
    withoutReceived("")
    rmSync(join(tmp, "spec-common.md"))
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /후속 지시서를 준비하지 못해 보내지 않았다: 공통 지시서: /)
    assert.deepEqual([...lines("orca orchestration send"), ...lines("launch")], [])
  })

  test("후속 지시는 dispatch 의 Run 으로 보내고, 파일을 둘 곳은 프론트매터 지시서에만 덧붙인다", async () => {
    const spec = join(tmp, "next.md")
    follow()
    assert.equal((await send("--spec", spec)).code, 0)
    const [plain] = lines("orca orchestration send")
    assert.match(plain, /^orca orchestration send --run run_x --to dispatch:ctx_1 /)
    assert.doesNotMatch(plain, /파일 경로 안내|null| $/)
    rmSync(log)
    follow()
    writeFileSync(spec, workSpec("feat/next", null))
    assert.equal((await send("--spec", spec)).code, 0)
    assert.match(lines("orca orchestration send")[0], /파일 경로 안내\. 일회성 파일은/)
  })

  test("dispatch 의 Run 을 모르면 빈 --run 을 붙이지 않는다", async () => {
    follow()
    const st = readState()
    delete st.dispatches.ctx_1.dispatch.runId
    state(st)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration send")[0], /^orca orchestration send --to dispatch:ctx_1 /)
  })

  test("함수로 부를 때 --spec= 꼴의 상대 경로도 cwd 옵션의 폴더에서 읽는다", async () => {
    follow()
    const r = await sendCalledIn(tmp, false, "--spec=next.md")
    assert.equal(r.code, 0, both(r))
  })

  test("보내는 동안 시한이 지나면 응답을 받았어도 시한 초과로 알린다", async (t) => {
    follow()
    const real = performance.now.bind(performance)
    t.mock.method(performance, "now", () => real() + (received.some((args) => args[1] === "send") ? 3_600_000 : 0))
    const r = await sendTimed("--spec", join(tmp, "next.md"))
    assert.deepEqual([r.code, r.timedOut, r.unsent], [124, true, undefined], both(r))
  })

  test("함수로 부른 보내기가 뜻밖의 오류로 끝나면 시한 초과가 아니라 1 이고, 부른 쪽의 우회 영수증을 되돌린다", async () => {
    follow()
    const seen: unknown[] = []
    for (const receipt of [undefined, "부른 쪽 값"]) {
      await inProcess(
        () =>
          faked(async () => {
            const r = await sendToWorker(["--dispatch", "ctx_1", "--body", "x"], { timeoutMs: 60_000 })
            seen.push([r.code, r.timedOut, process.env[RECEIPT_ENV], /^send-to-worker: Error: 뜻밖의 오류\n +at /m.test(r.stderr)])
            return 0
          }),
        {
          env: { ...env, [RECEIPT_ENV]: receipt },
          runner: () => {
            process.env[RECEIPT_ENV] = "보내는 동안 바뀐 값"
            throw new Error("뜻밖의 오류")
          },
          cwd: tmp,
        },
      )
    }
    assert.deepEqual(seen, [
      [1, false, undefined, true],
      [1, false, "부른 쪽 값", true],
    ])
  })

  test("명령으로 부른 보내기가 뜻밖의 오류로 끝나면 이유를 적고 1 이다", async () => {
    const failing = () => {
      throw new Error("뜻밖의 오류")
    }
    const r = await inProcess(() => faked(() => cliMain(["--dispatch", "ctx_1", "--body", "x"])), { env, runner: failing, cwd: tmp })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /^send-to-worker: Error: 뜻밖의 오류\n +at /m)
  })

  test("후속 지시서와 함께 복사할 자료의 옆 폴더가 worker 쪽에 없으면 경로를 알리고 보낸다", async () => {
    follow()
    const worktree = join(tmp, "wt")
    mkdirSync(join(worktree, ".orch", "worker-specs"), { recursive: true })
    writeFileSync(join(worktree, ".orch", "worker-specs", "spec-common.md"), "처음 받은 문서")
    const st = readState()
    st.dispatches.ctx_1.worker.worktreeId = `repo::${worktree}`
    state(st)
    mkdirSync(join(tmp, "eval"))
    writeFileSync(join(tmp, "eval", "a.json"), "{}")
    writeFileSync(join(tmp, "report.md"), "결과는 `eval/a.json` 이다.\n")
    const spec = join(tmp, "next.md")
    writeFileSync(spec, `${readFileSync(spec, "utf8")}\n조사: \`${join(tmp, "report.md")}\`\n`)
    const r = await send("--spec", spec)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: next\.md:\d+: `report\.md` 옆의 `eval\/` 는 worker 쪽 사본 옆에 없다/)
    assert.equal(lines("orca orchestration send").length, 1)
  })

  for (const delivery of ["follow_up", "reopened"]) {
    test(`${delivery} 는 새 터미널과 Task 를 기록하고 launch 를 부르지 않는다`, async () => {
      follow(delivery)
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 0, both(r))
      assert.equal(r.stdout.trim(), "FOLLOW-UP ctx_1 ctx_new task_new")
      const record = JSON.parse(readFileSync(join(tmp, "orch/state/launched-workers/ctx_new.json"), "utf8"))
      assert.equal(record.terminal, "term_new")
      assert.equal(record.task, "task_new")
      assert.equal(record.worktree, "/w/feat")
      assert.equal(record.spec, join(tmp, "next.md"))
      const history = JSON.parse(readFileSync(join(tmp, "orch/state/launch-history.jsonl"), "utf8"))
      assert.equal(history.dispatch, record.dispatch)
      assert.equal(history.retry_of, "ctx_1")
      assert.equal(history.row, "impl-explore")
      const sent = lines("orca orchestration send")[0]
      assert.ok(sent.includes("--subject 후속 작업 --body 지시서 " + join(tmp, "next.md")))
      assert.ok(sent.includes(" 를 끝까지 읽고 수행한다. 로컬 검증을 허락했다. 못 읽으면 escalation 으로 알린다."))
      assert.deepEqual(lines("launch"), [])
      assert.deepEqual(lines("orca terminal close"), [])
      // 보드에 줄이 없어도 앞 dispatch 에 잇는다
      assert.deepEqual(linked(), ["ctx_1 ctx_new"])
    })
  }

  test("같은 worker 의 후속 지시서는 옛 모델·effort·비교 항목을 그대로 이어 간다", async () => {
    follow()
    const actual = { agent: "claude", model: "claude-sonnet-5-5", effort: "high" }
    const st = readState()
    st.dispatches.ctx_1.worker.startOptions = { launch: { effective: actual } }
    st.dispatches.ctx_new.worker.startOptions.launch.effective = actual
    state(st)
    writeFileSync(join(tmp, "next.md"), "# 후속 작업\n허락: 로컬 검증.\nworker 선택: `claude` `claude-sonnet-5-5` effort `high`. 행: impl-planned. 비교: sol. 이유: 기존 작업을 이어 간다.\n")
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /FOLLOW-UP ctx_1 ctx_new task_new/)
    const record = JSON.parse(readFileSync(join(tmp, "orch/state/launched-workers/ctx_new.json"), "utf8"))
    assert.deepEqual(record.effective, actual)
    assert.deepEqual(lines("launch"), [])
  })

  describe("클라우드 표시를 단 지시서", () => {
    const spec = () => join(tmp, "next.md")
    const main = () => join(tmp, "main")
    // 준비와 확인도 보내기와 같은 가짜로 저장소를 찾는다
    const inRepo = <T>(action: () => T): T => withRun((argv, opts = {}) => runner(argv, opts, () => ({ code: 127, stdout: "", stderr: "", timedOut: false })), action)
    beforeEach(() => {
      follow()
      const st = readState()
      st.dispatches.ctx_1.worker.worktreeId = `repo::${main()}`
      state(st)
      env.ORCH_DIR = undefined
      mkdirSync(join(main(), ".git"), { recursive: true })
      mkdirSync(join(main(), ".orch"), { recursive: true })
      writeFileSync(join(main(), ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
      writeFileSync(join(tmp, "spec-common.md"), `${ownMark()}\n\n# 공통\n`)
    })

    lockTest("클라우드 시작을 기다리던 지시서를 맥의 worker 에게 보내면 그 대기 항목만 빼 두 곳에서 돌지 않는다", async () => {
      const cloud = { key: null, issue: null }
      await inRepo(() => editLaunchWaits(main(), (rows) => void rows.push(waitRow("w", main(), { spec: spec(), cloud }), waitRow("other", main(), { cloud }))))
      const r = await send("--spec", spec())
      assert.equal(r.code, 0, both(r))
      const left = inRepo(() => launchWaits(main()))
      assert.deepEqual(
        left.map((row) => row.id),
        ["other"],
      )
      assert.ok(left[0].cloud, "다른 지시서의 표시는 그대로다")
    })

    lockTest("클라우드에서 이미 도는 지시서는 보내지도 다시 띄우지도 않고 거절한다", async () => {
      inRepo(() => editCloudRecords(main(), (rows) => void rows.push(cloudRow("x", main(), { spec: spec(), state: "running" }))))
      const r = await send("--spec", spec())
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /거부: 같은 지시서가 클라우드에서 도는 중이다/)
      assert.deepEqual([lines("orca orchestration send"), lines("launch")], [[], []])
      inRepo(() => editCloudRecords(main(), (rows) => void rows.splice(0)))
      const again = await send("--spec", spec())
      assert.equal(again.code, 0, `거절한 뒤 이어 띄우기 잠금이 남지 않는다: ${both(again)}`)
    })

    lockTest("클라우드 기록을 읽지 못하면 없다고 보지 않고 보내지 않는다", async () => {
      inRepo(() => editCloudRecords(main(), (rows) => void rows.push(cloudRow("x", main()))))
      writeFileSync(join(main(), ".orch/state/cloud-sessions.json"), "{")
      const r = await send("--spec", spec())
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /클라우드에서 도는 작업인지 확인하지 못해 보내지 않았다/)
      assert.deepEqual(lines("orca orchestration send"), [])
    })
  })

  test("--note 는 후속 지시 줄 끝에 붙고 지시서 없이는 쓰지 못한다", async () => {
    follow()
    const r = await send("--spec", join(tmp, "next.md"), "--note", "PR #7 이 아직 열려 있다. 머지될 때까지 맡는다.")
    assert.equal(r.code, 0, both(r))
    assert.equal(r.stdout.trim(), "FOLLOW-UP ctx_1 ctx_new task_new")
    assert.ok(lines("orca orchestration send")[0].includes("못 읽으면 escalation 으로 알린다. PR #7 이 아직 열려 있다. 머지될 때까지 맡는다."))
    const alone = await send("--body", "x", "--note", "PR #7")
    assert.equal(alone.code, 2, both(alone))
    assert.match(alone.stderr, /--note 는 --spec 과 함께 준다/)
  })

  test("새 worker 의 resource.terminalHandle 도 읽는다", async () => {
    follow()
    const st = readState()
    st.dispatches.ctx_new = { dispatch: {}, worker: {}, resource: { terminalHandle: "term_resource" } }
    state(st)
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    const record = JSON.parse(readFileSync(join(tmp, "orch/state/launched-workers/ctx_new.json"), "utf8"))
    assert.equal(record.terminal, "term_resource")
  })

  test("지시서 선택과 달라도 새 dispatch 의 실제 설정을 기록한다", async () => {
    follow()
    const st = readState()
    const actual = { agent: "claude", model: "actual-model", effort: "high" }
    st.dispatches.ctx_new.worker.startOptions.launch.effective = actual
    state(st)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /note: 지시서의 worker 선택과 실제 실행 설정이 달라/)
    const record = JSON.parse(readFileSync(join(tmp, "orch/state/launched-workers/ctx_new.json"), "utf8"))
    const history = JSON.parse(readFileSync(join(tmp, "orch/state/launch-history.jsonl"), "utf8"))
    for (const saved of [record, history]) {
      assert.deepEqual(saved.effective, actual)
      for (const key of ["agent", "model", "effort"]) assert.equal(saved[key], actual[key as keyof typeof actual])
    }
  })

  test("새 설정을 읽지 못하면 앞 기록의 실제 설정을 물려받는다", async () => {
    follow()
    const st = readState()
    delete st.dispatches.ctx_new
    st.dispatches.ctx_1.worker.startOptions = { launch: { requested: { agent: "codex", model: "requested-model" } } }
    state(st)
    const dir = join(tmp, "orch/state/launched-workers")
    mkdirSync(dir, { recursive: true })
    const actual = { agent: "claude", model: "inherited-model", effort: "low" }
    writeFileSync(join(dir, "ctx_1.json"), JSON.stringify({ dispatch: "ctx_1", worktree: "/w/feat", effective: actual }))
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    const record = JSON.parse(readFileSync(join(dir, "ctx_new.json"), "utf8"))
    assert.deepEqual(record.effective, actual)
    assert.equal(record.terminal, null)
  })

  const recorded = (root = join(tmp, "orch"), dispatch = "ctx_new") => JSON.parse(readFileSync(join(root, "state/launched-workers", `${dispatch}.json`), "utf8"))
  const priorRecord = (values: Json) => {
    const dir = join(tmp, "orch/state/launched-workers")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "ctx_1.json"), JSON.stringify({ dispatch: "ctx_1", worktree: "/w/feat", ...values }))
  }

  test("실행 설정은 옛 기록의 바깥 칸에서도 물려받고, 새 dispatch 의 빈 값으로 덮지 않는다", async () => {
    follow()
    const st = readState()
    st.dispatches.ctx_new.worker.startOptions.launch.effective = { model: "new-model", effort: "" }
    state(st)
    priorRecord({ agent: "claude", model: "old-model", effort: "low" })
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    assert.deepEqual(recorded().effective, { agent: "claude", model: "new-model", effort: "low" })
  })

  test("새 dispatch 와 앞 기록에 실행 설정이 없으면 앞 dispatch 가 돌던 설정을 기록한다", async () => {
    follow()
    const st = readState()
    const prior = { agent: "claude", model: "prior-model", effort: "low" }
    st.dispatches.ctx_1.worker.startOptions = { launch: { effective: prior } }
    delete st.dispatches.ctx_new.worker.startOptions
    state(st)
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    assert.deepEqual(recorded().effective, prior)
  })

  test("후속 기록은 앞 worker 의 메인 표지와 우회 이유를 물려받고, 이번에 준 이유가 있으면 그것을 적는다", async () => {
    const main_guard = { version: 1, main: "run_main", caller_repo: "/w/a", target_repo: "/w/b" }
    for (const [args, reason] of [
      [[], "앞 이유"],
      [["--not-main", "새 이유"], "새 이유"],
    ] as const) {
      follow()
      priorRecord({ main_guard, not_main: "앞 이유" })
      assert.equal((await send("--spec", join(tmp, "next.md"), ...args)).code, 0)
      assert.deepEqual([recorded().main_guard, recorded().not_main, recorded().run], [main_guard, reason, "run_x"])
    }
  })

  test("브랜치를 적지 않은 구현 지시서의 기록에 앞 worker 의 브랜치를 적지 않고, 제목이 없으면 기본 제목으로 보낸다", async () => {
    follow()
    priorRecord({ branch: "feat/old" })
    const spec = join(tmp, "next.md")
    writeFileSync(spec, readFileSync(spec, "utf8").replace("# 후속 작업\n", "").replace("브랜치: `feat/next`\n", ""))
    assert.equal((await send("--spec", spec)).code, 0)
    assert.equal(recorded().branch, null)
    assert.match(sent()[0], /--subject 코디네이터 후속 지시 /)
  })

  test("후속 기록은 worker 워크트리의 저장소에, 워크트리를 모르면 부른 저장소에 남긴다", async () => {
    env.ORCH_DIR = undefined
    const main = join(tmp, "main")
    mkdirSync(join(main, ".git"), { recursive: true })
    for (const [worktreeId, root] of [
      [`repo::${main}`, main],
      [undefined, tmp],
    ] as const) {
      follow()
      const st = readState()
      st.dispatches.ctx_1.worker.worktreeId = worktreeId
      state(st)
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 0, both(r))
      const roots = [main, tmp].filter((dir) => existsSync(join(dir, ".orch/state/launched-workers/ctx_new.json")))
      assert.ok(roots.includes(root), `${root} 에 기록이 없다: ${roots}`)
      if (worktreeId) assert.deepEqual(roots, [main])
    }
  })

  test("새 worker 를 조회했지만 터미널이 없으면 빈 값으로, worker 안의 resource 에 있으면 그 값으로 기록한다", async () => {
    for (const [resource, terminal] of [
      [undefined, null],
      [{ terminalHandle: "term_inner" }, "term_inner"],
    ] as const) {
      follow()
      const st = readState()
      st.dispatches.ctx_new = { dispatch: {}, worker: { resource } }
      state(st)
      assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
      assert.equal(recorded().terminal, terminal)
    }
  })

  test("실제 설정을 모르면 지시서 선택을 실제 값으로 적지 않는다", async () => {
    follow()
    const st = readState()
    delete st.dispatches.ctx_new.worker.startOptions
    state(st)
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    const record = JSON.parse(readFileSync(join(tmp, "orch/state/launched-workers/ctx_new.json"), "utf8"))
    assert.deepEqual(record.effective, { agent: null, model: null, effort: null })
  })

  for (const id of ["next", "old-id"])
    test(`후속 지시서가 가리키는 자동 단계는 새 dispatch 로 기록한다(지시서의 항목 id ${id})`, async () => {
      follow()
      const st = readState()
      st.dispatches.ctx_1.worker.worktreeId = `repo::${tmp}`
      state(st)
      const board = join(tmp, ".orch/board.json")
      mkdirSync(dirname(board), { recursive: true })
      writeFileSync(board, JSON.stringify({ items: [{ id: "next", absorbed: ["old-id"], status: "doing", details: ["2. [auto] 다음 (계획: docs/p)"] }] }))
      const spec = join(tmp, "next.md")
      writeFileSync(spec, `자동 진행 단계: 2\n보드 항목 id: ${id}\n` + readFileSync(spec, "utf8"))
      const r = await send("--spec", spec)
      assert.equal(r.code, 0, both(r))
      const rows = readFileSync(join(tmp, "orch/state/step-launches.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      assert.equal(rows[0].dispatch, "ctx_new")
      assert.equal(rows[0].item, "next")
      assert.equal(rows[0].step, "2. [auto] 다음 (계획: docs/p)")
      assert.equal(rows[0].branch, "feat/next")
    })

  test("자동 진행 단계의 항목 id가 없으면 후속 일을 보내기 전에 거절한다", async () => {
    follow()
    const spec = join(tmp, "next.md")
    writeFileSync(spec, "자동 진행 단계: 2\n" + readFileSync(spec, "utf8"))
    const r = await send("--spec", spec)
    assert.notEqual(r.code, 0)
    assert.match(both(r), /보드 항목 id/)
    assert.deepEqual(lines("orca orchestration send"), [])
  })

  test("후속 지시서의 항목 id 를 붙일 보드가 없으면 전달은 두고 BOARD-MISS 로 알린다", async () => {
    follow()
    const st = readState()
    st.dispatches.ctx_1.worker.worktreeId = `repo::${tmp}`
    state(st)
    const spec = join(tmp, "next.md")
    writeFileSync(spec, readFileSync(spec, "utf8") + "보드 항목 id: next\n")
    const r = await send("--spec", spec)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /^BOARD-MISS next \S+board\.json: /m)
  })

  for (const broken of ["", "board", "hook"]) {
    test(`후속 일도 보드와 worker-launched 를 갱신하며 실패가 전달을 취소하지 않는다: ${broken || "정상"}`, async () => {
      follow()
      const st = readState()
      st.dispatches.ctx_1.worker.worktreeId = `repo::${tmp}`
      state(st)
      const board = join(tmp, ".orch/board.json")
      mkdirSync(dirname(board), { recursive: true })
      writeFileSync(board, broken === "board" ? "invalid" : JSON.stringify({ items: [{ id: "next", title: "기존 제목", status: "doing", worktree: "old", branch: "old", progress: "0/1" }] }))
      const spec = join(tmp, "next.md")
      writeFileSync(spec, readFileSync(spec, "utf8") + "보드 항목 id: next\n")
      const hook = join(tmp, "orch/hooks/worker-launched.ts")
      mkdirSync(dirname(hook), { recursive: true })
      const captured = join(tmp, "event.json")
      // 핸들러 파일은 훅을 찾게 두고, 실행은 같은 일(받은 이벤트를 적고 끝나기)을 하는 함수가 한다
      writeFileSync(hook, "")
      hookFake = async (argv, opts) => {
        assert.equal(argv.at(-1), hook)
        writeFileSync(captured, opts.input)
        return { code: broken === "hook" ? 1 : 0, stdout: "", stderr: "" }
      }
      const r = await send("--spec", spec)
      assert.equal(r.code, 0, both(r))
      const event = JSON.parse(readFileSync(captured, "utf8"))
      assert.equal(event.event, "worker-launched")
      assert.equal(event.worker.dispatch, "ctx_new")
      assert.equal(event.worker.task, "task_new")
      assert.equal(event.worker.terminal, "term_new")
      assert.equal(event.worker.worktree, tmp)
      assert.equal(event.worker.spec, spec)
      assert.equal(event.model, "gpt-6.1-sol")
      assert.equal(event.run, "run_x")
      if (broken === "board") assert.match(r.stderr, /보드를 갱신하지 못했다/)
      else {
        assert.equal(r.stderr, "", both(r))
        const item = JSON.parse(readFileSync(board, "utf8")).items[0]
        assert.equal(item.worktree, tmp.split("/").at(-1))
        assert.equal(item.branch, "feat/next")
        assert.equal(item.title, "기존 제목")
      }
      if (broken === "hook") assert.match(r.stdout, /HOOK-FAIL worker-launched 1/)
      assert.deepEqual(lines("launch"), [])
    })
  }

  test("새 터미널 조회가 실패해도 앞 터미널을 쓰지 않고 빈 값과 경고로 기록한다", async () => {
    follow()
    const st = readState()
    delete st.dispatches.ctx_new
    state(st)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /터미널을 읽지 못해 빈 값/)
    const record = JSON.parse(readFileSync(join(tmp, "orch/state/launched-workers/ctx_new.json"), "utf8"))
    assert.equal(record.terminal, null)
    assert.deepEqual(lines("launch"), [])
  })

  test("허락이나 worker 선택이 잘못되면 reply 와 send 전에 2 다", async () => {
    for (const text of ["# 허락 없음", "# 선택 없음\n허락: 허락했다.", "# 선택 오류\n허락: 허락했다.\nworker 선택: `codex`"]) {
      follow()
      writeFileSync(join(tmp, "bad.md"), text)
      const r = await send("--spec", join(tmp, "bad.md"), "--body", "답", "--reply-to", "m_q")
      assert.equal(r.code, 2, both(r))
      assert.deepEqual(lines("orca orchestration send"), [])
      assert.deepEqual(lines("orca orchestration reply"), [])
    }
  })

  test("성공 영수증이 불완전하면 5 이며 전송 사실과 영수증을 알리고 중복 실행하지 않는다", async () => {
    for (const receipt of [
      { delivery: "unknown" },
      { delivery: "unknown", dispatchId: "ctx_new", taskId: "task_new" },
      { delivery: "follow_up", dispatchId: "ctx_new" },
      { delivery: "follow_up", taskId: "task_new" },
    ]) {
      follow("follow_up", { receipt })
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 5, both(r))
      assert.match(r.stdout, /note: 전송은 성공했지만/)
      assert.ok(r.stdout.includes(`"delivery":"${receipt.delivery}"`))
      assert.doesNotMatch(r.stdout, /^FAIL /m)
      assert.deepEqual(lines("launch"), [])
    }
  })

  // 보낸 지시서(next.md)와 다른 지시서가 맥이나 클라우드의 자리를 기다리는 저장소
  const waitFile = () => join(tmp, "orch/queue/launch-wait.json")
  const waiting = () => (JSON.parse(readFileSync(waitFile(), "utf8")) as Json[]).map((row) => row.id)
  function queued(cloud: boolean, extra: Json = {}): void {
    mkdirSync(dirname(waitFile()), { recursive: true })
    writeFileSync(join(tmp, "orch/config.json"), JSON.stringify({ cloud: { enabled: cloud } }))
    const row = (id: string) => ({ id, command: "launch", spec: join(tmp, `${id}.md`), args: ["--spec", `${id}.md`], cwd: tmp, registeredAt: 1, notifiedAt: null })
    writeFileSync(waitFile(), JSON.stringify([{ ...row("next"), ...extra }, row("other")]))
  }

  for (const [name, receipt] of [
    ["새 Task 로", undefined],
    ["열려 있는 터미널에", { delivery: "delivered", message: { id: "msg_live" } }],
  ] as const)
    lockTest(`기다리던 지시서를 --spec 으로 ${name} 전달하면 그 대기 항목만 뺀다`, async () => {
      follow("follow_up", receipt ? { receipt } : {})
      queued(true)
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(waiting(), ["other"])
      assert.match(r.stdout, /note: .*대기 항목 next 를 뺐다/)
    })

  for (const [name, extra, code] of [
    ["전송 결과를 모르면", { send_ambiguous: true }, 5],
    ["거절돼 다시 띄우지 못하면", { send_rejected: true }, 1],
    ["영수증이 불완전하면", { receipt: { delivery: "unknown" } }, 5],
  ] as const)
    lockTest(`기다리던 지시서를 --spec 으로 보냈지만 ${name} 대기 항목을 그대로 둔다`, async () => {
      follow("follow_up", { ...extra, ...("send_rejected" in extra ? { receipt: undefined } : {}) })
      env.FAKE_EXIT = "1"
      queued(true)
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, code, both(r))
      assert.deepEqual(waiting(), ["next", "other"])
    })

  const rowsNow = () => JSON.parse(readFileSync(waitFile(), "utf8")) as LaunchWait[]
  const noticed = () => received.filter((args) => args[1] === "send" && args.includes("--payload")).map((args) => args.join(" "))

  for (const cloud of [true, false])
    for (const [name, stall, extra, code] of [
      ["보내기가 시간을 넘기면", { action: "send" }, {}, 4],
      ["보내기 응답을 읽지 못하면", null, { send_ambiguous: true }, 5],
      ["영수증이 불완전하면", null, { receipt: { delivery: "unknown" } }, 5],
    ] as const)
      lockTest(`후속 지시의 ${name} 같은 지시서의 대기 항목만 남긴 채 자동으로 띄우지 않고 확인할 명령을 알린다(클라우드 ${cloud ? "켬" : "끔"})`, async () => {
        follow("follow_up", extra)
        queued(cloud, { run: "run_x" })
        stalled = stall
        const r = await send("--spec", join(tmp, "next.md"))
        assert.equal(r.code, code, both(r))
        assert.deepEqual(waiting(), ["next", "other"])
        // 뒤 항목의 차례는 막지 않는다
        assert.equal(nextLaunchWait(rowsNow())?.id, "other")
        assert.ok(
          r.stdout.includes(
            `갔으면 \`orch worker wait-drop next --repo ${tmp}\` 로 버린다. 가지 않았으면 \`orch worker wait-drop next --repo ${tmp} && cd ${tmp} && orch worker launch --run run_x --spec next.md\` 로 띄운다`,
          ),
          r.stdout,
        )
        assert.equal(typeof rowsNow()[0].notifiedAt, "number", "이미 알려 30분 알림을 다시 내지 않는다")
        assert.deepEqual(noticed(), [])
      })

  lockTest("붙잡을 때 이미 끝난 항목과 다른 명령의 항목은 그대로 두고, 띄우는 중인 항목은 두 번 떴는지 보라고 알린다", async () => {
    follow()
    queued(false)
    const [next, other] = rowsNow()
    const beside = [
      { ...next, id: "ended", outcome: { kind: "failed", text: "끝났다" } },
      { ...next, id: "resume", command: "resume" },
      { ...next, id: "claimed", claimedAt: 1, claimedBy: 1, claimedIdentity: "x", run: "run_item" },
    ]
    writeFileSync(waitFile(), JSON.stringify([next, other, ...beside]))
    stalled = { action: "send" }
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 4, both(r))
    assert.deepEqual(
      rowsNow().flatMap((row) => (row.held ? [row.id] : [])),
      ["next"],
    )
    assert.match(r.stdout, /대기 항목 claimed 는 이미 띄우는 중이라 붙잡지 못했다/)
  })

  lockTest("붙잡은 대기 항목만 보낸 dispatch 의 Run 이 아니라 그 항목의 Run 에 알린다", async () => {
    follow("follow_up", { receipt: { message: { id: "msg_notice" } } })
    queued(false, { run: "run_item" })
    const [next, other] = rowsNow()
    writeFileSync(waitFile(), JSON.stringify([next, other, { ...next, id: "claimed", claimedAt: 1, claimedBy: 1, claimedIdentity: "x" }]))
    stalled = { action: "send", deadline: true, once: true }
    await sendTimed("--spec", join(tmp, "next.md"))
    assert.equal(noticed().length, 1)
    assert.equal(rowsNow().find((row) => row.id === "claimed")?.notifiedAt, null, "알리지 않은 항목을 알린 것으로 적지 않는다")
    assert.match(noticed()[0], /--to run:run_item /)
  })

  lockTest("거절당한 후속 지시의 대기 항목은 전처럼 자리가 나면 뜬다", async () => {
    follow("follow_up", { send_rejected: true, receipt: undefined })
    env.FAKE_EXIT = "1"
    queued(true)
    await send("--spec", join(tmp, "next.md"))
    assert.equal(nextLaunchWait(rowsNow())?.id, "next")
  })

  lockTest("함수로 보내다 시한이 끝나 갔는지 모르면 대기 항목을 붙잡고 그 Run 의 코디네이터에게 한 번 알린다", async () => {
    follow("follow_up", { receipt: { message: { id: "msg_notice" } } })
    queued(true)
    // 후속 지시에서만 시한이 끝난다. 알림도 send 라 한 번 뒤에 푼다
    stalled = { action: "send", deadline: true, once: true }
    const r = await sendTimed("--spec", join(tmp, "next.md"))
    assert.deepEqual([r.code, r.unsent], [124, undefined], both(r))
    assert.equal(nextLaunchWait(rowsNow())?.id, "other")
    assert.equal(noticed().length, 1, both(r))
    assert.match(noticed()[0], /LAUNCH-WAIT-UNKNOWN[\s\S]*orch worker wait-drop next/)
    assert.deepEqual(
      rowsNow().map((row) => typeof row.notifiedAt),
      ["number", "object"],
      "알리지 않은 다른 지시서의 항목은 상주 루프가 알리게 둔다",
    )
  })

  lockTest("붙잡은 대기 항목을 알리지 못하면 상주 루프의 30분 알림이 대신 알리게 남긴다", async () => {
    follow()
    queued(true)
    stalled = { action: "send" }
    const r = await sendTimed("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /대기 항목 next 를 알리지 못했다. 상주 루프가 대신 알린다/)
    const [row] = rowsNow()
    assert.equal(row.notifiedAt, null)
    assert.deepEqual([row.held?.reason, row.retry], ["후속 지시가 worker 에게 갔는지 몰라", undefined])
  })

  lockTest("갔는지 모르는데 대기 목록까지 읽지 못하면 결과는 4 그대로 두고 새 worker 가 뜰 수 있다고 알린다", async () => {
    follow()
    queued(false)
    stalled = { action: "send" }
    duringSend = () => writeFileSync(waitFile(), "{")
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /대기 항목을 붙잡지 못했다.*orch worker wait-list --repo /)
  })

  lockTest("다른 저장소 폴더에서 안내한 버리기 명령을 그대로 실행하면 붙잡은 항목이 빠진다", async () => {
    follow()
    queued(false)
    // 저장소마다 자기 .orch 를 쓰는 실제 배치로 둔다
    delete env.ORCH_DIR
    const file = join(tmp, ".orch/queue/launch-wait.json")
    mkdirSync(dirname(file), { recursive: true })
    freshReference(join(tmp, ".orch"))
    writeFileSync(file, readFileSync(waitFile(), "utf8"))
    stalled = { action: "send" }
    const r = await send("--spec", join(tmp, "next.md"))
    const command = /갔으면 `orch ([^`]+)`/.exec(r.stdout)![1]
    const elsewhere = join(tmp, "main-repo")
    mkdirSync(elsewhere)
    const dropped = await inProcess(() => faked(() => orch(command.split(" "), startScript)), { env: { ...env, ORCH_SCRIPTS_DIR: SCRIPTS }, runner, cwd: elsewhere })
    assert.equal(dropped.code, 0, dropped.stdout + dropped.stderr)
    assert.deepEqual(
      (JSON.parse(readFileSync(file, "utf8")) as LaunchWait[]).map((row) => row.id),
      ["other"],
    )
  })

  lockTest("지금 띄우는 중인 대기 항목은 빼지 않고 두 번 뜨지 않았는지 보라고 알린다", async () => {
    follow()
    queued(true, { claimedAt: 1, claimedBy: 1, claimedIdentity: "x" })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(waiting(), ["next", "other"])
    assert.match(r.stdout, /대기 항목 next 는 이미 띄우는 중이거나 띄운 뒤라 빼지 못했다/)
  })

  for (const cloud of [true, false])
    lockTest(`갔는지 몰라 붙잡은 뒤 같은 지시서를 다시 보내 전달을 확인하면 그 항목을 뺀다(클라우드 ${cloud ? "켬" : "끔"})`, async () => {
      follow()
      queued(cloud)
      stalled = { action: "send" }
      const first = await send("--spec", join(tmp, "next.md"))
      assert.equal(first.code, 4, both(first))
      assert.ok(rowsNow()[0].held)
      stalled = null
      const again = await send("--spec", join(tmp, "next.md"))
      assert.equal(again.code, 0, both(again))
      assert.deepEqual(waiting(), ["other"])
      assert.match(again.stdout, /note: .*대기 항목 next 를 뺐다/)
    })

  lockTest("클라우드를 끈 저장소는 후속 지시를 보내도 대기 항목과 출력이 전과 같다", async () => {
    follow()
    queued(false)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.stdout.trim(), "FOLLOW-UP ctx_1 ctx_new task_new")
    assert.deepEqual(waiting(), ["next", "other"])
  })

  // 끝난 dispatch 에 보내면 Orca 가 그 세션을 새 터미널에서 다시 연다. 이어 띄운 worker 와 겹치면 한 세션이 두 터미널에서 돈다
  test("같은 Task 를 이어받은 dispatch 가 살아 있으면 끝난 dispatch 에 보내지 않고 그 dispatch 를 알린다", async () => {
    follow()
    const st = readState()
    st.dispatches.ctx_1.dispatch.taskId = "task_1"
    st.latest = { id: "ctx_resumed", status: "dispatched" }
    state(st)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 5, both(r))
    assert.match(r.stdout, /ctx_resumed 가 이어받아 일하고 있다/)
    assert.deepEqual([...sent(), ...lines("launch")], [])
    // 이어받은 dispatch 도 끝났거나 자신이 마지막이면 보낸다
    for (const latest of [
      { id: "ctx_resumed", status: "failed" },
      { id: "ctx_1", status: "failed" },
      { id: "ctx_1", status: "running" },
    ]) {
      rmSync(log, { force: true })
      state({ ...st, latest })
      assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
      assert.equal(sent().length, 1)
    }
  })

  // 후속 지시는 새 Task 를 만든다. 앞 Task 만 보면 먼저 보낸 후속 지시로 일하는 worker 가 보이지 않는다
  test("앞서 보낸 후속 지시로 생긴 dispatch 가 살아 있으면 끝난 dispatch 에 또 보내지 않고, 그 dispatch 도 끝났으면 보낸다", async () => {
    follow()
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    state({ ...readState(), latest: { id: "ctx_new", status: "dispatched" } })
    for (const args of [
      ["--spec", join(tmp, "next.md")],
      ["--spec", join(tmp, "next.md"), "--note", "다시 확인한다"],
    ]) {
      const again = await send(...args)
      assert.equal(again.code, 5, both(again))
      assert.match(again.stdout, /ctx_new 가 이어받아 일하고 있다/)
    }
    assert.equal(sent().length, 1)
    // 후속 Task 의 dispatch 도 다시 이어 띄울 수 있다. 그 Task 의 마지막 dispatch 로 본다
    state({ ...readState(), latest: { id: "ctx_again", status: "running" } })
    assert.match((await send("--spec", join(tmp, "next.md"))).stdout, /ctx_again 가 이어받아 일하고 있다/)
    state({ ...readState(), latest: { id: "ctx_new", status: "completed" } })
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    assert.equal(sent().length, 2)
  })

  // 앞서 보낸 후속 지시들의 이력. ctx_a 는 ctx_1, ctx_b 는 ctx_a 의 후속이고 ctx_z 는 이 dispatch 와 상관없다
  function followedBefore(): void {
    const row = (dispatch: string, retry_of: string) => JSON.stringify({ dispatch, retry_of, task: `task_${dispatch.slice(4)}`, worktree: "/w/feat", run: "run_x", at: "2026-12-01T00:00:00Z" })
    mkdirSync(join(tmp, "orch/state"), { recursive: true })
    writeFileSync(join(tmp, "orch/state/launch-history.jsonl"), [row("ctx_z", "ctx_9"), row("ctx_a", "ctx_1"), row("ctx_b", "ctx_a")].join("\n") + "\n")
  }

  test("앞선 후속 지시가 끝났거나 지워졌어도 그 뒤의 후속 dispatch 가 살아 있으면 보내지 않는다", async () => {
    for (const first of [{ latest_of: { task_a: { id: "ctx_a", status: "completed" } } }, { task_fails: { task_a: "gone" } }, { task_fails: { task_a: "down" } }] as Json[]) {
      follow("follow_up", { ...first, latest_of: { ...first.latest_of, task_b: { id: "ctx_b", status: "running" } } })
      followedBefore()
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 5, both(r))
      assert.match(r.stdout, /ctx_b 가 이어받아 일하고 있다/)
      // 답을 받지 못한 조회만 확인하지 못했다고 알린다
      assert.equal(/Task task_a 를 읽지 못해/.test(r.stderr), first.task_fails?.task_a === "down", r.stderr)
    }
    assert.deepEqual([...sent(), ...lines("launch")], [])
  })

  test("상관없는 dispatch 의 후속 지시가 살아 있거나 dispatch 의 Task 를 모르는 것은 보내기를 막지 않는다", async () => {
    follow("follow_up", { latest_of: { task_z: { id: "ctx_z", status: "running" }, undefined: { id: "ctx_z", status: "running" }, "": { id: "ctx_z", status: "running" } } })
    followedBefore()
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.equal(sent().length, 1)
  })

  test("앞선 후속 지시를 확인하다 시한이 끝나면 없는 것으로 치지 않고 보내지 않는다", async () => {
    follow()
    followedBefore()
    stalled = { action: "dispatch-show", deadline: true }
    const r = await sendTimed("--spec", join(tmp, "next.md"))
    assert.deepEqual([r.code, r.unsent, sent()], [124, true, []], both(r))
  })

  test("이어 띄우기나 다시 띄우기가 도는 동안에는 끝난 dispatch 에 보내지 않고, 보낸 뒤에는 잠금을 남기지 않는다", async () => {
    follow()
    const resume = join(tmp, "orch/state/resume/ctx_1")
    mkdirSync(resume, { recursive: true })
    writeFileSync(join(resume, "lock"), JSON.stringify({ pid: process.pid, terminal: null }))
    const resuming = await send("--spec", join(tmp, "next.md"))
    assert.equal(resuming.code, 5, both(resuming))
    assert.match(resuming.stdout, /이어 띄우는 잠금이 남아 있다.*다음: 앞 실행이 끝날 때까지/)
    rmSync(resume, { recursive: true })
    const relaunch = join(tmp, "orch/state/relaunch-lock/ctx_1.lock")
    mkdirSync(relaunch, { recursive: true })
    writeFileSync(join(relaunch, "owner"), `${process.pid} other`)
    const relaunching = await send("--spec", join(tmp, "next.md"))
    assert.equal(relaunching.code, 5, both(relaunching))
    assert.match(relaunching.stdout, /다시 띄우고 있다/)
    assert.deepEqual(sent(), [])
    rmSync(relaunch, { recursive: true })
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
    assert.deepEqual([existsSync(resume), existsSync(relaunch)], [false, false])
  })

  test("이어받은 dispatch 가 있는지 확인하지 못해 멈춰도 잠금이 남지 않아 다음 보내기와 이어 띄우기를 막지 않는다", async () => {
    for (const args of [
      ["--spec", join(tmp, "next.md")],
      ["--body", "main 을 합쳐라"],
    ]) {
      follow("follow_up", { terminals: [{ handle: "term_w" }], screen: ["✻ Cooking… (12s · esc to interrupt)"], task_fails: { task_1: "down" } })
      const st = readState()
      st.dispatches.ctx_1.dispatch.taskId = "task_1"
      state(st)
      const failed = await send(...args)
      assert.equal(failed.code, 5, both(failed))
      assert.deepEqual(
        ["resume/ctx_1", "relaunch-lock/ctx_1.lock"].filter((lock) => existsSync(join(tmp, "orch/state", lock))),
        [],
        args[0],
      )
    }
    assert.deepEqual(sent(), [])
  })

  test("띄우기 이력을 읽지 못하면 앞서 보낸 후속 지시를 확인하지 못했다고 알리고 보낸다", async () => {
    follow()
    mkdirSync(join(tmp, "orch/state/launch-history.jsonl"), { recursive: true })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /띄우기 이력을 읽지 못해 앞서 보낸 후속 지시가 아직 도는지는 확인하지 못했다/)
    assert.equal(sent().length, 1)
  })

  test("짧은 메시지도 이어 띄우는 중이거나 다른 dispatch 가 이어받아 살아 있으면 끝난 dispatch 에 보내지 않는다", async () => {
    const working = { terminals: [{ handle: "term_w" }], screen: ["✻ Cooking… (12s · esc to interrupt)"] }
    follow("follow_up", working)
    const resume = join(tmp, "orch/state/resume/ctx_1")
    mkdirSync(resume, { recursive: true })
    writeFileSync(join(resume, "lock"), JSON.stringify({ pid: process.pid, terminal: null }))
    const resuming = await send("--body", "main 을 합쳐라")
    assert.equal(resuming.code, 5, both(resuming))
    assert.match(resuming.stdout, /이어 띄우는 잠금이 남아 있다/)
    rmSync(resume, { recursive: true })
    const st = readState()
    st.dispatches.ctx_1.dispatch.taskId = "task_1"
    state({ ...st, latest: { id: "ctx_resumed", status: "dispatched" } })
    const taken = await send("--body", "main 을 합쳐라")
    assert.equal(taken.code, 5, both(taken))
    assert.match(taken.stdout, /ctx_resumed 가 이어받아 일하고 있다/)
    assert.deepEqual(sent(), [])
    state({ ...st, latest: { id: "ctx_1", status: "completed" } })
    assert.equal((await send("--body", "main 을 합쳐라")).code, 0)
    assert.equal(sent().length, 1)
    assert.equal(existsSync(resume), false)
  })

  test("짧은 메시지의 잠금은 worker 워크트리의 저장소에서, 워크트리가 없으면 부른 저장소에서 본다", async () => {
    env.ORCH_DIR = undefined
    const main = join(tmp, "main")
    mkdirSync(join(main, ".git"), { recursive: true })
    for (const [worktreeId, root] of [
      [`repo::${main}`, main],
      ["repo::/w/gone", tmp],
    ]) {
      follow("follow_up", { terminals: [{ handle: "term_w" }], screen: ["✻ Cooking… (12s · esc to interrupt)"] })
      const st = readState()
      st.dispatches.ctx_1.worker.worktreeId = worktreeId
      state(st)
      const resume = join(root, ".orch/state/resume/ctx_1")
      mkdirSync(resume, { recursive: true })
      writeFileSync(join(resume, "lock"), JSON.stringify({ pid: process.pid, terminal: null }))
      const r = await send("--body", "main 을 합쳐라")
      assert.equal(r.code, 5, both(r))
      assert.match(r.stdout, /이어 띄우는 잠금이 남아 있다/)
      rmSync(resume, { recursive: true })
    }
    assert.deepEqual(sent(), [])
  })

  test("돌고 있는 끝난 dispatch 에 보낸 짧은 글이 새 dispatch 를 만들면 지시서와 검증이 없어도 잇는다", async () => {
    follow("follow_up", { terminals: [{ handle: "term_w" }], screen: ["✻ Cooking… (12s · esc to interrupt)"] })
    const r = await send("--body", "main 을 합쳐라")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(linked(), ["ctx_1 ctx_new"])
  })

  test("돌고 있는 끝난 dispatch 에 짧은 글을 보내면 부른 쪽이 전달을 알아보는 SENT 줄에 메시지 id 를 남긴다", async () => {
    follow("follow_up", {
      terminals: [{ handle: "term_w" }],
      screen: ["✻ Cooking… (12s · esc to interrupt)"],
      receipt: { delivery: "follow_up", dispatchId: "ctx_new", taskId: "task_new", message: { id: "msg_follow" } },
    })
    const r = await sendCalled(true, "--body", "main 을 합쳐라")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^SENT ctx_1 msg_follow$/m)
  })

  const busy = { terminals: [{ handle: "term_w" }], screen: ["✻ Cooking… (12s · esc to interrupt)"] }
  const sentOnce = { message: { id: "msg_follow" }, delivery: "follow_up", dispatchId: "ctx_new", taskId: "task_new" }

  test("짧은 글로 생긴 새 dispatch 가 살아 있으면 옛 dispatch 에 또 보내지 않고, 끝났으면 보낸다", async () => {
    follow("follow_up", { ...busy, receipt: sentOnce })
    assert.equal((await send("--body", "main 을 합쳐라")).code, 0)
    for (const args of [
      ["--body", "main 을 합쳐라"],
      ["--spec", join(tmp, "next.md")],
    ]) {
      const again = await send(...args)
      assert.equal(again.code, 5, both(again))
      assert.match(again.stdout, /ctx_new 가 이어받아 일하고 있다/)
    }
    assert.equal(sent().length, 1)
    const st = readState()
    st.dispatches.ctx_new.dispatch.status = "completed"
    state(st)
    const ended = await send("--body", "main 을 합쳐라")
    assert.equal(ended.code, 0, both(ended))
    assert.equal(ended.stderr.match(/경고/), null, ended.stderr)
    assert.equal(sent().length, 2)
  })

  // 연결 기록과 띄우기 이력에 나뉘어 적힌 것을 함께 따라간다
  function linkedBefore(links: [string, string][], retries: [string, string][] = []): void {
    mkdirSync(join(tmp, "orch/state"), { recursive: true })
    writeFileSync(join(tmp, "orch/state/dispatch-links.jsonl"), links.map(([before, after]) => JSON.stringify({ at: "2026-12-01T00:00:00Z", before, after })).join("\n") + "\n")
    const row = ([retry_of, dispatch]: [string, string]) => JSON.stringify({ dispatch, retry_of, task: `task_${dispatch.slice(4)}`, worktree: "/w/feat", run: "run_x", at: "2026-12-01T00:00:00Z" })
    writeFileSync(join(tmp, "orch/state/launch-history.jsonl"), retries.map((pair) => `${row(pair)}\n`).join(""))
  }
  const shown = (id: string, status: string) => ({ [id]: { dispatch: { id, status, taskId: `task_${id.slice(4)}` } } })

  test("짧은 글과 후속 지시서로 번갈아 이어진 뒤의 dispatch 가 살아 있어도 보내지 않는다", async () => {
    for (const [links, retries, live] of [
      [[["ctx_1", "ctx_a"]], [["ctx_a", "ctx_b"]], "ctx_b"],
      [[["ctx_a", "ctx_b"]], [["ctx_1", "ctx_a"]], "ctx_b"],
      // 이력은 앞의 이력이 아니라 나중에 읽은 연결로 이어질 수 있다
      [
        [["ctx_1", "ctx_b"]],
        [
          ["ctx_a", "ctx_c"],
          ["ctx_b", "ctx_a"],
        ],
        "ctx_c",
      ],
    ] as [[string, string][], [string, string][], string][]) {
      follow("follow_up", { latest_of: { [`task_${live.slice(4)}`]: { id: live, status: "running" } } })
      const st = readState()
      for (const id of ["ctx_a", "ctx_b", "ctx_c"]) Object.assign(st.dispatches, shown(id, id === live ? "running" : "completed"))
      state(st)
      linkedBefore(links, retries)
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 5, both(r))
      assert.match(r.stdout, new RegExp(`${live} 가 이어받아 일하고 있다`))
    }
    assert.deepEqual(sent(), [])
  })

  test("짧은 글로 생긴 dispatch 가 끝났어도 그 Task 를 이어받은 dispatch 가 살아 있으면 보내지 않는다", async () => {
    follow("follow_up", { latest_of: { task_a: { id: "ctx_again", status: "running" } } })
    const st = readState()
    Object.assign(st.dispatches, shown("ctx_a", "failed"))
    state(st)
    linkedBefore([["ctx_1", "ctx_a"]])
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 5, both(r))
    assert.match(r.stdout, /ctx_again 가 이어받아 일하고 있다/)
    assert.deepEqual(sent(), [])
  })

  test("상관없는 연결은 보내기를 막지 않고, 연결 기록이나 이어진 dispatch 를 읽지 못하면 알리고 보낸다", async () => {
    follow()
    const st = readState()
    Object.assign(st.dispatches, shown("ctx_z", "running"))
    state(st)
    linkedBefore([
      ["ctx_9", "ctx_z"],
      ["ctx_z", "ctx_1"],
    ])
    const clean = await send("--spec", join(tmp, "next.md"))
    assert.equal(clean.code, 0, both(clean))
    assert.doesNotMatch(clean.stderr, /경고: /)
    linkedBefore([["ctx_1", "ctx_lost"]])
    const lost = await send("--spec", join(tmp, "next.md"))
    assert.equal(lost.code, 0, both(lost))
    assert.match(lost.stderr, /경고: 이어 띄운 ctx_lost 를 읽지 못해/)
    rmSync(join(tmp, "orch/state/dispatch-links.jsonl"))
    mkdirSync(join(tmp, "orch/state/dispatch-links.jsonl"))
    const unread = await send("--spec", join(tmp, "next.md"))
    assert.equal(unread.code, 0, both(unread))
    assert.match(unread.stderr, /경고: 이어 띄운 기록을 읽지 못해/)
    assert.equal(sent().length, 3)
  })

  test("연결 기록의 한 줄이 손상돼도 읽은 연결의 dispatch 가 살아 있으면 보내지 않는다", async () => {
    follow()
    linkedBefore([["ctx_1", "ctx_new"]])
    writeFileSync(join(tmp, "orch/state/dispatch-links.jsonl"), '\n{"at":"2026-', { flag: "a" })
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /경고: 이어 띄운 기록에 손상된 줄이 있어/)
    assert.deepEqual(sent(), [])
  })

  test("끝난 worker 에 보낸 짧은 글의 영수증에 메시지 id 와 dispatch 가 모두 없으면 보냈다고 하지 않고 5 다", async () => {
    for (const receipt of [{ message: {} }, { delivery: "follow_up" }]) {
      follow("follow_up", { ...busy, receipt })
      for (const short of [false, true]) {
        const r = await sendCalled(short, "--body", "main 을 합쳐라")
        assert.equal(r.code, 5, both(r))
        assert.doesNotMatch(r.stdout, /^(?:sent:|SENT)/m)
        // 이미 갔을 수 있어 부르는 쪽이 자동으로 다시 보내지 않는다
        assert.equal(lostReason(r), "영수증 확인 실패, 종료 코드 5", r.stdout)
      }
    }
    // 하나라도 있으면 전처럼 보낸 것이다
    for (const receipt of [{ message: { id: "msg_a" } }, { dispatchId: "ctx_new" }]) {
      rmSync(join(tmp, "orch"), { recursive: true, force: true })
      follow("follow_up", { ...busy, receipt })
      assert.equal((await send("--body", "main 을 합쳐라")).code, 0)
    }
  })

  test("보내는 사이 worker 가 끝나 새 dispatch 가 생기면 그 연결을 기록해 같은 세션에 또 보내지 않는다", async () => {
    for (const receipt of [sentOnce, { ...sentOnce, message: {} }]) {
      rmSync(join(tmp, "orch"), { recursive: true, force: true })
      rmSync(log, { force: true })
      follow("follow_up", { ...busy, receipt })
      const st = readState()
      st.dispatches.ctx_1.dispatch.status = "dispatched"
      state(st)
      const r = await send("--body", "main 을 합쳐라")
      assert.equal(r.code, receipt === sentOnce ? 0 : 5, both(r))
      assert.deepEqual(linked(), ["ctx_1 ctx_new"])
      st.dispatches.ctx_1.dispatch.status = "completed"
      state(st)
      assert.equal((await send("--body", "main 을 합쳐라")).code, 5)
      assert.equal(sent().length, 1)
    }
  })

  test("살아 있는 worker 에게 그대로 전달됐으면 연결을 기록하지 않는다", async () => {
    follow("delivered", { receipt: { delivery: "delivered", dispatchId: "ctx_1", message: { id: "msg_live" } } })
    const st = readState()
    st.dispatches.ctx_1.dispatch.status = "running"
    state(st)
    assert.equal((await send("--body", "main 을 합쳐라")).code, 0)
    assert.equal(existsSync(join(tmp, "orch/state/dispatch-links.jsonl")), false)
  })

  test("워크트리가 없어진 worker 의 후속 기록은 잠금과 같은 부른 쪽 저장소에 남아 같은 지시가 또 가지 않는다", async () => {
    env.ORCH_DIR = undefined
    const records = ["launched-workers/ctx_new.json", "launch-history.jsonl", "dispatch-links.jsonl"]
    for (const [args, kept] of [
      [["--spec", join(tmp, "next.md")], records],
      [["--body", "main 을 합쳐라"], ["dispatch-links.jsonl"]],
    ] as const) {
      rmSync(join(tmp, ".orch"), { recursive: true, force: true })
      rmSync(log, { force: true })
      follow("follow_up", { ...busy, latest_of: { task_new: { id: "ctx_new", status: "dispatched" } } })
      const first = await send(...args)
      assert.equal(first.code, 0, both(first))
      assert.doesNotMatch(first.stderr, /남기지 못했다|쓰지 못했다|바꾸지 못했다/)
      assert.deepEqual(
        records.filter((name) => existsSync(join(tmp, ".orch/state", name))),
        kept,
      )
      const again = await send(...args)
      assert.equal(again.code, 5, both(again))
      assert.equal(sent().length, 1)
    }
  })

  test("worker 의 워크트리가 없어졌어도 그 경로에 폴더를 만들려다 멈추지 않고 후속 지시를 보낸다", async () => {
    follow()
    delete env.ORCH_DIR
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.equal(sent().length, 1, both(r))
  })

  test("delivered 영수증이면 보낸 것으로 끝내고 후속 기록을 만들지 않는다", async () => {
    follow("delivered", { receipt: { delivery: "delivered", message: { id: "msg_live" } } })
    env.ORCH_OUTPUT = "short"
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.equal(r.stdout.trim(), "SENT ctx_1 msg_live\nDELIVERED msg_live")
    assert.equal(r.stderr, "", "검증 지시서가 아니면 담당자를 적으려 하지 않는다")
    assert.equal(existsSync(join(tmp, "orch/state/launched-workers/ctx_new.json")), false)
    assert.equal(existsSync(join(tmp, "orch/state/launch-history.jsonl")), false)
    assert.deepEqual(lines("launch"), [])
  })

  describe("독립 검증의 담당자", () => {
    const BRANCH = "feat/x"
    const COMMIT = "a".repeat(40)
    const orch = () => join(tmp, "orch")
    const state1 = () => verificationState(recordEvents(orch(), BRANCH), 1)
    const holder = () => {
      const { assignee } = state1()
      return assignee?.kind === "worker" ? assignee.dispatch : null
    }
    const put = (...events: VerificationEvent[]) => putRecord(orch(), BRANCH, events)
    const running = () => [request(1), assign(1, "r1", "ctx_1")]
    // 앞 worker 의 띄우기 기록과 보낼 지시서
    function verifier(text = verifySpec(`target: ${BRANCH}`)): string {
      const spec = join(tmp, "verify.md")
      writeFileSync(spec, text)
      const dir = join(orch(), "state", "launched-workers")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "ctx_1.json"), JSON.stringify({ dispatch: "ctx_1", terminal: "term_w", worktree: "/w/feat", branch: "verify/x", run: "run_x", spec }))
      return spec
    }
    const record = (dispatch: string) => JSON.parse(readFileSync(join(orch(), "state", "launched-workers", `${dispatch}.json`), "utf8"))

    test("검증 지시서를 보내면 보내기 전에 등록하고 새 dispatch 를 담당자로 적는다", async () => {
      follow()
      const r = await send("--spec", verifier())
      assert.equal(r.code, 0, both(r))
      const events = recordEvents(orch(), BRANCH)
      const got = verificationState(events, null)
      assert.deepEqual([got.status, got.assignee?.kind === "worker" && got.assignee.dispatch], ["running", "ctx_new"])
      assert.equal(record("ctx_new").verification, events[0].type === "request" && events[0].key)
    })

    test("검증은 worker 워크트리의 저장소에, 워크트리를 모르면 부른 저장소에 등록한다", async () => {
      env.ORCH_DIR = undefined
      const main = join(tmp, "main")
      mkdirSync(join(main, ".git"), { recursive: true })
      for (const [worktreeId, root, other] of [
        [`repo::${main}`, main, tmp],
        [undefined, tmp, main],
      ] as const) {
        follow()
        const st = readState()
        st.dispatches.ctx_1.worker.worktreeId = worktreeId
        state(st)
        const before = recordEvents(join(other, ".orch"), BRANCH).length
        const r = await send("--spec", verifier())
        assert.equal(r.code, 0, both(r))
        assert.equal(verificationState(recordEvents(join(root, ".orch"), BRANCH), null).status, "running")
        assert.equal(recordEvents(join(other, ".orch"), BRANCH).length, before)
      }
    })

    test("브랜치를 적지 않은 검증 지시서로 보내도 기록에 브랜치가 남아 새 worker 가 구현 worker 로 거절되지 않는다", async () => {
      follow()
      const r = await send("--spec", verifier(verifySpec(`target: ${BRANCH}`).replace(/^branch:.*\n/m, "")))
      assert.equal(r.code, 0, both(r))
      assert.equal(record("ctx_new").branch, "verify/x")
    })

    test("브랜치를 적지 않은 검증 지시서의 기록에는 앞 기록보다 워크트리가 지금 연 브랜치를 적는다", async () => {
      openBranch = "verify/now"
      follow()
      const r = await send("--spec", verifier(verifySpec(`target: ${BRANCH}`).replace(/^branch:.*\n/m, "")))
      assert.equal(r.code, 0, both(r))
      assert.equal(record("ctx_new").branch, "verify/now")
    })

    test("등록하지 못하면 후속 지시를 보내지 않는다", async () => {
      follow()
      const spec = verifier()
      put()
      writeFileSync(recordFile(orch(), BRANCH), "{")
      const r = await send("--spec", spec)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /등록하지 못해 보내지 않았다.*깨졌다/)
      assert.deepEqual([lines("orca orchestration send"), lines("launch")], [[], []])
    })

    test("보내는 사이 검증 기록이 깨지면 이미 간 지시를 실패로 바꾸지 않고 담당자를 적지 못했다고 알린다", async () => {
      for (const [spec, warning] of [
        ["verify.md", /독립 검증의 담당자를 적지 못했다/],
        ["next.md", /독립 검증의 담당자를 바꾸지 못했다/],
      ] as const) {
        follow()
        verifier()
        put(...running())
        duringSend = () => writeFileSync(recordFile(orch(), BRANCH), "{")
        const r = await send("--spec", join(tmp, spec))
        assert.equal(r.code, 0, both(r))
        assert.match(r.stdout, /^FOLLOW-UP ctx_1 ctx_new task_new$/m)
        assert.match(r.stderr, warning)
      }
    })

    test("새 dispatch 없이 전달되면 원래 dispatch 가 새 검증의 담당자가 되고 끝난 dispatch 라는 표시가 붙는다", async () => {
      follow("delivered", { receipt: { delivery: "delivered", message: { id: "msg_live" } } })
      const r = await send("--spec", verifier())
      assert.equal(r.code, 0, both(r))
      const last = recordEvents(orch(), BRANCH).at(-1)
      assert.deepEqual(last?.type === "assign" && [last.assignee, last.ended], [{ kind: "worker", dispatch: "ctx_1", terminal: "term_w" }, true])
    })

    test("전송이 거절돼 다시 띄우러 가면 대기로 남아 다음 띄우기가 이어받는다", async () => {
      state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
      const r = await send("--spec", verifier())
      assert.equal(r.code, 0, both(r))
      assert.equal(lines("launch").length, 1)
      assert.equal(verificationState(recordEvents(orch(), BRANCH), null).status, "waiting")
    })

    test("구현 후속 지시서에 독립 검증 칸이 있으면 그 브랜치에 등록한다", async () => {
      follow()
      const r = await send("--spec", verifier(workSpec(BRANCH, "권한을 바꾼다")))
      assert.equal(r.code, 0, both(r))
      const events = recordEvents(orch(), BRANCH)
      assert.deepEqual([verificationState(events, null).status, events[0].type === "request" && events[0].source], ["waiting", "spec"])
      assert.equal(record("ctx_new").verification, undefined)
    })

    test("검증 지시서가 아닌 후속 지시서로 새 dispatch 가 생기면 진행 중인 검증의 담당자만 바뀐다", async () => {
      follow()
      verifier()
      put(...running())
      assert.equal((await send("--spec", join(tmp, "next.md"))).code, 0)
      assert.deepEqual([state1().round, holder()], ["r1", "ctx_new"])
    })

    // 끝난 dispatch 의 터미널이 일하는 중일 때만 짧은 메시지가 후속 Task 로 간다
    const working = () => follow("follow_up", { terminals: [{ handle: "term_w" }], screen: ["✻ Cooking… (12s · esc to interrupt)"] })

    test("짧은 메시지로 새 dispatch 가 생기면 진행 중인 검증을 이어 맡고, 그 터미널의 기록도 남는다", async () => {
      working()
      verifier()
      put(...running())
      const r = await send("--body", "이어서 확인해 주세요")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual([state1().round, holder()], ["r1", "ctx_new"])
      assert.deepEqual([record("ctx_new").terminal, record("ctx_new").verification], ["term_w", "ctx_1"])
    })

    test("보내는 사이 검증 worker 가 끝나 새 dispatch 가 생겨도 진행 중인 검증을 이어 맡는다", async () => {
      working()
      const st = readState()
      st.dispatches.ctx_1.dispatch.status = "dispatched"
      state({ ...st, receipt: { ...st.receipt, message: { id: "msg_follow" } } })
      verifier()
      put(...running())
      const r = await send("--body", "이어서 확인해 주세요")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual([state1().round, holder()], ["r1", "ctx_new"])
    })

    test("워크트리가 없어진 worker 의 검증은 잠금과 같은 부른 쪽 저장소에 등록하고 이어 맡는다", async () => {
      env.ORCH_DIR = undefined
      const at = () => verificationState(recordEvents(join(tmp, ".orch"), BRANCH), null)
      follow()
      const r = await send("--spec", verifier())
      assert.equal(r.code, 0, both(r))
      const { assignee } = at()
      assert.deepEqual([at().status, assignee?.kind === "worker" && assignee.dispatch], ["running", "ctx_new"])
    })

    test("짧은 메시지가 이어 맡는 검증은 worker 워크트리의 저장소에서, 워크트리를 모르면 부른 저장소에서 찾는다", async () => {
      env.ORCH_DIR = undefined
      const main = join(tmp, "main")
      mkdirSync(join(main, ".git"), { recursive: true })
      for (const [worktreeId, root] of [
        [`repo::${main}`, main],
        [undefined, tmp],
      ] as const) {
        working()
        const st = readState()
        st.dispatches.ctx_1.worker.worktreeId = worktreeId
        state(st)
        putRecord(join(root, ".orch"), BRANCH, running())
        const r = await send("--body", "이어서 확인해 주세요")
        assert.equal(r.code, 0, both(r))
        const { assignee } = verificationState(recordEvents(join(root, ".orch"), BRANCH), 1)
        assert.equal(assignee?.kind === "worker" && assignee.dispatch, "ctx_new")
      }
    })

    test("짧은 메시지가 새 dispatch 를 만들지 않았으면 진행 중인 검증의 담당자를 그대로 둔다", async () => {
      for (const receipt of [
        { delivery: "delivered", message: { id: "msg_live" } },
        { delivery: "delivered", dispatchId: "ctx_1", message: { id: "msg_live" } },
      ]) {
        working()
        state({ ...readState(), receipt })
        verifier()
        put(...running())
        assert.equal((await send("--body", "이어서 확인해 주세요")).code, 0)
        assert.equal(holder(), "ctx_1")
        assert.equal(recordEvents(orch(), BRANCH).length, 2)
      }
    })

    test("그 브랜치를 구현한 터미널의 worker 에게는 검증 지시서를 보내지 않는다", async () => {
      follow()
      const spec = verifier()
      writeFileSync(join(orch(), "state/launched-workers/ctx_0.json"), JSON.stringify({ dispatch: "ctx_0", branch: BRANCH, run: "run_x", worktree: "/w/elsewhere", terminal: "term_w" }))
      const r = await send("--spec", spec)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /구현에 쓰여 검증을 맡기지 못한다/)
      assert.deepEqual(sent(), [])
    })

    test("짧은 메시지는 끝난 검증을 바꾸지 않고 기록도 만들지 않는다", async () => {
      for (const end of [pass(1, COMMIT), stopped(1, "r1", "ctx_1")]) {
        // 앞 회차가 남긴 연결의 ctx_new 가 살아 있으면 보내지 않는다
        rmSync(join(orch(), "state", "dispatch-links.jsonl"), { force: true })
        working()
        verifier()
        put(...running(), end)
        assert.equal((await send("--body", "고맙습니다")).code, 0)
        assert.equal(recordEvents(orch(), BRANCH).length, 3, end.type)
        assert.equal(existsSync(join(orch(), "state", "launched-workers", "ctx_new.json")), false)
      }
    })

    test("중단된 검증에 검증 지시서를 보내면 새 검증이 열린다", async () => {
      follow()
      const spec = verifier()
      put(request(null), assign(null, "r1", "ctx_1"), stopped(null, "r1", "ctx_1"))
      assert.equal((await send("--spec", spec)).code, 0)
      const got = verificationState(recordEvents(orch(), BRANCH), null)
      assert.equal(got.status, "running")
      assert.notEqual(got.round, "r1")
    })
  })

  test("연결 오류로 전달 여부를 모르면 복구 작업을 만들지 않는다", async () => {
    follow("follow_up", { send_ambiguous: true })
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 5)
    assert.deepEqual(lines("launch"), [])
  })

  test("각 기록의 쓰기 실패는 경고만 내고 다른 기록은 시도한다", async () => {
    for (const [blocked, warning] of [
      ["launched-workers", /후속 worker 기록을 쓰지 못했다/],
      ["launch-history.jsonl", /후속 worker 이력을 쓰지 못했다/],
      ["dispatch-links.jsonl", /새 dispatch ctx_new 의 연결 기록을 남기지 못했다/],
    ] as const) {
      follow()
      const dir = join(tmp, "orch/state")
      mkdirSync(dir, { recursive: true })
      const target = join(dir, blocked)
      if (blocked === "launched-workers") writeFileSync(target, "blocked")
      else mkdirSync(target)
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, warning)
      assert.deepEqual(lines("launch"), [])
      if (blocked === "launched-workers") assert.ok(existsSync(join(dir, "launch-history.jsonl")))
      else assert.ok(existsSync(join(dir, "launched-workers/ctx_new.json")))
      rmSync(join(tmp, "orch"), { recursive: true, force: true })
    }
  })

  test("짧은 출력도 FOLLOW-UP 이다", async () => {
    follow()
    env.ORCH_OUTPUT = "short"
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.stdout.trim(), "FOLLOW-UP ctx_1 ctx_new task_new")
  })
})

describe("agent_unconfigured 뒤 다시 띄우기", () => {
  function restartSetup(extra: Json = {}): void {
    const dispatches = worker("completed")
    dispatches.ctx_1.worker.startOptions = { launch: { effective: { agent: "codex", model: "original-model", effort: "high" } } }
    state({ dispatches, terminals: [{ handle: "term_w" }], ...extra })
    launchFake = LAUNCH_UNCONFIGURED
  }

  function withResource(resource: Json): void {
    const data = readState()
    data.dispatches.ctx_1.terminalResource = resource
    state(data)
  }

  test("터미널을 닫고 원래 설정으로 같은 워크트리에 띄운다", async () => {
    restartSetup()
    const r = await send("--body", "x", "--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca terminal close"), ["orca terminal close --terminal term_w"])
    assert.equal(lines("launch").at(-1), `launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --follows ctx_1 -- --agent codex --model original-model --effort high`)
    assert.ok(logText().indexOf("orca terminal close") < logText().lastIndexOf("launch --spec"), logText())
  })

  test("requested 의 값을 effective 에 없는 칸에 쓴다", async () => {
    restartSetup()
    const data = readState()
    data.dispatches.ctx_1.worker.startOptions = {
      launch: { requested: { agent: "claude", model: "asked-model", effort: "low" }, effective: { model: "real-model", effort: "" } },
    }
    state(data)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("launch").at(-1)?.endsWith("-- --agent claude --model real-model --effort low"), logText())
  })

  test("--agent, --model, --effort 로 설정을 바꾼다", async () => {
    restartSetup()
    const r = await send("--body", "x", "--spec", join(tmp, "next.md"), "--agent", "claude", "--model", "new-model", "--effort", "low")
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("launch").at(-1)?.includes("--agent claude --model new-model --effort low"), logText())
  })

  test("정리하지 않은 저장소라 새로 띄우지 못하면 기존 터미널을 닫지 않는다", async () => {
    restartSetup()
    writeFileSync(join(tmp, "spec-common.md"), "정리하지 않은 사본")
    const r = await send("--body", "x", "--spec", join(tmp, "next.md"))
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /기존 터미널 term_w 을 그대로 둔다.*orch spec common-migrate/)
    assert.deepEqual(lines("orca terminal close"), [])
    assert.equal(lines("launch").length, 1)
  })

  test("활성 dispatch 가 붙은 터미널은 닫지 않는다", async () => {
    restartSetup({ workers: [{ dispatchStatus: "dispatched", agentTerminalHandle: "term_w" }] })
    assert.equal((await send("--body", "x", "--spec", join(tmp, "next.md"))).code, 1)
    assert.deepEqual(lines("orca terminal close"), [])
    assert.equal(lines("launch").length, 1)
  })

  test("닫기가 실패하면 새로 띄우지 않고 5 다", async () => {
    restartSetup({ close_fails: true })
    assert.equal((await send("--body", "x", "--spec", join(tmp, "next.md"))).code, 5)
    assert.equal(lines("launch").length, 1)
  })

  test("agent_unconfigured 가 아닌 띄우기 실패는 다시 시도하지 않는다", async () => {
    restartSetup()
    launchFake = (args, fakeEnv) => (logLaunch(args, fakeEnv), { code: 1, stdout: "" })
    assert.equal((await send("--body", "x", "--spec", join(tmp, "next.md"))).code, 1)
    assert.deepEqual(lines("orca terminal close"), [])
  })

  test("원래 실행 설정이 없으면 터미널을 남긴다", async () => {
    restartSetup()
    const data = readState()
    for (const effective of [undefined, { agent: "codex", effort: "high" }, { model: "original-model", effort: "high" }]) {
      data.dispatches.ctx_1.worker.startOptions = effective && { launch: { effective } }
      state(data)
      const r = await send("--body", "x", "--spec", join(tmp, "next.md"))
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, /--agent 와 --model 을 주면/)
    }
    assert.deepEqual(lines("orca terminal close"), [])
  })

  test("effort 를 모르면 빈 effort 를 넘기지 않고, 활성 dispatch 는 빈 cursor 없이 첫 쪽부터 본다", async () => {
    restartSetup()
    const data = readState()
    data.dispatches.ctx_1.worker.startOptions = { launch: { effective: { agent: "codex", model: "original-model" } } }
    state(data)
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("launch").at(-1)?.endsWith("-- --agent codex --model original-model"), logText())
    assert.deepEqual(lines("orca orchestration worker-list"), ["orca orchestration worker-list --run run_x"])
  })

  test("터미널 소유 dispatch 가 바뀌었으면 닫지 않는다", async () => {
    restartSetup()
    withResource({ ownerDispatchId: "ctx_other" })
    assert.equal((await send("--body", "x", "--spec", join(tmp, "next.md"))).code, 1)
    assert.deepEqual(lines("orca terminal close"), [])
  })

  test("다음 페이지의 활성 dispatch 도 닫기를 막는다", async () => {
    restartSetup({
      worker_pages: [{ workers: [], page: { hasMore: true, nextCursor: "page2" } }, { workers: [{ agentTerminalHandle: "term_w", dispatchStatus: "running" }] }],
    })
    assert.equal((await send("--body", "x", "--spec", join(tmp, "next.md"))).code, 1)
    assert.deepEqual(lines("orca terminal close"), [])
    assert.ok(lines("orca orchestration worker-list").at(-1)?.includes("--cursor page2"), logText())
  })

  test("다음 페이지를 가리키는 값이 없거나 되풀이되면 활성 dispatch 가 없다고 보지 않고 닫지 않는다", async () => {
    const page = (nextCursor?: string) => ({ workers: [], page: { hasMore: true, nextCursor } })
    for (const worker_pages of [[page()], [page("page2"), page("page2")]]) {
      restartSetup({ worker_pages })
      const r = await send("--spec", join(tmp, "next.md"))
      assert.equal(r.code, 5, both(r))
      assert.match(r.stdout, /다음 페이지를 확인하지 못했다/)
    }
    assert.deepEqual(lines("orca terminal close"), [])
    assert.equal(lines("launch").length, 2)
  })

  test("다른 터미널의 활성 dispatch 와 이 터미널의 끝난 dispatch 는 다시 띄우기를 막지 않는다", async () => {
    restartSetup({
      workers: [
        { dispatchStatus: "running", agentTerminalHandle: "term_other" },
        { dispatchStatus: "completed", agentTerminalHandle: "term_w" },
      ],
    })
    withResource({ ownerDispatchId: "ctx_1" })
    const r = await send("--spec", join(tmp, "next.md"), "--not-main", "직접 한다")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca terminal close"), ["orca terminal close --terminal term_w"])
    assert.equal(
      lines("launch").at(-1),
      `launch --spec ${join(tmp, "next.md")} --worktree /w/feat --run run_x --follows ctx_1 --not-main 직접 한다 -- --agent codex --model original-model --effort high`,
    )
  })

  test("터미널을 닫은 뒤 새로 띄우지 못하면 실패로 알린다", async () => {
    restartSetup()
    launchFake = (args, fakeEnv) => (logLaunch(args, fakeEnv), { code: args.includes("--terminal") ? 3 : 1, stdout: "" })
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 1)
    assert.equal(lines("launch").length, 2)
  })

  test("해제된 터미널도 닫지 않는다", async () => {
    restartSetup()
    withResource({ ownerDispatchId: "ctx_1", ownershipState: "released" })
    assert.equal((await send("--spec", join(tmp, "next.md"))).code, 1)
    assert.deepEqual(lines("orca terminal close"), [])
  })

  test("사용자가 보유한 터미널은 닫지 않고 직접 할 명령을 알린다", async () => {
    restartSetup()
    withResource({ ownerDispatchId: "ctx_1", ownershipState: "user_owned" })
    const r = await send("--body", "x", "--spec", join(tmp, "next.md"))
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /orca terminal close --terminal term_w/)
    assert.match(r.stdout, /orca terminal read --terminal term_w/)
    assert.ok(r.stdout.includes(`${LAUNCH_HINT} --spec ${join(tmp, "next.md")} --worktree /w/feat (--terminal 없이) 로 띄우기`), r.stdout)
    assert.deepEqual(lines("orca terminal close"), [])
  })
})

describe("입력 경로 제거", () => {
  test("handle 이 없어도 전송에 성공하고 nudge 를 실행하지 않는다", async () => {
    const dispatches = worker("dispatched")
    delete dispatches.ctx_1.worker.agentTerminalHandle
    state({ dispatches })
    env.FAKE_EXIT = "4"
    const r = await send("--body", "계속", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("nudge"), [])
    assert.deepEqual(lines("orca terminal send"), [])
  })
})

describe("옵션 접두", () => {
  test("고유 접두는 펼치고 여러 옵션에 맞는 접두는 사용법 오류 2 다", async () => {
    state({ dispatches: worker("dispatched") })
    const r = await send("--body", "x", "--rep", "m_given")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration reply"), ["orca orchestration reply --id m_given --body x --run run_x --from run:run_x"])
    const ambiguous = await send("--bo", "x")
    assert.equal(ambiguous.code, 2, both(ambiguous))
    assert.match(ambiguous.stderr, /--bo 이 여러 옵션의 접두다: --body, --body-file/)
  })
})

describe("오류", () => {
  test("orca 가 실패하면 5 다", async () => {
    state({ fail: true })
    assert.equal((await send("--body", "x")).code, 5)
  })

  test("사용법 오류는 2 다", async () => {
    state({})
    assert.equal((await send()).code, 2)
    assert.equal((await send("--body", "a", "--body-file", "b")).code, 2)
    writeFileSync(join(tmp, "body.txt"), "본문 파일")
    assert.equal((await send("--body", "a", "--body-file", join(tmp, "body.txt"))).code, 2)
    assert.equal((await send("--body-file", "/nonexistent/b")).code, 2)
    assert.equal((await send("--body", "x", "--bogus")).code, 2)
  })
})

describe("짧은 출력", () => {
  beforeEach(() => {
    // 가짜 자식은 이어 받은 짧은 출력 신호를 찍는다. 신호를 넘기지 않으면 out= 이 빈다
    launchFake = (args, fakeEnv) => (logLaunch(args, fakeEnv), { code: 0, stdout: `LAUNCHED out=${fakeEnv.ORCH_OUTPUT ?? ""}\n` })
  })

  test("질문 ID 를 명시해 답하면 REPLIED 와 DELIVERED 만 낸다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
    env.ORCH_OUTPUT = "short"
    const r = await send("--body", "그렇게 한다", "--reply-to", "m_q")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(r.stdout.trim().split("\n"), ["REPLIED m_q msg_new", "DELIVERED msg_new"])
  })

  test("신호가 없으면 지금 줄이고 자식에도 신호가 없다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "dispatch:ctx_1", "question", 5)] })
    const r = await send("--body", "그렇게 한다")
    assert.match(r.stdout, /^replied: m_q 에 답했다/m)
    assert.match(r.stdout, /^delivered: Orca 가 msg_new/m)
  })

  test("끝난 dispatch 를 이어 띄우면 RESUMED 와 띄운 자식의 짧은 줄이고 자식에 신호를 넘긴다", async () => {
    state({ dispatches: worker("completed"), terminals: [{ handle: "term_w" }] })
    env.ORCH_OUTPUT = "short"
    const r = await send("--spec", join(tmp, "next.md"))
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(r.stdout.trim().split("\n"), ["RESUMED ctx_1 term_w", "LAUNCHED out=short"])
  })

  test("터미널이 닫혀 새로 띄우면 이어 쓴다고 하지 않고 새 worker 를 띄운다고 알린다", async () => {
    for (const handle of ["term_w", ""]) {
      const dispatches = worker("completed")
      dispatches.ctx_1.worker.agentTerminalHandle = handle
      state({ dispatches, terminals: [] })
      const full = await send("--spec", join(tmp, "next.md"))
      assert.equal(full.code, 0, both(full))
      assert.match(full.stdout, /^relaunch: 끝난 ctx_1 의 터미널이 닫혀 같은 워크트리에 새 worker 를 띄운다$/m)
      env.ORCH_OUTPUT = "short"
      const r = await send("--spec", join(tmp, "next.md"))
      env.ORCH_OUTPUT = undefined
      assert.deepEqual(r.stdout.trim().split("\n"), ["NOTE 끝난 ctx_1 의 터미널이 닫혀 같은 워크트리에 새 worker 를 띄운다", "LAUNCHED out=short"])
    }
  })

  test("끝난 dispatch 에 답만 달면 REPLIED 끝에 no-wake 를 붙인다", async () => {
    state({ dispatches: worker("succeeded"), terminals: [{ handle: "term_w" }] })
    env.ORCH_OUTPUT = "short"
    const r = await send("--body", "이렇게 한다", "--reply-to", "m_esc")
    assert.equal(r.code, 0, both(r))
    assert.equal(r.stdout.trim(), "REPLIED m_esc msg_new no-wake")
  })

  test("끝나고 터미널도 없는 dispatch 는 ENDED 다", async () => {
    state({ dispatches: worker("completed"), terminals: [] })
    env.ORCH_OUTPUT = "short"
    const r = await send("--body", "x")
    assert.equal(r.code, 3, both(r))
    assert.equal(splitNext(r.stdout.trim()).head, "ENDED ctx_1 completed no-terminal")
    assert.match(splitNext(r.stdout.trim()).action ?? "", /orch worker launch --spec/)
  })
})

describe("다른 Run 의 dispatch", () => {
  // 코디네이터는 run_mine 에 묶여 있고 worker 는 run_x 가 띄웠다
  const foreign = (extra: Json = {}) => state({ dispatches: worker("dispatched"), inbox: [], current_run: "run_mine", ...extra })

  test("dispatch 의 Run 으로 보내고 --from 은 붙이지 않는다", async () => {
    foreign()
    const r = await send("--body", "x", "--no-reply")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration send"), ["orca orchestration send --run run_x --to dispatch:ctx_1 --subject x --body x"])
    assert.match(r.stdout, /^note: ctx_1 는 다른 Run run_x 의 worker 다\(이 코디네이터는 run_mine\)/m)
    assert.match(r.stdout, /^sent: .*\(msg_sent\)$/m)
  })

  test("코디네이터가 묶인 Run 이면 다른 Run 으로 보지 않고, dispatch 의 Run 을 몰라도 그렇다", async () => {
    foreign({ current_run: "run_x" })
    const own = await send("--body", "x", "--no-reply")
    const unknown = worker("dispatched")
    delete unknown.ctx_1.dispatch.runId
    foreign({ dispatches: unknown })
    const none = await send("--body", "x", "--no-reply")
    assert.deepEqual([own.code, none.code], [0, 0], both(own) + both(none))
    assert.doesNotMatch(own.stdout + none.stdout, /다른 Run/)
    assert.deepEqual(lines("orca orchestration send"), [
      "orca orchestration send --run run_x --to dispatch:ctx_1 --subject x --body x --from run:run_x",
      "orca orchestration send --to dispatch:ctx_1 --subject x --body x",
    ])
  })

  test("--run 을 다른 값으로 줘도 dispatch 가 속한 Run 으로 보낸다", async () => {
    foreign()
    const r = await send("--body", "x", "--no-reply", "--run", "run_mine")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration send"), ["orca orchestration send --run run_x --to dispatch:ctx_1 --subject x --body x"])
    assert.match(r.stdout, /^note: --run run_mine 이 아니라 ctx_1 가 속한 Run run_x 로 보낸다/m)
  })

  test("후보를 찾을 때 check --run 을 부르지 않고 그 Run 의 메일함을 읽는다", async () => {
    foreign({ inbox: [{ ...message("m_q", "term_w", "question"), run_id: "run_x" }] })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration check"), [])
    assert.ok(lines("orca orchestration inbox").includes("orca orchestration inbox --terminal run:run_x --limit 200"), logText())
    assert.match(lines("orca orchestration reply")[0], /^orca orchestration reply --id m_q --body x --run run_x$/)
  })

  test("코디네이터 Run 을 모르는 채 check --run 이 consumer_fenced 로 막혀도 inbox 로 이어 간다", async () => {
    state({ dispatches: worker("dispatched"), inbox: [message("m_q", "term_w", "question")], check_fenced: true })
    const r = await send("--body", "x")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^note: check --run run_x 이 막혀 inbox 로 읽는다: .*consumer_fenced/m)
    assert.match(r.stdout, /^replied: m_q 에 답했다/m)
  })

  test("Orca 오류는 code 와 message 를 한 줄로 낸다", async () => {
    foreign({ send_error: true })
    const r = await send("--body", "x", "--no-reply")
    assert.equal(r.code, 5, both(r))
    assert.match(r.stdout, /^send-to-worker: orca orchestration send 실패: dispatch_run_mismatch: Dispatch ctx_1 belongs to Run run_x, not run_y\.$/m)
  })
})

// 클라우드 작업의 id 를 주면 Orca 를 부르지 않고 그 세션에 보낸다. claude 는 가짜가 답한다
describe("클라우드 작업에 보내기", () => {
  let world: CloudWorld
  let told: { argv: string[]; opts: RunOptions }[]
  let reply: RunResult
  beforeEach(() => {
    world = cloudWorld()
    told = []
    reply = { code: 0, stdout: "sent", stderr: "", timedOut: false }
    world.extra = (argv, opts) => {
      if (argv[0] !== "claude") return null
      // 보내기 전에 적었는지 본다. 보내다 끊기면 이 기록이 남는다
      assert.equal(row().order?.outcome, "unknown")
      told.push({ argv, opts })
      return reply
    }
    world.run(() => mkdirSync(cloudClone("octo/app"), { recursive: true }))
  })
  afterEach(() => world.close())
  const put = (edit: Partial<CloudRecord> = {}, repo = world.repo) =>
    world.run(() => editCloudRecords(repo, (rows) => void rows.push(cloudRow("a", repo, { state: "running", url: "https://claude.ai/code/session_fake01", ...edit }))))
  const row = () => cloudRecords(world.repo)[0]
  const cloud = (...args: string[]) => inProcess(() => world.run(() => cliMain(["--dispatch", "a", "--not-main", "테스트", ...args])), { cwd: world.repo })

  lockTest("추가 지시라는 말을 앞에 붙여 그 세션에 보내고, 목록에는 본문 없이 종류와 시각과 결과만 남긴다", async () => {
    put()
    const r = await cloud("--body", "본문비밀을 고친다")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^CLOUD-SENT a /)
    assert.equal(told.length, 1)
    const { argv } = told[0]
    assert.deepEqual([argv[0], argv[1], argv.slice(3)], ["claude", "-p", ["--cloud", "session_fake01"]])
    assert.match(argv[2], /^메인이 보내는 추가 지시다\. 하던 일을 멈추지 말고 이어 가면서[^\n]*브랜치와 PR 을 새로 만들지 않는다\.\n\n본문비밀을 고친다$/)
    assert.match(cloudLine(row()), / 마지막 지시 메인 \S+Z 보냄 /)
    assert.doesNotMatch(JSON.stringify(row()), /본문비밀/)
    assert.deepEqual(
      world.refused.filter((args) => args.includes("orchestration") && args.includes("send")),
      [],
    )
  })

  lockTest("본문 파일도 보내고, 보내지 못함은 1, 갔는지 모름은 4 로 나누며 다시 보내지 않는다", async () => {
    put()
    const file = join(world.root, "body.md")
    writeFileSync(file, "파일의 지시")
    reply = { code: 1, stdout: "", stderr: "Error: session session_fake01 is archived", timedOut: false }
    const refused = await cloud("--body-file", file)
    assert.equal(refused.code, 1, both(refused))
    assert.match(refused.stdout, /^CLOUD-FAILED a .*종료 코드 1.*archived/)
    assert.doesNotMatch(refused.stdout, /session_fake01/)
    assert.match(told[0].argv[2], /파일의 지시$/)
    reply = { code: 124, stdout: "", stderr: "", timedOut: true }
    const unknown = await cloud("--body", "x")
    assert.equal(unknown.code, 4, both(unknown))
    assert.match(unknown.stdout, /^CLOUD-UNKNOWN a .*자동으로 다시 보내지 않는다/)
    assert.equal(told.length, 2)
    assert.match(cloudLine(row()), / 마지막 지시 메인 \S+Z 갔는지 모름\(/)
  })

  lockTest("함수로 보내다 시한이 끝나면 세션에 가지 않은 것이 확실할 때만 보내지 않았다고 알린다", async (t) => {
    put()
    const now = performance.now.bind(performance)
    t.mock.method(performance, "now", () => now() + (told.length ? 3_600_000 : 0))
    const timed = async (timeoutMs: number) => {
      let result: SentResult | undefined
      await inProcess(() => world.run(async () => ((result = await sendToWorker(["--dispatch", "a", "--not-main", "테스트", "--body", "x"], { timeoutMs })), 0)), { cwd: world.repo })
      return [result?.code, result?.unsent]
    }
    assert.deepEqual([await timed(0), told.length], [[124, true], 0])
    assert.equal(row().order, undefined, "보내지 않은 지시를 갔는지 모르는 지시로 적지 않는다")
    reply = { code: 1, stdout: "", stderr: "Error: session session_fake01 is archived", timedOut: false }
    assert.deepEqual([await timed(600_000), told.length], [[124, true], 1])
    told = []
    reply = { code: 0, stdout: "sent", stderr: "", timedOut: false }
    assert.deepEqual([await timed(600_000), told.length], [[124, undefined], 1])
  })

  lockTest("보내지 못한 지시는 앞서 보낸 시각을 남기고, 보내는 사이 다른 지시가 기록을 덮어도 실패한 시각은 남기지 않는다", async () => {
    put()
    assert.equal((await cloud("--body", "첫째")).code, 0)
    const first = row().order!.at
    assert.ok(!("earlier" in row().order!))
    reply = { code: 1, stdout: "", stderr: "Error: archived", timedOut: false }
    assert.equal((await cloud("--body", "둘째")).code, 1)
    assert.deepEqual([row().order?.outcome, row().order?.earlier], ["failed", [first]])
    assert.match(cloudLine(row()), / 마지막 지시 메인 \S+Z 보내지 못함\(/)
    // 셋째를 보내는 사이 루프가 넷째를 보내다 실패했다. 셋째는 그때 결과를 몰라 앞 시각의 목록에 든다
    const extra = world.extra!
    world.extra = (argv, opts) => {
      const got = extra(argv, opts)
      if (argv[0] === "claude" && row().order?.kind === "main") {
        const third = row().order!.at
        assert.equal(sendOrder(world.repo, row(), "ci", "넷째").outcome, "failed")
        assert.deepEqual(row().order?.earlier, [first, third])
      }
      return got
    }
    assert.equal((await cloud("--body", "셋째")).code, 1)
    assert.deepEqual([row().order?.kind, row().order?.earlier], ["ci", [first]])
  })

  lockTest("담당 저장소의 작업은 메인 저장소에서 --repo 없이 부르면 찾아 보내고, --repo 는 사용법 오류다", async () => {
    const hub = world.addRepo("hub")
    world.config({ pipeline: { main_repos: [world.repo] } }, hub)
    const id = "11111111-2222-4333-8444-555555555555"
    const base = cloudRow(id, world.repo, { state: "running", url: "https://claude.ai/code/session_fake01" })
    world.run(() => editCloudRecords(world.repo, (rows) => void rows.push(base)))
    const from = (...args: string[]) => inProcess(() => world.run(() => cliMain(["--dispatch", id, "--body", "x", "--not-main", "테스트", ...args])), { cwd: hub })
    const wrong = await from("--repo", world.repo)
    assert.equal(wrong.code, 2, both(wrong))
    assert.deepEqual(told, [])
    const r = await from()
    assert.equal(r.code, 0, both(r))
    assert.equal(told.length, 1)
  })

  lockTest("다른 작업이 앞에 있어도 준 id 의 세션에만 보내고, 우회 이유가 비었거나 --run 을 주면 보내지 않는다", async () => {
    world.run(() => editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", url: "https://claude.ai/code/session_other" }))))
    put()
    const extra = world.extra!
    world.extra = (argv, opts) => {
      if (argv[0] !== "claude") return null
      told.push({ argv, opts })
      return reply
    }
    for (const args of [
      ["--not-main", " "],
      ["--run", "run_x"],
    ])
      assert.equal((await cloud("--body", "x", ...args)).code, 2)
    assert.deepEqual(told, [])
    assert.equal((await cloud("--body", "x")).code, 0)
    assert.deepEqual(
      told.map(({ argv }) => argv.at(-1)),
      ["session_fake01"],
    )
    world.extra = extra
    // 진입점이 채운 Run 은 사람이 준 것이 아니라 막지 않는다
    process.env.ORCH_CONTEXT = "run=run_x"
    world.extra = () => null
    try {
      assert.doesNotMatch((await cloud("--body", "x", "--run", "run_x")).stderr, /--run 를 쓰지 않는다/)
    } finally {
      delete process.env.ORCH_CONTEXT
    }
  })

  lockTest("담당 저장소가 여럿이면 준 id 의 기록이 있는 저장소의 세션에만 보낸다", async () => {
    const hub = world.addRepo("hub")
    const first = world.addRepo("first")
    world.config({ cloud: { enabled: true } }, first)
    world.config({ pipeline: { main_repos: [first, world.repo] } }, hub)
    const id = "11111111-2222-4333-8444-555555555555"
    const other = "99999999-2222-4333-8444-555555555555"
    world.run(() => editCloudRecords(first, (rows) => void rows.push(cloudRow(other, first, { state: "running", url: "https://claude.ai/code/session_other" }))))
    world.run(() => editCloudRecords(world.repo, (rows) => void rows.push(cloudRow(id, world.repo, { state: "running", url: "https://claude.ai/code/session_fake01" }))))
    const r = await inProcess(() => world.run(() => cliMain(["--dispatch", id, "--body", "x", "--not-main", "테스트"])), { cwd: hub })
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(
      told.map(({ argv }) => argv.at(-1)),
      ["session_fake01"],
    )
  })

  lockTest("끝난 작업, 시작하는 중인 작업, 맞지 않는 옵션, 빈 글은 보내지 않고 이유를 한 줄로 낸다", async () => {
    put({ state: "ended", endedAt: 2 })
    const ended = await cloud("--body", "x")
    assert.equal(ended.code, 3, both(ended))
    assert.match(ended.stdout, /^CLOUD-ENDED a [^\n]*\n$/)
    world.run(() => editCloudRecords(world.repo, (rows) => void (rows[0].state = "starting")))
    assert.equal((await cloud("--body", "x")).code, 1)
    world.run(() => editCloudRecords(world.repo, (rows) => void (rows[0].state = "running")))
    const wrong = await cloud("--body", "x", "--no-reply")
    assert.equal(wrong.code, 2, both(wrong))
    assert.match(wrong.stderr, /^send-to-worker: 클라우드 작업에는 --no-reply 를 쓰지 않는다[^\n]*\n$/)
    assert.equal((await cloud("--body", " ")).code, 2)
    assert.deepEqual(told, [])
  })
})

describe("진입점", () => {
  test("orch worker send 는 send-to-worker.ts 를 dispatch, Run, 본문으로 부른다", async () => {
    const r = await throughEntry((start) => orch(["worker", "send", "--dispatch", "ctx_1", "--run", "run_x", "--body", "확인해 줘"], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["worker/send-to-worker.ts", ["--dispatch", "ctx_1", "--run", "run_x", "--body", "확인해 줘"]]],
    )
  })

  test("orch worker launch 는 launch-worker.ts 를 지시서와 저장소로 부른다", async () => {
    const r = await throughEntry((start) => orch(["worker", "launch", "--spec", join(tmp, "next.md"), "--repo", tmp, "--run", "run_x"], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => s.script),
      ["worker/launch-worker.ts"],
    )
    assert.deepEqual(r.started[0].args, ["--spec", join(tmp, "next.md"), "--repo", tmp, "--run", "run_x"])
  })
})

describe("Codex 주간 상한에 이른 컴퓨터의 Codex worker", () => {
  const delivered = () => received.filter((args) => args[0] === "orchestration" && ["send", "reply"].includes(args[1]))

  // 상한은 이 컴퓨터에서 도는 worker 만 본다. 그래서 워크트리를 실제 폴더로 둔다
  function capped(status: string, agent = "codex", weekly: Parameters<typeof codexWeekly>[1] = {}): void {
    env.ORCH_MACHINE_CONFIG = join(tmp, "machine.json")
    codexWeekly(env, weekly)
    const wt = join(tmp, "wt")
    mkdirSync(wt, { recursive: true })
    const dispatches = worker(status)
    dispatches.ctx_1.worker.worktreeId = `repo::${wt}`
    dispatches.ctx_1.worker.startOptions = { launch: { effective: { agent, model: "m", effort: "medium" } } }
    state({ dispatches, terminals: [], inbox: [message("m_q", "dispatch:ctx_1", "question", 5)], receipt: { message: { id: "msg_sent" } } })
  }

  for (const [label, args] of [
    ["새 지시", ["--body", "고쳐 줘", "--no-reply"]],
    ["질문의 답", ["--body", "그렇게 한다", "--reply-to", "m_q"]],
    ["결정 수락 답", ["--body", DECISION_ACK, "--reply-to", "m_q"]],
  ] as [string, string[]][])
    test(`도는 worker 에게 ${label}을 보내지 않고 닫기와 relaunch 를 안내한다`, async () => {
      capped("running")
      const r = await send(...args)
      assert.equal(r.code, 6, both(r))
      assert.match(r.stdout, /Codex 주간 사용량 88% 가 설정 상한 70% 에 이르렀다/)
      assert.match(r.stdout, /worker-release --dispatch ctx_1/)
      assert.match(r.stdout, /orch worker relaunch --dispatch ctx_1 --working-ack/)
      assert.deepEqual(delivered(), [])
    })

  test("일을 끝내고 기다리는 worker 에게 답장을 보내지 않고 다른 제공자로 이어 가는 명령을 안내한다", async () => {
    capped("completed")
    const r = await send("--body", "고쳐 줘", "--reply-to", "m_q")
    assert.equal(r.code, 3, both(r))
    assert.match(r.stdout, /worker-release --dispatch ctx_1.*orch worker send --dispatch ctx_1 --spec/)
    assert.deepEqual(delivered(), [])
  })

  for (const open of [true, false])
    test(`끝난 worker 에 후속 지시서를 보내면 그 세션을 깨우지 않고 새로 띄운다(터미널 ${open ? "열림" : "닫힘"})`, async () => {
      capped("completed")
      if (open) state({ ...readState(), terminals: [{ handle: "term_w" }] })
      const r = await send("--spec", join(tmp, "next.md"), "--body", "고쳐 줘", "--reply-to", "m_q")
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(delivered(), [])
      assert.equal(lines("orca terminal close").length, open ? 1 : 0, "남은 터미널이 새 띄우기를 막지 않게 닫는다")
      const launched = lines("launch ")
      assert.equal(launched.length, 1)
      assert.doesNotMatch(launched[0], /--terminal/)
    })

  for (const [label, agent, weekly] of [
    ["Claude worker 에게는", "claude", {}],
    ["상한을 정하지 않은 컴퓨터에서는", "codex", { cap: null }],
    ["사용량이 상한보다 낮으면", "codex", { used: 69 }],
    ["초기화 시각이 지난 값이면", "codex", { now: Date.now(), state: { reading: { account: "system-default", used: 95, resets_at: Date.now() - 1000, at: Date.now() } } }],
    ["사용량을 읽지 못했으면", "codex", { state: { reading: null, error: "읽지 못했다" } }],
  ] as [string, string, Parameters<typeof codexWeekly>[1]][])
    test(`${label} 그대로 보낸다`, async () => {
      capped("running", agent, weekly)
      const r = await send("--body", "고쳐 줘", "--no-reply")
      assert.equal(r.code, 0, both(r))
      assert.equal(delivered().length, 1)
    })

  test("루프가 보내다 거절된 것은 다른 제공자로 바꿀 목록에 남고, 머지됨 같은 알림은 남지 않는다", async () => {
    capped("running")
    takeCapRefusals()
    const call = (settled: boolean) =>
      inProcess(() => faked(async () => (await sendToWorker(["--dispatch", "ctx_1", "--body", "고쳐 줘", "--no-reply"], { timeoutMs: 60_000, settled })).code), { env, runner, cwd: tmp })
    assert.equal((await call(true)).code, 6)
    assert.deepEqual(takeCapRefusals(), [])
    assert.equal((await call(false)).code, 6)
    assert.deepEqual(takeCapRefusals(), ["ctx_1"])
  })
})
