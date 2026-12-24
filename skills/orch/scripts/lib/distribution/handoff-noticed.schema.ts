// store/board/handoffs/noticed.json 의 형식. 읽고 쓰는 곳은 lib/distribution/handoff-records.ts 다.

export const STORED = {
  path: "store/board/handoffs/noticed.json",
  summary: "거절했지만 읽은 것으로 적지 않은 인계, 질문 전달, 주소 변경 메시지 가운데 이미 알린 것의 id 를 적는다.",
  cleanup: "최근 1000개만 남긴다.",
}

// Orca 메시지 id 목록. 알린 순서다. 독립 검증 기록을 저장하지 못해 미룬 메시지는 `<메시지 id>:verification` 으로 적는다. seen.json 과 나눠 두어 옛 seen.json 을 그대로 읽는다
export type HandoffNoticed = string[]

// 목록의 형식은 확인하지 않는다. 순회할 수 없는 값이면 던진다
export function parseHandoffNoticed(value: unknown): Set<string> {
  return new Set(value as HandoffNoticed)
}
