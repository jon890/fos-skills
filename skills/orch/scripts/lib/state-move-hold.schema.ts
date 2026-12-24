// store-gate/hold.json 의 형식. 읽고 쓰는 곳은 lib/state-move.ts 다. mover.lock 을 쥐고 쓴다. 파일이 있으면 상주 루프가 자동으로 옮기지 않는다.
import { isObject } from "../core/json.ts"

export const STORED = {
  path: "store-gate/hold.json",
  summary: "상태를 되돌린 뒤 자동 옮기기를 끈 시각과 이유를 적는다.",
  cleanup: "`orch paths layout enable` 이 지운다.",
}

export type Hold = {
  // 끈 시각(ISO 8601 UTC). 내용을 읽지 못했으면 빈 글이다
  at: string
  // 옮기다가 스스로 되돌린 이유. 사람이 되돌렸거나 옮기기 전에 껐으면 null
  reason: string | null
}

// 파일이 있을 때만 부른다. 객체가 아니어도 끈 것으로 본다. 내용을 읽지 못해도 있으면 옮기지 않는다
export function parseHold(value: unknown): Hold {
  return isObject(value) ? (value as Hold) : { at: "", reason: null }
}
