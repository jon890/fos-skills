// heavy-slot.ts 의 대기열 판정, 분류, wait_idle, 명령 수명을 본다.
//
// 대기열 판정은 Queue 를 import 해 pid 와 생존 판정을 대역으로 바꿔 본다. 명령 수명과 wait_idle 은 명령을 실제로 띄운다.
// 메모리 대기는 MEM_GATE 로 바꾼 셸 스크립트다. 무거운 프로세스는 명령줄에 고유한 표지를 넣은 node -e 자식이다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { classify, compileHeavy, findWatched, launchArgv, overrideNow, progressMinute, Queue, QOS_ARGS, waitProgressLine, weightOf } from './heavy-slot.ts'
import { DEFAULT_HOLD_MAX_SEC, holdMaxSec, overHeld } from '../lib/machine/heavy-hold.ts'
import type { Heavy } from './heavy-slot.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'

const SCRIPT = fileURLToPath(new URL('./heavy-slot.ts', import.meta.url))
const NODE = process.execPath
const CLEAR = [
  'HEAVY_SLOT_DIR',
  'HEAVY_SLOT_HELD',
  'HEAVY_SLOTS',
  'HEAVY_EXCLUSIVE',
  'HEAVY_POLL',
  'HEAVY_IDLE_WAIT',
  'HEAVY_STATE_WAIT',
  'HEAVY_PROGRESS_SEC',
  'HEAVY_RAISE_SEC',
  'MEM_GATE',
  'ORCH_DIR',
  'ORCH_MACHINE_DIR',
  'ORCH_MACHINE_CONFIG',
  'ORCH_CAPACITY_FORCE',
]
const GIT_ENV = {
  ...GIT_ISOLATION,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}

// 한 저장소의 명령 이름 대신 같은 꼴의 일반 명령으로 만든 분류 설정이다
const SAMPLE = {
  exclusive: ['local-ci', 'playwright', 'browser'],
  normal: ['scenario', 'baseline'],
  light: [
    '^(pnpm( -s)?( exec)? )?(tsc|oxlint|oxfmt)\\b',
    '^pnpm( -s)? (type-check|lint|format(:changed)?)\\b',
    '^pnpm( -s)? (test|vitest)( run)? (?!-)\\S+',
    '^(pnpm( -s)? exec |npx )?vitest( run)? (?!-)\\S+',
    '^node (--check|-c) ',
    '^(echo|cd|git|ls|cat|true|test|\\[)(\\s|$)',
  ],
}

let tmp: string
let slots: string
let gate: string
const started: ChildProcess[] = []

type Result = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

// 머신 폴더와 머신 설정은 늘 임시 폴더를 쓴다. 실제 ~/.cache/orch 와 ~/.config/orch 를 건드리지 않는다.
// 신호로 멈춘 heavy-slot 은 TERM 을 무시한 자손을 끄려고 KILL 유예(기본 10초)가 지난 뒤에 끝난다. 테스트는 유예를 1초로 줄여 테스트마다 10초씩 기다리지 않게 한다
function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV }
  for (const key of CLEAR) delete env[key]
  return { ...env, ORCH_MACHINE_DIR: join(tmp, 'machine'), ORCH_MACHINE_CONFIG: join(tmp, 'machine-config.json'), ORCH_KILL_GRACE_SEC: '1', ...extra }
}

function machineSlots(): string {
  return join(tmp, 'machine', 'heavy-slot')
}

function machineConfig(capacity: Record<string, number>): void {
  writeFileSync(join(tmp, 'machine-config.json'), JSON.stringify({ capacity }))
}

function slotEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return baseEnv({ HEAVY_SLOT_DIR: slots, MEM_GATE: gate, ...extra })
}

// 명령을 띄우고 끝날 때까지의 결과를 돌려준다. 끝내지 못한 프로세스는 afterEach 가 끝낸다
function launch(args: string[], opts: { env: NodeJS.ProcessEnv; cwd?: string }): { child: ChildProcess; done: Promise<Result>; stderr: () => string } {
  const child = spawn(NODE, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args], { env: opts.env, cwd: opts.cwd ?? tmp })
  started.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
  const done = new Promise<Result>((resolve) => child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr })))
  return { child, done, stderr: () => stderr }
}

function slot(args: string[], opts: { env: NodeJS.ProcessEnv; cwd?: string }): Promise<Result> {
  return launch(args, opts).done
}

// 명령줄에 표지를 담은 무거운 프로세스. 끝날 때까지 산다
function busy(marker: string): ChildProcess {
  const child = spawn(NODE, ['-e', 'setInterval(() => {}, 1000)', marker], { stdio: 'ignore' })
  started.push(child)
  return child
}

function entries(dir = slots): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : []
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`${ms}ms 안에 ${what} 가 되지 않았다`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function config(dir: string, heavy: Record<string, unknown>): void {
  mkdirSync(join(dir, '.orch'), { recursive: true })
  writeFileSync(join(dir, '.orch/config.json'), JSON.stringify({ heavy }))
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'heavy-slot-')))
  slots = join(tmp, 'slots')
  gate = join(tmp, 'gate.sh')
  writeFileSync(gate, 'exit 0\n')
})

afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  rmSync(tmp, { recursive: true, force: true })
})

