import { isObject } from "../../core/json.ts"

// Claude 의 활성 계정 한도와 같은 갱신 기준을 쓴다.
const STALE_MS = 30 * 60 * 1000

type Window = { used: number; resetsAt: number }
export type CodexOrcaLimits = { at: number; windows: ReadonlyMap<number, Window> }

function belongsTo(reading: Record<string, unknown>, id: string | null): boolean {
  const account = isObject(reading.usageMetadata) ? reading.usageMetadata.readingAccount : null
  return isObject(account) && account.runtime === "host" && account.accountId === id
}

function forAccount(rateLimits: Record<string, unknown>, id: string | null): Record<string, unknown> | null {
  if (isObject(rateLimits.codex) && belongsTo(rateLimits.codex, id)) return rateLimits.codex
  if (id === null || !Array.isArray(rateLimits.inactiveCodexAccounts)) return null
  const entry = rateLimits.inactiveCodexAccounts.filter(isObject).find((candidate) => candidate.accountId === id)
  return isObject(entry?.rateLimits) && belongsTo(entry.rateLimits, id) ? entry.rateLimits : null
}

export function readCodexOrcaLimits(rateLimits: unknown, id: string | null, now: number): CodexOrcaLimits | null {
  return readWindows(rateLimits, id, now)
}

// 100% 까지 읽는 주간 창
export function orcaWeekly(rateLimits: unknown, id: string | null, now: number): Window | null {
  return readWindows(rateLimits, id, now, "weekly")?.windows.get(10080) ?? null
}

export function cloudWeekly(rateLimits: unknown, id: string | null, now: number): number | null {
  return orcaWeekly(rateLimits, id, now)?.used ?? null
}

export function cloudSessionExhausted(rateLimits: unknown, id: string | null, now: number): boolean {
  return readWindows(rateLimits, id, now, "session")?.windows.get(300)?.used === 100
}

function readWindows(rateLimits: unknown, id: string | null, now: number, only?: "weekly" | "session"): CodexOrcaLimits | null {
  if (!isObject(rateLimits)) return null
  const reading = forAccount(rateLimits, id)
  if (!reading || reading.status !== "ok") return null
  const { updatedAt: at } = reading
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at > now || now - at > STALE_MS) return null

  const windows = new Map<number, Window>()
  for (const [key, expectedMinutes] of [
    ["session", 300],
    ["weekly", 10080],
    ["monthly", null],
  ] as const) {
    if (only && key !== only) continue
    const window = reading[key]
    if (window == null) continue
    if (!isObject(window)) return null
    const { usedPercent: used, resetsAt, windowMinutes: minutes } = window
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || (only ? used > 100 : used >= 100)) return null
    if (typeof resetsAt !== "number" || !Number.isSafeInteger(resetsAt) || resetsAt <= now || resetsAt > 8.64e15) return null
    if (expectedMinutes !== null) {
      if (minutes !== expectedMinutes) return null
      windows.set(expectedMinutes, { used, resetsAt })
    }
  }
  return windows.size ? { at, windows } : null
}
