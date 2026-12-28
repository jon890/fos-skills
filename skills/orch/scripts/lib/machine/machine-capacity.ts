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
//     닫힘에서 열림  창이 60초 이상(또는 짧은 측정, 아래 observe)이고 CPU 여유 OPEN_CPU(기본 30) 이상이고 메모리 free MEM(기본 35) 이상
//     열림에서 닫힘  CPU 여유 CLOSE_CPU(기본 15) 미만(까닭 cpu)이거나 메모리 free MEM 미만(까닭 memory)
//     cpuOpen 은 같은 규칙에서 메모리를 뺀 상태다. open 과 다를 때만 적는다. 필요한 메모리를 적은 검사만 쓰고 열림과 닫힘은 바꾸지 않는다
//     그 밖          직전 상태를 유지한다. 닫힘을 유지할 때 까닭은 지금 값으로 다시 정한다
//     까닭은 메모리를 먼저 본다. 둘 다 모자라면 memory 다
//     직전 상태가 없거나 마지막 표본이 2분보다 오래됐으면 직전 상태를 닫힘으로 본다. 낡은 열림을 이어 가지 않는다
//     기준값은 환경 변수, 머신 설정, 기본값 순서로 읽는다(capacity-limits.ts)
//
// 파일(머신 폴더 lib/machine/machine.ts 의 capacity/, 잠금 capacity/lock 아래에서만 쓴다)
//     samples.json  최근 3분 표본. 형식은 capacity-samples.schema.ts
//     state.json    열림과 닫힘. 형식은 capacity-state.schema.ts
//     last.json     직전 판단. 3초 안에 다시 부르면 재지 않고 이것을 낸다. 형식은 capacity-last.schema.ts
//     log.jsonl     판단마다 한 줄. 하루 지난 줄은 한 시간에 한 번 지운다. 형식은 capacity-log.schema.ts, 지운 시각 log-pruned 는 capacity-log-pruned.schema.ts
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
//     worker 를 띄우지 못하는 이유 한 줄. 띄울 수 있으면 null 이다. 메모리 free 가 MEM 미만이면 기다린다.
//     CPU 여유는 머신 설정 capacity.launch_cpu 가 있을 때만 보고, 그 값 미만이면 기다린다(스펙 DECISION39).
// reserveWorker(deps)
//     맥 전체 worker 상한과 증원 간격(머신 설정 capacity.grow_interval_sec, 기본 120초)을 확인하고 Orca 목록에 반영되기 전까지 한 자리를 예약한다.
//     증원 간격은 증원 예약을 잡은 시각(시작했으면 시작 시각)부터 센다. 준비가 길어도 간격이 지나면 다음 증원을 받는다(받은 요청 99).
//     여러 저장소가 기다리면 등록 시각이 이른 요청에 차례를 준다(lib/machine/launch-turn.ts). 다른 저장소의 더 이른 요청이 기다리면 이 요청은 양보한다.
//     출근한 동안(lib/machine/work-mode.ts 의 workSplit) 개인 저장소의 요청은 개인 저장소 worker 가 work.personal_max 개 이상이면 cause max 로 기다린다.
//     개인 worker 의 수는 Orca 목록의 워크트리와 시작 예약의 저장소로 센다. 저장소를 모르면 개인으로 센다. 이미 도는 worker 와 그 자리를 이어 쓰는 띄우기는 막지 않는다.
//     회사 저장소의 요청은 맥 전체 상한만 보고, 개인 저장소의 앞선 요청에 양보하지 않는다.
//     한 번도 관측되지 않았고 자원이 없는 unsupervised 기록은 그 터미널이 목록에 없으면 자리에 세지 않는다. 목록을 읽지 못하면 센다.
//     띄우지 못하면 { reason, cause } 를 낸다. 잠금 경쟁이나 증원 간격이면 다시 시도할 시각도 낸다.
//     파일(머신 폴더의 worker-launch/)의 형식은 worker-launch-lock.schema.ts, worker-launch-allowance.schema.ts, worker-launch-start.schema.ts 가 정의한다.

