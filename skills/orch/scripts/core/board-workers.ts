import { objectOr } from './json.ts'
import { isWorkerReportStep } from './board-details.ts'
import { lostWorkers, LIVE_STATUSES, LOST_WORKER_STATES, type Json } from './lost-workers.ts'
export type WorkerRole = 'impl' | 'follow' | 'review' | 'verify'
export type WorkerRow = {
  role: WorkerRole; dispatch: string | null; worktree: string; branch: string | null
  pr: number | null; stages?: string; 'feature-steps'?: string; 'pr-row'?: string; 'pr-row-lost'?: boolean; 'feature-report'?: 'pending' | 'done'; status: 'working' | 'done' | 'lost'; at: string; endedAt: string | null
}

export function boardWorkerRows(item: Record<string, unknown>): WorkerRow[] {
  return Array.isArray(item.workers) ? item.workers.filter((row): row is WorkerRow =>
    row !== null && typeof row === 'object' && !Array.isArray(row) && typeof row.worktree === 'string') : []
}

export function hasWorkRows(item: Record<string, unknown>): boolean | null {
  return Array.isArray(item.workers) ? boardWorkerRows(item).some((row) => row.role === 'impl' || row.role === 'follow') : null
}

export function rowsReviewPr(item: Record<string, unknown>): number | null {
  const pr = boardWorkerRows(item).filter((row) => row.role === 'review' || row.role === 'verify').sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? ''))).at(-1)?.pr
  return typeof pr === 'number' && Number.isInteger(pr) && pr > 0 ? pr : null
}

// 끊김으로 적힌 줄의 dispatch. 틱마다 Orca 행을 다시 보고 되살릴지 정하는 대상이다
export function lostDispatches(items: Record<string, unknown>[]): Set<string> {
  return new Set(items.flatMap((item) => boardWorkerRows(item).flatMap((row) => row.status === 'lost' && typeof row.dispatch === 'string' && row.dispatch.trim() ? [row.dispatch] : [])))
}

export function workingDispatches(items: Record<string, unknown>[]): Set<string> {
  return new Set(items.flatMap((item) => boardWorkerRows(item).flatMap((row) => row.status === 'working' && typeof row.dispatch === 'string' && row.dispatch.trim() ? [row.dispatch] : [])))
}

// 같은 Task 와 같은 워크트리에서 그 dispatch 보다 새로 뜬 dispatch. worker-list 는 Run 마다 최신 dispatch 를 먼저 낸다.
// worker resume 이 같은 Task 에 새 dispatch 를 열었는데 보드 줄이 옛 dispatch 를 가리키면(줄 바꾸기 전의 줄, 바꾸기 실패) 그 줄은 새 dispatch 의 상태를 따른다.
// 다른 워크트리의 새 dispatch 는 따르지 않는다. 그 worker 는 자기 줄을 갖는다
export function newerDispatches(rows: Json[], ids: ReadonlySet<string>): Map<string, string> {
  const newest = new Map<string, Json>()
  for (const row of rows) {
    const key = `${String(row.taskId ?? '')}\u0000${String(objectOr(row.resource).worktreeId ?? '')}`
    if (row.taskId && row.dispatchId && !newest.has(key)) newest.set(key, row)
  }
  const found = new Map<string, string>()
  for (const row of rows) {
    const id = String(row.dispatchId ?? '')
    if (!ids.has(id) || !row.taskId) continue
    const latest = String(newest.get(`${String(row.taskId)}\u0000${String(objectOr(row.resource).worktreeId ?? '')}`)?.dispatchId ?? '')
    if (latest && latest !== id) found.set(id, latest)
  }
  return found
}

// dispatch 마다 그 행만 보고 낸 끝남. 보고(reported)는 행이 없어도 done 이다
function ownEnds(rows: Json[], reported: ReadonlySet<string>, watched: ReadonlySet<string>): Record<string, 'done' | 'lost'> {
  const ends: Record<string, 'done' | 'lost'> = {}
  for (const row of rows) {
    const id = String(row.dispatchId ?? '')
    if (!watched.has(id)) continue
    if (reported.has(id) || row.projection?.outcome === 'succeeded') ends[id] = 'done'
    else if (['failed', 'abandoned', 'completed'].includes(row.dispatchStatus) ||
      LOST_WORKER_STATES.has(row.workerState) || ['cancelled', 'failed'].includes(row.projection?.outcome)) ends[id] = 'lost'
  }
  for (const [id] of lostWorkers(rows, new Set(watched))) if (ends[id] !== 'done') ends[id] = 'lost'
  for (const id of reported) if (watched.has(id)) ends[id] = 'done'
  return ends
}