describe('Queue', () => {
  // [pid, ticket, held, exclusive]
  function rows(...list: [number, number, boolean, boolean][]): void {
    mkdirSync(slots, { recursive: true })
    for (const [pid, ticket, held, exclusive] of list) {
      writeFileSync(join(slots, `${pid}.json`), JSON.stringify({ pid, ticket, held, exclusive, slots: 3 }))
    }
  }

  function claim(pid: number): Promise<boolean> {
    return new Queue(slots, 3, { pid, alive: () => true }).claim()
  }

  test('먼저 등록한 것이 먼저이고 등록 시각은 pid 보다 앞선다', async () => {
    rows([100, 5, false, false], [20, 1, false, false], [30, 2, false, false], [40, 3, false, false])
    assert.equal(await claim(100), false)
    assert.equal(await claim(20), true)
  })

  test('자리를 쥔 것은 기다리는 줄에 세지 않는다', async () => {
    rows([10, 1, true, false], [100, 2, false, false])
    assert.equal(await claim(100), true)
  })

  test('앞에 기다리는 exclusive 가 있으면 normal 은 들어가지 못한다', async () => {
    rows([10, 1, false, true], [100, 2, false, false])
    assert.equal(await claim(100), false)
    assert.equal(await claim(10), true)
    assert.equal(await claim(100), false)
  })

  test('exclusive 는 모든 자리가 빌 때 들어간다', async () => {
    rows([10, 1, true, false], [100, 2, false, true])
    assert.equal(await claim(100), false)
    unlinkSync(join(slots, '10.json'))
    assert.equal(await claim(100), true)
  })

  test('끝난 pid 의 등록은 회수한다', async () => {
    rows([10, 1, true, true])
    const queue = new Queue(slots, 3, { alive: (pid) => pid === process.pid })
    await queue.register(false)
    assert.equal(await queue.claim(), true)
    await queue.cleanup()
    assert.deepEqual(entries(), [])
  })

  test('끝난 pid 가 쓰다 만 등록도 회수한다', async () => {
    mkdirSync(slots, { recursive: true })
    writeFileSync(join(slots, '10.json'), '{')
    const queue = new Queue(slots, 3, { alive: (pid) => pid === process.pid })
    await queue.register(false)
    assert.equal(existsSync(join(slots, '10.json')), false)
    assert.equal(await queue.claim(), true)
    await queue.cleanup()
  })

  test('등록 시각이 같으면 pid 가 작은 것이 먼저다', async () => {
    rows([100, 1, false, true], [200, 1, false, false])
    assert.equal(await claim(200), false)
    assert.equal(await claim(100), true)
  })

  test('자기 등록이 없으면 자리를 잡지 않고 실패한다', async () => {
    mkdirSync(slots, { recursive: true })
    await assert.rejects(new Queue(slots, 3).claim(), /queue entry is missing/)
  })

  test('명령의 따옴표가 등록을 깨거나 기다리는 등록을 숨기지 않고, 명령은 인자를 그대로 받는다', async () => {
    // 앞에 기다리는 exclusive 등록. 살아 있는 pid 여야 회수되지 않으므로 이 테스트 프로세스의 pid 를 쓴다
    rows([process.pid, 1, false, true])
    const out = join(tmp, 'argv.json')
    const quoted = [`a'b`, 'c"d', `'; echo injected; '`, '"$(touch x)"', '\\"']
    const run = launch(['--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(1)))`, ...quoted], {
      env: slotEnv({ HEAVY_POLL: '0.1' }),
    })
    await until(() => run.stderr().includes('heavy-slot: waiting'), '앞의 exclusive 를 기다림')
    const own = entries().filter((name) => name !== `${process.pid}.json`)
    assert.equal(own.length, 1, `등록이 하나가 아니다: ${entries().join(', ')}`)
    const row = JSON.parse(readFileSync(join(slots, own[0]), 'utf8')) as { held: boolean; exclusive: boolean }
    assert.deepEqual([row.held, row.exclusive], [false, false])
    assert.equal(existsSync(out), false, '앞에 exclusive 가 기다리는데 명령을 실행했다')
    unlinkSync(join(slots, `${process.pid}.json`))
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), quoted)
    assert.equal(existsSync(join(tmp, 'x')), false, '따옴표 안의 명령이 셸로 실행됐다')
    assert.deepEqual(entries(), [])
  })

  test('자리를 잡으면 등록에 잡은 시각과 명령줄을 적고, 기다리는 등록에는 적지 않는다', async () => {
    rows([10, 1, true, true])
    const waiting = new Queue(slots, 3, { alive: () => true, command: 'pnpm test', now: () => 5_000 })
    await waiting.register(false)
    assert.equal(await waiting.claim(), false)
    const before = JSON.parse(readFileSync(waiting.entry, 'utf8')) as Record<string, unknown>
    assert.deepEqual([before.held_at, before.command], [undefined, undefined])
    unlinkSync(join(slots, '10.json'))
    assert.equal(await waiting.claim(), true)
    const after = JSON.parse(readFileSync(waiting.entry, 'utf8')) as Record<string, unknown>
    assert.deepEqual([after.held, after.held_at, after.command], [true, 5_000, 'pnpm test'])
    await waiting.cleanup()
  })

  test('다른 HEAVY_SLOTS 로 쓰는 대기열에는 등록하지 않는다', async () => {
    rows([10, 1, false, false])
    await assert.rejects(new Queue(slots, 2, { alive: () => true }).register(false), /different HEAVY_SLOTS/)
    assert.deepEqual(entries(), ['10.json'])
  })
})

describe('분류', () => {
  const heavy: Heavy = compileHeavy(SAMPLE)
  const none: Heavy = compileHeavy({})

  for (const [argv, expected] of [
    [['pnpm', 'type-check'], 'light'],
    [['bash', '-c', 'cd /x && pnpm exec tsc -p tsconfig.json && pnpm exec oxlint src'], 'light'],
    [['pnpm', 'test', 'tests/unit/a.test.cjs'], 'light'],
    [['pnpm', 'test'], 'normal'],
    [['pnpm', 'build'], 'normal'],
    [['pnpm', 'lint', '&&', 'pnpm', 'build'], 'normal'],
    [['bash', 'scripts/local-ci.sh'], 'exclusive'],
    [['node', 'tools/browser-check.ts'], 'exclusive'],
    [['pnpm', 'exec', 'vitest', 'run', 'tests/scenario-region.test.cjs'], 'normal'],
  ] as const) {
    test(`${argv.join(' ')} 는 ${expected} 다`, () => {
      assert.equal(classify([...argv], heavy), expected)
    })
  }

  test('exclusive 와 light 에 함께 맞으면 exclusive 다', () => {
    assert.equal(classify(['echo', 'browser'], heavy), 'exclusive')
  })

  test('heavy 설정이 없으면 pnpm type-check 도 normal 이다', () => {
    assert.equal(classify(['pnpm', 'type-check'], none), 'normal')
  })

  test('조각을 나눈 뒤 time 과 괄호를 떼고 본다', () => {
    assert.equal(classify(['bash', '-c', '(time pnpm type-check) | cat'], heavy), 'light')
    assert.equal(classify(['/usr/bin/time', '-l', 'git', 'status'], heavy), 'light')
  })

  test('조각이 없는 명령은 light 가 아니다', () => {
    assert.equal(classify(['bash', '-c', ' ; '], heavy), 'normal')
  })
})

describe('설정', () => {
  // gate 가 돌면 표지 파일을 남긴다. 대기열을 거쳤는지 본다
  function markingGate(): string {
    const marker = join(tmp, 'gate-ran')
    writeFileSync(gate, `touch ${JSON.stringify(marker)}\nexit 0\n`)
    return marker
  }

  test('고정 방식의 자리 수는 명령 옵션, 환경 변수, 기본값 순이고 저장소 heavy.slots 는 쓰지 않는다', async () => {
    const cases: { count: number; settings: Record<string, unknown>; env: Record<string, string>; args: string[] }[] = [
      { count: 3, settings: {}, env: {}, args: [] },
      { count: 3, settings: { slots: 2 }, env: {}, args: [] },
      { count: 4, settings: { slots: 2 }, env: { HEAVY_SLOTS: '4' }, args: [] },
      { count: 5, settings: { slots: 2 }, env: { HEAVY_SLOTS: '4' }, args: ['--slots', '5'] },
    ]
    for (const { count, settings, env, args } of cases) {
      config(tmp, settings)
      const existing = new Queue(slots, count)
      await existing.register(false)
      try {
        const result = await slot([...args, '--', 'true'], { env: slotEnv(env) })
        assert.equal(result.code, 0, `${count}: ${result.stderr}`)
        assert.equal(result.stderr, `heavy-slot: 맥 공용 대기열이 아닌 ${slots} 를 쓴다\n`)
      } finally {
        await existing.cleanup()
      }
    }
  })

  test('저장소의 자리 수가 잘못되면 등록하기 전에 2 로 끝난다', async () => {
    config(tmp, { slots: 0 })
    const result = await slot(['--', 'true'], { env: slotEnv() })
    assert.equal(result.code, 2, result.stderr)
    assert.match(result.stderr, /heavy\.slots/)
    assert.deepEqual(entries(), [])
  })

  test('heavy.light 에 맞는 명령은 대기열과 메모리 대기를 거치지 않는다', async () => {
    config(tmp, SAMPLE)
    const marker = markingGate()
    const r = await slot(['--', 'true'], { env: slotEnv() })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(existsSync(marker), false, '가벼운 명령인데 메모리 대기를 거쳤다')
    assert.equal(existsSync(slots), false, '가벼운 명령인데 대기열 폴더를 만들었다')
  })

  test('heavy 설정이 없으면 같은 명령도 자리를 쓴다', async () => {
    const marker = markingGate()
    const r = await slot(['--', 'true'], { env: slotEnv() })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(existsSync(marker), true, '설정이 없는데 메모리 대기를 건너뛰었다')
    assert.deepEqual(entries(), [])
  })

  test('heavy.light 의 정규식이 틀리면 등록하지 않고 2 로 끝난다', async () => {
    config(tmp, { light: ['('] })
    const r = await slot(['--', 'true'], { env: slotEnv() })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /^heavy-slot: 설정 파일의 heavy\.light\[0\] 는 정규식으로 읽혀야 한다\(.+\): "\("$/m)
    assert.deepEqual(entries(), [])
  })

  for (const [name, value] of [
    ['HEAVY_POLL', 'soon'],
    ['HEAVY_IDLE_WAIT', '-1'],
  ] as const) {
    test(`${name}=${value} 처럼 0 이상의 초가 아니면 등록하지 않고 1 로 끝난다`, async () => {
      const marker = markingGate()
      const r = await slot(['--', 'true'], { env: slotEnv({ [name]: value }) })
      assert.equal(r.code, 1, r.stderr)
      assert.ok(r.stderr.includes(`heavy-slot: ${name} 는 0 이상의 초여야 한다: ${value}`), r.stderr)
      assert.equal(existsSync(marker), false, '틀린 값인데 메모리 대기를 거쳤다')
      assert.deepEqual(entries(), [])
    })
  }

  test('heavy.light 에 맞는 명령이 없으면 127, 실행할 수 없으면 126 이다', async () => {
    const noExec = join(tmp, 'light-no-exec')
    writeFileSync(noExec, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    config(tmp, { light: ['light-'] })
    let r = await slot(['--', join(tmp, 'light-missing')], { env: slotEnv() })
    assert.equal(r.code, 127, r.stderr)
    assert.ok(r.stderr.includes(`heavy-slot: command not found: ${join(tmp, 'light-missing')}`), r.stderr)
    r = await slot(['--', noExec], { env: slotEnv() })
    assert.equal(r.code, 126, r.stderr)
    assert.ok(r.stderr.includes(`heavy-slot: command is not executable: ${noExec}`), r.stderr)
    assert.equal(existsSync(slots), false, '가벼운 명령인데 대기열 폴더를 만들었다')
  })

  test('heavy 의 값이 문자열 목록이 아니면 2 다', async () => {
    config(tmp, { wait_idle: 'image-build' })
    const r = await slot(['--exclusive', '--', 'true'], { env: slotEnv() })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /heavy\.wait_idle 는 정규식 문자열 목록이어야 한다/)
    assert.deepEqual(entries(), [])
  })
})

