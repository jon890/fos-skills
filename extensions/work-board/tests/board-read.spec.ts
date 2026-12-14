// 읽기 명령의 출력 꼴은 runIn 으로, 쓰기의 상태 규칙(우선순위, 옛 goal)은 저장소 interface(transact)와 파일 바이트로 본다
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { GET_FIELDS } from '../../../modules/work-board/item.ts'
import { readBoard } from '../../../modules/work-board/store.ts'
import { tempBoard } from './board-run.ts'
import { runIn } from './board-main-run.ts'
import { kindOf, seed, tx, type BoardOp } from './board-tx.ts'

// 파일에 저장된 그대로의 항목(읽기 정규화 전)
const raw = (file: string, id: string) => JSON.parse(readFileSync(file, 'utf8')).items.find((row: { id: string }) => row.id === id)
const ok = (file: string, ...ops: BoardOp[]) => {
  const r = tx(file, ...ops)
  assert.equal(kindOf(r), 'ok', JSON.stringify(r))
  return r
}

test('set 은 우선순위를 숫자로 저장하고 잘못된 값을 거절한다', (t) => {
  const board = tempBoard()
  t.after(board.cleanup)
  seed(board.file, { id: 'a', title: '기존 항목', status: 'wait', stepAt: '2026-11-27T09:00:00+09:00' })
  const cmd = (...args: string[]) => runIn(board.file, args)
  ok(board.file, { kind: 'set', id: 'a', priority: '2' })
  assert.deepEqual(raw(board.file, 'a'), {
    id: 'a',
    title: '기존 항목',
    status: 'wait',
    stepAt: '2026-11-27T09:00:00+09:00',
    priority: 2,
  })
  assert.match(cmd('list').stdout, /우선순위 2/)
  assert.equal(JSON.parse(cmd('view', 'a').stdout).priority, 2)
  assert.equal(JSON.parse(cmd('get', 'a', 'priority').stdout).value, '2')
  const before = readFileSync(board.file, 'utf8')
  for (const value of ['', '0', '-1', '2.1', '1e2', '0x10', ' 2', 'text', '9007199254740992']) {
    assert.equal(kindOf(tx(board.file, { kind: 'set', id: 'a', priority: value })), 'invalid', value)
    assert.equal(readFileSync(board.file, 'utf8'), before)
    // 거절 글은 --priority 가 정수여야 한다고 알린다
    const refused = cmd('set', 'a', '--priority', value)
    assert.equal(refused.code, 1, refused.stderr)
    assert.match(refused.stderr, /--priority.*정수/)
    assert.equal(readFileSync(board.file, 'utf8'), before)
  }
  assert.equal(cmd('list', '--priority', '1').code, 2)
  ok(board.file, { kind: 'set', id: 'a', priority: 'none' })
  assert.ok(!('priority' in raw(board.file, 'a')))
  assert.doesNotMatch(cmd('list').stdout, /우선순위/)
})