// 작업 중 줄의 dispatch 가 끝났는지. 같은 Task 에 더 새 dispatch(newerDispatches)가 있으면 그 dispatch 로 판정한다.
// 옛 dispatch 가 failed 로 닫혀도 새 dispatch 가 아직 열려 있으면 줄을 끝내지 않는다. 옛 dispatch 가 보고했으면 done 이다
export function workerEnds(rows: Json[], reported: ReadonlySet<string>, watched: ReadonlySet<string>): Record<string, 'done' | 'lost'> {
  const newer = newerDispatches(rows, watched)
  const own = ownEnds(rows, reported, new Set([...watched, ...newer.values()]))
  const ends: Record<string, 'done' | 'lost'> = {}
  for (const id of watched) {
    const end = reported.has(id) ? 'done' : own[newer.get(id) ?? id]
    if (end) ends[id] = end
  }
  return ends
}

// 끊김으로 적힌 줄을 이번에 본 Orca 행으로 다시 판정한다. 한 번 본 순간 상태(liveness exited 등)가 끝난 뒤 지나가도 줄이 끊김으로 굳지 않게 한다.
// 같은 Task 에 더 새 dispatch(newerDispatches)가 있으면 그 dispatch 의 상태로 판정한다. resume 한 worker 가 성공하면 옛 dispatch 의 줄도 done 이 된다.
//   done    그 dispatch 가 worker_done 을 보냈거나 outcome 이 succeeded 다
//   working 그 dispatch 가 아직 열려 있고(pending·dispatched·running) workerEnds 가 끝으로 보지 않는다
//   superseded 같은 Task 가 다른 워크트리에서 더 새 dispatch 를 띄웠다(supersededLost). 그 Task 는 새 worker 가 맡아 옛 줄에 남은 일이 없다.
//              성공 보고가 아니므로 board-sync 는 끝남이 보고로 세어지는 줄(endCountsAsReport)이면 접지 않는다
// 그 밖(행이 없거나 지금도 끝난 상태)은 넣지 않아 줄을 그대로 둔다. 진짜 끊긴 worker 는 workerEnds 가 계속 lost 로 보므로 되살아나지 않는다
export type Revival = 'working' | 'done' | 'superseded'
export function workerRevivals(rows: Json[], reported: ReadonlySet<string>, lost: ReadonlySet<string>): Record<string, Revival> {
  const newer = newerDispatches(rows, lost)
  const judged = new Set([...lost, ...newer.values()])
  const ends = ownEnds(rows, reported, judged)
  const status = new Map(rows.filter((row) => judged.has(String(row.dispatchId ?? ''))).map((row) => [String(row.dispatchId), String(row.dispatchStatus)]))
  const revivals: Record<string, Revival> = {}
  for (const id of lost) {
    const target = reported.has(id) ? id : newer.get(id) ?? id
    if (ends[target] === 'done') revivals[id] = 'done'
    else if (ends[target] === undefined && LIVE_STATUSES.has(status.get(target) ?? '')) revivals[id] = 'working'
  }
  for (const id of supersededLost(rows, lost)) revivals[id] ??= 'superseded'
  return revivals
}

// 끊김 줄의 dispatch 가운데 같은 Task 의 최신 dispatch 가 다른 워크트리에서 뜬 것. worker-list 는 Run 마다 최신 dispatch 를 먼저 낸다.
// 같은 Task 와 같은 워크트리의 새 dispatch 는 newerDispatches 가 맡아 새 dispatch 의 상태를 따르므로 여기서 빼낸다
export function supersededLost(rows: Json[], lost: ReadonlySet<string>): Set<string> {
  const newest = new Map<string, string>()
  for (const row of rows) if (row.taskId && row.dispatchId && !newest.has(String(row.taskId))) newest.set(String(row.taskId), String(row.dispatchId))
  const sameSlot = newerDispatches(rows, lost)
  const found = new Set<string>()
  for (const row of rows) {
    const id = String(row.dispatchId ?? '')
    if (!lost.has(id) || !row.taskId || sameSlot.has(id)) continue
    const latest = newest.get(String(row.taskId))
    if (latest && latest !== id) found.add(id)
  }
  return found
}

// 끊김 줄 가운데 같은 워크트리에 더 늦게 적힌 다른 dispatch 의 줄이 있는 것(항목을 가리지 않는다). 그 워크트리는 새 worker 가 맡았다.
// 시각을 읽지 못한 줄은 비교하지 않는다. Orca 행 없이 보드 줄의 at 만 본다
export function supersededOnWorktree(items: Record<string, unknown>[]): Set<WorkerRow> {
  const rows = items.flatMap((item) => boardWorkerRows(item))
  const time = (row: WorkerRow): number => Date.parse(String(row.at ?? ''))
  const found = new Set<WorkerRow>()
  for (const row of rows) {
    if (row.status !== 'lost' || Number.isNaN(time(row))) continue
    if (rows.some((other) => other !== row && other.worktree === row.worktree && other.dispatch !== row.dispatch && time(other) > time(row))) found.add(row)
  }
  return found
}

