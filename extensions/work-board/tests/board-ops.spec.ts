// 보드 동작 적용(modules/work-board/ops.ts)을 메모리 보드로 본다. 파일과 프로세스를 쓰지 않는다
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyOp, itemFingerprint, normalizeItem, stepsOf, type Board, type BoardOp, type Item } from '../../../modules/work-board/ops.ts'
import { linesRev } from '../../../modules/work-board/item.ts'

const board = (...items: Record<string, unknown>[]): Board => {
  const made = { items: items.map((one) => ({ ...one })) as Item[] }
  for (const item of made.items) normalizeItem(item)
  return made
}
const snap = (value: Board) => JSON.stringify(value)

test('게시 거절을 반영할 때 만료 표지만 정리하고 같은 신호로 다시 쓰지 않는다', () => {
  const now = new Date('2026-12-16T00:00:00Z')
  const closedAt = now.toISOString()
  const old = { id: 'old', version: 1, closedAt: '2026-12-08T00:00:00Z' }
  const retained = { id: 'retained', version: 2, closedAt: '2026-12-09T00:00:00Z' }
  const b = board({ id: 'a', status: 'decide', next: ['1. 댓글 등록'], 'approval-decline-handled': [old, retained] })
  const item = b.items[0]
  const op: BoardOp = {
    kind: 'approval-decline',
    id: 'a',
    approvalId: 'post',
    version: 3,
    closedAt,
    itemFingerprint: itemFingerprint(item),
    step: 1,
    stepText: '1. 댓글 등록',
    closeItem: false,
    retainMs: 7 * 86_400_000,
  }
  assert.deepEqual(applyOp(op, b, now), { ok: true, changed: true, warnings: [] })
  assert.equal(item.status, 'done')
  assert.deepEqual(item['approval-decline-handled'], [retained, { id: 'post', version: 3, closedAt }])
  const finished = snap(b)
  assert.deepEqual(applyOp(op, b, now), { ok: true, changed: false, warnings: [] })
  assert.equal(snap(b), finished)
  const expired = applyOp(op, b, new Date(now.getTime() + op.retainMs + 1))
  assert.match(expired.ok ? '' : expired.refusal.message, /보관 기간이 지났어요/)
})

test('set 이 새 항목을 만들면 바뀜으로 알리고 보드에 항목이 생긴다', () => {
  const b = board()
  const result = applyOp({ kind: 'set', id: 'a', status: 'doing', next: ['1. 구현'] }, b)
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.changed, true)
  assert.equal(b.items[0].id, 'a')
  assert.equal(b.items[0].status, 'doing')
})

test('맞는 워크트리 줄이 없는 worker-set 은 바뀐 것 없음이다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 구현'], workers: [{ worktree: 'w1', role: 'impl', pr: null }] })
  const result = applyOp({ kind: 'worker-set', id: 'a', worktree: 'other', pr: '5' }, b)
  assert.deepEqual(result, { ok: true, changed: false, warnings: [] })
})

test('이미 끝낸 단계의 step 도 지금처럼 바뀜으로 알려 저장과 updatedAt 이 같다', () => {
  const b = board({ id: 'a', status: 'doing', next: [{ text: '1. 구현', done: true }, '2. 머지'] })
  const result = applyOp({ kind: 'step', id: 'a', number: 1 }, b)
  assert.equal(result.ok && result.changed, true)
})

test('번호 없이 단계 글을 고치면 선택한 단계 번호를 붙이고 완료 상태를 유지한다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 구현', { text: '2. 머지', done: true }] })
  const result = applyOp({ kind: 'step-edit', id: 'a', number: 2, text: '변경 내용 확인' }, b)
  assert.equal(result.ok && result.changed, true)
  assert.deepEqual(b.items[0].next, [
    { text: '1. 구현', done: false },
    { text: '2. 변경 내용 확인', done: true },
  ])
})

test('단계 번호를 생략해도 쉼표가 든 기다림 조건을 거절한다', () => {
  for (const prefix of ['', '2. ']) {
    const b = board({ id: 'a', status: 'doing', next: ['2. 구현'] })
    const before = snap(b)
    const result = applyOp({ kind: 'step-edit', id: 'a', number: 2, text: prefix + '[wait: 기획 답변, 다음 작업] 구현' }, b)
    assert.equal(!result.ok && result.refusal.kind, 'line-rule')
    assert.equal(snap(b), before)
  }
})

test('단계 번호를 생략해도 자동 진행 표시는 본문 길이에서 뺀다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['2. 구현'] })
  const body = '가'.repeat(80)
  const result = applyOp({ kind: 'step-edit', id: 'a', number: 2, text: `[auto] ${body}` }, b)
  assert.equal(result.ok && result.changed, true)
  assert.deepEqual(b.items[0].next, [{ text: `2. [auto] ${body}`, done: false }])
})

test('선택한 단계와 다른 번호로 시작하는 글은 거절하고 보드를 유지한다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 구현', '2. 머지'] })
  const before = snap(b)
  const result = applyOp({ kind: 'step-edit', id: 'a', number: 2, text: '1. 변경 내용 확인' }, b)
  assert.match(!result.ok ? result.refusal.message : '', /새 글은 2 번으로 시작해야 한다/)
  assert.equal(snap(b), before)
})