test('옛 goal 은 doing 으로 읽되 조회는 파일을 보존하고 새 goal 쓰기는 거절한다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'old', status: 'goal', title: '기존 항목', details: ['1. 구현'], progress: '0/1' }, { id: 'bare', status: 'goal', title: '목표만' })
    const before = readFileSync(t.file, 'utf8')
    // 저장소의 읽기도 goal 을 doing 으로 읽고 파일은 바꾸지 않는다
    assert.deepEqual(
      readBoard(t.file).items.map((one) => one.status),
      ['doing', 'doing'],
    )
    for (const command of ['view', 'item']) {
      const result = runIn(t.file, [command, 'old'])
      assert.equal(result.code, 0, result.stderr)
      assert.equal(JSON.parse(result.stdout).status, 'doing')
    }
    assert.equal(JSON.parse(runIn(t.file, ['get', 'old', 'status']).stdout).value, 'doing')
    assert.equal(JSON.parse(runIn(t.file, ['items', 'doing']).stdout)[0].id, 'old')
    assert.match(runIn(t.file, ['list']).stdout, /doing/)
    const bare = JSON.parse(runIn(t.file, ['item', 'bare']).stdout)
    assert.equal(bare.status, 'doing')
    assert.equal(readFileSync(t.file, 'utf8'), before)
    for (const id of ['old', 'new']) {
      assert.equal(kindOf(tx(t.file, { kind: 'set', id, status: 'goal' })), 'invalid', id)
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    // 거절 글은 쓸 수 있는 상태를 알린다. items goal 은 읽기 명령의 거절이다
    for (const args of [
      ['set', 'old', 'goal'],
      ['set', 'new', 'goal'],
      ['items', 'goal'],
    ]) {
      const result = runIn(t.file, args)
      assert.equal(result.code, 1, result.stderr)
      assert.match(result.stderr, /decide\|doing\|wait\|done/)
      assert.equal(readFileSync(t.file, 'utf8'), before)
    }
    ok(t.file, { kind: 'set', id: 'old', fields: { title: '수정한 제목' } })
    const saved = raw(t.file, 'old')
    assert.equal(saved.status, 'doing')
    assert.equal(saved.progress, '0/1')
    assert.deepEqual(saved.details, [{ text: '1. 구현', done: false }])
    // 진행률도 단계도 없던 옛 항목은 다른 doing 항목처럼 진행률을 함께 줘야 고칠 수 있다
    const unchanged = readFileSync(t.file, 'utf8')
    assert.equal(kindOf(tx(t.file, { kind: 'set', id: 'bare', fields: { title: '이름 수정' } })), 'needs-progress')
    assert.equal(readFileSync(t.file, 'utf8'), unchanged)
    const refused = runIn(t.file, ['set', 'bare', '--title', '이름 수정'])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /진행률이 필요하다/)
    ok(t.file, { kind: 'set', id: 'bare', fields: { title: '이름 수정', progress: '0/1' } })
    assert.equal(raw(t.file, 'bare').title, '이름 수정')
  } finally {
    t.cleanup()
  }
})

test('get, item, items 는 잠금 없이 저장된 값과 단계 값을 읽는다', () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: 'a', status: 'doing', pr: 555, details: ['✓ 1. 구현', '2. [ask] 머지 (#70 merge)'] }, { id: 'b', status: 'done', title: '' }, { id: 99, status: 'done' })
    writeFileSync(`${t.file}.lock`, 'other')
    const before = readFileSync(t.file, 'utf8')
    for (const field of ['status', 'title', 'owner', 'pr', 'merged-pr', 'branch', 'worktree', 'task', 'stages', 'progress', 'step'])
      assert.ok(GET_FIELDS.includes(field as (typeof GET_FIELDS)[number]))
    const get = (id: string, field: string, ...rest: string[]) => runIn(t.file, ['get', id, field, ...rest])
    assert.equal(JSON.parse(get('a', 'pr').stdout).value, '555')
    assert.equal(JSON.parse(get('a', 'title').stdout).value, 'a')
    assert.equal(JSON.parse(get('a', 'progress').stdout).value, '1/2')
    assert.deepEqual(JSON.parse(get('a', 'step', '2').stdout), { id: 'a', field: 'step', number: 2, value: '2. [ask] 머지 (#70 merge)' })
    assert.equal(get('b', 'title').code, 4)
    assert.equal(JSON.parse(get('b', 'title').stdout).value, null)
    const view = JSON.parse(runIn(t.file, ['view', 'a']).stdout),
      item = JSON.parse(runIn(t.file, ['item', 'a']).stdout)
    assert.deepEqual(item.lines, view.lines)
    assert.equal(item.pr, 555)
    assert.ok(!('rev' in item))
    assert.ok(!('title' in item))
    assert.deepEqual(
      JSON.parse(runIn(t.file, ['items', 'done']).stdout).map((row: { id: unknown }) => row.id),
      ['b', 99],
    )
    for (const args of [
      ['items', ''],
      ['items', 'doing,'],
      ['item', '99'],
      ['get', 'missing', 'pr'],
    ])
      assert.equal(runIn(t.file, args).code, 1)
    for (const args of [
      ['get', 'a'],
      ['get', 'a', 'foo'],
      ['get', 'a', 'step'],
      ['get', 'a', 'pr', '1'],
      ['item', 'a', 'b'],
    ])
      assert.equal(runIn(t.file, args).code, 2)
    assert.equal(readFileSync(t.file, 'utf8'), before)
  } finally {
    t.cleanup()
  }
})
