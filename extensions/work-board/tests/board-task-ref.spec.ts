import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tempBoard } from './board-run.ts'
import { runIn } from './board-main-run.ts'
import { itemOf, kindOf, seed, tx } from './board-tx.ts'

test('업무 칸 쓰기와 빈 칸 채우기는 잠금 안에서 현재 번호를 지킨다', () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: 'a', status: 'wait' }, { id: 'url', status: 'wait', task: 'https://x/old' })
    const ok = (...ops: Parameters<typeof tx>[1][]) => {
      const r = tx(b.file, ...ops)
      assert.equal(kindOf(r), 'ok', JSON.stringify(r))
      return r
    }
    ok({ kind: 'set', id: 'a', fields: { 'task-ref': 'X/1' } })
    assert.equal(itemOf(b.file, 'a')?.['task-ref'], 'X/1')
    assert.equal(itemOf(b.file, 'a')?.status, 'wait')
    ok({ kind: 'set', id: 'a', fill: true, fields: { 'task-ref': 'Y/2', worktree: 'other' } })
    assert.equal(itemOf(b.file, 'a')?.['task-ref'], 'X/1')
    assert.equal(itemOf(b.file, 'a')?.worktree, 'other')
    ok({ kind: 'set', id: 'url', fill: true, fields: { 'task-ref': 'Y/2' } })
    assert.equal(itemOf(b.file, 'url')?.['task-ref'], undefined)
    assert.equal(kindOf(tx(b.file, { kind: 'set', id: 'a', fields: { 'task-ref': 'X 1' } })), 'invalid')
    assert.equal(kindOf(tx(b.file, { kind: 'set', id: 'a', ifTaskRef: 'Z/9', fields: { task: 'https://x/9' } })), 'condition')
    ok({ kind: 'set', id: 'a', fill: true, ifTaskRef: 'X/1', fields: { task: 'https://x/1' } })
    assert.equal(itemOf(b.file, 'a')?.task, 'https://x/1')
    ok({ kind: 'set', id: 'a', fill: true, ifTaskRef: 'X/1', fields: { task: 'https://x/2' } })
    assert.equal(itemOf(b.file, 'a')?.task, 'https://x/1')
    ok({ kind: 'set', id: 'a', fields: { 'task-ref': '' } })
    assert.equal(itemOf(b.file, 'a')?.['task-ref'], undefined)
    assert.equal(itemOf(b.file, 'a')?.task, 'https://x/1')
    ok({ kind: 'set', id: 'a', fields: { task: '' } })
    ok({ kind: 'set', id: 'a', fill: true, fields: { 'task-ref': 'Y/2' } })
    assert.equal(itemOf(b.file, 'a')?.['task-ref'], 'Y/2')
  } finally {
    b.cleanup()
  }
})

test('업무 칸 옵션의 사용법 오류는 종료 코드 2, 조회 글은 get 과 items 로 낸다', () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: 'a', status: 'wait', 'task-ref': 'X/1' })
    assert.equal(runIn(b.file, ['set', 'a', '--fill', '--task', '']).code, 2)
    assert.equal(runIn(b.file, ['get', 'a', 'task', '--fill']).code, 2)
    assert.equal(JSON.parse(runIn(b.file, ['get', 'a', 'task-ref']).stdout).value, 'X/1')
    assert.equal(JSON.parse(runIn(b.file, ['items']).stdout)[0]['task-ref'], 'X/1')
  } finally {
    b.cleanup()
  }
})
