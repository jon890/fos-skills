// 머신 설정(lib/machine/machine-config.ts)과 `orch config --machine` 을 실제 진입점과 임시 파일로 확인한다.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { machineProblems } from '../../core/machine-config.ts'
import { distributeSettings, loadMachineConfig, unattended, workerMax } from './machine-config.ts'

const root = fileURLToPath(new URL('../../../../..', import.meta.url))
const entry = join(root, 'skills/orch/bin/orch.ts')
let dir: string, repo: string, file: string, env: NodeJS.ProcessEnv
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'machine-config-')))
  repo = join(dir, 'repo')
  mkdirSync(repo)
  file = join(dir, 'conf', 'config.json')
  env = {
    ...process.env,
    ORCH_SCRIPTS_DIR: join(root, 'skills/orch/scripts'),
    ORCH_MACHINE_CONFIG: file,
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    ORCA: join(dir, 'no-orca'),
    GIT_CEILING_DIRECTORIES: dir,
  }
  for (const key of ['ORCH_DIR', 'ORCH_CONTEXT', 'ORCH_ENTRY_HOP', 'ORCH_OUTPUT', 'GH_HOST']) delete env[key]
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const run = (args: string[]) => spawnSync(process.execPath, [entry, 'config', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 15000 })

test('--machine set 과 get 은 머신 설정 파일을 쓰고 읽고, 저장소 설정은 만들지 않는다', () => {
  const set = run(['set', 'capacity.slot_max', '2', '--machine'])
  assert.equal(set.status, 0, set.stderr)
  assert.match(set.stdout, /^CONFIG-SET capacity\.slot_max 2 \(이전: 없음\)$/m)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { capacity: { slot_max: 2 } })
  assert.equal(existsSync(join(repo, '.orch')), false)
  const get = run(['get', 'capacity.slot_max', '--machine'])
  assert.equal(get.status, 0, get.stderr)
  assert.equal(get.stdout.trim(), '2')
  const unset = run(['unset', 'capacity.slot_max', '--machine'])
  assert.equal(unset.status, 0, unset.stderr)
  assert.match(unset.stdout, /CONFIG-UNSET capacity\.slot_max \(이전: 2\)/)
})

test('--machine 은 양의 정수가 아닌 값과 모르는 키를 거절하고 파일을 바꾸지 않는다', () => {
  for (const [args, reason] of [
    [['set', 'capacity.slot_max', '0', '--machine'], /양의 정수/],
    [['set', 'capacity.worker_max', 'many', '--machine'], /양의 정수/],
    [['set', 'capacity.nope', '1', '--machine'], /모르는 키: capacity\.nope/],
    [['set', 'heavy.slots', '1', '--machine'], /모르는 키: heavy\.slots/],
  ] as const) {
    const result = run([...args])
    assert.equal(result.status, 1, `${args.join(' ')}\n${result.stderr}`)
    assert.match(result.stderr, reason)
    assert.equal(existsSync(file), false)
  }
})

test('--machine 과 --repo 를 함께 주면 사용법 오류다', () => {
  const result = run(['show', '--machine', '--repo', repo])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--machine 과 --repo 는 함께 쓰지 않는다/)
})

test('git 저장소 안에서 진입점을 거친 --machine 의 get, set, unset, show 는 진입점이 붙인 --repo 를 무시한다', () => {
  // 진입점은 작업 폴더가 git 저장소면 문맥으로 --repo 를 붙인다. 사람이 주지 않은 그 값 때문에 --machine 을 거절하면 안 된다
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0)
  const set = run(['set', 'capacity.slot_max', '3', '--machine'])
  assert.equal(set.status, 0, set.stderr)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { capacity: { slot_max: 3 } })
  const get = run(['get', 'capacity.slot_max', '--machine'])
  assert.equal(get.status, 0, get.stderr)
  assert.equal(get.stdout.trim(), '3')
  const show = run(['show', '--machine'])
  assert.equal(show.status, 0, show.stderr)
  assert.deepEqual(JSON.parse(show.stdout), { capacity: { slot_max: 3 } })
  const unset = run(['unset', 'capacity.slot_max', '--machine'])
  assert.equal(unset.status, 0, unset.stderr)
  assert.match(unset.stdout, /CONFIG-UNSET capacity\.slot_max \(이전: 3\)/)
  assert.equal(existsSync(join(repo, '.orch')), false)
})