describe('명령 수명', () => {
  test('Gradle 의 JAVA_HOME 이 잘못되면 자리가 찼어도 기다리지 않고 실패한다', { timeout: 5000 }, async () => {
    const marker = join(tmp, 'slot-held')
    const holder = launch(['--slots', '1', '--', NODE, '-e', 'require("node:fs").writeFileSync(process.argv[1], ""); setInterval(() => {}, 1000)', marker], { env: slotEnv() })
    try {
      await until(() => existsSync(marker), '자리 선점')
      const r = await slot(['--slots', '1', '--', './gradlew', 'test'], { env: slotEnv({ JAVA_HOME: './missing-jdk' }) })
      assert.equal(r.code, 127, r.stderr)
      assert.match(r.stderr, /Gradle 을 시작할 Java 를 실행하지 못했다/)
      assert.deepEqual(entries(), [`${holder.child.pid}.json`])
    } finally {
      holder.child.kill('SIGTERM')
      await holder.done
    }
  })

  test('Gradle 실행과 사전 확인에 같은 작업 폴더와 env 의 JAVA_HOME 을 쓴다', async () => {
    const cwd = join(tmp, 'project')
    mkdirSync(join(cwd, 'jdk home', 'bin'), { recursive: true })
    writeFileSync(join(cwd, 'jdk home', 'bin', 'java'), '#!/bin/sh\n[ "$JAVA_HOME" = "./jdk home" ] && [ "$1" = "-version" ] || exit 71\nprintf "%s\\n" "$1" >> java-ran\n', { mode: 0o755 })
    writeFileSync(join(cwd, 'gradlew'), '#!/bin/sh\n[ -s java-ran ] || exit 72\n"$JAVA_HOME/bin/java" -version\n', { mode: 0o755 })
    const r = await slot(['--', '/usr/bin/env', 'JAVA_HOME=./jdk home', './gradlew', 'test'], {
      cwd,
      env: slotEnv({ JAVA_HOME: '/missing-parent-jdk' }),
    })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(readFileSync(join(cwd, 'java-ran'), 'utf8'), '-version\n-version\n')
  })

  test('메모리 대기의 실패와 명령의 종료 코드를 내고 자리를 반납한다', async () => {
    writeFileSync(gate, 'exit 9\n')
    const cmd = ['--exclusive', '--', NODE, '-e', 'process.exit(7)']
    assert.equal((await slot(cmd, { env: slotEnv() })).code, 9)
    writeFileSync(gate, 'exit 0\n')
    assert.equal((await slot(cmd, { env: slotEnv() })).code, 7)
    assert.deepEqual(entries(), [])
  })

  test('없는 명령은 127 이고 자리를 반납한다', async () => {
    const r = await slot(['--exclusive', '--', join(tmp, 'missing')], { env: slotEnv() })
    assert.equal(r.code, 127, r.stderr)
    assert.match(r.stderr, /heavy-slot: command not found: /)
    assert.deepEqual(entries(), [])
  })

  test('중첩 호출은 메모리 대기를 거치지 않는다', async () => {
    const r = await slot(['--', NODE, '-e', 'process.exit(7)'], { env: baseEnv({ HEAVY_SLOT_HELD: 'parent', MEM_GATE: '/missing' }) })
    assert.equal(r.code, 7, r.stderr)
  })

  for (const nested of [false, true]) {
    test(`${nested ? '중첩 호출의 ' : ''}명령은 신호를 받으면 끝난 뒤에 자리를 반납한다`, async () => {
      const marker = join(tmp, 'child-pid')
      const payload = [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`]
      const inner = nested ? [NODE, '--disable-warning=ExperimentalWarning', SCRIPT, '--', ...payload] : payload
      const run = launch(['--exclusive', '--', ...inner], { env: slotEnv() })
      await until(() => existsSync(marker) && readFileSync(marker, 'utf8') !== '', '명령 시작')
      run.child.kill('SIGTERM')
      const r = await run.done
      assert.equal(r.code, 143, r.stderr)
      assert.equal(isAlive(Number(readFileSync(marker, 'utf8'))), false, '명령이 아직 살아 있다')
      assert.deepEqual(entries(), [])
    })
  }
})

describe('신호', () => {
  test('명령을 돌리는 중에 SIGINT 를 받으면 명령을 끝내고 130 으로 끝난다', async () => {
    const marker = join(tmp, 'child-pid')
    const run = launch(['--exclusive', '--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`], { env: slotEnv() })
    await until(() => existsSync(marker) && readFileSync(marker, 'utf8') !== '', '명령 시작')
    run.child.kill('SIGINT')
    const r = await run.done
    assert.equal(r.code, 130, r.stderr)
    assert.equal(isAlive(Number(readFileSync(marker, 'utf8'))), false, '명령이 아직 살아 있다')
    assert.deepEqual(entries(), [])
  })

  test('ps 가 신호로 죽고 heavy-slot 도 TERM 을 받았으면 1 이 아니라 143 이다', { timeout: 30_000 }, async () => {
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    // 터미널의 신호가 그룹 전체에 간 것처럼 부모(heavy-slot)와 자기에게 TERM 을 보낸다
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nkill -TERM $PPID\nkill -TERM $$\n', { mode: 0o755 })
    config(tmp, { wait_idle: ['anything'] })
    const r = await slot(['--', NODE, '-e', ''], { env: slotEnv({ PATH: `${bin}:${process.env.PATH ?? ''}` }) })
    assert.equal(r.code, 143, r.stdout + r.stderr)
    assert.deepEqual(entries(), [])
  })

  // queue.lock 을 먼저 쥐는 도우미. 옛 heavy-slot.py 의 fcntl.flock 과 새 heavy-slot.ts 의 perl 도우미 둘 다로 쥔다
  const holders: Record<string, (lock: string) => string[]> = {
    perl: (lock) => ['perl', '-e', 'use Fcntl qw(:flock); open(my $f, ">>", $ARGV[0]) or die; flock($f, LOCK_EX) or die; $| = 1; print "locked\\n"; <STDIN>;', lock],
    'python3 fcntl': (lock) => ['python3', '-c', 'import fcntl, sys\nf = open(sys.argv[1], "a")\nfcntl.flock(f, fcntl.LOCK_EX)\nprint("locked", flush=True)\nsys.stdin.read()', lock],
  }

  // heavy-slot 의 자식 가운데 perl(잠금 도우미)이 있는지. 있으면 잠금을 기다리는 중이다
  function lockHelperOf(pid: number): boolean {
    const done = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    return done.stdout.split('\n').some((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      return m !== null && Number(m[2]) === pid && m[3].startsWith('perl ')
    })
  }

  async function holdLock(kind: string): Promise<ChildProcess> {
    mkdirSync(slots, { recursive: true })
    const [cmd, ...args] = holders[kind](join(slots, 'queue.lock'))
    const holder = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'inherit'] })
    started.push(holder)
    let out = ''
    holder.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
    await until(() => out.includes('locked'), `${kind} 가 queue.lock 을 쥠`)
    return holder
  }

  for (const kind of Object.keys(holders)) {
    test(`${kind} 가 queue.lock 을 쥐면 등록을 기다리고, 놓으면 명령을 실행한다`, { timeout: 30_000 }, async () => {
      const holder = await holdLock(kind)
      const out = join(tmp, 'ran')
      const run = launch(['--exclusive', '--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(out)}, 'x')`], { env: slotEnv() })
      await until(() => lockHelperOf(run.child.pid as number), '잠금 기다림')
      assert.deepEqual(entries(), [], '잠금을 잡지 않고 등록했다')
      assert.equal(existsSync(out), false)
      holder.stdin?.end()
      const r = await run.done
      assert.equal(r.code, 0, r.stderr)
      assert.equal(existsSync(out), true)
      assert.deepEqual(entries(), [])
    })

    test(`${kind} 가 queue.lock 을 쥔 동안 SIGTERM 을 받으면 기다림을 멈추고 143 으로 끝난다`, { timeout: 30_000 }, async () => {
      const holder = await holdLock(kind)
      const out = join(tmp, 'ran')
      const run = launch(['--exclusive', '--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(out)}, 'x')`], { env: slotEnv() })
      const pid = run.child.pid as number
      await until(() => lockHelperOf(pid), '잠금 기다림')
      run.child.kill('SIGTERM')
      const r = await run.done
      assert.equal(r.code, 143, r.stderr)
      assert.equal(lockHelperOf(pid), false, '잠금 도우미가 남았다')
      assert.equal(existsSync(out), false)
      assert.deepEqual(entries(), [])
      assert.equal(holder.exitCode, null, '잠금을 쥔 쪽이 먼저 끝나 판정을 보지 못했다')
      holder.stdin?.end()
    })
  }
})

describe('wait_idle', () => {
  test('맞는 프로세스가 끝날 때까지 자리를 잡지 않고, 끝나면 명령을 실행한다', async () => {
    const marker = `idle-${randomUUID()}`
    config(tmp, { wait_idle: [marker] })
    const heavyProc = busy(marker)
    const out = join(tmp, 'ran')
    const run = launch(['--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(out)}, String(Date.now()))`], {
      env: slotEnv({ HEAVY_POLL: '0.1' }),
    })
    await until(() => entries().length === 1, '등록')
    await until(() => run.stderr().includes(`waiting for idle`), 'wait_idle 대기')
    const row = JSON.parse(readFileSync(join(slots, entries()[0]), 'utf8')) as { held: boolean }
    assert.equal(row.held, false, '무거운 프로세스가 도는데 자리를 잡았다')
    assert.equal(existsSync(out), false, '무거운 프로세스가 도는데 명령을 실행했다')
    const exited = new Promise<number>((resolve) => heavyProc.once('exit', () => resolve(Date.now())))
    heavyProc.kill('SIGTERM')
    const endedAt = await exited
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, new RegExp(`heavy-slot: waiting for idle: .*${marker}`))
    assert.ok(Number(readFileSync(out, 'utf8')) >= endedAt, '무거운 프로세스가 끝나기 전에 명령을 실행했다')
    assert.deepEqual(entries(), [])
  })

  test('자기 명령줄이 wait_idle 에 맞아도 기다리지 않는다', async () => {
    const marker = `idle-${randomUUID()}`
    config(tmp, { wait_idle: [marker] })
    const r = await slot(['--', NODE, '-e', '', marker], { env: slotEnv({ HEAVY_POLL: '0.1', HEAVY_IDLE_WAIT: '1' }) })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stderr, /waiting for idle/)
  })

  test('다른 heavy-slot 이 자리를 쥐고 돌리는 명령은 기다리지 않는다', async () => {
    const marker = `idle-${randomUUID()}`
    const holderDir = join(tmp, 'holder')
    mkdirSync(holderDir)
    const startedFile = join(tmp, 'holder-started')
    const holder = launch(['--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(startedFile)}, 'x'); setInterval(() => {}, 1000)`, marker], { env: slotEnv(), cwd: holderDir })
    await until(() => existsSync(startedFile), '자리를 쥔 명령 시작')
    config(tmp, { wait_idle: [marker] })
    const r = await slot(['--', NODE, '-e', ''], { env: slotEnv({ HEAVY_POLL: '0.1', HEAVY_IDLE_WAIT: '1' }) })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stderr, /waiting for idle/)
    assert.equal(holder.child.exitCode, null, '자리를 쥔 검사가 먼저 끝나 판정을 보지 못했다')
    holder.child.kill('SIGTERM')
    assert.equal((await holder.done).code, 143)
  })

  test('등록된 heavy-slot 의 조상만 명령줄이 맞아도 기다리지 않는다', { timeout: 30_000 }, async () => {
    const marker = `idle-${randomUUID()}`
    const holderDir = join(tmp, 'holder')
    mkdirSync(holderDir)
    const startedFile = join(tmp, 'holder-started')
    // 표지는 상위 프로세스(heavy-slot 을 띄운 node)의 명령줄에만 있다. heavy-slot 과 그 명령의 명령줄에는 없다
    const inner = [SCRIPT, '--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(startedFile)}, 'x'); setInterval(() => {}, 1000)`]
    const parentCode = `const c = require('node:child_process').spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...${JSON.stringify(inner)}], { stdio: 'inherit' }); process.on('SIGTERM', () => c.kill('SIGTERM')); c.on('exit', (code) => process.exit(code ?? 1))`
    // afterEach 의 SIGKILL 은 안쪽 heavy-slot 에 전해지지 않아 고아가 남는다. 실패해도 TERM 으로 넘겨 끝내도록 여기서 끝낸다
    const parent = spawn(NODE, ['-e', parentCode, marker], { env: slotEnv(), cwd: holderDir, stdio: 'ignore' })
    const exited = new Promise<number | null>((resolve) => parent.once('exit', (code) => resolve(code)))
    try {
      await until(() => existsSync(startedFile), '자리를 쥔 명령 시작')
      config(tmp, { wait_idle: [marker] })
      const r = await slot(['--', NODE, '-e', ''], { env: slotEnv({ HEAVY_POLL: '0.1', HEAVY_IDLE_WAIT: '1' }) })
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.doesNotMatch(r.stderr, /waiting for idle/)
      assert.equal(parent.exitCode, null, '상위 프로세스가 먼저 끝나 판정을 보지 못했다')
    } finally {
      parent.kill('SIGTERM')
      await exited
    }
    assert.equal(await exited, 143)
    await until(() => entries().length === 0, '자리를 쥔 검사의 반납')
  })

  test('HEAVY_IDLE_WAIT 를 넘으면 대기 초과 줄을 내고 등록을 지운 뒤 124 로 끝난다', async () => {
    const marker = `idle-${randomUUID()}`
    config(tmp, { wait_idle: [marker] })
    busy(marker)
    const out = join(tmp, 'ran')
    // 초 자리는 원문(` 1.0`)이 아니라 읽은 값이다
    const r = await slot(['--', NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(out)}, 'x')`], {
      env: slotEnv({ HEAVY_POLL: '0.1', HEAVY_IDLE_WAIT: ' 1.0' }),
    })
    assert.equal(r.code, 124, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^heavy-slot: wait_idle 대기가 1초를 넘었다: .*${marker}$`, 'm'))
    assert.equal(existsSync(out), false)
    assert.deepEqual(entries(), [])
  })

  test('ps 를 읽지 못하면 등록을 지우고 1 로 끝난다', async () => {
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\necho broken >&2\nexit 3\n', { mode: 0o755 })
    config(tmp, { wait_idle: ['anything'] })
    const r = await slot(['--', NODE, '-e', ''], { env: slotEnv({ PATH: `${bin}:${process.env.PATH ?? ''}` }) })
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /프로세스 목록을 읽지 못했다\(ps 종료 코드 3\): broken/)
    assert.deepEqual(entries(), [])
  })
})

