// 맥의 CPU 여유와 메모리를 재고, 새 검사를 받을 수 있는지(열림, 닫힘)를 판단한다. 맥 공용 검사 대기열(slot/heavy-slot.ts)이 열림과 닫힘을 쓴다.
// worker 띄우기(lib/launch/launch-queue.ts, loop/steps/launch-queue.ts)는 같은 측정값을 쓰되 열림과 닫힘 대신 launchBlock 으로 판단한다.
// 스펙: docs/features/orch/machine-load/spec.md 「맥 상태 판단」. 설계: docs/features/orch/machine-load/design.md 「맥 상태」.
//
// 지표
//     CPU 여유  os.cpus() 의 코어별 누적 시간(user, nice, sys, idle, irq) 합의 표본 차이로 센 노는 비율(%).
//               os.cpus() 는 커널 집계(macOS 의 host_processor_info)라 top 과 같은 출처다. ps 의 %CPU 합은 짧은 프로세스를
//               세지 않아 쓰지 않는다(2026-12-06 측정 정정)
//     메모리    lib/machine/memory.ts 의 free 비율. 메모리 대기(mem-gate)와 같은 값이다
//     load      판단에 쓰지 않는다. 기준을 다시 정할 근거로 기록에만 남긴다
//
// 판단(decide)
//     닫힘에서 열림  창이 60초 이상(또는 짧은 측정, 아래 observe)이고 CPU 여유 OPEN_CPU(30) 이상이고 메모리 free MEM(35) 이상
//     열림에서 닫힘  CPU 여유 CLOSE_CPU(15) 미만(까닭 cpu)이거나 메모리 free MEM 미만(까닭 memory)
//     그 밖          직전 상태를 유지한다. 닫힘을 유지할 때 까닭은 지금 값으로 다시 정한다
//     까닭은 메모리를 먼저 본다. 둘 다 모자라면 memory 다
//     직전 상태가 없거나 마지막 표본이 2분보다 오래됐으면 직전 상태를 닫힘으로 본다. 낡은 열림을 이어 가지 않는다
//     CPU 기준은 환경 변수 ORCH_CAPACITY_OPEN_CPU, ORCH_CAPACITY_CLOSE_CPU, 머신 설정 capacity.open_cpu, capacity.close_cpu, 위 상수 순서로 읽는다.
//     머신 설정이 틀렸으면(닫힘이 열림 이상인 경우 포함) 한 번 알리고 설정 값 대신 상수를 쓴다. 메모리 기준은 테스트만 ORCH_CAPACITY_MEM 으로 바꾼다
//
// 파일(머신 폴더 lib/machine/machine.ts 의 capacity/, 잠금 capacity/lock 아래에서만 쓴다)
//     samples.json  최근 3분 표본 [{ at, boot, busy, idle }]. 부팅 시각이 지금과 다른 표본은 버린다(재부팅하면 누적값이 처음부터 다시 센다)
//     state.json    { open, changedAt, reason, lastSampleAt }
//     last.json     직전 판단 { at, observed }. 3초 안에 다시 부르면 재지 않고 이것을 낸다
//     log.jsonl     판단마다 { at, open, reason, cpuIdlePct, memFreePct, load1, windowSec, shortCheck? } 한 줄. 하루 지난 줄은 한 시간에 한 번 지운다
//     깨진 파일은 지우고 닫힘에서 다시 시작한다. 잘못 열리는 쪽보다 늦게 열리는 쪽이 안전하다
//
// 테스트: ORCH_CAPACITY_FORCE 가 open, cpu, memory 가운데 하나면 재지 않고 그 상태를 낸다(파일도 쓰지 않는다)
//
// observe(now, deps)
//     남은 표본이 없으면(부르는 간격이 3분을 넘거나 첫 호출) 잠금을 풀고 5초씩 두 번 재서, 두 측정의 낮은 여유를 60초 창 대신 쓴다.
//     상주 루프처럼 몇 분 간격으로만 불러도 열릴 수 있게 하려는 것이다. 이때 log.jsonl 줄에 shortCheck: true 가 붙는다.
//     남은 표본이 있으면 짧은 측정 없이 60초 창을 기다린다. 대기열 잠금(queue.lock) 안에서 부르지 않는다.
//     메모리를 읽지 못하면 메모리 free 를 0 으로 보아 닫힌다.
// launchBlock(observed)
//     worker 를 띄우지 못하는 이유 한 줄. 띄울 수 있으면 null 이다. 메모리 free 가 MEM(35) 미만이면 기다린다.
//     CPU 여유는 머신 설정 capacity.launch_cpu 가 있을 때만 보고, 그 값 미만이면 기다린다(스펙 DECISION39).
// reserveWorker(deps)
//     맥 전체 worker 상한과 증원 간격(머신 설정 capacity.grow_interval_sec, 기본 120초)을 확인하고 Orca 목록에 반영되기 전까지 한 자리를 예약한다.
//     증원 간격은 증원 예약을 잡은 시각(시작했으면 시작 시각)부터 센다. 준비가 길어도 간격이 지나면 다음 증원을 받는다(받은 요청 99).
//     여러 저장소가 기다리면 등록 시각이 이른 요청에 차례를 준다(lib/machine/launch-turn.ts). 다른 저장소의 더 이른 요청이 기다리면 이 요청은 양보한다.
//     띄우지 못하면 { reason, cause } 를 낸다. 잠금 경쟁이나 증원 간격이면 다시 시도할 시각도 낸다.

