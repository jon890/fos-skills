// 받는 인스턴스의 루프, 되돌아온 기능, 사람 없는 인스턴스에 넘기는 기준을 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readRecords } from '../scripts/lib/handoff-records.ts'
import { A, B, MIN, T0, FOLDER, world, gitA, tick, waitFile, enqueue, items, setItems, box, ledger, kinds, syncB } from './distribute-tick-world.ts'
import type { Mac, World } from './distribute-tick-world.ts'

// 스크립트를 띄우는 도우미는 파일마다 둔다. scripts/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
const HANDOFF = fileURLToPath(new URL('../scripts/board/board-handoff.ts', import.meta.url))
const node = (mac: Mac, script: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], { cwd: mac.repo, env: { ...mac.env, ...extra }, encoding: 'utf8' })

describe('받은 기능과 사람 없는 인스턴스', () => {
  // 맥 B 도 분배를 켜고 맥 A 를 후보로 둔다
  const enableB = (w: World) => {
    writeFileSync(join(w.b.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({ distribute: { instances: [{ id: A.id }] } }))
  }

  test('받는 인스턴스의 루프는 받은 기능을 보드에 올리고 알리며, 넘겨받은 기능을 다시 넘기지 않는다', () => {
    const w = world()
    enableB(w)
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const received = tick(w.b, 11)
    assert.deepEqual(kinds(received), ['HANDOFF-RECEIVED'])
    assert.match(received.notices[0].text, /^issue-7 ho-/)
    assert.equal(items(w.b)[0].id, 'issue-7')
    // 받은 기능을 이 인스턴스가 자기 대기 목록에서 오래 기다려도 원래 맥으로 되넘기지 않는다
    enqueue(w.b, 'b1', 'issue-7', 12)
    const held = tick(w.b, 40)
    assert.deepEqual(kinds(held), ['DISTRIBUTE-HELD'])
    assert.match(held.notices[0].text, /^issue-7 received /)
    assert.equal(box(w).filter((m) => m.to === A.environment && m.subject.startsWith('[orch 인계] ')).length, 0)
  })

  test('넘길 인스턴스를 적지 않은 받기 전용 인스턴스도 받은 기능을 보드에 올리고, 자기 대기 기능은 넘기지 않는다', () => {
    const w = world()
    writeFileSync(join(w.b.repo, '.orch', 'config.json'), JSON.stringify({ distribute: { enabled: true } }))
    writeFileSync(w.b.machineConfig, JSON.stringify({}))
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    const received = tick(w.b, 11)
    assert.deepEqual(kinds(received), ['HANDOFF-RECEIVED'])
    assert.equal(items(w.b)[0].id, 'issue-7')
    enqueue(w.b, 'b1', 'issue-7', 12)
    assert.deepEqual(tick(w.b, 40).notices, [])
  })

  test('되돌아온 기능은 되돌아온 뒤 새로 등록한 띄우기부터 다시 넘긴다', () => {
    const w = world()
    enqueue(w.a, 'w1', 'feat-a')
    tick(w.a, 10)
    syncB(w)
    tick(w.a, 11)
    // 받는 맥이 질문이 생겨 같은 기능을 되돌린다
    const back = node(w.b, HANDOFF, ['issue-7', '--on', A.environment, '--summary', '질문이 생겨 되돌린다.', '--repo', w.b.repo, '--board', w.b.board])
    assert.equal(back.status, 0, back.stdout + back.stderr)
    const returned = tick(w.a, 12)
    assert.deepEqual(kinds(returned), ['HANDOFF-RECEIVED'])
    assert.equal(ledger(w.a)[0].endReason, 'returned', '되돌아온 기능은 넘긴 수에서 뺀다')
    const returnedAt = (Date.parse(readRecords(w.a.repo).find((r) => r.role === 'receive')!.recordedAt!) - T0) / MIN
    // 되돌아오기 전에 등록해 둔 띄우기는 다시 넘기지 않는다
    enqueue(w.a, 'old', 'issue-7', returnedAt - 1)
    assert.match(tick(w.a, returnedAt + 20).notices[0].text, /^issue-7 received 되돌아오기 전에 등록한 띄우기/)
    // 코디네이터가 답을 받은 뒤 새로 띄우면 그 등록부터 다시 넘긴다
    writeFileSync(waitFile(w.a), '[]')
    syncB(w)
    enqueue(w.a, 'new', 'issue-7', returnedAt + 1)
    const again = tick(w.a, returnedAt + 30)
    assert.deepEqual(kinds(again), ['DISTRIBUTED'], JSON.stringify(again))
  })

  test('사람 없는 인스턴스에는 확인한 스펙과 기술 설계가 기준 브랜치에 있고 다음 단계가 구현이나 검증인 기능만 넘긴다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    setItems(w.a, [{ ...items(w.a)[0], feature: FOLDER }])
    const commit = (files: Record<string, string>, message: string) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
        writeFileSync(join(w.a.repo, FOLDER, name), text)
      }
      gitA(w, w.a.repo, 'add', FOLDER)
      gitA(w, w.a.repo, 'commit', '-q', '-m', message)
      gitA(w, w.a.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    }
    // 스펙을 아직 확인하지 않았다
    commit({ 'spec.md': '# 기능 A\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n' }, 'spec')
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'implementation 1/1' })
    const undecided = tick(w.a, 10)
    assert.deepEqual(kinds(undecided), ['DISTRIBUTE-HELD'])
    assert.match(undecided.notices[0].text, /^feat-a needs-decision /)
    // 날짜 없는 확인 줄과 설계만 있으면 확인한 스펙이 아니다
    commit({ 'spec.md': '# 기능 A\n\n확인:\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n', 'design.md': '# 기술 설계\n' }, 'empty confirm')
    assert.deepEqual(tick(w.a, 10.5).notices, [], '이유가 같으면 다시 알리지 않는다')
    assert.equal(box(w).length, 0)
    gitA(w, w.a.repo, 'rm', '-q', join(FOLDER, 'design.md'))
    // 확인한 스펙만 있고 기술 설계가 없다
    commit({ 'spec.md': '# 기능 A\n\n확인: 2026-12-07\n\n## 목표\n\n목표 첫 문장이다. 둘째 문장이다.\n' }, 'confirm')
    assert.deepEqual(tick(w.a, 11).notices, [], '이유가 같으면 다시 알리지 않는다')
    assert.equal(box(w).length, 0)
    // 기술 설계까지 기준 브랜치에 올라오면 넘긴다
    commit({ 'design.md': '# 기술 설계\n' }, 'design')
    const sent = tick(w.a, 12)
    assert.deepEqual(kinds(sent), ['DISTRIBUTED'])
    assert.match(box(w)[0].body, /다음 단계 implementation 1\/1\. 목표 첫 문장이다\. 둘째 문장이다\.$/, '요약에 스펙 목표의 앞 두 문장을 붙인다')
  })

  test('사람 없는 인스턴스는 다음 단계가 스펙이나 기술 설계인 기능을 받지 않는다', () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    enqueue(w.a, 'w1', 'feat-a', 0, { stage: 'technical-design' })
    assert.match(tick(w.a, 10).notices[0].text, /^feat-a needs-decision /)
    assert.equal(box(w).length, 0)
  })
})
