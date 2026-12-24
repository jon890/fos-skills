// store/notices/board-stale-notified.json 의 형식. 읽고 쓰는 곳은 lib/board/board-stale.ts 이고, 기록을 더하고 지우는 때는 board/board-sync.ts 가 정한다.
// 읽거나 쓰지 못해도 동기화는 계속하고, 그때는 알림이 반복될 수 있다. 파일을 잠그고 쓴다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/board-stale-notified.json",
  summary: "보드 동기화가 `갱신 필요` 로 이미 알린 단계를 적어 같은 항목, 단계, PR, 글을 동기화마다 다시 알리지 않게 한다.",
  cleanup: "보드 동기화가 해결돼 목록에서 빠진 단계와 보드에서 사라진 항목의 기록을 지운다. 지운 뒤 다시 생기면 다시 알린다.",
}

export type BoardStaleNotified = {
  // 보드 항목 id 마다 `<단계 번호>:<머지된 PR 번호>`(board-stale.ts 의 staleKey)에서 단계 글의 지문으로 간다.
  // 지문은 글의 SHA-1 앞 12자리(textRev)다. 단계 글이 바뀌면 지문이 달라져 다시 알린다
  [item: string]: Record<string, string>
}

// 객체가 아니면 빈 기록이다. 안의 값은 확인하지 않는다
export function parseBoardStaleNotified(value: unknown): BoardStaleNotified {
  return objectOr(value)
}
