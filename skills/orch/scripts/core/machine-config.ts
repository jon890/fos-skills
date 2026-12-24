// 머신 설정(lib/machine/machine-config.ts 의 파일)의 검사표. 저장소 설정(core/config.ts)과 달리 이 맥 하나의 값만 둔다.
// 원본 표는 docs/data-schema.md 「머신 설정」 이다.
//
//   capacity.slot_max    맥 공용 검사 대기열의 안전 상한(양의 안전한 정수, 기본 DEFAULT_SLOT_MAX)
//   capacity.worker_max  맥 전체 worker 안전 상한(양의 안전한 정수, 기본 DEFAULT_WORKER_MAX)
//   capacity.open_cpu    닫힌 맥이 열리는 CPU 여유 비율(0~100 의 수, 기본 DEFAULT_OPEN_CPU)
//   capacity.close_cpu   열린 맥이 닫히는 CPU 여유 비율(0~100 의 수, 기본 DEFAULT_CLOSE_CPU). 열림 기준보다 작아야 한다
//   capacity.min_mem     검사 대기열, worker 띄우기, 메모리 대기가 함께 쓰는 메모리 free 최소 비율(MIN_MEM_FLOOR~100 의 수, 기본 DEFAULT_MIN_MEM)
//   capacity.launch_cpu  worker 띄우기가 기다리는 최소 CPU 여유 비율(0~100 의 수, 기본 없음). 없으면 띄우기는 CPU 를 보지 않는다. 검사 대기열은 이 값을 읽지 않는다
//   capacity.grow_interval_sec  맥 전체 worker 수를 늘린 뒤 다음 증원까지 기다리는 초(양의 안전한 정수, 기본 DEFAULT_GROW_INTERVAL_SEC)
//   distribute.instances, distribute.wait_min  기다리는 기능을 넘길 인스턴스와 대기 시간. 검사와 기본값은 core/distribute.ts 가 소유한다
//   machine.unattended   사람 없는 원격 인스턴스인지(참, 거짓, 기본 거짓). 참이면 capacity.worker_max 의 기본값이 DEFAULT_UNATTENDED_WORKER_MAX 이고,
//                        코디네이터는 `orch relay --help` 의 안내를 따른다. 설계: docs/features/orch/instance-distribution/design.md 의 "원격 인스턴스 코디네이터(PR3)"
//   machine.session_keep_days  orch 워크트리 대화 기록을 지우기 전 보관 일수(양의 안전한 정수, 기본 DEFAULT_SESSION_KEEP_DAYS). JSON false 면 지우지 않는다. 0 은 거절한다
//   machine.disk_free_gb  홈 폴더 여유 알림 기준(GB, 1024^3, 0 이상의 유한한 수, 기본 DEFAULT_DISK_FREE_GB). 0 이면 여유가 음수가 될 수 없어 알림이 나가지 않는다. 음수와 JSON false 는 거절한다
//   cloud.account        클라우드 세션을 시작할 Orca 의 Claude 계정 id(기본 없음). 없으면 시작하지 않는다
//   cloud.max            맥 전체에서 동시에 도는 클라우드 작업 수(양의 안전한 정수)
//   cloud.waiting_max    첫 신호를 기다리는 클라우드 세션을 쌓아 둘 수(양의 안전한 정수, 기본 DEFAULT_CLOUD_WAITING_MAX)
//   cloud.weekly_limit   이 주간 사용량(%)을 넘으면 시작하지 않는다(0~100 의 수)
//   cloud.deadline_min   PR 이 없으면 알리는 기한(분, 양의 안전한 정수)
//
// machineProblems 는 파일 전체의 문제를 `<경로>: <이유>` 글로 모은다. 던지지 않는다.
// 읽는 쪽은 절마다 따로 본다(machineSectionProblems). 한 절의 문제가 다른 절을 읽지 못하게 만들지 않는다.

import { DISTRIBUTE_MACHINE_KEYS, machineDistributeProblems } from "./distribute.ts"
import { isObject } from "./json.ts"

export const MACHINE_SECTIONS: readonly string[] = ["capacity", "distribute", "machine", "cloud"]
export const CAPACITY_KEYS: readonly string[] = ["slot_max", "worker_max", "open_cpu", "close_cpu", "min_mem", "launch_cpu", "grow_interval_sec"]
export const DEFAULT_SLOT_MAX = 4
export const DEFAULT_WORKER_MAX = 10
// 사람이 없는 인스턴스의 worker 안전 상한 기본값(스펙 instance-distribution DECISION19)
export const DEFAULT_UNATTENDED_WORKER_MAX = 3
export const MACHINE_KEYS: readonly string[] = ["unattended", "session_keep_days", "disk_free_gb"]
export const CLOUD_KEYS: readonly string[] = ["account", "max", "waiting_max", "weekly_limit", "deadline_min"]
export const DEFAULT_CLOUD_MAX = 2
export const DEFAULT_CLOUD_WAITING_MAX = 12
export const DEFAULT_CLOUD_WEEKLY_LIMIT = 80
export const DEFAULT_CLOUD_DEADLINE_MIN = 60
export const DEFAULT_SESSION_KEEP_DAYS = 14
export const DEFAULT_DISK_FREE_GB = 50
export const DEFAULT_OPEN_CPU = 30
export const DEFAULT_CLOSE_CPU = 15
export const DEFAULT_MIN_MEM = 35
// 0 으로 두어 메모리 보호가 꺼지는 실수를 막는 최솟값
export const MIN_MEM_FLOOR = 5
export const DEFAULT_GROW_INTERVAL_SEC = 120
// 0~100 의 수를 받는 키. 나머지는 양의 안전한 정수다
const PERCENT_KEYS: readonly string[] = ["open_cpu", "close_cpu", "launch_cpu"]

