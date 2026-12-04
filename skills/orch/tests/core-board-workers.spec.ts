import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardWorkerRows, exitedAfterMerge, hasWorkRows, lostDispatches, newerDispatches, rowsReviewPr, workingDispatches, workerEnds, workerRevivals } from '../scripts/core/board-workers.ts'

test('worker 줄의 구조, 작업 역할과 최근 리뷰 PR 을 읽는다', () => {
  assert.deepEqual(boardWorkerRows({ workers: [null, 1, {}, { worktree: 'w' }] }), [{ worktree: 'w' }])
  assert.equal(hasWorkRows({}), null)
  assert.equal(hasWorkRows({ workers: [] }), false)
  assert.equal(hasWorkRows({ workers: [{ worktree: 'w', role: 'follow', status: 'done' }] }), true)
  const workers = [{ worktree: 'r', role: 'review', pr: 7, at: '2026-01-01', dispatch: 'd', status: 'working' }, { worktree: 'v', role: 'verify', pr: 8, at: '2026-01-02', status: 'done' }]
  assert.equal(hasWorkRows({ workers }), false)
  assert.equal(rowsReviewPr({ workers }), 8)
  assert.deepEqual([...workingDispatches([{ workers }])], ['d'])
})

test('보고와 succeeded 는 done, 끝난 상태와 터미널 소실은 lost 다', () => {
  const rows = [
    { dispatchId: 'ok', projection: { outcome: 'succeeded' } },
    { dispatchId: 'report', projection: { outcome: 'failed' } },
    { dispatchId: 'stopped', workerState: 'stopped' },
    { dispatchId: 'failed', dispatchStatus: 'failed' },
    { dispatchId: 'cancelled', projection: { outcome: 'cancelled' } },
    { dispatchId: 'missing', projection: { stage: { detail: 'terminal_missing' } } },
    { dispatchId: 'live', dispatchStatus: 'running' },
    { dispatchId: 'outside', dispatchStatus: 'failed' },
  ]
  const watched = new Set(['ok', 'report', 'stopped', 'failed', 'cancelled', 'missing', 'live', 'only-report'])
  assert.deepEqual(workerEnds(rows, new Set(['report', 'only-report', 'outside']), watched), {
    ok: 'done', report: 'done', stopped: 'lost', failed: 'lost', cancelled: 'lost', missing: 'lost', 'only-report': 'done',
  })
})

test('끊김 줄은 dispatch 가 다시 열려 있으면 working, 성공했으면 done 으로 되살리고 진짜 끊긴 것은 그대로 둔다', () => {
  const live = { verdict: 'live' }
  const rows = [
    // 띄운 직후 liveness 가 잠깐 exited 였다가 지금은 live 다
    { dispatchId: 'back', dispatchStatus: 'dispatched', workerState: 'ready', projection: { outcome: 'in_progress', liveness: live } },
    // 끝난 worker 가 succeeded 로 닫혔다
    { dispatchId: 'ok', dispatchStatus: 'completed', workerState: 'succeeded', projection: { outcome: 'succeeded', liveness: { verdict: 'exited' } } },
    // 터미널이 닫혀 dispatch 가 failed 로 닫혔다(진짜 끊김)
    { dispatchId: 'dead', dispatchStatus: 'failed', workerState: 'failed', projection: { outcome: 'failed', liveness: { verdict: 'exited' } } },
    // 열린 dispatch 인데 지금도 프로세스가 끝나 있다(진짜 끊김)
    { dispatchId: 'exited', dispatchStatus: 'dispatched', workerState: 'ready', projection: { outcome: 'in_progress', liveness: { verdict: 'exited' } } },
    { dispatchId: 'other', dispatchStatus: 'dispatched', projection: { liveness: live } },
  ]
  const lost = new Set(['back', 'ok', 'dead', 'exited', 'reported', 'absent'])
  assert.deepEqual(workerRevivals(rows, new Set(['reported']), lost), { back: 'working', ok: 'done', reported: 'done' })
})

test('끊김 dispatch 는 보드의 lost 줄에서만 모은다', () => {
  const rows = (status: string, dispatch: unknown) => ({ workers: [{ worktree: 'w', role: 'impl', status, dispatch }] })
  assert.deepEqual([...lostDispatches([rows('lost', 'a'), rows('working', 'b'), rows('done', 'c'), rows('lost', null), rows('lost', ' ')])], ['a'])
})

