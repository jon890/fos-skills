// 머신 설정(lib/machine-config.ts 의 파일)의 검사표. 저장소 설정(core/config.ts)과 달리 이 맥 하나의 값만 둔다.
// 원본 표는 docs/data-schema.md 「머신 설정」 이다.
//
//   capacity.slot_max    맥 공용 검사 대기열의 안전 상한(양의 안전한 정수, 기본 DEFAULT_SLOT_MAX)
//   capacity.worker_max  맥 전체 worker 안전 상한(양의 안전한 정수, 기본 DEFAULT_WORKER_MAX)
//
// machineProblems 는 파일 전체의 문제를 `<경로>: <이유>` 글로 모은다. 던지지 않는다.

import { isObject } from './json.ts'

export const MACHINE_SECTIONS: readonly string[] = ['capacity']
export const CAPACITY_KEYS: readonly string[] = ['slot_max', 'worker_max']
export const DEFAULT_SLOT_MAX = 4
export const DEFAULT_WORKER_MAX = 10

const KEYS: Record<string, readonly string[]> = { capacity: CAPACITY_KEYS }

export function machineKnown(names: string[]): boolean {
  const [section, key] = names
  if (!Object.hasOwn(KEYS, section)) return false
  return key === undefined || KEYS[section].includes(key)
}

export function machineProblems(raw: unknown): string[] {
  if (!isObject(raw)) return ['(최상위): 객체여야 한다']
  const found: string[] = []
  for (const [section, body] of Object.entries(raw)) {
    if (!Object.hasOwn(KEYS, section)) {
      found.push(`${section}: 모르는 절이다. ${MACHINE_SECTIONS.join(', ')} 중 하나다`)
      continue
    }
    if (!isObject(body)) {
      found.push(`${section}: 객체여야 한다`)
      continue
    }
    for (const [key, value] of Object.entries(body)) {
      if (!KEYS[section].includes(key)) found.push(`${section}.${key}: 모르는 키다. ${KEYS[section].join(', ')} 중 하나다`)
      else if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) found.push(`${section}.${key}: 양의 정수여야 한다`)
    }
  }
  return found
}
