// store/board/relay/notice.json 의 형식. 읽고 쓰는 곳은 lib/distribution/relay-records.ts 다.

export const STORED = {
  path: "store/board/relay/notice.json",
  summary: "상주 루프가 답하지 않은 질문을 마지막으로 알린 주 Run 을 적는다.",
  cleanup: "덮어쓴다.",
}

export type RelayNotice = {
  // 마지막으로 알린 주 Run. 지금 주 Run 과 다르면 카드의 run 을 옮기고 다시 알린다
  run: string
}

// run 이 문자열이 아니면 null 이고 알린 적이 없는 것으로 본다
export function parseRelayNotice(value: unknown): RelayNotice | null {
  const data = value as { run?: unknown } | null
  return typeof data?.run === "string" ? { run: data.run } : null
}
