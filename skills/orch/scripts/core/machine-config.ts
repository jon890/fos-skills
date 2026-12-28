// 머신 설정(lib/machine/machine-config.ts 의 파일)의 검사표. 저장소 설정(core/config.ts)과 달리 이 맥 하나의 값만 둔다.
// 키의 뜻, 값, 기본값은 lib/machine/machine-config.schema.ts 의 타입 옆 주석에 있다. 키를 더하거나 기본값을 바꾸면 그 주석도 고친다.
// distribute 절의 검사와 기본값은 core/distribute.ts 가 소유한다.
//
// machineProblems 는 파일 전체의 문제를 `<경로>: <이유>` 글로 모은다. 던지지 않는다.
// 읽는 쪽은 절마다 따로 본다(machineSectionProblems). 한 절의 문제가 다른 절을 읽지 못하게 만들지 않는다.

import { APPROVAL } from "./config-keys.ts"
import { DISTRIBUTE_MACHINE_KEYS, machineDistributeProblems } from "./distribute.ts"
import { isObject } from "./json.ts"

export const MACHINE_SECTIONS: readonly string[] = ["capacity", "distribute", "machine", "cloud", "limits", "work", "issues", "approval"]
export const CAPACITY_KEYS: readonly string[] = ["slot_max", "worker_max", "open_cpu", "close_cpu", "min_mem", "launch_cpu", "grow_interval_sec"]
export const DEFAULT_SLOT_MAX = 4
export const DEFAULT_WORKER_MAX = 10
// 사람이 없는 인스턴스의 worker 안전 상한 기본값(스펙 instance-distribution DECISION19)
export const DEFAULT_UNATTENDED_WORKER_MAX = 3
export const MACHINE_KEYS: readonly string[] = ["unattended", "session_keep_days", "disk_free_gb"]
export const CLOUD_KEYS: readonly string[] = ["account", "max", "waiting_max", "weekly_limit", "deadline_min", "codex"]
export const LIMITS_KEYS: readonly string[] = ["codex_weekly", "github_rest_reserve", "github_graphql_reserve"]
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
export const WORK_KEYS: readonly string[] = ["off_at", "personal_max", "hosts", "paths"]
export const DEFAULT_WORK_OFF_AT = "19:00"
export const DEFAULT_WORK_PERSONAL_MAX = 3
// 하루 안의 시각 HH:MM. `orch work on --until` 도 같은 형식을 받는다
export const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/
// 0~100 의 수를 받는 키. 나머지는 양의 안전한 정수다
const PERCENT_KEYS: readonly string[] = ["open_cpu", "close_cpu", "launch_cpu"]

const KEYS: Record<string, readonly string[]> = {
  capacity: CAPACITY_KEYS,
  distribute: DISTRIBUTE_MACHINE_KEYS,
  machine: MACHINE_KEYS,
  cloud: CLOUD_KEYS,
  limits: LIMITS_KEYS,
  work: WORK_KEYS,
  issues: ["auto_close"],
  approval: Object.keys(APPROVAL),
}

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
      else if (section === "approval") {
        const read = APPROVAL[key as keyof typeof APPROVAL].form(value)
        if (!read.ok) found.push(`approval.${key}${read.at ?? ""}: ${read.reason}`)
      } else if (section === "machine") {
        const problem = machineKeyProblem(key, value)
        if (problem) found.push(problem)
      } else if (section === "work" && key !== "personal_max") {
        const problem = workKeyProblem(key, value)
        if (problem) found.push(problem)
      } else if (section === "issues") {
        if (typeof value !== "boolean") found.push(`issues.${key}: true 나 false 여야 한다`)
      } else if (section === "cloud" && key === "codex") {
        if (
          !isObject(value) ||
          Object.keys(value).some((k) => k !== "max" && k !== "repos") ||
          (value.max !== undefined && (!Number.isSafeInteger(value.max) || Number(value.max) < 1)) ||
          !isObject(value.repos) ||
          Object.entries(value.repos).some(
            ([slug, v]) =>
              !/^[-.\w]+\/[-.\w]+$/.test(slug) ||
              !isObject(v) ||
              Object.keys(v).length !== 2 ||
              typeof v.env !== "string" ||
              !/^\w[\w-]*(?:~[\w-]+)?$/.test(v.env) ||
              typeof v.account !== "string" ||
              !/^[\w-]+$/.test(v.account),
          )
        )
          found.push("cloud.codex: 양의 정수 max와 repos의 저장소별 env, account를 확인한다")
      } else if (section === "cloud" && key === "account") {
        if (typeof value !== "string" || !/^[\w-]+$/.test(value)) found.push("cloud.account: Orca 의 Claude 계정 id 여야 한다")
      } else if ((section === "limits" && key === "codex_weekly") || (section === "cloud" && key === "weekly_limit") || (section === "capacity" && PERCENT_KEYS.includes(key))) {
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

// work 절의 키 하나. 통과면 null. 경로는 켠 폴더에 따라 뜻이 달라지지 않게 절대 경로와 ~/ 만 받는다
function workKeyProblem(key: string, value: unknown): string | null {
  if (key === "off_at") return typeof value === "string" && CLOCK.test(value) ? null : "work.off_at: 19:00 처럼 HH:MM 이어야 한다"
  const entry = key === "hosts" ? /^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i : /^(?:~\/|\/).*\S$/
  if (Array.isArray(value) && value.every((one) => typeof one === "string" && entry.test(one))) return null
  return key === "hosts" ? "work.hosts: git.example.com 같은 호스트 이름의 목록이어야 한다" : "work.paths: / 나 ~/ 로 시작하는 폴더 경로의 목록이어야 한다"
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
