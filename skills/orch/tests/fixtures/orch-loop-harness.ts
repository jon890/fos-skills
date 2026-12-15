// orch-loop.spec.ts 와 orch-loop-process*.spec.ts 가 함께 쓰는 준비와 도우미. 테스트 파일마다 useLoopHarness() 를 한 번 부른다.
// 가짜 orca 와 gh 는 ORCA, GH, 가짜 정리와 보드 동기화는 CLEANUP_SWEEP, BOARD_SYNC 로 넣는다. 가짜 명령은 받은 인자를 파일에 적는다.
// 띄운 루프는 테스트마다 끝낸다. 프로세스 그룹과 이 임시 저장소 경로를 명령줄에 가진 프로세스까지 끊고, loop.json 의 pid 가 남지 않는지 본다.
// 서버(script-server.ts)는 이 모듈을 읽은 테스트 파일마다 하나다. node --test 가 파일마다 프로세스를 따로 띄운다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fakeBin } from './fake-bin.ts'
import { memoryCalls, writeMemorySpec } from './github-spec.ts'
import type { MemoryCall } from './github-spec.ts'
import type { MemorySpec } from './github-memory-main.ts'
import { scriptServer } from './script-server.ts'
import type { FakeBin } from './fake-bin.ts'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'

export const SCRIPT = fileURLToPath(new URL('../../scripts/loop/orch-loop.ts', import.meta.url))
export const FUNCTION_SCRIPT = fileURLToPath(new URL('./orch-loop-run.ts', import.meta.url))