test('resume 이 같은 Task 와 워크트리에 연 더 새 dispatch 의 상태를 옛 dispatch 의 줄이 따른다', () => {
  const at = (worktree: string) => ({ worktreeId: `ws::${worktree}` })
  // worker-list 는 최신 dispatch 를 먼저 낸다
  const rows = [
    { dispatchId: 'new_ok', taskId: 't1', resource: at('/w1'), dispatchStatus: 'completed', projection: { outcome: 'succeeded' } },
    { dispatchId: 'old_ok', taskId: 't1', resource: at('/w1'), dispatchStatus: 'failed', projection: { outcome: 'failed', stage: { detail: 'process_exited' } } },
    { dispatchId: 'new_live', taskId: 't2', resource: at('/w2'), dispatchStatus: 'running', projection: { liveness: { verdict: 'live' } } },
    { dispatchId: 'old_live', taskId: 't2', resource: at('/w2'), dispatchStatus: 'failed', projection: { outcome: 'failed' } },
    { dispatchId: 'new_dead', taskId: 't3', resource: at('/w3'), dispatchStatus: 'failed', projection: { outcome: 'failed' } },
    { dispatchId: 'old_dead', taskId: 't3', resource: at('/w3'), dispatchStatus: 'failed', projection: { outcome: 'failed' } },
    // 같은 Task 라도 다른 워크트리의 새 dispatch 는 따르지 않는다
    { dispatchId: 'elsewhere', taskId: 't4', resource: at('/other'), dispatchStatus: 'completed', projection: { outcome: 'succeeded' } },
    { dispatchId: 'old_alone', taskId: 't4', resource: at('/w4'), dispatchStatus: 'failed', projection: { outcome: 'failed' } },
    { dispatchId: 'new_reported', taskId: 't5', resource: at('/w5'), dispatchStatus: 'running' },
    { dispatchId: 'old_reported', taskId: 't5', resource: at('/w5'), dispatchStatus: 'failed' },
  ]
  const ids = new Set(['old_ok', 'old_live', 'old_dead', 'old_alone', 'old_reported', 'new_ok'])
  assert.deepEqual(Object.fromEntries(newerDispatches(rows, ids)), { old_ok: 'new_ok', old_live: 'new_live', old_dead: 'new_dead', old_reported: 'new_reported' })
  assert.deepEqual(workerRevivals(rows, new Set(['new_reported']), ids), { old_ok: 'done', old_live: 'working', old_reported: 'done', new_ok: 'done' })
  // 되살린 줄이 다음 틱에 옛 dispatch 의 failed 로 다시 끊김이 되지 않는다
  assert.deepEqual(workerEnds(rows, new Set(['new_reported']), ids), { old_ok: 'done', old_dead: 'lost', old_alone: 'lost', old_reported: 'done', new_ok: 'done' })
})

test('줄의 PR 이 머지된 뒤 process_exited 로 끝난 dispatch 만 완료로 본다', () => {
  const exited = (id: string) => ({ dispatchId: id, dispatchStatus: 'failed', projection: { outcome: 'failed', stage: { detail: 'process_exited' } } })
  const rows = [exited('merged'), exited('done-item'), exited('open'), exited('no-pr'), exited('ended'),
    { dispatchId: 'missing', dispatchStatus: 'failed', projection: { stage: { detail: 'terminal_missing' } } }]
  const row = (dispatch: string, pr: number | null, status = 'lost') => ({ role: 'impl', dispatch, worktree: dispatch, pr, status })
  const items = [
    { id: 'a', status: 'doing', 'merged-pr': '10, 11', workers: [row('merged', 11), row('missing', 10), row('ended', 10, 'done'), row('no-pr', null)] },
    { id: 'b', status: 'done', pr: '20', workers: [row('done-item', 20, 'working')] },
    { id: 'c', status: 'doing', pr: '30', workers: [row('open', 30)] },
  ]
  assert.deepEqual([...exitedAfterMerge(items, rows)].sort(), ['done-item', 'merged'])
})
