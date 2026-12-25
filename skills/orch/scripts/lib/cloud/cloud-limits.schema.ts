// 머신 폴더 cloud/limits.json 의 형식. 읽고 쓰는 곳은 limit-memory.ts 다. 계정 하나의 값만 두고, 메일과 토큰은 적지 않는다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/cloud/limits.json",
  summary: "클라우드용 계정의 사용 한도를 마지막으로 읽은 값이라, Orca 가 그 계정의 값을 잊었을 때 대신 쓴다.",
  cleanup: "지우지 않는다. Orca 가 더 새로운 값을 주거나 계정을 바꾸면 덮어쓴다. 지우면 Orca 가 그 계정의 값을 다시 줄 때까지 기억한 값 없이 판단한다.",
}

export type CloudLimits = {
  // Orca 의 Claude 계정 id
  accountId: string
  // Orca 가 그 값을 읽은 시각(ms)
  readAt: number
  // 창의 이름(claude-limits.ts 의 WINDOWS)마다 사용률(usedPercent)과 초기화 시각(resetsAt). Orca 의 값을 그대로 옮겨 적으므로 읽는 readClaudeLimits 가 확인한다
  windows: Record<string, unknown>
}

// 계정, 시각, 창 묶음의 형식이 하나라도 다르면 null 이다. 맨 위의 모르는 칸은 버린다
export function parseCloudLimits(value: unknown): CloudLimits | null {
  if (!isObject(value) || typeof value.accountId !== "string" || typeof value.readAt !== "number" || !isObject(value.windows)) return null
  return { accountId: value.accountId, readAt: value.readAt, windows: value.windows }
}
