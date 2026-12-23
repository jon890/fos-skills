// 계정과 파일을 읽는 쪽에서 모델에 적용할 창만 넘긴다.
// limit 은 제공자의 한도 id 다(Codex 의 limit_id, 기본 한도는 `codex`). 모르는 제공자는 비운다. 한도 주기 기록(lib/usage/limit-cycles.ts)이 창을 가르는 데 쓴다
// resetsAt 이 null 이면 풀리는 시각을 모르는 소진이다(크레딧 소진). reached 가 true 일 때만 소진이고, 읽는 쪽이 풀린 것을 확인하면 창을 빼서 넘긴다
// alertedAt 은 풀리는 시각을 모르는 소진에 Orca 경보가 알린 초기화 시각이다. 그때 실제로 풀리는지는 확인하지 못해 안내에만 쓰고 판정에는 쓰지 않는다
export type LimitWindow = { label: string; used: number | null; resetsAt: number | null; reached?: boolean; limit?: string; alertedAt?: number }
export type LimitEvidence = { windows: LimitWindow[]; unknown?: string }

export function exhaustedWindows(windows: readonly LimitWindow[], now: number): LimitWindow[] {
  return windows.filter((w) => (w.resetsAt === null ? w.reached === true : w.resetsAt > now && (w.reached || (w.used !== null && w.used >= 100))))
}

export type BlockedModel = { model: string; windows: LimitWindow[] }

export function limitReason(model: string, window: LimitWindow): string {
  if (window.resetsAt === null) return `한도: ${model} ${window.label} 소진, ${window.alertedAt ? `Orca 경보의 초기화 시각 ${new Date(window.alertedAt).toISOString()}` : "풀리는 시각 모름"}`
  return `한도: ${model} ${window.label} 100%, ${new Date(window.resetsAt).toISOString()}`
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
    const windows = exhaustedWindows(evidence(candidate).windows, now)
    if (!windows.length) return false
    if (!blocked.some((entry) => entry.model === candidate.model)) blocked.push({ model: candidate.model, windows })
    return true
  }
  if (!isBlocked(initial)) return { chosen: initial, reason: null }
  for (const candidate of alternatives()) {
    // 건너뛴 모델이 여럿이면 모두 적는다. 처음 모델의 이유가 맨 앞이다
    if (!isBlocked(candidate)) return { chosen: candidate, reason: blocked.map((entry) => limitReason(entry.model, latestWindow(entry.windows))).join("; ") }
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
