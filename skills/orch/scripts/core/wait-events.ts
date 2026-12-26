// 사건 대기(docs/features/board/board-feature-items/design.md 「사건 대기」)의 설정 판정과 결과 판정. 입출력은 lib/advance/wait-events.ts 가 맡는다.
//
// 설정: board.wait_events 는 사건 이름에서 { command, timeout_sec } 로 가는 객체다.
//   이름은 core/step-ready.ts 의 WAIT_EVENT_NAME, command 는 비지 않은 문자열, timeout_sec 은 1 이상 600 이하의 정수(기본 60)다.
//   이름 규칙이 틀리거나 다른 키가 있으면 설정 오류다.
// 결과: 셸이 스스로 끝난 0 은 끝남, 1 은 아직, 나머지는 실패다(설계 DECISION7).
import { readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"

// 설정 판정과 기본값은 키 정의 표(config-keys.ts 의 BOARD.wait_events)가 값 꼴로 갖는다
export { DEFAULT_WAIT_EVENT_TIMEOUT_SEC, MAX_WAIT_EVENT_TIMEOUT_SEC, type WaitEvent } from "./config-keys.ts"
import type { WaitEvent } from "./config-keys.ts"

export function waitEventsOf(config: Config): Record<string, WaitEvent> {
  return readKeys(config, "board", ["wait_events"]).wait_events ?? {}
}

// 남은 시간(설계 「남은 시간」). 마감까지 RESERVE_MS 를 남기고, 그 뒤가 MIN_LEFT_MS 보다 적으면 이번 틱에는 돌리지 않는다(null)
export const WAIT_EVENT_RESERVE_MS = 30_000
export const WAIT_EVENT_MIN_LEFT_MS = 40_000

export function waitEventLimitMs(timeoutSec: number, deadline: number | null, now: number): number | null {
  const own = timeoutSec * 1000
  if (deadline === null) return own
  if (deadline - now < WAIT_EVENT_MIN_LEFT_MS) return null
  return Math.min(own, deadline - now - WAIT_EVENT_RESERVE_MS)
}

export type GroupOutcome = { kind: "exit"; code: number } | { kind: "timeout" | "overflow" | "spawn" | "orphan"; reason: string }

// 실패 이유의 종류. 한 번 알림 기록에 남겨 같은 줄의 같은 종류는 다시 알리지 않는다
export type WaitFailure = "unknown-event" | "no-owner" | "exit" | "timeout" | "overflow" | "spawn" | "orphan"
export type WaitVerdict = { kind: "done" } | { kind: "pending" } | { kind: "failed"; failure: WaitFailure; reason: string }

export function waitVerdict(outcome: GroupOutcome): WaitVerdict {
  if (outcome.kind === "exit") {
    if (outcome.code === 0) return { kind: "done" }
    if (outcome.code === 1) return { kind: "pending" }
    return { kind: "failed", failure: "exit", reason: `종료 코드 ${outcome.code}` }
  }
  return { kind: "failed", failure: outcome.kind, reason: outcome.reason }
}