// 질문 조회에 답하는 가짜 orca. state.json 을 읽는다. by_run 이 있으면 --run 의 Run 에 그 목록으로 답한다.
// statuses 는 status 조회에, workers 는 worker-list 에 답한다. fail 이면 실패로, sleep 이 있으면 그 초만큼 잔 뒤 답한다.
// slow_run_current 는 run-current 만 그 초만큼 늦게 답한다. bound 가 있으면 그 Run 에 묶인 호출자처럼 run-current 에 그 Run 을 내고, 다른 Run 의 check 를 consumer_fenced 로 거부한다.
// 환경 변수 FAKE_ORCA_CALLER 가 있으면 그 프로세스의 run-current 는 그 Run(빈 값이면 묶이지 않음)이다. --stop 의 Run 대조를 본다.
// 환경 변수 FAKE_ORCA_HOLD(파일 경로)가 있으면 그 프로세스의 명의 확인(check --peek)에서 <경로>.entered 를 만들고 <경로>.release 가 생길 때까지 기다린다.
// 받은 인자는 calls.jsonl 에 한 줄씩 적는다. 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const dir = process.env.FAKE_DIR
const argv = process.argv.slice(2)
fs.appendFileSync(dir + '/orca-calls.jsonl', JSON.stringify(argv) + '\\n')
const st = JSON.parse(fs.readFileSync(dir + '/orca.json', 'utf8'))
if (st.sleep) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.sleep * 1000)
const hold = process.env.FAKE_ORCA_HOLD
if (hold && argv[1] === 'check' && argv.includes('--peek')) {
  fs.writeFileSync(hold + '.entered', '')
  while (!fs.existsSync(hold + '.release')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
}
if (st.fail) {
  process.stderr.write('offline\\n')
  process.exit(1)
}
const reply = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
const sub = argv[1]
if (sub === 'send') { if(st.send_fail || (st.send_fail_runs || []).includes(argv[argv.indexOf('--to') + 1])) { process.exitCode = 1; process.exit(1) }; reply({ message: { id: 'notice' } }); process.exit(0) }
const run = argv.includes('--run') ? argv[argv.indexOf('--run') + 1] : null
const byRun = st.by_run && run ? st.by_run[run] || [] : null
if (st.bound && sub === 'check' && run && run !== st.bound) {
  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'consumer_fenced', message: 'This caller is bound to Run ' + st.bound + ', not Run ' + run } }) + '\\n')
  process.exit(1)
}
if (st.unbound_fenced && sub === 'check' && run) {
  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'consumer_fenced', message: 'This caller is not bound; consumer_fenced for bound to Run ' + run } }) + '\\n')
  process.exit(1)
}
if (sub === 'run-current') {
  if (st.fail_run_current) { process.stderr.write('caller offline\\n'); process.exit(1) }
  if (st.slow_run_current) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.slow_run_current * 1000)
  const caller = process.env.FAKE_ORCA_CALLER
  reply({ run: caller !== undefined ? (caller ? { id: caller } : null) : st.bound ? { id: st.bound } : null })
  process.exit(0)
}
if (sub === 'check' && st.question_fail && !argv.includes('--all')) { process.stderr.write('questions offline\\n'); process.exit(1) }
if (sub === 'check' && argv.includes('--all') && argv.some((a) => a.split(',').includes('status'))) reply({ messages: st.statuses || [] })
else if (sub === 'check' && argv.includes('--all')) reply({ messages: byRun || st.messages || [] })
else if (sub === 'task-list') reply({ tasks: st.tasks || [] })
else if (sub === 'worker-list') reply({ workers: st.workers || [], page: {} })
else if (sub === 'worker-show') {
  const row = (st.workers || []).find((w) => w.dispatchId === argv[argv.indexOf('--dispatch') + 1])
  reply(row ? { dispatch: { id: row.dispatchId, status: row.dispatchStatus, runId: st.bound || 'r' }, worker: { agentTerminalHandle: row.agentTerminalHandle } } : {})
}
else if (sub === 'reply') reply({ message: { id: 'replied' } })
else if (sub === 'check') reply({ messages: [] })
else if (sub === 'inbox') reply({ messages: (st.inbox || {})[argv[argv.indexOf('--terminal') + 1]] || [] })
else if (sub === 'run-list') reply({ runs: st.runs || [] })
else if (sub === 'run-show') {
  const id = argv[argv.indexOf('--id') + 1]
  if ((st.missing_runs || []).includes(id)) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'run_not_found', message: 'not found' } }))
    process.exit(1)
  }
  reply({ run: (st.run_details || st.runs || []).find(row => row.id === id) })
}
else if (argv[0] === 'repo' && sub === 'list') reply({ repos: st.repos || [] })
else if (argv[0] === 'terminal' && sub === 'list') reply({ terminals: st.terminals || [] })
else reply({})
`

// 정리와 보드 동기화 가짜. 받은 인자를 <이름>.jsonl 에 적고, <이름>.json 의 sleep(초)만큼 잔 뒤 code 로 끝난다.
// ignore_term 이면 TERM 을 무시하고, pid_file 이 있으면 자기 pid 와 부모 pid 를 그 파일에 적은 뒤 잔다
function fakeScript(name: string): string {
  return `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const dir = process.env.FAKE_DIR
appendFileSync(dir + '/${name}.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n')
if ('${name}' === 'sweep' && process.env.ORCH_SWEEP_CACHE) {
  writeFileSync(dir + '/sweep-workers.json', readFileSync(process.env.ORCH_SWEEP_CACHE + '/known-workers.json', 'utf8'))
  writeFileSync(dir + '/sweep-cache.txt', process.env.ORCH_SWEEP_CACHE)
}
const st = existsSync(dir + '/${name}.json') ? JSON.parse(readFileSync(dir + '/${name}.json', 'utf8')) : {}
if (st.ignore_term) process.on('SIGTERM', () => {})
if (st.pid_file) writeFileSync(st.pid_file, process.pid + ' ' + process.ppid + '\\n')
if (st.sleep) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.sleep * 1000)
console.log('${name} 돌았다')
if (st.stdout) console.log(st.stdout)
process.exitCode = st.code ?? 0
`
}

// 핸들러가 받은 stdin 을 RECEIVED_DIR/<이벤트>.jsonl 에 한 줄씩 적고, HOOK_CODE_<이벤트> 로 끝난다
function handler(event: string): string {
  const key = `HOOK_CODE_${event.replaceAll('-', '_')}`
  return `import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(process.env.RECEIVED_DIR + '/${event}.jsonl', readFileSync(0, 'utf8') + '\\n')