import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { cpus, loadavg, uptime } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { objectOr } from "../../core/json.ts"
import { locked } from "../flock.ts"
import { machineDir } from "./machine.ts"
import { ConfigError } from "../../core/config.ts"
import { DEFAULT_CLOSE_CPU, DEFAULT_OPEN_CPU } from "../../core/machine-config.ts"
import { describeWaiter, earlierWaiter, type WaitCause } from "./launch-turn.ts"
import { cpuLimits, growIntervalSec, launchCpu, workerMax } from "./machine-config.ts"
import { readMemory } from "./memory.ts"
import { allWorkers, LookupError, rowHandles, type WorkerRow } from "../cleanup/ownership.ts"
import { identity } from "../process.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { isLive } from "../worker/worker-state.ts"
import { terminalFacts } from "../coordinator/main-coordinator.ts"

export type Reason = "cpu" | "memory" | null
export type State = { open: boolean; changedAt: number; reason: Reason; lastSampleAt: number }
export type Sample = { at: number; boot: number; busy: number; idle: number }
// shortCheck 는 60초 창 대신 짧은 두 번의 측정으로 판단했을 때만 true 로 붙는다
export type Observed = { open: boolean; reason: Reason; cpuIdlePct: number; memFreePct: number; load1: number; windowSec: number; shortCheck?: true }

export const WINDOW_SEC = 60
export const STALE_SEC = 120
const KEEP_SEC = 180
// 남은 표본이 없을 때 한 번 재는 길이. 두 번 잰다
const SHORT_MS = 5000
const LOG_KEEP_MS = 24 * 3600 * 1000
const LOG_PRUNE_MS = 3600 * 1000
// 직전 판단을 다시 쓰는 시간. 검사 대기열은 5초마다 부른다
const REUSE_MS = 3000

function threshold(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return process.env[name] !== undefined && Number.isFinite(value) ? value : fallback
}

// 머신 설정이 틀렸을 때 프로세스마다 한 번만 알린다. 판단은 5초마다 불려 매번 내면 화면이 찬다
let warnedConfig: string | null = null

