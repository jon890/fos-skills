// 맥이 새 일을 받을 수 있는지(열림, 닫힘)를 판단한다. 맥 공용 검사 대기열(slot/heavy-slot.ts)과 worker 띄우기(다음 PR)가 함께 쓴다.
// 스펙: docs/features/machine-load/spec.md 「맥 상태 판단」. 설계: docs/features/machine-load/design.md 「맥 상태」.
//
// 지표
//     CPU 여유  os.cpus() 의 코어별 누적 시간(user, nice, sys, idle, irq) 합의 표본 차이로 센 노는 비율(%).
//               os.cpus() 는 커널 집계(macOS 의 host_processor_info)라 top 과 같은 출처다. ps 의 %CPU 합은 짧은 프로세스를
//               세지 않아 쓰지 않는다(2026-12-06 측정 정정)
//     메모리    lib/memory.ts 의 free 비율. 메모리 대기(mem-gate)와 같은 값이다
//     load      판단에 쓰지 않는다. 기준을 다시 정할 근거로 기록에만 남긴다
//
// 판단(decide)
//     닫힘에서 열림  창이 60초 이상이고 CPU 여유 OPEN_CPU(30) 이상이고 메모리 free MEM(35) 이상
//     열림에서 닫힘  CPU 여유 CLOSE_CPU(15) 미만(까닭 cpu)이거나 메모리 free MEM 미만(까닭 memory)
//     그 밖          직전 상태를 유지한다. 닫힘을 유지할 때 까닭은 지금 값으로 다시 정한다
//     까닭은 메모리를 먼저 본다. 둘 다 모자라면 memory 다
//     직전 상태가 없거나 마지막 표본이 2분보다 오래됐으면 직전 상태를 닫힘으로 본다. 낡은 열림을 이어 가지 않는다
//     기준값은 사용자가 정한 상수다. 테스트만 ORCH_CAPACITY_OPEN_CPU, ORCH_CAPACITY_CLOSE_CPU, ORCH_CAPACITY_MEM 으로 바꾼다
//
// 파일(머신 폴더 lib/machine.ts 의 capacity/, 잠금 capacity/lock 아래에서만 쓴다)
//     samples.json  최근 3분 표본 [{ at, boot, busy, idle }]. 부팅 시각이 지금과 다른 표본은 버린다(재부팅하면 누적값이 처음부터 다시 센다)
//     state.json    { open, changedAt, reason, lastSampleAt }
//     last.json     직전 판단 { at, observed }. 3초 안에 다시 부르면 재지 않고 이것을 낸다
//     log.jsonl     판단마다 { at, open, reason, cpuIdlePct, memFreePct, load1, windowSec } 한 줄. 하루 지난 줄은 한 시간에 한 번 지운다
//     깨진 파일은 지우고 닫힘에서 다시 시작한다. 잘못 열리는 쪽보다 늦게 열리는 쪽이 안전하다
//
// 테스트: ORCH_CAPACITY_FORCE 가 open, cpu, memory 가운데 하나면 재지 않고 그 상태를 낸다(파일도 쓰지 않는다)
//
// observe(now, deps)
//     표본이 하나뿐이면 잠금을 풀고 1초 뒤 하나를 더 잰다. 대기열 잠금(queue.lock) 안에서 부르지 않는다.
//     메모리를 읽지 못하면 메모리 free 를 0 으로 보아 닫힌다.

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, loadavg, uptime } from 'node:os'
import { join } from 'node:path'
import { locked } from './flock.ts'
import { machineDir } from './machine.ts'
import { readMemory } from './memory.ts'

export type Reason = 'cpu' | 'memory' | null
export type State = { open: boolean; changedAt: number; reason: Reason; lastSampleAt: number }
export type Sample = { at: number; boot: number; busy: number; idle: number }
export type Observed = { open: boolean; reason: Reason; cpuIdlePct: number; memFreePct: number; load1: number; windowSec: number }

export const WINDOW_SEC = 60
export const STALE_SEC = 120
const KEEP_SEC = 180
const LOG_KEEP_MS = 24 * 3600 * 1000
const LOG_PRUNE_MS = 3600 * 1000
// 직전 판단을 다시 쓰는 시간. 검사 대기열은 5초마다 부른다
const REUSE_MS = 3000

function threshold(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return process.env[name] !== undefined && Number.isFinite(value) ? value : fallback
}

export function thresholds() {
  return {
    openCpu: threshold('ORCH_CAPACITY_OPEN_CPU', 30),
    closeCpu: threshold('ORCH_CAPACITY_CLOSE_CPU', 15),
    mem: threshold('ORCH_CAPACITY_MEM', 35),
  }
}

// 두 표본 사이에 CPU 가 논 비율(%). 시간이 흐르지 않았으면 0 이다
export function cpuIdlePct(older: Sample, newer: Sample): number {
  const busy = newer.busy - older.busy
  const idle = newer.idle - older.idle
  const total = busy + idle
  return total > 0 ? Math.max(0, Math.min(100, (idle / total) * 100)) : 0
}

export type Input = { cpuIdlePct: number; memFreePct: number; windowSec: number; lastSampleAgeSec: number }

