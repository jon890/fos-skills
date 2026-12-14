// 회신이 없는 인계의 다시 보내기, 전송 실패, 넘긴 수와 상태 명령, 장부 복구를 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readRecords } from './handoff-records.ts'
import { ISSUE, viaMemory } from '../../../tests/helpers/claims-fixture.ts'
import { DRIVER, B, MIN, T0, world, tick, waits, enqueue, items, box, ledger, kinds, syncB } from '../../../tests/helpers/distribute-tick-world.ts'
import type { Mac } from '../../../tests/helpers/distribute-tick-world.ts'

// 스크립트를 띄우는 도우미는 파일마다 둔다. GitHub 는 메모리 모델 실행기(viaMemory)가 상태 파일로 답한다. scripts/test-runner/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
const HANDOFF = fileURLToPath(new URL('../../board/board-handoff.ts', import.meta.url))
const STATUS = fileURLToPath(new URL('../../distribute/distribute-status.ts', import.meta.url))
const node = (mac: Mac, script: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, script === DRIVER ? ['--disable-warning=ExperimentalWarning', script, ...args] : viaMemory(script, ...args), {
    cwd: mac.repo,
    env: { ...mac.env, ...extra },
    encoding: 'utf8',
  })

describe('회신이 없는 인계와 넘긴 수', () => {
  test('보낸 뒤 30분 동안 회신이 없으면 같은 인계를 한 번 다시 보내고, 다시 30분 뒤 한 번 알린다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    assert.deepEqual(kinds(tick(w.a, 10)), ['DISTRIBUTED'])
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    assert.deepEqual(tick(w.a, sentAt + 29).notices, [])
    const again = tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(again), ['DISTRIBUTE-RESENT'])
    assert.equal(box(w).length, 2)
    assert.equal(box(w)[1].subject, box(w)[0].subject, '같은 번호로 다시 보낸다')
    assert.equal(box(w)[1].body, box(w)[0].body, '같은 본문으로 다시 보낸다')
    assert.deepEqual(tick(w.a, sentAt + 59).notices, [])
    const silent = tick(w.a, sentAt + 60)
    assert.deepEqual(kinds(silent), ['DISTRIBUTE-NO-REPLY'])
    assert.match(silent.notices[0].text, /^feat-a ho-\S+ mac-b /)
    assert.deepEqual(tick(w.a, sentAt + 200).notices, [], '다시 보내기도 알림도 한 번뿐이다')
    assert.equal(box(w).length, 2)
    assert.equal(readRecords(w.a.repo)[0].state, 'sent', '자동으로 인계를 거두지 않는다')
    assert.equal(items(w.a)[0].handoff, readRecords(w.a.repo)[0].id)
  })

  test('사람이 직접 보낸 인계는 루프가 다시 보내지 않지만 넘긴 수에는 센다', () => {
    const w = world()
    const sent = node(w.a, HANDOFF, ['feat-a', '--on', B.environment, '--summary', '사람이 직접 넘긴다.', '--repo', w.a.repo, '--board', w.a.board])
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    assert.deepEqual(tick(w.a, sentAt + 90).notices, [])
    assert.equal(box(w).length, 1)
    const status = node(w.a, STATUS, [])
    assert.match(status.stdout, /^DISTRIBUTE env-b 1\/2$/m)
  })

  test('전송에 실패한 인계는 기록을 남기고 대기 항목을 지운 뒤, 30분 뒤 같은 번호로 이어 보낸다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    const failed = tick(w.a, 10, { FAKE_ORCA_FAIL: '1' })
    assert.deepEqual(kinds(failed), ['DISTRIBUTED'])
    assert.match(failed.notices[0].text, /보내지 못해 30분 뒤 다시 보낸다/)
    const [record] = readRecords(w.a.repo)
    assert.equal(record.state, 'recorded')
    assert.deepEqual(waits(w.a), [], '기록이 남은 기능은 이 맥에서 띄우지 않는다')
    assert.equal(ledger(w.a)[0].handoff, record.id)
    const sentAt = (Date.parse(record.recordedAt!) - T0) / MIN
    const retried = tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(retried), ['DISTRIBUTE-RESENT'])
    assert.equal(readRecords(w.a.repo)[0].state, 'sent')
    assert.equal(box(w).length, 1)
    assert.match(box(w)[0].subject, new RegExp(record.id))
  })

  test('상태 명령은 인스턴스마다 넘겨 둔 기능 수와 상한, 기능마다 회신 여부를 보여 준다', () => {
    const w = world()
    assert.match(node(w.a, STATUS, []).stdout, /^DISTRIBUTE env-b 0\/2$/m)
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const before = node(w.a, STATUS, [])
    assert.equal(before.status, 0, before.stderr)
    assert.match(before.stdout, /^DISTRIBUTE env-b 1\/2$/m)
    assert.match(before.stdout, new RegExp(`^  ${w.a.repo} feat-a ${ISSUE} \\S+ 회신 없음$`, 'm'))
    syncB(w)
    tick(w.a, 11)
    assert.match(node(w.a, STATUS, []).stdout, / 회신함$/m)
    const json = JSON.parse(node(w.a, STATUS, ['--json']).stdout)
    assert.deepEqual([json.instances[0].id, json.instances[0].open, json.instances[0].max], [B.id, 1, 2])
  })

  test('넘김 장부를 잃으면 끝나지 않은 보낸 기록으로 줄을 다시 만든다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const [record] = readRecords(w.a.repo)
    rmSync(join(w.a.machine, 'distribute'), { recursive: true })
    tick(w.a, 12)
    assert.deepEqual(
      ledger(w.a).map((row) => [row.instance, row.item, row.handoff, row.recordedAt]),
      [[B.id, 'feat-a', record.id, record.recordedAt]],
    )
  })

  test('루프가 죽어 남은 예약은 10분 뒤 인계 기록이 없으면 지운다', () => {
    const w = world()
    assert.equal(node(w.a, DRIVER, ['reserve', w.a.repo, 'feat-a', '2']).stdout.trim(), 'env-b')
    const reservedAt = (Date.parse(String(ledger(w.a)[0].recordedAt)) - T0) / MIN
    tick(w.a, reservedAt + 5)
    assert.equal(ledger(w.a).length, 1)
    tick(w.a, reservedAt + 11)
    assert.deepEqual(ledger(w.a), [])
  })
})
