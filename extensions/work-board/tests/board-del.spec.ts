// 삭제(del, del-done)와 사본(.bak)을 저장소 interface(transact)로 본다. 거절 글, 경고 글, 사용법 오류는 runIn 으로 본다
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { test } from 'node:test'
import { saveBoard } from '../../../modules/work-board/store.ts'
import { tempBoard } from './board-run.ts'
import { runIn } from './board-main-run.ts'
import { kindOf, seed, tx, valueOf } from './board-tx.ts'

test('엄격 삭제는 상태를 확인하고 성공한 경우에만 사본을 남긴다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', status: 'doing' }, { id: 'b', status: 'done' }, { id: 99, status: 'done' })
    const before = readFileSync(t.file, 'utf8')
    assert.equal(kindOf(tx(t.file, { kind: 'del-done', id: 'a' })), 'invalid')
    assert.equal(readFileSync(t.file, 'utf8'), before)
    assert.equal(existsSync(`${t.file}.bak`), false)
    // 거절 글은 --force 를 안내한다
    const refused = runIn(t.file, ['del-done', 'a'])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /--force/)
    assert.equal(readFileSync(t.file, 'utf8'), before)
    assert.equal(kindOf(tx(t.file, { kind: 'del-done', id: '' })), 'invalid')
    assert.equal(runIn(t.file, ['del-done', '']).code, 1)
    assert.equal(runIn(t.file, ['del-done']).code, 2)
    assert.equal(runIn(t.file, ['del-done', 'b', '--all']).code, 2)
    assert.equal(kindOf(tx(t.file, { kind: 'del', id: 'missing', exact: true })), 'no-item')
    assert.deepEqual(valueOf(tx(t.file, { kind: 'del-done', all: true })), { deleted: ['b', 99] })
    assert.equal(readFileSync(`${t.file}.bak`, 'utf8'), before)
    const after = readFileSync(t.file, 'utf8')
    const none = tx(t.file, { kind: 'del-done', all: true })
    assert.deepEqual(valueOf(none), { deleted: [] })
    assert.equal(none.ok && none.saved, false)
    assert.equal(readFileSync(t.file, 'utf8'), after)
    assert.equal(readFileSync(`${t.file}.bak`, 'utf8'), before)
    assert.deepEqual(valueOf(tx(t.file, { kind: 'del', id: 'a', exact: true })), { deleted: ['a'] })
    assert.equal(readFileSync(`${t.file}.bak`, 'utf8'), after)
    writeFileSync(`${t.file}.bak`, 'old backup')
    assert.equal(saveBoard(t.file, { items: [] }, { held: () => false }, true), false)
    assert.equal(readFileSync(`${t.file}.bak`, 'utf8'), 'old backup')
  } finally {
    t.cleanup()
  }
})

test('엄격 삭제의 결과 JSON 은 지운 id 목록이다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', status: 'doing' }, { id: 'b', status: 'done' }, { id: 99, status: 'done' })
    assert.equal(runIn(t.file, ['del', 'missing', '--exact']).code, 1)
    assert.deepEqual(JSON.parse(runIn(t.file, ['del-done', '--all']).stdout), { deleted: ['b', 99] })
    assert.deepEqual(JSON.parse(runIn(t.file, ['del-done', '--all']).stdout), { deleted: [] })
    assert.deepEqual(JSON.parse(runIn(t.file, ['del', 'a', '--exact']).stdout), { deleted: ['a'] })
  } finally {
    t.cleanup()
  }
})

test('저장 뒤 사본을 옮기지 못해도 삭제 결과와 경고를 낸다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', status: 'done' })
    mkdirSync(`${t.file}.bak`)
    const result = tx(t.file, { kind: 'del-done', id: 'a' })
    assert.equal(kindOf(result), 'ok')
    assert.deepEqual(valueOf(result), { deleted: ['a'] })
    assert.deepEqual(
      result.warnings.map((one) => one.kind),
      ['backup'],
    )
    assert.deepEqual(JSON.parse(readFileSync(t.file, 'utf8')).items, [])
    // 경고 글과 종료 코드는 CLI 로 본다
    seed(t.file, { id: 'a', status: 'done' })
    const shown = runIn(t.file, ['del-done', 'a'])
    assert.equal(shown.code, 0)
    assert.deepEqual(JSON.parse(shown.stdout), { deleted: ['a'] })
    assert.match(shown.stderr, /보드는 저장했지만 사본을 옮기지 못했다/)
  } finally {
    t.cleanup()
  }
})
