// 한도 판독 값을 초기화 주기마다 최댓값으로 쌓는다(smart-routing 스펙 REQ10).
// 계약은 docs/features/routing/smart-routing/design.md 의 「새 상태 파일」 이다.
//
// 파일 <orch 루트>/state/limit-cycles.json: 열쇠 `<제공자>\t<계정 id>\t<한도 id>\t<초기화 시각을 시 단위로 반올림한 ISO>` 에서
//     { provider, account, limit, label, max_used, first_at, last_at, resets_at } 로. 지우지 않는다(DECISION18).
//     한도 id 는 창의 limit(Codex 의 limit_id)과 창 이름을 이은 값이다(`codex 주간`). limit 이 없으면 창 이름만이다(`주간`).
//     초기화 시각은 읽을 때마다 밀리초가 조금씩 달라 시 단위로 반올림해 한 주기가 여러 열쇠로 나뉘지 않게 한다.
// 쓰기는 파일 잠금(modules/file-lock.ts) 안에서 읽고 고쳐 rename 한다. 같은 열쇠는 큰 값만 남기므로 쓰는 순서가 결과를 바꾸지 않는다.
// 부르는 곳: 띄우기(worker/launch-worker.ts)가 한도를 읽은 뒤, 상주 루프의 loop/steps/limit-cycles.ts(30분마다).
// 쓰기 실패는 부르는 쪽이 LIMIT-CYCLES-FAIL 한 줄로 남기고 원래 동작을 계속한다.
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import type { LimitReading } from "../accounts/launch-limits.ts"
import { ensure, pathOf } from "../paths.ts"

export type LimitCycle = { provider: string; account: string; limit: string; label: string; max_used: number; first_at: string; last_at: string; resets_at: string }
export type LimitCycles = Record<string, LimitCycle>
const FILE = "limit-cycles.json"
const HOUR = 3600_000

export const limitId = (window: { label: string; limit?: string }): string => (window.limit ? `${window.limit} ${window.label}` : window.label)
export const roundedReset = (resetsAt: number): number => Math.round(resetsAt / HOUR) * HOUR
export const cycleKey = (provider: string, account: string, limit: string, resetsAt: number): string => [provider, account, limit, new Date(roundedReset(resetsAt)).toISOString()].join("\t")

export function readLimitCycles(repo: string): LimitCycles {
  try {
    const data = JSON.parse(readFileSync(join(pathOf("state", repo), FILE), "utf8"))
    return data && typeof data === "object" && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

// 읽은 값을 열쇠마다 합친다. 계정을 모르는 판독과 사용량이 없는 창은 남기지 않는다
export function mergeReadings(cycles: LimitCycles, readings: LimitReading[]): LimitCycles {
  const next = { ...cycles }
  for (const reading of readings) {
    if (!reading.account) continue
    for (const window of reading.windows) {
      if (window.used === null || !Number.isFinite(window.used) || window.resetsAt === null || !Number.isFinite(window.resetsAt)) continue
      const limit = limitId(window)
      const key = cycleKey(reading.provider, reading.account, limit, window.resetsAt)
      const at = new Date(reading.at).toISOString()
      const old = next[key]
      next[key] = old
        ? { ...old, max_used: Math.max(old.max_used, window.used), first_at: old.first_at < at ? old.first_at : at, last_at: old.last_at > at ? old.last_at : at }
        : {
            provider: reading.provider,
            account: reading.account,
            limit,
            label: window.label,
            max_used: window.used,
            first_at: at,
            last_at: at,
            resets_at: new Date(roundedReset(window.resetsAt)).toISOString(),
          }
    }
  }
  return next
}

export function recordLimitCycles(repo: string, readings: LimitReading[]): void {
  if (!readings.some((r) => r.account && r.windows.some((w) => w.used !== null))) return
  const file = join(ensure("state", repo), FILE)
  withFileLock(file, () => {
    const next = mergeReadings(readLimitCycles(repo), readings)
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(next, null, 1)}\n`)
    renameSync(temp, file)
  })
}

// 여러 저장소의 기록을 열쇠마다 합친다. 같은 계정을 여러 저장소의 루프가 읽어 저장소마다 따로 쌓이기 때문이다. max_used 는 큰 값을 쓴다
export function combineCycles(all: LimitCycles[]): LimitCycles {
  const out: LimitCycles = {}
  for (const cycles of all)
    for (const [key, cycle] of Object.entries(cycles)) {
      const old = out[key]
      out[key] = !old
        ? cycle
        : {
            ...old,
            max_used: Math.max(old.max_used, cycle.max_used),
            first_at: old.first_at < cycle.first_at ? old.first_at : cycle.first_at,
            last_at: old.last_at > cycle.last_at ? old.last_at : cycle.last_at,
          }
    }
  return out
}

export function isAccountCycle(c: { provider: string; limit: string; label: string }): boolean {
  if (c.provider === "claude") return c.limit === "주간"
  if (c.provider === "codex") return c.limit === "codex 주간"
  if (c.provider === "grok") return c.label === "주간" || c.label === "월간"
  return false
}

// dispatch 기간을 이 제공자 계정 한도 주기의 초기화 시각에서 나눌 곳
export function resetCuts(cycles: LimitCycle[], provider: string, from: number, until: number): number[] {
  return [
    ...new Set(
      cycles
        .filter((c) => c.provider === provider && isAccountCycle(c))
        .map((c) => Date.parse(c.resets_at))
        .filter((t) => t > from && t < until),
    ),
  ].sort((a, b) => a - b)
}
