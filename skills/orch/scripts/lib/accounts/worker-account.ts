import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { isObject } from "../../core/json.ts"
import { homeOf, profilesRoot } from "./claude-profile.ts"
import { orcaJson } from "../orca.ts"

export type Provider = "claude" | "codex"
type AccountList = { id: string | null; accounts: Record<string, unknown>[]; result: Record<string, unknown> }
export type ClaudeAccount = { id: string | null; home: string; configDir: string | undefined }
export type CodexAccount = { id: string | null; home: string | null; creatorId: string | null; failure: string | null }

const accountId = (value: unknown): value is string => typeof value === "string" && /^[\w-]+$/.test(value)

export function parseAccountList(data: unknown, provider: Provider): AccountList | null {
  if (!isObject(data)) return null
  const result = Object.hasOwn(data, provider) ? data[provider] : data
  if (!isObject(result)) return null
  const runtime = result.activeAccountIdsByRuntime
  if (Object.hasOwn(result, "activeAccountIdsByRuntime") && !isObject(runtime)) return null
  const id = isObject(runtime) && Object.hasOwn(runtime, "host") ? runtime.host : result.activeAccountId
  if (id !== null && !accountId(id)) return null
  const accounts = Array.isArray(result.accounts) ? result.accounts.filter(isObject) : []
  return { id, accounts, result }
}

// 제공자를 주면 계정만 읽는다. 안 주면 두 제공자의 계정과 한도(rateLimits)를 함께 읽는다.
// 함께 읽는 응답은 Orca 가 오래된 한도를 다시 읽느라 최대 10초를 기다릴 수 있어 제한 시간을 더 준다
export function readAccountList(provider?: Provider): unknown {
  const response = orcaJson<unknown>(["account", "list", ...(provider ? ["--agent", provider] : [])], { timeoutMs: provider ? 10_000 : 25_000 })
  return response.ok ? response.data : null
}

function absoluteHome(value: string): string | null {
  if (isAbsolute(value)) return resolve(value)
  if (value.startsWith("~/")) return resolve(homedir(), value.slice(2))
  return null
}

function providerId(account: Record<string, unknown>): string | null {
  const { workspaceAccountId: workspace, providerAccountId: provider } = account
  if ((workspace != null && !accountId(workspace)) || (provider != null && !accountId(provider))) return null
  if (workspace && provider && workspace !== provider) return null
  return (workspace ?? provider ?? null) as string | null
}

export function selectedCodexAccount(data: unknown = readAccountList("codex")): CodexAccount {
  const selected = parseAccountList(data, "codex")
  const fail = (failure: string): CodexAccount => ({ home: null, id: null, creatorId: null, failure })
  if (!selected) return fail("Orca 가 새 worker 에 쓸 Codex 계정을 확인하지 못했")
  const { id, accounts, result } = selected
  const system = isObject(result.systemDefault) ? result.systemDefault : {}
  const chosen = id === null ? [system] : accounts.filter((a) => a.id === id)
  const home =
    id === null
      ? process.env.ORCH_SYSTEM_CODEX_HOME || join(homedir(), ".codex")
      : join(process.env.ORCA_CODEX_ACCOUNTS || join(homedir(), "Library/Application Support/Orca/codex-accounts"), id, "home")
  if (id !== null && !existsSync(home)) return fail("Orca 의 Codex 계정 홈을 찾지 못했")
  const creator = chosen.length === 1 ? providerId(id === null ? { providerAccountId: chosen[0].providerAccountId } : chosen[0]) : null
  // 하나의 세션 생성 ID 를 둘 이상의 Orca 계정이 쓰면 기록의 실제 계정을 알 수 없다.
  const others = id === null ? accounts : [...accounts.filter((a) => a.id !== id), system]
  const duplicate = creator !== null && others.some((a) => a.workspaceAccountId === creator || a.providerAccountId === creator)
  return { home, id, creatorId: duplicate ? null : creator, failure: null }
}

// 선택 여부와 관계없이 id 로 고른 관리 계정. 없거나 구독 로그인이 아니면 null 이다
export function managedClaudeAccount(id: string, data: unknown): (ClaudeAccount & { configDir: string }) | null {
  const matches = parseAccountList(data, "claude")?.accounts.filter((account) => account.id === id) ?? []
  const [account] = matches
  if (matches.length !== 1 || account.authMethod !== "subscription-oauth" || typeof account.home !== "string") return null
  const home = absoluteHome(account.home)
  return home ? { id, home, configDir: home } : null
}

export function selectedClaudeAccount(root = profilesRoot(), data: unknown = readAccountList("claude")): ClaudeAccount | null {
  const selected = parseAccountList(data, "claude")
  if (!selected) return null
  const { id, accounts, result } = selected
  const matches = accounts.filter((a) => a.id === id)
  const managed = matches.length === 1 ? matches[0] : undefined
  if (id !== null && managed?.authMethod !== "subscription-oauth") return null
  const home = id === null ? result.systemDefaultHome : managed?.home
  // 시스템 기본 실행은 Orca 가 CLAUDE_CONFIG_DIR 을 넣지 않는 표준 홈만 확인할 수 있다.
  if (typeof home !== "string" || !home.trim()) return null
  const fileHome = absoluteHome(home)
  if (!fileHome || (id === null && home !== join(homedir(), ".claude"))) return null
  try {
    const marker = readFileSync(join(root, "selected-host"), "utf8").trim()
    const markedHome = absoluteHome(marker) ?? (accountId(marker) ? resolve(homeOf(root, marker)) : null)
    if (marker && markedHome !== fileHome) return null
    if (!marker && id !== null) return null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null
  }
  return { id, home: fileHome, configDir: id === null ? undefined : home }
}
