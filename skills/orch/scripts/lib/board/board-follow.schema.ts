// store/board/board-follow.json 의 형식. 읽고 쓰는 곳은 lib/board/board-follow-state.ts 다. 설계: docs/features/board/board-follow/design.md 「연결 기록」.
// 파일 옆 잠금 안에서 읽고 rename 으로 쓴다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/board/board-follow.json",
  summary: "다른 세션이 머지한 PR 을 보드 항목에 연결할지 판정한 결과를 항목과 PR 마다 적는다.",
  cleanup: "보드에 없는 항목의 기록은 쓸 때 지운다.",
}

// pending(다음 틱에 반영), held(알리고 붙이지 않음), skipped(판정할 파일이나 새로 적용할 PR 나눔 표가 없음), ignored(orch board ignore), linked(연결함)
export type LinkState = "pending" | "held" | "skipped" | "ignored" | "linked"

export type LinkRecord = {
  state: LinkState
  // PR 을 머지한 시각(ISO 8601 UTC). 본 적 없는 PR 을 미리 무시한 기록은 빈 문자열이다
  mergedAt: string
  // 그 PR 의 머지 커밋. 설계 머지의 PR 나눔 표를 이 커밋에서 읽는다. 옛 기록에는 없다
  commit?: string
  // 바꾼 파일로 정한 단계. 판정할 파일이 없어 건너뛴 기록은 빈 목록이다
  stages: string[]
  // held 일 때의 이유
  reason?: string
  // reason 이 refused 일 때의 자세한 이유. 보드 명령의 거절이나 형식이 틀린 PR 나눔 표다
  detail?: string
  // held 일 때 그 항목의 첫 미완료 기능 단계. 이 단계가 바뀌면 다시 pending 이 된다. 그런 단계가 없거나 후보 항목이 여럿이라 보류했으면 null
  stage?: string | null
  // 알린 시각. 알리기 전에는 null 이고, 비어 있는 기록에만 알림을 보낸다
  notified: string | null
}

export type FollowState = {
  // 기준 브랜치에서 마지막으로 본 first-parent 커밋. 아직 본 것이 없으면 null
  cursor: string | null
  // 항목 id 에서, 생성 시각(createdAt)과 worker 줄이 없는 항목을 루프가 처음 본 시각으로 간다. 이보다 먼저 머지된 PR 은 기록하지 않는다
  since: Record<string, string>
  // 항목 id 와 PR 번호에서 기록으로 간다
  prs: Record<string, Record<string, LinkRecord>>
}

export const emptyFollowState = (): FollowState => ({ cursor: null, since: {}, prs: {} })

// 객체가 아니면 던진다. 객체가 아닌 칸은 빈 값이고, 칸 안의 형식은 확인하지 않는다
export function parseFollowState(value: unknown): FollowState {
  if (!isObject(value)) throw new Error("연결 기록이 객체가 아니다")
  const since = isObject(value.since) ? (value.since as FollowState["since"]) : {}
  const prs = isObject(value.prs) ? (value.prs as FollowState["prs"]) : {}
  return { cursor: typeof value.cursor === "string" ? value.cursor : null, since: { ...since }, prs: { ...prs } }
}
