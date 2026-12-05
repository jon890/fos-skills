// 자동 반영 기록(--auto, --auto-extend)과 undo 를 임시 보드로 본다
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { tempBoard, run, write, item } from './board-run.ts'

const step = (text: string, done = false) => ({ text, done })
const featureItem = () => ({
  id: 'a', status: 'doing', feature: 'docs/features/a', pr: 77,
  workers: [{ worktree: 'w', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
  details: [step('1. 기능 technical-design')],
})
const rev = (file: string, id: string) => JSON.parse(run(file, ['view', id]).stdout).rev
const ok = (file: string, args: string[]) => { const r = run(file, args); assert.equal(r.code, 0, r.stderr); return r }
// 기록과 되돌린 PR, 시각 칸을 뺀 항목. 되돌리기 뒤 반영 전과 비교한다
const plain = (row: Record<string, unknown>) => {
  const { stepAt: _s, 'auto-undo': _u, 'auto-undone': _d, ...rest } = row
  return rest
}

test('기능 머지 반영 직후 되돌리면 줄, 상태, pr, merged-pr 이 반영 전과 같고 되돌린 PR 이 남는다', () => {
  const b = tempBoard()
  try {
    write(b.file, featureItem())
    const before = plain(item(b.file, 'a'))
    ok(b.file, ['feature-advance', 'a', '--pr', '77', '--done', '1', '--add', '[ask] 기능 implementation 1/1', '--status', 'doing', '--if-rev', rev(b.file, 'a'), '--auto', 'merge:77'])
    const record = item(b.file, 'a')['auto-undo'] as Record<string, any>
    assert.equal(record.kind, 'merge')
    assert.equal(record.pr, '77')
    assert.deepEqual(record.before.lines, { '1': { ...step('1. 기능 technical-design'), in: 'details' }, '2': null })
    assert.deepEqual(record.after.fields, { pr: null, 'merged-pr': 77 })
    const undo = ok(b.file, ['undo', 'a'])
    assert.deepEqual(JSON.parse(undo.stdout), { undone: { id: 'a', kind: 'merge', pr: '77' } })
    const after = item(b.file, 'a')
    // pr 칸의 77 은 되돌린 PR 이라 빠진다
    const { pr: _pr, ...expected } = before
    assert.deepEqual(plain(after), expected)
    assert.deepEqual(after['auto-undone'], ['77'])
    assert.equal(after['auto-undo'], undefined)
    // 되돌린 PR 은 다시 반영하지 않는다
    const again = run(b.file, ['feature-advance', 'a', '--pr', '77', '--done', '1', '--status', 'doing', '--if-rev', rev(b.file, 'a')])
    assert.equal(again.code, 0, again.stderr)
    assert.deepEqual(item(b.file, 'a').details, [step('1. 기능 technical-design')])
    const refused = run(b.file, ['step', 'a', '1', '--auto', 'merge:77'])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /되돌린 PR/)
    assert.deepEqual(item(b.file, 'a').details, [step('1. 기능 technical-design')])
  } finally { b.cleanup() }
})

test('여러 명령의 같은 반영은 처음 값만 before 에 남기고 한 번에 되돌린다', () => {
  const b = tempBoard()
  try {
    write(b.file, { id: 'a', status: 'doing', pr: 5, details: [step('1. 구현 #5'), step('2. 확인')] })
    const before = plain(item(b.file, 'a'))
    ok(b.file, ['set', 'a', '--detail', '1. 구현 #5', '--detail', '2. 확인', '--detail', '남은 일: PR #6', '--auto', 'merge:5'])
    ok(b.file, ['step', 'a', '1', '--auto', 'merge:5'])
    ok(b.file, ['set', 'a', 'doing', '--pr', '', '--merged-pr', '5', '--auto', 'merge:5'])
    const record = item(b.file, 'a')['auto-undo'] as Record<string, any>
    assert.deepEqual(record.before.lines['1'], { ...step('1. 구현 #5'), in: 'details' })
    assert.deepEqual(record.before.fields, { pr: 5, 'merged-pr': null })
    ok(b.file, ['undo', 'a'])
    const { pr: _pr, ...expected } = before
    assert.deepEqual(plain(item(b.file, 'a')), expected)
  } finally { b.cleanup() }
})

test('단계 칸을 통째로 지운 반영을 되돌리면 줄이 원래 칸으로 돌아가고 다른 칸의 참고 줄은 그대로다', () => {
  const b = tempBoard()
  try {
    write(b.file, { id: 'a', status: 'doing', pr: 5, details: [step('참고: 배포는 별도')], next: [step('1. 구현'), step('메모')] })
    const before = plain(item(b.file, 'a'))
    ok(b.file, ['set', 'a', 'done', '--worktree', '', '--pr', '', '--next', '', '--auto', 'merge:5'])
    assert.equal(item(b.file, 'a').next, undefined)
    ok(b.file, ['undo', 'a'])
    const { pr: _pr, ...expected } = before
    assert.deepEqual(plain(item(b.file, 'a')), expected)
  } finally { b.cleanup() }
})

test('다른 PR 의 표시는 앞 기록을 버리고 새로 쓴다', () => {
  const b = tempBoard()
  try {
    write(b.file, { id: 'a', status: 'doing', details: [step('1. 하나'), step('2. 둘')] })
    ok(b.file, ['step', 'a', '1', '--auto', 'merge:5'])
    ok(b.file, ['step', 'a', '2', '--auto', 'merge:6'])
    const record = item(b.file, 'a')['auto-undo'] as Record<string, any>
    assert.equal(record.pr, '6')
    assert.deepEqual(Object.keys(record.after.lines), ['2'])
  } finally { b.cleanup() }
})

test('1시간 안의 --auto-extend 상태 맞추기는 기록에 들어가고 지난 기록은 늘리지 않는다', () => {
  const b = tempBoard()
  try {
    write(b.file, { id: 'a', status: 'doing', details: [step('1. 구현'), step('2. [ask] 확인')] })
    ok(b.file, ['step', 'a', '1', '--auto', 'merge:5'])
    ok(b.file, ['set', 'a', 'wait', '--auto-extend', 'merge:5'])
    const record = item(b.file, 'a')['auto-undo'] as Record<string, any>
    assert.deepEqual(record.before.fields, { status: 'doing' })
    ok(b.file, ['undo', 'a'])
    assert.equal(item(b.file, 'a').status, 'doing')
    assert.deepEqual(item(b.file, 'a').details, [step('1. 구현'), step('2. [ask] 확인')])

    // 기록 시각을 2시간 전으로 돌리면 쓰기만 하고 기록은 늘리지 않는다. 그 칸이 기록에 없으므로 되돌리기는 된다
    ok(b.file, ['step', 'a', '1', '--auto', 'merge:6'])
    const board = JSON.parse(readFileSync(b.file, 'utf8'))
    board.items[0]['auto-undo'].at = new Date(Date.now() - 2 * 3600_000).toISOString()
    writeFileSync(b.file, JSON.stringify(board))
    ok(b.file, ['set', 'a', 'wait', '--auto-extend', 'merge:6'])
    assert.equal(item(b.file, 'a').status, 'wait')
    assert.deepEqual((item(b.file, 'a')['auto-undo'] as Record<string, any>).before.fields, {})
    // 다른 PR 의 확장도 기록하지 않는다
    ok(b.file, ['set', 'a', 'doing', '--auto-extend', 'merge:7'])
    assert.equal((item(b.file, 'a')['auto-undo'] as Record<string, any>).pr, '6')
  } finally { b.cleanup() }
})

test('기록에 없는 줄을 고친 뒤에는 되돌리고, 기록한 단계 줄을 고친 뒤에는 거절한다', () => {
  const b = tempBoard()
  try {
    write(b.file, { id: 'a', status: 'doing', details: [step('1. 구현'), step('2. 확인')] })
    ok(b.file, ['step', 'a', '1', '--auto', 'merge:5'])
    ok(b.file, ['step', 'a', '2'])
    ok(b.file, ['undo', 'a'])
    assert.deepEqual(item(b.file, 'a').details, [step('1. 구현'), step('2. 확인', true)])

    ok(b.file, ['step', 'a', '1', '--auto', 'merge:6'])
    ok(b.file, ['step-edit', 'a', '1', '1. 구현 다시'])
    const saved = readFileSync(b.file, 'utf8')
    const refused = run(b.file, ['undo', 'a'])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /1 번 줄/)
    assert.equal(readFileSync(b.file, 'utf8'), saved)
  } finally { b.cleanup() }
})