// 머신 설정의 CPU 기준. 설정 파일이 틀렸으면 알리고 둘 다 상수로 둔다(한쪽만 쓰면 짝 규칙이 깨질 수 있다)
function configCpu(): { open: number | undefined; close: number | undefined } {
  try {
    return cpuLimits()
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    if (warnedConfig !== e.message) {
      warnedConfig = e.message
      process.stderr.write(`INVALID-CONFIG ${e.message}. CPU 기준은 기본값(열림 ${DEFAULT_OPEN_CPU}, 닫힘 ${DEFAULT_CLOSE_CPU})을 쓴다\n`)
    }
    return { open: undefined, close: undefined }
  }
}

// 메모리 free 기준(%). 검사 대기열과 worker 띄우기가 같은 값을 쓴다
function memLimit(): number {
  return threshold("ORCH_CAPACITY_MEM", 35)
}

export function thresholds() {
  const config = configCpu()
  return {
    openCpu: threshold("ORCH_CAPACITY_OPEN_CPU", config.open ?? DEFAULT_OPEN_CPU),
    closeCpu: threshold("ORCH_CAPACITY_CLOSE_CPU", config.close ?? DEFAULT_CLOSE_CPU),
    mem: memLimit(),
  }
}

// 두 표본 사이에 CPU 가 논 비율(%). 시간이 흐르지 않았으면 0 이다
export function cpuIdlePct(older: Sample, newer: Sample): number {
  const busy = newer.busy - older.busy
  const idle = newer.idle - older.idle
  const total = busy + idle
  return total > 0 ? Math.max(0, Math.min(100, (idle / total) * 100)) : 0
}

// shortCheck 가 true 면 60초 창 대신 짧은 두 번의 측정을 쓴 값이라 창 길이를 보지 않는다
export type Input = { cpuIdlePct: number; memFreePct: number; windowSec: number; lastSampleAgeSec: number; shortCheck?: boolean }

export function decide(prev: State | null, input: Input, now: number, limits = thresholds()): State {
  const wasOpen = prev !== null && input.lastSampleAgeSec <= STALE_SEC && prev.open
  const cpuLow = input.cpuIdlePct < limits.closeCpu
  const memLow = input.memFreePct < limits.mem
  let open = wasOpen
  if (wasOpen && (cpuLow || memLow)) open = false
  else if (!wasOpen && (input.windowSec >= WINDOW_SEC || input.shortCheck === true) && input.cpuIdlePct >= limits.openCpu && !memLow) open = true
  let reason: Reason = null
  // 메모리를 먼저 본다. 메모리로 닫혔으면 30분 넘기기(heavy-slot)가 건너뛰지 않는다
  if (!open) {
    if (memLow) reason = "memory"
    else if (input.cpuIdlePct < limits.openCpu) reason = "cpu"
    else reason = prev?.reason ?? "cpu"
  }
  const changedAt = prev !== null && prev.open === open ? prev.changedAt : now
  return { open, changedAt, reason, lastSampleAt: now }
}

export type Deps = {
  dir?: string
  cpuTimes?: () => { busy: number; idle: number }
  memory?: () => number | null
  boot?: () => number
  load?: () => number
  sleep?: (ms: number) => Promise<void>
  // 짧은 측정의 표본 시각. 테스트가 대기 없이 시각만 옮길 때 넘긴다
  clock?: () => number
}

function cpuTimes(): { busy: number; idle: number } {
  let busy = 0
  let idle = 0
  for (const cpu of cpus()) {
    const t = cpu.times
    busy += t.user + t.nice + t.sys + t.irq
    idle += t.idle
  }
  return { busy, idle }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") rmSync(file, { force: true })
    return null
  }
}

function validSamples(raw: unknown): Sample[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((s): s is Sample => s !== null && typeof s === "object" && ["at", "boot", "busy", "idle"].every((k) => typeof (s as Record<string, unknown>)[k] === "number"))
}

function validState(raw: unknown): State | null {
  if (raw === null || typeof raw !== "object") return null
  const s = raw as Record<string, unknown>
  if (typeof s.open !== "boolean" || typeof s.changedAt !== "number" || typeof s.lastSampleAt !== "number") return null
  const reason = s.reason === "cpu" || s.reason === "memory" ? s.reason : null
  return { open: s.open, changedAt: s.changedAt, reason, lastSampleAt: s.lastSampleAt }
}

