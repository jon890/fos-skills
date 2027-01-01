// 저장소별 연동은 아직 없다. 격리 실행에서만 신뢰 목록과 매번 새로 읽는 조회기를 함께 제공한다.
import { readKeys } from "../../core/config-zone.ts"
import { rulesRequire } from "../../core/checks.ts"
import { requiredRulesOf } from "../../core/queue-settings.ts"
import { ruleChecks } from "../github/gh.ts"
import { loadConfig } from "../config.ts"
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
    const source = sources.getStore()
    const value = source?.read(repo, pr)
    if (source && value && Array.isArray(value.labels) && Array.isArray(value.files)) {
      const config = loadConfig(repo)
      const configured = readKeys(config, "queue", ["required"], { reader: "required-names" }).required
      let names: string[]
      if (configured === undefined) {
        const [host, owner, name] = source.trust.repository.split("/")
        const rules = ruleChecks(host, owner + "/" + name, value.current.baseBranch, { reportDetails: true })
        if (!rules.ok || rules.planLimited) return { ok: false, error: "기준 브랜치의 필수 검사 규칙을 확인하지 못했다" }
        names = rules.names
      } else names = typeof configured === "string" ? configured.split(",").filter(Boolean) : configured
      const ruled = rulesRequire(requiredRulesOf(config), value.labels, value.files)
      if (![...names, ...ruled].every((name) => value.requiredChecks.some((row) => row.name === name))) return { ok: false, error: "현재 PR의 필수 검사 결과가 빠졌다" }
      return { ok: true, value, head: value.current.head }
    }
  } catch {
    // 조회 오류에 포함된 외부 응답은 출력하지 않는다.
  }
  return { ok: false, error: "최신 리뷰 증거를 읽지 못했다" }
}
