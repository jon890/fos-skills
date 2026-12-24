// 알려진 리뷰 장애: 상주 루프의 CI 감시(loop/steps/ci.ts)가 리뷰 계정의 사용 한도로만 실패한 PR 을 코디네이터에게 알린 기록.
// 한도는 PR 하나가 아니라 리뷰 계정 전체의 장애라, 같은 장애로 다른 PR 이나 새 HEAD 가 또 실패해도 다시 알리지 않는다.
//
// 기록은 하나다. 형식은 review-outage.schema.ts 가 정의한다. key 는 outageKey 의 값이다.
// 같은 key 의 기록이 OUTAGE_SEC 안에 있으면 알려진 장애다. 초기화 시각이 「6am」 처럼 날짜 없이 되풀이되므로 시간으로도 끊는다.
// 읽거나 쓰지 못하면 알려진 장애가 아닌 것으로 본다. 알림을 한 번 더 보내는 쪽이 안전하다
import { jsonOf, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseReviewOutage, type ReviewOutage } from "./review-outage.schema.ts"

export const OUTAGE_SEC = 12 * 60 * 60

const fileOf = (repo: string) => stateFile(repo, "review-outage.json")

export function outageKey(resets: readonly string[]): string {
  return [...resets].sort().join(", ")
}

export function knownReviewOutage(repo: string, resets: readonly string[], now = Date.now()): boolean {
  const saved = parseReviewOutage(jsonOf(fileOf(repo)))
  return saved !== null && saved.key === outageKey(resets) && now - Date.parse(saved.at) < OUTAGE_SEC * 1000
}

export function recordReviewOutage(repo: string, resets: readonly string[], now = Date.now()): void {
  try {
    const outage: ReviewOutage = { key: outageKey(resets), at: new Date(now).toISOString() }
    saveText(fileOf(repo), `${JSON.stringify(outage)}\n`)
  } catch (e) {
    console.error(`review-outage: 기록을 쓰지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
}
