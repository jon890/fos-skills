// 제공자별 토큰 판독기의 꼴. 등록표(lib/usage/session-tokens.ts)와 판독기 파일(lib/tokens-*.ts)이 함께 쓴다.
// 계약은 docs/features/routing/model-measurement/design.md 의 「토큰 판독기」 다.
import type { ModelTokens, Tokens } from "./task-cost.ts"

export type { ModelTokens, Tokens } from "./task-cost.ts"
export type Span = [number, number, "unknown"?]
export type Window = { worktree: string; from: number; until: number; activity?: Span[] }
// dispatch 기간의 토큰. 읽지 못하면 null 이다
// tokens 는 기간 전체 합이고 model_tokens 는 같은 토큰을 응답 모델마다 나눈 것이다(하위 에이전트 포함).
// models 는 본 세션의 응답이 쓴 모델이다. 하위 에이전트의 모델은 넣지 않아, 둘 이상이면 작업 도중 모델이 바뀐 것이다.
// 모델이 적히지 않은 토큰이 섞이면 model_tokens 는 null 이다
export type SessionUsage = { grokRequests?: Tokens[] | null; tokens: Tokens; model_tokens: ModelTokens | null; models: string[] }

export type TokenReader = { dispatch(w: Window): Tokens | null; usage(w: Window): SessionUsage | null }
