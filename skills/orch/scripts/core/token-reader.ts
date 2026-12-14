// 제공자별 토큰 판독기의 꼴. 등록표(lib/usage/session-tokens.ts)와 판독기 파일(lib/tokens-*.ts)이 함께 쓴다.
// 계약은 docs/features/smart-routing/design.md 의 「토큰 판독기」 다.
import type { Tokens } from './task-cost.ts'

export type { Tokens } from './task-cost.ts'
export type Window = { worktree: string; from: number; until: number }
// dispatch 기간의 토큰. 읽지 못하면 null 이다
export type TokenReader = { dispatch(w: Window): Tokens | null }
