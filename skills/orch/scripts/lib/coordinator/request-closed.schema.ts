// store/board/requests/closed.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/requests.ts 다.
// 번호와 전송 식별자로 찾는 조회와 늦은 답은 원본(R<n>.json)이 없으면 이 파일을 읽는다. 요청 목록에는 나오지 않는다.

export const STORED = {
  path: "store/board/requests/closed.json",
  summary: "정기 정리가 옮긴 끝난 요청의 기록을 보관한다.",
  cleanup: "지우지 않는다. 정기 정리가 `cleanup.state_days` 가 지난 요청을 여기 적은 뒤 원본을 휴지통으로 옮긴다.",
}

// 열쇠는 `R<n>`, 값은 요청 기록 전체(request.schema.ts 의 RequestRecord)다. 값은 읽는 쪽이 R<n>.json 과 같은 규칙으로 확인한다
export type ClosedRequests = Record<string, unknown>

// 객체가 아니면 null 이고 읽는 쪽이 던진다
export function parseClosedRequests(value: unknown): ClosedRequests | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ClosedRequests) : null
}