process.exitCode = Number(process.env.${key} || '0')
`
}

// 틱 자식(--tick)만 결과 줄 없이 3 으로 끝나게 하는 preload. TICK_FAIL_UNTIL 번째 틱까지 그렇다
const PRELOAD = `import { writeSync } from 'node:fs'
const argv = process.argv
const at = argv.indexOf('--tick-number')
if (argv.some((a) => a.endsWith('orch-loop.ts') || a.endsWith('orch-loop-run.ts')) && argv.includes('--tick') && Number(argv[at + 1]) <= Number(process.env.TICK_FAIL_UNTIL || '0')) {
  writeSync(1, '결과 없이 끝난다\\n')
  process.exit(3)
}
`

export type Json = Record<string, unknown>
export type Result = { code: number | null; stdout: string; stderr: string }

// binDir 는 파일마다 한 번, 나머지는 테스트마다 useLoopHarness 의 준비가 새로 만든다.
// 다른 모듈에서는 다시 대입할 수 없어 저장소를 바꾸는 테스트는 useRepo 를 부른다
export let binDir: string
export let tmp: string
export let repo: string
export let env: NodeJS.ProcessEnv
// 가짜 gh 실행 파일. 루프의 GitHub 읽기와 쓰기는 메모리 모델(GITHUB_MEMORY)이 답하므로 여기 닿지 않는다.
// gh 실행 자체(틱의 연결 실패 표시를 자식끼리 나누는 것)를 보는 테스트만 규칙을 둔다
export let gh: FakeBin
// GitHub 메모리 모델 명세 파일과 포트 호출 기록 파일(fixtures/github-spec.ts)
export let memorySpec: string
export let memoryLog: string

export function useRepo(dir: string): void {
  repo = dir
}

export const spawned: ChildProcess[] = []

// 테스트 파일마다 한 번 부른다. 가짜 명령 폴더와 테스트마다의 임시 저장소를 만들고, 띄운 루프를 테스트마다 끝낸다
export function useLoopHarness(): void {
  before(() => {
    binDir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-bin-')))
    linkBin(binDir, 'orca', FAKE_ORCA.replace(/^#![^\n]*\n/, ''))
    writeFileSync(join(binDir, 'sweep.ts'), fakeScript('sweep'))
    writeFileSync(join(binDir, 'board.ts'), fakeScript('board'))
    writeFileSync(join(binDir, 'preload.mjs'), PRELOAD)
  })
  after(() => rmSync(binDir, { recursive: true, force: true }))

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-')))
    repo = join(tmp, 'repo')
    mkdirSync(join(tmp, 'received'), { recursive: true })
    mkdirSync(repo)
    gh = fakeBin(tmp, 'gh', [])
    memorySpec = join(tmp, 'github-memory.json')
    memoryLog = join(tmp, 'github-calls.jsonl')
    env = {
      ...process.env,
      HOME: repo,
      // 가짜 orca 의 #! 줄과 핸들러가 이 테스트의 node 를 쓰게 한다
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
      ORCA: join(binDir, 'orca'),
      GH: gh.path,
      GITHUB_MEMORY: memorySpec,
      GITHUB_MEMORY_CALLS: memoryLog,
      CLEANUP_SWEEP: join(binDir, 'sweep.ts'),
      BOARD_SYNC: join(binDir, 'board.ts'),
      FAKE_DIR: tmp,
      RECEIVED_DIR: join(tmp, 'received'),
      // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
      GIT_CEILING_DIRECTORIES: tmp,
      // 사용자 입력 기록과 닫은 질문(lib/machine/machine.ts)을 이 머신의 폴더에서 읽지 않는다
      ORCH_MACHINE_DIR: join(tmp, 'machine'),
      // 루프 부모의 하루 한 번 모델 감지가 실제 codex 를 부르지 않게 없는 실행 파일로 고정한다(model-watch.spec.ts 가 따로 본다)
      CODEX_BIN: join(tmp, 'no-codex'),
      ORCH_PLUGIN_UPDATE_HOME: join(tmp, 'claude'),
      ORCA_CLAUDE_PROFILES: join(tmp, 'profiles'),
      ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, 'plugin-update-state'),
    }
    delete env.ORCA_PANE_KEY
    delete env.ORCA_TERMINAL_HANDLE
    delete env.ORCH_DIR
    delete env.ORCH_LOOP_ALIVE_SEC
    delete env.NODE_OPTIONS
    orca({})
    prs([])
  })

  afterEach(async () => {
    // SIGKILL 은 그 프로세스만 죽인다. 틱 자식은 자기 프로세스 그룹이라 부모와 함께 죽지 않고, TERM 을 무시한 정리 가짜가 그 그룹에 남는다.
    // 그룹과, 명령줄에 이 임시 저장소 경로가 든 프로세스까지 끊은 뒤에 폴더를 지운다.
    const state = loopState()
    for (const child of spawned.splice(0)) {
      if (typeof child.pid === 'number' && child.exitCode === null && child.signalCode === null) killPid(child.pid)
    }
    // 서버에서 돈 --foreground --once 는 loop.json 에 서버 pid 를 남긴다. 서버는 다음 테스트도 쓰므로 끄지 않는다
    if (state && typeof state.pid === 'number' && state.pid !== process.pid && state.pid !== server.pid() && pidAlive(state.pid)) killPid(state.pid)
    const marked = pidsMatching(repo)
    for (const pid of marked) killPid(pid)
    const watched = [...(state && typeof state.pid === 'number' && state.pid !== server.pid() ? [state.pid] : []), ...marked]
    await waitDead(watched, 2_000)
    rmSync(tmp, { recursive: true, force: true })
  })
}

export function killPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
  try { process.kill(-pid, 'SIGKILL') } catch { /* 그룹 리더가 아니거나 이미 끝났다 */ }
  try { process.kill(pid, 'SIGKILL') } catch { /* 이미 끝났다 */ }
}

export function pidsMatching(marker: string): number[] {
  if (!marker) return []
  const listed = spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 5_000 })
  if (typeof listed.stdout !== 'string') return []
  const found: number[] = []
  for (const line of listed.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!match || !match[2].includes(marker)) continue
    const pid = Number(match[1])
    if (pid > 1 && pid !== process.pid) found.push(pid)
  }
  return found
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function orca(state: Json): void {
  writeFileSync(join(tmp, 'orca.json'), JSON.stringify(state))
}

// Run 마다 코디네이터 터미널을 두고 에이전트가 실행 중인 것으로 보이게 한다(메인 판정, ADR-035)
export function alive(...runs: string[]): Json {
  return { runs: runs.map((id) => ({ id, coordinator_handle: `t_${id}` })), terminals: runs.map((id) => ({ handle: `t_${id}`, agentIdentity: 'claude', connected: true })) }
}

// 배포 전부터 등록돼 있던 Run(스펙 DECISION24). 새 등록은 메인이 막으므로 파일로 둔다
export function legacyRun(run: string, at = new Date().toISOString()): void {
  write(orchFile('state', 'loop-runs', `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
}