describe('기본 대기열 폴더', () => {
  let repo: string
  let child: string

  function git(...args: string[]): string {
    const done = spawnSync('git', args, { env: baseEnv(), encoding: 'utf8' })
    assert.equal(done.status, 0, `git ${args.join(' ')} 실패: ${done.stderr}`)
    return done.stdout.trim()
  }

  function runSlot(extra: Record<string, string> = {}): Promise<Result> {
    return slot(['--exclusive', '--', NODE, '-e', ''], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'open', ...extra }), cwd: child })
  }

  beforeEach(() => {
    repo = join(tmp, 'repo')
    child = join(tmp, 'child')
    git('init', '-q', '-b', 'main', repo)
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init')
    git('-C', repo, 'worktree', 'add', '-q', '-b', 'child', child)
  })

  test('기본은 맥 공용 폴더를 쓰고 저장소에는 아무것도 만들지 않는다', async () => {
    const r = await runSlot()
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(join(machineSlots(), 'queue.lock')))
    assert.equal(existsSync(join(repo, '.orch')), false)
    assert.equal(existsSync(join(child, '.orch')), false)
    assert.equal(git('-C', repo, 'status', '--porcelain'), '')
    assert.equal(git('-C', child, 'status', '--porcelain'), '')
  })

  test('같은 워크트리의 하위 폴더에서는 기다리고 다른 워크트리에서는 자리를 잡는다', async () => {
    const subdir = join(child, 'subdir')
    mkdirSync(subdir)
    const holder = new Queue(slots, 3, { worktree: child })
    await holder.register(false)
    assert.equal(await holder.claim(), true)
    const env = slotEnv({ HEAVY_SLOTS: '3', HEAVY_POLL: '0.1' })
    const args = ['--', NODE, '-e', '']
    const waiting = launch(args, { env, cwd: subdir })
    try {
      await until(() => waiting.stderr().includes('heavy-slot: waiting'), '같은 워크트리의 자리 대기')
      const other = await slot(args, { env, cwd: repo })
      assert.equal(other.code, 0, other.stderr)
      assert.equal(waiting.child.exitCode, null)
    } finally {
      await holder.cleanup()
    }
    const done = await waiting.done
    assert.equal(done.code, 0, done.stderr)
  })

  test('ORCH_DIR 는 기본 대기열 폴더를 바꾸지 않는다', async () => {
    const r = await runSlot({ ORCH_DIR: 'custom-orch' })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(join(machineSlots(), 'queue.lock')))
    assert.equal(existsSync(join(repo, 'custom-orch')), false)
  })

  test('명시한 slot 폴더가 ORCH_DIR 보다 앞선다', async () => {
    const shared = join(tmp, 'shared')
    const r = await runSlot({ ORCH_DIR: 'unused', HEAVY_SLOT_DIR: shared })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(join(shared, 'queue.lock')))
    assert.equal(existsSync(join(repo, 'unused')), false)
  })

  test('옛 orch 설정을 옮기기 전인 저장소도 맥 공용 폴더를 쓴다', async () => {
    mkdirSync(join(repo, '.omc/orch'), { recursive: true })
    writeFileSync(join(repo, '.omc/orch/old.json'), '{}')
    const r = await runSlot()
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(join(machineSlots(), 'queue.lock')))
    assert.equal(existsSync(join(repo, '.orch')), false)
  })
})

