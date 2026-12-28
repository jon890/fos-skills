// remove-worktree.ts 의 main 을 이 프로세스에서 부른다. 프로세스를 띄우지 않는다(사용자 결정 2026-12-14).
//   git     git 메모리 가짜(modules/testkit/git-memory.ts). 원격은 가짜 안의 bare 저장소다
//   GitHub  메모리 모델(fixtures/github-memory-model.ts). PR 사실은 상태의 prViews 다
//   orca, lsof, ps, sleep, docker  node 로 쓴 가짜 실행 파일을 이 프로세스 안에서 평가한다(modules/testkit/inproc-bin.ts)
//
// 가짜 sleep 은 부를 때마다 시계(slept)를 1 올리고, gone 에 이른 프로세스를 지운다.
// 정리 명령(cleanup-sweep.ts)이 워크트리를 지우는 판정도 끝에서 함께 본다. 그 세계는 tests/fixtures/cleanup-sweep.ts 가 소유한다.
// takeoverAt 에 이르면 worker 행의 소유 상태를 user_owned 로 바꾼다. 기다리는 사이에 사용자가 터미널을 넘겨받은 것이다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, mock } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { fileURLToPath } from "node:url"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { evalNodeBin, isNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { withHookExec, type HookExec } from "../lib/coordinator/events.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { PrFacts } from "../lib/github/types.ts"
import { withRun, withRunAsync, type RunOptions, type RunResult } from "../lib/proc.ts"
import { MemoryGitHub, portCallLine } from "../../tests/fixtures/github-memory-model.ts"
import { callMain } from "../../tests/fixtures/in-process.ts"
import * as sweep from "../../tests/fixtures/cleanup-sweep.ts"
import { moveFolder } from "../../tests/helpers/moved-folder.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { plantRepo } from "../../tests/fixtures/temp-worktrees.ts"
import { unsaved } from "./remove-worktree.ts"
import { VERIFY_TTL_MS, readVerifyRecord, verifyPath, writeVerifyRecord } from "../lib/cleanup/verify-records.ts"

const SCRIPT = fileURLToPath(new URL("./remove-worktree.ts", import.meta.url))
const HOOK = "node /x/oh-my-claudecode/dist/hooks/session-end/worker.js --omc-session-end-worker {}"

// terminal 은 그 프로세스를 띄운 Orca 터미널이다. 가짜 orca 가 그 터미널을 닫으면 프로세스도 끝난다
type Proc = { pid: number; cwd: string; command: string; gone?: number; ppid?: number; terminal?: string }
type State = {
  procs?: Proc[]
  terminals?: unknown[]
  workers?: unknown[]
  takeoverAt?: number
  orcaFail?: boolean
  // 가짜 orca 가 닫은 터미널 handle
  closed?: string[]
  // terminal close 를 받은 뒤 worker 행의 소유 상태를 이 값으로 바꾼다. 닫기 바로 앞의 다시 읽기를 본다
  takeoverOnList?: boolean
  // 터미널을 하나 닫는 동안 이 끝난 탭에서 셸이 다시 열린다. 그 셸의 작업 폴더는 다른 곳이라 procs 에는 없다
  reviveOnClose?: string
  // 리뷰 브랜치 판정이 읽는 것. 메모리 모델의 PR 사실(PR 번호에서)과 task-list 의 Task
  prViews?: Record<string, unknown>
  prListFailure?: Parameters<MemoryGitHub["failNext"]>[1]
  tasks?: unknown[]
  tasksFail?: boolean
  // 가짜 docker 가 답할 컨테이너와 볼륨(docker container inspect, volume inspect 의 행)과 데몬이 꺼졌는지. 부른 인자는 dockerCalls 에 쌓인다
  docker?: { containers: unknown[]; volumes?: unknown[] }
  dockerDown?: boolean
  // 가짜 lsof 가 이 종료 코드와 오류로 끝난다
  lsofFail?: number
}

let tmp: string
let bin: string
let repo: string
let wt: string
let stateFile: string
let env: NodeJS.ProcessEnv
let memoryGit: MemoryGit
// 포트를 거치지 않고 gh 실행 파일을 부른 호출
let ghCalls: string[]
// 사용자의 git 설정이 status.showUntrackedFiles=no 인 것처럼 답한다. 메모리 가짜는 저장소 설정과 -c 만 읽고 사용자 설정은 모른다
let hideUntracked: boolean
// 저장소 핸들러를 띄우는 자리의 답. 핸들러 파일을 둔 테스트가 정한다
let runHook: HookExec
// 브랜치를 지우는 git push 를 git 이 거절할 때의 stderr. 빈 문자열이면 거절하지 않는다
let rejectPush: (argv: string[]) => string

// 테스트가 git 을 직접 부르는 자리. 메모리 가짜에 보낸다
function git(...args: string[]): string {
  const done = memoryGit.run(args)
  assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stderr}`)
  return done.stdout.trim()
}

function fake(dir: string, name: string, body: string): void {
  const head = `const fs = require('node:fs')
const file = process.env.FAKE_STATE
const st = JSON.parse(fs.readFileSync(file, 'utf8'))
const argv = process.argv.slice(2)
`
  linkBin(dir, name, head + body)
}

// 이 테스트의 외부 명령. git 은 메모리 가짜, 가짜 폴더의 실행 파일과 ORCA, DOCKER 경로는 평가, gh 는 기록만 하고 97 로 끝낸다
function route(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] === "git") {
    const stderr = argv.includes("push") ? rejectPush(argv) : ""
    if (stderr) return { code: 1, stdout: "", stderr, timedOut: false }
    // 메모리 가짜는 받는 쪽의 실행 명령을 모른다. rejectPush 가 본다
    // 열쇠마다 값이 하나라 --get-all 의 답이 --get 과 같다. 여러 항목은 줄바꿈이 든 값 하나로 둔다
    const args = argv
      .slice(1)
      .filter((arg) => !arg.startsWith("--receive-pack="))
      .map((arg) => (arg === "--get-all" ? "--get" : arg))
    const done = memoryGit.run(args, { cwd: opts.cwd, env: opts.env, input: opts.input })
    const hidden = hideUntracked && argv.includes("status") && !argv.some((arg) => /^(?:status\.showUntrackedFiles=(?:normal|all)|--untracked-files=(?:normal|all))$/.test(arg))
    return hidden ? { ...done, stdout: done.stdout.replace(/^\?\? .*\n/gm, "") } : done
  }
  if (basename(argv[0]) === "gh" || argv[0] === process.env.GH) {
    ghCalls.push(argv.slice(1).join(" "))
    return { code: 97, stdout: "", stderr: `이 테스트는 gh 를 띄우지 않는다: ${argv.slice(1).join(" ")}\n`, timedOut: false }
  }
  const file = argv[0].includes("/") ? argv[0] : join(bin, argv[0])
  if (file.startsWith(bin + "/") && existsSync(file) && isNodeBin(file)) return evalNodeBin([file, ...argv.slice(1)], { cwd: opts.cwd, env: opts.env, input: opts.input })
  throw new Error(`remove-worktree 테스트가 모르는 명령: ${argv.join(" ")}`)
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "remove-worktree-")))
  stateFile = join(tmp, "state.json")
  bin = join(tmp, "bin")
  mkdirSync(bin)
  memoryGit = new MemoryGit()
  ghCalls = []
  hideUntracked = false
  rejectPush = () => ""
  runHook = async (argv) => {
    throw new Error(`remove-worktree 테스트가 모르는 핸들러: ${argv.join(" ")}`)
  }
  env = {
    ...process.env,
    PATH: [bin, dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    FAKE_STATE: stateFile,
    ORCA: join(bin, "orca"),
    GH: join(bin, "gh"),
    DOCKER: join(bin, "docker"),
    DOCKER_HOST: undefined,
    DOCKER_CONTEXT: undefined,
    ORCH_GH_CACHE: "0",
  }
  // Orca 터미널 안에서 돌려도 이 변수가 가짜 orca 로 새지 않게 한다. 대기 시간은 테스트가 직접 정한다
  delete env.ORCA_TERMINAL_HANDLE
  delete env.ORCH_HOOK_WAIT
  delete env.ORCH_SESSION_CWD
  delete env.ORCH_FROM_LOOP
  delete env.ORCH_EVENT
  delete env.ORCH_REPO
  delete env.GIT_DIR
  repo = join(tmp, "repo")
  const origin = `${repo}-origin.git`
  git("init", "-q", "--bare", "-b", "main", origin)
  git("init", "-q", "-b", "main", repo)
  git("-C", repo, "remote", "add", "origin", origin)
  // 실제 git 은 remote add 가 적지만 메모리 가짜는 적지 않는다
  git("-C", repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init")
  git("-C", repo, "push", "-q", "-u", "origin", "main")
  wt = join(tmp, "wt")
  git("-C", repo, "worktree", "add", "-q", "-b", "feat", wt, "origin/main")
  git("-C", wt, "push", "-q", "-u", "origin", "feat")
  fake(
    bin,
    "orca",
    `if (st.orcaFail) process.exit(1)
if (argv.includes('terminal') && argv.includes('list')) {
  console.log(JSON.stringify({ result: { terminals: (st.terminals || []).map((t) => ({ ptyId: t.handle, ...t })) } }))
  st.lists = (st.lists || 0) + 1
  // 두 번째 목록(유휴 셸 판정) 뒤에 사용자가 넘겨받는다. 닫기 바로 앞의 소유 확인(세 번째 목록)이 잡아야 한다
  if (st.takeoverOnList && st.lists === 2) for (const w of st.workers || []) w.resource.ownershipState = 'user_owned'
  fs.writeFileSync(file, JSON.stringify(st))
}
else if (argv.includes('terminal') && argv.includes('close')) {
  const handle = argv[argv.indexOf('--terminal') + 1]
  st.closed = [...(st.closed || []), handle]
  st.procs = (st.procs || []).filter((q) => q.terminal !== handle)
  for (const t of st.terminals || []) if (t.handle === st.reviveOnClose) Object.assign(t, { connected: true, verdict: null })
  fs.writeFileSync(file, JSON.stringify(st))
  console.log(JSON.stringify({ ok: true, result: {} }))
}
else if (argv.includes('diagnostics') && argv.includes('memory')) {
  const sessions = (st.procs || []).filter((p) => p.terminal).map((p) => ({ sessionId: p.terminal, pid: p.pid }))
  console.log(JSON.stringify({ result: { worktrees: [{ sessions }] } }))
}
else if (argv.includes('worker-list')) console.log(JSON.stringify({ result: { scope: { source: 'all' }, workers: st.workers || [], page: {} } }))
else if (argv.includes('task-list')) {
  if (st.tasksFail) process.exit(1)
  console.log(JSON.stringify({ result: { tasks: st.tasks || [] } }))
}
else console.log(JSON.stringify({ ok: true, result: {} }))
`,
  )
  fake(
    bin,
    "docker",
    `if (argv[0] === 'context' && argv[1] === 'ls') {
  console.log(${JSON.stringify(sweep.DEFAULT_DOCKER_CONTEXT)})
  process.exit(0)
}
if (argv[0] === '--context' && argv[1] === 'default') argv.splice(0, 2)
st.dockerCalls = [...(st.dockerCalls || []), argv.join(' ')]
fs.writeFileSync(file, JSON.stringify(st))
const rows = (st.docker || { containers: [] }).containers
const volumes = (st.docker || {}).volumes || []
if (st.dockerDown) {
  console.error('dial unix /var/run/docker.sock: connect: no such file or directory')
  process.exit(1)
}
if (argv[0] === 'info') console.log('daemon-1')
else if (argv[0] === 'ps') console.log(rows.map((c) => c.Id).join('\\n'))
else if (argv[0] === 'container' && argv[1] === 'inspect') console.log(JSON.stringify(rows))
else if (argv[0] === 'volume' && argv[1] === 'ls') console.log(volumes.map((v) => v.Name).join('\\n'))
else if (argv[0] === 'volume' && argv[1] === 'inspect') console.log(JSON.stringify(volumes))
else if (argv[0] === 'system' && argv[1] === 'df') console.log(JSON.stringify(volumes))
`,
  )
  // 실제 lsof 처럼 로캘이 UTF-8 이 아니면 ASCII 밖의 글자를 바이트마다 \xNN 으로 낸다
  fake(
    bin,
    "lsof",
    `if (st.lsofFail) {
  console.error('lsof: 실패')
  process.exit(st.lsofFail)
}
const utf8 = /UTF-8$/.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '')
const shown = (path) => utf8 ? path : [...Buffer.from(path)].map((b) => b < 128 ? String.fromCharCode(b) : '\\\\x' + b.toString(16)).join('')
for (const q of st.procs || []) console.log('p' + q.pid + '\\nn' + shown(q.cwd))
`,
  )
  fake(bin, "ps", `for (const q of st.procs || []) console.log(q.pid + ' ' + (q.ppid ?? 1) + ' ' + q.command)\n`)
  fake(
    bin,
    "sleep",
    `st.slept += 1
