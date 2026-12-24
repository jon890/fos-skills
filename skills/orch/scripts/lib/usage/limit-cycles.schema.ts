// store/records/limit-cycles.json 의 형식. 읽고 쓰는 곳은 lib/usage/limit-cycles.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/records/limit-cycles.json",
  summary: "계정의 한도 판독 값을 초기화 주기마다 최댓값으로 쌓는다.",
  cleanup: "지우지 않는다(model-measurement 스펙 DECISION7). 주기 하나에 한 항목이라 작다.",
}

export type LimitCycle = {
  provider: string
  // 계정 id. 계정을 모르는 판독은 남기지 않는다
  account: string
  // 한도 id. 창의 limit(Codex 의 limit_id)과 창 이름을 이은 값이다(`codex 주간`). limit 이 없으면 창 이름만이다(`주간`)
  limit: string
  // 창 이름(`주간`)
  label: string
  // 이 주기에서 읽은 가장 큰 사용률. 큰 값만 남겨 쓰는 순서가 결과를 바꾸지 않는다
  max_used: number
  // 이 주기를 처음 읽은 시각과 마지막으로 읽은 시각(ISO 8601 UTC)
  first_at: string
  last_at: string
  // 초기화 시각을 시 단위로 반올림한 값(ISO 8601 UTC)
  resets_at: string
}

// 열쇠는 `<제공자>\t<계정 id>\t<한도 id>\t<초기화 시각을 시 단위로 반올림한 ISO>` 다(lib/usage/limit-cycles.ts 의 cycleKey).
// 초기화 시각은 읽을 때마다 밀리초가 조금씩 달라, 반올림하지 않으면 한 주기가 여러 열쇠로 나뉜다.
// 저장소마다 따로 쌓인다. 대시보드 개요의 계정 한도 카드가 여러 저장소의 기록을 열쇠마다 합쳐 현재 주기의 사용률을 보인다
export type LimitCycles = Record<string, LimitCycle>

// 객체가 아니면 빈 기록이다. 항목의 모양은 확인하지 않는다
export function parseLimitCycles(value: unknown): LimitCycles {
  return isObject(value) ? (value as LimitCycles) : {}
}