export function fake(name: 'sweep' | 'board', state: Json): void {
  writeFileSync(join(tmp, `${name}.json`), JSON.stringify(state))
}

export const MINE = { number: 1, author: { login: 'me' }, url: 'https://github.com/o/r/pull/1' }
export const THEIRS = { number: 2, author: { login: 'other' }, url: 'https://github.com/o/r/pull/2' }

// 모든 pr list 가 rows 로 답한다(code 가 0 이 아니면 그 종료 코드로 실패한다). 현재 사용자는 me 다
export function prs(rows: Json[], code = 0): void {
  github({
    state: { user: 'me' },
    lists: [code ? { query: {}, failure: { kind: 'exit', code, stderr: 'gh offline\n' } } : { query: {}, rows }],
  })
}

// GitHub 메모리 모델 명세를 통째로 둔다. 다음 루프 호출부터 이 명세로 답한다
export function github(spec: MemorySpec): void {
  writeMemorySpec(memorySpec, spec)
}

// 지금까지 루프가 부른 포트 호출. method 만 고르면 그 메서드의 호출만 준다
export function portCalls(method?: string): MemoryCall[] {
  const calls = memoryCalls(memoryLog)
  return method === undefined ? calls : calls.filter((call) => call.method === method)
}

export function orchFile(...parts: string[]): string {
  return join(repo, '.orch', ...parts)
}

