// store/notices/finish-missing.json 의 형식. 읽고 쓰는 곳은 loop/steps/cleanup.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/finish-missing.json",
  summary: "머지 뒤 마무리가 빠졌다고 `FINISH-MISSING` 으로 이미 알린 PR 을 적어 같은 PR 을 두 번 알리지 않게 한다.",
  cleanup: "명령이 지우지 않는다. 지우면 워크트리가 아직 남은 PR 을 한 번 더 알린다.",
}

export type FinishMissing = {
  // PR 번호마다 알림을 보낸 시각(ISO 8601 UTC)
  [pr: string]: string
}

// 객체가 아니면 빈 기록이다. 읽는 쪽은 PR 번호가 있는지만 보므로 값은 확인하지 않는다
export function parseFinishMissing(value: unknown): FinishMissing {
  return isObject(value) ? (value as FinishMissing) : {}
}