st.procs = (st.procs || []).filter((q) => q.gone == null || q.gone > st.slept)
if (st.takeoverAt === st.slept) for (const w of st.workers || []) w.resource.ownershipState = 'user_owned'
fs.writeFileSync(file, JSON.stringify(st))
`,
  )
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function proc(pid: number, command: string, opts: { gone?: number; ppid?: number; terminal?: string } = {}): Proc {
  return { pid, cwd: wt, command, ...opts }
}

// remove-worktree 의 main 을 이 테스트의 가짜와 GitHub 메모리 모델로 부른다
async function removeWorktree(state: State, args: string[] = [], opts: { hookWait?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  writeFileSync(stateFile, JSON.stringify({ slept: 0, ...state }))
  const memory = new MemoryGitHub({ prs: (state.prViews ?? {}) as Record<string, PrFacts> })
  if (state.prListFailure) memory.failNext("pulls.list", state.prListFailure)
  const runEnv = { ...env, ...opts.env }
  if (opts.hookWait !== undefined) runEnv.ORCH_HOOK_WAIT = String(opts.hookWait)
  const done = await withRun(route, () =>
    withRunAsync(
      async (argv, o) => route(argv, o),
      () => withGitExec(memoryGit.exec, () => withHookExec(runHook, () => withGitHub(memory, () => callMain(SCRIPT, [wt, ...args], { env: runEnv, cwd: opts.cwd ?? tmp })))),
    ),
  )
  assert.deepEqual(ghCalls, [], "포트를 거치지 않은 gh 호출")
  const after = JSON.parse(readFileSync(stateFile, "utf8")) as { slept: number; closed?: string[] }
  const portCalls = memory.calls.map((call) => portCallLine(call))
  return { code: done.status, stdout: done.stdout, out: done.stdout + done.stderr, slept: after.slept, closed: after.closed ?? [], portCalls }
}

// words 가 모두 든 git 명령을 times 번까지 실패시키고 부른 명령을 모은다
function gitFails(t: { mock: typeof mock }, words: string[], times = Infinity): string[] {
  const real = memoryGit.run.bind(memoryGit)
  const calls: string[] = []
  let failed = 0
  t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
    calls.push(args.join(" "))
    return words.every((word) => args.includes(word)) && failed++ < times ? { code: 128, stdout: "", stderr: "fatal: 읽을 수 없다\n", timedOut: false as const } : real(args, call)
  })
  return calls
}

function has(text: string, part: string): void {
  assert.ok(text.includes(part), `출력에 「${part}」 가 없다:\n${text}`)
}

function lacks(text: string, part: string): void {
  assert.ok(!text.includes(part), `출력에 「${part}」 가 있으면 안 된다:\n${text}`)
}

describe("이 세션의 기준 폴더", () => {
  test("기준 폴더인 워크트리와 기준 폴더를 품은 워크트리는 지우지 않고 이유와 할 일을 알린다", async () => {
    const inner = join(wt, "packages", "api")
    mkdirSync(inner, { recursive: true })
    for (const base of [wt, inner]) {
      const r = await removeWorktree({}, [], { env: { ORCH_SESSION_CWD: base } })
      assert.equal(r.code, 1, r.out)
      has(r.out, "남김: 이 세션의 기준 폴더")
      has(r.out, "다음: ")
      assert.equal(existsSync(wt), true)
    }
  })

  test("기준 폴더가 다른 곳이거나 이름만 앞부분이 같은 폴더면 지운다", async () => {
    const r = await removeWorktree({}, [], { env: { ORCH_SESSION_CWD: `${wt}-other` } })
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })

  test("상주 루프가 물려받은 기준 폴더 값은 지금 세션의 값이 아닐 수 있어 보지 않는다", async () => {
    const r = await removeWorktree({}, [], { env: { ORCH_SESSION_CWD: wt, ORCH_FROM_LOOP: "1" } })
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })
})

describe("작업 폴더의 이름을 바꾸는 저장소", () => {
  const put = (path: string, text = "{}") => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }

  test("이름을 바꾸는 중이거나 어느 폴더인지 정할 수 없으면 워크트리를 지우지 않고 이유를 알린다", async () => {
    put(".orch/store-gate/folder-move.json")
    const moving = await removeWorktree({})
    assert.equal(moving.code, 1, moving.out)
    has(moving.out, "남김: 작업 폴더의 이름을 바꾸는 중이다")
    rmSync(join(repo, ".orch/store-gate"), { recursive: true })
    put(".orch/board.json")
    put(".foreman/state/loop.json")
    const unsure = await removeWorktree({})
    assert.equal(unsure.code, 1, unsure.out)
    has(unsure.out, "어느 폴더를 쓸지 정할 수 없다")
    assert.equal(existsSync(wt), true)
  })

  test("확인하는 사이 이름을 바꾸기 시작하면 삭제 직전의 확인이 워크트리를 남긴다", async (t) => {
    const real = memoryGit.run.bind(memoryGit)
    let started = false
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      if (!started && args.includes("status")) {
        started = true
        put(".orch/store-gate/folder-move.json")
      }
      return real(args, call)
    })
    const kept = await removeWorktree({})
    assert.equal(started, true)
    assert.equal(kept.code, 1, kept.out)
    has(kept.out, "남김: 작업 폴더의 이름을 바꾸는 중이다")
    assert.equal(existsSync(wt), true)
  })

  test("폴더를 옮긴 저장소의 워크트리는 어느 이름으로 남은 지시서 사본이든 설정 파일로 보지 않고 지운다", async () => {
    moveFolder(repo)
    writeFileSync(join(repo, ".git/info/exclude"), "/.orch\n/.foreman/\n", { flag: "a" })
    for (const name of [".orch", ".foreman"]) {
      mkdirSync(join(wt, name, "worker-specs/0123456789ab"), { recursive: true })
      writeFileSync(join(wt, name, "worker-specs/0123456789ab/config.json"), "{}")
    }
    const gone = await removeWorktree({})
    assert.equal(gone.code, 0, gone.out)
    assert.equal(existsSync(wt), false)
  })
})

describe("작업 디렉터리를 쥔 프로세스 대기", () => {
  test("OMC session-end hook 이 끝나기를 기다려 지운다", async () => {
    const r = await removeWorktree({ procs: [proc(41, HOOK, { gone: 3 })] })
    assert.equal(r.code, 0, r.out)
    has(r.out, "OMC session-end hook 41")
    assert.equal(r.slept, 3)
    assert.equal(existsSync(wt), false)
  })

  test("끝나지 않는 hook 은 ORCH_HOOK_WAIT 뒤에 거부한다", async () => {
    const r = await removeWorktree({ procs: [proc(41, HOOK)] }, [], { hookWait: 2 })
    assert.equal(r.code, 1, r.out)
    has(r.out, "2초 기다림")
    has(r.out, "session-end hook 41 는 스스로 끝난다")
    assert.equal(r.slept, 2)
    assert.equal(existsSync(wt), true)
  })

  test("hook 이 아닌 프로세스는 기다리지 않고 거부한다", async () => {
    const r = await removeWorktree({ procs: [proc(42, "node server.js", { gone: 1 })] })
    assert.equal(r.code, 1, r.out)
    has(r.out, "pid 42")
    lacks(r.out, "session-end")
    assert.equal(r.slept, 0)
    assert.equal(existsSync(wt), true)
  })

  test("hook 옆에 다른 프로세스가 있으면 hook 대기 시간으로 늘리지 않는다", async () => {
    const r = await removeWorktree({ procs: [proc(41, HOOK, { gone: 2 }), proc(42, "-/bin/zsh")] })
    assert.equal(r.code, 1, r.out)
    assert.equal(r.slept, 0)
    has(r.out, "pid 41, 42")
  })

  test("hook 과 그 자식은 --wait 가 아니라 hook 대기 시간까지 기다린다", async () => {
    // 대기 도중 hook 의 자식(42)이 생겨도 hook 대기 시간까지 기다린다
    const procs = [proc(41, HOOK, { gone: 5 }), proc(42, "node child.js", { gone: 4, ppid: 41 })]
    const r = await removeWorktree({ procs }, ["--wait", "1"], { hookWait: 10 })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.slept, 5)
    assert.equal(existsSync(wt), false)
  })

  test("hook 옆의 관계없는 프로세스는 --wait 뒤에 거부한다", async () => {
    const procs = [proc(41, HOOK, { gone: 5 }), proc(50, "node other.js", { ppid: 7 })]
    const r = await removeWorktree({ procs }, ["--wait", "1"], { hookWait: 10 })
    assert.equal(r.code, 1, r.out)
    assert.equal(r.slept, 1)
    has(r.out, "pid 41, 50")
    assert.equal(existsSync(wt), true)
  })

  test("--wait 를 주면 다른 프로세스도 기다린다", async () => {
    const r = await removeWorktree({ procs: [proc(42, "node server.js", { gone: 2 })] }, ["--wait", "5"])
    assert.equal(r.code, 0, r.out)
    assert.equal(r.slept, 2)
    assert.equal(existsSync(wt), false)
  })
})

// Orca 가 워크트리를 화면에서 열 때 띄운 「Terminal 1」(에이전트 없는 `zsh -l`)이 워크트리를 쥔 경우(2026-11-04 ai-analysis)
describe("Orca 기본 셸", () => {
  const shell = (handle = "term_1") => ({ handle, worktreePath: wt, title: "Terminal 1" })
  // 이 워크트리에서 일하고 끝난 worker 의 행. 그 worker 의 터미널(term_w)은 이미 닫혔고 Orca 가 기본 셸(term_1)을 다시 띄웠다
  const done = () => [
    { dispatchId: "ctx_w", dispatchStatus: "completed", agentTerminalHandle: "term_w", resource: { worktreeId: `repo-id::${wt}`, terminalHandle: "term_w", ownershipState: "owned" } },
  ]

  test("끝난 worker 의 워크트리를 자식 없는 로그인 셸만 쥐었으면 그 터미널을 닫고 지운다", async () => {
    const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [shell()], workers: done() })
    assert.equal(r.code, 0, r.out)
    has(r.out, "유휴 셸 터미널 닫음 term_1")
    assert.deepEqual(r.closed, ["term_1"])
    assert.equal(existsSync(wt), false)
  })

  test("자식이 있는 셸은 닫지 않고 거부한다", async () => {
    const procs = [proc(42, "-zsh", { terminal: "term_1" }), { pid: 43, cwd: tmp, command: "vim", ppid: 42 }]
    const r = await removeWorktree({ procs, terminals: [shell()], workers: done() })
    assert.equal(r.code, 1, r.out)
    has(r.out, "유휴 셸 터미널을 닫지 않는다: 자식이 있는 셸 42")
    assert.deepEqual(r.closed, [])
    assert.equal(existsSync(wt), true)
  })

  test("워크트리의 빈 셸이 다른 터미널의 것이면, 다른 폴더에서 명령을 실행 중인 탭을 닫지 않는다", async () => {
    const procs = [proc(42, "-zsh", { terminal: "term_other" }), proc(52, "-zsh", { terminal: "term_1", cwd: tmp }), { pid: 53, cwd: tmp, command: "vim", ppid: 52 }]
    const r = await removeWorktree({ procs, terminals: [{ ...shell(), ptyId: "term_1" }], workers: done() })
    assert.deepEqual(r.closed, [], r.out)
    assert.equal(r.code, 1, r.out)
    assert.equal(existsSync(wt), true)
  })

  test("에이전트 터미널은 닫지 않는다", async () => {
    const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [{ ...shell(), agentIdentity: { agent: "claude" } }], workers: done() })
    assert.equal(r.code, 1, r.out)
    has(r.out, "유휴 셸 터미널을 닫지 않는다: 에이전트 터미널 term_1")
    assert.deepEqual(r.closed, [])
  })

  test("다른 폴더를 보고 있는 에이전트 터미널과 아직 점유 프로세스가 없는 살아 있는 worker 도 남긴다", async () => {
    const agent = await removeWorktree({ terminals: [{ ...shell(), agentIdentity: "codex" }] })
    assert.equal(agent.code, 1, agent.out)
    has(agent.out, "에이전트 터미널 term_1")
    const worker = await removeWorktree({ workers: [{ ...done()[0], dispatchStatus: "running" }] })
    assert.equal(worker.code, 1, worker.out)
    has(worker.out, "살아 있는 worker 가 이 워크트리를 쓴다")
    assert.equal(existsSync(wt), true)
  })

  test("살아 있는 dispatch 의 터미널은 닫지 않는다", async () => {
    const workers = [...done(), { dispatchId: "ctx_r", dispatchStatus: "running", agentTerminalHandle: "term_1", resource: { terminalHandle: "term_1", ownershipState: "owned" } }]
    const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [shell()], workers })
    assert.equal(r.code, 1, r.out)
    has(r.out, "유휴 셸 터미널을 닫지 않는다: worker 터미널 term_1")
    assert.deepEqual(r.closed, [])
  })

  test("닫기 바로 앞에 사용자가 넘겨받았으면 닫지 않고 남긴다", async () => {
    const workers = [{ dispatchId: "ctx_w", dispatchStatus: "completed", agentTerminalHandle: "term_1", resource: { worktreeId: `repo-id::${wt}`, terminalHandle: "term_1", ownershipState: "owned" } }]
    const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [shell()], workers, takeoverOnList: true })
    assert.equal(r.code, 1, r.out)
    has(r.out, `남김: 사용자 보유 터미널 (${wt})`)
    assert.deepEqual(r.closed, [])
    assert.equal(existsSync(wt), true)
  })

  test("첫 셸을 닫아 쓰는 프로세스가 없어져도, 그동안 뒤 탭의 셸이 다시 열렸으면 지우지 않고 이유를 알린다", async () => {
    const tab = { ...shell("term_2"), connected: false, verdict: "exited" }
    const state = { procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [shell(), tab], workers: done() }
    const kept = await removeWorktree({ ...state, reviveOnClose: "term_2" }, ["--wait", "1"])
    assert.equal(kept.code, 1, kept.out)
    has(kept.out, "남김: 확인하는 사이 끝난 탭에서 셸이 다시 열렸다(터미널 term_2)")
    assert.deepEqual(kept.closed, ["term_1"])
    assert.equal(existsSync(wt), true)
    // 다시 열리지 않으면 둘 다 닫고 지운다
    const removed = await removeWorktree(state)
    assert.equal(removed.code, 0, removed.out)
    assert.deepEqual(removed.closed, ["term_1", "term_2"])
    assert.equal(existsSync(wt), false)
  })

  // 직접 지목하면 사람이 연 빈 셸도 닫는다. 자동 정리는 아래처럼 기존 worker 기록을 요구한다.
  test("직접 지목한 워크트리를 빈 셸만 쥐었으면 worker 기록 없이도 닫고 지운다", async () => {
    const human = { handle: "human", worktreePath: wt, title: "My interactive terminal" }
    const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "human" })], terminals: [human], workers: [] })
    assert.equal(r.code, 0, r.out)
    has(r.out, "유휴 셸 터미널 닫음 human")
    assert.deepEqual(r.closed, ["human"])
    assert.equal(existsSync(wt), false)
  })

  test("자동 정리에서 dispatch 번호가 없거나 아직 도는 dispatch 의 기록만 있으면 끝난 worker 가 없다고 보고 닫지 않는다", async () => {
    const [row] = done()
    const other = { ...row, agentTerminalHandle: "term_other", resource: { ...row.resource, terminalHandle: "term_other" } }
    for (const worker of [
      { ...row, dispatchId: null },
      { ...other, dispatchStatus: "running" },
    ]) {
      const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [shell()], workers: [worker] }, ["--skip-event"])
      assert.equal(r.code, 1, r.out)
      has(r.out, worker.dispatchStatus === "running" ? "살아 있는 worker 가 이 워크트리를 쓴다" : "이 워크트리에 끝난 worker dispatch 기록이 없다")
      assert.deepEqual(r.closed, [])
    }
  })

  test("Orca 가 워크트리를 링크 경로로 등록했어도 끝난 worker 의 기록을 찾아 셸을 닫는다", async () => {
    const link = join(tmp, "link")
    symlinkSync(wt, link)
    const [row] = done()
    const workers = [{ ...row, resource: { ...row.resource, worktreeId: `repo-id::${link}` } }]
    const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [{ ...shell(), worktreePath: link }], workers })
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.closed, ["term_1"])
    assert.equal(existsSync(wt), false)
  })

  test("자동 정리에서 다른 워크트리의 끝난 worker 기록으로는 셸을 닫지 않는다", async () => {
    const other = join(tmp, "other")
    const link = join(tmp, "link")
    mkdirSync(other)
    symlinkSync(other, link)
    const [row] = done()
    // 경로가 비었으면 지금 작업 폴더로 풀린다. 그 폴더가 지울 워크트리여도 기록으로 보지 않는다
    for (const id of [`repo-id::${other}`, `repo-id::${link}`, `repo-id::${wt}-2`, `repo-id::${dirname(wt)}`, "repo-id::", "repo-id", wt]) {
      const workers = [{ ...row, resource: { ...row.resource, worktreeId: id } }]
      const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [shell()], workers }, ["--skip-event"], { cwd: wt })
      assert.equal(r.code, 1, `${id}\n${r.out}`)
      has(r.out, "이 워크트리에 끝난 worker dispatch 기록이 없다")
      assert.deepEqual(r.closed, [], id)
    }
  })

  test("어차피 거부할 워크트리면 셸을 닫기 전에 거부한다", async () => {
    writeFileSync(join(wt, "draft.txt"), "wip\n")
    const r = await removeWorktree({ procs: [proc(42, "-zsh", { terminal: "term_1" })], terminals: [shell()], workers: done() })
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 커밋 안 된 변경`)
    assert.deepEqual(r.closed, [])
    assert.equal(existsSync(join(wt, "draft.txt")), true)
  })

  test("그 경로에 Orca 터미널이 없으면 닫지 않고 판정 줄도 내지 않는다", async () => {
    const r = await removeWorktree({ procs: [proc(42, "-zsh")] })
    assert.equal(r.code, 1, r.out)
    lacks(r.out, "유휴 셸")
    assert.deepEqual(r.closed, [])
  })
})

