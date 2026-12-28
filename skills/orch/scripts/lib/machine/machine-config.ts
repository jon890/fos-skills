// 이 맥 하나의 orch 설정 파일을 읽는다. 저장소 설정(lib/config.ts)과 따로 둔다.
// 파일: ORCH_MACHINE_CONFIG, 없으면 ~/.config/orch/config.json. 머신 폴더(lib/machine/machine.ts, ~/.cache/orch)는 잃어도 되는 값만 두는 곳이라
// 사용자가 정한 값은 여기 둔다. 형식과 키의 뜻은 machine-config.schema.ts, 검사는 core/machine-config.ts 가 정하고, 쓰기는 `orch config --machine` 이 한다.
//
// loadMachineConfig 는 파일이 없으면 {} 이고, 깨졌거나 검사에 걸리면 ConfigError 를 던진다. `orch config --machine` 이 쓴다.
// 값을 읽는 쪽은 loadMachineSection 으로 자기 절만 검사한다. distribute 절이 틀려도 capacity 를 읽는 쪽(workerMax 등)은 그대로 돈다.
// machine.unattended 는 unattended() 로 읽는다. 같은 절의 다른 값이 틀려도 참으로 적혀 있으면 참이다.
// machine.session_keep_days 는 sessionKeepDays() 로, machine.disk_free_gb 는 diskFreeGb() 로 읽는다.
// 그 두 키는 절이 틀리면 ConfigError 를 그대로 던진다. unattended() 처럼 넘어가지 않는다.

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { ConfigError } from "../../core/config.ts"
import { machineDistribute, type MachineDistribute } from "../../core/distribute.ts"
import {
  capacityPairProblem,
  DEFAULT_CLOUD_DEADLINE_MIN,
  DEFAULT_CLOUD_MAX,
  DEFAULT_CLOUD_WAITING_MAX,
  DEFAULT_CLOUD_WEEKLY_LIMIT,
  DEFAULT_DISK_FREE_GB,
  DEFAULT_GROW_INTERVAL_SEC,
  DEFAULT_SESSION_KEEP_DAYS,
  DEFAULT_SLOT_MAX,
  DEFAULT_UNATTENDED_WORKER_MAX,
  DEFAULT_WORK_OFF_AT,
  DEFAULT_WORK_PERSONAL_MAX,
  DEFAULT_WORKER_MAX,
  minMemProblem,
  machineSectionProblems,
  machineValueProblems,
} from "../../core/machine-config.ts"
import { isObject } from "../../core/json.ts"
import type { Capacity, MachineConfig } from "./machine-config.schema.ts"

export function machineConfigPath(): string {
  return process.env.ORCH_MACHINE_CONFIG || join(homedir(), ".config", "orch", "config.json")
}

function parse(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (e) {
    throw new ConfigError(`머신 설정을 읽지 못했다: ${file}: ${(e as Error).message}`)
  }
}

export function loadMachineConfig(file = machineConfigPath()): Record<string, Record<string, unknown>> {
  if (!existsSync(file)) return {}
  const parsed = parse(file)
  const problems = machineValueProblems(parsed)
  if (problems.length > 0) throw new ConfigError(`머신 설정 ${file} 이 틀렸다: ${problems.join("; ")}`)
  return parsed as Record<string, Record<string, unknown>>
}

// 절 하나만 검사해 읽는다. 다른 절의 문제는 보지 않는다. 그 절이 없으면 undefined 다
export function loadMachineSection<K extends keyof MachineConfig>(section: K, file = machineConfigPath()): MachineConfig[K] {
  if (!existsSync(file)) return undefined
  const parsed = parse(file)
  const problems = machineSectionProblems(parsed, section)
  if (problems.length > 0) throw new ConfigError(`머신 설정 ${file} 이 틀렸다: ${problems.join("; ")}`)
  return (parsed as MachineConfig)[section]
}

// 머신 설정의 분배 절. 틀리면 ConfigError 를 던진다. 부르는 쪽(lib/distribution/distribute.ts)이 그 절만 쓰지 않고 이유를 알린다
export function distributeSettings(): MachineDistribute {
  return machineDistribute(loadMachineSection("distribute"))
}

// 클라우드 세션의 계정과 상한. 계정이 없으면 시작하지 않는다. 절이 틀리면 ConfigError 를 던진다
export type CloudSettings = { account: string | null; max: number; waitingMax: number; weeklyLimit: number; deadlineMin: number }

export function cloudSettings(): CloudSettings {
  const values = loadMachineSection("cloud") ?? {}
  return {
    account: values.account ?? null,
    max: values.max ?? DEFAULT_CLOUD_MAX,
    waitingMax: values.waiting_max ?? DEFAULT_CLOUD_WAITING_MAX,
    weeklyLimit: values.weekly_limit ?? DEFAULT_CLOUD_WEEKLY_LIMIT,
    deadlineMin: values.deadline_min ?? DEFAULT_CLOUD_DEADLINE_MIN,
  }
}

