// 응답(턴) 목록을 기간 합과 모델별 토큰으로 모은다. 세 판독기가 같이 쓴다. 뜻은 core/token-reader.ts 의 SessionUsage 다
import type { ModelTokens, SessionUsage, Tokens } from "../../core/token-reader.ts"

export type UsageTurn = { model: string | null; tokens: Tokens; sub?: boolean }

const KEYS = ["input", "output", "cache_read", "cache_write"] as const

// 항목마다 더한다. 모든 턴이 주지 않은 항목(null)만 null 이다
function add(total: Tokens, tokens: Tokens): void {
  for (const key of KEYS) if (tokens[key] !== null) total[key] = (total[key] ?? 0) + tokens[key]!
}

const empty = (): Tokens => ({ input: null, output: null, cache_read: null, cache_write: null })
const spent = (tokens: Tokens) => KEYS.some((key) => (tokens[key] ?? 0) > 0)

export function usageOf(turns: UsageTurn[]): SessionUsage | null {
  if (!turns.length) return null
  const tokens = empty()
  const models = new Set<string>()
  const byModel: ModelTokens = {}
  let unnamed = false
  for (const turn of turns) {
    add(tokens, turn.tokens)
    if (!turn.model) {
      if (spent(turn.tokens)) unnamed = true
      continue
    }
    add((byModel[turn.model] ??= empty()), turn.tokens)
    if (!turn.sub && spent(turn.tokens)) models.add(turn.model)
  }
  return { tokens, model_tokens: unnamed || !Object.keys(byModel).length ? null : byModel, models: [...models].sort() }
}
