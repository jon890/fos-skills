// cleanup-sweep.ts 의 main 을 이 프로세스에서 부른다. 프로세스를 띄우지 않는다(사용자 결정 2026-12-14).
//   git     git 메모리 가짜(modules/testkit/git-memory.ts). 작업 파일은 임시 폴더의 실제 파일이다
//   GitHub  FAKE_STATE 의 정리 메모리 모델(cleanup-github.ts)
//   orca, lsof, ps, kill, docker  node 로 쓴 가짜 실행 파일을 이 프로세스 안에서 평가한다(modules/testkit/inproc-bin.ts)
//   삭제 명령   정리 단계가 부르는 remove-worktree.ts 는 withRemoveWorktree 로 같은 프로세스의 main 을 부른다
//   핸들러      저장소 핸들러(.orch/hooks/<이벤트>.ts)는 withHookExec 로 hook() 이 등록한 함수가 답한다
// 이 세계가 모르는 외부 명령은 예외로 알린다. 새 외부 명령을 부르는 코드가 들어오면 테스트가 바로 깨진다.
//
// 가짜 실행 파일은 모든 테스트가 함께 쓰고, 상태와 호출 기록은 테스트마다 따로 둔다.
// 가짜는 FAKE_STATE 의 JSON 을 읽어 답하고 FAKE_LOG 에 `<이름> <인자>` 한 줄을 더한다.
// pid 가 SWEEP 이면 main 을 실행하는 프로세스 자신(이 테스트 프로세스, SWEEP_PID)이다.
// 환경 변수와 작업 폴더를 바꿔 끼우므로 한 파일 안의 테스트를 동시에 돌리지 않는다.

import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { after, before, beforeEach, afterEach } from 'node:test'
import { fileURLToPath } from 'node:url'
import { withGitExec } from '../../../../modules/kit/git-exec.ts'
import { MemoryGit } from '../../../../modules/testkit/git-memory.ts'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'
import { evalNodeBin, isNodeBin } from '../../../../modules/testkit/inproc-bin.ts'
import { withHookExec, type HookExec } from '../../scripts/lib/coordinator/events.ts'
import { recordLaunch } from '../../scripts/lib/launch/launched.ts'
import { withRun, withRunAsync, type RunOptions, type RunResult } from '../../scripts/lib/proc.ts'
import { withCleanupDocker } from '../../scripts/lib/cleanup/docker-endpoint.ts'
import { withRemoveWorktree, type RemoveWorktree } from '../../scripts/cleanup/steps/worktrees.ts'
import { main as removeMain } from '../../scripts/cleanup/remove-worktree.ts'
import { main as sweepMain } from '../../scripts/cleanup/cleanup-sweep.ts'
import { withCleanupGitHub } from './cleanup-github.ts'
import { callMain } from './in-process.ts'

export const SCRIPT = fileURLToPath(new URL('../../scripts/cleanup/cleanup-sweep.ts', import.meta.url))
export const REMOVE = fileURLToPath(new URL('../../scripts/cleanup/remove-worktree.ts', import.meta.url))
export const HOOK = 'node /x/oh-my-claudecode/dist/hooks/session-end/worker.js --omc-session-end-worker {}'
export const DEFAULT_DOCKER_CONTEXT = JSON.stringify({ Name: 'default', DockerEndpoint: 'unix:///var/run/docker.sock', Current: true })

export type Row = Record<string, unknown>
export type Proc = { pid: number | 'SWEEP'; ppid?: number; cwd: string; command: string; terminal?: string; ignores?: string[] }
export type Shell = { handle: string; path: string; processes: Proc[] }

