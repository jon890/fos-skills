// store/board/board-unmatched.json 의 형식. 읽고 쓰는 곳은 lib/board/board-unmatched.ts 다.
// 읽기와 갱신은 파일 옆 잠금으로 보호한다. 전송은 별도 잠금 board-unmatched.json.notify.lock 으로 직렬화해 기록 쓰기를 막지 않는다.

export const STORED = {
  path: "store/board/board-unmatched.json",
  summary: "머지됐지만 보드 단계에 맞추지 못한 PR 과, 단계가 기다리는데 머지 없이 닫혔거나 머지됐는데 wait 표시를 떼지 못한 PR 을 항목마다 적고 알린 시각을 남긴다.",
  cleanup:
    "보드 동기화가 항목이 없거나, 남은 단계가 없거나, 그 PR 의 꼬리표가 붙은 단계가 끝났거나, 항목에서 제외한 PR(`board-follow.json` 의 `ignored`)임을 확인하면 지운다. `orch board ignore` 는 그 항목과 PR 의 기록을 바로 지운다. PR 줄을 고를 근거가 없는 머지(`unpicked`)는 단계 대신 PR 줄에 걸렸는지로 정하고, 항목이 done 이면 한 번 알린 뒤에 지운다. 단계가 기다리는 PR 의 기록(`waiting`)은 그 PR 을 기다리는 단계가 없어지거나 알린 까닭이 풀리면 지운다. 조회에 실패한 항목은 남긴다.",
}

export type UnmatchedEntry = {
  // 처음 기록한 시각(ISO 8601 UTC). 같은 항목과 PR 을 다시 기록해도 두 칸 모두 그대로 둔다
  at: string
  // `BOARD-UNMATCHED` 를 보내는 데 성공한 시각. 보내기 전에는 null
  notified: string | null
  // PR 줄을 고를 근거가 없어 줄에 걸지 못한 머지면 true. 그 밖의 못 맞춘 머지에는 칸이 없다
  unpicked?: true
  // 다른 항목의 PR 을 기다리는 단계의 기록이면 그 까닭. closed 는 PR 이 머지 없이 닫혔고, stuck 은 머지됐는데 wait 표시를 떼지 못했다. 그 밖에는 칸이 없다
  waiting?: "closed" | "stuck"
}

// 바깥 열쇠는 보드 항목 id, 안쪽 열쇠는 PR 번호다
export type BoardUnmatched = { items: Record<string, Record<string, UnmatchedEntry>> }

// items 가 객체가 아니면 던진다. 항목 안의 형식은 확인하지 않는다
export function parseBoardUnmatched(value: unknown): BoardUnmatched {
  const data = value as BoardUnmatched
  if (!data.items || typeof data.items !== "object" || Array.isArray(data.items)) throw new Error("items 가 객체가 아니다")
  return data
}
