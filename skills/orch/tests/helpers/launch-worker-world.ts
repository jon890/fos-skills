// launch-worker 테스트 파일들이 함께 쓰는 준비와 도우미. 테스트 파일마다 useLaunchWorld() 를 한 번 부른다.
// 가짜 orca 는 상태 파일(FAKE_STATE)로 움직이고 받은 인자를 FAKE_LOG 에 적는다. make-worktree 도 가짜다. Orca 에는 닿지 않는다.
// launch-worker.spec.ts 를 나누며 뺐다. 실행기가 나눈 파일들을 동시에 돌려 한 파일이 전체 실행의 끝을 붙잡지 않게 한다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { after, afterEach, before, beforeEach } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { selectionsOf } from "../../scripts/lib/spec/spec.ts"
import { workerPathWithOrch } from "../fixtures/worker-orch.ts"
import { launchRunner, serve } from "../fixtures/launch-worker-run.ts"
import { callIn, type Bins, type HookFake } from "./queue-world.ts"
import { REFUSES_FROM } from "./orca-flags.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withLocker } from "../../scripts/lib/flock.ts"
import { withRun, type RunOptions, type RunResult } from "../../scripts/lib/proc.ts"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { withProbe } from "../../scripts/lib/distribution/multi-mac-policy.ts"
import { sshConfigFake } from "../fixtures/multi-mac.ts"
import { fileHash } from "../../scripts/worker/launch-worker.ts"
import { ownMark } from "../../scripts/lib/spec/common-document.ts"
import { FAKE_LINT_ENV, fakeLintValue } from "../fixtures/fake-spec-lint.ts"

let git: MemoryGit
let probedFiles: string[] = []

export function useGit(memory: MemoryGit): void {
  git = memory
}