describe("인자", () => {
  test("--wait 는 정수여야 한다", async () => {
    const r = await removeWorktree({}, ["--wait", "soon"])
    assert.equal(r.code, 2, r.out)
    assert.equal(existsSync(wt), true)
  })

  test("ORCH_HOOK_WAIT 도 정수여야 한다", async () => {
    const done = await removeWorktree({}, [], { env: { ORCH_HOOK_WAIT: "-1" } })
    assert.equal(done.code, 2, done.out)
    assert.equal(existsSync(wt), true)
  })

  test("디렉터리가 아니면 없음 줄을 내고 1 이다", async () => {
    rmSync(wt, { recursive: true, force: true })
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    assert.equal(r.stdout, `없음: ${wt}. 다음: \`git worktree list\` 로 경로를 확인한다\n`)
  })
})

describe("짧은 출력", () => {
  test("지우면 REMOVED, 없으면 ABSENT 판정 줄이다", async () => {
    env.ORCH_OUTPUT = "short"
    try {
      const r = await removeWorktree({})
      assert.equal(r.code, 0, r.out)
      assert.match(r.stdout, new RegExp(`^REMOVED ${wt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"))
      assert.ok(
        r.stdout
          .split("\n")
          .filter(Boolean)
          .every((l) => /^[A-Z]/.test(l)),
        r.stdout,
      )
      const again = await removeWorktree({})
      assert.equal(again.code, 1, again.out)
      assert.equal(again.stdout, `ABSENT ${wt}. 다음: \`git worktree list\` 로 경로를 확인한다\n`)
    } finally {
      delete env.ORCH_OUTPUT
    }
  })
})

describe("공백이 든 경로의 짧은 출력", () => {
  test("남긴 줄이 사라지지 않고 경로를 자르지 않는다", async () => {
    const spaced = join(tmp, "My Work", "wt")
    git("-C", repo, "worktree", "add", "-q", "--detach", spaced, "origin/main")
    wt = spaced
    const kept = await removeWorktree({}, [], { env: { ORCH_OUTPUT: "short", ORCH_SESSION_CWD: spaced } })
    assert.equal(kept.code, 1, kept.out)
    has(kept.stdout, `KEPT ${spaced} 이 세션의 기준 폴더`)
    // 가짜 git 은 worktree lock 을 몰라 목록에 잠금 줄을 끼워 넣는다
    const run = memoryGit.run.bind(memoryGit)
    memoryGit.run = (args, call) => {
      const done = run(args, call)
      return args.join(" ").endsWith("worktree list --porcelain") ? { ...done, stdout: done.stdout.replace(`worktree ${spaced}\n`, `$&locked /mnt/a 에서 비교 중\n`) } : done
    }
    const marked = await removeWorktree({}, [], { env: { ORCH_OUTPUT: "short" } })
    has(marked.stdout, `KEPT ${spaced} 남김 표시 (/mnt/a 에서 비교 중)`)
    memoryGit.run = run
    const done = await removeWorktree({}, [], { env: { ORCH_OUTPUT: "short" } })
    has(done.stdout, `REMOVED ${spaced}\n`)
    const again = await removeWorktree({}, [], { env: { ORCH_OUTPUT: "short" } })
    has(again.stdout, `ABSENT ${spaced}`)
  })
})

describe("원격에 없는 커밋", () => {
  const TITLE = "fix: 리뷰 반영"

  // 워크트리에 원격에 없는 커밋 하나를 만든다
  function localCommit(text: string, title = TITLE): void {
    writeFileSync(join(wt, "a.txt"), text)
    git("-C", wt, "add", "a.txt")
    git("-C", wt, "commit", "-q", "-m", title)
  }

  // 원격의 다른 브랜치에 커밋을 차례로 올린다. 앞에 다른 커밋을 두어 부모와 해시가 워크트리의 커밋과 다르다
  function remoteCommits(branch: string, commits: { text: string; title?: string }[]): void {
    git("-C", repo, "checkout", "-q", "-b", branch, "origin/main")
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", `${branch} 의 앞 커밋`)
    for (const { text, title } of commits) {
      writeFileSync(join(repo, "a.txt"), text)
      git("-C", repo, "add", "a.txt")
      git("-C", repo, "commit", "-q", "-m", title ?? TITLE)
    }
    git("-C", repo, "push", "-q", "origin", branch)
  }

  test("원격 커밋과 제목은 같고 내용이 다르면 거부하고 워크트리와 브랜치를 남긴다", async () => {
    localCommit("원격에 없는 내용")
    remoteCommits("other", [{ text: "다른 작업의 내용" }])
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 원격에 없는 커밋 1 개`)
    assert.equal(existsSync(wt), true)
    git("-C", repo, "rev-parse", "--verify", "refs/heads/feat")
  })

  test("원격 커밋과 들여쓰기만 다르면 거부하고 워크트리와 브랜치를 남긴다", async () => {
    localCommit("if a:\n    b()\n    c()\n")
    remoteCommits("other", [{ text: "if a:\n    b()\nc()\n" }])
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 원격에 없는 커밋 1 개`)
    assert.equal(existsSync(wt), true)
    git("-C", repo, "rev-parse", "--verify", "refs/heads/feat")
  })

  test("되풀이되는 블록에서 고친 자리만 다르면 거부한다", async () => {
    const jobs = (changed: number) => [0, 1, 2].map((n) => `job:\n  a\n  b\n  c\n  d: ${n === changed ? 2 : 1}\n  e\n  f\n  g\n`).join("")
    writeFileSync(join(repo, "a.txt"), jobs(-1))
    git("-C", repo, "add", "a.txt")
    git("-C", repo, "commit", "-q", "-m", "base")
    git("-C", repo, "push", "-q", "origin", "main")
    git("-C", wt, "reset", "-q", "--hard", "origin/main")
    localCommit(jobs(2))
    remoteCommits("other", [{ text: jobs(1) }])
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 원격에 없는 커밋 1 개`)
    assert.equal(existsSync(wt), true)
  })

  test("rebase 로 해시만 바뀐 커밋이 원격에 있으면 지운다", async () => {
    localCommit("a", "fix(x): 같은 제목 (#1)")
    remoteCommits("rebased", [{ text: "a", title: "fix(x): 같은 제목 (#1)" }])
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })

  // 메모리 가짜는 partial clone 을 모른다. 실제 git(2.43)은 없는 blob 을 받은 뒤 maintenance.auto 가 꺼져 있지 않으면 gc 를 워크트리에 남긴다
  test("blob 을 나중에 받는 partial clone 에서 비교하느라 부른 git 이 gc 를 남기지 않아 지운다", async (t) => {
    localCommit("a")
    remoteCommits("rebased", [{ text: "a" }])
    const real = memoryGit.run.bind(memoryGit)
    let compared = 0
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      if (args.includes("merge-tree")) {
        compared++
        if (!args.includes("maintenance.auto=false")) writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), procs: [proc(77, "git gc --auto")] }))
      }
      return real(args, call)
    })
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.ok(compared > 0)
    assert.equal(existsSync(wt), false)
  })

  test("같은 제목의 원격 커밋이 여러 브랜치에 있어도 내용이 같은 것을 찾아 지운다", async () => {
    localCommit("a")
    remoteCommits("rebased", [{ text: "a" }, { text: "b" }])
    remoteCommits("other", [{ text: "c" }])
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })

  test("원격 커밋과 비교하지 못하면 거부한다", async (t) => {
    localCommit("a")
    remoteCommits("rebased", [{ text: "a" }])
    const real = memoryGit.run.bind(memoryGit)
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) =>
      args.includes("merge-tree") ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false as const } : real(args, call),
    )
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "원격에 없는 커밋 1 개")
    assert.equal(existsSync(wt), true)
  })

  // 합치기 드라이버(.gitattributes 의 merge)가 이 워크트리의 변경을 버리면 다시 얹은 트리가 원격 커밋의 트리와 같아진다
  test("다시 얹은 트리가 원격 커밋과 같아도 바뀐 파일 이름이 다르면 거부한다", async (t) => {
    localCommit("내 변경\n")
    git("-C", repo, "checkout", "-q", "-b", "other", "origin/main")
    writeFileSync(join(repo, "b.txt"), "다른 파일\n")
    git("-C", repo, "add", "b.txt")
    git("-C", repo, "commit", "-q", "-m", TITLE)
    git("-C", repo, "push", "-q", "origin", "other")
    const run = memoryGit.run.bind(memoryGit)
    t.mock.method(memoryGit, "run", (args: string[], call?: Parameters<MemoryGit["run"]>[1]) => (args.includes("merge-tree") ? run(["-C", repo, "rev-parse", "origin/other^{tree}"]) : run(args, call)))
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "원격에 없는 커밋 1 개")
    assert.equal(existsSync(wt), true)
  })

  test("squash 머지는 제목이 달라 --merged-head 없이는 거부하고, 주면 지운다", async () => {
    writeFileSync(join(wt, "a.txt"), "a")
    git("-C", wt, "add", "a.txt")
    git("-C", wt, "commit", "-q", "-m", "작업 내용")
    const head = git("-C", wt, "rev-parse", "HEAD")
    // 원격 main 에 같은 변경을 PR 제목으로 한 커밋으로 올린다
    writeFileSync(join(repo, "a.txt"), "a")
    git("-C", repo, "add", "a.txt")
    git("-C", repo, "commit", "-q", "-m", "feat: PR 제목 (#2)")
    git("-C", repo, "push", "-q", "origin", "main")
    const refused = await removeWorktree({})
    assert.equal(refused.code, 1, refused.out)
    has(refused.out, `거부: ${wt} 에 원격에 없는 커밋 1 개`)
    assert.equal(existsSync(wt), true)
    const removed = await removeWorktree({}, ["--merged-head", head])
    assert.equal(removed.code, 0, removed.out)
    assert.equal(existsSync(wt), false)
  })

  test("HEAD 가 --merged-head 의 조상이 아니면 거부한다", async () => {
    const other = git("-C", repo, "rev-parse", "HEAD")
    writeFileSync(join(wt, "a.txt"), "a")
    git("-C", wt, "add", "a.txt")
    git("-C", wt, "commit", "-q", "-m", "작업 내용")
    const r = await removeWorktree({}, ["--merged-head", other])
    assert.equal(r.code, 1, r.out)
    has(r.out, "조상도 아니다")
    assert.equal(existsSync(wt), true)
  })

  test("커밋 안 된 변경이 있으면 거부한다", async () => {
    writeFileSync(join(wt, "a.txt"), "a")
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "커밋 안 된 변경")
    assert.equal(existsSync(wt), true)
  })

  for (const [what, words] of [
    ["git status 를", ["status", "--porcelain"]],
    ["멈춘 작업이 있는 git 폴더를", ["rev-parse", "--absolute-git-dir"]],
  ]) {
    test(`${what} 읽지 못하면 잃을 것이 없다고 보지 않고 거부한다`, async (t) => {
      gitFails(t, words as string[])
      const r = await removeWorktree({})
      assert.equal(r.code, 1, r.out)
      has(r.out, "커밋 안 된 변경이 있는지 확인하지 못했다")
      assert.equal(existsSync(wt), true)
    })
  }

  test("남김 표시를 읽지 못하면 표시가 없다고 보지 않고 남긴다", async (t) => {
    gitFails(t, ["worktree", "list", "--porcelain"], 1)
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, `남김: 남김 표시 확인 실패 (${wt})`)
    assert.equal(existsSync(wt), true)
  })

  test("git 이 워크트리를 지우지 못하면 지웠다고 알리지 않고 브랜치에도 손대지 않는다", async (t) => {
    const calls = gitFails(t, ["worktree", "remove"])
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    lacks(r.out, `removed ${wt}`)
    lacks(r.out, "브랜치")
    assert.equal(existsSync(wt), true)
    assert.ok(!calls.some((line) => /\bbranch -D\b|update-ref -d/.test(line)), calls.join("\n"))
  })

  test("--delete-branch 를 주지 않으면 워크트리만 지우고 브랜치를 남긴다", async () => {
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
    git("-C", repo, "rev-parse", "--verify", "refs/heads/feat")
  })
})

describe("지우기 전의 원격 확인", () => {
  const FETCH_FAILED = { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false as const }

  // 이 저장소가 부른 fetch 를 모은다. fail 을 주면 그 답으로 실패시킨다
  function watchFetch(t: { mock: typeof mock }, fail?: RunResult): string[] {
    const real = memoryGit.run.bind(memoryGit)
    const calls: string[] = []
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      if (!args.includes("fetch")) return real(args, call)
      calls.push(args.slice(args.indexOf("fetch")).join(" "))
      return fail ?? real(args, call)
    })
    return calls
  }

  // 다른 클론에서 원격을 바꾼다. 이 저장소는 fetch 하기 전까지 모른다
  function elsewhere(...push: string[]): void {
    const other = join(tmp, "elsewhere")
    if (!existsSync(other)) git("clone", "-q", git("-C", repo, "remote", "get-url", "origin"), other)
    git("-C", other, "push", "-q", ...push)
  }

  // 워크트리의 feat 에 커밋을 하나 만들어 원격의 브랜치로 올린다
  function pushed(remote = "origin", branch = "feat"): string {
    git("-C", wt, "commit", "-q", "--allow-empty", "-m", "하나뿐인 커밋")
    git("-C", wt, "push", "-q", remote, `HEAD:refs/heads/${branch}`)
    return git("-C", wt, "rev-parse", "HEAD")
  }

  function keptAll(head: string): void {
    assert.equal(existsSync(wt), true)
    assert.equal(git("-C", wt, "rev-parse", "HEAD"), head)
  }

  test("원격에서 지워진 브랜치를 아직 모르면 받아 보고 거부해 워크트리와 브랜치를 남긴다", async () => {
    const head = pushed()
    elsewhere("origin", "--delete", "feat")
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 원격에 없는 커밋 1 개`)
    keptAll(head)
    assert.equal(git("-C", repo, "rev-parse", "refs/heads/feat"), head)
  })

  test("다시 쓰이기 전의 origin/main 에만 있는 detached HEAD 는 거부한다", async () => {
    const before = git("-C", repo, "rev-parse", "origin/main")
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const head = pushed("origin", "main")
    git("-C", repo, "fetch", "-q", "origin")
    elsewhere("--force", "origin", `${before}:refs/heads/main`)
    assert.equal(git("-C", repo, "rev-parse", "origin/main"), head)
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 원격에 없는 커밋 1 개`)
    keptAll(head)
  })

  test("원격을 받지 못하면 이유와 다음 명령을 내고 거부한다", async (t) => {
    const head = pushed()
    watchFetch(t, FETCH_FAILED)
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, "원격에 없는 커밋이 있는지 확인하지 못했다(원격을 받지 못했다: origin: fatal: unable to access)")
    has(r.out, "다음: `git fetch <원격>` 이 되는지 확인하고 다시 실행한다")
    keptAll(head)
  })

  test("--merged-head 로 확인되면 네트워크가 끊겨도 받지 않고 지운다", async (t) => {
    const head = pushed()
    const calls = watchFetch(t, FETCH_FAILED)
    const r = await removeWorktree({}, ["--delete-branch", "--merged-head", head])
    assert.equal(r.code, 0, r.out)
    has(r.out, "deleted branch feat")
    assert.deepEqual(calls, [])
  })

  test("시간을 넘기면 기준 브랜치나 다른 원격으로 다시 기다리지 않는다", async (t) => {
    const head = pushed()
    git("-C", repo, "remote", "add", "upstream", git("-C", repo, "remote", "get-url", "origin"))
    const calls = watchFetch(t, { code: -1, stdout: "", stderr: "", timedOut: true })
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "원격을 받지 못했다: origin: 시간 초과")
    assert.deepEqual(calls, ["fetch -q --prune origin"])
    keptAll(head)
  })

  test("지금 있는 ref 로도 원격에 없는 커밋이 있으면 받지 않고 거부한다", async (t) => {
    git("-C", wt, "commit", "-q", "--allow-empty", "-m", "올리지 않은 커밋")
    const calls = watchFetch(t)
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "원격에 없는 커밋 1 개")
    assert.deepEqual(calls, [])
  })

  test("HEAD 와 만든 리뷰 브랜치를 함께 확인해도 원격은 한 번만 받는다", async (t) => {
    git("-C", wt, "branch", "-m", "review/pr-7")
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const calls = watchFetch(t)
    const r = await removeWorktree({ prViews: { 7: { state: "MERGED", headRefOid: "x" } } }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "deleted branch review/pr-7")
    assert.deepEqual(calls, ["fetch -q --prune origin"])
  })

  test("detached 워크트리를 만든 리뷰 브랜치의 커밋이 지워진 원격 브랜치에만 있으면 브랜치를 남긴다", async () => {
    git("-C", wt, "branch", "-m", "review/pr-7")
    const head = pushed()
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    elsewhere("origin", "--delete", "feat")
    const r = await removeWorktree({ prViews: { 7: { state: "MERGED", headRefOid: "x" } } }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 review/pr-7: 원격에 없는 커밋 1 개")
    assert.equal(git("-C", repo, "rev-parse", "refs/heads/review/pr-7"), head)
  })

  test("--fetched 로 받은 ref 는 다시 받지 않고, 그 밖의 ref 는 근거로 쓰지 않는다", async (t) => {
    const head = pushed()
    const calls = watchFetch(t)
    const refused = await removeWorktree({}, ["--fetched", "refs/remotes/origin/main"])
    assert.equal(refused.code, 1, refused.out)
    has(refused.out, "원격에 없는 커밋 1 개")
    keptAll(head)
    const removed = await removeWorktree({}, ["--fetched", "refs/remotes/origin/main", "--fetched", "refs/remotes/origin/feat"])
    assert.equal(removed.code, 0, removed.out)
    assert.deepEqual(calls, [])
  })

  test("origin 에 없는 커밋이 다른 원격에 있으면 그 원격도 받아 보고 지운다", async (t) => {
    const fork = join(tmp, "fork.git")
    git("init", "-q", "--bare", "-b", "main", fork)
    git("-C", repo, "remote", "add", "fork", fork)
    git("-C", repo, "config", "remote.fork.fetch", "+refs/heads/*:refs/remotes/fork/*")
    pushed("fork")
    const calls = watchFetch(t)
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(calls, ["fetch -q --prune origin", "fetch -q --prune fork"])
  })

  test("fetch 에서 뺀 브랜치에만 커밋이 있으면 그 까닭과 다음 명령을 내고 거부한다", async () => {
    git("-C", repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*\n^refs/heads/tmp/*")
    const head = pushed("origin", "tmp/x")
    git("-C", repo, "update-ref", "refs/remotes/origin/tmp/x", head)
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "원격에 없는 커밋이 있는지 확인하지 못했다(remote.origin.fetch 가 모든 브랜치를 받지 않는다)")
    has(r.out, "다음: 커밋이 든 원격 브랜치를 `git config --get-all remote.<원격>.fetch`")
    keptAll(head)
  })
})

describe("원격을 받는 동안 바뀐 워크트리", () => {
  // 원격을 받은 바로 뒤에 다른 세션이 한 일처럼 change 를 한 번 부른다
  function duringFetch(t: { mock: typeof mock }, change: () => void): void {
    const real = memoryGit.run.bind(memoryGit)
    let done = false
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      const got = real(args, call)
      if (!done && args.includes("fetch")) {
        done = true
        change()
      }
      return got
    })
  }

  test("git 이 무시하는 설정 파일이 생겼으면 거부한다", async (t) => {
    writeFileSync(join(repo, ".git", "info", "exclude"), ".env\n")
    duringFetch(t, () => writeFileSync(join(wt, ".env"), "SECRET=1\n"))
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, "주 checkout 에 같은 내용이 없는 설정 파일(git 이 무시한다): .env")
    assert.equal(readFileSync(join(wt, ".env"), "utf8"), "SECRET=1\n")
  })

  test("HEAD 가 다른 커밋으로 옮겨 갔으면 원격에 있어도 거부한다", async (t) => {
    duringFetch(t, () => {
      git("-C", wt, "commit", "-q", "--allow-empty", "-m", "받는 동안 만든 커밋")
      git("-C", wt, "push", "-q", "origin", "feat")
    })
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 의 HEAD 가 원격을 받는 동안 바뀌었다`)
    assert.equal(existsSync(wt), true)
  })

  // 가짜 lsof 와 ps 가 읽는 상태를 바꾼다
  function setState(change: State): void {
    writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), ...change }))
  }

  test("그 폴더를 쓰는 프로세스가 시작했으면 기다리지 않고 거부한다. 스스로 끝나는 hook 도 같다", async (t) => {
    for (const command of ["node server.js", HOOK]) {
      duringFetch(t, () => setState({ procs: [proc(42, command, { gone: 1 })] }))
      const r = await removeWorktree({}, ["--delete-branch", "--wait", "5"])
      assert.equal(r.code, 1, r.out)
      has(r.out, `거부: ${wt} 를 쓰는 프로세스 1 개 (pid 42)가 확인하는 사이에 시작했다`)
      has(r.out, "다음: 그 프로세스가 끝난 뒤 다시 실행한다")
      assert.equal(r.slept, 0)
      assert.equal(existsSync(wt), true)
      t.mock.restoreAll()
    }
  })

  test("받은 뒤 쓰는 프로세스를 조회하지 못하면 거부한다", async (t) => {
    duringFetch(t, () => setState({ lsofFail: 2 }))
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, "거부: cwd 프로세스 조회 실패")
    assert.equal(existsSync(wt), true)
  })
})

