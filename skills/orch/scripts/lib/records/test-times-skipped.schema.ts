// store/records/test-times-skipped.json 의 형식. 읽고 쓰는 곳은 lib/records/test-times.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/records/test-times-skipped.json",
  summary: "끊긴 실행이라 테스트 시간을 기록하지 않고 건너뛴 CI 실행을 적어 다시 내려받지 않게 한다.",
  cleanup: "쓸 때 갱신 시각이 8주 지난 항목을 뺀다. 그 뒤에는 그 실행을 다시 확인한다.",
}

export type SkippedRun = {
  // 건너뛸 때 CI 실행의 갱신 시각(ISO 8601 UTC). 재시도로 이보다 늦어지면 다시 확인한다
  updatedAt: string
  // 건너뛴 이유. 사람이 읽는 글이다
  reason: string
}

// 열쇠는 CI run id
export type SkippedRuns = Record<string, SkippedRun>

// 객체가 아니면 빈 기록이다. 두 칸이 문자열이 아니거나 갱신 시각이 oldest(ms)보다 이른 항목은 빼고, 다른 칸은 버린다.
// 두 칸이 없는 예전 형식은 skipped job 때문에 빠졌는지 알 수 없어 다시 확인한다
export function parseSkippedRuns(value: unknown, oldest: number): SkippedRuns {
  const skipped: SkippedRuns = {}
  if (!isObject(value)) return skipped
  for (const [id, entry] of Object.entries(value)) {
    if (!isObject(entry)) continue
    const { updatedAt, reason } = entry
    if (typeof updatedAt === "string" && typeof reason === "string" && Date.parse(updatedAt) >= oldest) skipped[id] = { updatedAt, reason }
  }
  return skipped
}
