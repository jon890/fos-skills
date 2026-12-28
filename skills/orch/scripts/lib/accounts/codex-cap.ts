// Codex 주간 사용량이 머신 설정의 상한(limits.codex_weekly)에 이르렀는지 답한다. 도는 worker 를 바꾸는 루프(loop/steps/codex-cap.ts),
// 메시지를 거절하는 `orch worker send`, 이어 띄우기와 옮기기, worker 의 `codex exec` 를 막는 훅이 함께 쓴다.
// 상한에 이르렀는지는 띄우기와 같은 core/model-limits.ts 의 blockedWindows 가 정한다. 여기서 따로 비교하지 않는다.
//
// 읽기: 띄우기가 쓰는 launchLimits 로 읽어 머신 폴더의 codex-cap.json 에 둔다(형식은 codex-cap.schema.ts).
//     계정 목록 조회는 최대 25초가 걸리고 Orca 가 제공자에게 다시 물을 수 있다. 그래서 컴퓨터 전체에서 READ_MS 에 한 번만 읽는다.
//     잠금 안에서 시각을 먼저 적은 하나만 읽고, 그동안 다른 실행은 앞서 읽은 값을 쓴다.
//     명령과 훅은 KEEP_MS 안의 값이면 다시 읽지 않는다. 루프가 도는 컴퓨터에서는 기다리지 않는다.
//     한 계정의 한 주기에서 사용량은 줄지 않는다. 앞 값과 새 값 가운데 큰 값을 남긴다. Orca 의 값 없이 세션 기록만 읽었으면 큰 값은 쓰되 읽지 못한 것(error)으로 둔다.
// 답: 상한을 정하지 않았으면 아무것도 읽지 않고 off 다.
//     상한에 이르렀으면(over) 그 뒤 사용량이나 설정 파일을 읽지 못해도 초기화 시각까지 over 다. 새 주기, 바뀐 계정, 더 높은 상한을 확인했을 때만 풀린다.
//     상한 아래였으면 KEEP_MS 안의 앞 값을 쓰고 이유를 error 에 둔다. 그것도 없으면 unknown 이고 아무도 막지 않는다.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { ConfigError } from "../../core/config.ts"
import { objectOr } from "../../core/json.ts"
import { blockedWindows, cappedWeekly, sameCycle, weeklyUsage, type WeeklyUsage } from "../../core/model-limits.ts"
import { machineDir } from "../machine/machine.ts"
import { loadMachineSection } from "../machine/machine-config.ts"
import { RunDeadline } from "../proc.ts"
import { parseCodexCap, type CapNotice, type CodexCapState } from "./codex-cap.schema.ts"
import { launchLimits } from "./launch-limits.ts"

// 기본 틱(5분) 두 번에 한 번 읽는다
export const READ_MS = 9 * 60_000
export const KEEP_MS = 30 * 60_000
// 상한에서 이만큼 아래에 오면 미리 알린다(%p)
export const NEAR_PERCENT = 10
const UNKNOWN_NOTICE_MS = 24 * 60 * 60_000
// 계정 공통 주간 창을 고르는 모델. 공통 한도를 쓰는 모델이면 무엇이든 같다
const PROBE = "gpt-6.2-sol"

export type CodexCap =
  | { kind: "off" }
  // pending 은 다른 실행이 처음 읽는 중이라는 뜻이다. 실패한 것이 아니라 알리지 않는다
  | { kind: "unknown"; reason: string; pending: boolean }
  // error 는 이번에 읽지 못해 앞 값을 쓰는 이유다. over 는 이때도 그대로 지킨다
  | { kind: "known"; cap: number; used: number; resetsAt: number; level: "under" | "near" | "over"; error: string | null }
export type KnownCap = Extract<CodexCap, { kind: "known" }>

const fileOf = (): string => join(machineDir(), "codex-cap.json")

function readState(): CodexCapState | null {
  try {
    return parseCodexCap(JSON.parse(readFileSync(fileOf(), "utf8")))
  } catch {
    return null
  }
}

