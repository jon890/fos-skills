import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tempDir } from '../../../../../modules/testkit/temp.ts'
import { LIMIT_CHECK_MS, LIMIT_CHECK_TTL_MS, addLimitedDispatch, clearLimitCheck, limitedDispatches, notifyLimitChecks, recordWorkerLimited, workerLimitedAt } from './worker-limited.ts'

test('머신 한도 시각은 더 늦은 값만 저장하고 여러 프로세스가 함께 써도 되돌아가지 않는다', async (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir('worker-limited-', t), 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  assert.equal(workerLimitedAt(), null)
  recordWorkerLimited(100)
  recordWorkerLimited(90)
  assert.equal(workerLimitedAt(), 100)
  const module = new URL('./worker-limited.ts', import.meta.url).href
  await Promise.all(
    [200, 500, 300, 400].map(
      (at) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', `import {recordWorkerLimited} from ${JSON.stringify(module)}; for(let i=0;i<10;i++) recordWorkerLimited(${at}+i);`], {
            env: process.env,
            stdio: 'pipe',
          })
          let stderr = ''
          child.stderr.on('data', (value) => {
            stderr += value
          })
          child.once('error', reject)
          child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr))))
        }),
    ),
  )
  assert.equal(workerLimitedAt(), 509)
})

test('한 시간 전에는 알리지 않고 성공한 주기는 재시작 뒤에도 중복 없이 알린다', async (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir('limit-check-', t), 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: 'A', provider: 'claude' })
  recordWorkerLimited(101, { run: 'B', provider: 'codex' })
  const sent: string[] = []
  const notify = (check: { provider: string }) => {
    sent.push(check.provider)
  }
  notifyLimitChecks(['A'], 100 + LIMIT_CHECK_MS - 1, notify)
  assert.deepEqual(sent, [])
  notifyLimitChecks(['A'], 100 + LIMIT_CHECK_MS, notify)
  assert.deepEqual(sent, ['claude'])
  const module = new URL('./worker-limited.ts', import.meta.url).href
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', `import {notifyLimitChecks} from ${JSON.stringify(module)}; notifyLimitChecks(['A'], ${100 + LIMIT_CHECK_MS}, () => process.exit(9));`],
      { env: process.env, stdio: 'pipe' },
    )
    child.once('error', reject)
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('재시작 뒤 같은 주기 알림을 보냈다'))))
  })
  notifyLimitChecks(['A'], 100 + 2 * LIMIT_CHECK_MS, notify)
  assert.deepEqual(sent, ['claude', 'claude'])
  assert.equal(
    notifyLimitChecks(['B'], 101 + LIMIT_CHECK_MS, () => {
      throw new Error('전송 실패')
    }).length,
    1,
  )
  notifyLimitChecks(['B'], 101 + LIMIT_CHECK_MS, notify)
  assert.deepEqual(sent, ['claude', 'claude', 'codex'])
  recordWorkerLimited(200 + 2 * LIMIT_CHECK_MS, { run: 'A', provider: 'claude' })
  notifyLimitChecks(['A'], 200 + 3 * LIMIT_CHECK_MS - 1, notify)
  assert.equal(sent.length, 3)
  notifyLimitChecks(['A'], 200 + 3 * LIMIT_CHECK_MS, notify)
  assert.equal(sent.length, 4)
})

test('서로 다른 루프 프로세스도 같은 Run·제공자의 확인 알림을 한 번만 보낸다', async (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  const root = tempDir('limit-check-peer-', t)
  process.env.ORCH_MACHINE_DIR = join(root, 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: 'A', provider: 'claude' })
  recordWorkerLimited(100, { run: 'A', provider: 'codex' })
  const module = new URL('./worker-limited.ts', import.meta.url).href
  const output = join(root, 'sent')
  const code = `import {notifyLimitChecks} from ${JSON.stringify(module)}; import {appendFileSync} from 'node:fs'; notifyLimitChecks(['A'], ${100 + LIMIT_CHECK_MS}, check => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); appendFileSync(${JSON.stringify(output)}, check.provider + '\\n'); });`
  await Promise.all(
    [1, 2].map(
      () =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: process.env, stdio: 'pipe' })
          let stderr = ''
          child.stderr.on('data', (value) => {
            stderr += value
          })
          child.once('error', reject)
          child.once('exit', (value) => (value === 0 ? resolve() : reject(new Error(stderr))))
        }),
    ),
  )
  assert.deepEqual(readFileSync(output, 'utf8').trim().split('\n').sort(), ['claude', 'codex'])
})

test('24시간 뒤에는 Run 등록 여부와 무관하게 정리하고 명시 해제는 지정한 제공자만 끝낸다', (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  const root = tempDir('limit-check-clear-', t)
  process.env.ORCH_MACHINE_DIR = join(root, 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: 'A', provider: 'claude' })
  recordWorkerLimited(100, { run: 'B', provider: 'claude' })
  recordWorkerLimited(100, { run: 'A', provider: 'codex' })
  const command = new URL('../../worker/limit-clear.ts', import.meta.url)
  const cleared = spawnSync(process.execPath, [fileURLToPath(command), 'claude', '--run', 'A'], { env: process.env, encoding: 'utf8' })
  assert.equal(cleared.status, 0, cleared.stderr)
  assert.match(cleared.stdout, /LIMIT-CLEARED claude/)
  assert.equal(spawnSync(process.execPath, [fileURLToPath(command)], { env: process.env }).status, 2)
  const help = spawnSync(process.execPath, [fileURLToPath(command), '--help'], { env: process.env, encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /사용법: orch worker limit-clear/)
  clearLimitCheck('A', 'claude')
  const sent: string[] = []
  notifyLimitChecks(['A'], 100 + LIMIT_CHECK_MS, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ['codex'])
  assert.equal(workerLimitedAt(), 100)
  notifyLimitChecks(['A'], 100 + LIMIT_CHECK_TTL_MS, (check) => sent.push(check.provider))
  notifyLimitChecks(['A', 'B'], 100 + LIMIT_CHECK_TTL_MS + LIMIT_CHECK_MS, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ['codex'])
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'machine/worker-limited.json'), 'utf8')).checks, {})
})

