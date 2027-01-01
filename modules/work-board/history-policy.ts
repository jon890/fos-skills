import type { Item } from "./board.schema.ts"

// 실제로 완료로 전환한 때만 기록한다. 이미 완료인 항목의 단계 수정은 기한을 늘리지 않는다.
export function stampCompletion(item: Item, previouslyDone: boolean, stamp: string) {
  if (item.status !== "done" || !previouslyDone) {
    delete item.completionEstimated
    delete item.completedEditAt
    if (item.status === "done") item.completedAt = stamp
    else delete item.completedAt
  } else if (item.completedAt === undefined && typeof item.stepAt === "string") {
    item.completedAt = item.stepAt
    item.completionEstimated = true
  }
}

// 순수 판정만 한다. 호출자는 보드마다 같은 잠금 아래에서 본문과 복구 사본을 각각 대조한다.
// 완료 시각이 없는 옛 항목은 마지막 단계 시각을 상한으로 사용한다. 시각을 못 읽으면 즉시 확인 대상으로 둔다.
export function historyDeadline(item: Item): number | null {
  if (item.status !== "done") return null
  const value = item.completedAt ?? item.stepAt
  const at = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN
  return Number.isFinite(at) ? at + 86_400_000 : NaN
}

type Protection = {
  approvals: boolean
  replies: boolean
  recovery: boolean
  deduplication: boolean
  statistics: boolean
  active: boolean
}

// false는 해당 원본이 이 사본과 독립임을 확인했다는 뜻이다. 누락·조회 실패는 정리 허가가 아니다.
export function classifyHistory(item: Item, now: number, protection: Protection | null) {
  const deadline = historyDeadline(item)
  if (deadline === null) return "active"
  if (!Number.isFinite(now) || !Number.isFinite(deadline) || deadline - 86_400_000 > now) return "unverified"
  if (now < deadline) return "recent"
  if (
    !protection ||
    protection.approvals !== false ||
    protection.replies !== false ||
    protection.recovery !== false ||
    protection.deduplication !== false ||
    protection.statistics !== false ||
    protection.active !== false ||
    item.handoff ||
    item["auto-undo"] ||
    item["approval-decline-handled"] ||
    item["auto-undone"] ||
    (item.workers !== undefined && (!Array.isArray(item.workers) || item.workers.some((worker) => worker?.status !== "done")))
  )
    return "protected"
  return "expired"
}