const saveState = (state: CodexCapState): void => void writeFileAtomic(fileOf(), `${JSON.stringify(state)}\n`)

type Reading = NonNullable<CodexCapState["reading"]>
// reading 은 읽은 값, error 는 Orca 의 값을 읽지 못한 이유다. account 는 확인한 계정이고 모르면 null 이다
type Usage = { account: string | null; reading: Reading | null; error: string | null }

function readUsage(now: number): Usage {
  try {
    const usage = launchLimits(false, now)
    const evidence = usage.read("codex", PROBE)
    const account = usage.account("codex")
    const weekly = weeklyUsage(evidence)
    if (!account || !weekly) return { account, reading: null, error: evidence.unknown ?? "주간 사용량이 기록에 없다" }
    const error = evidence.weekly ? null : "Orca 의 주간 사용량을 읽지 못해 세션 기록만 보았다"
    return { account, reading: { account, used: weekly.used, resets_at: weekly.resetsAt, at: now }, error }
  } catch (error) {
    if (error instanceof RunDeadline) throw error
    return { account: null, reading: null, error: (error as Error).message.replace(/\s+/g, " ") }
  }
}

// 앞 값에 새로 읽은 것을 합친다. 계정이 바뀐 것을 확인했으면 앞 값을 버린다
function merged(before: Reading | null, read: Usage): Reading | null {
  const { account, reading } = read
  if (!before || (account !== null && account !== before.account)) return reading
  if (!reading) return before
  if (!sameCycle(before.resets_at, reading.resets_at)) return reading.resets_at > before.resets_at ? reading : before
  if (read.error !== null) return { ...before, used: Math.max(before.used, reading.used) }
  return { ...reading, used: Math.max(before.used, reading.used) }
}

const fresh = (state: CodexCapState | null, now: number, maxAgeMs: number): boolean => state !== null && state.tried_at <= now && now - state.tried_at < maxAgeMs

// 새로 읽는다. 다른 실행이 먼저 읽기 시작했거나 잠금을 얻지 못하면 적힌 값을 그대로 낸다
function refresh(cap: number, now: number, maxAgeMs: number): CodexCapState | null {
  try {
    const claimed = withFileLock(fileOf(), () => {
      const state = readState()
      if (fresh(state, now, maxAgeMs)) return false
      saveState({ reading: null, ...state, cap, tried_at: now, error: null })
      return true
    })
    if (!claimed) return readState()
    const read = readUsage(now)
    return withFileLock(fileOf(), () => {
      const before = readState()
      const state: CodexCapState = { ...before, cap, tried_at: now, error: read.error, reading: merged(before?.reading ?? null, read) }
      saveState(state)
      return state
    })
  } catch (error) {
    if (error instanceof LockTimeout) return readState()
    throw error
  }
}

const levelOf = (weekly: WeeklyUsage, cap: number, now: number): KnownCap["level"] => {
  const reached = (percent: number) => blockedWindows([cappedWeekly(weekly, percent)], now).length > 0
  return reached(cap) ? "over" : reached(Math.max(0, cap - NEAR_PERCENT)) ? "near" : "under"
}

// maxAgeMs 는 다시 읽지 않고 쓸 값의 나이다. 루프만 READ_MS 를 준다
export function codexCap(maxAgeMs = KEEP_MS, now = Date.now()): CodexCap {
  let state = readState()
  let cap: number | undefined
  let trouble: string | null = null
  try {
    cap = loadMachineSection("limits")?.codex_weekly
    if (cap === undefined) return { kind: "off" }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    cap = state?.cap
    trouble = error.message
    if (cap === undefined) return { kind: "unknown", reason: trouble, pending: false }
  }
  const reached = (): boolean => !!state?.reading && levelOf({ used: state.reading.used, resetsAt: state.reading.resets_at }, cap, now) === "over"
  if (!fresh(state, now, maxAgeMs)) {
    try {
      state = refresh(cap, now, maxAgeMs)
    } catch (error) {
      if (error instanceof RunDeadline && !reached()) throw error
      trouble = error instanceof RunDeadline ? "시간 안에 사용량을 읽지 못했다" : `사용량 기록을 쓰지 못했다: ${(error as Error).message}`
    }
  }
  const reading = state?.reading
  const error = trouble ?? state?.error ?? null
  if (!reading || (!reached() && (trouble !== null || now - reading.at >= KEEP_MS))) return { kind: "unknown", reason: error ?? "사용량을 읽는 중이다", pending: error === null }
  const weekly = { used: reading.used, resetsAt: reading.resets_at }
  return { kind: "known", cap, ...weekly, level: levelOf(weekly, cap, now), error }
}

