// Claude 한도는 Orca 가 계산해 `orca account list` 의 result.rateLimits 로 내는 값을 읽는다.
// Orca 1.4.315 는 모델별 주간 창 가운데 Fable 만 낸다. Sonnet, Opus 주간 창은 없다.
import { isObject } from "../../core/json.ts"
import type { LimitEvidence, LimitWindow } from "../../core/model-limits.ts"
import { parseModel } from "./model-generation.ts"
import type { ClaudeAccount } from "./worker-account.ts"

// 테스트는 이 목록으로 바깥 환경을 비운다(tests/fixtures/usage-limits.ts)
export const AUTH_ENV = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "MINIMAX_API_KEY",
  "KIMI_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_CUSTOM_OAUTH_URL",
]
// Orca 는 한도를 기본 15분마다 다시 읽고, 30분이 지난 값은 계정 전환 판단에 쓰지 않는다(1.4.315)
const STALE_MS = 30 * 60 * 1000
// 쉬는 계정은 Orca 가 한 시간 넘게 다시 읽지 않기도 한다(2026-12-24 확인). 이 시간 안의 마지막 값은 idle 로 읽을 때 쓴다
const IDLE_STALE_MS = 24 * 60 * 60 * 1000
export const WINDOWS = [
  { key: "weekly", label: "주간", model: undefined },
  { key: "session", label: "5시간", model: undefined },
  { key: "fableWeekly", label: "fable 주간", model: "fable" },
]

type Bucket = LimitWindow & { model?: string }

const usageAccount = (limits: Record<string, unknown>, key: "readingAccount" | "attemptedAccount"): unknown => (isObject(limits.usageMetadata) ? limits.usageMetadata[key] : undefined)
const isHost = (account: unknown, id: string | null): boolean => isObject(account) && account.runtime === "host" && account.accountId === id

// 새 worker 가 쓸 계정의 값만 고른다. 활성 계정의 값이 아니면 쉬는 계정의 값을 본다
export function accountLimits(rateLimits: unknown, id: string | null): Record<string, unknown> | null {
  if (!isObject(rateLimits)) return null
  const active = rateLimits.claude
  if (isObject(active) && isHost(usageAccount(active, "readingAccount"), id)) return active
  if (id === null || !Array.isArray(rateLimits.inactiveClaudeAccounts)) return null
  const inactive = rateLimits.inactiveClaudeAccounts.filter(isObject).find((entry) => entry.accountId === id)
  return isObject(inactive?.rateLimits) ? inactive.rateLimits : null
}

const otherAuth = (): boolean => AUTH_ENV.some((key) => process.env[key])

// Orca 가 이 계정을 아예 모르는지. 다시 켜진 Orca 는 쉬는 계정의 값을 잊는다.
// 읽으려다 실패한 활성 계정은 readingAccount 없이 attemptedAccount 만 남으므로(1.4.315) 모르는 것으로 보지 않는다.
// 별도 인증 환경에서 막힌 것은 Orca 가 다시 읽어도 풀리지 않아 여기 들지 않는다
export function limitsForgotten(rateLimits: unknown, id: string): boolean {
  if (otherAuth() || !isObject(rateLimits)) return false
  const active = rateLimits.claude
  if (isObject(active) && (["readingAccount", "attemptedAccount"] as const).some((key) => isHost(usageAccount(active, key), id))) return false
  return Array.isArray(rateLimits.inactiveClaudeAccounts) && !rateLimits.inactiveClaudeAccounts.some((entry) => isObject(entry) && entry.accountId === id)
}

// idle 은 활성 계정이 아닐 수 있는 계정을 읽을 때 준다. 하루 안의 값을 쓰고, 초기화 시각이 지난 주간 창은 새 주기가 시작돼 여유가 있는 것으로 본다
export function readClaudeLimits(account: ClaudeAccount, rateLimits: unknown, now: number, options: { idle?: boolean } = {}): (model: string) => LimitEvidence {
  const unknown = (reason: string) => () => ({ windows: [], unknown: reason })
  // 호출한 셸의 별도 인증 환경을 새 worker 에서 쓸 값으로 확인할 수 없다.
  if (otherAuth()) return unknown("별도 인증 환경 변수가 있어 새 worker 의 계정을 확인할 수 없다")
  const limits = accountLimits(rateLimits, account.id)
  if (!limits) return unknown("Orca 의 한도가 이 계정의 값인지 확인하지 못했다")
  const fresh = typeof limits.updatedAt === "number" && now - limits.updatedAt <= (options.idle ? IDLE_STALE_MS : STALE_MS)
  const stale = limits.status !== "ok" ? "Orca 가 이 계정의 한도를 읽지 못한 상태다" : fresh ? null : `Orca 의 한도 값이 ${options.idle ? "하루" : "30분"}보다 오래됐거나 갱신 시각이 없다`
  let weekly = false
  const buckets = WINDOWS.flatMap(({ key, label, model }): Bucket[] => {
    const raw = limits[key]
    if (!isObject(raw)) return []
    const { usedPercent: used, resetsAt } = raw
    // 초기화 시각이 지난 값은 지난 주기의 사용률이다
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return []
    if (resetsAt <= now) {
      if (options.idle && key === "weekly") weekly = true
      return []
    }
    // 한 주기 안에서 사용률은 줄지 않는다. 믿기 어려운 값이어도 다 쓴 창은 남긴다
    if (stale && used < 100) return []
    if (key === "weekly") weekly = true
    return [{ label, used, resetsAt, model }]
  })
  return (model) => {
    const family = parseModel(model)?.family
    const windows = buckets.filter((window) => !window.model || window.model === model || window.model === family)
    if (stale) return { windows, unknown: stale }
    // 전체 주간 창이 없으면 남은 창이 비어 있어도 여유가 있다고 볼 수 없다
    return weekly ? { windows } : { windows, unknown: "Orca 가 지금 주기의 주간 한도를 주지 않았다" }
  }
}
