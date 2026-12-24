// 머신 폴더 github/budget.json 의 형식. 읽고 쓰는 곳은 lib/github/gh-rate-limit.ts 의 readBudget, recordBudget 이고, 부르는 곳은 gh.ts 의 ghBudgetSlowdown 이다.
// 머신 폴더의 github/budget-headers.json 도 이 형식이다(gh-budget-headers.schema.ts).
// 같은 인증 주체와 호스트가 저장소와 상관없이 1분(BUDGET_SHARE_MS) 동안 나눠 읽는다. 머지 전 검사와 머지 큐의 대기, 상주 루프의 느린 틱이 남은 비율로 간격을 늘린다.
// 임시 파일을 쓴 뒤 이름을 바꾼다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/github/budget.json",
  summary: "`gh api rate_limit` 로 읽은 남은 GitHub 한도를 이 머신의 orch 프로세스가 1분 동안 나눠 쓰게 한다.",
  cleanup: "새 기록을 적을 때 1분이 지난 항목을 뺀다. 지워도 된다.",
}

// 자원 이름(graphql, core)마다의 남은 한도. budget.json 은 `gh api rate_limit` 응답의 모든 자원을 그대로 담고, budget-headers.json 은 헤더를 읽은 자원과, 한도 초과로 부르지 못해 remaining 0, limit 5000 으로 적은 자원만 담는다.
// remaining 은 남은 수, limit 은 창 하나의 한도, reset 은 초기화 시각(epoch 초)이다. 응답에 없으면 칸이 없다
export type BudgetResources = Record<string, { remaining?: number; limit?: number; reset?: number }>

export type BudgetShare = {
  // 인증 주체. 머신 폴더의 github/rate-limit.json 과 같은 해시(machineAccountKey)다
  account: string
  // API 호스트 이름. 소문자다
  host: string
  // 읽은 시각(ms)
  at: number
  resources: BudgetResources
}

// 목록이 아니면 빈 목록이고, 형식이 다른 항목은 뺀다. resources 안의 값은 확인하지 않는다. 쓰는 쪽(budgetSlowdown)이 수가 아니면 늦추지 않는다
export function parseShares(value: unknown): BudgetShare[] {
  if (!Array.isArray(value)) return []
  return value.filter((share): share is BudgetShare => isObject(share) && typeof share.account === "string" && typeof share.host === "string" && Number.isFinite(share.at) && isObject(share.resources))
}