describe("--fetched 의 값", () => {
  for (const ref of ["refs/heads/feat", "refs/remotes/", "refs/remotes/origin/main..refs/heads/feat", "origin/feat", ""])
    test(`원격 추적 ref 의 구체적인 이름이 아닌 「${ref}」 는 사용법 오류로 끝낸다`, async () => {
      git("-C", wt, "commit", "-q", "--allow-empty", "-m", "하나뿐인 커밋")
      const r = await removeWorktree({}, ["--delete-branch", `--fetched=${ref}`])
      assert.equal(r.code, 2, r.out)
      has(r.out, "--fetched 는 refs/remotes/ 로 시작하는 원격 추적 ref 다")
      assert.equal(existsSync(wt), true)
    })
})

describe("원격을 받는 방법과 근거", () => {
  test("pruneTags 를 켠 저장소에서도 로컬 태그를 지우지 않게 받는다", async (t) => {
    // 메모리 가짜는 태그를 정리하지 않는다. 실제 git 이 이 설정으로 태그를 지우지 않는 것은 부르는 인자로 본다
    const calls: string[] = []
    const real = memoryGit.run.bind(memoryGit)
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      if (args.includes("fetch")) calls.push(args.join(" "))
      return real(args, call)
    })
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(calls.length, 1, calls.join("\n"))
    has(calls[0], "-c remote.origin.pruneTags=false fetch -q --prune origin")
  })

  test("모든 브랜치와 함께 받는 PR head 에 있는 커밋은 원격에 있는 것으로 본다", async () => {
    git("-C", repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*\n+refs/pull/*/head:refs/remotes/pr/*")
    git("-C", wt, "checkout", "-q", "--detach")
    git("-C", wt, "commit", "-q", "--allow-empty", "-m", "pr head")
    const head = git("-C", wt, "rev-parse", "HEAD")
    git("-C", wt, "push", "-q", "origin", "HEAD:refs/pull/7/head")
    git("-C", repo, "update-ref", "refs/remotes/pr/7", head)
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })

  test("같은 변경의 커밋도 이번에 받은 ref 에 있을 때만 원격에 있는 것으로 본다", async () => {
    writeFileSync(join(wt, "a.txt"), "a")
    git("-C", wt, "add", "a.txt")
    git("-C", wt, "commit", "-q", "-m", "fix: 같은 변경")
    git("-C", repo, "checkout", "-q", "-b", "rebased", "origin/main")
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "앞 커밋")
    writeFileSync(join(repo, "a.txt"), "a")
    git("-C", repo, "add", "a.txt")
    git("-C", repo, "commit", "-q", "-m", "fix: 같은 변경")
    git("-C", repo, "push", "-q", "origin", "rebased")
    const refused = await removeWorktree({}, ["--fetched", "refs/remotes/origin/main"])
    assert.equal(refused.code, 1, refused.out)
    has(refused.out, "원격에 없는 커밋 1 개")
    const removed = await removeWorktree({}, ["--fetched", "refs/remotes/origin/rebased"])
    assert.equal(removed.code, 0, removed.out)
  })

  test("--merged-head 로 받지 않고 지운 뒤에도 검증 브랜치의 커밋은 원격을 받아 확인한다", async () => {
    git("-C", wt, "branch", "-m", "verify/impl")
    git("-C", wt, "commit", "-q", "--allow-empty", "-m", "하나뿐인 커밋")
    git("-C", wt, "push", "-q", "origin", "HEAD:refs/heads/feat")
    const only = git("-C", wt, "rev-parse", "HEAD")
    git("-C", repo, "branch", "--unset-upstream", "verify/impl")
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const other = join(tmp, "elsewhere")
    git("clone", "-q", git("-C", repo, "remote", "get-url", "origin"), other)
    git("-C", other, "push", "-q", "origin", "--delete", "feat")
    const spec = join(tmp, "spec-verify-impl.md")
    writeFileSync(spec, "# 인수 검증\n\nworker 역할: 검증\n브랜치: `verify/impl`\n")
    recordLaunch(repo, { dispatch: "ctx_v", terminal: null, worktree: realpathSync(wt), run: null, spec })
    const r = await removeWorktree({}, ["--delete-branch", "--merged-head", git("-C", repo, "rev-parse", "origin/main")])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 verify/impl: 원격에 없는 커밋 1 개")
    assert.equal(git("-C", repo, "rev-parse", "refs/heads/verify/impl"), only)
  })
})

describe("쓰는 프로세스 조회", () => {
  test("lsof 가 오류로 끝나면 거부한다. 목록 없이 오류만 낸 1 도 같다", async () => {
    for (const lsofFail of [1, 2]) {
      const r = await removeWorktree({ lsofFail })
      assert.equal(r.code, 1, r.out)
      has(r.out, "거부: cwd 프로세스 조회 실패")
      assert.equal(existsSync(wt), true)
    }
  })

  test("로캘이 C 여도 한글 경로를 쓰는 프로세스를 찾아 거부한다", async () => {
    const korean = join(tmp, "한글-작업")
    git("-C", repo, "worktree", "remove", wt)
    git("-C", repo, "worktree", "add", "-q", korean, "feat")
    wt = korean
    const r = await removeWorktree({ procs: [proc(42, "node server.js")] }, [], { env: { LC_ALL: "C" } })
    assert.equal(r.code, 1, r.out)
    has(r.out, "pid 42")
    assert.equal(existsSync(wt), true)
  })
})

describe("git status 가 보이지 않는 파일", () => {
  function put(root: string, file: string, text = "SECRET=1\n"): void {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }

  beforeEach(() => writeFileSync(join(repo, ".git", "info", "exclude"), ".env*\n*.local.*\nnode_modules/\nbuild/\n.claude/\n.orch/\n"))

  test("status.showUntrackedFiles=no 여도 새 파일이 있으면 거부한다", async () => {
    hideUntracked = true
    writeFileSync(join(wt, "draft.txt"), "x")
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "커밋 안 된 변경")
    assert.equal(existsSync(join(wt, "draft.txt")), true)
  })

  test("주 checkout 에 없거나 내용이 다른 설정 파일은 이름을 알리고 거부한다. 내용은 내지 않는다", async () => {
    put(repo, ".env", "SECRET=main\n")
    put(wt, ".env")
    put(wt, "web/app.local.yml")
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "설정 파일(git 이 무시한다): .env, web/app.local.yml.")
    lacks(r.out, "SECRET")
    lacks(r.out, "워크트리 안의 원본")
    assert.equal(existsSync(join(wt, ".env")), true)
  })

  test("추적하는 파일이 있는 build 폴더 안의 설정 파일도 본다", async () => {
    put(wt, "tools/build/run.sh", "x")
    writeFileSync(join(repo, ".git", "info", "exclude"), ".env*\n")
    git("-C", wt, "add", "-A")
    git("-C", wt, "commit", "-q", "-m", "도구")
    git("-C", wt, "push", "-q", "origin", "feat")
    put(wt, "tools/build/.env")
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "tools/build/.env")
  })

  test("다시 만들 수 있는 폴더에 추적하는 파일이 있는지 읽지 못하면 거부한다", async (t) => {
    put(wt, "build/.env")
    const run = memoryGit.run.bind(memoryGit)
    t.mock.method(memoryGit, "run", (args: string[], call?: Parameters<MemoryGit["run"]>[1]) =>
      args.includes("--literal-pathspecs") ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false } : run(args, call),
    )
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "git 이 무시하는 설정 파일을 확인하지 못했다(fatal: 실패)")
    assert.equal(existsSync(wt), true)
  })

  test("다시 만들 수 있는 폴더, 주 checkout 과 같은 파일, 링크, orch 가 둔 파일, 견본은 막지 않는다", async () => {
    put(repo, ".env")
    put(wt, ".env")
    put(repo, "shared.env", "x")
    writeFileSync(join(repo, ".git", "info", "exclude"), ".env*\n*.env\n*.local.*\nnode_modules/\nbuild/\n.claude/\n.orch/\n")
    symlinkSync(join(repo, "shared.env"), join(wt, "linked.env"))
    put(wt, "node_modules/pkg/.env")
    put(wt, "web/build/.env.production")
    put(wt, ".env.example")
    put(repo, ".claude/settings.local.json", "{}")
    put(wt, ".claude/settings.local.json", '{"permissions":{"deny":["x"]}}')
    put(wt, ".orch/worker-specs/0123/notes.local.md")
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
    assert.equal(existsSync(join(repo, "shared.env")), true)
  })

  test(".envrc 도 주 checkout 에 없으면 이름을 알리고 거부한다", async () => {
    writeFileSync(join(repo, ".git", "info", "exclude"), ".envrc\n")
    put(wt, ".envrc")
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "설정 파일(git 이 무시한다): .envrc")
    assert.equal(existsSync(wt), true)
  })

  // 링크는 파일 시스템의 실제 링크다. 주 checkout 쪽이 지울 워크트리 안의 파일로 끝나면 같은 파일을 두 번 읽게 된다
  const intoWorktree: { name: string; file: string; link: () => void }[] = [
    { name: "파일 링크", file: ".env", link: () => symlinkSync(join(wt, ".env"), join(repo, ".env")) },
    { name: "상대 경로 링크", file: ".env", link: () => symlinkSync("../wt/.env", join(repo, ".env")) },
    { name: "상위 폴더 링크", file: "config/app.local.yml", link: () => symlinkSync(join(wt, "config"), join(repo, "config")) },
    {
      name: "링크를 거친 링크",
      file: ".env",
      link: () => {
        symlinkSync(join(wt, ".env"), join(repo, "shared.env"))
        symlinkSync(join(repo, "shared.env"), join(repo, ".env"))
      },
    },
    {
      // macOS 의 /var 와 /private/var 처럼 링크에 적힌 경로가 워크트리 경로와 글자가 다르다
      name: "다른 이름의 경로를 적은 링크",
      file: ".env",
      link: () => {
        symlinkSync(tmp, join(tmp, "alias"))
        symlinkSync(join(tmp, "alias", "wt", ".env"), join(repo, ".env"))
      },
    },
  ]
  for (const { name, file, link } of intoWorktree) {
    test(`주 checkout 의 설정 파일이 워크트리 안을 가리키면 지우지 않는다: ${name}`, async () => {
      put(wt, file)
      link()
      const r = await removeWorktree({})
      assert.equal(r.code, 1, r.out)
      has(r.out, `설정 파일(git 이 무시한다): ${file}.`)
      // 같은 내용으로 보여 워크트리 쪽을 지우면 원본이 사라진다
      has(r.out, "워크트리 안의 원본은 지우지 말고")
      assert.equal(readFileSync(join(repo, file), "utf8"), "SECRET=1\n")
    })
  }

  test("워크트리의 설정 파일이 링크여도 주 checkout 이 그 링크를 거쳐 워크트리 안에서 끝나면 지우지 않는다", async () => {
    put(wt, "secrets.env.d/values")
    writeFileSync(join(repo, ".git", "info", "exclude"), ".env\nsecrets.env.d/\n")
    symlinkSync("secrets.env.d/values", join(wt, ".env"))
    symlinkSync(join(wt, ".env"), join(repo, ".env"))
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "설정 파일(git 이 무시한다): .env.")
    assert.equal(readFileSync(join(repo, ".env"), "utf8"), "SECRET=1\n")
  })

  test("워크트리를 다른 이름의 경로로 받아도 주 checkout 의 링크가 그 안을 가리키는 것을 안다", () => {
    put(wt, ".env")
    symlinkSync(join(wt, ".env"), join(repo, ".env"))
    symlinkSync(tmp, join(tmp, "alias"))
    const loss = withRun(route, () => unsaved(join(tmp, "alias", "wt"), repo))
    has(loss ?? "", "설정 파일(git 이 무시한다): .env.")
  })

  test("워크트리의 설정 파일이 주 checkout 을 가리키는 링크면 지우고 원본은 남긴다", async () => {
    put(repo, ".env")
    symlinkSync(join(repo, ".env"), join(wt, ".env"))
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
    assert.equal(readFileSync(join(repo, ".env"), "utf8"), "SECRET=1\n")
  })

  test("추적하는 *.local.* 파일은 막지 않는다", async () => {
    // 무시 규칙에 맞는 파일은 -f 를 줘야 추적한다. 추적한 뒤에는 규칙에 맞아도 무시하는 파일이 아니다
    put(wt, "config/app.local.json", "{}")
    git("-C", wt, "add", "-f", "config/app.local.json")
    git("-C", wt, "commit", "-q", "-m", "설정")
    git("-C", wt, "push", "-q", "origin", "feat")
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
  })
})

// git update-index 의 --skip-worktree(S), --assume-unchanged(h) 로 git status 에서 숨긴 파일
describe("git status 에서 숨긴 추적 파일", () => {
  let marks: Record<string, string>
  let committed: Record<string, string>
  // GIT_INDEX_FILE 로 받은 임시 색인에서 표시를 지운 파일
  let shown: Set<string>
  let failOn: string | null
  // UTF-8 이 아닌 이름은 문자열로 적을 수 없어 이 이름을 `k` 와 바이트 0xff 로 본다
  const NOT_UTF8 = "k\uFFFD"
  const bytesOf = (file: string) => (file === NOT_UTF8 ? Buffer.from([0x6b, 0xff]) : Buffer.from(file))
  // core.quotePath=true 일 때 git 이 이름을 적는 꼴
  const quoted = (file: string) => {
    const bytes = [...bytesOf(file)]
    return bytes.every((byte) => byte < 0x80) ? file : `"${bytes.map((byte) => (byte < 0x80 ? String.fromCharCode(byte) : `\\${byte.toString(8)}`)).join("")}"`
  }

  // 메모리 가짜는 색인 파일과 숨김 표시를 모른다. 실제 git(2.43)이 내는 답을 덧씌운다
  beforeEach(() => {
    marks = {}
    committed = { "a.txt": "1\n", "b.txt": "1\n" }
    shown = new Set()
    failOn = null
    for (const [file, text] of Object.entries(committed)) writeFileSync(join(wt, file), text)
    git("-C", wt, "add", "-A")
    git("-C", wt, "commit", "-q", "-m", "파일")
    git("-C", wt, "push", "-q", "origin", "feat")
    // 연결된 워크트리의 색인은 공용 폴더가 아니라 그 워크트리의 git 폴더에 있다
    const own = git("-C", wt, "rev-parse", "--path-format=absolute", "--git-path", "index").trim()
    mkdirSync(dirname(own), { recursive: true })
    writeFileSync(own, "색인")
    const real = memoryGit.run.bind(memoryGit)
    memoryGit.run = (args, call = {}) => {
      const answer = (code: number, stdout = "") => ({ code, stdout, stderr: code > 1 ? "fatal: 실패\n" : "", timedOut: false as const })
      if (failOn && args.includes(failOn)) return answer(128)
      if (args.includes("status")) {
        const done = real(args, call)
        const visible = done.stdout.split("\n").filter((line) => line && !Object.keys(marks).some((file) => quoted(file) === line.slice(3)))
        return { ...done, stdout: visible.map((line) => `${line}\n`).join("") }
      }
      // 실제 git 은 숨긴 파일이 달라졌거나 없어도 막지 않고 지운다
      if (args.includes("worktree") && args.includes("remove") && Object.keys(marks).length) return real([...args.slice(0, -1), "--force", args.at(-1)!], call)
      if (args.includes("ls-files") && args.includes("-v")) {
        // -z 로 받으면 문자열로 읽는 사이에 UTF-8 이 아닌 이름이 바뀌어 그 파일의 수정을 놓친다
        assert.ok(args.includes("--stage") && args.includes("core.quotePath=true") && !args.includes("-z"), args.join(" "))
        const rows = Object.keys(committed).map((file) => `${marks[file] ?? "H"} 100644 ${"0".repeat(40)} 0\t${quoted(file)}\n`)
        return answer(0, rows.join(""))
      }
      if (args.includes("update-index")) {
        // 실제 색인을 바꾸면 사용자가 숨긴 표시가 사라진다. 사본만 고쳐야 한다
        const index = call.env?.GIT_INDEX_FILE
        assert.ok(index && index !== own && readFileSync(index, "utf8") === "색인", `사본이 아닌 색인: ${index}`)
        if (args.includes("--index-info")) {
          for (const row of (call.input ?? "").split("\n").filter(Boolean)) {
            assert.match(row, /^100644 0{40} 0\t/)
            shown.add(row.split("\t")[1])
          }
          return answer(0)
        }
        assert.ok(args.includes("--really-refresh"), args.join(" "))
        const differs = Object.keys(committed).filter((file) => {
          if (marks[file] === "S" && !shown.has(quoted(file))) return false
          return !existsSync(join(wt, file)) || readFileSync(join(wt, file), "utf8") !== committed[file]
        })
        return answer(differs.length ? 1 : 0, differs.map((file) => `${file}: needs update\n`).join(""))
      }
      return real(args, call)
    }
  })

  for (const [mark, option] of [
    ["S", "--skip-worktree"],
    ["h", "--assume-unchanged"],
  ]) {
    test(`${option} 로 숨긴 파일을 고쳤으면 이름을 알리고 거부한다`, async () => {
      marks["a.txt"] = mark
      writeFileSync(join(wt, "a.txt"), "고친 내용\n")
      const r = await removeWorktree({})
      assert.equal(r.code, 1, r.out)
      has(r.out, `거부: ${wt} 에 커밋 안 된 변경(git status 에 안 보이게 숨긴 파일): a.txt`)
      has(r.out, "다음: `git update-index --no-skip-worktree <파일>`")
      lacks(r.out, "b.txt")
      assert.equal(readFileSync(join(wt, "a.txt"), "utf8"), "고친 내용\n")
    })

    test(`${option} 로 숨긴 파일의 내용이 색인과 같으면 지운다`, async () => {
      marks["a.txt"] = mark
      const r = await removeWorktree({})
      assert.equal(r.code, 0, r.out)
      assert.equal(existsSync(wt), false)
    })
  }

  test("sparse checkout 으로 작업 폴더에 없는 파일은 수정으로 보지 않는다", async () => {
    marks["a.txt"] = "S"
    rmSync(join(wt, "a.txt"))
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })

  test("이름이 UTF-8 이 아닌 파일도 sparse checkout 으로 작업 폴더에 없으면 막지 않는다", async () => {
    committed[NOT_UTF8] = "1\n"
    marks[NOT_UTF8] = "S"
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })

  // UTF-8 이 아닌 이름의 파일은 메모리 가짜가 폴더를 훑지 못한다. git 이 이름을 적는 꼴이 같은 한글 이름으로 본다
  test("이름에 ASCII 가 아닌 바이트가 있는 숨긴 파일도 고쳤으면 거부한다", async () => {
    committed["한글 이름.txt"] = "1\n"
    marks["한글 이름.txt"] = "S"
    writeFileSync(join(wt, "한글 이름.txt"), "고친 내용\n")
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "커밋 안 된 변경(git status 에 안 보이게 숨긴 파일): 한글 이름.txt")
    assert.equal(existsSync(wt), true)
  })

  test("--assume-unchanged 로 숨긴 파일을 지웠으면 이름을 알리고 거부한다", async () => {
    marks["a.txt"] = "h"
    rmSync(join(wt, "a.txt"))
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "커밋 안 된 변경(git status 에 안 보이게 숨긴 파일): a.txt")
    assert.equal(existsSync(wt), true)
  })

  test("숨긴 파일을 확인하지 못하면 거부한다", async () => {
    marks["a.txt"] = "S"
    for (const command of ["-v", "--index-info", "--really-refresh"]) {
      failOn = command
      const r = await removeWorktree({})
      assert.equal(r.code, 1, r.out)
      has(r.out, "커밋 안 된 변경이 있는지 확인하지 못했다")
      assert.equal(existsSync(wt), true)
    }
  })
})

describe("터미널 소유 상태", () => {
  const owned = (state: string) => [{ agentTerminalHandle: "t", resource: { terminalHandle: "t", ownershipState: state } }]

  test("사용자 보유 터미널이 있으면 남긴다", async () => {
    const r = await removeWorktree({ terminals: [{ handle: "t", worktreePath: wt }], workers: owned("user_owned") })
    assert.equal(r.code, 1, r.out)
    assert.ok(r.stdout.startsWith(`남김: 사용자 보유 터미널 (${wt}). 다음: `), r.stdout)
    assert.equal(existsSync(wt), true)
  })

  test("소유 상태를 읽지 못하면 남긴다", async () => {
    const r = await removeWorktree({ orcaFail: true })
    assert.equal(r.code, 1, r.out)
    has(r.out, `남김: 터미널 소유 상태 조회 실패 (${wt})`)
    assert.equal(existsSync(wt), true)
  })

  test("기다리는 사이에 사용자가 넘겨받은 터미널은 삭제 직전 확인으로 남긴다", async () => {
    const r = await removeWorktree({
      procs: [proc(41, HOOK, { gone: 2 })],
      terminals: [{ handle: "t", worktreePath: wt }],
      workers: owned("owned"),
      takeoverAt: 1,
    })
    assert.equal(r.code, 1, r.out)
    assert.equal(r.slept, 2)
    has(r.out, `남김: 사용자 보유 터미널 (${wt})`)
    assert.equal(existsSync(wt), true)
  })

  test("owned 터미널만 있으면 지우고 --delete-branch 로 브랜치도 지운다", async () => {
    const r = await removeWorktree({ terminals: [{ handle: "t", worktreePath: wt }], workers: owned("owned") }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, `removed ${wt}`)
    has(r.out, "deleted branch feat")
    assert.equal(existsSync(wt), false)
    assert.equal(memoryGit.run(["-C", repo, "rev-parse", "--verify", "-q", "refs/heads/feat"]).code, 1)
  })
  test("브랜치에 열린 PR 이 있으면 워크트리만 지운다", async () => {
    env.ORCH_OUTPUT = "short"
    const r = await removeWorktree({ prViews: { 7: { state: "OPEN", headRefName: "feat" } } }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, `REMOVED ${wt}`)
    has(r.out, "KEPT branch:feat PR 이 열려 있다")
    assert.equal(existsSync(wt), false)
    git("-C", repo, "rev-parse", "--verify", "refs/heads/feat")
  })

  test("열린 PR 목록 조회가 실패하면 워크트리만 지운다", async () => {
    env.ORCH_OUTPUT = "short"
    const r = await removeWorktree({ prListFailure: { kind: "exit" } }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, `REMOVED ${wt}`)
    has(r.out, "KEPT branch:feat PR 을 읽지 못했다")
    git("-C", repo, "rev-parse", "--verify", "refs/heads/feat")
  })
})

describe("확인한 뒤 브랜치에 생긴 커밋", () => {
  const tipOf = (branch: string) => memoryGit.run(["-C", repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`]).stdout.trim()

  // args 를 부르는 첫 git 호출이 끝난 바로 뒤에 다른 세션이 branch 에 커밋을 더한 것처럼 만든다. 더한 커밋을 낸다
  function commitAfter(t: { mock: typeof mock }, branch: string, when: (args: string[]) => boolean): { sha: string } {
    const real = memoryGit.run.bind(memoryGit)
    const made = { sha: "" }
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      const done = real(args, call)
      if (!made.sha && when(args)) {
        const old = real(["-C", repo, "rev-parse", `refs/heads/${branch}`]).stdout.trim()
        const tree = real(["-C", repo, "rev-parse", `${old}^{tree}`]).stdout.trim()
        made.sha = real(["-C", repo, "commit-tree", tree, "-p", old, "-m", "늦게 생긴 커밋"]).stdout.trim()
        assert.match(made.sha, /^[0-9a-f]{40}$/)
        assert.equal(real(["-C", repo, "update-ref", `refs/heads/${branch}`, made.sha]).code, 0)
      }
      return done
    })
    return made
  }

  test("워크트리의 브랜치는 확인한 끝 커밋에 그대로 있을 때만 지운다", async (t) => {
    const made = commitAfter(t, "feat", (args) => args.includes("worktree") && args.includes("remove"))
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, `removed ${wt}`)
    has(r.out, "브랜치 남김 feat: 확인한 뒤 끝 커밋이 바뀌었다")
    lacks(r.out, "deleted branch")
    assert.equal(tipOf("feat"), made.sha)
  })

  // 원격을 받았으면 처음부터 다시 보므로, 받은 ref 로 두 번째 세는 것이 마지막 조회다
  function lastCount(): (args: string[]) => boolean {
    let counted = 0
    return (args) => args.includes("rev-list") && args.includes("HEAD") && args.includes("--remotes=origin") && ++counted === 2
  }

  test("원격에 없는 커밋을 조회한 직후에 생긴 커밋도 확인하지 않은 것으로 보고 브랜치를 남긴다", async (t) => {
    // 끝 커밋을 조회 뒤에 읽으면 이 커밋을 확인한 것으로 잘못 알고 지운다
    const made = commitAfter(t, "feat", lastCount())
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 feat: 확인한 뒤 끝 커밋이 바뀌었다")
    lacks(r.out, "deleted branch")
    assert.notEqual(made.sha, "")
    assert.equal(tipOf("feat"), made.sha)
  })

  test("기다리는 사이에 워크트리가 다른 커밋으로 옮겨 갔으면 확인하지 않은 처음 브랜치를 남긴다", async (t) => {
    git("-C", wt, "commit", "-q", "--allow-empty", "-m", "원격에 없는 커밋")
    const local = tipOf("feat")
    const real = memoryGit.run.bind(memoryGit)
    let moved = false
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      const done = real(args, call)
      if (!moved && args.includes("--show-current")) {
        moved = true
        git("-C", wt, "checkout", "-q", "--detach", "origin/main")
      }
      return done
    })
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 feat: 확인한 뒤 끝 커밋이 바뀌었다")
    assert.equal(tipOf("feat"), local)
  })

  test("확인한 뒤 detached 워크트리에 생긴 커밋은 가리키는 브랜치가 없어 워크트리를 남긴다", async (t) => {
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const real = memoryGit.run.bind(memoryGit)
    let late = ""
    const isLast = lastCount()
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => {
      const done = real(args, call)
      // 원격에 없는 커밋을 센 뒤 터미널 소유 상태를 다시 읽는 사이에 다른 세션이 커밋한 것이다
      if (!late && isLast(args)) {
        assert.equal(real(["-C", wt, "commit", "-q", "--allow-empty", "-m", "늦게 생긴 커밋"]).code, 0)
        late = real(["-C", wt, "rev-parse", "HEAD"]).stdout.trim()
      }
      return done
    })
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 의 HEAD 가 확인한 뒤 바뀌었다`)
    assert.equal(git("-C", wt, "rev-parse", "HEAD"), late)
  })

  test("detached 워크트리를 만든 리뷰 브랜치도 확인한 끝 커밋에 그대로 있을 때만 지운다", async (t) => {
    git("-C", wt, "branch", "-m", "review/pr-7")
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const made = commitAfter(t, "review/pr-7", (args) => args.includes("rev-list") && args.includes("refs/heads/review/pr-7"))
    const r = await removeWorktree({ prViews: { 7: { state: "MERGED", headRefOid: "x" } } }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 review/pr-7: 확인한 뒤 끝 커밋이 바뀌었다")
    assert.equal(tipOf("review/pr-7"), made.sha)
  })

  test("git 이 브랜치를 지우지 않으면 그 까닭과 함께 남긴다고 알린다", async (t) => {
    const real = memoryGit.run.bind(memoryGit)
    // 다른 워크트리가 그 브랜치에 있을 때 실제 git(2.43)이 내는 답이다
    const stderr = `remote: error: refusing to update checked out branch: refs/heads/feat\nTo ${repo}\n ! [remote rejected] feat (branch is currently checked out)\nerror: failed to push some refs to '${repo}'\n`
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => (args.includes(":refs/heads/feat") ? { code: 1, stdout: "", stderr, timedOut: false as const } : real(args, call)))
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 feat: git 이 거절했다(branch is currently checked out)")
    assert.notEqual(tipOf("feat"), "")
  })
})

describe("브랜치를 지우는 push 와 사용자의 git 설정", () => {
  // 사용자가 그렇게 설정했을 때 실제 git(2.43)이 내는 답. 인자가 있으면 설정을 덮어 거절하지 않는다
  const received = (argv: string[]) => argv.find((arg) => arg.startsWith("--receive-pack=")) ?? ""
  const settings: [string, (argv: string[]) => boolean, string][] = [
    ["push.gpgSign=true", (argv) => argv.includes("push.gpgSign=false"), "fatal: the receiving end does not support --signed push\n"],
    ["push.pushOption=ci.skip", (argv) => argv.includes("push.pushOption="), "fatal: the receiving end does not support push options\n"],
    ["receive.denyDeletes=true", (argv) => received(argv).includes("-c receive.denyDeletes=false "), " ! [remote rejected] feat (deletion prohibited)\n"],
    ["거절하는 pre-receive 훅", (argv) => received(argv).includes("-c core.hooksPath=/dev/null "), " ! [remote rejected] feat (pre-receive hook declined)\n"],
  ]
  for (const [name, overridden, stderr] of settings) {
    test(`${name} 이 있어도 지운다`, async () => {
      rejectPush = (argv) => (overridden(argv) ? "" : stderr)
      const r = await removeWorktree({}, ["--delete-branch"])
      assert.equal(r.code, 0, r.out)
      has(r.out, "deleted branch feat")
    })
  }

  test("체크아웃한 브랜치를 지우도록 설정했어도 다른 워크트리가 쓰는 브랜치는 남긴다", async () => {
    // receive.denyCurrentBranch=ignore, receive.denyDeleteCurrent=ignore 여도 인자로 덮으면 git 이 거절한다
    rejectPush = (argv) =>
      ["receive.denyCurrentBranch=refuse", "receive.denyDeleteCurrent=refuse"].every((pair) => received(argv).includes(`-c ${pair} `))
        ? " ! [remote rejected] feat (branch is currently checked out)\n"
        : ""
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 feat: git 이 거절했다(branch is currently checked out)")
  })

  test("git 이 성공으로 끝났어도 브랜치가 남아 있으면 지웠다고 알리지 않는다", async (t) => {
    // push.recurseSubmodules=only 면 실제 git 은 이 저장소의 브랜치를 건드리지 않고 0 으로 끝난다
    const real = memoryGit.run.bind(memoryGit)
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) => (args.includes(":refs/heads/feat") ? { code: 0, stdout: "", stderr: "", timedOut: false as const } : real(args, call)))
    let pushed: string[] = []
    rejectPush = (argv) => ((pushed = argv), "")
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 feat: git 이 지우지 않았다")
    lacks(r.out, "deleted branch")
    assert.ok(pushed.includes("push.recurseSubmodules=no"), pushed.join(" "))
  })

  test("git 폴더의 이름이 .git 이 아니어도 멈춘 rebase 가 함께 옮길 브랜치는 남긴다", async (t) => {
    // <저장소>/.git 이 `gitdir: ./.bare` 한 줄짜리 파일인 배치다
    const common = join(repo, ".bare")
    const state = join(common, "worktrees", "other", "rebase-merge")
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "update-refs"), `refs/heads/feat\n${"1".repeat(40)}\n${"0".repeat(40)}\n`)
    const real = memoryGit.run.bind(memoryGit)
    t.mock.method(memoryGit, "run", (args: string[], call?: { cwd?: string }) =>
      args.includes("--git-common-dir") ? { code: 0, stdout: `${common}\n`, stderr: "", timedOut: false as const } : real(args, call),
    )
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "브랜치 남김 feat: 진행 중인 rebase 가 함께 옮길 브랜치다")
  })

  for (const where of ["", "worktrees/other"]) {
    test(`${where || "주 checkout"} 의 멈춘 rebase 가 함께 옮길 브랜치는 남긴다`, async () => {
      const state = join(repo, ".git", where, "rebase-merge")
      mkdirSync(state, { recursive: true })
      // git rebase --update-refs 가 적는 꼴. 참조, 옛 값, 새 값이 한 줄씩이다
      writeFileSync(join(state, "update-refs"), `refs/heads/feat\n${"1".repeat(40)}\n${"0".repeat(40)}\n`)
      const r = await removeWorktree({}, ["--delete-branch"])
      assert.equal(r.code, 0, r.out)
      has(r.out, "브랜치 남김 feat: 진행 중인 rebase 가 함께 옮길 브랜치다")
      assert.equal(memoryGit.run(["-C", repo, "rev-parse", "--verify", "-q", "refs/heads/feat"]).code, 0)
    })
  }
})

describe("git status 에 안 보이는 진행 중인 일", () => {
  // 메모리 가짜는 rebase 를 모른다. 실제 git(2.43)이 `git rebase -i --autostash` 를 첫 줄에서 멈췄을 때 두는 폴더를 만든다.
  // 커밋 안 된 변경은 autostash 에만 있고 HEAD 는 원격에 있다
  for (const [name, file] of [
    ["rebase-merge", "autostash"],
    ["rebase-apply", "autostash"],
  ]) {
    test(`멈춘 rebase(${name})가 있으면 지우지 않는다`, async () => {
      const state = join(repo, ".git", "worktrees", "wt", name)
      mkdirSync(state, { recursive: true })
      writeFileSync(join(state, file), "1".repeat(40))
      git("-C", wt, "checkout", "-q", "--detach", "origin/main")
      const r = await removeWorktree({}, ["--delete-branch"])
      assert.equal(r.code, 1, r.out)
      has(r.out, `거부: ${wt} 에 진행 중인 rebase`)
      assert.equal(existsSync(join(state, file)), true)
    })
  }

  test("merge --autostash 가 커밋 전에 멈췄으면 지우지 않는다", async () => {
    // 결과가 HEAD 와 같으면 git status 가 깨끗하다. 커밋 안 된 변경은 MERGE_AUTOSTASH 만 가리킨다
    const stash = join(repo, ".git", "worktrees", "wt", "MERGE_AUTOSTASH")
    writeFileSync(stash, "1".repeat(40))
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 진행 중인 merge`)
    assert.equal(existsSync(stash), true)
  })

  for (const [file, name, finish] of [
    ["MERGE_HEAD", "merge", "`git merge --continue`"],
    ["BISECT_LOG", "bisect", "`git bisect reset`"],
    ["CHERRY_PICK_HEAD", "cherry-pick", "`git cherry-pick --skip`"],
    ["REVERT_HEAD", "revert", "`git revert --continue`"],
  ]) {
    // 충돌을 한쪽으로 풀면 git status 가 깨끗하고, bisect 는 원격에 있는 커밋을 꺼내 둔다
    test(`상태가 깨끗해도 ${file} 가 있으면 지우지 않고 끝내는 명령을 알린다`, async () => {
      writeFileSync(join(repo, ".git", "worktrees", "wt", file), "1".repeat(40))
      git("-C", wt, "checkout", "-q", "--detach", "origin/main")
      const r = await removeWorktree({}, ["--delete-branch"])
      assert.equal(r.code, 1, r.out)
      has(r.out, `거부: ${wt} 에 진행 중인 ${name}`)
      has(r.out, finish)
    })
  }

  test("reftable 저장소처럼 CHERRY_PICK_HEAD 가 파일로 없어도 지우지 않고, 값을 읽지 못해도 지우지 않는다", async () => {
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const run = memoryGit.run
    const answer = (name: string, done: { code: number; stdout: string; stderr: string }) =>
      (memoryGit.run = (args, call) => (args.includes("--verify") && args.includes(name) ? { ...done, timedOut: false } : run.call(memoryGit, args, call)))
    for (const [name, work] of [
      ["CHERRY_PICK_HEAD", "cherry-pick"],
      ["REVERT_HEAD", "revert"],
    ]) {
      answer(name, { code: 0, stdout: `${"1".repeat(40)}\n`, stderr: "" })
      const r = await removeWorktree({}, ["--delete-branch"])
      assert.equal(r.code, 1, r.out)
      has(r.out, `거부: ${wt} 에 진행 중인 ${work}`)
      answer(name, { code: 128, stdout: "", stderr: "fatal: 읽기 오류\n" })
      const unread = await removeWorktree({}, ["--delete-branch"])
      assert.equal(unread.code, 1, unread.out)
      has(unread.out, `${name})을 읽지 못했다 (fatal: 읽기 오류)`)
    }
    memoryGit.run = run
    writeFileSync(join(repo, ".git", "worktrees", "wt", "CHERRY_PICK_HEAD"), "깨짐\n")
    has((await removeWorktree({}, ["--delete-branch"])).out, "CHERRY_PICK_HEAD)을 읽지 못했다")
  })

  test("reftable 저장소처럼 MERGE_AUTOSTASH 가 파일로 없어도 지우지 않고, 같은 이름의 태그뿐이면 막지 않는다", async () => {
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const run = memoryGit.run
    // 여러 참조가 이 이름에 맞으면 실제 git(2.43, 2.51)은 core.warnAmbiguousRefs 를 꺼야 첫 참조의 이름을 낸다. 켜 두면 출력 없이 0 으로 끝난다
    const answer = (code: number, fullName: string, ambiguous = false) =>
      (memoryGit.run = (args, call) => {
        if (args.at(-1) !== "MERGE_AUTOSTASH") return run.call(memoryGit, args, call)
        return {
          code,
          stdout: code ? "" : args.includes("--verify") ? `${"1".repeat(40)}\n` : ambiguous && !args.includes("core.warnAmbiguousRefs=false") ? "" : fullName,
          stderr: "",
          timedOut: false,
        }
      })
    for (const ambiguous of [false, true]) {
      answer(0, "MERGE_AUTOSTASH\n", ambiguous)
      const r = await removeWorktree({}, ["--delete-branch"])
      assert.equal(r.code, 1, r.out)
      has(r.out, `거부: ${wt} 에 진행 중인 merge`)
      // MERGE_HEAD 가 없으면 --continue 와 --abort 는 실패한다
      has(r.out, "`git merge --quit`")
    }
    answer(0, "")
    has((await removeWorktree({}, ["--delete-branch"])).out, "MERGE_AUTOSTASH)인지 확인하지 못했다")
    answer(128, "")
    has((await removeWorktree({}, ["--delete-branch"])).out, "MERGE_AUTOSTASH)을 읽지 못했다")
    // 태그와 브랜치가 함께 있어도 치워 둔 변경이 아니다
    answer(0, "refs/tags/MERGE_AUTOSTASH\n", true)
    const tagged = await removeWorktree({}, [])
    assert.equal(tagged.code, 0, tagged.out)
  })

  test("충돌로 멈춘 git notes merge 가 있으면 지우지 않고 끝내는 명령을 알린다. 끝난 뒤 남는 빈 폴더는 막지 않는다", async () => {
    const tree = join(repo, ".git", "worktrees", "wt", "NOTES_MERGE_WORKTREE")
    mkdirSync(tree)
    writeFileSync(join(tree, "1".repeat(40)), "푼 노트")
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const r = await removeWorktree({}, [])
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 에 진행 중인 git notes merge`)
    has(r.out, "`git notes merge --abort`")
    rmSync(join(tree, "1".repeat(40)))
    // 참조 파일이 깨지면 git 은 없는 것과 똑같이 1 로 끝난다
    const ref = join(dirname(tree), "NOTES_MERGE_REF")
    writeFileSync(ref, "깨짐")
    const broken = await removeWorktree({}, [])
    assert.equal(broken.code, 1, broken.out)
    has(broken.out, "멈춘 git notes merge 가 있는지 확인하지 못했다")
    rmSync(ref)
    const done = await removeWorktree({}, [])
    assert.equal(done.code, 0, done.out)
  })

  test("멈춘 것이 git am 이면 git am 을 끝내는 명령을 알린다", async () => {
    const state = join(repo, ".git", "worktrees", "wt", "rebase-apply")
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "applying"), "")
    git("-C", wt, "checkout", "-q", "--detach", "origin/main")
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 1, r.out)
    has(r.out, "`git am --abort`")
  })

  test("무시된 폴더 안에 다른 저장소가 있으면 거부하고 할 일을 알린다", async () => {
    orphanGit(memoryGit)
    writeFileSync(join(repo, ".git", "info", "exclude"), "dist/\n")
    plantRepo(join(wt, "dist", "mine"))
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, "안에 다른 git 저장소가 있다: dist/mine")
    has(r.out, "다음: ")
    assert.ok(existsSync(wt))
  })

  test("무시된 폴더 안에 다른 워크트리가 있으면 둘 다 남긴다", async () => {
    writeFileSync(join(repo, ".git", "info", "exclude"), "inner/\n")
    const inner = join(wt, "inner", "other")
    git("-C", repo, "worktree", "add", "-q", "--detach", inner, "origin/main")
    writeFileSync(join(inner, "draft.txt"), "아직 커밋하지 않았다\n")
    const r = await removeWorktree({})
    assert.equal(r.code, 1, r.out)
    has(r.out, `거부: ${wt} 안에 다른 워크트리가 있다(${inner})`)
    assert.equal(existsSync(join(inner, "draft.txt")), true)
  })

  test("안쪽 워크트리의 폴더를 이미 지워 등록만 남았으면 막지 않는다", async () => {
    const inner = join(wt, "inner")
    git("-C", repo, "worktree", "add", "-q", "--detach", inner, "origin/main")
    rmSync(inner, { recursive: true, force: true })
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.equal(existsSync(wt), false)
  })
})

describe("detached 워크트리의 브랜치", () => {
  function branchExists(name: string): boolean {
    return memoryGit.run(["-C", repo, "rev-parse", "--verify", "-q", `refs/heads/${name}`]).code === 0
  }

  // 리뷰 worker 처럼 review/pr-7 브랜치로 만든 워크트리에서 PR head 를 detached 로 꺼낸다. PR head 는 원격의 다른 브랜치(topic)에도 있다
  function detachToPrHead(branch = "review/pr-7"): void {
    git("-C", wt, "branch", "-m", branch)
    const other = join(tmp, "other")
    git("clone", "-q", git("-C", repo, "remote", "get-url", "origin"), other)
    git("-C", other, "commit", "-q", "--allow-empty", "-m", "pr head")
    git("-C", other, "push", "-q", "origin", "HEAD:refs/heads/topic")
    git("-C", other, "push", "-q", "origin", "HEAD:refs/pull/7/head")
    git("-C", wt, "fetch", "-q", "origin")
    git("-C", wt, "fetch", "-q", "origin", "refs/pull/7/head")
    git("-C", wt, "checkout", "-q", "--detach", "FETCH_HEAD")
  }

  const merged = { prViews: { 7: { state: "MERGED", headRefOid: "x" } } }

  test("--delete-branch 는 PR 이 닫히고 리뷰가 끝났으면 detached 워크트리를 만든 리뷰 브랜치를 지운다", async () => {
    detachToPrHead()
    const r = await removeWorktree(merged, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "deleted branch review/pr-7")
    assert.ok(
      r.portCalls.some((line) => line.startsWith("pulls.viewJson 7 state,headRefOid ")),
      `PR 7 의 상태를 포트로 읽는다:\n${r.portCalls.join("\n")}`,
    )
    assert.equal(branchExists("review/pr-7"), false)
  })

  test("--delete-branch 가 없으면 detached 워크트리를 만든 브랜치를 남긴다", async () => {
    detachToPrHead()
    const r = await removeWorktree(merged)
    assert.equal(r.code, 0, r.out)
    lacks(r.out, "deleted branch")
    assert.equal(branchExists("review/pr-7"), true)
  })

  test("PR 이 열려 있으면 리뷰 브랜치를 남긴다", async () => {
    detachToPrHead()
    const r = await removeWorktree({ prViews: { 7: { state: "OPEN" } } }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, `removed ${wt}`)
    has(r.out, "브랜치 남김 review/pr-7: PR 이 열려 있다")
    assert.equal(branchExists("review/pr-7"), true)
  })

  test("PR 을 읽지 못하면 리뷰 브랜치를 남긴다", async () => {
    detachToPrHead()
    const r = await removeWorktree({}, ["--delete-branch"])
    has(r.out, "브랜치 남김 review/pr-7: PR 을 읽지 못했다")
    assert.ok(
      r.portCalls.some((line) => line.startsWith("pulls.viewJson 7 state,headRefOid ")),
      r.portCalls.join("\n"),
    )
    assert.equal(branchExists("review/pr-7"), true)
  })

  test("살아 있는 dispatch 가 그 PR 의 리뷰 지시서를 쓰면 리뷰 브랜치를 남긴다", async () => {
    detachToPrHead()
    const spec = join(tmp, "spec-review-pr-7-2.md")
    writeFileSync(spec, "# 다시 리뷰\n")
    const state = { ...merged, workers: [{ taskId: "task_r", dispatchStatus: "running", resource: { ownershipState: "owned" } }], tasks: [{ id: "task_r", status: "running", spec: `지시서 ${spec}` }] }
    const r = await removeWorktree(state, ["--delete-branch"])
    has(r.out, "브랜치 남김 review/pr-7: 리뷰 dispatch 가 살아 있다")
    assert.equal(branchExists("review/pr-7"), true)
  })

  test("살아 있는 지시서 목록을 읽지 못하면 리뷰 브랜치를 남긴다", async () => {
    detachToPrHead()
    const r = await removeWorktree({ ...merged, tasksFail: true }, ["--delete-branch"])
    has(r.out, "브랜치 남김 review/pr-7: 살아 있는 지시서 목록을 읽지 못했다")
    assert.equal(branchExists("review/pr-7"), true)
  })

  test("리뷰 브랜치 이름이 아니면 남긴다", async () => {
    detachToPrHead("feat")
    const r = await removeWorktree(merged, ["--delete-branch"])
    has(r.out, "브랜치 남김 feat: 리뷰 브랜치 이름이 아니다")
    assert.equal(branchExists("feat"), true)
  })

  test("리뷰 브랜치 이름이 아니어도 띄우기 기록의 지시서가 PR 전 검증 지시서면 끝난 검증의 브랜치를 지운다", async () => {
    detachToPrHead("verify/impl")
    const spec = join(tmp, "spec-verify-impl.md")
    writeFileSync(spec, "# 인수 검증\n\nworker 역할: 검증\n브랜치: `verify/impl`\n")
    recordLaunch(repo, { dispatch: "ctx_v", terminal: null, worktree: realpathSync(wt), run: null, spec })
    const live = { workers: [{ taskId: "task_v", dispatchStatus: "running", resource: { ownershipState: "owned" } }], tasks: [{ id: "task_v", status: "running", spec: `지시서 ${spec}` }] }
    const kept = await removeWorktree(live, ["--delete-branch"])
    has(kept.out, "브랜치 남김 verify/impl: 검증 dispatch 가 살아 있다")
    assert.equal(branchExists("verify/impl"), true)
  })

  test("끝난 PR 전 검증의 브랜치는 upstream 과 원격에 없는 커밋이 없으면 지운다", async () => {
    detachToPrHead("verify/impl")
    // make-worktree 는 --no-track 으로 만든다. 이 픽스처의 브랜치는 origin/main 을 따라가므로 그 상태로 맞춘다
    git("-C", repo, "branch", "--unset-upstream", "verify/impl")
    const spec = join(tmp, "spec-verify-impl.md")
    writeFileSync(spec, "# 인수 검증\n\nworker 역할: 검증\n브랜치: `verify/impl`\n")
    recordLaunch(repo, { dispatch: "ctx_v", terminal: null, worktree: realpathSync(wt), run: null, spec })
    const r = await removeWorktree({}, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, "deleted branch verify/impl")
    assert.equal(branchExists("verify/impl"), false)
  })

  test("검증 지시서가 살아 있는지 읽지 못하면 검증 브랜치를 남긴다", async () => {
    const spec = join(tmp, "spec-verify-impl.md")
    writeFileSync(spec, "# 인수 검증\n\nworker 역할: 검증\n브랜치: `verify/impl`\n")
    detachToPrHead("verify/impl")
    git("-C", repo, "branch", "--unset-upstream", "verify/impl")
    recordLaunch(repo, { dispatch: "ctx_v", terminal: null, worktree: realpathSync(wt), run: null, spec })
    const unread = await removeWorktree({ tasksFail: true }, ["--delete-branch"])
    has(unread.out, "브랜치 남김 verify/impl: 살아 있는 지시서 목록을 읽지 못했다")
    assert.equal(branchExists("verify/impl"), true)
  })

  test("원격에 없는 커밋을 세지 못하면 없다고 보지 않고 리뷰 브랜치를 남긴다", async (t) => {
    detachToPrHead()
    gitFails(t, ["rev-list", "refs/heads/review/pr-7"])
    const r = await removeWorktree(merged, ["--delete-branch"])
    has(r.out, "브랜치 남김 review/pr-7: 원격에 없는 커밋 조회 실패")
    assert.equal(branchExists("review/pr-7"), true)
  })

  test("그 브랜치에 원격에 없는 커밋이 있으면 남기고 이유를 낸다", async () => {
    git("-C", wt, "commit", "-q", "--allow-empty", "-m", "local only")
    detachToPrHead()
    const r = await removeWorktree(merged, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    has(r.out, `removed ${wt}`)
    has(r.out, "브랜치 남김 review/pr-7: 원격에 없는 커밋 1 개")
    assert.equal(branchExists("review/pr-7"), true)
  })

  test("처음부터 detached 로 만든 워크트리는 지울 브랜치가 없다", async () => {
    git("-C", repo, "worktree", "remove", wt)
    git("-C", repo, "worktree", "add", "-q", "--detach", wt, "origin/main")
    const r = await removeWorktree(merged, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    lacks(r.out, "deleted branch")
    lacks(r.out, "브랜치 남김")
  })
})

describe("Docker 자원", () => {
  function box(id: string, dir: string) {
    return { Id: id, Name: `/${id}`, Image: "sha256:x", State: { Running: true }, Config: { Labels: { "com.docker.compose.project.working_dir": dir } } }
  }
  function dockerCalls(): string[] {
    return (JSON.parse(readFileSync(stateFile, "utf8")) as { dockerCalls?: string[] }).dockerCalls ?? []
  }

  test("워크트리를 지운 뒤 그 아래에서 띄운 compose 컨테이너만 지운다", async () => {
    const r = await removeWorktree({ docker: { containers: [box("mine", join(wt, "infra")), box("other", join(tmp, "company"))] } })
    assert.equal(r.code, 0, r.out)
    has(r.out, `removed ${wt}`)
    has(r.out, "Docker 컨테이너 삭제 mine (mine)")
    const calls = dockerCalls()
    assert.ok(calls.includes("rm -f -v mine"), calls.join("\n"))
    assert.ok(!calls.some((c) => c.startsWith("rm") && c.includes("other")), calls.join("\n"))
  })

  test("REQ3: 워크트리를 지운 뒤 그 워크트리를 쓰던 끝난 dispatch 의 라벨 컨테이너만 회수한다", async () => {
    const labeled = (id: string, dispatch: string) => ({
      Id: id,
      Name: `/${id}`,
      Image: "sha256:x",
      State: { Running: false },
      Config: { Labels: { "orch.dispatch": dispatch, "orch.created": dispatch } },
    })
    const machine = join(tmp, "machine")
    mkdirSync(join(machine, "docker-created"), { recursive: true })
    const index = { dispatch: "done-9", repo: realpathSync(repo), worktree: realpathSync(wt), daemon: "daemon-1", resources: { containers: [], images: [], volumes: [] } }
    writeFileSync(join(machine, "docker-created", "done-9.json"), JSON.stringify(index))
    const r = await removeWorktree({ docker: { containers: [labeled("mine-job", "done-9"), labeled("other-job", "other-dispatch")] } }, [], {
      env: { ORCH_MACHINE_CONFIG: join(machine, "config.json") },
    })
    assert.equal(r.code, 0, r.out)
    has(r.out, "Docker 컨테이너 삭제 mine-job (mine-job): docker 래퍼가 dispatch done-9 에서 만들었다")
    const calls = dockerCalls()
    assert.ok(calls.includes("rm -f -v mine-job"), calls.join("\n"))
    assert.ok(!calls.some((c) => c.startsWith("rm") && c.includes("other-job")), calls.join("\n"))
  })

  test("설정에 적은 공용 프로젝트의 볼륨은 워크트리를 지운 뒤에도 남고, 같은 작업의 다른 프로젝트 볼륨만 지워진다", async () => {
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ docker: { shared_projects: ["fos-local"] } }))
    const volume = (project: string) => ({ Name: `${project}_db`, Size: "1.5MB", Labels: { "orch.dispatch": "done-9", "com.docker.compose.project": project } })
    const machine = join(tmp, "machine")
    mkdirSync(join(machine, "docker-created"), { recursive: true })
    const index = { dispatch: "done-9", repo: realpathSync(repo), worktree: realpathSync(wt), daemon: "daemon-1", resources: { containers: [], images: [], volumes: ["fos-local_db", "solo_db"] } }
    writeFileSync(join(machine, "docker-created", "done-9.json"), JSON.stringify(index))
    const r = await removeWorktree({ docker: { containers: [], volumes: [volume("fos-local"), volume("solo")] } }, [], { env: { ORCH_MACHINE_CONFIG: join(machine, "config.json") } })
    assert.equal(r.code, 0, r.out)
    has(r.out, "Docker 볼륨 남김 fos-local_db: compose 프로젝트 fos-local 는 config.json 의 docker.shared_projects 에 있다 (1.5MB)")
    has(r.out, "Docker 볼륨 삭제 solo_db: ")
    assert.deepEqual(
      dockerCalls().filter((c) => c.startsWith("volume rm")),
      ["volume rm solo_db"],
    )
  })

  test("Docker 데몬이 꺼져 있으면 경고 한 줄을 내고 0 이다", async () => {
    const r = await removeWorktree({ dockerDown: true })
    assert.equal(r.code, 0, r.out)
    has(r.out, "Docker 정리 건너뜀: 컨테이너 0개로 본다")
    assert.equal(existsSync(wt), false)
  })

  test("거부하면 docker 를 부르지 않는다", async () => {
    writeFileSync(join(wt, "dirty.txt"), "x")
    const r = await removeWorktree({ docker: { containers: [box("mine", wt)] } })
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(dockerCalls(), [])
  })
})

describe("after-cleanup 이벤트", () => {
  type Fired = { file: string; input: Record<string, unknown>; timeoutMs: number; existed: boolean; dockerCalls: string[] }

  // 저장소에 핸들러를 두고 불린 기록을 모은다. 핸들러는 answer 로 끝난다
  function handler(answer: Partial<Awaited<ReturnType<HookExec>>> = {}): Fired[] {
    const file = join(repo, ".orch", "hooks", "after-cleanup.ts")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "// 실행은 runHook 이 맡는다\n")
    const fired: Fired[] = []
    runHook = async (argv, opts) => {
      const { dockerCalls = [] } = JSON.parse(readFileSync(stateFile, "utf8")) as { dockerCalls?: string[] }
      fired.push({ file: argv.at(-1)!, input: JSON.parse(opts.input), timeoutMs: opts.timeoutMs, existed: existsSync(wt), dockerCalls })
      return { code: 0, stdout: "환경을 지웠다\n", stderr: "", ...answer }
    }
    return fired
  }

  test("워크트리를 지우면 Docker 자원을 회수하고 출력한 뒤 지운 경로로 한 번 낸다", async () => {
    const fired = handler()
    const container = { Id: "mine", Name: "/mine", Image: "sha256:x", State: { Running: true }, Config: { Labels: { "com.docker.compose.project.working_dir": wt } } }
    const r = await removeWorktree({ docker: { containers: [container] } }, ["--delete-branch"])
    assert.equal(r.code, 0, r.out)
    assert.equal(fired.length, 1, JSON.stringify(fired))
    const [{ file, input, existed, dockerCalls }] = fired
    assert.equal(file, join(repo, ".orch", "hooks", "after-cleanup.ts"))
    const { time, ...rest } = input
    assert.equal(typeof time, "string")
    assert.deepEqual(rest, { removed: [wt], skipped: [], version: 1, event: "after-cleanup", repo, base: "main", run: null })
    assert.equal(existed, false)
    assert.ok(dockerCalls.includes("rm -f -v mine"), dockerCalls.join("\n"))
    const order = [`removed ${wt}`, "deleted branch feat", "Docker 컨테이너 삭제 mine", "[hook after-cleanup] 환경을 지웠다"].map((line) => r.stdout.indexOf(line))
    assert.ok(order[0] >= 0 && order.every((at, i) => i === 0 || at > order[i - 1]), r.stdout)
  })

  test("링크 경로를 받아도 지운 워크트리의 실제 경로를 넘긴다", async () => {
    const fired = handler()
    const real = wt
    wt = join(tmp, "link")
    symlinkSync(real, wt)
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(
      fired.map(({ input }) => input.removed),
      [[real]],
    )
  })

  test("거부했거나 남겼거나 git 이 지우지 못했거나 이미 없는 경로면 내지 않는다", async (t) => {
    const fired = handler()
    writeFileSync(join(wt, "draft.txt"), "wip\n")
    const refused = await removeWorktree({})
    assert.equal(refused.code, 1, refused.out)
    has(refused.out, "거부: ")
    rmSync(join(wt, "draft.txt"))
    const kept = await removeWorktree({}, [], { env: { ORCH_SESSION_CWD: wt } })
    assert.equal(kept.code, 1, kept.out)
    has(kept.out, "남김: ")
    gitFails(t, ["worktree", "remove"])
    const failed = await removeWorktree({})
    assert.equal(failed.code, 1, failed.out)
    assert.equal(existsSync(wt), true)
    rmSync(wt, { recursive: true, force: true })
    const absent = await removeWorktree({})
    assert.equal(absent.code, 1, absent.out)
    has(absent.out, "없음: ")
    assert.deepEqual(fired, [])
  })

  for (const [what, answer, line] of [
    ["실패해도", { code: 3 }, "HOOK-FAIL after-cleanup 3"],
    ["시간을 넘겨도", { timedOut: true }, "HOOK-FAIL after-cleanup timeout"],
  ] as const) {
    test(`핸들러가 ${what} 종료 코드는 0 이고 짧은 출력에도 HOOK-FAIL 줄이 남는다`, async () => {
      const fired = handler(answer)
      const r = await removeWorktree({}, [], { env: { ORCH_OUTPUT: "short" } })
      assert.equal(r.code, 0, r.out)
      assert.equal(fired.length, 1)
      has(r.stdout, `REMOVED ${wt}\n`)
      has(r.stdout, `${line}\n`)
      assert.equal(existsSync(wt), false)
    })
  }

  test("orch 루트가 같은 after-cleanup 핸들러가 부르면 잠금을 기다리지 않게 다시 내지 않고, 루트가 다르거나 다른 이벤트의 핸들러가 부르면 낸다", async () => {
    const fired = handler()
    const other = join(tmp, "other")
    // 핸들러는 ORCH_DIR 을 절대경로로 물려받는다. 다른 저장소의 핸들러가 불러도 잠금은 그 루트에 있다
    for (const from of [repo, other]) {
      const nested = await removeWorktree({}, [], { env: { ORCH_EVENT: "after-cleanup", ORCH_REPO: from, ORCH_DIR: join(from, ".orch") } })
      assert.equal(nested.code, 0, nested.out)
      assert.equal(existsSync(wt), false)
      has(nested.stdout, "after-cleanup 을 다시 내지 않는다")
      assert.deepEqual(fired, [], from)
      git("-C", repo, "worktree", "add", "-q", wt, "feat")
    }
    for (const from of [
      { ORCH_EVENT: "after-cleanup", ORCH_REPO: other, ORCH_DIR: "" },
      { ORCH_EVENT: "after-merge", ORCH_REPO: repo, ORCH_DIR: join(repo, ".orch") },
    ]) {
      if (!existsSync(wt)) git("-C", repo, "worktree", "add", "-q", wt, "feat")
      fired.length = 0
      const r = await removeWorktree({}, [], { env: from })
      assert.equal(r.code, 0, r.out)
      assert.equal(fired.length, 1, JSON.stringify(from))
    }
  })

  test("시간 제한은 저장소의 hooks.timeouts 를 따르고, 그 값이 틀려 내지 못해도 종료 코드는 0 이다", async () => {
    const fired = handler()
    const config = join(repo, ".orch", "config.json")
    writeFileSync(config, JSON.stringify({ hooks: { timeouts: { "after-cleanup": 7 } } }))
    const r = await removeWorktree({})
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(
      fired.map(({ timeoutMs }) => timeoutMs),
      [7000],
    )
    git("-C", repo, "worktree", "add", "-q", wt, "feat")
    writeFileSync(config, JSON.stringify({ hooks: { timeouts: { "after-cleanup": -1 } } }))
    const broken = await removeWorktree({})
    assert.equal(broken.code, 0, broken.out)
    has(broken.out, "after-cleanup 을 내지 못했다")
    assert.equal(fired.length, 1)
    assert.equal(existsSync(wt), false)
  })
})

describe("옛 경로", () => {})

describe("정리 명령(cleanup-sweep)이 직접 지우는 워크트리", () => {
  const { fx, runSweep, exists, gone } = sweep

  // 메모리 git 은 서브모듈 옵션을 모른다. 검증 워크트리의 reflog 는 시각이 오래된 것이어야 해서 HEAD 가 거쳐 간 커밋을 최근 것부터 둔다
  const headLog = new Map<string, string[]>()

  beforeEach(() => {
    headLog.clear()
    // reflog 의 시각은 읽을 때마다 같아야 한다
    const at = Math.floor((Date.now() - VERIFY_TTL_MS - 60_000) / 1000)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => {
      const log = args.includes("--format=%H %gd") ? headLog.get(args[1]) : undefined
      if (!log)
        return run(
          args.filter((arg) => arg !== "--ignore-submodules=none"),
          call,
        )
      return { code: 0, stdout: log.map((sha) => `${sha} HEAD@{${at}}\n`).join(""), stderr: "", timedOut: false }
    }
  })

  function oldVerify(name: string): string {
    const path = verifyPath(fx.repo, name)
    sweep.git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
    const sha = sweep.git("-C", path, "rev-parse", "HEAD")
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - VERIFY_TTL_MS - 60_000).toISOString(), session: null })
    headLog.set(path, [sha])
    return path
  }

  const verified = (name: string) => sweep.finishedVerify(join(fx.tmp, name))

  test("프로세스 조회가 실패하면 기록한 검증, worker 의 검증, 머지된 워크트리와 남은 폴더를 모두 남기고 이유를 한 줄씩 낸다", async () => {
    const merged = sweep.worktree("merged")
    sweep.squashMerge("merged", merged)
    const residue = join(fx.repo, "worktrees", "repo", "residue")
    mkdirSync(join(residue, "build"), { recursive: true })
    const paths = [oldVerify("held"), verified("outside"), merged, residue]
    fx.answers.set(join(fx.bin, "lsof"), () => ({ code: 2, stdout: "", stderr: "lsof: 첫 줄\n둘째 줄\n", timedOut: false }))
    for (const args of [[], ["--apply"]]) {
      const out = await runSweep(args)
      for (const path of paths) {
        exists(path, out)
        const kept = out.split("\n").filter((line) => line.startsWith(`남김 ${path}: `))
        assert.equal(kept.length, 1, out)
        has(kept[0], "작업 디렉터리 점유 프로세스를 조회하지 못했다(lsof 종료 코드 2): lsof: 첫 줄 둘째 줄")
      }
    }
  })

  test("로캘을 정하지 않은 환경에서도 UTF-8 로캘로 프로세스를 조회한다", async () => {
    const path = oldVerify("locale")
    const locales: (string | undefined)[] = []
    fx.answers.set(join(fx.bin, "lsof"), (_args, env) => {
      locales.push(env.LC_ALL)
      return null
    })
    gone(path, await runSweep(["--apply"]))
    assert.ok(locales.length > 0)
    for (const locale of locales) assert.match(locale ?? "", /\.UTF-8$/)
  })

  test("PR 로 머지를 확인하지 못한 워크트리가 여럿이어도 원격은 회차에 한 번만 받는다", async () => {
    const paths = ["feat-one", "feat-two"].map((name) => sweep.freshGoneBranch(name))
    fx.gitCalls.length = 0
    const out = await runSweep(["--apply"])
    for (const path of paths) sweep.handedOver(path, out)
    const fetches = fx.gitCalls.filter((call) => / fetch /.test(call))
    assert.equal(fetches.length, 1, fetches.join("\n"))
  })

  test("워크트리를 여럿 지워도 after-cleanup 은 정리 전체에서 한 번만 나고 지운 경로를 모두 받는다", async () => {
    const paths = ["feat-one", "feat-two"].map((name) => {
      const path = sweep.worktree(name)
      sweep.squashMerge(name, path)
      return path
    })
    sweep.hook("after-cleanup", 0)
    const out = await runSweep(["--apply"])
    for (const path of paths) gone(path, out)
    const inputs = readFileSync(fx.hookLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { removed: string[] })
    assert.equal(inputs.length, 1, JSON.stringify(inputs))
    assert.deepEqual(inputs[0].removed.toSorted(), paths.toSorted())
  })

  describe("Run 범위로 좁힌 정리가 PR 없이 끝난 워크트리를 볼 때", () => {
    // 코디네이터가 띄워 끝난 worker 의 워크트리 둘. 커밋도 PR 도 없다
    function finished(): string[] {
      const names = ["meas-one", "meas-two"]
      const paths = names.map((name) => sweep.worktree(name, { commits: 0, push: false }))
      fx.workers = paths.map((path, i) => ({
        runId: "run_x",
        dispatchId: `ctx_${i}`,
        dispatchStatus: "completed",
        workerState: "succeeded",
        agentTerminalHandle: `term_${i}`,
        resource: { worktreeId: `x::${path}`, terminalHandle: `term_${i}`, ownershipState: "owned" },
      }))
      fx.allWorkers = fx.workers
      fx.terminals = [...paths.map((path, i) => ({ handle: `term_${i}`, worktreePath: path })), { handle: "tm", agentIdentity: "codex" }]
      paths.forEach((path, i) => sweep.inWorld(() => recordLaunch(fx.repo, { dispatch: `ctx_${i}`, terminal: `term_${i}`, worktree: path, run: "run_x", branch: names[i] })))
      // 다른 메인이 저장소를 맡고 있어 --run 없는 정리가 이 Run 의 워크트리로 좁혀진다
      fx.runs = { main: [], run_x: fx.workers }
      const entries = join(fx.repo, ".orch", "state", "loop-runs")
      mkdirSync(entries, { recursive: true })
      writeFileSync(join(entries, "main.json"), JSON.stringify({ run: "main", registered_at: "2026-11-17T00:00:00Z", coordinator_terminal: "tm" }))
      const ok = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: "", timedOut: false })
      fx.answers.set(fx.env.ORCA!, (a) => {
        if (a[1] === "run-current") return ok({ ok: true, result: { run: { id: "run_x" } } })
        if (a[1] === "run-list") return ok({ ok: true, result: { runs: [{ id: "main", coordinator_handle: "tm" }, { id: "run_x" }] } })
        return null
      })
      return paths
    }
    const fetches = () => fx.gitCalls.filter((call) => / fetch /.test(call))

    test("처음 필요할 때 한 번만 받아 함께 쓴다", async () => {
      const paths = finished()
      fx.gitCalls.length = 0
      const out = await runSweep(["--apply"])
      for (const path of paths) sweep.handedOver(path, out)
      assert.equal(fetches().length, 1, fetches().join("\n"))
    })

    test("범위 밖인 워크트리 자리에 남은 폴더는 산출물만 있어도 옮기지 않는다", async () => {
      const paths = finished()
      const left = join(fx.repo, "worktrees", "repo", "old-build")
      mkdirSync(join(left, "build"), { recursive: true })
      const out = await runSweep(["--apply"])
      sweep.handedOver(paths[0], out)
      exists(left, out)
    })

    test("원격이 답하지 않으면 한 번만 기다리고, 터미널을 닫기 전에 모두 남긴다", async () => {
      const paths = finished()
      fx.gitCalls.length = 0
      const run = fx.git.run
      fx.git.run = (args, call) => (args.includes("fetch") ? { code: -1, stdout: "", stderr: "", timedOut: true } : run.call(fx.git, args, call))
      const out = await runSweep(["--apply"])
      for (const path of paths) {
        exists(path, out)
      }
      has(out, `건너뜀 ${paths[0]}: 원격 브랜치를 모두 받지 못해 커밋이 원격에 있는지 확인하지 못했다`)
      assert.equal(fetches().length, 1, fetches().join("\n"))
      assert.deepEqual(sweep.sweepCalls("terminal close"), [])
      assert.deepEqual(sweep.sweepCalls("worker-release"), [])
    })
  })

  test("6시간이 지난 검증 워크트리도 HEAD 가 옮겨졌으면 커밋과 기록을 남긴다", async () => {
    const path = oldVerify("moved")
    sweep.git("-C", path, "commit", "-q", "--allow-empty", "-m", "검증 중에 만든 커밋")
    const head = sweep.git("-C", path, "rev-parse", "HEAD")
    headLog.set(path, [head, ...headLog.get(path)!])
    for (const args of [[], ["--apply"]]) {
      const out = await runSweep(args)
      exists(path, out)
      has(out, `남김 검증 워크트리 ${path} (기록 moved): HEAD 가 만든 커밋`)
      has(out, `${head} 로 움직였다`)
    }
    assert.ok(readVerifyRecord(fx.repo, "moved"))
  })

  test("주 checkout 에 없는 설정 파일이 있으면 터미널을 닫기 전에 남기고 이름을 알린다", async () => {
    const merged = sweep.mergedWorkerWithTerminal("merged", "succeeded", "completed")
    const outside = verified("outside")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env\n/worktrees/\n")
    for (const path of [merged, outside]) writeFileSync(join(path, ".env"), "SECRET=1\n")
    const out = await runSweep(["--run", "run_x", "--apply"])
    for (const path of [merged, outside]) exists(path, out)
    has(out, `건너뜀 ${merged}: 주 checkout 에 같은 내용이 없는 설정 파일(git 이 무시한다): .env`)
    assert.deepEqual(sweep.sweepCalls("terminal close"), [])
    const all = await runSweep(["--apply"])
    exists(outside, all)
    has(all, `건너뜀 검증 워크트리 ${outside} (spec-verify-outside.md): 주 checkout 에 같은 내용이 없는 설정 파일(git 이 무시한다): .env`)
  })
})