// 나눈 테스트 파일들이 함께 쓰는 상태다. 다른 모듈이 다시 대입할 수 있게 객체 하나에 둔다
export type Fixture = {
  // 테스트마다 새로 두는 git 메모리 가짜
  git: MemoryGit
  // 핸들러 파일 경로에서 그 핸들러가 할 일로. hook() 이 등록한다
  hooks: Map<string, HookFake>
  // 실행 파일 경로에서 그 명령이 먼저 답할 함수로. null 을 내면 그 경로의 가짜 실행 파일을 평가한다
  answers: Map<string, (args: string[], env: NodeJS.ProcessEnv) => RunResult | null>
  // 정리 도구가 부른 git 명령(`git <인자>`). 실제 git 의 GIT_TRACE 대신 본다
  gitCalls: string[]
  bin: string
  tmp: string
  repo: string
  wts: string
  logFile: string
  hookLog: string
  env: NodeJS.ProcessEnv

  // 테스트마다 새로 두는 가짜의 상태. save 가 FAKE_STATE 로 옮긴다
  prs: Record<string, unknown[]>
  workers: Row[]
  terminals: Row[]
  held: string[]
  allWorkers: Row[]
  scope: string
  processes: Proc[]
  spawnOnRelease: Shell | null
  ghRaw: Record<string, string>
  openBases: string[]
  orcaFail: boolean
  ghFail: boolean
  closeNoop: boolean
  tasks: Row[]
  tasksFail: boolean
  prCommits: Record<string, string[]>
  // GitHub REST 주소에서 답으로. 없는 주소는 404 다
  rest: Record<string, unknown>
  // Run 마다 worker 행. null 이면 run-list 가 실패하고 worker-list --run 은 workers 를 준다
  runs: Record<string, Row[] | null> | null
  pageSize: number
  // --remote-branches 가 읽는 닫힌 PR. author 로 가짜가 고른다
  closedPrs: Row[]
  // gh api user 가 줄 로그인. 빈 값이면 그 조회가 실패한다
  ghUser: string
  // --head 조회의 PR 작성자. 브랜치 이름에서 로그인으로
  prAuthors: Record<string, string>
  openHeads: string[]
  // gh 인자를 이은 문자열에 이 조각이 들면 그 호출이 실패한다
  ghFailOn: string[]
  ghFailText: string
  lateOpen: string[]
  lateFile: string
  // `terminal read --screen` 이 줄 화면. handle 에서 화면 줄로. 없는 handle 은 빈 화면이다
  screens: Record<string, string[]>
  // 화면 답의 source. 없으면 실제로 그린 화면이다
  screenSources: Record<string, string>
  // 리뷰 흔적 정리가 읽는 `gh pr view <N> --json state,headRefOid`. PR 번호에서 응답으로. 없는 번호는 조회가 실패한다
  prViews: Record<string, { state: string; url?: string; headRefOid?: string; headRefName?: string; body?: string; baseRefName?: string; mergeCommit?: { oid: string } }>
}
export const fx = {} as Fixture
// 핸들러 하나. stdin 입력과 환경을 받아 종료 코드와 출력을 낸다
export type HookFake = (input: string, env: NodeJS.ProcessEnv) => { code: number; stdout?: string; stderr?: string }

export const FAKE_HEAD = `const fs = require('node:fs')
const file = process.env.FAKE_STATE
const st = JSON.parse(fs.readFileSync(file, 'utf8'))
const a = process.argv.slice(2)
const save = () => fs.writeFileSync(file, JSON.stringify(st))
const has = (...xs) => xs.every((x, i) => a[i] === x)
`