let bins: Bins
let hooks: Record<string, HookFake>
export const result = (code = 0, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

export function gitCommand(args: string[], opts: RunOptions = {}) {
  // 독립 워크트리로 쓰는 임시 폴더에서 바깥의 테스트 저장소를 찾아 올라가지 않는다.
  const dir = args[0] === "-C" ? resolve(args[1]) : resolve(opts.cwd ?? process.cwd())
  if (dir.startsWith(`${tmp}/`) && env?.GIT_CEILING_DIRECTORIES?.split(delimiter).includes(tmp) && args[0] !== "init") {
    let current = dir
    while (current !== tmp && !existsSync(join(current, ".git"))) current = dirname(current)
    if (current === tmp) return result(128, "", "fatal: not a git repository\n")
  }
  const call = { ...opts, env: { ...env, ...opts.env } }
  if (args.at(-2) === "--git-path" && args.at(-1) === "review-launch.json") {
    // MemoryGit 은 --git-path 를 공용 Git 디렉터리로 푼다. 리뷰 표지는 각 워크트리의 관리 폴더에 있다.
    const done = git.run(["-C", dir, "rev-parse", "--absolute-git-dir"], call)
    return done.code === 0 ? { ...done, stdout: `${join(done.stdout.trim(), args.at(-1)!)}\n` } : done
  }
  if (args.includes("--porcelain") && args.includes("--untracked-files=all")) {
    const done = git.run([...args, "-z"], call)
    return { ...done, stdout: done.stdout.replaceAll("\0", "\n") }
  }
  if (args.includes("ls-remote") && args.includes("--exit-code")) {
    const done = git.run(
      args.filter((arg) => arg !== "--exit-code"),
      call,
    )
    return done.code === 0 && !done.stdout ? { ...done, code: 2 } : done
  }
  return git.run(args, call)
}

export function withWorldGit<T>(action: () => T): T {
  return withRun(
    (argv, opts) => {
      if (argv[0] === "git") return gitCommand(argv.slice(1), opts)
      // loop.json 의 pid 를 이 테스트 프로세스로 두어 살아 있는 루프를 나타내므로 루프의 명령줄로 답한다
      if (argv[0] === "ps" && argv.includes("-p")) return Number(argv[argv.indexOf("-p") + 1]) === process.pid ? result(0, "node orch-loop.ts --foreground\n") : result(1)
      throw new Error(`가짜가 없는 명령: ${argv.join(" ")}`)
    },
    () => withGitExec(gitCommand, action),
  )
}

export function command(name: string, run: (argv: string[], opts: RunOptions) => RunResult): void {
  bins[name] = run
}

// 가짜 orca 의 답 하나를 바꾼다. reply 가 null 이면 상태 파일로 움직이는 본래 가짜가 답한다. 조회 실패처럼 상태 파일로 만들 수 없는 답에 쓴다
export function orcaReply(reply: (args: string[], opts: RunOptions) => RunResult | null): void {
  const usual = bins.orca
  assert.ok(typeof usual === "function")
  bins.orca = (argv, opts) => reply(argv.slice(1), opts) ?? usual(argv, opts)
}

export function hook(event: string, run: HookFake): void {
  hooks[`${event}.ts`] = run
}

export function makeWorktree(dir: string, args?: string[]): void {
  command("bash", (argv, opts) => {
    if (argv[1] === "-c") {
      const action = prepared[argv[2]]
      if (action) return action(argv, opts)
      const exit = /^exit (\d+)$/.exec(argv[2])
      if (exit) return result(Number(exit[1]))
      throw new Error(`가짜가 없는 셸 명령: ${argv[2]}`)
    }
    const external = scripts[argv[1]]
    if (external) return external(argv.slice(2), opts)
    assert.equal(argv[1], env.MAKE_WORKTREE)
    appendFileSync(log, `make ${argv.slice(2).join(" ")}\n`)
    if (args) {
      const done = gitCommand(args)
      if (done.code !== 0) return done
    } else mkdirSync(dir, { recursive: true })
    return result(0, `${dir}\n`)
  })
}

let prepared: Record<string, (argv: string[], opts: RunOptions) => RunResult>
let scripts: Record<string, (argv: string[], opts: RunOptions) => RunResult>

export function shellScript(file: string, run: (args: string[], opts: RunOptions) => RunResult): void {
  scripts[file] = run
}

export function prepare(command: string, run: (argv: string[], opts: RunOptions) => RunResult): string {
  prepared[command] = run
  return command
}

// 상태 파일로 움직이는 가짜 orca. 받은 인자를 한 줄씩 기록한다. 확장자가 없어 타입 문법 없이 쓴다.
// macOS 에서 파이프로 가는 process.stdout 쓰기는 비동기라 process.exit 가 출력을 자를 수 있어 writeSync 로 쓴다.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const file = process.env.FAKE_STATE
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
const args = process.argv.slice(2).filter((a) => a !== '--json' && a !== '--full')
fs.appendFileSync(process.env.FAKE_LOG, 'orca ' + args.join(' ') + '\\n')
// --full 없이 부른 orchestration 명령은 따로 적는다. Orca 1.4.246 의 줄인 보기는 판정에 쓰는 키를 뺀다
if (args[0] === 'orchestration' && !process.argv.includes('--full')) fs.appendFileSync(process.env.FAKE_LOG + '.concise', args.join(' ') + '\\n')
function out(result, code = 0) {
  fs.writeFileSync(file, JSON.stringify(state))
  fs.writeSync(1, JSON.stringify({ ok: code === 0, result }) + '\\n')
  process.exit(code)
}
function opt(name) {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : null
}
const is = (a, b) => args[0] === a && args[1] === b
if (state.fail) {
  fs.writeSync(1, 'boom\\n')
  process.exit(1)
}
const joined = args.filter((a) => a.startsWith('--') && a.includes(' '))
if (joined.length) {
  fs.writeSync(1, 'Unknown flag ' + joined[0] + '\\n')
  process.exit(1)
}
// 실제 Orca 가 --from 을 받지 않는 명령이다(orca-flags.ts)
if (args[0] === 'orchestration' && ${JSON.stringify(REFUSES_FROM)}.includes(args[1]) && args.includes('--from')) {
  fs.writeSync(1, JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'Unknown flag --from for command: orchestration ' + args[1] } }) + '\\n')
  process.exit(1)
}
if (state.main_guard && is('orchestration', 'run-list')) out({ runs: [{ id: 'main', coordinator_handle: 'tm' }] })
if (is('orchestration', 'run-list')) out({ runs: state.capacity_runs || [] })
if (state.main_guard && is('orchestration', 'run-current')) out({ run: { id: 'other' } })
if (state.main_guard && is('orchestration', 'send')) out({ message: { id: 'notice' } })
if (is('account', 'list')) {
  if (state.account_list) out(state.account_list)
  const only = opt('--agent')
  const listed = {}
  for (const provider of only ? [only] : ['claude', 'codex']) {
    const scheduled = state.account_schedule?.[provider]
    const account = scheduled?.length ? scheduled.shift() : state.accounts?.[provider]
    if (account) listed[provider] = account
  }
  if (!Object.keys(listed).length) out({}, 1)
  out(only ? listed[only] : { ...listed, rateLimits: { claude: listed.claude?.rateLimits } })
}
if (is('worktree', 'list')) {
  const lists = state.worktree_lists
  const paths = lists && lists.length ? lists.shift() : (process.env.FAKE_WT_DEFAULT || '').split(':').filter(Boolean)
  out({ worktrees: paths.map((p) => ({ path: p })) })
}
// repo_missing 은 등록되지 않은 저장소에 실제 Orca 가 주는 봉투, repo_show_fails 는 Orca 를 읽지 못한 경우다
if (is('repo', 'show') && (state.repo_missing || state.repo_show_fails)) {
  fs.writeSync(1, JSON.stringify(state.repo_missing ? { ok: false, error: { code: 'repo_not_found', message: 'repo_not_found' } } : { ok: false, error: { code: 'runtime_unavailable' } }) + '\\n')
  process.exit(1)
}
if (is('repo', 'show')) out({ repo: { externalWorktreeVisibility: state.visibility || 'hide' } })
if (is('repo', 'list')) out({ repos: state.repos || [] })
if (is('terminal', 'list')) out({ terminals: state.terminals || [] })
if (is('terminal', 'create')) out(state.create_fails ? { error: 'remote unreachable' } : { terminal: { handle: 'term_probe' } }, state.create_fails ? 1 : 0)
if (is('terminal', 'read') && state.screen) out({ terminal: { tail: state.screen } })
if (is('terminal', 'close')) out({}, state.close_fails ? 1 : 0)
if (is('orchestration', 'worker-start')) {
  if (state.start_errors && state.start_errors.length) out({ error: state.start_errors.shift() }, 1)
  if (state.start_error_obj) {
    fs.writeSync(1, JSON.stringify({ ok: false, error: state.start_error_obj }) + '\\n')
    process.exit(1)
  }
  if (state.start_fails) out({ failedStage: 'agent_readiness' }, 1)
  // dispatch 와 Task 까지 만든 뒤 실패한 시작의 receipt(Orca 의 실패 receipt 꼴)
  if (state.start_fail_receipt) out(state.start_fail_receipt, 1)
  const id = state.next_ids.shift()
  if (state.remove_spec) fs.unlinkSync(state.remove_spec)
  out({ dispatch: { id, taskId: 'task_1' }, launch: { effective: state.effective || {} } })
}
if (is('orchestration', 'worker-show')) {
  const d = state.dispatches[opt('--dispatch')]
  // worker 가 워크트리에 파일을 만든 것처럼 한다(일하는 흔적)
  if (state.touch) fs.writeFileSync(state.touch, 'x')
  // 줄인 보기처럼 단계를 맨 위 stage 에 둔다
  if ('flat' in d) out({ dispatchId: opt('--dispatch'), stage: d.flat })
  const stages = d.stages || []
  const stage = stages.length > 1 ? stages.shift() : stages[0] || 'input_accepted'
  out({ dispatch: d.dispatch, worker: Object.assign({}, d.worker || {}, { stage }), terminalResource: d.terminalResource || {} })
}
if (is('orchestration', 'worker-abandon')) out({})
if (is('orchestration', 'worker-list')) out({ workers: state.workers || [], scope: { source: opt('--run') ? 'flag' : 'all' } })
if (is('orchestration', 'task-list')) out({ tasks: state.tasks || [], scope: { source: 'all' } })
process.exit(3)
`

// CI 에는 git 작성자 설정이 없고, 로컬의 전역 설정은 결과를 바꿀 수 있어 고정한다.
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
}

export let binDir: string
export let tmp: string
export let spec: string
export let worktree: string
export let log: string
export let stateFile: string
export let env: NodeJS.ProcessEnv

// 테스트 파일마다 한 번 부른다. 가짜 orca 폴더를 파일마다, 임시 폴더와 환경을 테스트마다 새로 만들고 끝나면 지운다
let ceiling: string | undefined

// --repo 는 작업 트리 루트여야 한다(lib/coordinator/main-coordinator.ts 의 resolveRepoArg). 그 폴더를 --repo 로 주는 테스트가 기록을 쓰기 전에 부른다
// 테스트가 만든 파일이 커밋 안 된 변경 거부에 걸리지 않게 모든 파일을 git 이 무시하게 한다
export function gitRepo(dir: string): void {
  assert.equal(gitCommand(["init", "-q", "-b", "main", dir]).code, 0)
  mkdirSync(join(dir, ".git", "info"), { recursive: true })
  writeFileSync(join(dir, ".git", "info", "exclude"), "*\n")
}

export function useLaunchWorld(): void {
  before(() => {
    binDir = realpathSync(mkdtempSync(join(tmpdir(), "launch-worker-bin-")))
    linkBin(binDir, "orca", FAKE_ORCA.replace(/^#![^\n]*\n/, ""))
  })
  after(() => rmSync(binDir, { recursive: true, force: true }))

  beforeEach(() => {
    git = new MemoryGit()
    prepared = {}
    scripts = {}
    hooks = {}
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "launch-worker-")))
    stateFile = join(tmp, "state.json")
    log = join(tmp, "log.txt")
    spec = join(tmp, "spec.md")
    writeFileSync(spec, "# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n")
    // 공통 지시서를 정리한 저장소를 기본으로 둔다. 칸이 없는 작은 틀이라 값이 빠졌다는 경고가 다른 출력에 섞이지 않는다
    writeFileSync(join(tmp, "spec-common.md"), `${ownMark()}\n- 저장소 고유 규칙\n`)
    writeFileSync(join(tmp, "template.md"), "- 공통 규칙이다. <!-- orch-rule: verify -->\n")
    probedFiles = []
    worktree = join(tmp, "wt")
    mkdirSync(worktree)
    // --repo 는 작업 트리 루트여야 한다(lib/coordinator/main-coordinator.ts 의 resolveRepoArg). 하위 폴더는 GIT_CEILING_DIRECTORIES 가 이 저장소를 보지 않게 막는다
    // 테스트 프로세스가 직접 읽는 기록(launchHistory(worktree) 같은 것)도 하위 폴더에서 이 저장소를 보지 않게 막는다
    ceiling = process.env.GIT_CEILING_DIRECTORIES
    process.env.GIT_CEILING_DIRECTORIES = tmp
    const make = join(tmp, "make-worktree.sh")
    env = {
      ...process.env,
      ...GIT_ENV,
      HOME: worktree,
      // 가짜 orca 의 #! 줄과 launch-worker 가 부르는 spec-line 이 이 테스트의 node 를 쓰게 한다
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
      NODE_BIN: process.execPath,
      // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
      GIT_CEILING_DIRECTORIES: tmp,
      ORCA: join(binDir, "orca"),
      // 실제 codex 의 모델 목록에 기대지 않게 없는 실행 파일로 고정한다(검사 불능이라 경고만 나온다)
      CODEX_BIN: join(tmp, "no-codex"),
      // Orca 계정 조회(orca account list)를 부르지 않고 셸의 codex 환경을 쓴다. 계정 홈 판정은 model-generation.spec.ts 가 본다
      ORCH_WORKER_CODEX_HOME: "",
      // 직접 고른 옛 세대 판정이 이 기계의 모델 감지 기록을 읽지 않게 한다
      ORCH_MACHINE_DIR: join(tmp, "machine"),
      ORCH_MACHINE_CONFIG: join(tmp, "machine.json"),
      ORCH_CAPACITY_FORCE: "open",
      SPEC_TEMPLATE: join(tmp, "template.md"),
      FAKE_STATE: stateFile,
      FAKE_LOG: log,
      MAKE_WORKTREE: make,
      // 기본 지시서 검사는 발견이 없는 가짜다(fake-spec-lint.ts). 막는 경우는 「spec-lint 검사」 에서 따로 본다
      [FAKE_LINT_ENV]: fakeLintValue([]),
      // 실제 Orca 프로필에 기대지 않게 없는 폴더로 고정한다(Orca 없음이라 프로필 판정을 건너뛴다). 판정은 「claude 프로필 준비 판정」 에서 본다
      ORCA_CLAUDE_PROFILES: join(tmp, "no-profiles"),
      // 실제 Grok 명령과 결제 API 를 부르지 않도록 실행 파일과 인증 경로를 격리한다
      GROK_BIN: join(tmp, "no-grok"),
      GROK_HOME: join(tmp, "no-grok-home"),
      // 1등 계산(lib/usage/dashboard-data.ts 의 topFor)이 이 기계의 등록 저장소 기록을 읽지 않게 빈 목록으로 둔다
      ORCH_DASHBOARD_REPOS: "",
      // 이 기계의 셸 설정에 기대지 않게 worker 셸의 PATH 를 고정한다. 판정은 「worker 셸의 orch 판정」 에서 본다
      ORCH_WORKER_PATH: workerPathWithOrch(tmp),
      LAUNCH_POLL: "0",
      // 실제 Claude 세션 기록을 기다리지 않는다. 계열 이름으로 띄운 뒤의 모델 ID 읽기는 「모델 세대」 에서 본다
      LAUNCH_MODEL_WAIT: "0",
      LAUNCH_WT_POLL: "0",
      LAUNCH_WT_WAIT: "3",
      FAKE_WT_DEFAULT: `${worktree}:${tmp}/new:${tmp}/hookwt`,
    }
    delete env.ORCH_DIR
    assert.equal(gitCommand(["init", "-q", "-b", "main", tmp]).code, 0)
    const evaluate = launchRunner((argv) => result(127, "", `실행 파일 없음: ${argv[0]}`))
    bins = {
      git: (argv, opts) => gitCommand(argv.slice(1), opts),
      orca: (argv, opts) => {
        // 원격 확인 터미널. 명령이 묻는 두 파일의 해시를 이 컴퓨터의 파일로 답한다. state.remote_hash 는 원격 파일이 다르거나 없는 경우다
        if (argv[1] === "terminal" && argv[2] === "create") probedFiles = [...(argv[argv.indexOf("--command") + 1] ?? "").matchAll(/sha256sum ('[^']+'|\S+)/g)].map((m) => m[1].replaceAll("'", ""))
        if (argv[1] === "terminal" && argv[2] === "read" && argv.includes("term_probe")) {
          const state = JSON.parse(readFileSync(stateFile, "utf8"))
          if (state.read_delay && opts.timeoutMs && state.read_delay * 1000 > opts.timeoutMs) {
            appendFileSync(
              log,
              `orca ${argv
                .slice(1)
                .filter((a) => a !== "--json")
                .join(" ")}\n`,
            )
            return { ...result(124), timedOut: true }
          }
        }
        const done = evaluate(argv, opts)
        if (argv[1] !== "terminal" || argv[2] !== "read" || probedFiles.length === 0) return done
        const { remote_hash } = JSON.parse(readFileSync(stateFile, "utf8"))
        try {
          const shown = JSON.parse(done.stdout)
          if (Array.isArray(shown.result?.terminal?.tail))
            shown.result.terminal.tail.push(`__ORCH_HASH__ ${remote_hash ?? probedFiles.map((file) => (existsSync(file) ? fileHash(file) : "")).join(",")}`)
          return { ...done, stdout: JSON.stringify(shown) }
        } catch {
          return done
        }
      },
      codex: evaluate,
      "no-codex": () => result(127, "", `spawnSync ${env.CODEX_BIN} ENOENT`),
      "no-grok": evaluate,
      "fake-grok": evaluate,
      "ssh-add": () => result(1),
      lsof: () => result(),
      gh: (argv) => {
        assert.deepEqual(argv.slice(1), ["api", "user", "--jq", ".login"])
        const state = JSON.parse(readFileSync(env.GITHUB_ISSUES_STATE!, "utf8"))
        return result(0, `${env.GITHUB_ISSUES_LOGIN ?? state.login}\n`)
      },
      // process.pid 는 loop.json 에 적는 살아 있는 루프라 루프의 명령줄로 답한다(withWorldGit 과 같다)
      ps: (argv) => (argv.includes("-a") || !argv.includes("-p") ? result() : Number(argv[argv.indexOf("-p") + 1]) === process.pid ? result(0, "node orch-loop.ts --foreground\n") : result(1)),
      node: (argv, opts) => {
        if (argv[2]?.endsWith("/codex-hook-trust.ts") && argv[3] === "--list") {
          return evaluate([env.CODEX_BIN!, "hooks-list"], opts)
        }
        if (argv[1] === "--input-type=module" && argv[4]?.endsWith("/usage-api.js")) {
          const match = /\? '([^']+)' : null/.exec(readFileSync(fileURLToPath(argv[4]), "utf8"))
          assert.ok(match)
          return result(0, match[1])
        }
        throw new Error(`가짜가 없는 node 명령: ${argv.join(" ")}`)
      },
    }
    makeWorktree(join(tmp, "new"))
  })

  afterEach(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
    else process.env.GIT_CEILING_DIRECTORIES = ceiling
    // 모든 테스트에서 orchestration 명령은 --full 로 불려야 한다(lib/orca.ts 의 withFull)
    const concise = `${log}.concise`
    const leaked = existsSync(concise) ? readFileSync(concise, "utf8") : ""
    rmSync(tmp, { recursive: true, force: true })
    assert.equal(leaked, "", "--full 없이 부른 orchestration 명령")
  })
}

export function state(values: Record<string, unknown>): void {
  writeFileSync(stateFile, JSON.stringify(values))
}

export function lines(prefix: string): string[] {
  if (!existsSync(log)) return []
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.startsWith(prefix))
}

export function resetLog(): void {
  if (existsSync(log)) unlinkSync(log)
}

export function shown(...stages: string[]): Record<string, unknown> {
  return { dispatch: { id: "x", status: "dispatched" }, stages }
}

export type Launch = { code: number | null; stdout: string; stderr: string }

// 지시서의 worker 선택 줄과 맞춰 넘기는 WORKER_ARGS. 선택 줄 대조 밖의 테스트가 쓴다
export const CLAUDE = ["--agent", "claude", "--model", "m"]
export const CODEX = ["--agent", "codex", "--model", "m"]

// 지시서에 worker 선택 줄이 없으면 WORKER_ARGS 의 --agent, --model 로 채운다. 선택 줄을 보는 테스트는 fill 을 끈다
function fillSelection(args: string[]): void {
  if (!existsSync(spec)) return
  const text = readFileSync(spec, "utf8")
  if (selectionsOf(text).length) return
  const passthru = args.slice(args.indexOf("--") + 1)
  const value = (name: string) => (passthru.includes(name) ? passthru[passthru.indexOf(name) + 1] : null)
  const agent = value("--agent") ?? (value("--terminal") ? "codex" : null)
  const model = value("--model") ?? (value("--terminal") ? "m" : null)
  if (!args.includes("--") || !agent || !model) return
  writeFileSync(spec, `${text}\nworker 선택: \`${agent}\` \`${model}\` effort \`${value("--effort") ?? "기본"}\`. 행: impl-planned. 이유: 테스트. 후보 밖: 실행 경로 테스트용 가짜 모델.\n`)
}

export async function launch(args: string[], fill = true): Promise<Launch> {
  if (fill) fillSelection(args)
  // 이 테스트의 호출은 각각 별도 띄우기다. 연속 시작의 제한은 머신 부하 테스트에서 본다
  rmSync(join(env.ORCH_MACHINE_DIR!, "worker-launch"), { recursive: true, force: true })
  return callIn(
    () =>
      withLocker(
        async (_file, action) => action(),
        () =>
          withProbe(
            (file, args, opts) => {
              if (file === "git") {
                const done = gitCommand(args, opts)
                return { status: done.code, stdout: done.stdout }
              }
              assert.equal(file, "ssh")
              return { status: 0, stdout: sshConfigFake(args) }
            },
            () => serve(["--spec", spec, ...args]),
          ),
      ),
    env,
    bins,
    { hooks },
  )
}

export function both(r: Launch): string {
  return r.stdout + r.stderr
}
