// orch-loop.ts 를 가짜 orca, gh, 정리 명령, 보드 동기화로 본다. Orca 와 GitHub 에는 닿지 않는다.
// 가짜 orca 와 gh 는 ORCA, GH, 가짜 정리와 보드 동기화는 CLEANUP_SWEEP, BOARD_SYNC 로 넣는다. 가짜 명령은 받은 인자를 파일에 적는다.
// 핸들러(tick, worker-question)는 작업 폴더의 .orch/hooks/ 에 두고 stdin 을 파일에 적게 해서 받은 입력을 본다.
// 띄운 루프는 테스트마다 끝낸다. 프로세스 그룹과 이 임시 저장소 경로를 명령줄에 가진 프로세스까지 끊고, loop.json 의 pid 가 남지 않는지 본다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fakeBin } from './fixtures/fake-bin.ts'
import { scriptServer } from './fixtures/script-server.ts'
import type { FakeBin } from './fixtures/fake-bin.ts'
import { linkBin } from '../../../modules/testkit/fake-bin.ts'

const SCRIPT = fileURLToPath(new URL('../scripts/loop/orch-loop.ts', import.meta.url))
const FUNCTION_SCRIPT = fileURLToPath(new URL('./fixtures/orch-loop-run.ts', import.meta.url))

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
else if (sub === 'check') reply({ messages: [] })
else if (sub === 'inbox') reply({ messages: (st.inbox || {})[argv[argv.indexOf('--terminal') + 1]] || [] })
else if (sub === 'run-list') reply({ runs: st.runs || [] })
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
if (argv.some((a) => a.endsWith('orch-loop.ts')) && argv.includes('--tick') && Number(argv[at + 1]) <= Number(process.env.TICK_FAIL_UNTIL || '0')) {
  writeSync(1, '결과 없이 끝난다\\n')
  process.exit(3)
}
`

type Json = Record<string, unknown>
type Result = { code: number | null; stdout: string; stderr: string }

let binDir: string
let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let gh: FakeBin
const spawned: ChildProcess[] = []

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
  env = {
    ...process.env,
    HOME: repo,
    // 가짜 orca 의 #! 줄과 핸들러가 이 테스트의 node 를 쓰게 한다
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    ORCA: join(binDir, 'orca'),
    GH: gh.path,
    CLEANUP_SWEEP: join(binDir, 'sweep.ts'),
    BOARD_SYNC: join(binDir, 'board.ts'),
    FAKE_DIR: tmp,
    RECEIVED_DIR: join(tmp, 'received'),
    // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
    GIT_CEILING_DIRECTORIES: tmp,
    // 사용자 입력 기록과 닫은 질문(lib/machine.ts)을 이 머신의 폴더에서 읽지 않는다
    ORCH_MACHINE_DIR: join(tmp, 'machine'),
    // 루프 부모의 하루 한 번 모델 감지가 실제 codex 를 부르지 않게 없는 실행 파일로 고정한다(model-watch.spec.ts 가 따로 본다)
    CODEX_BIN: join(tmp, 'no-codex'),
    ORCH_PLUGIN_UPDATE_HOME: join(tmp, 'claude'),
    ORCA_CLAUDE_PROFILES: join(tmp, 'profiles'),
    ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, 'plugin-update-state'),
  }
  delete env.ORCA_PANE_KEY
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

function killPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
  try { process.kill(-pid, 'SIGKILL') } catch { /* 그룹 리더가 아니거나 이미 끝났다 */ }
  try { process.kill(pid, 'SIGKILL') } catch { /* 이미 끝났다 */ }
}

function pidsMatching(marker: string): number[] {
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function orca(state: Json): void {
  writeFileSync(join(tmp, 'orca.json'), JSON.stringify(state))
}

// Run 마다 코디네이터 터미널을 두고 에이전트가 실행 중인 것으로 보이게 한다(메인 판정, ADR-035)
function alive(...runs: string[]): Json {
  return { runs: runs.map((id) => ({ id, coordinator_handle: `t_${id}` })), terminals: runs.map((id) => ({ handle: `t_${id}`, agentIdentity: 'claude', connected: true })) }
}

// 배포 전부터 등록돼 있던 Run(스펙 DECISION24). 새 등록은 메인이 막으므로 파일로 둔다
function legacyRun(run: string, at = new Date().toISOString()): void {
  write(orchFile('state', 'loop-runs', `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
}

function fake(name: 'sweep' | 'board', state: Json): void {
  writeFileSync(join(tmp, `${name}.json`), JSON.stringify(state))
}

const MINE = { number: 1, author: { login: 'me' }, url: 'https://github.com/o/r/pull/1' }
const THEIRS = { number: 2, author: { login: 'other' }, url: 'https://github.com/o/r/pull/2' }

function prs(rows: Json[], code = 0): void {
  gh.setRules([
    { args: ['pr', 'list'], stdout: `${JSON.stringify(rows)}\n`, stderr: code ? 'gh offline\n' : '', code },
    { args: ['api', 'user'], stdout: 'me\n' },
  ])
}