// GitHub 는 정리 메모리 모델(cleanup-github.ts)이 답하므로 gh 가짜는 두지 않는다
export const FAKES: Record<string, string> = {
  orca: `if (st.orca_fail) process.exit(1)
const out = (x) => console.log(JSON.stringify(x))
const page = () => {
  const at = a.includes('--cursor') ? Number(a[a.indexOf('--cursor') + 1]) : 0
  return [at, st.page_size]
}
if (has('terminal', 'list')) {
  out({ result: { terminals: st.terminals.map((t) => ({ ptyId: t.handle, ...t })) } })
} else if (has('diagnostics', 'memory')) {
  const sessions = Object.values(st.processes).filter((p) => p.terminal).map((p) => ({ sessionId: p.terminal, pid: p.pid }))
  out({ result: { worktrees: [{ sessions }] } })
} else if (has('orchestration', 'worker-list') && !a.includes('--run')) {
  // 모든 Run 범위 조회. 묶인 터미널 handle 이 넘어오면 범위가 그 Run 으로 좁혀진다
  const source = process.env.ORCA_TERMINAL_HANDLE ? 'bound' : st.scope || 'all'
  for (const row of st.all_workers) {
    if (!('resource' in row)) row.resource = { ownershipState: 'owned' }
    if (!('terminalState' in row)) row.terminalState = 'active'
  }
  out({ result: { workers: st.all_workers, scope: { source }, page: { nextCursor: null } } })
} else if (has('orchestration', 'run-list') && st.runs != null) {
  // st.page_size 개씩 나눠 cursor 로 잇는다
  const [at, size] = page()
  const ids = Object.keys(st.runs)
  const more = at + size < ids.length
  out({ result: { runs: ids.slice(at, at + size).map((id) => ({ id })), nextCursor: more ? String(at + size) : null } })
} else if (has('orchestration', 'task-list') && st.tasks_fail) {
  process.exit(1)
} else if (has('orchestration', 'task-list')) {
  // runId 를 준 Task 만 --run 범위로 거른다. 없는 Task 는 어느 Run 에서나 보인다
  const run = a.includes('--run') ? a[a.indexOf('--run') + 1] : null
  out({ result: { tasks: (st.tasks || []).filter((t) => run === null || !t.runId || t.runId === run) } })
} else if (has('orchestration', 'worker-list')) {
  const run = a[a.indexOf('--run') + 1]
  if (st.runs != null && st.runs[run] == null) process.exit(1)
  const rows = st.runs == null ? st.workers : st.runs[run]
  for (const row of rows) {
    if (!('runId' in row)) row.runId = run
    if (!('resource' in row)) row.resource = {}
    if (!('ownershipState' in row.resource)) row.resource.ownershipState = 'owned'
    if (!('terminalState' in row)) row.terminalState = 'active'
  }
  const [at, size] = page()
  const more = at + size < rows.length
  out({ result: { workers: rows.slice(at, at + size), scope: { source: 'flag', run }, page: { nextCursor: more ? String(at + size) : null, hasMore: more } } })
} else if (has('terminal', 'read')) {
  const h = a[a.indexOf('--terminal') + 1]
  out({ ok: true, result: { terminal: { tail: st.screens[h] || [], source: st.screenSources[h] } } })
} else if (has('terminal', 'close') && st.close_noop) {
  out({ ok: true, result: {} })
} else if (has('terminal', 'close')) {
  const h = a[a.indexOf('--terminal') + 1]
  st.terminals = st.terminals.filter((t) => t.handle !== h)
  st.processes = st.processes.filter((q) => q.terminal !== h)
  save()
  out({ ok: true, result: {} })
} else if (has('orchestration', 'worker-release') && st.spawn_on_release) {
  // worker 를 반납하면 Orca 가 그 워크트리에 빈 셸 터미널을 띄운다
  const sp = st.spawn_on_release
  st.spawn_on_release = null
  st.terminals.push({ handle: sp.handle, worktreePath: sp.path })
  st.processes.push(...sp.processes)
  save()
  out({ ok: true, result: {} })
} else {
  out({ ok: true, result: {} })
}
`,
  lsof: `for (const q of st.processes) console.log('p' + (q.pid === 'SWEEP' ? process.env.SWEEP_PID : q.pid) + '\\nn' + q.cwd)
`,
  ps: `for (const q of st.processes) console.log((q.pid === 'SWEEP' ? process.env.SWEEP_PID : q.pid) + ' ' + (q.ppid ?? 1) + ' ' + q.command)
`,
  // 신호를 받은 프로세스를 지운다. ignores 에 든 신호는 무시한다(로그인 셸은 TERM 을 무시한다)
  kill: `const sig = a[0].replace(/^-+/, '')
st.processes = st.processes.filter((q) => !a.slice(1).includes(String(q.pid)) || (q.ignores || []).includes(sig))
save()
`,
}

before(() => {
  fx.bin = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-sweep-bin-')))
  for (const [name, body] of Object.entries(FAKES)) {
    const head = FAKE_HEAD + `fs.appendFileSync(process.env.FAKE_LOG, ['${name}', ...a].join(' ') + '\\n')\n`
    linkBin(fx.bin, name, head + body)
  }
  // remove-worktree.ts 의 Docker 정리가 이 PC 의 docker 를 부르지 않게 한다. 컨테이너가 없다고 답한다
  linkBin(fx.bin, 'docker', '')
})

after(() => rmSync(fx.bin, { recursive: true, force: true }))