export function decide(prev: State | null, input: Input, now: number, limits = thresholds()): State {
  const wasOpen = prev !== null && input.lastSampleAgeSec <= STALE_SEC && prev.open
  const cpuLow = input.cpuIdlePct < limits.closeCpu
  const memLow = input.memFreePct < limits.mem
  let open = wasOpen
  if (wasOpen && (cpuLow || memLow)) open = false
  else if (!wasOpen && input.windowSec >= WINDOW_SEC && input.cpuIdlePct >= limits.openCpu && !memLow) open = true
  let reason: Reason = null
  // 메모리를 먼저 본다. 메모리로 닫혔으면 30분 넘기기(heavy-slot)가 건너뛰지 않는다
  if (!open) {
    if (memLow) reason = 'memory'
    else if (input.cpuIdlePct < limits.openCpu) reason = 'cpu'
    else reason = prev?.reason ?? 'cpu'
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
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') rmSync(file, { force: true })
    return null
  }
}

function validSamples(raw: unknown): Sample[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (s): s is Sample => s !== null && typeof s === 'object' && ['at', 'boot', 'busy', 'idle'].every((k) => typeof (s as Record<string, unknown>)[k] === 'number'),
  )
}

function validState(raw: unknown): State | null {
  if (raw === null || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  if (typeof s.open !== 'boolean' || typeof s.changedAt !== 'number' || typeof s.lastSampleAt !== 'number') return null
  const reason = s.reason === 'cpu' || s.reason === 'memory' ? s.reason : null
  return { open: s.open, changedAt: s.changedAt, reason, lastSampleAt: s.lastSampleAt }
}

export function capacityDir(dir?: string): string {
  return dir ?? join(machineDir(), 'capacity')
}

// 표본을 더하고 저장한 표본 목록을 돌려준다. 잠금 아래에서만 부른다
function addSample(dir: string, sample: Sample): Sample[] {
  const file = join(dir, 'samples.json')
  const kept = validSamples(readJson(file)).filter((s) => s.boot === sample.boot && sample.at - s.at <= KEEP_SEC * 1000 && s.at < sample.at)
  const all = [...kept, sample]
  writeFileSync(file, JSON.stringify(all))
  return all
}

export async function observe(now = Date.now(), deps: Deps = {}): Promise<Observed> {
  const forced = process.env.ORCH_CAPACITY_FORCE
  if (forced === 'open' || forced === 'cpu' || forced === 'memory') {
    const isOpen = forced === 'open'
    return { open: isOpen, reason: isOpen ? null : forced, cpuIdlePct: forced === 'cpu' ? 5 : 50, memFreePct: forced === 'memory' ? 10 : 50, load1: 0, windowSec: WINDOW_SEC }
  }
  const dir = capacityDir(deps.dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = join(dir, 'lock')
  const take = (at: number): Sample => {
    const t = (deps.cpuTimes ?? cpuTimes)()
    return { at, boot: (deps.boot ?? (() => Math.floor((Date.now() - uptime() * 1000) / 10_000) * 10))(), busy: t.busy, idle: t.idle }
  }
  // 대기 중인 검사 여럿이 짧은 간격으로 부르면 직전 판단을 그대로 쓴다. 기다리는 검사 수만큼 프로세스가 늘지 않게 한다
  const recent = readJson<{ at: number; observed: Observed }>(join(dir, 'last.json'))
  if (recent && typeof recent.at === 'number' && now >= recent.at && now - recent.at < REUSE_MS && recent.observed) return recent.observed
  let samples = await locked(lock, () => addSample(dir, take(now)))
  let at = now
  if (samples.length < 2) {
    await (deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(1000)
    at = deps.sleep ? now + 1000 : Date.now()
    samples = await locked(lock, () => addSample(dir, take(at)))
  }
  const newest = samples[samples.length - 1]
  const windowed = samples.filter((s) => newest.at - s.at >= WINDOW_SEC * 1000)
  const older = windowed.length > 0 ? windowed[windowed.length - 1] : samples[0]
  const windowSec = (newest.at - older.at) / 1000
  const idlePct = cpuIdlePct(older, newest)
  const memFreePct = (deps.memory ?? (() => readMemory()?.freePct ?? null))() ?? 0
  const load1 = (deps.load ?? (() => loadavg()[0]))()
  return locked(lock, () => {
    const stateFile = join(dir, 'state.json')
    const prev = validState(readJson(stateFile))
    const lastSampleAgeSec = prev ? (at - prev.lastSampleAt) / 1000 : Infinity
    const next = decide(prev, { cpuIdlePct: idlePct, memFreePct, windowSec, lastSampleAgeSec }, at)
    writeFileSync(stateFile, JSON.stringify(next))
    const observed: Observed = { open: next.open, reason: next.reason, cpuIdlePct: Math.round(idlePct), memFreePct, load1: Math.round(load1 * 10) / 10, windowSec: Math.round(windowSec) }
    writeLog(dir, at, observed)
    writeFileSync(join(dir, 'last.json'), JSON.stringify({ at, observed }))
    return observed
  })
}

function writeLog(dir: string, at: number, observed: Observed): void {
  const file = join(dir, 'log.jsonl')
  appendFileSync(file, `${JSON.stringify({ at, ...observed })}\n`)
  const marker = join(dir, 'log-pruned')
  const last = Number(readJson<number>(marker) ?? 0)
  if (at - last < LOG_PRUNE_MS) return
  let lines: string[] = []
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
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
  writeFileSync(file, kept.length > 0 ? `${kept.join('\n')}\n` : '')
  writeFileSync(marker, JSON.stringify(at))
}

// 사람이 읽는 이유 줄의 숫자 부분
export function describe(o: Observed): string {
  return `CPU 여유 ${o.cpuIdlePct}%, 메모리 free ${o.memFreePct}%`
}