// 출근 모드의 시각과 상한, 회사 저장소를 알아보는 목록. split 은 목록이 하나라도 있는지다. 절이 틀리면 ConfigError 를 던진다
export type WorkSettings = { offAt: string; personalMax: number; hosts: string[]; paths: string[]; split: boolean }

export function workSettings(): WorkSettings {
  const values = loadMachineSection("work") ?? {}
  const { hosts = [], paths = [] } = values
  return { offAt: values.off_at ?? DEFAULT_WORK_OFF_AT, personalMax: values.personal_max ?? DEFAULT_WORK_PERSONAL_MAX, hosts, paths, split: hosts.length + paths.length > 0 }
}

function capacity(key: keyof Capacity, fallback: number): number {
  return loadMachineSection("capacity")?.[key] ?? fallback
}

export function slotMax(): number {
  return capacity("slot_max", DEFAULT_SLOT_MAX)
}

// 대화 기록 보관 일수. 키가 없으면 기본 일수다. JSON false 면 지우지 않는다. 절이 틀리면 ConfigError 를 던진다
export function sessionKeepDays(): number | false {
  return loadMachineSection("machine")?.session_keep_days ?? DEFAULT_SESSION_KEEP_DAYS
}

// 홈 폴더 여유 알림 기준(GB). 키가 없으면 기본 GB 다. 0 이면 알림이 나가지 않는다. 절이 틀리면 ConfigError 를 던진다
export function diskFreeGb(): number {
  return loadMachineSection("machine")?.disk_free_gb ?? DEFAULT_DISK_FREE_GB
}

// 이 머신이 사람 없는 원격 인스턴스인지. 절을 검사하지 않고 이 값만 본다. 다른 값의 오타 때문에 사람이 있는 장비로 보면 상한이 늘고 전송 전 확인을 건너뛴다.
// 틀린 값은 doctor 가 INVALID-CONFIG 로 알린다. 파일이 없거나 JSON 이 깨졌으면 거짓이다
export function unattended(): boolean {
  const file = machineConfigPath()
  if (!existsSync(file)) return false
  try {
    const parsed = parse(file)
    return isObject(parsed) && isObject(parsed.machine) && parsed.machine.unattended === true
  } catch (e) {
    if (e instanceof ConfigError) return false
    throw e
  }
}

// 설정에 값이 있으면 그 값이다. 없으면 사람이 없는 인스턴스는 DEFAULT_UNATTENDED_WORKER_MAX, 그 밖은 DEFAULT_WORKER_MAX 다
export function workerMax(): number {
  return capacity("worker_max", unattended() ? DEFAULT_UNATTENDED_WORKER_MAX : DEFAULT_WORKER_MAX)
}

// 맥 전체 worker 수를 늘린 뒤 다음 증원까지 기다리는 초
export function growIntervalSec(): number {
  return capacity("grow_interval_sec", DEFAULT_GROW_INTERVAL_SEC)
}

// worker 띄우기가 기다리는 최소 CPU 여유(%). 없으면 undefined 이고 띄우기는 CPU 를 보지 않는다
export function launchCpu(): number | undefined {
  const value = capacity("launch_cpu", Number.NaN)
  return Number.isNaN(value) ? undefined : value
}

// 머신 설정의 메모리 free 최소 비율(%). 없으면 undefined 다. 파일이나 값이 틀렸으면 ConfigError 를 던진다
export function minMem(): number | undefined {
  // 절 검사는 min_mem 의 범위를 보지 않으므로 여기서 본다
  const value = loadMachineSection("capacity")?.min_mem
  const problem = minMemProblem(value)
  if (problem) throw new ConfigError(`머신 설정 ${machineConfigPath()} 이 틀렸다: ${problem}`)
  return value
}

// 머신 설정의 CPU 여유 기준. 없으면 undefined 다. 파일이 틀렸거나 닫힘이 열림 이상이면 ConfigError 를 던진다
export function cpuLimits(): { open: number | undefined; close: number | undefined } {
  const open = capacity("open_cpu", Number.NaN)
  const close = capacity("close_cpu", Number.NaN)
  const pair = capacityPairProblem(Number.isNaN(open) ? undefined : open, Number.isNaN(close) ? undefined : close)
  if (pair) throw new ConfigError(`머신 설정 ${machineConfigPath()} 이 틀렸다: ${pair}`)
  return { open: Number.isNaN(open) ? undefined : open, close: Number.isNaN(close) ? undefined : close }
}