export function capacityDir(dir?: string): string {
  return dir ?? join(machineDir(), "capacity")
}

// 표본을 더하고 저장한 표본 목록을 돌려준다. 잠금 아래에서만 부른다
function addSample(dir: string, sample: Sample): Sample[] {
  const file = join(dir, "samples.json")
  const kept = validSamples(readJson(file)).filter((s) => s.boot === sample.boot && sample.at - s.at <= KEEP_SEC * 1000 && s.at < sample.at)
  const all = [...kept, sample]
  writeFileSync(file, JSON.stringify(all))
  return all
}

export async function observe(now = Date.now(), deps: Deps = {}): Promise<Observed> {
  const forced = process.env.ORCH_CAPACITY_FORCE
  if (forced === "open" || forced === "cpu" || forced === "memory") {
    const isOpen = forced === "open"
    return { open: isOpen, reason: isOpen ? null : forced, cpuIdlePct: forced === "cpu" ? 5 : 50, memFreePct: forced === "memory" ? 10 : 50, load1: 0, windowSec: WINDOW_SEC }
  }
  const dir = capacityDir(deps.dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = join(dir, "lock")
  const take = (at: number): Sample => {
    const t = (deps.cpuTimes ?? cpuTimes)()
    return { at, boot: (deps.boot ?? (() => Math.floor((Date.now() - uptime() * 1000) / 10_000) * 10))(), busy: t.busy, idle: t.idle }
  }
  // 대기 중인 검사 여럿이 짧은 간격으로 부르면 직전 판단을 그대로 쓴다. 기다리는 검사 수만큼 프로세스가 늘지 않게 한다
  const recent = readJson<{ at: number; observed: Observed }>(join(dir, "last.json"))
  if (recent && typeof recent.at === "number" && now >= recent.at && now - recent.at < REUSE_MS && recent.observed) return recent.observed
  let samples = await locked(lock, () => addSample(dir, take(now)))
  let at = now
  let idlePct: number
  let windowSec: number
  let shortCheck = false
  if (samples.length < 2) {
    // 남은 표본이 없으면(부르는 간격이 3분을 넘거나 첫 호출) 60초 창을 만들 수 없다. 그 자리에서 5초씩 두 번 재서 창 대신 쓴다.
    // 두 측정의 낮은 여유를 쓴다. 한 번만 한가해도 열리지 않게 하려는 것이다
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const measured = [samples[0]]
    for (let i = 1; i <= 2; i++) {
      await sleep(SHORT_MS)
      at = (deps.clock ?? Date.now)()
      samples = await locked(lock, () => addSample(dir, take(at)))
      measured.push(samples[samples.length - 1])
    }
    idlePct = Math.min(cpuIdlePct(measured[0], measured[1]), cpuIdlePct(measured[1], measured[2]))
    windowSec = (measured[2].at - measured[0].at) / 1000
    shortCheck = true
  } else {
    const newest = samples[samples.length - 1]
    const windowed = samples.filter((s) => newest.at - s.at >= WINDOW_SEC * 1000)
    const older = windowed.length > 0 ? windowed[windowed.length - 1] : samples[0]
    windowSec = (newest.at - older.at) / 1000
    idlePct = cpuIdlePct(older, newest)
  }
  const memFreePct = (deps.memory ?? (() => readMemory()?.freePct ?? null))() ?? 0
  const load1 = (deps.load ?? (() => loadavg()[0]))()
  return locked(lock, () => {
    const stateFile = join(dir, "state.json")
    const prev = validState(readJson(stateFile))
    const lastSampleAgeSec = prev ? (at - prev.lastSampleAt) / 1000 : Infinity
    const next = decide(prev, { cpuIdlePct: idlePct, memFreePct, windowSec, lastSampleAgeSec, shortCheck }, at)
    writeFileSync(stateFile, JSON.stringify(next))
    const observed: Observed = {
      open: next.open,
      reason: next.reason,
      cpuIdlePct: Math.round(idlePct),
      memFreePct,
      load1: Math.round(load1 * 10) / 10,
      windowSec: Math.round(windowSec),
      ...(shortCheck ? { shortCheck: true } : {}),
    }
    writeLog(dir, at, observed)
    writeFileSync(join(dir, "last.json"), JSON.stringify({ at, observed }))
    return observed
  })
}

function writeLog(dir: string, at: number, observed: Observed): void {
  const file = join(dir, "log.jsonl")
  appendFileSync(file, `${JSON.stringify({ at, ...observed })}\n`)
  const marker = join(dir, "log-pruned")
  const last = Number(readJson<number>(marker) ?? 0)
  if (at - last < LOG_PRUNE_MS) return
  let lines: string[] = []
  try {
    lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
  } catch {
    return
  }
  const kept = lines.filter((line) => {
    try {
      return at - (JSON.parse(line) as { at: number }).at <= LOG_KEEP_MS
    } catch {
      return false
    }
  })
  writeFileSync(file, kept.length > 0 ? `${kept.join("\n")}\n` : "")
  writeFileSync(marker, JSON.stringify(at))
}

// 사람이 읽는 이유 줄의 숫자 부분
export function describe(o: Observed): string {
  return `CPU 여유 ${o.cpuIdlePct}%, 메모리 free ${o.memFreePct}%`
}

// worker 띄우기를 막는 이유. 열림과 닫힘을 보지 않아 CPU 로 닫힌 맥에서도 메모리가 넉넉하면 null 이다
export function launchBlock(o: Observed): string | null {
  const mem = memLimit()
  if (o.memFreePct < mem) return `메모리 여유를 기다린다(free ${o.memFreePct}%, 기준 ${mem}%)`
  const cpu = launchCpu()
  if (cpu !== undefined && o.cpuIdlePct < cpu) return `머신 설정 capacity.launch_cpu 의 CPU 여유를 기다린다(여유 ${o.cpuIdlePct}%, 기준 ${cpu}%)`
  return null
}

// worker 는 검사와 다른 잠금과 시각을 쓴다. 시작 명령을 기다리는 동안에는 잠금 대신 예약 파일이 한 자리를 잡는다.
// WORKER_START_MS 는 시작 예약이 Orca 목록에 보이기를 기다리는 시간이다. 증원 간격(머신 설정 capacity.grow_interval_sec, 기본 120초)과 따로 둔다.
const WORKER_START_MS = 120_000
const LAUNCH_LOCK_RETRY_MS = 2000

type WorkerAllowance = { count: number; raisedAt: number }
type WorkerStart = { pid: number; identity: string; at: number; growth: boolean; growthCount?: number; startedAt: number | null; dispatch: string | null; replaces?: string; terminal?: string }

export type WorkerLease = {
  starting: () => void
  identify: (dispatch: string) => void
  cancel: () => void
  retainTerminal: (handle: string) => void
  finish: () => void
}

function writeWorkerState(file: string, value: WorkerAllowance | WorkerStart): void {
  writeFileAtomic(file, JSON.stringify(value), { mode: 0o600 })
}

function activeLocalWorkers(rows: WorkerRow[]): WorkerRow[] {
  return rows.filter((row) => {
    const projection = objectOr(row.projection)
    const host = objectOr(projection.host)
    if (host.kind && host.kind !== "local") return false
    const verdict = objectOr(projection.liveness).verdict
    return verdict === "live" || (verdict !== "exited" && isLive(row))
  })
}

// 사람이 읽는 간격과 조사. 60 의 배수면 분으로 쓴다
function growWait(sec: number): string {
  return sec % 60 === 0 ? `${sec / 60}분을` : `${sec}초를`
}

export async function reserveWorker(
  deps: {
    observe?: typeof observe
    workers?: typeof allWorkers
    terminals?: typeof terminalFacts
    now?: () => number
    reuseTerminal?: string
    replaceTerminal?: string
    turn?: { repo: string; registeredAt: number }
    probe?: boolean
  } = {},
): Promise<{ lease: WorkerLease | null; replacing?: true } | { reason: string; cause: WaitCause; retryAt?: number }> {
  const workers = deps.workers ?? allWorkers
  const clock = deps.now ?? Date.now
  if (deps.reuseTerminal) {
    try {
      const active = activeLocalWorkers(await workers())
      if (active.some((row) => rowHandles(row).has(deps.reuseTerminal))) return { lease: null }
    } catch (error) {
      if (!(error instanceof LookupError)) throw error
      return { reason: error.message, cause: "other" }
    }
  }
  const max = workerMax()
  const blocked = launchBlock(await (deps.observe ?? observe)())
  if (blocked) return { reason: blocked, cause: "closed" }
  // 일반 요청은 양보 여부를 먼저 확인해 다른 저장소의 잠금 경쟁을 줄인다.
  // 교체는 실제로 이어 쓸 자리가 있는지 Orca 목록을 확인한 뒤 차례를 정한다.
  const ahead = !deps.replaceTerminal && !deps.reuseTerminal && deps.turn ? earlierWaiter(deps.turn, clock()) : null
  if (ahead) return { reason: describeWaiter(ahead), cause: "turn" }
  const dir = join(machineDir(), "worker-launch")
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, "launch.lock")
  const token = acquireQueueLock(lock)
  if (!token) return { reason: "다른 worker 띄우기를 확인 중이다", cause: "busy", retryAt: clock() + LAUNCH_LOCK_RETRY_MS }
  try {
    let rows
    try {
      rows = await workers()
    } catch (error) {
      if (!(error instanceof LookupError)) throw error
      return { reason: error.message, cause: "other" }
    }
    const now = clock()
    const activeRows = activeLocalWorkers(rows)
    const active = new Set(activeRows.map((row) => row.agentTerminalHandle || row.dispatchId || row))
    const terminals = new Set(activeRows.flatMap((row) => [...rowHandles(row)]))
    const listed = new Set(rows.map((row) => row.dispatchId))
    const allowanceFile = join(dir, "allowance.json")
    const saved = readJson<WorkerAllowance>(allowanceFile)
    let committed = saved && Number.isSafeInteger(saved.count) && Number.isFinite(saved.raisedAt) && saved.raisedAt <= now ? saved : { count: 0, raisedAt: 0 }
    let provisional = committed
    let pending = 0
    let terminalList: ReturnType<typeof terminalFacts> | undefined
    const replacing = new Set<string>()
    for (const name of readdirSync(dir).filter((name) => name.startsWith("start-") && name.endsWith(".json"))) {
      const file = join(dir, name)
      const start = readJson<WorkerStart>(file)
      if (!start) {
        rmSync(file, { force: true })
        continue
      }
      const visible = (start.dispatch !== null && listed.has(start.dispatch)) || (start.terminal && terminals.has(start.terminal))
      const running = typeof start.identity === "string" && identity(start.pid) === start.identity
      let pendingStart = running || now - Math.max(start.startedAt ?? 0, start.at) < WORKER_START_MS
      if (!visible && start.terminal) {
        terminalList ??= (deps.terminals ?? terminalFacts)(3_000)
        // 닫힘을 확인하거나 dispatch 목록에 들어오기 전에는 이미 실행 중인 에이전트의 자리를 지킨다.
        pendingStart = typeof terminalList === "string" || terminalList.has(start.terminal)
        if (start.terminal === deps.reuseTerminal && typeof terminalList !== "string" && terminalList.has(start.terminal)) return { lease: null }
      }
      // 준비 중에는 예약의 시각만 본다. 확정 거절로 예약을 지우면 이 시각도 사라진다.
      const raisedAt = start.startedAt ?? start.at
      const growth = start.growth && raisedAt <= now ? { raisedAt, count: start.growthCount ?? committed.count } : null
      if (!visible && pendingStart) {
        if (growth && raisedAt >= provisional.raisedAt) provisional = growth
        // 옛 에이전트가 살아 있는 동안 같은 자리를 두 번 세지 않는다. 옛 터미널이 닫히면 예약이 자리를 지킨다.
        if (!start.replaces || !terminals.has(start.replaces)) pending++
        if (start.replaces) replacing.add(start.replaces)
      } else {
        // worker-start 까지 간 예약은 시각을 옮긴 뒤에 지운다. 끊긴 실행의 시작 여부는 모를 수 있다.
        if (growth && start.startedAt !== null && raisedAt >= committed.raisedAt) {
          committed = growth
          writeWorkerState(allowanceFile, committed)
        }
        rmSync(file, { force: true })
      }
    }
    const occupied = active.size + pending
    const replaces = deps.replaceTerminal
    if (replaces && replacing.has(replaces)) return { reason: "같은 터미널을 다시 띄우는 중이다", cause: "other" }
    const replacement = replaces && terminals.has(replaces) ? replaces : undefined
    if (occupied + (replacement ? 0 : 1) > max) return { reason: `맥 전체 worker 상한 ${occupied}/${max}`, cause: "max" }
    const growSec = growIntervalSec()
    // Orca 목록을 읽는 동안 더 먼저 등록한 요청이 생겼을 수 있다.
    const earlier = !replacement && deps.turn ? earlierWaiter(deps.turn, now) : null
    if (earlier) return { reason: describeWaiter(earlier), cause: "turn" }
    const allowance = committed.raisedAt >= provisional.raisedAt ? committed : provisional
    const growAt = allowance.raisedAt + growSec * 1000
    const cooling = allowance.raisedAt > 0 && now < growAt
    if (!replacement && cooling && occupied >= allowance.count) {
      return { reason: `맥 전체 worker 수를 늘린 뒤 ${growWait(growSec)} 기다린다`, cause: "cooling", retryAt: growAt }
    }
    if (deps.probe) return { lease: null }
    const file = join(dir, `start-${randomUUID()}.json`)
    const owner = identity(process.pid)
    if (!owner) throw new Error("띄우기 프로세스를 확인하지 못했다")
    const start: WorkerStart = {
      pid: process.pid,
      identity: owner,
      at: now,
      growth: !replacement && !cooling,
      growthCount: occupied + 1,
      startedAt: null,
      dispatch: null,
      ...(replacement ? { replaces: replacement } : {}),
    }
    writeWorkerState(file, start)
    let canceled = false
    return {
      ...(replacement ? { replacing: true as const } : {}),
      lease: {
        starting() {
          start.startedAt ??= clock()
          writeWorkerState(file, start)
        },
        identify(dispatch) {
          start.startedAt = clock()
          start.dispatch = dispatch
          try {
            writeWorkerState(file, start)
          } catch (e) {
            process.stderr.write(`worker 시작 식별자를 기록하지 못했다: ${(e as Error).message}\n`)
          }
        },
        cancel() {
          rmSync(file, { force: true })
          canceled = true
        },
        retainTerminal(handle) {
          start.terminal = handle
          start.growth = false
          writeWorkerState(file, start)
        },
        finish() {
          if (canceled) return
          try {
            if (start.startedAt === null) rmSync(file, { force: true })
            else if (!start.dispatch) writeWorkerState(file, { ...start, at: clock(), pid: 0 })
          } catch (e) {
            process.stderr.write(`worker 시작 기록을 마치지 못했다: ${(e as Error).message}\n`)
          }
        },
      },
    }
  } finally {
    releaseQueueLock(lock, token)
  }
}
