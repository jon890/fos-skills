// store/notices/approval-expired.json 의 형식. 읽고 쓰는 곳은 loop/steps/cleanup.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/approval-expired.json",
  summary: "상주 루프가 `APPROVAL-EXPIRED` 알림을 이미 보낸 승인 카드를 적어 같은 카드를 두 번 알리지 않게 한다.",
  cleanup: "알림을 보낸 지 7일(승인 파일이 닫힌 기록을 남기는 기간)이 지난 항목은 루프 정리 단계가 지운다. 파일을 지워도 된다. 지우면 그 사이 다시 나온 줄을 한 번 더 알린다.",
}

export type ApprovalExpired = {
  // 승인 카드 id 마다 알림을 보낸 시각(ISO 8601 UTC)
  [cardId: string]: string
}

// 객체가 아니면 빈 기록이다. 값은 확인하지 않는다. 시각이 아닌 값이 든 항목은 정리 단계가 기한이 지난 항목과 함께 지운다
export function parseApprovalExpired(value: unknown): ApprovalExpired {
  return isObject(value) ? (value as ApprovalExpired) : {}
}