beforeEach(() => {
  fx.tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-sweep-')))
  fx.logFile = join(fx.tmp, 'calls.log')
  fx.hookLog = join(fx.tmp, 'hooks.jsonl')
  fx.git = new MemoryGit()
  fx.hooks = new Map()
  fx.answers = new Map()
  fx.gitCalls = []
  fx.env = {
    ...process.env,
    PATH: [fx.bin, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
    CLEANUP_FAKE_BIN: fx.bin,
    FAKE_STATE: join(fx.tmp, 'state.json'),
    FAKE_LOG: fx.logFile,
    HOOK_LOG: fx.hookLog,
    SWEEP_PID: String(process.pid),
    ORCA: join(fx.bin, 'orca'),
    // GitHub 는 정리 메모리 모델(cleanup-github.ts)이 답한다. gh 실행 파일은 없는 경로다
    GH: join(fx.bin, 'no-gh'),
    ORCH_GH_CACHE: '0', // 가짜 상태를 매 검사마다 바꾸므로 이전 응답을 재사용하지 않는다.
    ORCH_KILL: join(fx.bin, 'kill'),
    DOCKER: join(fx.bin, 'docker'),
    // 끝난 개선 후보를 실제 ~/.Trash 로 옮기지 않게 한다
    ORCH_FEEDBACK_TRASH: join(fx.tmp, 'feedback-trash'),
  }
  // Orca 터미널에서 돌려도 가짜 orca 가 bound 범위로 답하지 않게 한다. bound 는 테스트가 직접 켠다.
  // orch 루트와 hook 대기 시간도 테스트가 정한다
  delete fx.env.ORCA_TERMINAL_HANDLE
  delete fx.env.ORCH_DIR
  delete fx.env.ORCH_SESSION_CWD
  delete fx.env.ORCH_SWEEP_CACHE
  delete fx.env.ORCH_FROM_LOOP
  delete fx.env.DOCKER_HOST
  delete fx.env.DOCKER_CONTEXT
  delete fx.env.ORCH_CLEANUP_DOCKER_PIN
  delete fx.env.ORCH_HOOK_WAIT
  delete fx.env.GIT_DIR
  fx.prs = {}
  fx.workers = []
  fx.terminals = []
  fx.held = []
  fx.allWorkers = []
  fx.scope = 'all'
  fx.processes = []
  fx.spawnOnRelease = null
  fx.ghRaw = {}
  fx.openBases = []
  fx.orcaFail = false
  fx.ghFail = false
  fx.closeNoop = false
  fx.tasks = []
  fx.tasksFail = false
  fx.prCommits = {}
  fx.rest = {}
  fx.runs = null
  fx.pageSize = 100
  fx.closedPrs = []
  fx.ghUser = ''
  fx.prAuthors = {}
  fx.openHeads = []
  fx.ghFailOn = []
  fx.ghFailText = ''
  fx.lateOpen = []
  fx.lateFile = ""
  fx.screens = {}
  fx.screenSources = {}
  fx.prViews = {}
  fx.repo = makeRepo('repo')
  fx.wts = join(fx.tmp, 'wts')
})

afterEach(() => rmSync(fx.tmp, { recursive: true, force: true }))

const result = (code: number, stdout = '', stderr = ''): RunResult => ({ code, stdout, stderr, timedOut: false })

// PATH 에서 처음 찾은 실행 파일. 가짜 폴더의 lsof, ps 를 찾으려는 것이다
function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return (env.PATH ?? '')
    .split(delimiter)
    .map((dir) => join(dir, name))
    .find((file) => existsSync(file))
}

// 로컬 브랜치를 지우는 push(lib/cleanup/delete-branch.ts). 메모리 가짜는 받는 쪽의 실행 명령을 몰라 거절하므로 이 꼴만 여기서 받는다.
// 워크트리가 쓰는 브랜치면 실제 git 의 받는 쪽처럼 거절하고, 옛 값 확인은 가짜의 --force-with-lease 가 한다. 꼴이 다르면 null 이라 가짜가 거절한다
const RECEIVE_PACK = /^--receive-pack=git(?: -c (?:core\.hooksPath|receive\.[A-Za-z]+)=\S+)+ receive-pack$/
function branchDeletePush(args: string[]): RunResult | null {
  const [lease, repo, target] = args.slice(-3)
  const ref = /^:(refs\/heads\/.+)$/.exec(target ?? '')?.[1]
  const at = args.findIndex((arg) => RECEIVE_PACK.test(arg))
  if (!ref || args[at - 1] !== 'push' || at !== args.length - 4 || !lease.startsWith(`--force-with-lease=${ref}:`)) return null
  const used = fx.git.run(['-C', repo, 'worktree', 'list', '--porcelain']).stdout.split('\n').includes(`branch ${ref}`)
  if (used) return result(1, '', ` ! [remote rejected] ${ref.replace('refs/heads/', '')} (branch is currently checked out)\nerror: failed to push some refs to '${repo}'\n`)
  return fx.git.run(args.toSpliced(at, 1))
}