export function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

export function config(value: Json): void {
  write(orchFile('config.json'), JSON.stringify(value))
}

export function hook(event: string): void {
  write(orchFile('hooks', `${event}.ts`), handler(event))
}

export function board(): void {
  write(join(repo, '.orch', 'board.json'), '{"items": []}\n')
}

// --tick 과 --foreground --once 호출은 파일마다 하나 띄운 서버에서 돈다. 호출마다 node 를 띄우고 루프 모듈을 읽는 시간을 줄인다.
// 첫 --tick, preload, --start, 계속 도는 --foreground, real 을 준 --foreground --once 는 실제로 띄운다(수명, 잠금, 신호, 프로세스마다 새 모듈 상태를 본다).
// 서버에서 돈 --once 는 loop.json 과 잠금에 서버 pid 를 남기고 모듈 상태를 다음 호출로 넘긴다. 두 spec 파일에서 아래 테스트는 real 을 쓴다.
// 프로세스마다 새 메모리 상태를 기대하며 --once 를 여러 번 부르는 테스트, --once 뒤 같은 테스트에서 --start, --status, --stop 을 부르는 테스트.
export const server = scriptServer(FUNCTION_SCRIPT)
let tickSpawned = false

export function loop(args: string[], extra: NodeJS.ProcessEnv = {}, real = false): Result {
  const served = !real && !extra.NODE_OPTIONS && (args.includes('--tick') ? tickSpawned : args.includes('--foreground') && args.includes('--once'))
  if (served) {
    const r = server.call(['--repo', repo, ...args], { env: { ...env, ...extra }, cwd: tmp })
    return { code: r.code, stdout: r.stdout, stderr: r.stderr }
  }
  if (args.includes('--tick')) tickSpawned = true
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', extra.NODE_OPTIONS || args.includes('--start') ? SCRIPT : FUNCTION_SCRIPT, '--repo', repo, ...args], {
    env: { ...env, ...extra },
    cwd: tmp,
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { code: done.status, stdout: done.stdout, stderr: done.stderr }
}

export function once(extra: NodeJS.ProcessEnv = {}, args: string[] = ['--run', 'r'], real = false): Result {
  const r = loop([...args, '--foreground', '--once'], extra, real)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  return r
}

export function jsonl(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Json)
    : []
}

// 알림 파일 전부. Run 이 없는 루프의 파일과 Run 마다의 파일(state/loop-events/<Run>.jsonl)을 합친다
export function events(): Json[] {
  return [...sentEvents(), ...queuedEvents()]
}

// Orca 로 실제 보낸 알림
export function sentEvents(): Json[] {
  return jsonl(join(tmp, 'orca-calls.jsonl')).flatMap((args: any) => args[1] === 'send' && args.includes('--payload')
    ? [{ ...JSON.parse(args[args.indexOf('--payload') + 1]), text: args[args.indexOf('--body') + 1] }] : [])
}

// 모아 보내려고 쌓아 둔 알림(state/notice-digest). 아직 DIGEST 로 보내기 전이다
export function queuedEvents(): Json[] {
  const dir = orchFile('state', 'notice-digest')
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('__'))
    .flatMap((name) => (JSON.parse(readFileSync(join(dir, name), 'utf8')).items as Json[]).map((item) => ({ kind: item.kind, text: item.text }))) : []
}

