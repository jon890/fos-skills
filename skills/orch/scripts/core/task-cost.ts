// 작업 하나의 토큰을 단가표로 API 정가 비용으로 바꾼다. 계약은 docs/features/routing/model-measurement/design.md 의 「단가표」 다.
//     토큰이 null 인 항목(제공자가 주지 않음)과 단가가 `-`(null) 인 항목은 더하지 않는다.
//     토큰이 있는데 단가가 비었거나(undefined) 표에 모델이 없으면 "단가 없음" 이다. 토큰 기록 자체가 없으면 "토큰 기록 없음" 이다.
// 옛 Codex 기록 보정(recordTokens): 스펙 DECISION6. 기록에 tokens_reader 가 없고 tokens_source 가 session 이며 dispatch 가 모두 Codex 면
//     홈 중복 수(factor)로 나눈다. Claude 와 Codex 가 섞인 옛 기록은 Codex 몫만 나눌 수 없어 "토큰 기록 없음" 으로 본다.
//     orca-usage 에서 읽은 기록은 Codex 홈을 돌지 않아 나누지 않는다.
import { canonicalModel, usedModel } from "./model-names.ts"

export type Tokens = { input: number | null; output: number | null; cache_read: number | null; cache_write: number | null }
// 항목 값: 숫자는 1M 토큰당 달러, null 은 받지 않는 항목(`-`), undefined 는 모르는 값
export type Price = { input?: number | null; output?: number | null; cache_read?: number | null; cache_write?: number | null }
export type Prices = Map<string, Price>
export const NO_PRICE = "단가 없음"
export const NO_TOKENS = "토큰 기록 없음"
export const NO_REQUESTS = "요청별 사용량 미확인"
export type Missing = { value: null; reason: typeof NO_PRICE | typeof NO_TOKENS | typeof NO_REQUESTS }
export type Cost = { value: number } | Missing

const KEYS = ["input", "output", "cache_read", "cache_write"] as const
const count = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0

export function tokenCost(tokens: Tokens | null | undefined, model: string | null | undefined, prices: Prices, requests?: Tokens[] | null): Cost {
  if (!tokens || !KEYS.some((k) => count(tokens[k]))) return { value: null, reason: NO_TOKENS }
  const price = prices.get(canonicalModel(model) ?? "")
  if (!price) return { value: null, reason: NO_PRICE }
  let charged = tokens
  if (canonicalModel(model) === "grok-4.7") {
    // 요청별 기본 단가로 환산할 토큰 수만 만든다. 화면과 기록에 쓰는 실제 토큰은 그대로 둔다.
    if (!requests?.length) return { value: null, reason: NO_REQUESTS }
    const billed: Tokens = { input: 0, cache_read: 0, output: 0, cache_write: 0 }
    for (const request of requests) {
      if (!count(request.input) || !count(request.cache_read) || !count(request.output)) return { value: null, reason: NO_REQUESTS }
      const factor = request.input + request.cache_read >= 200000 ? 2 : 1
      for (const key of KEYS) billed[key]! += (request[key] ?? 0) * factor
    }
    charged = billed
  }
  let total = 0
  for (const key of KEYS) {
    const n = charged[key]
    if (!count(n)) continue
    const rate = price[key]
    if (rate === null) continue
    if (rate === undefined) {
      if (n === 0) continue
      return { value: null, reason: NO_PRICE }
    }
    total += n * rate
  }
  return { value: total / 1_000_000 }
}

// 모델별 토큰. 세션 기록의 응답마다 모델을 읽을 수 있을 때만 있다
export type ModelTokens = Record<string, Tokens>

// 실행 하나의 비용. 모델별 토큰이 있으면 모델마다 그 단가로 더하고, 없으면 실행의 토큰 전체를 model 단가로 계산한다
export function dispatchCost(run: { grokRequests?: Tokens[] | null; tokens?: Tokens | null; model_tokens?: ModelTokens | null }, model: string | null | undefined, prices: Prices): Cost {
  const parts = Object.entries(run.model_tokens ?? {})
  if (!parts.length) return tokenCost(run.tokens, model, prices, run.grokRequests)
  let total: number | null = null
  for (const [name, tokens] of parts) {
    const cost = tokenCost(tokens, name, prices, run.grokRequests)
    if (cost.value === null) {
      if (cost.reason === NO_TOKENS) continue
      return cost
    }
    total = (total ?? 0) + cost.value
  }
  return total === null ? { value: null, reason: NO_TOKENS } : { value: total }
}

type RecordLike = {
  tokens?: Tokens | null
  tokens_source?: string | null
  tokens_reader?: number | null
  dispatches: Array<{
    agent?: string | null
    effective?: { agent?: string | null; model?: string | null } | null
    model?: string | null
    models?: string[] | null
    opened_pr?: boolean
    tokens?: Tokens | null
    model_tokens?: ModelTokens | null
  }>
}
export const isLegacyReader = (record: RecordLike): boolean => record.tokens_reader == null

// 머리 주석의 「옛 Codex 기록 보정」. factor 는 부르는 쪽이 남긴 값이나 그때 잰 값으로 준다(lib/usage/codex-token-factor.ts). null 이면 나누지 않는다
export function recordTokens(record: RecordLike, factor: number | null): Tokens | null {
  const tokens = record.tokens
  if (!tokens) return null
  if (!isLegacyReader(record) || record.tokens_source !== "session") return tokens
  const agents = new Set(record.dispatches.map((d) => d.effective?.agent ?? d.agent ?? null))
  if (!agents.has("codex")) return tokens
  if (agents.size > 1) return null
  const by = factor && factor > 0 ? factor : 1
  const div = (v: number | null) => (v == null ? null : v / by)
  return { input: div(tokens.input), output: div(tokens.output), cache_read: div(tokens.cache_read), cache_write: div(tokens.cache_write) }
}

// 작업 하나의 비용(model-measurement 스펙 DECISION5). dispatch 마다 토큰이 있으면 그 dispatch 의 모델 단가로 나눠 더한다.
// 다시 띄우거나 이어 받아 모델이 바뀐 PR 을 PR 을 연 모델 단가로만 계산하지 않으려는 것이다. 한 dispatch 라도 단가가 없으면 "단가 없음" 이다.
// dispatch 별 토큰이 없는 옛 기록은 보정한 PR 토큰(recordTokens)을 PR 을 연 모델 단가로 계산한다
export function recordCost(record: RecordLike, factor: number | null, prices: Prices): Cost {
  if (record.dispatches.length && record.dispatches.every((d) => d.tokens)) {
    let total: number | null = null
    for (const d of record.dispatches) {
      const cost = dispatchCost(d, usedModel(d), prices)
      if (cost.value === null) {
        if (cost.reason === NO_TOKENS) continue
        return cost
      }
      total = (total ?? 0) + cost.value
    }
    return total === null ? { value: null, reason: NO_TOKENS } : { value: total }
  }
  if (record.dispatches.length > 1 && record.dispatches.some((d) => canonicalModel(usedModel(d)) === "grok-4.7")) return { value: null, reason: NO_REQUESTS }
  const opener = record.dispatches.find((d) => d.opened_pr) ?? record.dispatches[0]
  return tokenCost(recordTokens(record, factor), opener ? usedModel(opener) : null, prices)
}
