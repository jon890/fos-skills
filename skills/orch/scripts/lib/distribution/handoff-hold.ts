// 다른 인스턴스로 넘기려고 표시했거나 넘기는 중인 기능인지 본다. 상주 루프가 그 기능의 worker 를 되돌리거나 다시 띄우지 않게 하려는 것이다.
// 설계: docs/features/orch/instance-distribution/design.md 「인계 준비 표시」. 2026-12-07 다른 저장소에서, 인계하려고 닫은 worker 를
// 루프가 "PR 을 열기 전에 완료 보고가 왔다" 로 보고 같은 워크트리에 다섯 번 다시 띄웠다.
// 쓰는 곳: loop/completion-watch.ts(완료 보고 뒤 되돌리기), loop/steps/launch-queue.ts(대기 목록 재시도), worker/launch-worker.ts(이슈 없는 항목의 시작).
import { existsSync } from "node:fs"
import { itemById } from "../../core/board-details.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { boardPath } from "../board/board-file.ts"
import { readBoard } from "../board/board.ts"
import { finished, handoffDir, readRecords } from "./handoff-records.ts"
import { existsMoved } from "../folder-paths.ts"
import { rethrowUnavailable } from "../folder-place.ts"

export type Hold = { item: string; handoff: string }

// 보드 항목을 id, worker 줄의 워크트리나 dispatch, 브랜치 순서로 찾고 그 항목의 끝나지 않은 인계 기록(준비 표시 포함)을 돌려준다.
// 인계 기록이 하나도 없는 저장소에서는 보드를 읽지 않는다. 보드나 기록을 읽지 못하면 막지 않는다(null)
export function handoffHold(repo: string, where: { item?: string | null; worktree?: string | null; dispatch?: string | null; branch?: string | null }): Hold | null {
  if (!handoffDir(repo).read(existsSync)) return null
  try {
    const active = readRecords(repo).filter((record) => !finished(record))
    if (active.length === 0 || !existsMoved(boardPath(repo))) return null
    const items = readBoard(boardPath(repo)) as Array<Record<string, unknown>>
    const item =
      itemById(items, where.item) ??
      items.find((row) => boardWorkerRows(row).some((worker) => (where.worktree && worker.worktree === where.worktree) || (where.dispatch && worker.dispatch === where.dispatch))) ??
      (where.branch ? items.find((row) => row.branch === where.branch) : undefined)
    if (!item) return null
    const issue = typeof item.issue === "string" ? item.issue : ""
    const record = active.find((r) => r.item === item.id || (issue !== "" && r.issue === issue))
    return record ? { item: String(item.id), handoff: record.id } : null
  } catch (error) {
    rethrowUnavailable(error)
    return null
  }
}
