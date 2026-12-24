// 사용 한도 알림 시각은 머신 전체가 공유한다. 별도 파일 잠금 안에서 최신 시각만 남긴다.
import { randomUUID } from "node:crypto"
import type { Lock } from "../../../../../modules/file-lock.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { machineDir } from "../machine/machine.ts"

const fileOf = () => join(machineDir(), "worker-limited.json")
// dispatches 는 그 제공자로 한도에 걸린 것을 orch 가 본 dispatch 다. 한도를 본 때(at)부터 24시간 동안 그 dispatch 의 Orca 멈춤 경보는 질문이 아니다(lib/coordinator/questions.ts)
// until 은 그 dispatch 의 Orca 경보가 알린 초기화 시각이다. 그때까지 확인 알림을 미룬다. 저절로 풀지는 않는다
type Check = { run: string; provider: string; at: number; until?: number; checkedAt?: number; claim?: { id: string; at: number }; dispatches?: string[] }
type Limited = { at: number; checks?: Record<string, Check> }
export const LIMIT_CHECK_MS = 60 * 60_000
export const LIMIT_CHECK_TTL_MS = 24 * LIMIT_CHECK_MS
// 한도 창은 길어야 일주일이다. 이보다 먼 시각은 잘못 읽은 것으로 보고 적지 않는다
const UNTIL_MAX_MS = 8 * LIMIT_CHECK_TTL_MS
function readLimited(): Limited | null {
  try {
    const value = JSON.parse(readFileSync(fileOf(), "utf8"))
    if (typeof value?.at !== "number" || !Number.isFinite(value.at)) throw new Error("한도 알림 시각이 숫자가 아니다")
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export function workerLimitedAt(): number | null {
  return readLimited()?.at ?? null
}

export function recordWorkerLimited(at: number, event?: { run: string; provider: string; dispatch?: string }): void {
  const file = fileOf()
  withFileLock(file, (lock) => {
    const previous = readLimited()
    const checks = { ...previous?.checks }
    if (event) {
      const key = JSON.stringify([event.run, event.provider])
      const before = checks[key]
      // 같은 제공자에 다른 dispatch 가 걸려도 앞서 걸린 dispatch 를 잃지 않는다
      const dispatches = [...new Set([...(before?.dispatches ?? []), ...(event.dispatch ? [event.dispatch] : [])])]
      // 같은 dispatch 를 다시 기록할 때는 아직 오지 않은 초기화 시각을 남긴다. 다른 dispatch 의 새 한도는 창이 다를 수 있어 남기지 않는다
      const until = before?.until !== undefined && before.until > at && event.dispatch && before.dispatches?.includes(event.dispatch) ? { until: before.until } : {}
      if (!before || before.at < at) checks[key] = { run: event.run, provider: event.provider, at, ...until }
      if (dispatches.length) checks[key] = { ...checks[key], dispatches }
    }
    if (!event && (previous?.at ?? -Infinity) >= at) return
    writeFileAtomic(file, JSON.stringify({ at: Math.max(previous?.at ?? -Infinity, at), ...(Object.keys(checks).length ? { checks } : {}) }) + "\n", { beforeRename: () => assertHeld(lock, file) })
  })
}

// 한도 해제 시각을 알 수 없으므로 시간마다 확인을 요청한다. Run·제공자별 성공 시각을
// 머신 잠금 안에서 저장해 다른 저장소의 루프나 재시작도 같은 주기를 다시 보내지 않는다.
export function notifyLimitChecks(runs: string[], now: number, notify: (check: Check) => void): unknown[] {
  const failures: unknown[] = []
  const file = fileOf()
  for (const key of Object.keys(readLimited()?.checks ?? {})) {
    try {
      const claimed = withFileLock(file, (lock) => {
        const value = readLimited()
        const check = value?.checks?.[key]
        if (!value || !check) return null
        // 초기화 시각을 알면 그 시각부터 24시간 동안 확인을 요청한다
        if (now - Math.max(check.at, check.until ?? 0) >= LIMIT_CHECK_TTL_MS) {
          delete value.checks![key]
          saveLimited(value, lock)
          return null
        }
        if (check.until && now < check.until) return null
        if (!runs.includes(check.run) || now - (check.checkedAt ?? check.at) < LIMIT_CHECK_MS) return null
        // 잠금 안에서는 전송 예약만 한다. 프로세스가 사라져도 기한 뒤 다시 시도한다.
        if (check.claim && now - check.claim.at < 180_000) return null
        check.claim = { id: randomUUID(), at: now }
        saveLimited(value, lock)
        return check
      })
      if (!claimed) continue
      let sent = false
      try {
        notify(claimed)
        sent = true
      } catch (error) {
        failures.push(error)
      }
      withFileLock(file, (lock) => {
        const value = readLimited()
        const check = value?.checks?.[key]
        // 명시 해제나 새 한도가 옛 전송의 완료 기록으로 덮이지 않게 한다.
        if (!value || !check || check.claim?.id !== claimed.claim?.id) return
        if (sent) check.checkedAt = now
        delete check.claim
        saveLimited(value, lock)
      })
    } catch (error) {
      failures.push(error)
    }
  }
  return failures
}

function assertHeld(lock: Lock, file: string): void {
  if (!lock.held()) throw new Error(`한도 알림 파일 잠금을 잃었다: ${file}`)
}

function saveLimited(value: Limited, lock: Lock): void {
  const file = fileOf()
  writeFileAtomic(file, JSON.stringify(value) + "\n", { beforeRename: () => assertHeld(lock, file) })
}

// 이미 한도를 알린 dispatch 를 기존 Run·제공자 항목에 보충한다. 항목이 없으면(limit-clear 나 만료) 새로 만들지 않는다.
// 새로 만들면 해제를 확인한 제공자의 LIMIT-CHECK 가 다시 돈다.
export function addLimitedDispatch(run: string, provider: string, dispatch: string): void {
  const file = fileOf()
  withFileLock(file, (lock) => {
    const value = readLimited()
    const check = value?.checks?.[JSON.stringify([run, provider])]
    if (!value || !check || check.dispatches?.includes(dispatch)) return
    check.dispatches = [...(check.dispatches ?? []), dispatch]
    saveLimited(value, lock)
  })
}

// Orca 경보가 알린 초기화 시각을 그 dispatch 의 한도 기록에 적는다. 기록이 없으면(limit-clear 나 만료) 새로 만들지 않는다
export function recordLimitReset(run: string, dispatch: string, until: number, now: number): void {
  if (until <= now || until > now + UNTIL_MAX_MS) return
  const stale = (check: Check) => check.run === run && check.dispatches?.includes(dispatch) && (check.until ?? 0) < until
  if (!Object.values(readLimited()?.checks ?? {}).some(stale)) return
  withFileLock(fileOf(), (lock) => {
    const value = readLimited()
    const checks = Object.values(value?.checks ?? {}).filter(stale)
    if (!value || !checks.length) return
    for (const check of checks) check.until = until
    saveLimited(value, lock)
  })
}

// 그 제공자의 한도 기록 가운데 Orca 경보가 알린 가장 늦은 초기화 시각. 지났거나 모르면 null 이다
export function limitResetAt(provider: string, now: number): number | null {
  const times = Object.values(readLimited()?.checks ?? {}).flatMap((check) => (check.provider === provider && check.until && check.until > now ? [check.until] : []))
  return times.length ? Math.max(...times) : null
}

// 이 Run 에서 한도 기록이 살아 있는 dispatch. limit-clear 로 지웠거나 24시간이 지난 기록은 뺀다.
// 초기화 시각은 이 기간을 늘리지 않는다. 한 기록에 dispatch 가 여럿이라, 늘리면 시각을 모르는 worker 의 멈춤까지 며칠 숨긴다
export function limitedDispatches(run: string, now: number): Set<string> {
  const found = new Set<string>()
  for (const check of Object.values(readLimited()?.checks ?? {})) {
    if (check.run !== run || now - check.at >= LIMIT_CHECK_TTL_MS || !Array.isArray(check.dispatches)) continue
    for (const dispatch of check.dispatches) if (typeof dispatch === "string" && dispatch) found.add(dispatch)
  }
  return found
}

const resetPassed = (check: Check, now: number) => check.until !== undefined && check.until <= now

// 이 Run 에서 한도 기록이 살아 있는 제공자. 다시 띄우기가 앞서 걸린 제공자로 되돌아가지 않는 데 쓴다.
// 초기화 시각이 지났거나 switched 가 계정을 바꾼 뒤라고 답한 기록은 뺀다. 그때는 부르는 쪽이 실제 한도 값을 읽는다. 시각을 모르는 기록은 limitedDispatches 처럼 24시간 동안 본다
export function limitedProviders(run: string, now: number, switched: (provider: string, dispatches: string[]) => boolean = () => false): string[] {
  return Object.values(readLimited()?.checks ?? {})
    .filter((check) => check.run === run && now - check.at < LIMIT_CHECK_TTL_MS && !resetPassed(check, now) && !switched(check.provider, check.dispatches ?? []))
    .map((check) => check.provider)
}

// 그 dispatch 가 걸린 한도의 초기화 시각이 지났는지. 기록이 없거나 시각을 모르면 false 다
export function limitResetPassed(run: string, provider: string, dispatch: string, now: number): boolean {
  const check = readLimited()?.checks?.[JSON.stringify([run, provider])]
  return !!check?.dispatches?.includes(dispatch) && resetPassed(check, now)
}

// 해제를 확인한 코디네이터가 자기 Run의 제공자 알림만 끝낸다. at는 기존 자동 진행 기준이라 보존한다.
export function clearLimitCheck(run: string, provider: string): void {
  const file = fileOf()
  withFileLock(file, (lock) => {
    const value = readLimited()
    const key = JSON.stringify([run, provider])
    if (!value?.checks?.[key]) return
    delete value.checks[key]
    writeFileAtomic(file, JSON.stringify(value) + "\n", { beforeRename: () => assertHeld(lock, file) })
  })
}
