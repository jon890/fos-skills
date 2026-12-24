// 머신 폴더 limit-cleared.json 의 형식. 읽고 쓰는 곳은 lib/worker/limit-cleared.ts 다. 파일 옆 잠금 안에서 읽고 rename 으로 쓴다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/limit-cleared.json",
  summary: "`orch worker limit-clear <제공자>` 를 부른 마지막 시각이라, 풀리는 시각을 모르는 Codex 크레딧 소진 가운데 이 시각까지의 기록을 새 띄우기가 풀린 것으로 본다.",
  cleanup: "지우지 않는다. 지워지면 그 소진을 다시 소진으로 본다.",
}

// 제공자 이름에서 부른 시각(ms)으로 간다. 계정은 나누지 않는다. 다른 계정의 소진까지 풀렸으면 그 계정의 다음 기록이 다시 소진을 알린다
export type LimitCleared = Record<string, unknown>

// 객체가 아니면 빈 기록이다. 값은 확인하지 않아 다시 쓸 때도 그대로 남고, 읽는 쪽(limitClearedAt)이 유한한 수만 쓴다
export function parseLimitCleared(value: unknown): LimitCleared {
  return isObject(value) ? value : {}
}
