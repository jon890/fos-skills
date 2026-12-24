// store/records/routing-closed.json 의 형식. 읽고 쓰는 곳은 lib/usage/closed-prs.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/records/routing-closed.json",
  summary: "처리 기록 훑기가 실행과 브랜치마다 읽은 닫힌 PR 목록을 기억한다.",
  cleanup: "쓸 때 만료된 항목을 지운다. 잃어도 다음 훑기가 다시 읽는다.",
}

export type ClosedEntry = {
  // 이 시각(ms)이 지나면 다시 읽는다. 실행 뒤 열린 PR 이 끝났거나 띄운 지 30일이 지난 실행이면 하루, 아니면(닫힌 PR 이 없을 때 포함) 30분 뒤다.
  // ORCH_GH_CACHE_TTL_SECONDS 가 있으면 그 초 뒤다. ORCH_GH_CACHE=0 이거나 그 값이 0 이면 이 파일을 쓰지 않는다
  expires: number
  // 그 브랜치의 닫힌 PR(머지된 것 포함). 칸은 lib/github/pr-queries.ts 의 CLOSED_FIELDS 다
  prs: Array<Record<string, any>>
}

// 열쇠는 `<dispatch>\n<브랜치>`
export type RoutingClosed = Record<string, ClosedEntry>

// 객체가 아니면 빈 기록이다. 항목의 모양은 쓰는 자리가 항목마다 확인하고, 틀린 항목은 없는 것으로 본다
export function parseRoutingClosed(value: unknown): RoutingClosed {
  return isObject(value) ? (value as RoutingClosed) : {}
}