import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { cpus, loadavg, uptime } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { objectOr } from "../../core/json.ts"
import { locked } from "../flock.ts"
import { machineDir } from "./machine.ts"
import { parseLast, type Last, type Observed } from "./capacity-last.schema.ts"
import { memLimit, thresholds } from "./capacity-limits.ts"
import type { CapacityLogLine } from "./capacity-log.schema.ts"
import { parsePrunedAt } from "./capacity-log-pruned.schema.ts"
import { parseSamples, type Sample } from "./capacity-samples.schema.ts"
import { parseState, type Reason, type State } from "./capacity-state.schema.ts"
import { describeWaiter, earlierWaiter } from "./launch-turn.ts"
import type { WaitCause } from "./launch-turn.schema.ts"
import { growIntervalSec, launchCpu, workerMax } from "./machine-config.ts"
import { freeText, readMemory, type Free } from "./memory.ts"
import { workSplit } from "./work-mode.ts"
import { repoKind, type RepoKind } from "./work-repo.ts"
import { parseWorkerAllowance, type WorkerAllowance } from "./worker-launch-allowance.schema.ts"
import { parseWorkerStart, type WorkerStart } from "./worker-launch-start.schema.ts"
import { allWorkers, LookupError, rowHandles, workerWorktree, type WorkerRow } from "../cleanup/ownership.ts"
import { mainCheckout } from "../git.ts"
import { identity, sameIdentity } from "../process.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { isLive } from "../worker/worker-state.ts"
import { terminalFacts } from "../coordinator/main-coordinator.ts"

export { thresholds }

export const WINDOW_SEC = 60
export const STALE_SEC = 120
const KEEP_SEC = 180
// 남은 표본이 없을 때 한 번 재는 길이. 두 번 잰다
const SHORT_MS = 5000
const LOG_KEEP_MS = 24 * 3600 * 1000
const LOG_PRUNE_MS = 3600 * 1000
// 직전 판단을 다시 쓰는 시간. 검사 대기열은 5초마다 부른다
const REUSE_MS = 3000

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
  // CPU 만으로 본 상태. 필요한 메모리로 판단하는 검사는 % 기준으로 닫힌 상태를 쓰지 않는다(lib/machine/memory-need.ts)
  let cpuOpen = prev !== null && input.lastSampleAgeSec <= STALE_SEC && (prev.cpuOpen ?? prev.open)
  if (cpuOpen && cpuLow) cpuOpen = false
  else if (!cpuOpen && (input.windowSec >= WINDOW_SEC || input.shortCheck === true) && input.cpuIdlePct >= limits.openCpu) cpuOpen = true
  const changedAt = prev !== null && prev.open === open ? prev.changedAt : now
  return { open, changedAt, reason, lastSampleAt: now, ...(cpuOpen === open ? {} : { cpuOpen }) }
}

export type Deps = {
  dir?: string
  cpuTimes?: () => { busy: number; idle: number }
  memory?: () => Free | null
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

// 없거나 깨졌으면 null 이다. 깨진 파일은 지운다
function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") rmSync(file, { force: true })
    return null
  }
}

export function capacityDir(dir?: string): string {
  return dir ?? join(machineDir(), "capacity")
}

// 표본을 더하고 저장한 표본 목록을 돌려준다. 잠금 아래에서만 부른다
function addSample(dir: string, sample: Sample): Sample[] {
  const file = join(dir, "samples.json")
  const kept = parseSamples(readJson(file)).filter((s) => s.boot === sample.boot && sample.at - s.at <= KEEP_SEC * 1000 && s.at < sample.at)
  const all = [...kept, sample]
  writeFileSync(file, JSON.stringify(all))
  return all
}