export function received(event: string): Json[] {
  return jsonl(join(tmp, 'received', `${event}.jsonl`))
}

export function argsOf(name: 'sweep' | 'board'): string[][] {
  return jsonl(join(tmp, `${name}.jsonl`)) as unknown as string[][]
}

export function loopState(): Json | null {
  try {
    return JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')) as Json
  } catch {
    return null
  }
}

export function logText(): string {
  return existsSync(orchFile('state', 'loop.log')) ? readFileSync(orchFile('state', 'loop.log'), 'utf8') : ''
}

export function question(id = 'q', created = '2026-01-01T00:00:00Z'): Json {
  return { id, type: 'question', run_id: 'r', to_handle: 'run:r', from_handle: 'dispatch:d', thread_id: id, body: '질문', created_at: created }
}

// 명령줄에 orch-loop 가 든 살아 있는 프로세스다. 그 pid 는 루프 프로세스로 보인다. 테스트가 끝나면 끝낸다
export async function fakeLoop(t: TestContext): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'orch-loop'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await new Promise((resolve) => child.once('spawn', resolve))
  return child.pid as number
}

// 명령줄에 orch-loop 가 없는 살아 있는 프로세스다. 테스트가 끝나면 afterEach 가 끝낸다
export async function otherProcess(): Promise<number> {
  const other = spawn('sleep', ['60'], { stdio: 'ignore' })
  spawned.push(other)
  await new Promise((resolve) => other.once('spawn', resolve))
  return other.pid as number
}

// 늘 1 로 끝나는 가짜 ps 를 PATH 앞에 둔 환경. 루프 프로세스인지 판정할 수 없는 경우다
export function failingPs(): NodeJS.ProcessEnv {
  const dir = join(tmp, 'ps-bin')
  mkdirSync(dir)
  fakeBin(dir, 'ps', [{ code: 1, stderr: 'ps: 실패\n' }])
  return { PATH: `${dir}${delimiter}${env.PATH ?? ''}` }
}

// 실제 ps 를 부르는 가짜 ps. 환경 변수 FAKE_PS_HOLD(파일 경로)가 있으면 그 프로세스의 첫 ps 호출에서 <경로>.entered 를 만들고
// <경로>.release 가 생길 때까지 기다린다. --stop 이 등록을 뺀 뒤 루프 프로세스를 확인하는 자리에서 멈춘다(확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다)
const HOLDING_PS = `const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const hold = process.env.FAKE_PS_HOLD
if (hold && !fs.existsSync(hold + '.entered')) {
  fs.writeFileSync(hold + '.entered', '')
  while (!fs.existsSync(hold + '.release')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
}
const done = spawnSync('/bin/ps', process.argv.slice(2), { stdio: 'inherit' })
process.exit(done.status ?? 1)
`

// 위 가짜 ps 를 PATH 앞에 두고 hold 에서 멈추게 하는 환경
export function holdingPs(hold: string): NodeJS.ProcessEnv {
  const dir = join(tmp, 'holding-ps-bin')
  linkBin(dir, 'ps', HOLDING_PS)
  return { PATH: `${dir}${delimiter}${env.PATH ?? ''}`, FAKE_PS_HOLD: hold }
}

export async function waitDead(pids: number[], ms: number): Promise<void> {
  const until = Date.now() + ms
  while (pids.some(pidAlive) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
}

// 루프를 띄우고 끝날 때까지 loop.json 을 50ms 마다 읽어 둔다
export async function sampled(args: string[], extra: NodeJS.ProcessEnv): Promise<{ code: number | null; samples: Json[] }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, ...args], { env: { ...env, ...extra }, cwd: tmp })
  spawned.push(child)
  const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
  const samples: Json[] = []
  let done = false
  void closed.then(() => (done = true))
  while (!done) {
    const state = loopState()
    if (state) samples.push(state)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { code: await closed, samples }
}
