// 계정과 파일을 읽는 쪽에서 모델에 적용할 창만 넘긴다.
// limit 은 제공자의 한도 id 다(Codex 의 limit_id, 기본 한도는 `codex`). 모르는 제공자는 비운다. 한도 주기 기록(lib/usage/limit-cycles.ts)이 창을 가르는 데 쓴다
// resetsAt 이 null 이면 풀리는 시각을 모르는 소진이다(크레딧 소진). reached 가 true 일 때만 소진이고, 읽는 쪽이 풀린 것을 확인하면 창을 빼서 넘긴다
// alertedAt 은 풀리는 시각을 모르는 소진에 Orca 경보가 알린 초기화 시각이다. 그때 실제로 풀리는지는 확인하지 못해 안내에만 쓰고 판정에는 쓰지 않는다
export type LimitWindow = { label: string; used: number | null; resetsAt: number | null; reached?: boolean; limit?: string; alertedAt?: number; usageCap?: number }
// weekly 는 세션 기록 밖에서 읽은 Codex 공통 주간 사용량이다(Orca 의 조회). 설정 상한과 비교할 때만 쓰고 제공자의 소진 판정에는 쓰지 않는다
export type LimitEvidence = { windows: LimitWindow[]; unknown?: string; weekly?: WeeklyUsage }
export type WeeklyUsage = { used: number; resetsAt: number }

const WEEKLY_LABEL = "주간"
const CODEX_LIMIT = "codex"
// 초기화 시각은 읽을 때마다 몇 초씩 다르다. 이보다 크게 다르면 다른 주기다
const SAME_CYCLE_MS = 60 * 60 * 1000

export const sameCycle = (a: number, b: number): boolean => Math.abs(a - b) <= SAME_CYCLE_MS

// Codex 공통 주간 사용량. 아는 값이 없으면 null 이다. 초기화 시각이 지났는지는 blockedWindows 가 본다.
// 한 주기 안에서 사용량은 늘기만 하므로 가장 큰 값을 쓴다. 지금 주기는 Orca 의 조회와 recent(앞서 읽은 값) 가운데 늦은 것이 정한다.
// 세션 기록은 창의 시각이 어긋날 수 있어, 더 늦은 주기의 낮은 값이 보여도 새 주기로 보지 않는다. 그렇게 보면 이미 이른 상한이 풀린다. 더 높은 값이면 쓴다.
// Orca 의 조회와 recent 가 없거나 초기화 시각이 지났으면 세션 기록의 가장 늦은 주기를 쓴다
export function weeklyUsage(evidence: LimitEvidence, now: number, recent: WeeklyUsage | null = null): WeeklyUsage | null {
  const recorded = evidence.windows.flatMap(({ label, limit, used, resetsAt }) => (label === WEEKLY_LABEL && limit === CODEX_LIMIT && used !== null && resetsAt !== null ? [{ used, resetsAt }] : []))
  const trusted = [evidence.weekly, recent].filter((one): one is WeeklyUsage => !!one)
  const latest = (list: WeeklyUsage[]) => list.reduce<WeeklyUsage | null>((best, one) => (best && best.resetsAt >= one.resetsAt ? best : one), null)
  const all = [...recorded, ...trusted]
  const cycle = latest(trusted.filter(({ resetsAt }) => resetsAt > now)) ?? latest(all)
  if (!cycle) return null
  return all.filter(({ resetsAt }) => sameCycle(resetsAt, cycle.resetsAt) || resetsAt > cycle.resetsAt).reduce((best, one) => (one.used > best.used ? one : best), cycle)
}

// 설정 상한을 붙인 Codex 주간 창
export const cappedWeekly = ({ used, resetsAt }: WeeklyUsage, usageCap: number): LimitWindow => ({ label: WEEKLY_LABEL, limit: CODEX_LIMIT, used, resetsAt, usageCap })

// Codex 의 한도에 설정 상한(limits.codex_weekly)을 붙인다. 공통 주간 창에는 weeklyUsage 가 고른 값 하나에만 붙인다. 옛 주기의 창이 새 주기를 막지 않게 한다.
// 상한이 없으면 그대로 돌려준다
export function withUsageCap(evidence: LimitEvidence, usageCap: number | null, now: number, recent: WeeklyUsage | null = null): LimitEvidence {
  if (usageCap === null) return evidence
  const weekly = weeklyUsage(evidence, now, recent)
  let shown = false
  const windows = evidence.windows.map((window) => {
    if (window.label !== WEEKLY_LABEL || window.resetsAt === null) return window
    if (window.limit === CODEX_LIMIT && weekly) {
      if (shown || window.used !== weekly.used || window.resetsAt !== weekly.resetsAt) return window
      shown = true
    }
    return { ...window, usageCap }
  })
  return { ...evidence, windows: weekly && !shown ? [...windows, cappedWeekly(weekly, usageCap)] : windows }
}