test('전송 중에도 새 한도를 기록할 수 있고 옛 전송이 새 기록을 덮지 않는다', (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir('limit-check-inflight-', t), 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: 'A', provider: 'claude' })
  const sent: string[] = []
  const now = 100 + LIMIT_CHECK_MS
  notifyLimitChecks(['A'], now, (check) => {
    assert.deepEqual(
      notifyLimitChecks(['A'], now, () => assert.fail('전송 중 중복')),
      [],
    )
    recordWorkerLimited(now + 1, { run: 'A', provider: 'claude' })
    sent.push(check.provider)
  })
  notifyLimitChecks(['A'], now + LIMIT_CHECK_MS, () => assert.fail('새 한도 시각 전'))
  notifyLimitChecks(['A'], now + LIMIT_CHECK_MS + 1, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ['claude', 'claude'])
})

test('전송 중 프로세스가 끝나 남은 예약은 3분 뒤 다시 시도한다', (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir('limit-check-crash-', t), 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: 'A', provider: 'claude' })
  const module = new URL('./worker-limited.ts', import.meta.url).href
  const now = 100 + LIMIT_CHECK_MS
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import {notifyLimitChecks} from ${JSON.stringify(module)}; notifyLimitChecks(['A'], ${now}, () => process.exit(0));`], {
    env: process.env,
  })
  assert.equal(child.status, 0)
  notifyLimitChecks(['A'], now + 180_000 - 1, () => assert.fail('전송 예약 기한 전'))
  let count = 0
  notifyLimitChecks(['A'], now + 180_000, () => {
    count++
  })
  assert.equal(count, 1)
})

test('옛 at 파일에 checks를 추가해도 at 읽기가 유지되고 같은 시각은 성공 기록을 보존한다', (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  const root = tempDir('limit-check-legacy-', t)
  process.env.ORCH_MACHINE_DIR = join(root, 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  mkdirSync(process.env.ORCH_MACHINE_DIR)
  const file = join(process.env.ORCH_MACHINE_DIR, 'worker-limited.json')
  writeFileSync(file, JSON.stringify({ at: 100 }))
  assert.equal(workerLimitedAt(), 100)
  notifyLimitChecks(['A'], LIMIT_CHECK_MS, () => assert.fail('옛 기록에서 제공자 추측'))
  recordWorkerLimited(101, { run: 'A', provider: 'claude' })
  notifyLimitChecks(['A'], 101 + LIMIT_CHECK_MS, () => {})
  recordWorkerLimited(101, { run: 'A', provider: 'claude' })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).checks['["A","claude"]'].checkedAt, 101 + LIMIT_CHECK_MS)
  recordWorkerLimited(102 + LIMIT_CHECK_MS, { run: 'A', provider: 'claude' })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).checks['["A","claude"]'].checkedAt, undefined)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).at, 102 + LIMIT_CHECK_MS)
})

test('한도 dispatch 는 같은 제공자 기록에 모이고 확인 기록을 지우지 않으며 해제나 만료로 빠진다', (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir('limit-dispatch-', t), 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: 'A', provider: 'claude', dispatch: 'd1' })
  notifyLimitChecks(['A'], 100 + LIMIT_CHECK_MS, () => {})
  // 같은 시각의 두 번째 dispatch 는 확인 주기를 다시 시작하지 않는다
  recordWorkerLimited(100, { run: 'A', provider: 'claude', dispatch: 'd2' })
  recordWorkerLimited(100, { run: 'A', provider: 'codex', dispatch: 'd3' })
  recordWorkerLimited(100, { run: 'B', provider: 'claude', dispatch: 'd4' })
  assert.deepEqual([...limitedDispatches('A', 100)].sort(), ['d1', 'd2', 'd3'])
  const sent: string[] = []
  notifyLimitChecks(['A'], 100 + LIMIT_CHECK_MS + 1, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ['codex'])
  // 새 한도는 확인 주기를 다시 시작하되 앞서 걸린 dispatch 를 잃지 않는다
  recordWorkerLimited(200, { run: 'A', provider: 'claude' })
  assert.deepEqual([...limitedDispatches('A', 200)].sort(), ['d1', 'd2', 'd3'])
  clearLimitCheck('A', 'claude')
  assert.deepEqual([...limitedDispatches('A', 200)], ['d3'])
  assert.deepEqual([...limitedDispatches('A', 100 + LIMIT_CHECK_TTL_MS)], [])
})

test('옛 기록에 dispatch 를 보충하되 지운 항목은 다시 만들지 않는다', (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir('limit-dispatch-backfill-', t), 'machine')
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: 'A', provider: 'claude' })
  addLimitedDispatch('A', 'claude', 'd1')
  addLimitedDispatch('A', 'claude', 'd1')
  assert.deepEqual([...limitedDispatches('A', 100)], ['d1'])
  addLimitedDispatch('A', 'codex', 'd2')
  assert.deepEqual([...limitedDispatches('A', 100)], ['d1'])
  clearLimitCheck('A', 'claude')
  addLimitedDispatch('A', 'claude', 'd1')
  assert.deepEqual([...limitedDispatches('A', 100)], [])
  const sent: string[] = []
  notifyLimitChecks(['A'], 100 + LIMIT_CHECK_MS, (check) => sent.push(check.provider))
  assert.deepEqual(sent, [])
})