// 항목이 PR 없는 보고(보고 받기 단계)를 아직 기다리는지. 끊김 줄을 끝남으로 접으면 board-sync 가 그 단계를 보고를 받은 것으로 끝내 항목이 닫히므로,
// 이런 항목의 끊김 줄은 자동으로 접지 않고 worker-dismiss 도 거절한다. 끝낸 단계(done 이 true 인 단계)는 기다리지 않는 것으로 본다
export function awaitsWorkerReport(item: Record<string, unknown>): boolean {
  if (item.status === 'done' || !Array.isArray(item.details)) return false
  return item.details.some((detail: unknown) => typeof detail === 'string' ? isWorkerReportStep(detail)
    : detail !== null && typeof detail === 'object' && (detail as { done?: unknown }).done !== true && isWorkerReportStep(String((detail as { text?: unknown }).text ?? '')))
}

// 끊김 줄을 끝남으로 접으면 그 끝남이 성공 보고로 세어지는지. 이런 줄은 자동으로 접지 않고 worker-dismiss 도 거절한다.
//   항목이 보고 받기 단계를 기다린다   board-sync 가 줄의 끝남으로 그 단계를 끝내 항목을 닫는다
//   줄이 기능 단계 보고를 기다린다     feature-report pending 줄의 끝남으로 기능 단계를 끝낸다
//   리뷰나 검증 줄이다                 줄의 끝남을 리뷰 완료로 보고 리뷰 항목의 남은 단계와 항목을 닫는다
export function endCountsAsReport(item: Record<string, unknown>, row: WorkerRow): boolean {
  return awaitsWorkerReport(item) || row['feature-report'] === 'pending' || row.role === 'review' || row.role === 'verify'
}

// 끊김 줄 하나를 끝남(done)으로 접는 보드 명령. 보드 명령의 worker-end 는 작업 중 줄만 끝내므로 worker-add 로 같은 dispatch 를 다시 연 뒤 끝낸다
// (같은 dispatch 라 줄의 at 은 그대로다). worker-add 는 항목의 대표 칸(worktree, branch)을 이 줄로 덮으므로,
// 대표가 비었거나 이 줄이었으면 끝내며 비우고(--clear), 다른 워크트리였으면 원래 대표 칸으로 되돌린다
export function foldLostCommands(id: string, item: Record<string, unknown>, row: WorkerRow & { dispatch: string }): string[][] {
  const representative = typeof item.worktree === 'string' ? item.worktree : ''
  const own = !representative || representative === row.worktree
  return [
    ['worker-add', id, row.role, '--worktree', row.worktree, '--dispatch', row.dispatch],
    ['worker-end', id, 'done', '--dispatch', row.dispatch, ...(own ? ['--clear'] : [])],
    ...(own ? [] : [['set', id, '--worktree', representative, '--branch', typeof item.branch === 'string' ? item.branch : '']]),
  ]
}

// 워크트리가 없어진 끊김 줄에 다시 띄울 일이 남았는지. 줄의 브랜치나 PR 번호로 열린 PR 이 있으면 남은 것으로 본다
export function hasOpenPr(row: WorkerRow, open: { number: number; headRefName: string }[]): boolean {
  return open.some((pr) => (Boolean(row.branch) && pr.headRefName === row.branch) || (typeof row.pr === 'number' && pr.number === row.pr))
}

// 머지 뒤 완료 보고 없이 프로세스가 끝난 worker 의 줄. 작업 중이나 끊김 줄 가운데 줄의 PR 이 머지됐고(항목의 merged-pr 에 있거나,
// done 항목의 pr 칸에 있다) 그 dispatch 가 process_exited 로 failed 가 된 줄의 dispatch 를 낸다. 루프가 이 줄을 done 으로 끝낸다.
// PR 이 머지돼 남은 일이 없으므로 끊김으로 남기지 않는다(2026-12-05 코디네이터 결정)
export function exitedAfterMerge(items: Record<string, unknown>[], rows: Json[]): Set<string> {
  const exited = new Set(rows.filter((row) => row.dispatchStatus === 'failed' && objectOr(objectOr(row.projection).stage).detail === 'process_exited').map((row) => String(row.dispatchId)))
  const numbers = (value: unknown): Set<number> => new Set((String(value ?? '').match(/\d+/g) ?? []).map(Number))
  const found = new Set<string>()
  for (const item of items) {
    const merged = numbers(item['merged-pr'])
    if (item.status === 'done') for (const pr of numbers(item.pr)) merged.add(pr)
    for (const row of boardWorkerRows(item)) {
      if ((row.status === 'working' || row.status === 'lost') && row.dispatch && exited.has(row.dispatch) && typeof row.pr === 'number' && merged.has(row.pr)) found.add(row.dispatch)
    }
  }
  return found
}