function orchFile(...parts: string[]): string {
  return join(repo, '.orch', ...parts)
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function config(value: Json): void {
  write(orchFile('config.json'), JSON.stringify(value))
}

function hook(event: string): void {
  write(orchFile('hooks', `${event}.ts`), handler(event))
}

function board(): void {
  write(join(repo, '.omc', 'board.json'), '{"items": []}\n')
}

// --tick 과 --foreground --once 호출은 파일마다 하나 띄운 서버에서 돈다. 호출마다 node 를 띄우고 루프 모듈을 읽는 시간을 줄인다.
// 첫 --tick, preload, --start, 계속 도는 --foreground, real 을 준 --foreground --once 는 실제로 띄운다(수명, 잠금, 신호, 프로세스마다 새 모듈 상태를 본다).
// 서버에서 돈 --once 는 loop.json 과 잠금에 서버 pid 를 남기고 모듈 상태를 다음 호출로 넘긴다. 아래 테스트는 real 을 쓴다.
// 프로세스마다 새 메모리 상태를 기대하며 --once 를 여러 번 부르는 테스트, --once 뒤 같은 테스트에서 --start, --status, --stop 을 부르는 테스트.
const server = scriptServer(FUNCTION_SCRIPT)
let tickSpawned = false

function loop(args: string[], extra: NodeJS.ProcessEnv = {}, real = false): Result {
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

function once(extra: NodeJS.ProcessEnv = {}, args: string[] = ['--run', 'r'], real = false): Result {
  const r = loop([...args, '--foreground', '--once'], extra, real)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  return r
}

test('질문·멈춤·끊김 확인과 정리는 한 틱의 worker 목록을 함께 쓴다', () => {
  orca({ workers: [{ dispatchId: 'done', dispatchStatus: 'completed', taskId: 't' }], messages: [] })
  const result = loop(['--run', 'r', '--tick', '--tick-number', '1'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  const calls = jsonl(join(tmp, 'orca-calls.jsonl')) as unknown as string[][]
  assert.equal(calls.filter((args) => args.includes('worker-list')).length, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(tmp, 'sweep-workers.json'), 'utf8')).r, [{ dispatchId: 'done', dispatchStatus: 'completed', taskId: 't' }])
  assert.equal(existsSync(readFileSync(join(tmp, 'sweep-cache.txt'), 'utf8')), false, '틱이 끝나면 임시 목록을 치운다')
})

test('보드 자식에서 gh 전송이 실패하면 정리 자식의 gh 를 건너뛰고 다음 틱부터 다시 부른다', () => {
  board()
  config({ pipeline: { authors: ['me'] }, queue: { required: ['Tests'] } })
  const head = 'a'.repeat(40)
  const opened = { ...MINE, headRefName: 'feat/offline', headRefOid: head, baseRefName: 'main',
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS' }] }
  const libGh = new URL('../scripts/lib/gh.ts', import.meta.url).href
  const boardChild = join(tmp, 'board-gh.ts')
  const sweepChild = join(tmp, 'sweep-gh.ts')
  write(boardChild, `import { gh } from ${JSON.stringify(libGh)}
gh(['pr', 'view', '1'], { cache: false })`)
  write(sweepChild, `import { gh } from ${JSON.stringify(libGh)}
gh(['pr', 'view', '2'], { cache: false })
console.log('로컬 정리 완료')`)
  const childEnv = { BOARD_SYNC: boardChild, CLEANUP_SWEEP: sweepChild }
  const tick = (n: number) => loop(['--run', 'r', '--tick', '--tick-number', String(n)], childEnv)
  const checked = (n: number, offline: boolean) => {
    const result = tick(n)
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /로컬 정리 완료/)
    assert.deepEqual(result.stdout.match(/^LOOP-GH-OFFLINE.*$/gm) ?? [], offline ? [`LOOP-GH-OFFLINE all ${n}`] : [])
    return JSON.parse(result.stdout.trimEnd().split('\n').at(-1)!)
  }
  const views = () => gh.calls().filter(({ argv }) => argv[0] === 'pr' && argv[1] === 'view').map(({ argv }) => argv[2])
  gh.setRules([
    { args: ['pr', 'list'], stdout: JSON.stringify([opened]) },
    { args: ['pr', 'view', '1'], code: 1, stderr: 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host' },
    { stdout: '[]' },
  ])
  assert.deepEqual(checked(1, true).ci, { 1: { head, state: 'passed' } })
  assert.deepEqual(views(), ['1'])
  assert.ok(jsonl(join(tmp, 'orca-calls.jsonl')).some((args) => Array.isArray(args) && args.includes('check')))

  gh.setRules([
    { args: ['pr', 'view', '1'], code: 1, stderr: 'gh: Not Found (HTTP 404)' },
    { stdout: '[]' },
  ])
  checked(2, false)
  assert.deepEqual(views().slice(-2), ['1', '2'])
})

test('같은 GitHub 호스트의 전송 실패가 번갈아도 장애와 회복을 한 번씩 알린다', () => {
  config({ pipeline: { authors: ['me'] } })
  const calls = () => jsonl(join(tmp, 'orca-calls.jsonl')).flatMap((args) => {
    if (!Array.isArray(args) || !args.includes('send')) return []
    const title = String(args[args.indexOf('--subject') + 1])
    return /^(NETWORK-|WATCH-ERROR|DIGEST)/.test(title) ? [title.split(' ')[0]] : []
  })
  const tick = (n: number) => {
    const result = loop(['--run', 'r', '--tick', '--tick-number', String(n)])
    assert.equal(result.code, 0, result.stdout + result.stderr)
    return result
  }
  for (const [i, [code, stderr]] of ([
    [1, 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host'],
    [124, 'Post "https://api.github.com/graphql": dial tcp: i/o timeout'],
    [1, 'error connecting to github.com: connection reset'],
  ] as const).entries()) {
    gh.setRules([{ args: ['pr', 'list'], code, stderr }, { stdout: '[]' }])
    const result = tick(i + 1)
    assert.match(result.stdout, /WATCH-ERROR prs:/)
    assert.match(result.stdout, /LOOP-GH-OFFLINE/)
    assert.deepEqual(calls(), ['NETWORK-DOWN'])
  }
  gh.setRules([{ stdout: '[]' }])
  tick(4)
  tick(5)
  assert.deepEqual(calls(), ['NETWORK-DOWN', 'NETWORK-UP'])
})

function jsonl(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Json)
    : []
}

// 알림 파일 전부. Run 이 없는 루프의 파일과 Run 마다의 파일(state/loop-events/<Run>.jsonl)을 합친다
function events(): Json[] {
  return [...sentEvents(), ...queuedEvents()]
}

// Orca 로 실제 보낸 알림
function sentEvents(): Json[] {
  return jsonl(join(tmp, 'orca-calls.jsonl')).flatMap((args: any) => args[1] === 'send' && args.includes('--payload')
    ? [{ ...JSON.parse(args[args.indexOf('--payload') + 1]), text: args[args.indexOf('--body') + 1] }] : [])
}

// 모아 보내려고 쌓아 둔 알림(state/notice-digest). 아직 DIGEST 로 보내기 전이다
function queuedEvents(): Json[] {
  const dir = orchFile('state', 'notice-digest')
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('__'))
    .flatMap((name) => (JSON.parse(readFileSync(join(dir, name), 'utf8')).items as Json[]).map((item) => ({ kind: item.kind, text: item.text }))) : []
}

function received(event: string): Json[] {
  return jsonl(join(tmp, 'received', `${event}.jsonl`))
}

function argsOf(name: 'sweep' | 'board'): string[][] {
  return jsonl(join(tmp, `${name}.jsonl`)) as unknown as string[][]
}

test('첫 틱에 읽은 리뷰 완료 보고도 보드 동기화에 넘긴다', () => {
  board()
  write(join(repo, '.omc', 'board.json'), JSON.stringify({ items: [{ id: 'review-pr-7', status: 'doing' }] }))
  write(orchFile('state', 'launched-workers', 'review.json'), JSON.stringify({ dispatch: 'review', worktree: repo, run: 'r', spec: '/missing/spec-review-pr-7.md' }))
  orca({ messages: [{ id: 'done', type: 'worker_done', run_id: 'r', payload: { dispatchId: 'review', outcome: 'succeeded' } }] })
  once()
  const args = argsOf('board')[0]
  assert.deepEqual(JSON.parse(args[args.indexOf('--completed-reviews') + 1]), [7])
})

for (const report of [
  { outcome: 'failed', payload: { dispatchId: 'review' } },
  { payload: JSON.stringify({ dispatchId: 'review', outcome: 'failed' }) },
  { payload: { dispatchId: 'review' } },
]) {
  test(`성공하지 않은 리뷰 완료 보고는 보드 완료로 넘기지 않는다: ${JSON.stringify(report)}`, () => {
    board()
    write(join(repo, '.omc', 'board.json'), JSON.stringify({ items: [{ id: 'review-pr-7', status: 'doing' }] }))
    write(orchFile('state', 'launched-workers', 'review.json'), JSON.stringify({ dispatch: 'review', worktree: repo, run: 'r', spec: '/missing/spec-review-pr-7.md' }))
    orca({ messages: [{ id: 'done', type: 'worker_done', run_id: 'r', ...report }] })
    once()
    assert.equal(argsOf('board')[0].includes('--completed-reviews'), false)
  })
}

function loopState(): Json | null {
  try {
    return JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')) as Json
  } catch {
    return null
  }
}

function logText(): string {
  return existsSync(orchFile('state', 'loop.log')) ? readFileSync(orchFile('state', 'loop.log'), 'utf8') : ''
}

function question(id = 'q', created = '2026-01-01T00:00:00Z'): Json {
  return { id, type: 'question', run_id: 'r', to_handle: 'run:r', from_handle: 'dispatch:d', thread_id: id, body: '질문', created_at: created }
}

// 명령줄에 orch-loop 가 든 살아 있는 프로세스다. 그 pid 는 루프 프로세스로 보인다. 테스트가 끝나면 끝낸다
async function fakeLoop(t: TestContext): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'orch-loop'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await new Promise((resolve) => child.once('spawn', resolve))
  return child.pid as number
}

// 명령줄에 orch-loop 가 없는 살아 있는 프로세스다. 테스트가 끝나면 afterEach 가 끝낸다
async function otherProcess(): Promise<number> {
  const other = spawn('sleep', ['60'], { stdio: 'ignore' })
  spawned.push(other)
  await new Promise((resolve) => other.once('spawn', resolve))
  return other.pid as number
}

// 늘 1 로 끝나는 가짜 ps 를 PATH 앞에 둔 환경. 루프 프로세스인지 판정할 수 없는 경우다
function failingPs(): NodeJS.ProcessEnv {
  const dir = join(tmp, 'ps-bin')
  mkdirSync(dir)
  fakeBin(dir, 'ps', [{ code: 1, stderr: 'ps: 실패\n' }])
  return { PATH: `${dir}${delimiter}${env.PATH ?? ''}` }
}

async function waitDead(pids: number[], ms: number): Promise<void> {
  const until = Date.now() + ms
  while (pids.some(pidAlive) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
}

// 루프를 띄우고 끝날 때까지 loop.json 을 50ms 마다 읽어 둔다
async function sampled(args: string[], extra: NodeJS.ProcessEnv): Promise<{ code: number | null; samples: Json[] }> {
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

describe('질문 확인', () => {
  test('새 사용자 결정은 기본 대기가 없어도 핸들러로 요청하고 같은 질문 재전송은 다시 깨우지 않는다', () => {
    hook('decision-pending')
    hook('worker-question')
    const ask = (id: string) => ({ ...question(id), body: '결정: 저장 형식\n권장: JSON' })
    const workers = [{ dispatchId: 'd', dispatchStatus: 'dispatched', agentTerminalHandle: 'term_w' }]
    orca({ messages: [ask('first')], workers })
    once()
    const calls = jsonl(join(tmp, 'orca-calls.jsonl')) as unknown as string[][]
    assert.equal(calls.filter((args) => args.includes('worker-list')).length, 1)
    assert.equal(received('decision-pending').length, 1)
    assert.equal(received('decision-pending')[0].run, 'r')
    assert.equal((received('decision-pending')[0].questions as Json[])[0].id, 'first')
    const workerQuestionCount = received('worker-question').length
    // 질문 감시의 재알림 시간이 지나도 사용자 결정은 DECISION-PENDING 한 번으로만 다룬다.
    write(orchFile('state', 'questions-seen.json'), JSON.stringify({ r: { first: Date.now() / 1000 - 700, retry: Date.now() / 1000 - 700 } }))
    orca({ messages: [ask('first'), ask('retry')], workers })
    once()
    assert.equal(received('decision-pending').length, 1)
    assert.equal(received('decision-pending').length, 1)
    assert.deepEqual(events().filter((e) => e.kind === 'REMINDER'), [])
    assert.equal(received('worker-question').length, workerQuestionCount)
    // 끝난 dispatch 의 질문은 결정 알림에서 제거된다.
    orca({ messages: [ask('retry')], workers: [{ ...workers[0], dispatchStatus: 'completed' }] })
    once()
    assert.equal(received('decision-pending').length, 1)
  })

  test('slow_sec 으로 틱을 나눠도 사용자 결정 알림은 빠른 틱이 낸다. 느린 틱은 결정 알림과 정리 실패 알림을 내지 않는다', () => {
    hook('decision-pending')
    config({ pipeline: { slow_sec: 600 } })
    const workers = [{ dispatchId: 'd', dispatchStatus: 'dispatched', agentTerminalHandle: 'term_w' }]
    orca({ messages: [{ ...question('first'), body: '결정: 저장 형식\n권장: JSON' }], workers })
    const slow = loop(['--run', 'r', '--tick', '--tick-number', '1', '--slow'])
    assert.equal(slow.code, 0, slow.stdout + slow.stderr)
    assert.equal(received('decision-pending').length, 0)
    assert.equal(existsSync(join(tmp, 'sweep-cache.txt')), true, '느린 틱은 정리를 돈다')
    rmSync(join(tmp, 'sweep-cache.txt'))
    const fast = loop(['--run', 'r', '--tick', '--tick-number', '2', '--fast'])
    assert.equal(fast.code, 0, fast.stdout + fast.stderr)
    assert.equal(received('decision-pending').length, 1)
    assert.equal(existsSync(join(tmp, 'sweep-cache.txt')), false, '빠른 틱은 정리를 돌지 않는다')
  })

  test('알린 지 700초 지난 기술 질문은 REMINDER 를 알림 파일에 쓰고 worker-question 이 reminder 를 받는다', () => {
    hook('worker-question')
    orca({ messages: [{ ...question(), body: '기술 질문: 연결을 확인한다' }] })
    write(orchFile('state', 'questions-seen.json'), JSON.stringify({ r: { q: Date.now() / 1000 - 700 } }))
    once()
    const lines = events()
    assert.equal(lines.length, 1, JSON.stringify(lines))
    assert.equal(lines[0].kind, 'UNANSWERED')
    assert.equal(lines[0].text, 'q')
    assert.equal(lines[0].pr, null)
    const inputs = received('worker-question')
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].reminder, true)
    assert.equal(inputs[0].run, 'r')
  })

  test('턴 종료 알림은 앞선 상태 보고와 관계없이 빼고 실제 질문만 UNANSWERED 에 보낸다', () => {
    const q = question('real-question')
    const stop = { ...question('msg_stop_idle'), type: 'escalation', subject: 'Worker stopped without reporting' }
    const ready = { ...question('ready'), type: 'status', subject: `준비됨 #7, head ${'a'.repeat(40)}` }
    orca({ messages: [stop] })
    once()
    assert.deepEqual(events().filter((event) => event.kind === 'UNANSWERED'), [])
    orca({ messages: [q, stop], statuses: [ready] })
    once()
    assert.deepEqual(events().filter((event) => event.kind === 'UNANSWERED').map((event) => event.text), ['real-question'])
  })

  describe('닫힌 질문', () => {
    const SHA = 'a'.repeat(40)
    const ready = { id: 's1', type: 'status', run_id: 'r', payload: { dispatchId: 'd' }, subject: `준비됨 #7, head ${SHA}` }
    const settled = (status: string) => [{ dispatchId: 'd', dispatchStatus: status }]
    const pr = (state: string, head = SHA) =>
      gh.setRules([
        { args: ['pr', 'view', '7'], stdout: `${JSON.stringify({ state, headRefOid: head, commits: [{ oid: head }] })}\n` },
        { args: ['pr', 'list'], stdout: '[]\n' },
        { args: ['api', 'user'], stdout: 'me\n' },
      ])
    const remindLater = () => write(orchFile('state', 'questions-seen.json'), JSON.stringify({ r: { q: Date.now() / 1000 - 700 } }))

    test('dispatch 가 끝났으면 PR 과 답변 메일함을 조회하지 않고 재알림도 하지 않는다', () => {
      hook('worker-question')
      orca({ messages: [question()], statuses: [ready], workers: settled('completed') })
      pr('MERGED')
      remindLater()
      once()
      assert.deepEqual(events(), [])
      assert.deepEqual(received('worker-question'), [])
      assert.doesNotMatch(logText(), /^(?:QUESTION|REMINDER|REMINDER-SKIP) q/m)
      const viewed = () => gh.calls().filter((c) => c.argv.includes('view')).length
      assert.equal(viewed(), 0)
      remindLater()
      once()
      assert.deepEqual(events(), [])
      assert.equal(viewed(), 0)
      const inbox = jsonl(join(tmp, 'orca-calls.jsonl')) as unknown as string[][]
      assert.equal(inbox.filter((args) => args.includes('inbox')).length, 0)
    })

    for (const legacy of [false, true]) {
      test(`공유 기록 쓰기 실패에도 질문 확인과 나머지 틱을 계속한다: legacy=${legacy}`, () => {
        orca({ messages: [question()], statuses: [ready], workers: settled('completed') })
        pr('MERGED')
        remindLater()
        if (legacy) write(orchFile('state', 'questions-closed.json'), JSON.stringify({ r: { q: 'already closed' } }))
        const blocked = join(tmp, 'blocked-machine')
        writeFileSync(blocked, 'directory unavailable')
        once({ ORCH_MACHINE_DIR: blocked })
        if (legacy) assert.match(logText(), /공유 닫힌 질문 기록을 쓰지 못했다/)
        assert.doesNotMatch(logText(), /WATCH-ERROR questions/)
        assert.ok(existsSync(join(tmp, 'sweep.jsonl')), '공유 기록 실패 뒤에도 정리를 실행한다')
        assert.deepEqual(events().filter((event) => event.kind === 'REMINDER'), [])
      })
    }

    for (const kind of ['question', 'escalation', 'errored', 'needs-input', 'exited']) {
      test(`${kind}: 다른 저장소 루프도 같은 Run 에서 닫힌 질문을 처음 알리거나 재알림하지 않는다`, () => {
        const stop = !['question', 'escalation'].includes(kind)
        orca({ messages: [{ ...question(), type: stop ? 'escalation' : kind, ...(stop ? { payload: { dispatchId: 'd', stopReason: kind } } : {}) }], statuses: [ready], workers: settled('completed') })
        pr('MERGED')
        remindLater()
        once()
        assert.deepEqual(events(), [])
        // 다른 저장소에는 질문 기록도 PR 도 없다. 공유한 종료 근거만으로 제외해야 한다.
        repo = join(tmp, 'other-repo')
        mkdirSync(repo)
        pr('OPEN', 'b'.repeat(40))
        once()
        assert.doesNotMatch(logText(), /^(?:QUESTION|REMINDER) q /m)
        remindLater()
        once()
        assert.deepEqual(events(), [])
        assert.equal(gh.calls().filter((c) => c.argv.includes('view')).length, 0)
      })
    }

    for (const [name, workers, state, head, reminds] of [
      ['dispatch 가 살아 있다', settled('running'), 'MERGED', SHA, true],
      ['PR 이 열려 있어도 dispatch 는 끝났다', settled('completed'), 'OPEN', SHA, false],
      ['번호만 같은 다른 PR 이어도 dispatch 는 끝났다', settled('completed'), 'MERGED', 'b'.repeat(40), false],
    ] as const) {
      test(`${name}: 살아 있는 dispatch 만 재알림한다`, () => {
        orca({ messages: [question()], statuses: [ready], workers })
        pr(state, head)
        remindLater()
        once()
        assert.deepEqual(events().map((e) => e.kind), reminds ? ['UNANSWERED'] : [])
        assert.doesNotMatch(logText(), /REMINDER-SKIP/)
      })
    }

    test('준비 상태가 없어도 끝난 dispatch 는 재알림하지 않는다', () => {
      orca({ messages: [question()], statuses: [], workers: settled('completed') })
      pr('MERGED')
      remindLater()
      once()
      assert.deepEqual(events().map((e) => e.kind), [])
    })
  })

  test('처음 보는 미답변 질문은 loop.log 에 QUESTION 줄이고 알림 파일에는 쓰지 않는다', () => {
    orca({ messages: [question('q', new Date().toISOString())] })
    once()
    assert.match(logText(), /^QUESTION q question from=dispatch:d: 질문$/m)
    assert.deepEqual(events(), [])
  })

  test('조회 실패는 WATCH-ERROR 한 줄이고 같은 이유는 다시 쓰지 않으며, 한 번 성공한 뒤 실패하면 다시 쓴다', () => {
    board()
    orca({ fail: true })
    once()
    // 멈춤 확인의 worker 목록 조회도 같은 orca 로 실패해 stalls 를 따로 알린다. 여기서는 질문 확인만 본다
    const notStalls = () => events().filter((line) => String(line.text).startsWith('questions: '))
    const first = notStalls()
    assert.equal(first.length, 1, JSON.stringify(first))
    assert.equal(first[0].kind, 'WATCH-ERROR')
    assert.match(String(first[0].text), /^questions: .*offline/)
    // worker 목록이 없으면 정리는 건너뛰고 보드 동기화는 계속한다
    assert.equal(argsOf('sweep').length, 0)
    assert.equal(argsOf('board').length, 1)
    once()
    assert.equal(notStalls().length, 1, '같은 이유는 다시 쌓지 않는다')
    // loop.log 에는 실패할 때마다 쓴다
    assert.equal(logText().match(/^WATCH-ERROR questions: /gm)?.length, 2, logText())
    orca({})
    once()
    assert.equal(loopState()?.errors && (loopState()?.errors as Json)['questions@r'], null)
    orca({ fail: true })
    once()
    assert.equal(notStalls().length, 2, JSON.stringify(events()))
  })
})

describe('자리 보유 확인', () => {
  function slot(pid: number, heldAt: number, command: string): string {
    const dir = join(tmp, 'slots')
    write(join(dir, `${pid}.json`), JSON.stringify({ pid, ticket: 1, exclusive: false, held: true, slots: 3, held_at: heldAt, command }))
    return dir
  }

  test('상한을 넘겨 자리를 쥔 검사를 HEAVY-SLOT-HELD 한 줄로 알리고, 같은 검사가 계속 쥐어도 다시 쓰지 않는다', () => {
    const dir = slot(process.pid, Date.now() - 45 * 60_000, 'pnpm test:all')
    once({ HEAVY_SLOT_DIR: dir })
    const first = events().filter((line) => line.kind === 'HEAVY-SLOT-HELD')
    assert.equal(first.length, 1, JSON.stringify(events()))
    assert.match(String(first[0].text), new RegExp(`^pid ${process.pid} 4[5-6]분 pnpm test:all \\(상한 30분\\)$`))
    once({ HEAVY_SLOT_DIR: dir })
    assert.equal(events().filter((line) => line.kind === 'HEAVY-SLOT-HELD').length, 1, '같은 검사를 다시 알렸다')
  })

  test('상한 안의 자리는 알리지 않고, HEAVY_HOLD_MAX 로 상한을 줄이면 알린다', () => {
    const dir = slot(process.pid, Date.now() - 5 * 60_000, 'pnpm build')
    once({ HEAVY_SLOT_DIR: dir })
    assert.deepEqual(events().filter((line) => line.kind === 'HEAVY-SLOT-HELD'), [])
    once({ HEAVY_SLOT_DIR: dir, HEAVY_HOLD_MAX: '60' })
    const held = events().filter((line) => line.kind === 'HEAVY-SLOT-HELD')
    assert.equal(held.length, 1, JSON.stringify(events()))
    assert.match(String(held[0].text), /\(상한 1분\)$/)
  })

  test('자리를 내놓은 뒤 다시 오래 쥐면 다시 알린다', () => {
    const dir = slot(process.pid, Date.now() - 45 * 60_000, 'first')
    once({ HEAVY_SLOT_DIR: dir })
    rmSync(join(dir, `${process.pid}.json`))
    once({ HEAVY_SLOT_DIR: dir })
    slot(process.pid, Date.now() - 40 * 60_000, 'second')
    once({ HEAVY_SLOT_DIR: dir })
    assert.deepEqual(
      events().filter((line) => line.kind === 'HEAVY-SLOT-HELD').map((line) => String(line.text).split(' ').slice(3, 4)[0]),
      ['first', 'second'],
    )
  })
})

describe('tick 이벤트', () => {
  test('핸들러가 두 번 1 로 끝나면 HOOK-FAIL tick 1 은 한 줄이다', () => {
    hook('tick')
    once({ HOOK_CODE_tick: '1' })
    once({ HOOK_CODE_tick: '1' })
    const lines = events()
    assert.deepEqual(
      lines.map((line) => [line.kind, line.text]),
      [['HOOK-FAIL', 'tick 1']],
    )
    assert.equal(received('tick').length, 2)
  })

  test('입력은 틱 번호와 내 열린 PR 번호이고, gh 가 실패하면 open_prs 는 null 이다', () => {
    hook('tick')
    prs([MINE, THEIRS])
    once()
    const [input] = received('tick')
    assert.equal(input.event, 'tick')
    assert.equal(input.tick, 1)
    assert.deepEqual(input.open_prs, [1])
    const list = gh.calls().find((call) => call.argv.includes('list'))?.argv ?? []
    // CI 감시가 같은 조회를 함께 쓰므로 그 필드도 한 번에 읽는다
    assert.deepEqual(
      list.slice(list.indexOf('--json')),
      ['--json', 'number,author,url,title,headRefName,headRefOid,isDraft,baseRefName,statusCheckRollup'],
      JSON.stringify(list),
    )
    prs([], 1)
    once()
    assert.equal(received('tick')[1].open_prs, null)
    assert.ok(events().some((line) => line.kind === 'WATCH-ERROR' && String(line.text).startsWith('prs: ')), JSON.stringify(events()))
  })

  test('--tick --tick-number 5 는 마지막 줄에 결과 JSON 을 내고 loop.json 을 바꾸지 않는다', () => {
    hook('tick')
    prs([MINE])
    const before = JSON.stringify({ pid: 1, run: 'r', errors: { questions: null } })
    write(orchFile('state', 'loop.json'), before)
    const r = loop(['--run', 'r', '--tick', '--tick-number', '5'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const last = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as Json
    // 열린 PR 을 읽은 틱은 CI 감시의 ci 도, 멈춤 확인을 마친 틱은 stalls 도 낸다
    assert.deepEqual(Object.keys(last).sort(), ['ci', 'errors', 'open_prs', 'stalls', 'tick_at'])
    assert.ok(!Number.isNaN(Date.parse(String(last.tick_at))), String(last.tick_at))
    assert.deepEqual(last.open_prs, [1])
    assert.equal(received('tick')[0].tick, 5)
    assert.equal(readFileSync(orchFile('state', 'loop.json'), 'utf8'), before)
    assert.equal(logText(), '', '틱 자식이 loop.log 에 썼다')
  })
})

describe('정리와 보드 동기화', () => {
  test('보드 경로 설정 오류는 WATCH-ERROR 로 알리고 뒤 단계와 다음 틱을 계속 실행한다', () => {
    config({ finish: { board: 3 } })
    hook('tick')
    for (let i = 0; i < 2; i++) {
      const result = once()
      assert.match(result.stdout, /WATCH-ERROR board: finish.board 는 문자열이어야 한다/)
      assert.doesNotMatch(result.stdout + result.stderr, /ConfigError:|\n\s+at /)
    }
    assert.equal(jsonl(join(tmp, 'received/tick.jsonl')).length, 2)
    assert.ok(events().some((event) => event.kind === 'WATCH-ERROR' && String(event.text).includes('board: finish.board')))
    assert.deepEqual(argsOf('board'), [])
  })

  test('finish.run, finish.specs_dir 를 정리에 넘기고 다른 finish 키가 있어도 돈다. loop.json 에 last_tick, alive_at 을 쓴다', () => {
    config({ finish: { run: 'run_cfg', specs_dir: 'specs/here', deploy_workflow: 'deploy.yml' } })
    // 끝난 뒤 루프 프로세스와 잠금이 남지 않는지 보므로 실제로 띄운다
    once({}, [], true)
    assert.deepEqual(argsOf('sweep'), [['--repo', repo, '--kill-holders', '--remote-branches', '--apply', '--run', 'run_cfg', '--specs-dir', 'specs/here']])
    const state = loopState() ?? {}
    assert.equal(state.run, 'run_cfg')
    assert.equal(state.ticks, 1)
    assert.ok(!Number.isNaN(Date.parse(String(state.last_tick))), String(state.last_tick))
    assert.ok(!Number.isNaN(Date.parse(String(state.alive_at))), String(state.alive_at))
    assert.equal(state.pid !== process.pid && !pidAlive(Number(state.pid)), true, '--once 가 끝난 뒤에도 루프가 살아 있다')
    assert.ok(!existsSync(orchFile('state', 'loop.lock')), '잠금을 풀지 않았다')
  })

  test('Run id 가 없으면 경고 한 줄을 내고 질문을 확인하지 않으며 정리에 --run 을 넘기지 않는다', () => {
    const r = once({}, [])
    assert.equal(r.stdout.match(/^경고: Run id 가 없어 질문 확인을 건너뛴다/gm)?.length, 1, r.stdout)
    // run-current 는 명의를 적으려는 호출이다(loop/lifecycle.ts 머리 주석의 「명의」). 질문 조회는 없다
    assert.deepEqual(jsonl(join(tmp, 'orca-calls.jsonl')).filter((argv) => (argv as unknown as string[])[1] !== 'run-current'), [])
    assert.equal(loopState()?.run, null)
    assert.ok(!argsOf('sweep')[0].includes('--run'), JSON.stringify(argsOf('sweep')))
  })

  test('보드 파일이 없으면 보드 동기화를 부르지 않는다', () => {
    once()
    assert.deepEqual(argsOf('board'), [])
    board()
    once()
    assert.deepEqual(argsOf('board'), [['--repo', repo, '--open-prs', '[]']])
  })

  test('정리 명령이 실패하면 WATCH-ERROR cleanup 이다', () => {
    fake('sweep', { code: 2 })
    once()
    assert.deepEqual(
      events().map((line) => line.text),
      ['cleanup: 종료 코드 2'],
    )
    assert.equal((loopState()?.errors as Json)['cleanup@r'], '종료 코드 2')
  })
})

describe('마무리 빠짐과 대기 확인', () => {
  test('정리의 FINISH-MISSING 줄을 그 Run 의 알림 파일에 PR 마다 한 번 옮긴다', () => {
    fake('sweep', { stdout: 'FINISH-MISSING #7 feat-x: 머지 뒤 마무리(finish-pr)가 돈 적이 없다' })
    once()
    once()
    const missing = events().filter((line) => line.kind === 'FINISH-MISSING')
    assert.equal(missing.length, 1, JSON.stringify(events()))
    assert.equal(missing[0].pr, 7)
    assert.match(String(missing[0].text), /^feat-x: 머지 뒤 마무리\(finish-pr\)가 돈 적이 없다\. 마무리를 뒤늦게 돌리려면 \S+ queue finish 7 --repo .* --run r$/)
  })

  test('끝난 dispatch·해제된 worker·완료 Task 는 UNANSWERED 에 없고 열린 질문만 남는다', () => {
    const qs = ['settled', 'released', 'task-ended', 'live'].map(id => ({ ...question(id), dispatch_id: id, from_handle: `dispatch:${id}`, task_id: `task-${id}` }))
    orca({ messages: qs, workers: [
      { dispatchId: 'settled', dispatchStatus: 'failed' },
      { dispatchId: 'released', dispatchStatus: 'running', resource: { ownershipState: 'released' } },
      { dispatchId: 'task-ended', dispatchStatus: 'running' },
      { dispatchId: 'live', dispatchStatus: 'running' },
    ], tasks: [{ id: 'task-task-ended', status: 'completed' }] })
    once(); once()
    const notices = events().filter(e => e.kind === 'UNANSWERED')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].text, 'live')
    const inboxes = (jsonl(join(tmp, 'orca-calls.jsonl')) as unknown as string[][]).filter(args => args[1] === 'inbox').map(args => args[args.indexOf('--terminal') + 1])
    assert.ok(!inboxes.some(handle => ['dispatch:settled', 'dispatch:released', 'dispatch:task-ended'].includes(handle)))
  })

  test('현재 동작 고정: --reply-to 의 스레드 답변은 미답변 알림에서 빠진다', () => {
    const q = question()
    orca({ messages: [q], inbox: { 'dispatch:d': [{ id: 'reply', run_id: 'r', type: 'status', from_handle: 'term_coord', to_handle: 'dispatch:d', thread_id: 'q' }] } })
    once()
    assert.deepEqual(events().filter(e => e.kind === 'UNANSWERED'), [])
  })

  test('오래 남은 질문 묶음은 한 번만 알리고 묶음이 바뀌면 다시 알린다', () => {
    orca({ messages: [question()] }); once(); once()
    assert.equal(events().filter(e => e.kind === 'UNANSWERED').length, 1)
    orca({ messages: [question(), question('q2')] }); once()
    assert.equal(events().filter(e => e.kind === 'UNANSWERED').length, 2)
    orca({ messages: [] }); once()
    orca({ messages: [question()] }); once()
    assert.equal(events().filter(e => e.kind === 'UNANSWERED').length, 3)
  })
})

describe('생존 타이머', () => {
  test('정리가 도는 동안에도 alive_at 이 바뀌고 last_tick 은 그대로다', async () => {
    fake('sweep', { sleep: 0.6 })
    const { code, samples } = await sampled(['--run', 'r', '--foreground', '--once'], { ORCH_LOOP_ALIVE_SEC: '0.05' })
    assert.equal(code, 0)
    const during = samples.filter((state) => state.last_tick === null)
    const distinct = new Set(during.map((state) => state.alive_at))
    // 처음 쓴 값과 그 뒤 두 번 이상 바뀐 값
    assert.ok(distinct.size >= 3, JSON.stringify([...distinct]))
  })

  test('틱 자식 안의 동기 조회가 막혀도 부모가 alive_at 을 쓴다', async () => {
    orca({ sleep: 0.5 })
    const { code, samples } = await sampled(['--run', 'r', '--foreground', '--once'], { ORCH_LOOP_ALIVE_SEC: '0.05' })
    assert.equal(code, 0)
    const distinct = new Set(samples.filter((state) => state.last_tick === null).map((state) => state.alive_at))
    assert.ok(distinct.size >= 3, JSON.stringify([...distinct]))
  })
})

describe('틱 자식의 실패', () => {
  test('결과 줄 없이 3 으로 끝나면 errors.tick 과 WATCH-ERROR tick 한 줄이고 다음 틱은 그대로 돈다', async () => {
    config({ pipeline: { tick_sec: 0.2 } })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground'], {
      env: { ...env, NODE_OPTIONS: `--import=${join(binDir, 'preload.mjs')}`, TICK_FAIL_UNTIL: '2' },
      cwd: tmp,
    })
    spawned.push(child)
    const closed = new Promise((resolve) => child.on('close', resolve))
    const seen: Json[] = []
    const deadline = Date.now() + 40_000
    for (;;) {
      const state = loopState()
      if (state && Number(state.ticks) >= 1 && seen.length === 0) seen.push(state)
      if (state && Number(state.ticks) >= 3) {
        seen.push(state)
        break
      }
      assert.ok(Date.now() < deadline, `틱이 세 번 돌지 않았다: ${JSON.stringify(state)}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    child.kill('SIGTERM')
    await closed
    const [first, third] = seen
    assert.equal((first.errors as Json)['tick@r'], '종료 코드 3')
    assert.equal(first.last_tick, null)
    // 같은 이유로 두 번 끝났지만 알림은 한 줄이다
    assert.deepEqual(
      events().map((line) => line.text),
      ['tick: 종료 코드 3'],
    )
    // 세 번째 틱은 성공했다
    assert.equal((third.errors as Json)['tick@r'], null)
    assert.ok(!Number.isNaN(Date.parse(String(third.last_tick))), String(third.last_tick))
    assert.match(logText(), /^결과 없이 끝난다$/m)
    assert.equal(pidAlive(child.pid as number), false)
  })

  // 감지 자체는 model-watch.spec.ts 가 본다. 여기서는 루프 부모가 틱 뒤에 watchModels 를 부르고 알림을 loop.log 에 남기는지 본다
  test('--once 가 아닌 루프는 틱 뒤에 모델 감지를 불러 새 모델을 MODEL-NEW 로 남긴다', async () => {
    config({ pipeline: { tick_sec: 0.2 } })
    const models = [{ slug: 'gpt-6.2-sol', visibility: 'list', description: 'Fast.', supported_reasoning_levels: [{ effort: 'medium' }] },
      { slug: 'gpt-6.2-astra', visibility: 'list', description: 'Most capable.', supported_reasoning_levels: [{ effort: 'medium' }] }]
    const codex = linkBin(join(tmp, 'codex-bin'), 'codex', `console.log(${JSON.stringify(JSON.stringify({ models }))})`)
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground'], { env: { ...env, CODEX_BIN: codex }, cwd: tmp })
    spawned.push(child)
    const closed = new Promise((resolve) => child.on('close', resolve))
    const deadline = Date.now() + 40_000
    while (!/^MODEL-NEW gpt-6\.2-astra Most capable\.$/m.test(logText())) {
      assert.ok(Date.now() < deadline, `MODEL-NEW 가 loop.log 에 없다:\n${logText()}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    child.kill('SIGTERM')
    await closed
    const watch = JSON.parse(readFileSync(join(tmp, 'machine', 'model-watch.json'), 'utf8'))
    assert.deepEqual(watch.found, ['gpt-6.2-astra'])
    assert.deepEqual(watch.repos[repo].announced, ['gpt-6.2-astra'])
  })
})

describe('신호', () => {
  test('정리 가짜가 TERM 을 무시하고 오래 잘 때 부모에 TERM 을 보내면, 부모가 끝난 뒤 틱 자식과 정리 가짜가 남지 않는다', { timeout: 60_000 }, async (t) => {
    const pidFile = join(tmp, 'sweep.pid')
    fake('sweep', { sleep: 60, ignore_term: true, pid_file: pidFile })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground', '--once'], { env, cwd: tmp })
    spawned.push(child)
    const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    const deadline = Date.now() + 20_000
    while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'))) {
      assert.ok(Date.now() < deadline, '정리 가짜가 뜨지 않았다')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    // 정리 가짜의 부모가 틱 자식이다
    const [sweepPid, tickPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number)
    // 실패해도 남기지 않는다
    t.after(() => {
      for (const pid of [sweepPid, tickPid]) if (pidAlive(pid)) process.kill(pid, 'SIGKILL')
    })
    assert.notEqual(tickPid, child.pid)
    child.kill('SIGTERM')
    assert.equal(await closed, 143)
    // 끝난 프로세스를 init 이 거둘 시간만 준다
    const until = Date.now() + 1_000
    while ((pidAlive(sweepPid) || pidAlive(tickPid)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(pidAlive(tickPid), false, `틱 자식(pid ${tickPid})이 남았다`)
    assert.equal(pidAlive(sweepPid), false, `정리 가짜(pid ${sweepPid})가 남았다`)
  })

  test('부모를 KILL 하면 틱 자식이 스스로 정리 가짜를 끝내고 끝난다', { timeout: 60_000 }, async (t) => {
    const pidFile = join(tmp, 'sweep.pid')
    // TERM 을 무시하므로 틱 자식이 유예 뒤 KILL 까지 보내야 끝난다
    fake('sweep', { sleep: 60, ignore_term: true, pid_file: pidFile })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground', '--once'], { env, cwd: tmp })
    spawned.push(child)
    const closed = new Promise((resolve) => child.on('close', resolve))
    const deadline = Date.now() + 20_000
    while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'))) {
      assert.ok(Date.now() < deadline, '정리 가짜가 뜨지 않았다')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const [sweepPid, tickPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number)
    t.after(() => {
      for (const pid of [sweepPid, tickPid]) if (pidAlive(pid)) process.kill(pid, 'SIGKILL')
    })
    // KILL 은 처리기를 거치지 않아 부모가 틱 자식에 신호를 전하지 못한다
    child.kill('SIGKILL')
    await closed
    // 부모 확인 간격 2초와 TERM 뒤 KILL 까지의 유예 2초에 여유를 더한다
    await waitDead([sweepPid, tickPid], 10_000)
    assert.equal(pidAlive(tickPid), false, `틱 자식(pid ${tickPid})이 남았다`)
    assert.equal(pidAlive(sweepPid), false, `정리 가짜(pid ${sweepPid})가 남았다`)
  })
})

describe('대상 폴더', () => {
  function startForeground(extra: NodeJS.ProcessEnv = {}): { child: ChildProcess; closed: Promise<number | null>; text: () => string } {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r', '--foreground'], {
      env: { ...env, ...extra },
      cwd: tmp,
    })
    spawned.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    return { child, closed, text: () => `${stdout}\n${stderr}` }
  }

  async function until(ready: () => boolean, label: string, ms = 20_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!ready()) {
      assert.ok(Date.now() < deadline, label)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  test('정리 가짜가 TERM 을 무시하는 동안 --repo 폴더가 사라지면 루프가 끝나고 자식이 남지 않는다', { timeout: 40_000 }, async (t) => {
    config({ pipeline: { tick_sec: 30 } })
    const pidFile = join(tmp, 'sweep.pid')
    fake('sweep', { sleep: 60, ignore_term: true, pid_file: pidFile })
    const { child, closed, text } = startForeground({ ORCH_LOOP_ALIVE_SEC: '0.05' })
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'), '정리 가짜가 뜨지 않았다')
    const [sweepPid, tickPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number)
    t.after(() => {
      for (const pid of [sweepPid, tickPid, child.pid ?? 0]) killPid(pid)
    })
    // 지우는 사이 루프의 생존 타이머가 상태 폴더에 쓰면 ENOTEMPTY 가 난다(부하가 높을 때 실측). 다시 지운다
    rmSync(repo, { recursive: true, force: true, maxRetries: 5 })
    const code = await Promise.race([
      closed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
    ])
    assert.equal(code, 143, text())
    assert.ok(text().includes(`LOOP-REPO-GONE ${repo}`), text())
    await waitDead([sweepPid, tickPid, child.pid ?? 0], 2_000)
    assert.equal(pidAlive(tickPid), false, `틱 자식(pid ${tickPid})이 남았다`)
    assert.equal(pidAlive(sweepPid), false, `정리 가짜(pid ${sweepPid})가 남았다`)
    assert.equal(existsSync(repo), false, '사라진 저장소를 다시 만들었다')
    assert.deepEqual(pidsMatching(repo), [])
  })

  test('첫 틱 뒤에 --repo 폴더가 사라지면 생존 타이머를 기다리지 않고 끝난다', { timeout: 30_000 }, async () => {
    config({ pipeline: { tick_sec: 0.4 } })
    const { closed, text } = startForeground({ ORCH_LOOP_ALIVE_SEC: '60' })
    await until(() => Number(loopState()?.ticks) >= 1, '첫 틱이 끝나지 않았다')
    rmSync(repo, { recursive: true, force: true, maxRetries: 5 })
    const code = await Promise.race([
      closed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
    ])
    assert.equal(code, 143, text())
    assert.ok(text().includes(`LOOP-REPO-GONE ${repo}`), text())
    assert.equal(existsSync(repo), false, '사라진 저장소를 다시 만들었다')
    assert.deepEqual(pidsMatching(repo), [])
  })

  test('옆 폴더가 사라져도 루프는 계속 돈다', { timeout: 20_000 }, async () => {
    config({ pipeline: { tick_sec: 30 } })
    const sibling = join(tmp, 'sibling')
    mkdirSync(sibling)
    const { child, closed, text } = startForeground({ ORCH_LOOP_ALIVE_SEC: '0.05' })
    await until(() => typeof loopState()?.pid === 'number' && pidAlive(Number(loopState()?.pid)), 'loop.json 이 없다')
    rmSync(sibling, { recursive: true, force: true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(pidAlive(child.pid ?? 0), true, text())
    assert.equal(text().includes('LOOP-REPO-GONE'), false, text())
    assert.equal(existsSync(repo), true)
    child.kill('SIGTERM')
    assert.equal(await closed, 143, text())
  })
})

describe('--start, --status, --stop', () => {
  test('띄우고, 다른 Run 을 더하고, 자기 Run 만 빼고, 마지막 Run 이 빠지면 멈춘다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const match = /^LOOP-STARTED (\d+) run=r1$/m.exec(started.stdout)
    assert.ok(match, started.stdout)
    const pid = Number(match[1])
    assert.equal(pidAlive(pid), true)
    const status = loop(['--status'])
    assert.equal(status.code, 0, status.stdout + status.stderr)
    assert.match(status.stdout, new RegExp(`^LOOP-ALIVE ${pid} run=r1 last_tick=\\S+ alive_at=\\S+ bundle=\\S+$`, 'm'))
    assert.equal(JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')).bundle_version, JSON.parse(readFileSync(fileURLToPath(new URL('../../../.claude-plugin/plugin.json', import.meta.url)), 'utf8')).version)
    // 메인이 없는 저장소의 루프에는 묶인 터미널만 합류한다. 띄운 r1 의 터미널로 부른다
    const same = loop(['--run', 'r1', '--start'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(same.code, 4, same.stdout + same.stderr)
    assert.equal(same.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    // 메인(r1)이 살아 있으면 다른 Run 은 등록하지 않고 요청 명령을 안내한다(ADR-035)
    orca(alive('r1'))
    const refused = loop(['--run', 'r2', '--start'])
    assert.equal(refused.code, 6, refused.stdout + refused.stderr)
    assert.match(refused.stdout, /^MAIN-EXISTS r1 terminal=t_r1$/m)
    assert.match(refused.stdout, /request send --to/)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    // 짧은 출력(진입점)에서도 요청 명령과 넘겨받기 명령이 판정 줄로 남는다
    const brief = loop(['--run', 'r2', '--start'], { ORCH_OUTPUT: 'short' })
    assert.equal(brief.code, 6)
    assert.deepEqual(brief.stdout.trim().split('\n').map((line) => line.split(' ')[0]), ['MAIN-EXISTS', 'MAIN-REQUEST', 'TAKEOVER-WITH'], brief.stdout)
    const confirm = loop(['--run', 'r2', '--start', '--take-over'])
    assert.equal(confirm.code, 6, confirm.stdout + confirm.stderr)
    assert.match(confirm.stdout, /^TAKEOVER-CONFIRM r1 terminal=t_r1$/m)
    assert.equal(pidAlive(pid), true)
    legacyRun('r2')
    const shared = loop(['--stop'])
    assert.equal(shared.code, 1, shared.stdout + shared.stderr)
    assert.match(shared.stdout, new RegExp(`^LOOP-STOP-SHARED ${pid} runs=r1,r2$`, 'm'))
    assert.equal(pidAlive(pid), true)
    const left = loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), `LOOP-LEFT ${pid} run=r1 runs=r2`)
    assert.equal(pidAlive(pid), true)
    const stopped = loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' })
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(pidAlive(pid), false)
    assert.ok(!existsSync(orchFile('state', 'loop.lock')), '잠금을 풀지 않았다')
    assert.ok(!existsSync(orchFile('state', 'loop-runs', 'r2.json')))
    const dead = loop(['--status'])
    assert.equal(dead.code, 1)
    assert.equal(dead.stdout.trim(), `LOOP-DEAD ${repo} pid ${pid} 종료`)
    assert.equal(loop(['--stop']).stdout.trim(), 'LOOP-NOT-RUNNING')
  })

  test('같은 Run 에 묶인 터미널이 바뀌면 Run 목록이 옛 터미널을 가리켜도 루프만 다시 띄운다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    const run = 'r1'
    const start = (terminal: string) => loop(['--run', run, '--start'], {
      ORCA_TERMINAL_HANDLE: terminal,
      ORCH_OUTPUT: 'short',
    })
    orca({ ...alive(run), bound: run })
    const started = start('t_r1')
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(loopState()?.pid)
    assert.equal(loopState()?.terminal_handle, 't_r1')

    // 걸리지 않는 표본: 같은 터미널이다
    const same = start('t_r1')
    assert.equal(same.code, 4, same.stdout + same.stderr)
    assert.equal(same.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)

    // 걸리지 않는 표본: 이 터미널이 묶인 Run 을 읽지 못하면 명의를 확인하지 못해 다시 띄우지 않는다
    orca({ ...alive(run), bound: run, fail_run_current: true })
    const unknown = start('t_other')
    assert.equal(unknown.code, 4, unknown.stdout + unknown.stderr)
    assert.equal(unknown.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    assert.equal(pidAlive(pid), true)

    // 걸리는 표본: 계정 전환으로 옛 터미널은 끊겼고 Run 목록은 아직 옛 터미널을 코디네이터로 적는다(메인이 비었다).
    // 새 터미널은 run-use 로 이 Run 에 묶였다. 등록 파일이 이미 바뀌어도 도는 프로세스의 명의는 바뀌지 않는다
    const registration = orchFile('state', 'loop-runs', 'r1.json')
    const entry = JSON.parse(readFileSync(registration, 'utf8'))
    write(registration, JSON.stringify({ ...entry, coordinator_terminal: 't_new' }))
    legacyRun('r2')
    const otherRegistration = orchFile('state', 'loop-runs', 'r2.json')
    const otherEntry = readFileSync(otherRegistration, 'utf8')
    orca({
      bound: run,
      runs: [{ id: run, coordinator_handle: 't_r1' }],
      terminals: [{ handle: 't_r1', agentIdentity: 'claude', connected: false }],
    })

    const restarted = start('t_new')
    assert.equal(restarted.code, 0, restarted.stdout + restarted.stderr)
    const newPid = Number(loopState()?.pid)
    assert.notEqual(newPid, pid)
    assert.equal(pidAlive(pid), false)
    assert.equal(pidAlive(newPid), true)
    assert.equal(loopState()?.terminal_handle, 't_new')
    assert.equal(loopState()?.bound_run, run)
    assert.deepEqual(restarted.stdout.trim().split('\n'), [
      `LOOP-STOPPED ${pid}`,
      `LOOP-STARTED ${newPid} run=r1`,
      'LOOP-RESTARTED-HANDLE t_r1 → t_new',
    ])
    assert.deepEqual(JSON.parse(readFileSync(registration, 'utf8')), { ...entry, coordinator_terminal: 't_new' })
    assert.equal(readFileSync(otherRegistration, 'utf8'), otherEntry)

    // 걸리는 표본: Run 목록이 다른 Run(r2)을 살아 있는 메인으로 보여도 이 Run 이 주 Run 인 루프면 다시 띄운다
    orca({
      bound: run,
      runs: [{ id: run, coordinator_handle: 't_new' }, { id: 'r2', coordinator_handle: 't_r2' }],
      terminals: [{ handle: 't_new', agentIdentity: 'claude', connected: false }, { handle: 't_r2', agentIdentity: 'claude', connected: true }],
    })
    const again = start('t_third')
    assert.equal(again.code, 0, again.stdout + again.stderr)
    const thirdPid = Number(loopState()?.pid)
    assert.equal(pidAlive(newPid), false)
    assert.equal(loopState()?.terminal_handle, 't_third')
    assert.match(again.stdout, /^LOOP-RESTARTED-HANDLE t_new → t_third$/m)
    assert.equal(readFileSync(otherRegistration, 'utf8'), otherEntry)
    assert.equal(pidAlive(thirdPid), true)
  })

  test('부른 터미널이 다른 Run 에 묶였으면 띄우지도 등록하지도 않고 LOOP-START-FENCED 와 5 다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'X' })
    const fenced = loop(['--run', 'r1', '--start'])
    assert.equal(fenced.code, 5, fenced.stdout + fenced.stderr)
    assert.match(fenced.stdout, /^LOOP-START-FENCED r1 X$/m)
    assert.match(fenced.stdout, /^안내: 이 터미널은 Run X 에 묶여 Run r1 의 질문을 읽지 못한다/m)
    assert.equal(loopState(), null)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
  })

  test('터미널이 어떤 Run 에도 묶이지 않았으면 LOOP-START-UNBOUND 와 run-use 안내, 5 다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ unbound_fenced: true })
    const out = loop(['--run', 'r1', '--start'])
    assert.equal(out.code, 5, out.stdout + out.stderr)
    assert.match(out.stdout, /^LOOP-START-UNBOUND r1$/m)
    assert.match(out.stdout, /orca orchestration run-use --id r1$/m)
    assert.doesNotMatch(out.stdout, /LOOP-START-FENCED/)
    assert.equal(loopState(), null)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
  })

  test('--run 없이도 등록된 Run 이 있고 메인이 없는데 터미널이 묶이지 않았으면 LOOP-START-UNBOUND 와 주 Run 의 run-use 안내, 5 다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    const at = new Date(Date.now() - 60_000).toISOString()
    legacyRun('r1', at)
    for (const args of [['--start'], ['--run', 'r1', '--start']]) {
      const out = loop(args)
      assert.equal(out.code, 5, out.stdout + out.stderr)
      assert.match(out.stdout, /^LOOP-START-UNBOUND r1$/m)
      assert.match(out.stdout, /orca orchestration run-use --id r1$/m)
      assert.doesNotMatch(out.stdout, /LOOP-RUNNING|LOOP-STARTED/)
      assert.equal(loopState(), null)
      // 막힌 --start 는 등록 시각을 되돌린다
      assert.equal(JSON.parse(readFileSync(orchFile('state', 'loop-runs', 'r1.json'), 'utf8')).registered_at, at)
    }
  })

  test('메인이 있거나 터미널이 묶였으면 LOOP-START-UNBOUND 로 막지 않는다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    legacyRun('r1')
    // 이미 메인이다: 부른 터미널은 묶이지 않았지만 r1 의 코디네이터가 살아 있다
    orca(alive('r1'))
    const main = loop(['--run', 'r1', '--start'])
    assert.equal(main.code, 0, main.stdout + main.stderr)
    assert.match(main.stdout, /^LOOP-STARTED \d+ run=r1$/m)
    const again = loop(['--start'])
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.match(again.stdout, /^LOOP-RUNNING \d+ run=r1$/m)
    // 메인이 없어도 r1 에 묶인 터미널이면 지금 흐름이다
    orca({})
    const bound = loop(['--start'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(bound.code, 4, bound.stdout + bound.stderr)
    assert.doesNotMatch(bound.stdout, /LOOP-START-UNBOUND/)
    assert.equal(loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' }).code, 0)
  })

  test('그 Run 에 묶인 터미널이 띄운 루프는 bound_run 을 적고, 다른 Run 은 합류하지 못한다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const started = loop(['--run', 'r1', '--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+) run=r1$/m.exec(started.stdout)?.[1])
    assert.equal(loopState()?.bound_run, 'r1')
    // 부른 쪽은 묶이지 않았지만 루프는 r1 에 묶였고 r1 이 메인이다
    orca(alive('r1'))
    const joined = loop(['--run', 'r2', '--start'])
    assert.equal(joined.code, 6, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^MAIN-EXISTS r1 /m)
    assert.equal(pidAlive(pid), true)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    assert.equal(loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' }).code, 0)
  })

  test('명의 조회가 주입한 시작 대기보다 느려도 띄운 루프는 다시 조회하지 않고 시작한다', { timeout: 60_000 }, () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1', slow_run_current: 5 })
    const started = loop(['--run', 'r1', '--start'], { ORCH_LOOP_START_WAIT_SEC: '4' })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.match(started.stdout, /^LOOP-STARTED \d+ run=r1$/m)
    assert.equal(loopState()?.bound_run, 'r1')
    // run-current 는 --start 가 한 번만 불렀다
    assert.equal(jsonl(join(tmp, 'orca-calls.jsonl')).filter((argv) => (argv as unknown as string[])[1] === 'run-current').length, 1)
    assert.equal(loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' }).code, 0)
  })

  test('묶이지 않은 루프는 bound_run 이 null 이고, 등록이 없으면 다른 Run 의 합류를 받는다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.equal(loopState()?.bound_run, null)
    // Run 없이 뜬 루프는 성공처럼 보이므로 답을 받을 Run 을 만들고 묶는 다음 명령을 판정 줄로 알린다
    assert.match(started.stdout, /^LOOP-STARTED \d+ run=-\nLOOP-NO-RUN .*run-create --objective .* loop start --run <만든 Run> --repo /m)
    const joined = loop(['--run', 'r2', '--start'])
    assert.equal(joined.code, 0, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^LOOP-JOINED \d+ run=r2$/m)
    assert.doesNotMatch(joined.stdout, /LOOP-NO-RUN/)
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
  })

  test('bound_run 이 없는 루프(명의를 모른다)에는 합류하지 않고 unknown 으로 알린다', async (t) => {
    const pid = await fakeLoop(t)
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: null, runs: [], repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const joined = loop(['--run', 'r2', '--start'])
    assert.equal(joined.code, 5, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^LOOP-START-FENCED r2 unknown$/m)
    assert.match(joined.stdout, /명의를 알 수 없어/)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    // 이미 등록된 메인 Run 은 전처럼 LOOP-RUNNING 이다
    write(orchFile('state', 'loop-runs', 'r1.json'), JSON.stringify({ run: 'r1', specs_dir: null, registered_at: now }))
    orca(alive('r1'))
    const same = loop(['--run', 'r1', '--start'])
    assert.equal(same.code, 4, same.stdout + same.stderr)
  })

  test('메인이 끝난 루프는 새 세션이 넘겨받아 자기 명의로 다시 띄운다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const started = loop(['--run', 'r1', '--start'])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    // r1 의 코디네이터 터미널에는 셸만 남았다. 새 세션 r2 의 터미널은 r2 에 묶였다
    orca({ bound: 'r2', runs: [{ id: 'r1', coordinator_handle: 't_r1' }], terminals: [{ handle: 't_r1', connected: true }] })
    const taken = loop(['--run', 'r2', '--start'])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^LOOP-STARTED \d+ run=r2$/m)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.equal(pidAlive(old), false)
    assert.equal(loopState()?.bound_run, 'r2')
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r2.json')))
    assert.equal(existsSync(orchFile('state', 'takeover.lock')), false)
    // worker 를 옮기려고 앞 Run 의 worker 목록을 읽었다
    assert.ok(jsonl(join(tmp, 'orca-calls.jsonl')).some((argv) => (argv as unknown as string[]).includes('worker-list') && (argv as unknown as string[]).includes('r1')))
    assert.equal(loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' }).code, 0)
  })

  test('살아 있는 메인은 사용자 답을 준 명시적 넘겨받기로만 넘기고 앞 메인에게 알린다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(loop(['--run', 'r1', '--start']).stdout)?.[1])
    orca({ bound: 'r2', ...alive('r1') })
    assert.equal(loop(['--run', 'r2', '--start', '--confirmed', 'x']).code, 2)
    const taken = loop(['--run', 'r2', '--start', '--take-over', '--confirmed', '사용자가 넘기라고 했다'])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.equal(pidAlive(old), false)
    const notice = jsonl(join(tmp, 'orca-calls.jsonl')).map((argv) => argv as unknown as string[]).find((argv) => argv[1] === 'send' && argv.includes('run:r1'))
    assert.ok(notice, '앞 메인에게 알리지 않았다')
    assert.match(notice[notice.indexOf('--body') + 1], /사용자가 넘기라고 했다/)
    assert.equal(loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' }).code, 0)
  })

  test('명시적 넘겨받기는 살아 있는 배포 전 등록 Run 을 남기고 새 Run 이 메인이 된다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: 'r1' })
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(loop(['--run', 'r1', '--start']).stdout)?.[1])
    legacyRun('r3')
    orca({ bound: 'r2', ...alive('r1', 'r3') })
    const taken = loop(['--run', 'r2', '--start', '--take-over', '--confirmed', '넘겨라'])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.doesNotMatch(taken.stdout, /LOOP-NOT-RUNNING/)
    assert.equal(pidAlive(old), false)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r3.json')), 'r3 의 등록이 지워졌다')
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
    // r2 가 r3 보다 앞에 등록돼 메인이다
    const order = ['r2', 'r3'].map((r) => Date.parse(String((JSON.parse(readFileSync(orchFile('state', 'loop-runs', `${r}.json`), 'utf8')) as Json).registered_at)))
    assert.ok(order[0] < order[1], JSON.stringify(order))
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
  })

  test('메인을 판정하지 못하면 넘겨받지 않고 MAIN-UNKNOWN 과 1 이다', () => {
    config({ pipeline: { tick_sec: 3600 } })
    legacyRun('r1')
    orca({ fail: true })
    const r = loop(['--run', 'r2', '--start'])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^MAIN-UNKNOWN /m)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r1.json')))
  })

  test('--stop --all 은 다른 Run 의 등록이 있으면 멈추지 않고, --force 면 모두 빼고 멈춘다. --all 과 --run 을 함께 주면 2 다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    legacyRun('r2')
    assert.equal(loop(['--run', 'r1', '--stop', '--all'], { FAKE_ORCA_CALLER: 'r1' }).code, 2)
    // r1 에 묶인 세션이어도 r2 의 등록은 지우지 않는다
    const refused = loop(['--stop', '--all'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(refused.code, 5, refused.stdout + refused.stderr)
    assert.match(refused.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r1,r2 caller=r1$`, 'm'))
    assert.match(refused.stdout, /^LOOP-STOP-NOTIFY .* request send --to /m)
    assert.equal(pidAlive(pid), true)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'r2.json')))
    assert.equal(loop(['--force', '--status']).code, 2)
    const stopped = loop(['--stop', '--all', '--force'])
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(pidAlive(pid), false)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r1.json')), false)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
  })

  test('그 루프의 Run 에 묶이지 않은 세션의 --stop 은 멈추지도 등록을 지우지도 않고 LOOP-STOP-FOREIGN 과 5 다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    // 다른 저장소의 코디네이터가 doctor 안내를 복사해 돌린 경우(2026-11-27): 묶이지 않은 세션과 다른 Run 의 세션
    for (const [args, caller, shown] of [[['--stop', '--all'], '', '-'], [['--stop', '--all'], 'other', 'other'], [['--run', 'r1', '--stop'], 'other', 'other']] as const) {
      const r = loop([...args], { FAKE_ORCA_CALLER: caller })
      assert.equal(r.code, 5, r.stdout + r.stderr)
      assert.match(r.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r1 caller=${shown}$`, 'm'))
      assert.match(r.stdout, /^안내: 이 루프는 Run r1 의 것이고 .*--force/m)
      assert.equal(pidAlive(pid), true)
      assert.ok(existsSync(orchFile('state', 'loop-runs', 'r1.json')))
    }
    // 짧은 출력에도 알리는 명령이 판정 줄로 남는다
    const brief = loop(['--stop', '--all'], { FAKE_ORCA_CALLER: '', ORCH_OUTPUT: 'short' })
    assert.deepEqual(brief.stdout.trim().split('\n').map((line) => line.split(' ')[0]), ['LOOP-STOP-FOREIGN', 'LOOP-STOP-NOTIFY'], brief.stdout)
    // Run 없는 세션은 request send 를 부르지 못하므로 그 Run 에 바로 보내는 명령이다
    assert.match(brief.stdout, /^LOOP-STOP-NOTIFY orca orchestration send --to '?run:r1'? --type status /m, brief.stdout)
    // 그 Run 에 묶인 세션은 멈춘다
    const own = loop(['--stop', '--all'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(own.stdout.trim(), `LOOP-STOPPED ${pid}`, own.stdout + own.stderr)
    assert.equal(pidAlive(pid), false)
  })

  test('막 뜨는 루프에 이미 등록된 Run 이 합류하면 registered_at 을 새로 쓰고, 다 뜬 루프면 그대로 둔다', async (t) => {
    const pid = await fakeLoop(t)
    const old = '2026-01-01T00:00:00.000Z'
    const runFile = orchFile('state', 'loop-runs', 'r1.json')
    const registeredAt = () => String((JSON.parse(readFileSync(runFile, 'utf8')) as Json).registered_at)
    // 잠금은 그 루프가 쥐었는데 loop.json 은 아직 그 루프의 것이 아니다. 뜨는 루프가 앞 루프의 alive_at 이전 등록을 지우는 때다
    write(orchFile('state', 'loop.lock'), String(pid))
    write(runFile, JSON.stringify({ run: 'r1', specs_dir: null, registered_at: old }))
    const starting = loop(['--run', 'r1', '--start'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(starting.code, 4, starting.stdout + starting.stderr)
    assert.equal(starting.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    assert.ok(Date.parse(registeredAt()) > Date.parse(old), registeredAt())
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: 'r1', runs: ['r1'], repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    write(runFile, JSON.stringify({ run: 'r1', specs_dir: null, registered_at: old }))
    assert.equal(loop(['--run', 'r1', '--start'], { FAKE_ORCA_CALLER: 'r1' }).code, 4)
    assert.equal(registeredAt(), old)
  })

  test('--stop --run 은 다 읽은 알림 파일과 커서를 지우고, 읽지 않은 줄이 있으면 남긴다', () => {
    const at = '2026-01-01T00:00:00.000Z'
    for (const run of ['r1', 'r2']) write(orchFile('state', 'loop-runs', `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
    const row = `${JSON.stringify({ seq: 1, time: at, kind: 'REMINDER', pr: null, text: 'q' })}\n`
    write(orchFile('state', 'loop-events', 'r1.jsonl'), row)
    write(orchFile('state', 'loop-events', 'r1.cursor'), '1\n')
    write(orchFile('state', 'loop-events', 'r2.jsonl'), row)
    const left = loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), 'LOOP-LEFT - run=r1 runs=r2')
    assert.equal(existsSync(orchFile('state', 'loop-events', 'r1.jsonl')), true)
    assert.equal(existsSync(orchFile('state', 'loop-events', 'r1.cursor')), true)
    const stopped = loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' })
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), 'LOOP-NOT-RUNNING')
    assert.equal(readFileSync(orchFile('state', 'loop-events', 'r2.jsonl'), 'utf8'), row)
  })

  test('Run 등록을 모르는 옛 루프에는 Run 을 더하지 않고 안내 줄을 내며, 다른 Run 의 --stop --run 은 그 루프를 멈추지 않는다', async (t) => {
    const pid = await fakeLoop(t)
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: 'r1', repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const again = loop(['--run', 'r2', '--start'])
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.match(again.stdout, new RegExp(`^LOOP-RUNNING ${pid} run=r1$`, 'm'))
    assert.match(again.stdout, /^안내: 이 루프는 Run 등록을 모르는 옛 orch 로 띄운 루프다/m)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'r2.json')), false)
    const stop = loop(['--run', 'r2', '--stop'], { FAKE_ORCA_CALLER: 'r2' })
    assert.equal(stop.code, 0, stop.stdout + stop.stderr)
    assert.match(stop.stdout, /^LOOP-NOT-REGISTERED run=r2$/m)
    assert.equal(pidAlive(pid), true)
  })

  test('짧은 출력은 옛 루프 안내 대신 LOOP-LEGACY 판정 줄을 내고 안내 줄을 내지 않는다', async (t) => {
    const pid = await fakeLoop(t)
    const now = new Date().toISOString()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid, run: 'r1', repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const again = loop(['--run', 'r2', '--start'], { ORCH_OUTPUT: 'short' })
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.deepEqual(again.stdout.trim().split('\n'), [`LOOP-RUNNING ${pid} run=r1`, `LOOP-LEGACY ${pid} run=r1`])
  })

  test('마지막 Run 의 등록이 사라지면 다음 틱 전에 LOOP-EMPTY 로 끝난다', { timeout: 60_000 }, async () => {
    config({ pipeline: { tick_sec: 1 } })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', 'r1', '--foreground'], { env, cwd: tmp })
    spawned.push(child)
    let stdout = ''
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    const exited = new Promise<number | null>((resolve) => child.once('exit', (c) => resolve(c)))
    const deadline = Date.now() + 20_000
    while (!/^tick 1 /m.test(stdout) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    rmSync(orchFile('state', 'loop-runs', 'r1.json'))
    const code = await exited
    assert.equal(code, 0, stdout)
    assert.match(stdout, /^LOOP-EMPTY /m)
  })

  test('살아 있는 루프의 잠금이 있으면 --foreground 도 4 다', async (t) => {
    const pid = await fakeLoop(t)
    write(orchFile('state', 'loop.lock'), String(pid))
    const r = loop(['--run', 'r', '--foreground', '--once'], {}, true)
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-RUNNING ${pid} run=-`)
    assert.equal(argsOf('sweep').length, 0)
  })

  test('잠금의 pid 가 살아 있어도 루프 프로세스가 아니면 회수하고 돈다', async () => {
    // 죽은 루프의 pid 를 다른 프로세스가 받은 경우다. sleep 의 명령줄에는 orch-loop 가 없다
    const other = await otherProcess()
    write(orchFile('state', 'loop.lock'), String(other))
    const r = once({}, undefined, true)
    assert.doesNotMatch(r.stdout, /LOOP-RUNNING/)
    assert.equal(argsOf('sweep').length, 1)
    assert.ok(!existsSync(orchFile('state', 'loop.lock')), '잠금을 풀지 않았다')
    // 다른 프로세스에는 손대지 않는다
    assert.equal(pidAlive(other), true)
  })

  test('잠금의 pid 가 살아 있고 ps 가 실패하면 판정할 수 없어 회수하지 않고 4 다', async () => {
    // ps 가 성공하면 위 테스트처럼 회수되는 프로세스다
    const other = await otherProcess()
    write(orchFile('state', 'loop.lock'), String(other))
    const r = loop(['--run', 'r', '--foreground', '--once'], failingPs(), true)
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-RUNNING ${other} run=-`)
    assert.equal(argsOf('sweep').length, 0)
    assert.equal(readFileSync(orchFile('state', 'loop.lock'), 'utf8'), String(other), '잠금을 회수했다')
  })

  test('loop.json 의 pid 가 살아 있고 ps 가 실패하면 --stop 은 신호를 보내지 않고 1 이다', async () => {
    const other = await otherProcess()
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: other, run: 'r' }))
    const r = loop(['--stop'], failingPs())
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout.trim(), new RegExp(`^LOOP-STOP-UNKNOWN ${other} `))
    assert.equal(pidAlive(other), true, '판정하지 못한 프로세스에 신호를 보냈다')
  })

  test('죽은 pid 의 잠금은 회수하고 돈다', () => {
    const done = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
    write(orchFile('state', 'loop.lock'), done.stdout)
    once({}, undefined, true)
    assert.equal(argsOf('sweep').length, 1)
    assert.ok(!existsSync(orchFile('state', 'loop.lock')))
  })
})

describe('여러 Run', () => {
  // 루프에 Run 을 등록한다. registered_at 이 이른 Run 이 주 Run 이다
  function register(run: string, at: string, specsDir: string | null = null): void {
    write(orchFile('state', 'loop-runs', `${run}.json`), JSON.stringify({ run, specs_dir: specsDir, registered_at: at }))
  }

  function runEvents(run: string): Json[] {
    const queued = orchFile('state', 'notice-digest', `${run}.json`)
    const waiting = existsSync(queued) ? (JSON.parse(readFileSync(queued, 'utf8')).items as Json[]) : []
    return [...waiting, ...sentRunEvents(run)]
  }
  function sentRunEvents(run: string): Json[] {
    return jsonl(join(tmp, 'orca-calls.jsonl')).flatMap((args: any) => args[1] === 'send' && args[args.indexOf('--to') + 1] === `run:${run}` ? [{ ...JSON.parse(args[args.indexOf('--payload') + 1]), text: args[args.indexOf('--body') + 1] }] : [])
  }

  // 틱 자식을 바로 돌린다. 새로 뜬 루프(--foreground)는 앞 루프의 등록을 지우므로, 등록된 Run 을 맡는 틱은 자식으로 본다
  function tickOnce(): Json {
    const r = loop(['--tick', '--tick-number', '1'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    return JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as Json
  }

  test('질문, 정리, tick 은 Run 마다 그 Run 범위로 돌고 원격 브랜치 정리는 주 Run 에서만 한다', () => {
    register('A', '2026-01-01T00:00:00Z', 'specs/a')
    register('B', '2026-01-02T00:00:00Z')
    hook('tick')
    hook('worker-question')
    const asked = (run: string) => ({ ...question(`q${run}`), run_id: run, to_handle: `run:${run}` })
    orca({ by_run: { A: [asked('A')], B: [asked('B')] } })
    write(orchFile('state', 'questions-seen.json'), JSON.stringify({ A: { qA: Date.now() / 1000 - 700 }, B: { qB: Date.now() / 1000 - 700 } }))
    tickOnce()
    assert.deepEqual(argsOf('sweep'), [
      ['--repo', repo, '--kill-holders', '--remote-branches', '--apply', '--run', 'A', '--specs-dir', 'specs/a'],
      ['--repo', repo, '--kill-holders', '--apply', '--run', 'B'],
    ])
    const ticks = received('tick').map((input) => [input.run, input.primary])
    assert.deepEqual(ticks, [
      ['A', true],
      ['B', false],
    ])
    assert.deepEqual(runEvents('A').map((row) => [row.kind, String(row.text).split(' ')[0]]), [['UNANSWERED', 'qA']])
    assert.deepEqual(runEvents('B').map((row) => [row.kind, String(row.text).split(' ')[0]]), [['UNANSWERED', 'qB']])
    assert.equal(existsSync(orchFile('state', 'loop-events.jsonl')), false)
  })

  test('공유 일의 실패는 주 Run 에만, Run 의 질문 조회 실패는 그 Run 에만 알린다', () => {
    register('A', '2026-01-01T00:00:00Z')
    register('B', '2026-01-02T00:00:00Z')
    orca({ fail: true })
    prs([], 1)
    const result = tickOnce()
    const kinds = (run: string) => runEvents(run).map((row) => String(row.text).split(':')[0])
    // 같은 틱에 질문 확인도 실패한 Run 의 멈춤 확인 실패는 로그에만 쓴다. Orca 가 꺼진 틱에 같은 원인으로 두 번 깨우지 않는다
    assert.deepEqual(kinds('A').sort(), ['prs', 'questions'])
    assert.deepEqual(kinds('B').sort(), ['questions'])
    const errors = result.errors as Json
    // 쌓아 둔 알림은 보낸 것으로 기록해 같은 이유를 다시 쌓지 않는다
    assert.match(String(errors['questions@A']), /offline/)
    assert.match(String(errors['questions@B']), /offline/)
    assert.deepEqual([errors['stalls@A'], errors['stalls@B']], [null, null])
  })

  test('주 Run 이 바뀌면 진행 중인 공유 일의 실패가 새 주 Run 에 한 번 간다', () => {
    register('A', '2026-01-01T00:00:00Z')
    register('B', '2026-01-02T00:00:00Z')
    prs([], 1)
    const sharedTexts = (run: string) => runEvents(run).map((row) => String(row.text)).filter((text) => text.startsWith('prs:'))
    // 틱 자식은 loop.json 의 errors 를 이전 값으로 읽는다. 부모가 하듯 결과의 errors 를 옮겨 둔다
    const carry = (result: Json) => write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, errors: result.errors }))
    carry(tickOnce())
    assert.equal(sharedTexts('A').length, 1)
    assert.equal(sharedTexts('B').length, 0)
    rmSync(orchFile('state', 'loop-runs', 'A.json'))
    carry(tickOnce())
    carry(tickOnce())
    assert.equal(sharedTexts('B').length, 1)
    assert.equal(sharedTexts('A').length, 1)
  })

  test('새로 뜬 루프는 앞 루프의 alive_at 까지 쓴 다른 Run 의 등록을 지우고, 그 뒤에 쓴 등록은 남긴다', () => {
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'old', runs: ['old'], alive_at: '2026-01-02T00:00:00Z' }))
    register('old', '2026-01-01T00:00:00Z')
    register('fresh', '2026-01-03T00:00:00Z')
    const r = once({}, ['--run', 'r'])
    assert.match(r.stdout, /^앞 루프의 Run old 등록을 지웠다/m)
    assert.equal(existsSync(orchFile('state', 'loop-runs', 'old.json')), false)
    assert.deepEqual((loopState() as Json).runs, ['fresh', 'r'])
  })

  test('앞 loop.json 이 없으면 다른 Run 의 등록을 지우지 않는다', () => {
    register('other', '2026-01-01T00:00:00Z')
    const r = once({}, ['--run', 'r'])
    assert.doesNotMatch(r.stdout, /등록을 지웠다/)
    assert.deepEqual((loopState() as Json).runs, ['other', 'r'])
  })

  test('죽은 루프 뒤 두 세션이 거의 동시에 --start 하면 둘 다 0 이고 한 루프가 두 Run 을 맡는다', { timeout: 60_000 }, async () => {
    config({ pipeline: { tick_sec: 3600 } })
    // 두 세션 모두 살아 있다. 메인은 먼저 등록한 A 이고 B 는 배포 전부터 등록된 Run 이다
    orca(alive('A', 'B'))
    // 두 Run 모두 죽은 루프에 등록돼 있었다. 같은 LOOP-DEAD 로 깨어난 경우다
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'A', runs: ['A', 'B'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    register('A', '2026-01-01T00:00:00Z')
    register('B', '2026-01-02T00:00:00Z')
    // 마지막 경우는 시간 대신 파일 신호로 차례를 정한다. B 를 명의 확인에 멈춰 두고 A 의 루프가 뜬 뒤(앞 루프의 등록을 지운 뒤)에 푼다.
    // CI 에서 150ms 경우가 MAIN-EXISTS 로 끝난 경합이 이 차례다
    for (const { delay, held } of [{ delay: 0, held: false }, { delay: 50, held: false }, { delay: 150, held: false }, { delay: 0, held: true }]) {
      const hold = join(tmp, `hold-${delay}-${held}`)
      const run = (id: string) =>
        new Promise<Result>((resolve) => {
          const own = id === 'B' && held ? { ...env, FAKE_ORCA_HOLD: hold } : env
          const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, '--run', id, '--start'], { env: own, cwd: tmp })
          spawned.push(child)
          let stdout = ''
          child.stdout?.on('data', (chunk) => (stdout += String(chunk)))
          child.on('close', (code) => resolve({ code, stdout, stderr: '' }))
        })
      const a = run('A')
      await new Promise((resolve) => setTimeout(resolve, delay))
      const b = run('B')
      if (held) {
        // 단언이 실패해도 B 의 가짜 orca 가 영영 기다리지 않게 푼다
        try {
          const ra = await a
          assert.match(ra.stdout, /^LOOP-STARTED /m, ra.stdout)
          assert.ok(existsSync(`${hold}.entered`), 'B 가 명의 확인에서 멈추지 않았다')
        } finally {
          writeFileSync(`${hold}.release`, '')
        }
      }
      const [ra, rb] = await Promise.all([a, b])
      assert.equal(ra.code, 0, `delay ${delay}: ${ra.stdout}`)
      assert.equal(rb.code, 0, `delay ${delay}: ${rb.stdout}`)
      const pid = Number(loopState()?.pid)
      const lines = [ra.stdout.trim(), rb.stdout.trim()].sort()
      assert.match(lines.join('\n'), new RegExp(`^LOOP-(STARTED|JOINED) ${pid} run=[AB]\n(LOOP-JOINED|LOOP-STARTED) ${pid} run=[AB]$`), `delay ${delay}`)
      assert.ok(existsSync(orchFile('state', 'loop-runs', 'A.json')), `delay ${delay}: A 의 등록이 지워졌다`)
      assert.ok(existsSync(orchFile('state', 'loop-runs', 'B.json')), `delay ${delay}: B 의 등록이 지워졌다`)
      assert.equal(loop(['--stop', '--all', '--force']).code, 0)
      await waitDead([pid], 20_000)
      register('A', '2026-01-01T00:00:00Z')
      register('B', '2026-01-02T00:00:00Z')
      write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'A', runs: ['A', 'B'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    }
  })

  test('죽은 루프 뒤 명의 확인에서 막힌 --start 는 등록을 그대로 두고, 다음 Run 의 시작을 막지 않는다', { timeout: 60_000 }, async () => {
    config({ pipeline: { tick_sec: 3600 } })
    write(orchFile('state', 'loop.json'), JSON.stringify({ pid: 999999, run: 'A', runs: ['A'], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    const fileA = orchFile('state', 'loop-runs', 'A.json')
    const original = JSON.stringify({ run: 'A', specs_dir: null, registered_at: '2026-01-01T00:00:00Z', coordinator_terminal: 't_A' })
    write(fileA, original)
    // A 의 코디네이터 터미널은 끝났다. B 의 터미널이 A 로 --start 하면 명의 확인에서 막힌다
    orca({ runs: [{ id: 'A', coordinator_handle: 't_A' }, { id: 'B', coordinator_handle: 't_B' }], terminals: [{ handle: 't_B', agentIdentity: 'claude', connected: true }], bound: 'B' })
    const fenced = loop(['--run', 'A', '--start'], { ORCA_TERMINAL_HANDLE: 't_B' })
    assert.equal(fenced.code, 5, fenced.stdout + fenced.stderr)
    assert.match(fenced.stdout, /^LOOP-START-FENCED A B$/m)
    assert.deepEqual(JSON.parse(readFileSync(fileA, 'utf8')), JSON.parse(original))
    // 거절된 터미널이 A 의 것으로 남지 않았으므로 A 는 메인이 아니다. 새 Run C 가 루프를 띄운다
    orca({ runs: [{ id: 'A', coordinator_handle: 't_A' }, { id: 'C', coordinator_handle: 't_C' }], terminals: [{ handle: 't_C', agentIdentity: 'claude', connected: true }] })
    const started = loop(['--run', 'C', '--start'], { ORCA_TERMINAL_HANDLE: 't_C', FAKE_ORCA_CALLER: 'C' })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    assert.ok(pid > 0, started.stdout)
    assert.equal(loop(['--stop', '--all', '--force']).code, 0)
    await waitDead([pid], 20_000)
  })

  test('--run 도 finish.run 도 없는 --stop 은 등록된 Run 이 하나여도 멈추지 않고 LOOP-STOP-SHARED 와 1 이다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'B', '--start'])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    const r = loop(['--stop'])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^LOOP-STOP-SHARED ${pid} runs=B$`, 'm'))
    assert.equal(pidAlive(pid), true)
    assert.ok(existsSync(orchFile('state', 'loop-runs', 'B.json')))
    assert.equal(loop(['--run', 'B', '--stop'], { FAKE_ORCA_CALLER: 'B' }).stdout.trim(), `LOOP-STOPPED ${pid}`)
  })

  test('--stop 은 --run 이 없으면 finish.run 의 Run 만 빼되 그 Run 에 묶인 세션이어야 하고, 등록되지 않은 Run 의 --stop --run 은 루프를 멈추지 않는다', async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = loop(['--run', 'r1', '--start'])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    legacyRun('r2')
    config({ pipeline: { tick_sec: 3600 }, finish: { run: 'r2' } })
    // run-current 가 비어 finish.run 을 쓴 세션은 그 Run 에 묶이지 않았다
    const unbound = loop(['--stop'])
    assert.equal(unbound.code, 5, unbound.stdout + unbound.stderr)
    assert.match(unbound.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r2 caller=-$`, 'm'))
    const left = loop(['--stop'], { FAKE_ORCA_CALLER: 'r2' })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), `LOOP-LEFT ${pid} run=r2 runs=r1`)
    const stranger = loop(['--run', 'zz', '--stop'])
    assert.equal(stranger.stdout.trim(), 'LOOP-NOT-REGISTERED run=zz')
    assert.equal(pidAlive(pid), true)
    assert.equal(loop(['--run', 'r1', '--stop'], { FAKE_ORCA_CALLER: 'r1' }).stdout.trim(), `LOOP-STOPPED ${pid}`)
  })
})

describe('사용법과 설정', () => {
  test('pipeline.tick_sec 이 0 이면 설정 오류로 2 다', () => {
    config({ pipeline: { tick_sec: 0 } })
    const r = loop(['--run', 'r', '--foreground', '--once'])
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(r.stderr, /pipeline\.tick_sec/)
    assert.equal(loopState(), null)
  })

  test('모드가 없거나 둘이면 2 다', () => {
    assert.equal(loop([]).code, 2)
    assert.equal(loop(['--start', '--stop']).code, 2)
    assert.equal(loop(['--tick']).code, 2)
  })
})


test('decide 제목과 줄이 바뀔 때만 DECISION-PENDING 을 보내고 삭제 뒤 재생성도 알린다', () => {
  hook('decision-pending')
  const file = join(repo, '.omc', 'board.json')
  const save = (title = '방식 선택', next = '1. 방식 고르기') => write(file, JSON.stringify({ items: [{ id: 'choice', status: 'decide', title, next }] }))
  save()
  once()
  once()
  assert.equal(received('decision-pending').length, 1)
  assert.equal(received('decision-pending').length, 1)
  save('보관 방식 선택')
  once()
  save('보관 방식 선택', '1. 보관 기간 고르기')
  once()
  assert.equal(received('decision-pending').length, 3)
  board()
  once()
  save()
  once()
  assert.equal(received('decision-pending').length, 4)
})

test('완료한 decide 줄만 있으면 REMINDER 와 DECISION-PENDING 을 만들지 않는다', () => {
  hook('decision-pending')
  write(join(repo, '.omc', 'board.json'), JSON.stringify({ items: [{
    id: 'done-choice', status: 'decide', title: '끝난 결정', details: [{ text: '선택 완료', done: true }], next: ['✓ 후속 작업 완료'],
  }] }))
  once()
  assert.deepEqual(events().filter((e) => e.kind === 'REMINDER' || e.event === 'decision-pending'), [])
  assert.deepEqual(received('decision-pending'), [])
})

test('질문 조회 실패 중에도 완료 보고 감시는 같은 틱에 실행한다', () => {
  write(orchFile('state','done-seen','r.json'),JSON.stringify({ids:[],last:'2026-01-01T00:00:00Z',suspects:[],events:[]}))
  orca({ question_fail:true, messages:[{id:'done',type:'worker_done',run_id:'r',task_id:'t',dispatch_id:'d',from_handle:'worker',created_at:'2026-11-10T00:00:00Z'}] })
  once()
  assert.equal(events().filter(e=>e.kind==='DONE-SUSPECT').length,1)
})

test('다시 시작 알림은 바로 깨우지 않고 DIGEST 로 모을 것에 쌓는다', () => {
  const since='2026-01-01T00:00:00Z'
  write(orchFile('state','loop.json'),JSON.stringify({pid:999999,run:'r',runs:['r'],alive_at:since,tick_sec:300}))
  write(orchFile('state','loop-runs','r.json'),JSON.stringify({run:'r',specs_dir:null,registered_at:since}))
  orca({send_fail:true});once()
  assert.deepEqual(loopState()?.restart_notices,{})
  assert.deepEqual(sentEvents().filter(e=>e.kind==='LOOP-RESTARTED'),[])
  assert.equal(queuedEvents().filter(e=>e.kind==='LOOP-RESTARTED').length,1)
})

test('보드 맞추기에 넘기는 열린 PR 에 제목도 있다', () => {
  board(); prs([{ ...MINE, title: '[P/458] 고침', headRefName: 'feat/x', headRefOid: 'a'.repeat(40), statusCheckRollup: [] }])
  once()
  const args = argsOf('board')[0]
  assert.deepEqual(JSON.parse(args[args.indexOf('--open-prs') + 1]), [{ number: 1, headRefName: 'feat/x', title: '[P/458] 고침' }])
})

test('업무 CLI 실패 간격은 틱 프로세스를 다시 띄워도 이어진다', () => {
  write(join(repo, '.omc/board.json'), JSON.stringify({ items: [{ id: 'a', status: 'doing', 'task-ref': 'P/1', details: ['1. PR'] }] }))
  config({ board: { task: { adapter: 'dooray', web_url: 'https://x.dooray.com', project: 'P' } } })
  const cli = join(tmp, 'dooray')
  write(cli, '#!/usr/bin/env node\nconsole.error("offline"); process.exit(1)\n'); chmodSync(cli, 0o755)
  for (const tick of [1, 2]) {
    const result = once({ DOORAY_BIN: cli }, undefined, true)
    assert.equal(result.code, 0, result.stdout + result.stderr)
  }
  const log = readFileSync(orchFile('state/loop.log'), 'utf8')
  assert.equal((log.match(/TASK-LINK-FAIL a P\/1 dooray post get: offline/g) ?? []).length, 1)
  assert.equal(JSON.parse(readFileSync(join(repo, '.omc/board.json'), 'utf8')).items[0].task, undefined)
})


test('등록된 루프 한 틱의 자식은 닫힌 터미널의 run-current 없이 쓰기 가드를 통과한다', () => {
  legacyRun('r')
  orca({ ...alive('r'), fail_run_current: true })
  const child = join(tmp, 'guarded-sweep.ts')
  const guard = new URL('../scripts/lib/main-guard.ts', import.meta.url).href
  const resultFile = join(tmp, 'guard-results.json')
  writeFileSync(child, `import { writeFileSync } from 'node:fs'
import { guardWrite } from ${JSON.stringify(guard)}
const argv = process.argv.slice(2)
const repo = argv[argv.indexOf('--repo') + 1]
const codes = ['queue merge', 'queue run', 'queue finish', 'cleanup sweep', 'worker send', 'board sync'].map(command => guardWrite(repo, command, undefined).code)
writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(codes))
process.exitCode = codes.some(code => code !== 0) ? 1 : 0
`)
  const done = loop(['--run', 'r', '--foreground', '--once'], { CLEANUP_SWEEP: child, ORCA_TERMINAL_HANDLE: 'closed-terminal', ORCH_LOOP_BOUND: JSON.stringify({ run: 'r' }) })
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.deepEqual(JSON.parse(readFileSync(resultFile, 'utf8')), [0, 0, 0, 0, 0, 0])
  const queried = jsonl(join(tmp, 'orca-calls.jsonl')) as unknown as string[][]
  assert.equal(queried.some(args => args.includes('run-current')), false)
})
