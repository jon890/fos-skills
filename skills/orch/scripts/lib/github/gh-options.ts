// gh() 가 받는 옵션과 돌려주는 결과의 타입. gh-call.ts 와 gh-rest.ts 가 서로 import 하지 않게 따로 둔다
import type { BudgetOptions } from "./gh-budget.ts"
import type { RateLimitedResult } from "./gh-rate-limit.ts"

export type GhOptions = { host?: string; cwd?: string; timeoutMs?: number; killSignal?: NodeJS.Signals; cache?: boolean; repoFromCwd?: boolean; hostLoginOnly?: boolean } & Pick<
  BudgetOptions,
  "cacheKey" | "ttlSeconds" | "refresh" | "prHistory" | "freshSince" | "lookup"
>

// 다른 호스트를 글에서 골랐을 때 환경 토큰을 보내지 않고 그 호스트의 gh 로그인을 쓴다.
export const storedGitHubLogin = { GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined }

// 이번 틱에 연결 실패가 있어 실행 없이 끝낸 결과다. lib/github/gh-port.ts 가 실패 종류(skipped)로 읽는다
export type GhResult = RateLimitedResult & { skipped?: true }
