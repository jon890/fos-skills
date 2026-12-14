// 분배 설정(머신 정책, 저장소 선택, 머신 설정의 분배 절)과 띄운 세션의 경계를 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { DOCTOR, B, world, tick, waits, enqueue, box, kinds } from '../../../tests/helpers/distribute-tick-world.ts'
import type { Mac } from '../../../tests/helpers/distribute-tick-world.ts'

describe('분배 설정과 경계', () => {
  test('머신 정책이 이 저장소에 허용하지 않았거나 등록하지 않은 인스턴스는 후보에서 빼고 인계를 부르지 않는다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: 'env-z' }] } }))
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 15)
    assert.deepEqual(kinds(done), ['DISTRIBUTE-CONFIG', 'DISTRIBUTE-HELD'])
    assert.match(done.notices[0].text, /env-z: 머신 정책이 이 저장소에 허용한 상대가 아니다/)
    assert.match(done.notices[1].text, /^feat-a no-candidate /)
    assert.equal(box(w).length, 0)
    assert.deepEqual(tick(w.a, 16).notices, [], '같은 설정 문제는 한 번만 알린다')
  })

  test('doctor 는 분배를 켠 저장소의 후보에서 빠진 인스턴스를 알리고, 분배를 끈 저장소에서는 아무것도 내지 않는다', () => {
    const w = world()
    const lines = (mac: Mac) => {
      const done = spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--input-type=module',
          '-e',
          `import { distributeLines } from ${JSON.stringify(DOCTOR)}\nfor (const line of distributeLines(${JSON.stringify(mac.repo)})) console.log(line)`,
        ],
        { cwd: mac.repo, env: mac.env, encoding: 'utf8' },
      )
      assert.equal(done.status, 0, done.stderr)
      return done.stdout.trim().split('\n').filter(Boolean)
    }
    assert.deepEqual(lines(w.a), [])
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id }, { id: 'env-z' }] } }))
    assert.deepEqual(lines(w.a), ['DISTRIBUTE-INSTANCE-SKIPPED env-z 머신 정책이 이 저장소에 허용한 상대가 아니다'])
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { wait_min: 0 } }))
    assert.match(lines(w.a)[0], /^DISTRIBUTE-CONFIG 머신 설정의 distribute 절이 틀려/)
    assert.deepEqual(lines(w.b), [], '분배를 켜지 않은 저장소')
  })

  test('저장소가 고른 인스턴스가 머신 설정에 없으면 후보에서 뺀다', () => {
    const w = world()
    writeFileSync(join(w.a.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true, instances: ['env-none'] } }))
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 15)
    assert.match(done.notices[0].text, /env-none: 머신 설정 distribute\.instances 에 없다/)
    assert.equal(box(w).length, 0)
  })

  test('머신 설정의 분배 절이 틀리면 분배만 하지 않고 이유를 한 번 알린다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ capacity: { worker_max: 4 }, distribute: { instances: 'env-b' } }))
    enqueue(w.a, 'w1', 'feat-a')
    const done = tick(w.a, 15)
    assert.deepEqual(kinds(done), ['DISTRIBUTE-CONFIG'])
    assert.match(done.notices[0].text, /머신 설정의 distribute 절이 틀려 분배하지 않는다.*distribute\.instances: 배열이어야 한다/)
    assert.deepEqual(tick(w.a, 16).notices, [])
    assert.equal(waits(w.a).length, 1)
  })

  test('검증한 에이전트 세션이 띄우지 않은 루프는 상대에게 보내지 못하고 이유를 알린다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    const env = { ...w.a.env }
    delete env.CLAUDECODE
    const done = tick({ ...w.a, env }, 15)
    assert.equal(done.notices[0].kind, 'DISTRIBUTE-CONFIG')
    assert.match(done.notices[0].text, /정식 경계를 확인한 에이전트/)
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1)
  })
})