// 이 세계의 외부 명령. git 은 메모리 가짜, 가짜 실행 파일은 이 프로세스 안에서 평가한다. sleep 은 기다리지 않는다
export function route(argv: string[], opts: RunOptions = {}): RunResult {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  if (argv[0] === 'git') {
    fx.gitCalls.push(['git', ...argv.slice(1)].join(' '))
    // 메모리 가짜는 열쇠마다 값이 하나라 --get-all 의 답이 --get 과 같다
    return branchDeletePush(argv.slice(1)) ?? fx.git.run(argv.slice(1).map((arg) => (arg === '--get-all' ? '--get' : arg)), { cwd: opts.cwd })
  }
  if (argv[0] === 'sleep') return result(0)
  // 이름만 준 명령(lsof, ps)은 PATH 에서 찾되 가짜 폴더 것만 쓴다. 이 PC 의 실행 파일은 부르지 않는다
  const file = argv[0].includes('/') ? resolve(opts.cwd ?? process.cwd(), argv[0]) : onPath(argv[0], env)
  if (!argv[0].includes('/') && (!file || !file.startsWith(fx.bin + '/'))) throw new Error(`정리 테스트 세계가 모르는 명령: ${argv.join(' ')}`)
  let args = argv.slice(1)
  // 공통 Docker 가짜는 한 엔진만 가진다. 다른 엔진을 쓰는 테스트는 자기 가짜로 전체 명령을 확인한다.
  if (file === join(fx.bin, 'docker')) {
    if (args[0] === 'context' && args[1] === 'ls') return result(0, DEFAULT_DOCKER_CONTEXT)
    if (args[0] === '--context' && args[1] === 'default') args = args.slice(2)
  }
  const answer = file ? fx.answers.get(file)?.(args, env) : null
  if (answer) return answer
  if (!file || !existsSync(file)) return result(127, '', `${argv[0]}: 실행 파일이 없다\n`)
  if (isNodeBin(file)) return evalNodeBin([file, ...args], { cwd: opts.cwd, env: opts.env, input: opts.input })
  throw new Error(`정리 테스트 세계가 모르는 명령: ${argv.join(' ')}`)
}

// 명령의 main 을 이 프로세스에서 부르고 stdout, stderr 를 모은다. 예외는 그 명령의 reportError 처럼 접두를 붙여 1 로 끝낸다
async function captured(prefix: string, call: () => Promise<number>, cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = process.stdout.write
  const err = process.stderr.write
  const savedCwd = process.cwd()
  let stdout = ''
  let stderr = ''
  process.stdout.write = ((data: string | Uint8Array) => {
    stdout += typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
    return true
  }) as typeof out
  process.stderr.write = ((data: string | Uint8Array) => {
    stderr += typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
    return true
  }) as typeof err
  let code: number
  try {
    if (cwd) process.chdir(cwd)
    code = await call()
  } catch (e) {
    stderr += `${prefix}: ${(e as Error)?.stack ?? String(e)}\n`
    code = 1
  } finally {
    process.stdout.write = out
    process.stderr.write = err
    process.chdir(savedCwd)
  }
  return { code, stdout, stderr }
}

// 정리 단계가 부르는 삭제 명령. 같은 프로세스에서 remove-worktree.ts 의 main 을 부른다
const removeInProcess: RemoveWorktree = async (args, env) => {
  const previous = Object.fromEntries(Object.keys(env ?? {}).map((key) => [key, process.env[key]]))
  const setEnv = (values: NodeJS.ProcessEnv) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  setEnv(env ?? {})
  try {
    const done = await captured('remove-worktree', () => withCleanupDocker(() => removeMain(args)))
    return { code: done.code, out: done.stdout.trim(), err: done.stderr.trim() }
  } finally {
    setEnv(previous)
  }
}

// 다른 명령이 자식으로 띄우는 정리 명령(finish-pr.ts 의 cleanup-sweep.ts). 같은 프로세스에서 main 을 부른다
async function routeAsync(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const at = argv[0] === process.execPath ? argv.findIndex((a, i) => i > 0 && !a.startsWith('-')) : -1
  if (at > 0 && resolve(argv[at]) === SCRIPT) {
    const done = await inWorld(() => captured('cleanup-sweep', () => sweepMain(argv.slice(at + 1)), opts.cwd))
    return { ...done, timedOut: false }
  }
  return route(argv, opts)
}

// 저장소 핸들러. hook() 이 등록한 함수가 답한다. 등록하지 않은 핸들러는 테스트가 모르는 것이라 예외로 알린다
const hookInProcess: HookExec = async (argv, opts) => {
  const file = argv[argv.length - 1]
  const fake = fx.hooks.get(file)
  if (!fake) throw new Error(`정리 테스트 세계가 모르는 핸들러: ${file}`)
  const done = fake(opts.input, opts.env)
  return { code: done.code, stdout: done.stdout ?? '', stderr: done.stderr ?? '' }
}

