// store/notices/verification-notices.json 의 형식. 읽고 쓰는 곳은 loop/steps/verification.ts 다.
// 바뀐 것이 없으면 쓰지 않아, 보낸 알림이나 적을 것이 없는 저장소에는 파일이 생기지 않는다
import { isObject, objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/verification-notices.json",
  summary: "상주 루프가 보낸 독립 검증 보류 알림과 선택 알림을 적어 같은 알림을 다시 보내지 않게 한다.",
  cleanup:
    "틱이 내 열린 PR 이 아닌 PR 의 `sent` 와 더 쓰지 않는 `merged` 를 뺀다. `bare` 는 그 HEAD 가 내 열린 PR 의 지금 HEAD 가 아니면 뺀다. 통과한 검증이고 아직 재검증을 알리지 않았으면, 체크가 붙거나 앞 검증을 이어 쓰지 않게 됐을 때도 뺀다.",
}

export type VerificationNotices = {
  // 알림을 보낸 시각(ISO 8601 UTC, 아래 시각도 같다). 키가 있으면 다시 보내지 않는다. 전송에 성공한 뒤에만 적어, 실패하면 다음 틱이 다시 보낸다.
  // `VERIFICATION-HOLD` 의 키는 `<PR>@<HEAD>@<검증 번호>@<이유 종류>` 다. 검증 번호는 검증 기록의 round 이고 없으면 `-`, 이유 종류는 보류 이유의 code 다.
  // `VERIFICATION-CHOICE-MISSING` 의 키는 `<PR>@choice` 라 커밋이 붙어도 다시 보내지 않는다
  sent: Record<string, string>
  // GitHub 에서 머지된 것을 확인한 앞 PR 번호. 머지 큐를 거치지 않고 머지한 PR 을 틱마다 다시 조회하지 않으려는 것이다
  merged: number[]
  // 앞 독립 검증을 이어 쓰는 PR 의 HEAD(`<PR>@<HEAD>`)에 체크가 하나도 없는 것을 처음 본 시각. CI 가 붙기 전에 재검증하라고 알리지 않으려는 것으로,
  // 10분 뒤에도 체크가 없을 때만 알린다. 옛 기록에는 없다
  bare?: Record<string, string>
}

const times = (value: unknown): Record<string, string> => (isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {})

// 객체가 아니면 빈 기록이고, 칸마다 형식이 틀린 항목만 뺀다. 빈 기록이면 같은 알림이 한 번 더 갈 뿐이다
export function parseVerificationNotices(value: unknown): VerificationNotices {
  const { sent, merged, bare } = objectOr(value)
  return {
    sent: times(sent),
    ...(isObject(bare) ? { bare: times(bare) } : {}),
    merged: Array.isArray(merged) ? merged.filter((pr) => Number.isInteger(pr)) : [],
  }
}
