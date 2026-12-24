// store/workers/launched-workers/not-main/<UUID>.json 의 형식. 쓰는 곳은 lib/coordinator/main-guard.ts, 읽는 곳은 lib/coordinator/main-guard-context.ts 다.
// 띄우기 기록 폴더 안에 있지만 worker 가 아니므로 worker 목록에 넣지 않는다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/workers/launched-workers/not-main/<UUID>.json",
  summary: "메인이 아닌 Run 이 `--not-main` 으로 쓰기 명령을 부른 기록이며 그 명령이 띄운 자식도 이 기록으로 통과한다.",
  cleanup: "명령이 지우지 않는다.",
}

export type NotMain = {
  // 자식에게 환경 변수(ORCH_MAIN_GUARD_RECEIPT)로 넘긴 토큰의 SHA-256. 토큰은 비밀값이라 기록에 남기지 않는다
  receipt_hash: string
  // 대상 저장소의 주 checkout
  repo: string
  // 명령을 부른 Run. Run 에 묶이지 않은 셸은 우회 없이 통과해 기록을 남기지 않으므로 지금 쓰는 기록에는 늘 있다
  caller_run: string | null
  // 대상 저장소의 메인 Run. 메인이 없으면 우회 없이 통과해 기록을 남기지 않으므로 지금 쓰는 기록에는 늘 있다
  main_run: string | null
  // 우회한 명령. `worker launch` 처럼 묶음과 동사로 적는다
  command: string
  // --not-main 에 준 이유. 메인에게 가는 알림에도 적는다
  reason: string
  // 적은 시각(ISO 8601 UTC)
  at: string
  // 메인에게 알렸는가. 거짓으로 먼저 쓰고 알림을 보낸 뒤 참으로 바꾼다. 거짓이면 자식이 이어받지 못한다
  notified: boolean
}

// 자식이 이어받을 수 있는 기록만 낸다. 메인에게 알렸고, 두 Run 이 문자열이고, 이유가 비지 않아야 한다. 아니면 null 이고 자식은 스스로 메인인지 확인한다.
// receipt_hash 와 repo 는 읽는 쪽이 자기 값과 비교한다
export function parseNotMain(value: unknown): (NotMain & { caller_run: string; main_run: string }) | null {
  if (!isObject(value) || value.notified !== true || typeof value.main_run !== "string" || typeof value.caller_run !== "string" || typeof value.reason !== "string" || !value.reason.trim()) return null
  return value as NotMain & { caller_run: string; main_run: string }
}
