// store-gate/move.json 의 형식. 읽고 쓰는 곳은 lib/state-move.ts 다. 이 파일이 있는 동안 다른 프로세스는 상태 구간을 열지 못한다.
// mover.lock 을 쥐고 store-gate/write.tmp 에 쓴 뒤 이름을 바꾼다. 도중에 죽으면 다음 프로세스가 이 기록과 남은 폴더(state.moving, store.moving)만 보고 끝낸다
import { isObject } from "../core/json.ts"
import type { Layout } from "./state-folders.ts"

export const STORED = {
  path: "store-gate/move.json",
  summary: "상태를 옮기거나 되돌리는 일의 진행을 적어, 도중에 죽어도 다음 프로세스가 이어서 끝내게 한다.",
  cleanup: "옮기기나 되돌리기가 끝나거나 시작하기 전에 물러나면 지운다.",
}

// 이름 하나의 크기. 옮기기 앞뒤를 비교한다
export type Count = {
  files: number
  bytes?: number
  // records/ 의 .jsonl 줄 수
  lines?: number
  // 로그 경로를 고치는 두 기록(auto-merge.json, bot-prs.json)은 크기 대신 JSON 의 값 개수를 비교한다
  values?: number
}

export type Entry = {
  // state 아래의 자리
  old: string
  // store 아래의 자리
  new: string
  // 옮기지 않고 휴지통으로 보낸다
  removed?: boolean
} & Count

// 옮기는 동안 늦게 생긴 것 하나의 이름과 자리
export type LatePlace = { name: string; place: string }

export type MoveRecord = {
  version: 1
  // 가려는 배치. new 는 옮기기, old 는 되돌리기다
  direction: Layout
  // 시작한 시각(ISO 8601 UTC)
  started_at: string
  // 되돌리는 이유. 사람이 부른 되돌리기면 null
  reason: string | null
  // 없앨 파일을 보낼 휴지통 폴더의 절대경로
  trash: string
  // 센 뒤에만 있다. 없으면 아직 아무것도 옮기지 않았다
  entries?: Entry[]
  // 옮기는 동안 옛 버전이 다시 만든 파일. 비교에서 뺀다
  late: string[]
  // late 의 것을 둔 자리. 새 배치면 store/unknown/, 옛 배치면 state/ 아래의 경로다. 옛 버전이 쓴 기록에는 없다
  late_places?: LatePlace[]
  // 앞뒤 비교에서 다른 이름과 수. 사람이 읽는 글이다
  diff: string[]
  // 되돌린 뒤 비교를 마쳤다
  compared?: boolean
}

// 버전이나 방향을 모르면 읽지 못한 기록(null)이다. 나머지 칸은 검사하지 않는다
export function parseMove(value: unknown): MoveRecord | null {
  if (!isObject(value) || value.version !== 1 || (value.direction !== "old" && value.direction !== "new")) return null
  return value as unknown as MoveRecord
}