const KEYS: Record<string, readonly string[]> = { capacity: CAPACITY_KEYS, distribute: DISTRIBUTE_MACHINE_KEYS, machine: MACHINE_KEYS, cloud: CLOUD_KEYS }

export function machineKnown(names: string[]): boolean {
  const [section, key] = names
  if (!Object.hasOwn(KEYS, section)) return false
  return key === undefined || KEYS[section].includes(key)
}

// 파일 전체의 문제: 값 검사와 열림, 닫힘 CPU 기준의 짝 규칙, 메모리 기준의 범위. 쓰는 쪽(`orch config set`)과 `orch doctor` 가 쓴다
export function machineProblems(raw: unknown): string[] {
  const found = machineValueProblems(raw)
  const capacity = isObject(raw) && isObject(raw.capacity) ? raw.capacity : {}
  const pair = capacityPairProblem(capacity.open_cpu, capacity.close_cpu)
  return [...found, pair, minMemProblem(capacity.min_mem)].filter((problem) => problem !== null)
}

// 값 하나하나의 문제만 모은다. 읽는 쪽(lib/machine/machine-config.ts 의 loadMachineConfig)이 쓴다.
// 짝 규칙과 min_mem 의 범위는 그 기준을 읽는 쪽만 보고 기본값으로 돌아가게 한다. 상한 설정까지 못 읽게 만들지 않으려는 것이다
export function machineValueProblems(raw: unknown): string[] {
  if (!isObject(raw)) return ["(최상위): 객체여야 한다"]
  return Object.keys(raw).flatMap((section) => machineSectionProblems(raw, section))
}

// 절 하나의 값 문제. 읽는 쪽이 자기 절만 검사한다
export function machineSectionProblems(raw: unknown, section: string): string[] {
  if (!isObject(raw)) return ["(최상위): 객체여야 한다"]
  const found: string[] = []
  if (!Object.hasOwn(raw, section)) return found
  const body = raw[section]
  {
    if (!Object.hasOwn(KEYS, section)) {
      found.push(`${section}: 모르는 절이다. ${MACHINE_SECTIONS.join(", ")} 중 하나다`)
      return found
    }
    if (section === "distribute") return machineDistributeProblems(body)
    if (!isObject(body)) {
      found.push(`${section}: 객체여야 한다`)
      return found
    }
    for (const [key, value] of Object.entries(body)) {
      if (!KEYS[section].includes(key)) found.push(`${section}.${key}: 모르는 키다. ${KEYS[section].join(", ")} 중 하나다`)
      else if (section === "capacity" && key === "min_mem") continue
      else if (section === "machine") {
        const problem = machineKeyProblem(key, value)
        if (problem) found.push(problem)
      } else if (section === "cloud" && key === "account") {
        if (typeof value !== "string" || !/^[\w-]+$/.test(value)) found.push("cloud.account: Orca 의 Claude 계정 id 여야 한다")
      } else if (section === "cloud" && key === "weekly_limit") {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) found.push("cloud.weekly_limit: 0 이상 100 이하의 수여야 한다")
      } else if (section === "capacity" && PERCENT_KEYS.includes(key)) {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) found.push(`${section}.${key}: 0 이상 100 이하의 수여야 한다`)
      } else if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) found.push(`${section}.${key}: 양의 정수여야 한다`)
    }
  }
  return found
}

// machine 절의 키 하나. 통과면 null. unattended 만 boolean 이고, 나머지 두 키는 서로 다른 끔 값을 받는다
function machineKeyProblem(key: string, value: unknown): string | null {
  if (key === "unattended") return typeof value === "boolean" ? null : "machine.unattended: true 나 false 여야 한다"
  if (key === "session_keep_days") {
    const keep = value === false || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
    return keep ? null : "machine.session_keep_days: 양의 정수이거나 false 여야 한다"
  }
  if (key === "disk_free_gb") {
    const free = typeof value === "number" && Number.isFinite(value) && value >= 0
    return free ? null : "machine.disk_free_gb: 0 이상의 수여야 한다"
  }
  return null
}

// 메모리 기준의 범위. 없으면 문제가 아니다
export function minMemProblem(value: unknown): string | null {
  const valid = value === undefined || (typeof value === "number" && value >= MIN_MEM_FLOOR && value <= 100)
  return valid ? null : `capacity.min_mem: ${MIN_MEM_FLOOR} 이상 100 이하의 수여야 한다`
}

// 열림 기준과 닫힘 기준의 짝 규칙. 한쪽만 적혀 있으면 다른 쪽은 기본값으로 비교한다.
// 둘 다 적히지 않았거나 값 자체가 틀린 것은 여기서 보지 않는다(값 검사가 따로 알린다)
export function capacityPairProblem(open: unknown, close: unknown): string | null {
  if (open === undefined && close === undefined) return null
  const o = open === undefined ? DEFAULT_OPEN_CPU : open
  const c = close === undefined ? DEFAULT_CLOSE_CPU : close
  if (typeof o !== "number" || typeof c !== "number" || !Number.isFinite(o) || !Number.isFinite(c)) return null
  return c >= o ? `capacity.close_cpu: 닫힘 기준(${c})은 열림 기준(${o})보다 작아야 한다. 안 적은 쪽은 기본값(열림 ${DEFAULT_OPEN_CPU}, 닫힘 ${DEFAULT_CLOSE_CPU})으로 본다` : null
}
