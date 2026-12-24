// 맥 상태를 판단하는 기준값을 읽는다. 순서는 환경 변수, 머신 설정(capacity 절), 기본값이다.
// 검사 대기열의 열림과 닫힘, worker 띄우기(machine-capacity.ts), 메모리 대기(slot/mem-gate.ts)가 같은 값을 쓰게 하려고 한곳에 둔다.
//
//     ORCH_CAPACITY_OPEN_CPU   capacity.open_cpu   DEFAULT_OPEN_CPU
//     ORCH_CAPACITY_CLOSE_CPU  capacity.close_cpu  DEFAULT_CLOSE_CPU
//     ORCH_CAPACITY_MEM        capacity.min_mem    DEFAULT_MIN_MEM
//
// 머신 설정이 틀렸으면 까닭을 프로세스마다 한 번 표준 오류에 알리고 기본값을 쓴다. CPU 는 한쪽만 쓰면 짝 규칙이 깨질 수 있어 둘 다 기본값으로 둔다.

import { ConfigError } from "../../core/config.ts"
import { DEFAULT_CLOSE_CPU, DEFAULT_MIN_MEM, DEFAULT_OPEN_CPU } from "../../core/machine-config.ts"
import { cpuLimits, minMem } from "./machine-config.ts"

function threshold(name: string, fallback: number): number {
  // 값이 빈 변수는 없는 것으로 본다. Number("") 은 0 이라 그대로 쓰면 보호가 꺼진다
  const text = process.env[name]?.trim()
  const value = Number(text)
  return text && Number.isFinite(value) ? value : fallback
}

// 이미 알린 줄. 판단은 5초마다 불려 매번 내면 화면이 찬다
const warned = new Set<string>()

// 설정이 틀렸으면 알리고 fallback 을 낸다
function readOr<T>(read: () => T, fallback: T, note: string): T {
  try {
    return read()
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    const line = `INVALID-CONFIG ${e.message}. ${note}\n`
    if (!warned.has(line)) {
      warned.add(line)
      process.stderr.write(line)
    }
    return fallback
  }
}

// 메모리 free 의 최소 비율(%)
export function memLimit(): number {
  const config = readOr(minMem, undefined, `메모리 기준은 기본값(${DEFAULT_MIN_MEM})을 쓴다`)
  return threshold("ORCH_CAPACITY_MEM", config ?? DEFAULT_MIN_MEM)
}

export function thresholds() {
  const config = readOr<ReturnType<typeof cpuLimits>>(cpuLimits, { open: undefined, close: undefined }, `CPU 기준은 기본값(열림 ${DEFAULT_OPEN_CPU}, 닫힘 ${DEFAULT_CLOSE_CPU})을 쓴다`)
  return {
    openCpu: threshold("ORCH_CAPACITY_OPEN_CPU", config.open ?? DEFAULT_OPEN_CPU),
    closeCpu: threshold("ORCH_CAPACITY_CLOSE_CPU", config.close ?? DEFAULT_CLOSE_CPU),
    mem: memLimit(),
  }
}
