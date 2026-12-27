import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { isObject } from "../../core/json.ts"
import { exhaustedWindows, type LimitEvidence, type LimitWindow } from "../../core/model-limits.ts"
import type { CodexOrcaLimits } from "./codex-orca-limits.ts"

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const WINDOW_LABELS = new Map([
  [300, "5시간"],
  [10080, "주간"],
])
const END_TURN = new Set(["task_started", "task_complete", "turn_aborted"])
// 작업 공간의 크레딧이나 지출 한도가 바닥난 표시. 사용률 창이 함께 오지 않아 풀리는 시각을 모른다(크레딧 소진은 2026-12-18 실측)
const DEPLETED_LABELS = new Map([
  ["workspace_member_credits_depleted", "크레딧"],
  ["workspace_owner_credits_depleted", "크레딧"],
  ["workspace_member_usage_limit_reached", "지출 한도"],
  ["workspace_owner_usage_limit_reached", "지출 한도"],
])
const DEPLETED = "depleted"
// 실측에서는 주간 사용률 99% 바로 뒤에 창 없는 크레딧 소진이 왔다.
const CREDITS_FALLBACK_PERCENT = 99

type Observation = LimitWindow & { id: string; model: string | null; minutes: number; at: number }
type CandidateFile = { file: string; modified: number }
export type CodexLimitEvidence = LimitEvidence & { earlyResets?: { recordedAt: number; resetAt: number; observedAt: number }[] }

class ScanLimit extends Error {}

function rolloutFiles(root: string, checkBudget: () => void): CandidateFile[] {
  const files: CandidateFile[] = []
  function visit(dir: string, depth: number): void {
    checkBudget()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      checkBudget()
      const file = join(dir, entry.name)
      if (depth < 3 && entry.isDirectory() && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) {
        visit(file, depth + 1)
      } else if (depth === 3 && entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        // Codex 가 세션을 보관하며 파일을 옮길 수 있다. 목록을 읽은 뒤 사라진 파일은 없는 것으로 본다
        const stat = statSync(file, { throwIfNoEntry: false })
        if (stat) files.push({ file, modified: stat.mtimeMs })
      }
    }
  }
  visit(root, 0)
  return files.sort((a, b) => b.modified - a.modified)
}

function* lines(file: string, budget: { left: number; check: () => void }): Generator<string> {
  const fd = openSync(file, "r")
  try {
    const buffer = Buffer.allocUnsafe(8 * 1024)
    let parts: Buffer[] = []
    for (;;) {
      budget.check()
      // 한도를 정확히 읽었을 때에는 EOF 인지 한 바이트만 확인한다.
      const size = readSync(fd, buffer, 0, Math.min(buffer.length, budget.left + 1), null)
      budget.left -= size
      budget.check()
      if (size === 0) return // 쓰는 중이라 개행이 없는 마지막 줄은 다음에 읽는다.
      let start = 0
      for (let end = buffer.indexOf(10, start); end >= 0 && end < size; end = buffer.indexOf(10, start)) {
        budget.check()
        const tail = buffer.subarray(start, end)
        yield parts.length ? Buffer.concat([...parts, tail]).toString("utf8") : tail.toString("utf8")
        parts = []
        start = end + 1
      }
      if (start < size) parts.push(Buffer.from(buffer.subarray(start, size)))
    }
  } finally {
    closeSync(fd)
  }
}

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line)
    return isObject(value) ? value : null
  } catch {
    return null
  }
}

function observationTarget(limits: Record<string, unknown>): { id: string; model: string | null } | null {
  const raw = limits.limit_id
  if (raw == null || raw === "codex") return { id: "codex", model: null }
  if (typeof raw !== "string" || typeof limits.limit_name !== "string") return null
  const id = raw.trim().toLowerCase().replaceAll("-", "_")
  const model = limits.limit_name.trim().toLowerCase()
  if (id === "base_model_inference" && /^gpt-reserve(?:-[\w.]+)?$/.test(model)) return { id, model }
  if (/^codex_\w+$/.test(id) && /^gpt-[\w.-]+$/.test(model)) return { id, model }
  return null
}

// 창 없이 바닥 표시만 온 기록을 소진으로 옮긴다. limit_id 는 `premium` 처럼 평소와 다른 값으로 온다.
// credits.has_credits 는 정상 기록에서도 false 라 근거로 쓰지 않는다. 모델 이름이 붙은 한도는 계정 전체의 소진이 아니다
function depletion(limits: Record<string, unknown>, at: number): Observation | null {
  const label = typeof limits.rate_limit_reached_type === "string" ? DEPLETED_LABELS.get(limits.rate_limit_reached_type) : undefined
  if (!label || limits.limit_name != null || limits.primary != null || limits.secondary != null) return null
  return { id: DEPLETED, model: null, minutes: 0, label, used: null, resetsAt: null, reached: true, at }
}

function observations(limits: Record<string, unknown>, at: number): Observation[] {
  const depleted = depletion(limits, at)
  if (depleted) return [depleted]
  const target = observationTarget(limits)
  if (!target) return []
  const slots = [limits.primary, limits.secondary].filter((slot) => slot != null)
  return slots.filter(isObject).flatMap((raw) => {
    const minutes = Number.isInteger(raw.window_minutes) ? (raw.window_minutes as number) : 0
    const label = WINDOW_LABELS.get(minutes)
    const resetsAt = typeof raw.resets_at === "number" && Number.isSafeInteger(raw.resets_at) ? raw.resets_at * 1000 : 0
    const used = typeof raw.used_percent === "number" && Number.isFinite(raw.used_percent) && raw.used_percent >= 0 ? raw.used_percent : null
    // 크레딧·지출 한도는 primary/secondary 의 초기화 시각에 연결하지 않는다.
    const reached = limits.rate_limit_reached_type === "rate_limit_reached" && slots.length === 1
    if (!label || resetsAt <= 0 || resetsAt > 8.64e15 || (used === null && !reached)) return []
    return [{ ...target, minutes, label, used, resetsAt, reached, at }]
  })
}