// 띄우기가 함께 볼, 이 주기에서 읽은 가장 큰 사용량. 다른 계정의 것이거나 초기화 시각이 지났으면 null 이다. 계정을 확인하지 못했으면(null) 앞 계정의 것으로 본다. 새로 읽지 않는다
export function recentCodexWeekly(account: string | null, now: number): WeeklyUsage | null {
  const reading = readState()?.reading
  return reading && (account === null || reading.account === account) && now < reading.resets_at ? { used: reading.used, resetsAt: reading.resets_at } : null
}

export const capText = (cap: KnownCap): string => `Codex 주간 사용량 ${cap.used}% 가 설정 상한 ${cap.cap}% 에 이르렀다(초기화 ${new Date(cap.resetsAt).toISOString()})`

// capText 의 꼴이다. `orch worker send` 의 출력에서 상한 때문에 거절한 것을 가려낸다
const REFUSED = /Codex 주간 사용량 [\d.]+% 가 설정 상한 [\d.]+% 에 이르렀다/

export const capRefused = (sent: { code: number; stdout: string }): boolean => sent.code === 6 && REFUSED.test(sent.stdout)

// worker-list 행이 Codex worker 인가. Orca 가 제공자를 모르면 띄우기 기록의 에이전트를 본다
export const isCodexRow = (row: Record<string, unknown>, recorded: string | null | undefined): boolean => (objectOr(objectOr(row.projection).provider).id ?? recorded) === "codex"

// 지금 Codex 를 쓰면 안 되는 이유. 써도 되거나 사용량을 모르면 null 이다
export function codexCapBlock(): string | null {
  const cap = codexCap()
  return cap.kind === "known" && cap.level === "over" ? capText(cap) : null
}

// 이 컴퓨터에서 아직 보내지 않은 알림이면 send 로 보내고 적는다. send 가 던지면 적지 않아 다음 확인이 다시 보낸다.
// 다른 실행이 잠금을 쥐고 있으면 건너뛴다. 상한에 이르렀다고 알렸으면 가까워졌다는 알림은 보내지 않는다
export function noticeCap(cap: Exclude<CodexCap, { kind: "off" }>, send: (kind: "near" | "over" | "unknown") => void, now = Date.now()): void {
  const told = (notice: CapNotice | undefined): boolean => cap.kind === "known" && !!notice && notice.cap === cap.cap && sameCycle(notice.resets_at, cap.resetsAt)
  try {
    withFileLock(
      fileOf(),
      () => {
        const state: CodexCapState = readState() ?? { tried_at: 0, error: null, reading: null }
        if (cap.kind === "unknown" || (cap.error !== null && cap.level !== "over")) {
          if ((cap.kind === "unknown" && cap.pending) || now - (state.unknown_at ?? -Infinity) < UNKNOWN_NOTICE_MS) return
          send("unknown")
          saveState({ ...state, unknown_at: now })
          return
        }
        if (cap.level === "under" || told(state.over) || (cap.level === "near" && told(state.near))) return
        send(cap.level)
        const notice: CapNotice = { cap: cap.cap, resets_at: cap.resetsAt }
        saveState({ ...state, near: notice, ...(cap.level === "over" ? { over: notice } : {}) })
      },
      { waitMs: 0 },
    )
  } catch (error) {
    if (!(error instanceof LockTimeout)) throw error
  }
}
