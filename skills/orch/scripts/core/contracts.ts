// contracts 절(config.json)을 읽는다. 머지 합치기 쪽(lib/pr/contract-merge.ts)이 쓴다. 키마다의 꼴은 키 정의 표(config-keys.ts 의 CONTRACTS)가 소유하고 검사표도 그 표를 쓴다.

import type { Config } from './config.ts'
import { configError, readKeys } from './config-zone.ts'

export type ContractSettings = { command: string; paths: RegExp }

export function contractSettings(config: Config): ContractSettings | null {
  const { merge_command: command, paths } = readKeys(config, 'contracts', ['merge_command', 'paths'])
  if (command === undefined && paths === undefined) return null
  if (command === undefined) throw configError('contracts.merge_command', 'paths 와 함께 있어야 한다', config.contracts)
  if (paths === undefined) throw configError('contracts.paths', 'merge_command 와 함께 있어야 한다', config.contracts)
  return { command, paths }
}
