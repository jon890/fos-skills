// store/board/requests/seq.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/requests.ts 다.
// 파일 옆 잠금(seq.json.lock)에서 번호를 할당한다. 연동 전송은 같은 잠금에서 기존 식별자를 확인하고 원본을 만든다.

export const STORED = {
  path: "store/board/requests/seq.json",
  summary: "다음에 받을 요청의 번호를 적는다.",
  cleanup: "지우지 않는다. 번호는 다시 쓰지 않는다.",
}

export type RequestSeq = {
  // 다음 요청 번호. 1 이상의 정수다
  next: number
}

// next 가 1 이상의 정수가 아니면 null 이다. 읽는 쪽이 1 부터 다시 세거나 던진다. null 을 넣으면 던진다
export function parseRequestSeq(value: unknown): RequestSeq | null {
  const next = (value as { next?: unknown }).next
  return typeof next === "number" && Number.isSafeInteger(next) && next > 0 ? { next } : null
}
