// 클라우드용 계정의 `orca account list` 답. 선택한 계정은 따로 두고, 클라우드용 계정의 한도는 쉬는 계정 칸에 넣는다.
// 이 파일을 읽으면 별도 인증 변수도 비워진다(usage-limits.ts)
import { claudeRateLimits } from "./usage-limits.ts"

export const CLOUD_ACCOUNT = "cloud-account"

type Limits = { now: number; weekly?: number; session?: number; fable?: number; updatedAt?: number; resetsAt?: number; status?: string }

export function accountList(home: string, { now, weekly = 10, session = 5, fable, updatedAt = now, resetsAt = now + 3_600_000, status = "ok" }: Limits) {
  const window = (used: number) => ({ usedPercent: used, resetsAt })
  const rateLimits = { status, updatedAt, weekly: window(weekly), session: window(session), ...(fable === undefined ? {} : { fableWeekly: window(fable) }) }
  return {
    claude: {
      activeAccountId: "daily-account",
      accounts: [
        { id: "daily-account", home: `${home}-daily`, authMethod: "subscription-oauth" },
        { id: CLOUD_ACCOUNT, home, authMethod: "subscription-oauth" },
      ],
    },
    rateLimits: { claude: claudeRateLimits("daily-account", 1), inactiveClaudeAccounts: [{ accountId: CLOUD_ACCOUNT, rateLimits }] },
  }
}