function readFirstTurn(source: Iterable<string>, creatorId: string, found: Map<string, Observation>, now: number, clearedAt: number | null): void {
  let first = true
  let started = false
  let previousWindows: Observation[] = []
  for (const line of source) {
    const event = parseLine(line)
    if (first) {
      first = false
      if (event?.type !== "session_meta" || !isObject(event.payload) || event.payload.creator_account_id !== creatorId) return
      continue
    }
    if (event?.type !== "event_msg" || !isObject(event.payload)) continue
    const { type, rate_limits } = event.payload
    if (typeof type !== "string") continue
    if (!started) {
      started = type === "task_started"
      continue
    }
    if (END_TURN.has(type)) return
    if (type !== "token_count" || !isObject(rate_limits) || typeof event.timestamp !== "string") continue
    const at = Date.parse(event.timestamp)
    if (!Number.isFinite(at) || at > now) continue
    const current = observations(rate_limits, at)
    const creditDepleted = current[0]?.id === DEPLETED && current[0].label === "크레딧"
    const periods =
      creditDepleted && at > (clearedAt ?? -Infinity)
        ? previousWindows.filter(
            (window) => window.id === "codex" && window.at <= at && window.used !== null && window.used >= CREDITS_FALLBACK_PERCENT && window.resetsAt !== null && window.resetsAt > at,
          )
        : []
    previousWindows = current
    const values = periods.length ? periods.map((window) => ({ ...window, at, reached: true })) : current
    for (const value of values) {
      const key = `${value.id}:\0${value.minutes}`
      const previous = found.get(key)
      if (!previous || previous.at < at || (previous.at === at && value.reached && !previous.reached)) found.set(key, value)
    }
  }
}

export const commonModel = (model: string): boolean => /^gpt-\d+(?:\.\d+)*(?:-(?:sol|astra|terra|luna|codex|max|mini|nano|pro))?$/.test(model)

// clearedAt 은 `orch worker limit-clear codex` 를 부른 시각이다. 그 시각까지의 크레딧 소진은 풀린 것으로 본다
export function readCodexLimits(
  home: string,
  creatorId: string,
  now: number,
  limits = { milliseconds: 3000, bytes: 64 * 1024 * 1024 },
  clearedAt: number | null = null,
  orca: CodexOrcaLimits | null = null,
): (model: string) => CodexLimitEvidence {
  const deadline = performance.now() + limits.milliseconds
  const budget = {
    left: limits.bytes,
    check() {
      if (performance.now() >= deadline || this.left < 0) throw new ScanLimit()
    },
  }
  const found = new Map<string, Observation>()
  // 지금 읽는 파일의 수정 시각. 최근에 고친 파일부터 읽으므로 남은 파일에는 이보다 늦은 관측이 없다
  let reading = Infinity
  try {
    for (const { file, modified } of rolloutFiles(join(home, "sessions"), () => budget.check())) {
      // 사용률 창은 7일이면 모두 초기화된다. 크레딧 소진은 저절로 풀리지 않으므로, 소진인지 정상인지 정하는 가장 늦은 관측을 찾을 때까지 더 읽는다
      if (modified < now - WEEK_MS && [...found.values()].some((window) => !window.model && window.at >= modified)) break
      reading = modified
      try {
        readFirstTurn(lines(file, budget), creatorId, found, now, clearedAt)
      } catch (error) {
        // 목록을 읽은 뒤 사라진 파일 하나 때문에 다른 파일에서 찾은 소진을 버리지 않는다
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
    budget.check()
  } catch (error) {
    if (!(error instanceof ScanLimit)) return () => ({ windows: [], unknown: "세션 기록을 읽지 못했다" })
    // 상한에 닿아도 남은 파일이 뒤집을 수 없는 관측은 쓴다. 기록이 많은 계정에서 소진을 통째로 놓치지 않게 한다
    for (const [key, window] of found) if (window.at < reading) found.delete(key)
    if (found.size === 0) return () => ({ windows: [], unknown: "세션 기록 탐색 한도 초과" })
  }
  // 소진 뒤의 기록에 공통 한도 창이 보이면 크레딧이 다시 찬 것이다
  const seen = [...found.values()]
  const usableAt = Math.max(clearedAt ?? -Infinity, ...seen.filter((window) => window.id !== DEPLETED && !window.model).map((window) => window.at))
  const current = seen.filter((window) => (window.id === DEPLETED ? window.at > usableAt : window.at >= now - WEEK_MS))
  return (model) => {
    const earlyResets: NonNullable<CodexLimitEvidence["earlyResets"]> = []
    const windows = current
      .filter((window) => (window.model ? model === window.model : commonModel(model)))
      .map((window) => {
        const { label, used, resetsAt, reached, id, at, minutes } = window
        const recorded = { label, used, resetsAt, reached, limit: id }
        if (!orca || orca.at <= at || id !== "codex" || resetsAt === null || !exhaustedWindows([window], now).length) return recorded
        const newer = orca.windows.get(minutes)
        if (!newer) return recorded
        earlyResets.push({ recordedAt: at, resetAt: resetsAt, observedAt: orca.at })
        return { ...recorded, ...newer, reached: false }
      })
    if (!windows.length) return { windows, unknown: "이 계정과 모델에 적용할 한도 창이 없다" }
    return earlyResets.length ? { windows, earlyResets } : { windows }
  }
}