export async function observe(now = Date.now(), deps: Deps = {}): Promise<Observed> {
  const forced = process.env.ORCH_CAPACITY_FORCE
  if (forced === "open" || forced === "cpu" || forced === "memory") {
    const isOpen = forced === "open"
    return {
      open: isOpen,
      reason: isOpen ? null : forced,
      ...(forced === "memory" ? { cpuOpen: true } : {}),
      cpuIdlePct: forced === "cpu" ? 5 : 50,
      memFreePct: forced === "memory" ? 10 : 50,
      load1: 0,
      windowSec: WINDOW_SEC,
    }
  }
  const dir = capacityDir(deps.dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = join(dir, "lock")
  const take = (at: number): Sample => {
    const t = (deps.cpuTimes ?? cpuTimes)()
    return { at, boot: (deps.boot ?? (() => Math.floor((Date.now() - uptime() * 1000) / 10_000) * 10))(), busy: t.busy, idle: t.idle }
  }
  // 대기 중인 검사 여럿이 짧은 간격으로 부르면 직전 판단을 그대로 쓴다. 기다리는 검사 수만큼 프로세스가 늘지 않게 한다
  const recent = parseLast(readJson(join(dir, "last.json")))
  if (recent && now >= recent.at && now - recent.at < REUSE_MS) return recent.observed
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
  const memory = (deps.memory ?? readMemory)() ?? { freePct: 0 }
  const memFreePct = memory.freePct
  const load1 = (deps.load ?? (() => loadavg()[0]))()
  return locked(lock, () => {
    const stateFile = join(dir, "state.json")
    const prev = parseState(readJson(stateFile))
    // 시계를 되돌리면 앞날의 시각이 남는다. 그만큼 떨어진 표본도 낡은 것으로 본다
    const lastSampleAgeSec = prev ? Math.abs(at - prev.lastSampleAt) / 1000 : Infinity
    const next = decide(prev, { cpuIdlePct: idlePct, memFreePct, windowSec, lastSampleAgeSec, shortCheck }, at)
    writeFileSync(stateFile, JSON.stringify(next))
    const observed: Observed = {
      open: next.open,
      reason: next.reason,
      ...(next.cpuOpen === undefined ? {} : { cpuOpen: next.cpuOpen }),
      cpuIdlePct: Math.round(idlePct),
      memFreePct,
      ...(memory.limitBytes === undefined ? {} : { memLimitBytes: memory.limitBytes }),
      load1: Math.round(load1 * 10) / 10,
      windowSec: Math.round(windowSec),
      ...(shortCheck ? { shortCheck: true } : {}),
    }
    writeLog(dir, at, observed)
    const last: Last = { at, observed }
    writeFileSync(join(dir, "last.json"), JSON.stringify(last))
    return observed
  })
}

function writeLog(dir: string, at: number, observed: Observed): void {
  const file = join(dir, "log.jsonl")
  const line: CapacityLogLine = { at, ...observed }
  appendFileSync(file, `${JSON.stringify(line)}\n`)
  const marker = join(dir, "log-pruned")
  const last = parsePrunedAt(readJson(marker))
  if (Math.abs(at - last) < LOG_PRUNE_MS) return
  let lines: string[] = []
  try {
    lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
  } catch {
    return
  }
  const kept = lines.filter((line) => {
    try {
      return at - (JSON.parse(line) as CapacityLogLine).at <= LOG_KEEP_MS
    } catch {
      return false
    }
  })
  writeFileSync(file, kept.length > 0 ? `${kept.join("\n")}\n` : "")
  writeFileSync(marker, JSON.stringify(at))
}

// 메모리 free 의 글. 계정의 한도에서 나온 값이면 그 한도를 붙인다
const memText = (o: Observed): string => freeText({ freePct: o.memFreePct, limitBytes: o.memLimitBytes })

// 사람이 읽는 이유 줄의 숫자 부분
export function describe(o: Observed): string {
  return `CPU 여유 ${o.cpuIdlePct}%, 메모리 free ${memText(o)}`
}

// worker 띄우기를 막는 이유. 열림과 닫힘을 보지 않아 CPU 로 닫힌 맥에서도 메모리가 넉넉하면 null 이다
export function launchBlock(o: Observed): string | null {
  const mem = memLimit()
  if (o.memFreePct < mem) return `메모리 여유를 기다린다(free ${memText(o)}, 기준 ${mem}%)`
  const cpu = launchCpu()
  if (cpu !== undefined && o.cpuIdlePct < cpu) return `머신 설정 capacity.launch_cpu 의 CPU 여유를 기다린다(여유 ${o.cpuIdlePct}%, 기준 ${cpu}%)`
  return null
}

// worker 는 검사와 다른 잠금과 시각을 쓴다. 시작 명령을 기다리는 동안에는 잠금 대신 예약 파일이 한 자리를 잡는다.
// WORKER_START_MS 는 시작 예약이 Orca 목록에 보이기를 기다리는 시간이다. 증원 간격(머신 설정 capacity.grow_interval_sec, 기본 120초)과 따로 둔다.
const WORKER_START_MS = 120_000
const LAUNCH_LOCK_RETRY_MS = 2000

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

// 터미널이 없는 옛 기록인가. 모양이 맞는 행이 있을 때만 목록을 읽는다. 목록을 읽지 못했거나 handle 이 없으면 아니라고 본다
function staleRecord(row: WorkerRow, terminals: () => ReturnType<typeof terminalFacts>): boolean {
  const projection = objectOr(row.projection)
  const neverObserved =
    row.workerState === "unsupervised" &&
    objectOr(projection.stage).worker === "unsupervised" &&
    objectOr(projection.liveness).verdict === "unverifiable" &&
    objectOr(projection.evidence).lastObservedAt === null &&
    objectOr(projection.resource).state === "absent"
  if (!neverObserved) return false
  const handles = [...rowHandles(row)]
  const list = terminals()
  return typeof list !== "string" && handles.length > 0 && !handles.some((handle) => list.has(handle as string))
}

// 사람이 읽는 간격과 조사. 60 의 배수면 분으로 쓴다
function growWait(sec: number): string {
  return sec % 60 === 0 ? `${sec / 60}분을` : `${sec}초를`
}

// 출근한 동안 이 요청을 개인과 회사 가운데 무엇으로 볼지. 나누지 않으면 null 이다. 원격이나 별칭을 읽지 못한 요청은 막지 않게 회사 쪽으로 본다
function workShare(repo: string | undefined, now: number): { personal: boolean; max: number; isPersonal: (repo: string | null | undefined) => boolean } | null {
  const split = repo === undefined ? null : workSplit(now)
  if (!split) return null
  const known = new Map<string, RepoKind>()
  const kindOf = (path: string): RepoKind => {
    // 같은 저장소의 워크트리는 판정이 같다. worker 마다 다시 읽지 않는다
    const main = mainCheckout(path)
    const kind = known.get(main) ?? repoKind(path, split.settings)
    known.set(main, kind)
    return kind
  }
  return { personal: kindOf(repo!) === "personal", max: split.settings.personalMax, isPersonal: (path) => !path || kindOf(path) !== "work" }
}

export async function reserveWorker(
  deps: {
    observe?: typeof observe
    workers?: typeof allWorkers
    terminals?: typeof terminalFacts
    now?: () => number
    reuseTerminal?: string
    replaceTerminal?: string
    // 방금 끈 worker 의 일을 이어받는 띄우기(orch worker relaunch). 하던 일을 끊지 않는 것이 먼저라 개인 상한을 잠깐 넘을 수 있다.
    // 넘은 동안 새 개인 작업은 시작하지 않고, 맥 전체 상한은 이때도 지킨다. 출근한 동안의 개인 상한과, 그 상한에 막힌 다른 개인 저장소의 앞선 요청을 보지 않는다
    takesOver?: boolean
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
  let share = workShare(deps.turn?.repo, clock())
  const passes = (repo: string) => share !== null && (!share.personal || deps.takesOver === true) && share.isPersonal(repo)
  const ahead = !deps.replaceTerminal && !deps.reuseTerminal && deps.turn ? earlierWaiter(deps.turn, clock(), passes) : null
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
    let terminalList: ReturnType<typeof terminalFacts> | undefined
    const readTerminals = () => (terminalList ??= (deps.terminals ?? terminalFacts)(3_000))
    const activeRows = activeLocalWorkers(rows).filter((row) => !staleRecord(row, readTerminals))
    const active = new Set(activeRows.map((row) => row.agentTerminalHandle || row.dispatchId || row))
    const terminals = new Set(activeRows.flatMap((row) => [...rowHandles(row)]))
    const listed = new Set(rows.map((row) => row.dispatchId))
    const allowanceFile = join(dir, "allowance.json")
    let committed = parseWorkerAllowance(readJson(allowanceFile), now)
    let provisional = committed
    let pending = 0
    const pendingRepos: (string | undefined)[] = []
    const replacing = new Set<string>()
    for (const name of readdirSync(dir).filter((name) => name.startsWith("start-") && name.endsWith(".json"))) {
      const file = join(dir, name)
      const start = parseWorkerStart(readJson(file))
      if (!start) {
        rmSync(file, { force: true })
        continue
      }
      const visible = (start.dispatch !== null && listed.has(start.dispatch)) || (start.terminal && terminals.has(start.terminal))
      const running = typeof start.identity === "string" && sameIdentity(start.identity, identity(start.pid))
      let pendingStart = running || Math.abs(now - Math.max(start.startedAt ?? 0, start.at)) < WORKER_START_MS
      if (!visible && start.terminal) {
        const list = readTerminals()
        // 닫힘을 확인하거나 dispatch 목록에 들어오기 전에는 이미 실행 중인 에이전트의 자리를 지킨다.
        pendingStart = typeof list === "string" || list.has(start.terminal)
        if (start.terminal === deps.reuseTerminal && typeof list !== "string" && list.has(start.terminal)) return { lease: null }
      }
      // 준비 중에는 예약의 시각만 본다. 확정 거절로 예약을 지우면 이 시각도 사라진다.
      const raisedAt = start.startedAt ?? start.at
      const growth = start.growth && raisedAt <= now ? { raisedAt, count: start.growthCount ?? committed.count } : null
      if (!visible && pendingStart) {
        if (growth && raisedAt >= provisional.raisedAt) provisional = growth
        // 옛 에이전트가 살아 있는 동안 같은 자리를 두 번 세지 않는다. 옛 터미널이 닫히면 예약이 자리를 지킨다.
        if (!start.replaces || !terminals.has(start.replaces)) {
          pending++
          pendingRepos.push(start.repo)
        }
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
    // 목록을 읽는 사이 출근 모드가 켜지거나 꺼졌을 수 있다. 개인 상한과 차례는 지금의 모드로 정한다
    share = workShare(deps.turn?.repo, clock())
    const replaces = deps.replaceTerminal
    if (replaces && replacing.has(replaces)) return { reason: "같은 터미널을 다시 띄우는 중이다", cause: "other" }
    const replacement = replaces && terminals.has(replaces) ? replaces : undefined
    if (occupied + (replacement ? 0 : 1) > max) return { reason: `맥 전체 worker 상한 ${occupied}/${max}`, cause: "max" }
    if (share?.personal && !replacement && !deps.takesOver) {
      const { isPersonal } = share
      const personal = new Set(activeRows.filter((row) => isPersonal(workerWorktree(row))).map((row) => row.agentTerminalHandle || row.dispatchId || row)).size + pendingRepos.filter(isPersonal).length
      if (personal >= share.max) return { reason: `출근한 동안 맥의 개인 저장소 worker 상한 ${personal}/${share.max}. 나머지 자리는 회사 저장소가 쓴다`, cause: "max" }
    }
    const growSec = growIntervalSec()
    // Orca 목록을 읽는 동안 더 먼저 등록한 요청이 생겼을 수 있다.
    const earlier = !replacement && deps.turn ? earlierWaiter(deps.turn, now, passes) : null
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
      ...(deps.turn ? { repo: mainCheckout(deps.turn.repo) } : {}),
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
