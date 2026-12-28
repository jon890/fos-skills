// store/notices/orphan-removed.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/orphan-removed.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/orphan-removed.json",
  summary: "루프가 꺼진 저장소에서 다른 저장소의 루프가 지운 것 가운데, 그 저장소의 메인 코디네이터에게 아직 알리지 못한 것을 적는다.",
  cleanup: "ORPHAN-REMOVED 로 알렸거나 받을 메인이 끝났으면 지운다.",
}

export type RemovedItem = {
  // 지운 시각(ISO 8601 UTC)
  at: string
  // 지운 워크트리의 실경로. 브랜치만 있던 대상이면 null 이다
  path: string | null
  // 임시 워크트리면 빈 글이다
  branch: string
  // 끝 커밋의 전체 해시. 임시 워크트리면 HEAD 다
  tip: string
  // 지운 이유. 브랜치를 지우지 못했으면 "브랜치 남김" 이 붙는다
  reason: string
  // 워크트리만 지우고 브랜치는 남았으면 true
  branch_left?: true
  // 되살리는 셸 명령. 되살릴 것이 없거나 옛 버전이 적었으면 없다
  restore?: string
}

export type OrphanRemoved = { items: RemovedItem[] }

// 형식이 다르면 던진다. 빈 기록으로 보고 덮으면 지운 것을 알리지 못한다
export function parseRemoved(value: unknown): RemovedItem[] {
  if (!isObject(value) || !Array.isArray(value.items)) throw new Error("지운 것의 알림 기록(orphan-removed.json)의 형식이 다르다")
  return value.items as RemovedItem[]
}
