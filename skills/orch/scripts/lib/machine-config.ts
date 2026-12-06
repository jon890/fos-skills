// 이 맥 하나의 orch 설정 파일을 읽는다. 저장소 설정(lib/config.ts)과 따로 둔다.
// 파일: ORCH_MACHINE_CONFIG, 없으면 ~/.config/orch/config.json. 머신 폴더(lib/machine.ts, ~/.cache/orch)는 잃어도 되는 값만 두는 곳이라
// 사용자가 정한 값은 여기 둔다. 키와 검사는 core/machine-config.ts 가 소유하고, 쓰기는 `orch config --machine` 이 한다.
//
// loadMachineConfig 는 파일이 없으면 {} 이고, 깨졌거나 검사에 걸리면 ConfigError 를 던진다.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ConfigError } from '../core/config.ts'
import { DEFAULT_SLOT_MAX, DEFAULT_WORKER_MAX, machineProblems } from '../core/machine-config.ts'
import { isObject } from '../core/json.ts'

export function machineConfigPath(): string {
  return process.env.ORCH_MACHINE_CONFIG || join(homedir(), '.config', 'orch', 'config.json')
}

export function loadMachineConfig(file = machineConfigPath()): Record<string, Record<string, unknown>> {
  if (!existsSync(file)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    throw new ConfigError(`머신 설정을 읽지 못했다: ${file}: ${(e as Error).message}`)
  }
  const problems = machineProblems(parsed)
  if (problems.length > 0) throw new ConfigError(`머신 설정 ${file} 이 틀렸다: ${problems.join('; ')}`)
  return parsed as Record<string, Record<string, unknown>>
}

function capacity(key: string, fallback: number): number {
  const body = loadMachineConfig().capacity
  const value = isObject(body) ? body[key] : undefined
  return typeof value === 'number' ? value : fallback
}

export function slotMax(): number {
  return capacity('slot_max', DEFAULT_SLOT_MAX)
}

export function workerMax(): number {
  return capacity('worker_max', DEFAULT_WORKER_MAX)
}
