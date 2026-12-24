// store/loop/config-reference.json 의 형식. 읽고 쓰는 곳은 lib/config-reference-stamp.ts 다.

import { isObject } from "../core/json.ts"

export const STORED = {
  path: "store/loop/config-reference.json",
  summary: "설정 참고 파일의 생성기가 파일을 쓰지 않고 끝난 번들을 적어 명령마다 생성기를 다시 띄우지 않게 한다.",
  cleanup: "생성기가 참고 파일을 쓰면 지운다.",
}

export type Held = {
  // 생성기가 쓰지 않고 끝난 번들의 지문(lib/config-reference-stamp.ts 의 referenceStamp). 지문이 다르면 이 기록을 쓰지 않는다
  stamp: string
  // kept 는 Git 이 추적하는 파일이라 보존했다. 번들이 바뀔 때까지 다시 띄우지 않는다. failed 는 실패했다. at 에서 RETRY_MS 동안 다시 띄우지 않는다
  reason: "kept" | "failed"
  // 적은 시각(ms)
  at: number
}

// 객체가 아니면 기록이 없는 것이다. 칸은 검사하지 않는다
export function parseHeld(value: unknown): Held | null {
  return isObject(value) ? (value as Held) : null
}
