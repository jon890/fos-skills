// store/board/handoffs/seen.json 의 형식. 읽고 쓰는 곳은 lib/distribution/handoff-records.ts 다.

export const STORED = {
  path: "store/board/handoffs/seen.json",
  summary: "`orch board handoff --sync` 가 처리를 끝낸 인계 메시지와 질문 전달 메시지의 id 를 적는다.",
  cleanup: "최근 1000개만 남긴다.",
}

// Orca 메시지 id 목록. 처리한 순서다. 인계와 맞지 않아 건너뛴 메시지도 다시 알리지 않으려고 둔다
export type HandoffSeen = string[]

// 목록의 형식은 확인하지 않는다. 순회할 수 없는 값이면 던진다
export function parseHandoffSeen(value: unknown): Set<string> {
  return new Set(value as HandoffSeen)
}