describe('맥 상태 방식의 자리 잡기', () => {
  const T = 1_800_000_000_000
  let now = T
  const clock = () => now
  // 살아 있는 pid 하나를 쓰고 alive 를 주입해 가짜 pid 들이 살아 있게 한다
  function queue(pid: number, weight = 1, opts: { worktree?: string; slotMax?: number } = {}): Queue {
    return new Queue(slots, 0, { pid, alive: () => true, now: clock, mode: 'machine', weight, slotMax: opts.slotMax ?? 4, raiseMs: 120_000, worktree: opts.worktree })
  }
  function allowance(): { capacity: number; raisedAt: number } {
    const file = join(slots, 'allowance.state')
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { capacity: 0, raisedAt: 0 }
  }
  beforeEach(() => {
    now = T
  })

  test('닫힘이면 잡지 않고 busy 이며 허용량을 잡힌 무게 합으로 낮춘다', async () => {
    const a = queue(101)
    await a.register(false)
    assert.deepEqual(await a.claimMachine(false), { ok: false, why: 'busy', head: true, stateOnly: true })
    assert.equal(allowance().capacity, 0)
  })

  test('닫힘이면서 안전 상한에도 막혔으면 stateOnly 가 거짓이라 넘기기 시간에 넣지 않는다', async () => {
    const holder = queue(100, 1, { slotMax: 1 })
    const next = queue(101, 1, { slotMax: 1 })
    await holder.register(false)
    await next.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    now = T + 600_000
    assert.deepEqual(await next.claimMachine(false), { ok: false, why: 'busy', head: true, stateOnly: false })
  })

  test('열림이면 맨 앞이 허용량을 늘려 잡고, 2분 안에는 더 늘리지 않으며, 지나면 늘린다', async () => {
    const a = queue(101)
    const b = queue(102)
    await a.register(false)
    await b.register(false)
    assert.deepEqual(await a.claimMachine(true), { ok: true, head: true })
    assert.deepEqual(allowance(), { capacity: 1, raisedAt: T })
    now = T + 60_000
    assert.deepEqual(await b.claimMachine(true), { ok: false, why: 'queue', head: true })
    now = T + 120_000
    assert.deepEqual(await b.claimMachine(true), { ok: true, head: true })
    assert.equal(allowance().capacity, 2)
  })

  test('반납된 자리를 이어받는 것은 2분을 기다리지 않는다', async () => {
    const a = queue(101)
    const b = queue(102)
    await a.register(false)
    await b.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    await a.cleanup()
    assert.equal(allowance().capacity, 1, '기다리는 b 가 있어 허용량을 그대로 둔다')
    assert.equal((await b.claimMachine(true)).ok, true)
  })

  test('기다림 없이 반납한 자리는 2분 동안 남아 다음 검사가 기다리지 않고, 지나면 줄어든다', async () => {
    const a = queue(101)
    await a.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    await a.cleanup()
    assert.deepEqual(allowance(), { capacity: 1, raisedAt: T, warmUntil: T + 120_000 })
    now = T + 30_000
    const b = queue(102)
    await b.register(false)
    assert.deepEqual(await b.claimMachine(true), { ok: true, head: true }, '이어받기는 2분을 기다리지 않는다')
    await b.cleanup()
    now = T + 30_000 + 120_000
    const c = queue(103)
    const d = queue(104)
    await c.register(false)
    await d.register(false)
    assert.equal((await c.claimMachine(true)).ok, true, '기한이 지나도 raisedAt 에서 2분이 지나 늘릴 수 있다')
    assert.deepEqual(await d.claimMachine(true), { ok: false, why: 'queue', head: true }, '남겨 둔 자리는 하나뿐이다')
  })

  test('같은 워크트리 규칙으로만 막힌 앞 검사는 뒤 검사의 늘리기를 막지 않는다', async () => {
    const holder = queue(100, 1, { worktree: '/w/a' })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const same = queue(101, 1, { worktree: '/w/a' })
    const other = queue(102, 1, { worktree: '/w/b' })
    await same.register(false)
    await other.register(false)
    now = T + 120_000
    assert.deepEqual(await same.claimMachine(true), { ok: false, why: 'queue', head: true })
    assert.deepEqual(await other.claimMachine(true), { ok: true, head: true })
  })

  test('30분 넘기기는 닫힌 까닭이 cpu 일 때만 쓴다', () => {
    assert.equal(overrideNow(true, 'cpu'), true)
    assert.equal(overrideNow(true, 'memory'), false)
    assert.equal(overrideNow(false, 'cpu'), false)
  })

  test('1분이 지나기 전에는 진행 줄을 내지 않고, 같은 분은 한 번만 고른다', () => {
    assert.equal(progressMinute(59_000, 0, 60_000), null)
    assert.equal(progressMinute(60_000, 0, 60_000), 1)
    assert.equal(progressMinute(90_000, 1, 60_000), null)
    assert.equal(progressMinute(120_000, 1, 60_000), 2)
    assert.equal(progressMinute(180_000, 0, 60_000), 3, '폴이 늦으면 지난 분을 몰아서 내지 않고 지금 분만 고른다')
    assert.equal(progressMinute(10_000, 0, 0), null)
  })

  test('진행 줄에 기다린 분, 앞에 있는 개수, 이유를 적는다', () => {
    assert.equal(waitProgressLine(2, 1, '맥이 바쁘다(CPU 여유 5%, 메모리 free 50%)'), 'heavy-slot: 2분째 차례를 기다린다(앞 1개, 맥이 바쁘다(CPU 여유 5%, 메모리 free 50%))')
  })

  test('자리를 못 잡으면 진행 줄에 쓸 앞 개수와 이유를 남긴다', async () => {
    const closed = queue(101)
    await closed.register(false)
    assert.equal((await closed.claimMachine(false)).ok, false)
    assert.deepEqual([closed.waitAhead, closed.waitReason], [0, '맥이 바쁘다'])
    await closed.cleanup()

    const holder = queue(201, 1, { slotMax: 1 })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const next = queue(202, 1, { slotMax: 1 })
    await next.register(false)
    now = T + 600_000
    assert.equal((await next.claimMachine(true)).ok, false)
    assert.deepEqual([next.waitAhead, next.waitReason], [0, '자리 한도'])

    const third = queue(203)
    await third.register(false)
    assert.equal((await third.claimMachine(true)).ok, false)
    assert.deepEqual([third.waitAhead, third.waitReason], [1, '앞선 검사'])
  })

  test('같은 워크트리에 막히면 진행 줄의 이유는 같은 워크트리다', async () => {
    const tree = queue(301, 1, { worktree: '/repo' })
    const same = queue(302, 1, { worktree: '/repo' })
    await tree.register(false)
    assert.equal((await tree.claimMachine(true)).ok, true)
    await same.register(false)
    now = T + 600_000
    assert.equal((await same.claimMachine(true)).ok, false)
    assert.equal(same.waitReason, '같은 워크트리')
    assert.equal(same.waitAhead, 0)
  })

  test('앞에 기다리는 무거운 검사를 뒤의 가벼운 검사가 앞지르지 않는다', async () => {
    const holder = queue(100)
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    now = T + 120_000
    const heavy = queue(101, 3)
    const light = queue(102, 1)
    await heavy.register(false)
    await light.register(false)
    now = T + 130_000
    assert.deepEqual(await light.claimMachine(true), { ok: false, why: 'queue', head: false }, '뒤는 허용량을 늘리지 못한다')
    now = T + 240_000
    assert.deepEqual(await heavy.claimMachine(true), { ok: true, head: true })
    assert.equal(allowance().capacity, 4)
  })

  test('안전 상한을 넘지 않고, exclusive 는 혼자 돈다', async () => {
    const a = queue(101, 1, { slotMax: 1 })
    const b = queue(102, 1, { slotMax: 1 })
    await a.register(false)
    await b.register(false)
    assert.equal((await a.claimMachine(true)).ok, true)
    now = T + 600_000
    assert.deepEqual(await b.claimMachine(true), { ok: false, why: 'queue', head: true })
    await a.cleanup()
    await b.cleanup()
    const c = queue(103)
    const d = queue(104)
    await c.register(true)
    await d.register(false)
    now = T + 900_000
    assert.equal((await c.claimMachine(true)).ok, true)
    assert.deepEqual(await d.claimMachine(true), { ok: false, why: 'queue', head: true })
  })

  test('override 면 닫힘이어도 잡는다', async () => {
    const a = queue(101)
    await a.register(false)
    assert.equal((await a.claimMachine(false, true)).ok, true)
  })

  test('weightOf 는 맞는 무게 가운데 가장 큰 값이고 안전 상한으로 줄이며 경고한다', () => {
    const heavy = compileHeavy({ weights: { gradlew: 2, playwright: 3 } })
    assert.deepEqual(weightOf(['sh', '-c', './gradlew test && playwright test'], heavy, 4), { weight: 3 })
    assert.deepEqual(weightOf(['true'], heavy, 4), { weight: 1 })
    const capped = weightOf(['playwright'], heavy, 2)
    assert.equal(capped.weight, 2)
    assert.match(capped.warning ?? '', /무게 3 가 안전 상한 2 보다 커서 2 로 센다/)
    assert.throws(() => compileHeavy({ weights: ['gradlew'] }), /heavy\.weights 는 정규식에서 양의 정수로 가는 객체/)
    assert.throws(() => compileHeavy({ weights: { gradlew: 0 } }), /양의 안전한 정수/)
  })
})

