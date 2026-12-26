// queue 절에서 머지 전 검사, 머지 큐, 상주 루프가 함께 읽는 작은 키의 판정. 값 꼴과 기본값은 키 정의 표(config-keys.ts 의 QUEUE)가 갖는다.
// core/config.ts 에 있다가 타입 구역(config-zone.ts)이 config.ts 를 불러 순환이 되므로 여기로 옮겼다.

import { readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"
import type { BatchSetting, RequiredRule, VerificationCarryOver } from "./config-keys.ts"

// queue.allow_no_checks. 없으면 false 이고 참거짓이 아니면 ConfigError 다
export function allowNoChecksOf(config: Config): boolean {
  return readKeys(config, "queue", ["allow_no_checks"]).allow_no_checks
}

// queue.block_skipped_required. 없으면 false 이고 참거짓이 아니면 ConfigError 다
export function blockSkippedRequiredOf(config: Config): boolean {
  return readKeys(config, "queue", ["block_skipped_required"]).block_skipped_required
}

// queue.required_rules. 없으면 빈 목록이고 꼴이 틀리면 ConfigError 다
export function requiredRulesOf(config: Config): RequiredRule[] {
  return readKeys(config, "queue", ["required_rules"]).required_rules ?? []
}

// queue.verification_carry_over. 없거나 끄면 null 이고, 꼴이 틀리거나 경로 없이 켜면 ConfigError 다
export function verificationCarryOverOf(config: Config): VerificationCarryOver | null {
  return readKeys(config, "queue", ["verification_carry_over"]).verification_carry_over ?? null
}

// queue.batch. 없거나 끄면 null 이고, 꼴이 틀리거나 위험 경로 없이 켜면 ConfigError 다
export function batchOf(config: Config): BatchSetting | null {
  return readKeys(config, "queue", ["batch"]).batch ?? null
}