// 이 세계의 가짜를 끼운 채 action 을 부른다. 테스트가 lib 함수를 직접 부를 때도 쓴다
export function inWorld<T>(action: () => T): T {
  return withRun(route, () =>
    withRunAsync(
      routeAsync,
      () => withGitExec(fx.git.exec, () => withHookExec(hookInProcess, () => withRemoveWorktree(removeInProcess, action))),
    ),
  )
}

export type Called = { status: number; stdout: string; stderr: string }

// 명령 스크립트의 main 을 이 세계에서 부른다. env 를 주지 않으면 fx.env 다
export function callIn(script: string, argv: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Called> {
  const env = opts.env ?? fx.env
  return inWorld(() => withCleanupGitHub(env, () => callMain(script, argv, { env, cwd: opts.cwd ?? fx.tmp })))
}

// 테스트가 git 을 직접 부르는 자리. 메모리 가짜에 보낸다. 실패하면 던진다
export function git(...args: string[]): string {
  const done = fx.git.run(args)
  assert.equal(done.code, 0, `git ${args.join(' ')} 실패: ${done.stderr}`)
  return done.stdout.trim()
}

// 작업 폴더는 `<이름>`, origin 은 `<이름>-origin.git` 이다. main 에 빈 커밋 하나를 두고 origin/main 을 따라간다
export function makeRepo(name: string): string {
  const dir = join(fx.tmp, name)
  const origin = `${dir}-origin.git`
  git('init', '-q', '--bare', '-b', 'main', origin)
  git('init', '-q', '-b', 'main', dir)
  git('-C', dir, 'remote', 'add', 'origin', origin)
  // 실제 git 의 remote add 가 적는 값이다. 메모리 가짜는 적지 않는다
  git('-C', dir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  git('-C', dir, 'commit', '-q', '--allow-empty', '-m', 'init')
  git('-C', dir, 'push', '-q', '-u', 'origin', 'main')
  return dir
}

export function save(): void {
  writeFileSync(
    join(fx.tmp, 'state.json'),
    JSON.stringify({
      prs: fx.prs,
      workers: fx.workers,
      terminals: fx.terminals,
      processes: [...fx.processes, ...fx.held.map((cwd, i) => ({ pid: 900 + i, cwd, command: 'node server.js' }))],
      spawn_on_release: fx.spawnOnRelease,
      gh_raw: fx.ghRaw,
      open_bases: fx.openBases,
      all_workers: fx.allWorkers,
      scope: fx.scope,
      orca_fail: fx.orcaFail,
      gh_fail: fx.ghFail,
      close_noop: fx.closeNoop,
      tasks: fx.tasks,
      tasks_fail: fx.tasksFail,
      pr_commits: fx.prCommits,
      rest: fx.rest,
      runs: fx.runs,
      page_size: fx.pageSize,
      closed_prs: fx.closedPrs,
      gh_user: fx.ghUser,
      pr_authors: fx.prAuthors,
      open_heads: fx.openHeads,
      gh_fail_on: fx.ghFailOn,
      gh_fail_text: fx.ghFailText,
      late_open: fx.lateOpen,
      late_file: fx.lateFile,
      screens: fx.screens,
      screenSources: fx.screenSources,
      pr_views: fx.prViews,
    }),
  )
}

// 끝난 PR 전 검증 worker 가 ref 를 detached 로 읽은 워크트리. 정리가 바로 지우는 브랜치 없는 워크트리다(scripts/cleanup/steps/worktrees.ts 의 「검증 워크트리」)
export function finishedVerify(path: string, ref = 'origin/main'): string {
  git('-C', fx.repo, 'worktree', 'add', '-q', '--detach', path, ref)
  const name = basename(path)
  const spec = join(fx.repo, '.orch', 'specs', `spec-verify-${name}.md`)
  mkdirSync(dirname(spec), { recursive: true })
  writeFileSync(spec, `# 인수 검증\n\nworker 역할: 검증\n보드 항목 id: ${name}\n브랜치: \`${name}\`\n`)
  inWorld(() => recordLaunch(fx.repo, { dispatch: `ctx_verify_${name}`, terminal: null, worktree: path, run: null, spec }))
  return path
}

export function worktree(name: string, opts: { push?: boolean; commits?: number; repo?: string } = {}): string {
  const target = opts.repo ?? fx.repo
  const path = join(fx.wts, name)
  git('-C', target, 'worktree', 'add', '-q', '-b', name, path, 'origin/main')
  for (let i = 0; i < (opts.commits ?? 1); i++) {
    writeFileSync(join(path, `${name.replaceAll('/', '-')}${i}.txt`), name)
    git('-C', path, 'add', '-A')
    git('-C', path, 'commit', '-q', '-m', `${name} ${i}`)
  }
  if (opts.push ?? true) git('-C', path, 'push', '-q', '-u', 'origin', name)
  return path
}

// worker 를 띄운 기록을 둔다. 정리가 MERGED PR 의 워크트리를 유예 없이 지우려면 띄우기 기록이나 worker 행이 있어야 한다
export function launched(path: string, repo = fx.repo): string {
  inWorld(() => recordLaunch(repo, { dispatch: `ctx_launched_${basename(path)}`, terminal: null, worktree: path, run: null, spec: null }))
  return path
}

// 원격에서 squash 머지하고 브랜치를 지운 것처럼 만든다. 로컬 커밋은 원격 어디에도 없게 된다.
// 띄우기 기록도 함께 둔다. 기록 없는 워크트리를 보는 테스트는 record 를 거짓으로 준다
export function squashMerge(name: string, path: string, record = true): string {
  const head = git('-C', path, 'rev-parse', 'HEAD')
  git('-C', fx.repo, 'push', '-q', 'origin', '--delete', name)
  fx.prs[name] = ['MERGED', head]
  if (record) launched(path)
  return head
}

export type Swept = { stdout: string; stderr: string }

export async function runSweepFull(args: string[] = [], opts: { code?: number; repos?: string[] } = {}): Promise<Swept> {
  save()
  const flags = (opts.repos ?? [fx.repo]).flatMap((r) => ['--repo', r])
  // 정리는 지시서와 기한 지난 파일을 휴지통으로 옮긴다. --trash 를 주지 않은 테스트가 실제 ~/.Trash 에 쓰지 않게 테스트 폴더를 준다
  if (!args.includes('--trash')) flags.push('--trash', join(fx.tmp, 'trash-default'))
  const done = await callIn(SCRIPT, [...flags, '--wait', '0.01', '--poll-interval', '0.01', ...args])
  assert.equal(done.status, opts.code ?? 0, `종료 코드가 다르다\nstdout:\n${done.stdout}\nstderr:\n${done.stderr}`)
  return { stdout: done.stdout, stderr: done.stderr }
}

export async function runSweep(args: string[] = [], opts: { code?: number; repos?: string[] } = {}): Promise<string> {
  return (await runSweepFull(args, opts)).stdout
}

export function branches(): Set<string> {
  return new Set(git('-C', fx.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').filter(Boolean))
}

export function remoteBranches(): Set<string> {
  const refs = git('-C', fx.repo, 'ls-remote', '--heads', 'origin').split(/\s+/).filter(Boolean)
  return new Set(refs.filter((_, i) => i % 2 === 1).map((ref) => ref.replace(/^refs\/heads\//, '')))
}

export function calls(): string {
  return existsSync(fx.logFile) ? readFileSync(fx.logFile, 'utf8') : ''
}

export function sweepCalls(needle: string): string[] {
  return calls()
    .split('\n')
    .filter((line) => line.includes(needle))
}

export function has(text: string, part: string): void {
  assert.ok(text.includes(part), `「${part}」 가 없다:\n${text}`)
}

export function lacks(text: string, part: string): void {
  assert.ok(!text.includes(part), `「${part}」 가 있으면 안 된다:\n${text}`)
}

export function exists(path: string, out: string): void {
  assert.ok(existsSync(path), `${path} 가 남아 있어야 한다:\n${out}`)
}

export function gone(path: string, out: string): void {
  assert.ok(!existsSync(path), `${path} 가 지워져야 한다:\n${out}`)
}

// 바로 지우지 않고 주인 없는 것의 판정에 넘긴 워크트리다
export function handedOver(path: string, out: string): void {
  exists(path, out)
  const kept = out.split('\n').filter((line) => line.startsWith(`남김 ${path}: `) && line.includes('바로 지우지 않고 주인 없는 것의 판정(--orphans)에 맡긴다'))
  assert.equal(kept.length, 1, out)
}

// 막 만든 브랜치. base 와 같고 커밋 0 이며 upstream 이 gone 이라 cherry 판정을 통과한다.
export function freshGoneBranch(name: string): string {
  const path = worktree(name, { commits: 0 })
  git('-C', fx.repo, 'push', '-q', 'origin', '--delete', name)
  return path
}

export function mergedWorkerWithTerminal(name: string, state: string, status: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  fx.workers = [{ dispatchId: 'ctx_s', workerState: state, dispatchStatus: status, agentTerminalHandle: 'term_s', resource: { worktreeId: `x::${path}` } }]
  fx.terminals = [{ handle: 'term_s', worktreePath: path }]
  return path
}

// 저장소 핸들러를 둔다. 파일은 핸들러가 있는지 보는 자리라 실제로 만들고, 실행은 fx.hooks 의 함수가 맡는다.
// 받은 입력을 HOOK_LOG 에 한 줄로 적고 reason 을 출력하고 code 로 끝난다
export function hook(event: string, code: number, reason = ''): void {
  mkdirSync(join(fx.repo, '.orch/hooks'), { recursive: true })
  const file = join(fx.repo, `.orch/hooks/${event}.ts`)
  writeFileSync(file, `// 정리 테스트의 핸들러. 실행은 fixtures/cleanup-sweep.ts 의 hook() 이 등록한 함수가 맡는다\n`)
  fx.hooks.set(file, (input, env) => {
    appendFileSync(env.HOOK_LOG!, JSON.stringify(JSON.parse(input)) + '\n')
    return { code, stdout: reason ? `${reason}\n` : '' }
  })
}

export function idleShell(path: string, handle = 'term_shell', child = false): Shell {
  const shell: Proc = { pid: 501, ppid: 1, cwd: path, command: '-/bin/zsh -l', terminal: handle }
  const rows = [shell, ...(child ? [{ pid: 502, ppid: 501, cwd: path, command: 'sleep 100' }] : [])]
  return { handle, path, processes: rows }
}

// 컴퓨터를 재부팅한 뒤 Orca 목록에 남은, 셸이 끝난 탭
export function deadTab(path: string, handle = 'term_dead', over: Row = {}): Row {
  return { handle, worktreePath: path, ptyId: null, incarnationId: null, connected: false, writable: false, lastOutputAt: null, preview: '', verdict: 'exited', ...over }
}

// 터미널 목록을 읽을 때 바꿀 상태. "fail" 을 돌려주면 그 조회가 실패한다
export type ListChange = (state: { terminals: Row[]; processes: Proc[] }) => void | 'fail'

// 정리가 터미널 목록을 읽기 바로 앞에 change 를 부른다. when 은 부를 차례(몇 번째 조회)이거나, 부를지 정하는 함수다. 읽은 횟수를 돌려주는 함수를 낸다
export function atTerminalList(when: number | (() => boolean), change: ListChange): () => number {
  const file = join(fx.tmp, 'state.json')
  let listed = 0
  fx.answers.set(join(fx.bin, 'orca'), (args) => {
    if (args[0] !== 'terminal' || args[1] !== 'list') return null
    listed++
    if (!(typeof when === 'number' ? listed === when : when())) return null
    const state = JSON.parse(readFileSync(file, 'utf8'))
    if (change(state) === 'fail') return { code: 1, stdout: '', stderr: 'orca: 응답 없음\n', timedOut: false }
    writeFileSync(file, JSON.stringify(state))
    return null
  })
  return () => listed
}

// 둘째 조회부터 한 번에 하나씩 change 를 넣어 가며 path 가 지워질 때까지 정리한다. 남긴 차례마다 그 출력을 낸다.
// 첫 조회는 정리를 시작할 때 읽어, 실패하면 정리 전체가 멈춘다
export async function sweepEachList(path: string, change: ListChange, args: string[] = ['--apply']): Promise<string[]> {
  const kept: string[] = []
  for (let nth = 2; ; nth++) {
    const listed = atTerminalList(nth, change)
    const out = await runSweep(args)
    if (!existsSync(path)) return kept
    assert.ok(listed() >= nth, `넣은 변화 없이 남았다\n${out}`)
    kept.push(out)
  }
}

// 목록의 끝난 탭에서 셸이 다시 열린다
export const revive: ListChange = (state) => {
  state.terminals = state.terminals.map((t) => (t.verdict === 'exited' ? { handle: t.handle, worktreePath: t.worktreePath, connected: true, lastOutputAt: null } : t))
}

// 로컬 브랜치 이름과 원격 브랜치 이름이 다른 worktree. 원격 브랜치는 그대로 둔다.
export function renamedWorktree(local: string, remote: string, track = true, target = fx.repo): string {
  const path = worktree(local, { push: false, repo: target })
  git('-C', path, 'push', '-q', ...(track ? ['-u'] : []), 'origin', `${local}:${remote}`)
  return path
}