test('기록이 없으면 되돌리지 않는다', () => {
  const b = tempBoard()
  try {
    write(b.file, { id: 'a', status: 'doing', details: [step('1. 구현')] })
    const refused = run(b.file, ['undo', 'a'])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /되돌릴 자동 반영이 없다/)
  } finally { b.cleanup() }
})

test('표시 값과 쓸 수 없는 명령은 사용법 오류다', () => {
  const b = tempBoard()
  try {
    write(b.file, { id: 'a', status: 'doing', details: [step('1. 구현')] })
    assert.equal(run(b.file, ['step', 'a', '1', '--auto', 'deploy:5']).code, 2)
    assert.equal(run(b.file, ['step', 'a', '1', '--auto', 'merge:5', '--auto-extend', 'merge:5']).code, 2)
    assert.equal(run(b.file, ['undo', 'a', '--auto', 'merge:5']).code, 2)
    assert.equal(run(b.file, ['list', '--auto', 'merge:5']).code, 2)
  } finally { b.cleanup() }
})

test('항목을 만드는 set 과 worker-add 는 createdAt 을 남기고 item 이 그 칸을 낸다', () => {
  const b = tempBoard()
  try {
    write(b.file)
    ok(b.file, ['set', 'a', 'wait', '--title', 'A'])
    ok(b.file, ['worker-add', 'b', 'impl', '--worktree', 'w', '--feature-stage', '기능 spec', '--title', 'B'])
    for (const id of ['a', 'b']) assert.match(String(item(b.file, id).createdAt), /^\d{4}-\d\d-\d\dT/)
    assert.equal(JSON.parse(ok(b.file, ['item', 'a']).stdout).createdAt, item(b.file, 'a').createdAt)
  } finally { b.cleanup() }
})