test('git 저장소 안에서도 사람이 --repo 를 직접 주면 --machine 과 함께 쓸 수 없다', () => {
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0)
  const result = run(['show', '--machine', '--repo', repo])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--machine 과 --repo 는 함께 쓰지 않는다/)
})

test('loadMachineConfig 는 없는 파일을 빈 설정으로, 틀린 값을 오류로 본다', () => {
  assert.deepEqual(loadMachineConfig(file), {})
  mkdirSync(join(dir, 'conf'), { recursive: true })
  writeFileSync(file, JSON.stringify({ capacity: { slot_max: -1 } }))
  assert.throws(() => loadMachineConfig(file), /capacity\.slot_max: 양의 정수여야 한다/)
  assert.deepEqual(machineProblems({ other: {} }), ['other: 모르는 절이다. capacity, distribute, machine 중 하나다'])
})

test('머신 설정의 distribute 절이 틀려도 worker 상한은 그대로 읽고, 분배 설정을 읽는 쪽만 오류를 받는다', (t) => {
  mkdirSync(join(dir, 'conf'), { recursive: true })
  writeFileSync(file, JSON.stringify({ capacity: { worker_max: 5 }, distribute: { instances: 'env-b' } }))
  const saved = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = file
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = saved
  })
  assert.equal(workerMax(), 5)
  assert.throws(() => distributeSettings(), /distribute\.instances: 배열이어야 한다/)
  assert.throws(() => loadMachineConfig(file), /distribute\.instances/, '파일 전체 검사(orch config --machine)는 지금처럼 알린다')
  writeFileSync(file, JSON.stringify({ capacity: { worker_max: 5 }, distribute: { instances: [{ id: 'env-b' }], wait_min: 3 } }))
  assert.deepEqual(distributeSettings(), { instances: [{ id: 'env-b', max: 2 }], waitMin: 3 })
})

test('--machine set 은 distribute 절의 인스턴스 목록을 JSON 으로 받고 틀린 값은 거절한다', () => {
  const set = run(['set', 'distribute.instances', '[{"id":"env-b","max":1}]', '--json', '--machine'])
  assert.equal(set.status, 0, set.stderr)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { distribute: { instances: [{ id: 'env-b', max: 1 }] } })
  const wait = run(['set', 'distribute.wait_min', '15', '--machine'])
  assert.equal(wait.status, 0, wait.stderr)
  const bad = run(['set', 'distribute.instances', '[{"id":"env-b","max":0}]', '--json', '--machine'])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /distribute\.instances\[0\]\.max: 양의 정수여야 한다/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).distribute, { instances: [{ id: 'env-b', max: 1 }], wait_min: 15 })
})

test('사람 없는 인스턴스로 적은 머신은 worker 상한 기본값이 3 이고, 설정에 적은 값이 있으면 그 값을 쓴다', (t) => {
  mkdirSync(join(dir, 'conf'), { recursive: true })
  const saved = process.env.ORCH_MACHINE_CONFIG
  process.env.ORCH_MACHINE_CONFIG = file
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = saved
  })
  writeFileSync(file, JSON.stringify({}))
  assert.equal(unattended(), false)
  assert.equal(workerMax(), 10, '기본은 사람이 있는 맥이다')
  writeFileSync(file, JSON.stringify({ machine: { unattended: true } }))
  assert.equal(unattended(), true)
  assert.equal(workerMax(), 3)
  writeFileSync(file, JSON.stringify({ machine: { unattended: true }, capacity: { worker_max: 6 } }))
  assert.equal(workerMax(), 6)
  writeFileSync(file, JSON.stringify({ machine: { unattended: 'yes' }, capacity: { worker_max: 6 } }))
  assert.equal(unattended(), false, 'machine 절이 틀리면 그 절만 쓰지 않는다')
  assert.equal(workerMax(), 6, 'machine 절이 틀려도 capacity 는 그대로 읽는다')
  assert.deepEqual(machineProblems({ machine: { unattended: 'yes', other: 1 } }), ['machine.unattended: true 나 false 여야 한다', 'machine.other: 모르는 키다. unattended 중 하나다'])
})

test('--machine set 은 machine.unattended 를 참, 거짓으로 받고 다른 값은 거절한다', () => {
  const set = run(['set', 'machine.unattended', 'true', '--machine'])
  assert.equal(set.status, 0, set.stderr)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).machine.unattended, true)
  const bad = run(['set', 'machine.unattended', 'maybe', '--machine'])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /machine\.unattended: true 나 false 여야 한다/)
})
