import { isObject, jsonEqual } from "../../core/json.ts"
import type { LimitEvidence } from "../../core/model-limits.ts"
import { readClaudeLimits } from "./claude-limits.ts"
import { commonModel, readCodexLimits, type CodexLimitEvidence } from "./codex-limits.ts"
import { orcaWeekly, readCodexOrcaLimits } from "./codex-orca-limits.ts"
import { readGrokLimits } from "./grok-limits.ts"
import { limitClearedAt } from "../worker/limit-cleared.ts"
import { readAccountList, selectedClaudeAccount, selectedCodexAccount, type ClaudeAccount, type CodexAccount, type Provider } from "./worker-account.ts"

type Accounts = { claude?: ClaudeAccount | null; codex?: CodexAccount }
// 시스템 기본 계정의 id. null 은 계정을 모르는 것만 뜻한다(model-measurement 설계 「계정 기록」)
export const SYSTEM_ACCOUNT = "system-default"
// 이번 판정에서 읽은 한도. 한도 주기 기록(lib/usage/limit-cycles.ts)이 받는다. launchLimits 는 파일을 쓰지 않는다
export type LimitReading = { provider: LimitProvider; account: string | null; at: number; windows: LimitEvidence["windows"] }
// 한도를 읽는 제공자. Grok 은 Orca 계정 목록이 없어 공식 명령의 요금제 한도를 읽는다(lib/accounts/grok-limits.ts)
export type LimitProvider = Provider | "grok"

export function launchLimits(remote: boolean, now: number) {
  const accounts: Accounts = {}
  const readers = new Map<LimitProvider, (model: string) => CodexLimitEvidence>()
  let listed: { data: unknown } | undefined
  // 한 번 띄울 때 계정 선택과 한도 판정이 같은 응답을 읽는다
  function accountList(): unknown {
    return (listed ??= { data: readAccountList() }).data
  }
  function codexAccount(): CodexAccount {
    return (accounts.codex ??= selectedCodexAccount(accountList()))
  }
  function claudeAccount(): ClaudeAccount | null {
    if (!Object.hasOwn(accounts, "claude")) accounts.claude = selectedClaudeAccount(undefined, accountList())
    return accounts.claude ?? null
  }
  // 한도를 읽기 전에 계정만 묻는 곳(이어 띄우기, 라우팅 표)은 한도를 다시 읽게 하지 않는다
  function selectedOnly(provider: Provider): ClaudeAccount | CodexAccount | null {
    if (listed) return provider === "claude" ? claudeAccount() : codexAccount()
    if (provider === "codex") return (accounts.codex ??= selectedCodexAccount())
    if (!Object.hasOwn(accounts, "claude")) accounts.claude = selectedClaudeAccount()
    return accounts.claude ?? null
  }

  function reader(provider: LimitProvider): (model: string) => CodexLimitEvidence {
    const unknown = (reason: string) => () => ({ windows: [], unknown: reason })
    if (remote) return unknown("원격 worker 의 선택 계정을 확인할 수 없다")
    if (provider === "grok") {
      // 요금제 한도는 모델과 관계없이 하나라 한 판정에서 한 번만 부른다
      const evidence = readGrokLimits()
      return () => evidence
    }
    if (provider === "claude") {
      const account = claudeAccount()
      const data = accountList()
      return account ? readClaudeLimits(account, isObject(data) ? data.rateLimits : null, now) : unknown("Orca 의 선택 프로필을 확인하지 못했다")
    }
    const { home, creatorId, id } = codexAccount()
    const data = accountList()
    const rateLimits = isObject(data) ? data.rateLimits : null
    // 계정 목록을 받는 사이 Orca 가 한도를 갱신할 수 있다.
    const read =
      home && creatorId
        ? readCodexLimits(home, creatorId, now, undefined, limitClearedAt("codex"), readCodexOrcaLimits(rateLimits, id, Date.now()))
        : unknown("Orca 의 선택 계정과 기록의 귀속을 확인하지 못했다")
    // 세션 기록은 첫 턴만 읽어 오래 도는 worker 가 쓴 양이 늦게 보인다. 설정 상한은 Orca 가 조회한 주간 사용량도 함께 본다
    const weekly = home ? orcaWeekly(rateLimits, id, Date.now()) : null
    return weekly ? (model) => (commonModel(model) ? { ...read(model), weekly } : read(model)) : read
  }

  const readings: LimitReading[] = []
  function account(provider: LimitProvider): string | null {
    if (remote) return null
    if (provider === "grok") return SYSTEM_ACCOUNT
    if (provider === "claude") {
      const got = selectedOnly("claude") as ClaudeAccount | null
      return got ? (got.id ?? SYSTEM_ACCOUNT) : null
    }
    const got = selectedOnly("codex") as CodexAccount
    return got.home ? (got.id ?? SYSTEM_ACCOUNT) : null
  }

  return {
    account,
    // 읽은 한도 창을 제공자와 계정마다 낸다. 같은 창은 한 번만 낸다
    readings(): LimitReading[] {
      return readings
    },
    codexHome() {
      const fixed = process.env.ORCH_WORKER_CODEX_HOME
      return fixed === undefined ? codexAccount() : { home: fixed || null, failure: null }
    },
    read(provider: LimitProvider, model: string): CodexLimitEvidence {
      let resolve = readers.get(provider)
      if (!resolve) {
        resolve = reader(provider)
        readers.set(provider, resolve)
      }
      const evidence = resolve(model)
      if (!remote && evidence.windows.length) readings.push({ provider, account: account(provider), at: now, windows: evidence.windows })
      return evidence
    },
    changed(): boolean {
      if (remote) return false
      // 띄우기 직전에는 계정이 바뀌었는지 계정만 새로 읽어 확인한다
      const claudeChanged = Object.hasOwn(accounts, "claude") && !jsonEqual(accounts.claude, selectedClaudeAccount())
      const codexChanged = accounts.codex !== undefined && !jsonEqual(accounts.codex, selectedCodexAccount())
      return claudeChanged || codexChanged
    },
  }
}
