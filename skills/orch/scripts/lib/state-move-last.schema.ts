// store-gate/last.json 의 형식. 읽고 쓰는 곳은 lib/state-move.ts 의 readLast, updateLast 다. mover.lock 을 쥐고 쓴다.
import { isObject } from "../core/json.ts"
import type { LatePlace } from "./state-move.schema.ts"

export const STORED = {
  path: "store-gate/last.json",
  summary: "상태를 옮기거나 되돌린 마지막 결과와, 옮기지 못하고 있는 이유를 적는다.",
  cleanup: "명령이 지우지 않는다. 다음 옮기기나 되돌리기의 결과가 덮어쓴다.",
}

// rolled-back 은 옮기다가 스스로 되돌린 것이다
export type MoveOutcome = "moved" | "reverted" | "rolled-back"

export type MoveResult = {
  // 끝난 시각(ISO 8601 UTC)
  at: string
  outcome: MoveOutcome
  // 스스로 되돌린 이유. 아니면 null
  reason: string | null
  // 걸린 시간
  ms: number
  // 옮긴 파일의 수와 크기. 휴지통으로 보낸 것은 뺀다
  files: number
  bytes: number
  // records/ 의 줄 수
  lines: number
  // 휴지통으로 보낸 이름
  removed: string[]
  // 휴지통 폴더의 절대경로
  trash: string
  // unknown/ 에 둔 이름
  unknown: string[]
  // 옮기는 동안 옛 버전이 다시 만든 파일. 같은 이름은 한 번만 적는다
  late: string[]
  // late 의 것이 있는 자리. orch 루트 아래의 경로다. 같은 이름이 두 자리에 있을 수 있다. 옛 버전이 쓴 결과에는 없다
  late_places?: LatePlace[]
  // 앞뒤 비교에서 다른 이름과 수
  diff: string[]
  // 상주 루프가 알렸다
  notified: boolean
}

export type Pending = {
  // 처음 못 옮긴 시각(ISO 8601 UTC)
  since: string
  // 옮기지 못하고 있는 이유
  reason: string
  // 마지막으로 알린 날짜(KST 가 아니라 이 맥의 날짜). 알린 적이 없으면 null
  notified_on: string | null
}

// 옮기기가 끝나면 pending 없이 result 만 남는다
export type LastFile = { result?: MoveResult; pending?: Pending }

// 객체가 아니면 빈 기록이다. 칸은 검사하지 않는다
export function parseLast(value: unknown): LastFile {
  return isObject(value) ? (value as LastFile) : {}
}
