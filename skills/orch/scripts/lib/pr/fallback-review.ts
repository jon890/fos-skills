// 저장소별 연동은 아직 없다. 격리 실행에서만 신뢰 목록과 매번 새로 읽는 조회기를 함께 제공한다.
import { AsyncLocalStorage } from "node:async_hooks"
import type { ReviewEvidence, ReviewTrust } from "../../core/fallback-review.ts"
import type { Fact } from "../../core/merge-readiness.ts"

type ReviewSource = {
  trust: ReviewTrust
  read: (repo: string, pr: number) => ReviewEvidence
}
const sources = new AsyncLocalStorage<ReviewSource>()

export function withReviewSource<T>(source: ReviewSource, run: () => T): T {
  return sources.run(source, run)
}

export function reviewTrust(): ReviewTrust | undefined {
  return sources.getStore()?.trust
}

export function readReviewEvidence(repo: string, pr: number): Fact<ReviewEvidence> {
  try {
    const value = sources.getStore()?.read(repo, pr)
    if (value) return { ok: true, value, head: value.current.head }
  } catch {
    // 조회 오류에 포함된 외부 응답은 출력하지 않는다.
  }
  return { ok: false, error: "최신 리뷰 증거를 읽지 못했다" }
}