describe('맥 상태 방식의 실행', () => {
  function gitRepo(name: string): string {
    const dir = join(tmp, name)
    const done = spawnSync('git', ['init', '-q', '-b', 'main', dir], { env: baseEnv(), encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    return dir
  }

  test('두 저장소가 같은 맥 공용 폴더에 줄을 서고 안전 상한 1 이면 하나씩 돈다', async () => {
    machineConfig({ slot_max: 1 })
    const env = baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'open', HEAVY_POLL: '0.1', HEAVY_RAISE_SEC: '0' })
    const marker = join(tmp, 'running')
    const body = `mkdir ${JSON.stringify(marker)} || exit 9; sleep 1; rmdir ${JSON.stringify(marker)}`
    const one = launch(['--', 'sh', '-c', body], { env, cwd: gitRepo('a') })
    const two = launch(['--', 'sh', '-c', body], { env, cwd: gitRepo('b') })
    await until(() => entries(machineSlots()).length === 2 || one.child.exitCode !== null, '두 등록')
    const [r1, r2] = await Promise.all([one.done, two.done])
    assert.equal(r1.code, 0, r1.stderr)
    assert.equal(r2.code, 0, r2.stderr)
  })

  test('맥에서 돈 실행 한 번은 그 저장소의 local-checks.jsonl 에 실행 시간과 종료 코드 한 줄을 남기고 중첩 실행은 남기지 않는다', async () => {
    machineConfig({ slot_max: 1 })
    const repo = gitRepo('checks')
    // orch 를 쓰는 저장소만 기록한다. state 폴더가 없으면 만들지 않는다(기본 대기열 폴더 테스트)
    mkdirSync(join(repo, '.orch', 'state'), { recursive: true })
    const env = baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'open', HEAVY_POLL: '0.1', HEAVY_RAISE_SEC: '0' })
    const done = await launch(['--', 'sh', '-c', 'exit 3'], { env, cwd: repo }).done
    assert.equal(done.code, 3, done.stderr)
    const file = join(repo, '.orch', 'state', 'local-checks.jsonl')
    const rows = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].code, 3)
    assert.equal(rows[0].branch, 'main')
    assert.equal(rows[0].worktree, realpathSync(repo))
    assert.ok(rows[0].ran_sec >= 0 && rows[0].waited_sec >= 0)
    const nested = await launch(['--', 'sh', '-c', 'exit 0'], { env: baseEnv({ MEM_GATE: gate, HEAVY_SLOT_HELD: 'parent' }), cwd: repo }).done
    assert.equal(nested.code, 0, nested.stderr)
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1)
  })

  test('CPU 로 닫혀 차례를 기다리는 동안 1분마다 앞 개수와 이유를 다시 알린다', async () => {
    const run = launch(['--', 'true'], {
      env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'cpu', HEAVY_POLL: '0.05', HEAVY_PROGRESS_SEC: '0.4', HEAVY_STATE_WAIT: '30' }),
    })
    const line = (minute: number) => `${minute}분째 차례를 기다린다(앞 0개, 맥이 바쁘다(CPU 여유 5%, 메모리 free 50%))`
    try {
      await until(() => run.stderr().includes(line(1)), '1분째 진행 줄')
      await until(() => run.stderr().includes(line(2)), '2분째 진행 줄')
      assert.equal(
        run
          .stderr()
          .split('\n')
          .filter((row) => row.includes(line(1))).length,
        1,
      )
      assert.match(run.stderr(), /heavy-slot: 맥이 바쁘다\(CPU 여유 5%, 메모리 free 50%\)/)
    } finally {
      run.child.kill('SIGTERM')
    }
    const done = await run.done
    assert.equal(done.code, 143)
  })

  test('자리가 꽉 차 차례를 기다리는 동안 자리 한도라고 다시 알린다', async () => {
    machineConfig({ slot_max: 1 })
    const holder = new Queue(machineSlots(), 0, { pid: process.pid, alive: () => true, mode: 'machine', weight: 1, slotMax: 1 })
    await holder.register(false)
    assert.equal((await holder.claimMachine(true)).ok, true)
    const run = launch(['--', 'true'], {
      env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'open', HEAVY_POLL: '0.05', HEAVY_PROGRESS_SEC: '0.4', HEAVY_RAISE_SEC: '600' }),
      cwd: gitRepo('queued'),
    })
    let done: Result | undefined
    try {
      await until(() => run.stderr().includes('1분째 차례를 기다린다(앞 0개, 자리 한도)'), '자리 한도 진행 줄')
      assert.match(run.stderr(), /heavy-slot: waiting/)
    } finally {
      // 자식이 끝난 뒤에 자리를 비운다. 먼저 비우면 자식이 들어가 0 으로 끝난다
      run.child.kill('SIGTERM')
      done = await run.done
      await holder.cleanup()
    }
    assert.equal(done?.code, 143)
  })

  test('CPU 로 닫혔으면 30분 넘기기 뒤 돌고, 메모리로 닫혔으면 넘기지 않는다', async () => {
    const cpu = await slot(['--', 'true'], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'cpu', HEAVY_POLL: '0.1', HEAVY_STATE_WAIT: '0.3' }) })
    assert.equal(cpu.code, 0, cpu.stderr)
    assert.match(cpu.stderr, /heavy-slot: 맥이 바쁘다\(CPU 여유 5%, 메모리 free 50%\)/)
    assert.match(cpu.stderr, /맥 상태 대기가 0분을 넘어 CPU 기준을 넘긴다/)
    const mem = launch(['--', 'true'], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'memory', HEAVY_POLL: '0.1', HEAVY_STATE_WAIT: '0.3' }) })
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.equal(mem.child.exitCode, null, '메모리로 닫힌 동안은 기다린다')
    mem.child.kill('SIGTERM')
    const done = await mem.done
    assert.equal(done.code, 143)
    assert.doesNotMatch(done.stderr, /CPU 기준을 넘긴다/)
    assert.deepEqual(entries(machineSlots()), [])
  })

  test('맥 공용 폴더에서 준 자리 수는 경고하고 쓰지 않는다', async () => {
    const r = await slot(['--', 'true'], { env: baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'open', HEAVY_SLOTS: '2' }) })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /맥 공용 대기열은 자리 수를 맥 상태와 안전 상한으로 정한다\. HEAVY_SLOTS 값 2 은 쓰지 않는다/)
  })

  test('heavy.weights 에 맞는 명령은 등록에 무게를 적는다', async () => {
    config(tmp, { weights: { sleep: 2 } })
    const env = baseEnv({ MEM_GATE: gate, ORCH_CAPACITY_FORCE: 'open' })
    const run = launch(['--', 'sleep', '1'], { env })
    await until(() => entries(machineSlots()).length === 1, '등록')
    const row = JSON.parse(readFileSync(join(machineSlots(), entries(machineSlots())[0]), 'utf8'))
    assert.equal(row.weight, 2)
    const r = await run.done
    assert.equal(r.code, 0, r.stderr)
    config(tmp, { weights: { sleep: 0 } })
    const bad = await slot(['--', 'true'], { env })
    assert.equal(bad.code, 2)
  })
})

