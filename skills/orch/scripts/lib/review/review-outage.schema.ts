// store/merge/review-outage.json 의 형식. 읽고 쓰는 곳은 lib/review/review-outage.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/review-outage.json",
  summary: "리뷰 계정의 사용 한도로 리뷰가 실패한 것을 이미 알린 기록이며, 같은 장애로 다른 PR 이 또 실패해도 다시 알리지 않게 한다.",
  cleanup: "명령이 지우지 않고 새 장애가 덮어쓴다. 12시간이 지난 기록은 무시한다. 지워도 된다. 지우면 같은 장애를 한 번 더 알린다.",
}

export type ReviewOutage = {
  // 실패한 리뷰에서 읽은 초기화 시각들을 정렬해 `, ` 로 이은 것. 모르면 빈 문자열이다.
  // `6am` 처럼 날짜 없이 되풀이되는 값이라 at 의 시간으로도 끊는다
  key: string
  // 알린 시각(ISO 8601 UTC)
  at: string
}

// key 가 글이 아니거나 at 을 시각으로 읽지 못하면 null 이다. 부르는 쪽은 알려진 장애가 아닌 것으로 본다. 알림을 한 번 더 보내는 쪽이 안전하다
export function parseReviewOutage(value: unknown): ReviewOutage | null {
  if (!isObject(value) || typeof value.key !== "string" || !Number.isFinite(Date.parse(String(value.at)))) return null
  return { key: value.key, at: String(value.at) }
}