export function exhaustedWindows(windows: readonly LimitWindow[], now: number): LimitWindow[] {
  return windows.filter((w) => exhausted(w, now))
}

function exhausted(w: LimitWindow, now: number): boolean {
  return w.resetsAt === null ? w.reached === true : w.resetsAt > now && (w.reached === true || (w.used !== null && w.used >= 100))
}

function atUsageCap(w: LimitWindow): boolean {
  return w.usageCap !== undefined && w.used !== null && w.used >= w.usageCap
}

export function blockedWindows(windows: readonly LimitWindow[], now: number): LimitWindow[] {
  return windows.filter((w) => exhausted(w, now) || (w.resetsAt !== null && w.resetsAt > now && atUsageCap(w)))
}

export type BlockedModel = { model: string; windows: LimitWindow[] }

export function limitReason(model: string, window: LimitWindow): string {
  if (window.resetsAt === null) return `한도: ${model} ${window.label} 소진, ${window.alertedAt ? `Orca 경보의 초기화 시각 ${new Date(window.alertedAt).toISOString()}` : "풀리는 시각 모름"}`
  const usage = atUsageCap(window) ? `사용량 ${window.used}% (설정 상한 ${window.usageCap}%)` : "100%"
  return `한도: ${model} ${window.label} ${usage}, ${new Date(window.resetsAt).toISOString()}`
}

// 가장 늦게 풀리는 창. 풀리는 시각을 모르는 창이 있으면 그 창이다
function latestWindow(windows: LimitWindow[]): LimitWindow {
  return windows.reduce((a, b) => ((b.resetsAt ?? Infinity) > (a.resetsAt ?? Infinity) ? b : a))
}

export function chooseWithinLimits<T extends { model: string | null }>(
  initial: T,
  alternatives: () => Iterable<T>,
  evidence: (candidate: T) => LimitEvidence,
  now: number,
): { chosen: T; reason: string | null } | { blocked: BlockedModel[] } {
  const blocked: BlockedModel[] = []
  function isBlocked(candidate: T): boolean {
    if (!candidate.model) return false
    const windows = blockedWindows(evidence(candidate).windows, now)
    if (!windows.length) return false
    if (!blocked.some((entry) => entry.model === candidate.model)) blocked.push({ model: candidate.model, windows })
    return true
  }
  if (!isBlocked(initial)) return { chosen: initial, reason: null }
  for (const candidate of alternatives()) {
    // 건너뛴 모델이 여럿이면 모두 적는다. 처음 모델의 이유가 맨 앞이다
    if (!isBlocked(candidate)) {
      const reasons = blocked.flatMap(({ model, windows }) => {
        const latest = latestWindow(windows)
        return windows.filter((w) => w === latest || atUsageCap(w)).map((w) => limitReason(model, w))
      })
      return { chosen: candidate, reason: reasons.join("; ") }
    }
  }
  return { blocked }
}

export function refusalLines(blocked: BlockedModel[]): string[] {
  const windows = blocked.flatMap((entry) => entry.windows.map((window) => ({ model: entry.model, window })))
  const known = windows.flatMap((entry) => (entry.window.resetsAt === null ? [] : [entry.window.resetsAt]))
  const alerted = windows.flatMap((entry) => (entry.window.resetsAt === null && entry.window.alertedAt ? [entry.window.alertedAt] : []))
  const reset = [
    ...(known.length ? [`가장 먼저 풀리는 시각 ${new Date(Math.min(...known)).toISOString()}`] : []),
    ...(alerted.length ? [`Orca 경보의 초기화 시각 ${new Date(Math.min(...alerted)).toISOString()}(그때 풀렸는지 확인한다)`] : []),
  ]
  return [...windows.map(({ model, window }) => `USAGE-LIMIT ${limitReason(model, window)}`), `USAGE-RESET ${reset.length ? reset.join(", ") : "풀리는 시각을 모른다"}`]
}