describe('낮은 등급과 부른 쪽 감시', () => {
  function pidIn(file: string): number {
    return Number(readFileSync(file, 'utf8').trim())
  }
  const holdCommand = (pidFile: string, extra = '') => ['--', 'sh', '-c', `${extra}echo $$ > ${JSON.stringify(pidFile)}; exec sleep 30`]

  test('launchArgv 는 darwin 이고 taskpolicy 가 있을 때만 앞에 붙인다', () => {
    assert.deepEqual(launchArgv(['make'], 'darwin', '/usr/sbin/taskpolicy'), ['/usr/sbin/taskpolicy', ...QOS_ARGS, 'make'])
    assert.deepEqual(QOS_ARGS, ['-c', 'utility'])
    assert.deepEqual(launchArgv(['make'], 'linux', '/usr/sbin/taskpolicy'), ['make'])
    assert.deepEqual(launchArgv(['make'], 'darwin', null), ['make'])
  })

  test('launchArgv 는 linux 이고 nice 가 있으면 nice -n 10 을 앞에 붙인다', () => {
    assert.deepEqual(launchArgv(['make'], 'linux', null, '/usr/bin/nice'), ['/usr/bin/nice', '-n', '10', 'make'])
    assert.deepEqual(launchArgv(['make'], 'linux', null, null), ['make'], 'nice 가 없으면 그대로 돌린다')
    assert.deepEqual(launchArgv(['make'], 'darwin', '/usr/sbin/taskpolicy', '/usr/bin/nice'), ['/usr/sbin/taskpolicy', ...QOS_ARGS, 'make'], 'macOS 는 지금처럼 taskpolicy 다')
  })

  test('findWatched 는 가장 가까운 에이전트 조상, 없으면 orch 진입점의 부모를 고른다', () => {
    const rows = (agent: string) => [
      { pid: 10, ppid: 9, command: 'node heavy-slot.ts -- make' },
      { pid: 9, ppid: 8, command: 'node /x/skills/orch/bin/orch.ts slot heavy -- make' },
      { pid: 8, ppid: 7, command: '/bin/zsh -c orch slot heavy -- make' },
      { pid: 7, ppid: 1, command: agent },
    ]
    assert.deepEqual(findWatched(rows('claude --plugin-dir x'), 10), { pid: 7, label: 'claude' })
    assert.deepEqual(findWatched(rows('/usr/local/bin/codex exec'), 10), { pid: 7, label: 'codex' })
    assert.deepEqual(findWatched(rows('node /opt/lib/node_modules/@anthropic-ai/claude-code/cli.js'), 10), { pid: 7, label: 'claude' })
    assert.deepEqual(findWatched(rows('node --max-old-space-size=4096 /opt/lib/node_modules/@anthropic-ai/claude-code/cli.js'), 10), { pid: 7, label: 'claude' })
    assert.deepEqual(findWatched(rows('/sbin/launchd-child'), 10), { pid: 8, label: 'orch 를 부른 프로세스' })
    assert.equal(findWatched([{ pid: 10, ppid: 1, command: 'node heavy-slot.ts' }], 10), null)
  })

  test('heavy-slot 이 KILL 로 죽어도 지킴이가 명령을 끝낸다', async () => {
    const pidFile = join(tmp, 'cmd.pid')
    const run = launch(holdCommand(pidFile), { env: slotEnv({ ORCH_KILL_GRACE_SEC: '1' }) })
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', '명령 시작')
    const cmd = pidIn(pidFile)
    run.child.kill('SIGKILL')
    await until(() => !isAlive(cmd), '명령이 끝남', 5000)
  })

  test('TERM 을 무시하는 명령도 유예 뒤 KILL 로 끝낸다', async () => {
    const pidFile = join(tmp, 'cmd.pid')
    const run = launch(holdCommand(pidFile, "trap '' TERM; "), { env: slotEnv({ ORCH_KILL_GRACE_SEC: '1' }) })
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', '명령 시작')
    const cmd = pidIn(pidFile)
    run.child.kill('SIGKILL')
    await until(() => !isAlive(cmd), '명령이 끝남', 6000)
  })

  test('HUP 을 받으면 명령을 끝내고 129 로 끝나며 등록을 지운다', async () => {
    const pidFile = join(tmp, 'cmd.pid')
    const run = launch(holdCommand(pidFile), { env: slotEnv({ ORCH_KILL_GRACE_SEC: '1' }) })
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', '명령 시작')
    const cmd = pidIn(pidFile)
    run.child.kill('SIGHUP')
    const done = await run.done
    assert.equal(done.code, 129, done.stderr)
    await until(() => !isAlive(cmd), '명령이 끝남', 5000)
    assert.deepEqual(entries(), [])
  })

  test('부른 에이전트가 사라지면 명령을 끝내고 129 로 끝난다', { timeout: 30_000 }, async () => {
    const pidFile = join(tmp, 'cmd.pid')
    const outFile = join(tmp, 'slot.out')
    const inner = [NODE, '--disable-warning=ExperimentalWarning', SCRIPT, ...holdCommand(pidFile)].map((word) => `'${word.replace(/'/g, `'\\''`)}'`).join(' ')
    // 명령줄 첫 낱말이 claude 인 가짜 에이전트. 그 아래에서 heavy-slot 을 바로 띄운다
    const agent = spawn('bash', ['-c', `exec -a claude bash -c ${JSON.stringify(`${inner} >${JSON.stringify(outFile)} 2>&1; echo $? >> ${JSON.stringify(outFile)}`)}`], {
      env: slotEnv({ HEAVY_POLL: '0.2', ORCH_KILL_GRACE_SEC: '1' }),
      cwd: tmp,
      stdio: 'ignore',
      detached: true,
    })
    started.push(agent)
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', '명령 시작', 15_000)
    const cmd = pidIn(pidFile)
    process.kill(agent.pid as number, 'SIGKILL')
    await until(() => !isAlive(cmd), '명령이 끝남', 8000)
    await until(() => entries().length === 0, '등록이 지워짐', 5000)
  })
})

describe('자리 보유 상한', () => {
  let dir: string
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'heavy-hold-')))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function entry(pid: number, row: Record<string, unknown>): void {
    writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, ticket: 1, exclusive: false, slots: 3, ...row }))
  }

  test('상한을 넘겨 자리를 쥔 살아 있는 등록만 오래 쥔 차례로 낸다', () => {
    const now = 10_000_000
    entry(11, { held: true, held_at: now - 3_600_000, command: 'pnpm build' })
    entry(12, { held: true, held_at: now - 7_200_000, command: 'pnpm ci' })
    // 상한 안, 기다리는 중, 잡은 시각이 없는 옛 등록, 죽은 pid, 깨진 파일은 내지 않는다
    entry(13, { held: true, held_at: now - 60_000, command: 'short' })
    entry(14, { held: false })
    entry(15, { held: true })
    entry(16, { held: true, held_at: now - 7_200_000, command: 'dead' })
    writeFileSync(join(dir, '17.json'), '{')
    writeFileSync(join(dir, 'queue.lock'), '')
    const found = overHeld(dir, 1800, now, (pid) => pid !== 16)
    assert.deepEqual(found, [
      { pid: 12, heldAt: now - 7_200_000, command: 'pnpm ci' },
      { pid: 11, heldAt: now - 3_600_000, command: 'pnpm build' },
    ])
  })

  test('상한과 같은 시간만 쥐었으면 넘긴 것이 아니고, 폴더가 없으면 빈 목록이다', () => {
    entry(11, { held: true, held_at: 0, command: 'x' })
    assert.deepEqual(
      overHeld(dir, 1800, 1_800_000, () => true),
      [],
    )
    assert.deepEqual(
      overHeld(join(dir, 'missing'), 1800, 1_800_000, () => true),
      [],
    )
  })

  test('worktrees 를 주면 그 워크트리의 등록만 낸다', () => {
    const now = 10_000_000
    writeFileSync(join(dir, '101.json'), JSON.stringify({ pid: 101, held: true, held_at: 0, command: 'a', worktree: '/repo/a' }))
    writeFileSync(join(dir, '102.json'), JSON.stringify({ pid: 102, held: true, held_at: 0, command: 'b', worktree: '/other/b' }))
    const got = overHeld(dir, 60, now, () => true, new Set(['/repo/a']))
    assert.deepEqual(
      got.map((h) => h.pid),
      [101],
    )
  })

  test('HEAVY_HOLD_MAX 가 양수가 아니면 기본 30분이다', () => {
    const saved = process.env.HEAVY_HOLD_MAX
    try {
      process.env.HEAVY_HOLD_MAX = '600'
      assert.equal(holdMaxSec(), 600)
      for (const bad of ['0', '-5', 'abc', '']) {
        process.env.HEAVY_HOLD_MAX = bad
        assert.equal(holdMaxSec(), DEFAULT_HOLD_MAX_SEC)
      }
      assert.equal(DEFAULT_HOLD_MAX_SEC, 1800)
    } finally {
      if (saved === undefined) delete process.env.HEAVY_HOLD_MAX
      else process.env.HEAVY_HOLD_MAX = saved
    }
  })
})