test('없는 항목의 step 은 no-item 으로 거절하고 보드가 그대로다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 구현'] })
  const before = snap(b)
  const result = applyOp({ kind: 'step', id: 'missing', number: 1 }, b)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.refusal.kind, 'no-item')
  assert.equal(snap(b), before)
})

test('진행률 없는 doing 은 needs-progress, 줄 규칙 위반 step-add 는 line-rule, 다른 지문의 set 은 stale 이다', () => {
  const kind = (b: Board, op: Parameters<typeof applyOp>[0]) => {
    const r = applyOp(op, b)
    return r.ok ? 'ok' : r.refusal.kind
  }
  assert.equal(kind(board({ id: 'a', status: 'wait' }), { kind: 'set', id: 'a', status: 'doing' }), 'needs-progress')
  assert.equal(kind(board({ id: 'a', status: 'doing', next: ['1. 구현'] }), { kind: 'step-add', id: 'a', text: '가'.repeat(81) }), 'line-rule')
  assert.equal(kind(board({ id: 'a', status: 'doing', next: ['1. 구현'] }), { kind: 'set', id: 'a', detail: ['1. 새 줄'], guard: { rev: 'other' } }), 'stale')
  assert.equal(kind(board(), { kind: 'set', id: 'a' }), 'needs-status')
  assert.equal(kind(board({ id: 'a', status: 'doing', next: ['1. 구현'] }), { kind: 'set', id: 'a', status: 'doing', createOnly: true }), 'exists')
  assert.equal(kind(board({ id: 'a', status: 'doing', next: ['1. 구현'], handoff: '3' }), { kind: 'del', id: 'a', ifHandoff: '4' }), 'condition')
})

test('지문이 맞으면 set 이 줄을 통째로 바꾼다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 구현'] })
  const result = applyOp({ kind: 'set', id: 'a', next: ['1. 구현', '2. 머지'], guard: { rev: linesRev(b.items[0]) } }, b)
  assert.equal(result.ok && result.changed, true)
  assert.equal((b.items[0].next as unknown[]).length, 2)
})

test('사건 단계 글이 바뀐 경고 뒤 진행률 없음으로 거절되면 거절 결과에 그 경고가 남는다', () => {
  const b = board({ id: 'a', status: 'wait', stages: 'merge=2', details: ['1. 구현', '2. 머지'] })
  const result = applyOp({ kind: 'set', id: 'a', status: 'doing', detail: ['참고 줄'] }, b)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.refusal.kind, 'needs-progress')
  assert.deepEqual(
    result.warnings.map((one) => one.kind),
    ['stage-text'],
  )
})

test('pr-row-sync 의 facts 가 JSON 이 아니면 invalid 와 지금 글로 거절하고, 해석한 값도 받는다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 구현'] })
  const bad = applyOp({ kind: 'pr-row-sync', id: 'a', facts: '{' }, b)
  assert.deepEqual(!bad.ok && bad.refusal, { kind: 'invalid', message: '--facts 는 JSON 객체다' })
  const list = applyOp({ kind: 'pr-row-sync', id: 'a', facts: [] }, b)
  assert.equal(!list.ok && list.refusal.message, '--facts 는 JSON 객체다')
  assert.deepEqual(applyOp({ kind: 'pr-row-sync', id: 'a', facts: {} }, b), { ok: true, changed: false, warnings: [] })
})

test('지울 것이 없는 clear-done --all 은 바뀐 것 없이 결과 값만 준다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 구현'] })
  assert.deepEqual(applyOp({ kind: 'clear-done', all: true }, b), { ok: true, changed: false, value: { cleared: [], skipped: [] }, warnings: [] })
})

test('stepsOf 는 단계 줄과 단계 밖 줄의 mark 번호를 나눠 준다', () => {
  const b = board({ id: 'a', status: 'doing', details: ['참고', '1. 구현', { text: '2. 머지', done: true }], next: ['다음 할 일'] })
  const { steps, outside } = stepsOf(b.items[0])
  assert.deepEqual(steps, [
    { number: 1, done: false, text: '1. 구현' },
    { number: 2, done: true, text: '2. 머지' },
  ])
  assert.deepEqual(
    outside.map((one) => [one.mark, one.line.text]),
    [
      [1, '참고'],
      [4, '다음 할 일'],
    ],
  )
})

test('PR 번호나 명령 없이 넘긴 step-check 동작은 예외 대신 invalid 로 거절한다', () => {
  const b = board({ id: 'a', status: 'doing', next: ['1. 배포 뒤 확인'] })
  for (const op of [
    { run: 'curl x', expect: 'ok' },
    { run: ' ', expect: 'ok', pr: '3' },
    { run: 'curl x', expect: '', pr: '3' },
    { run: 'curl x', expect: 'ok', pr: '1, 2' },
  ]) {
    const result = applyOp({ kind: 'step-check', id: 'a', number: 1, ...op }, b)
    assert.equal(!result.ok && result.refusal.kind, 'invalid', JSON.stringify(op))
  }
})
