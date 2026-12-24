// store/notices/notice-digest/<Run>.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/notice-digest.ts 다. <Run> 은 core/loop.ts 의 runKey 로 바꾼 이름이다.
// 이름이 `__streaks__.json` 인 파일도 같은 형식이다. 이어진 오류를 저장소 단위로 세려고 streaks 만 쓰고 sent_at 은 빈 글, items 는 빈 목록이다. Run 의 파일은 streaks 를 쓰지 않는다.

export const STORED = {
  path: "store/notices/notice-digest/<Run>.json",
  summary: "바로 보내지 않는 루프 알림을 Run 마다 모아 두었다가 주기마다 `DIGEST` 하나로 보내는 대기 목록이다.",
  cleanup:
    "보낸 뒤에만 `items` 를 비우고, 다른 알림에 붙여 보인 `LOOP-UPDATED` 는 그 건수만큼 뺀다. 파일은 정리 작업이 `cleanup.state_days` 가 지난 뒤, 루프에 등록되지 않았고 코디네이터 터미널과 끝나지 않은 worker 가 없는 Run 의 것만 휴지통으로 옮긴다. `__streaks__.json` 은 옮기지 않고, 오류가 풀리면 그 열쇠를 뺀다.",
}

export type NoticeDigest = {
  // 마지막으로 DIGEST 를 보낸 시각(ISO 8601 UTC). 보낸 적이 없으면 처음 쌓은 시각이다. 여기서 pipeline.digest_sec(기본 1800초)이 지나면 보낸다
  sent_at: string
  // 보내지 않은 알림. 쌓은 순서다. 모두 LOOP-UPDATED 면 주기가 지나도 보내지 않고 들고 있는다
  items: DigestItem[]
  // 이어지는 WATCH-ERROR. 열쇠는 `<출처>@<Run>` 이다
  streaks: Record<string, ErrorStreak>
}

export type DigestItem = {
  // 알림 이름. 모아 보내는 이름은 notice-digest.ts 의 DIGEST_KINDS 이고, 취소만 있는 CI-FAILED 도 쌓는다
  kind: string
  // 한 줄로 줄인 본문
  text: string
  // 쌓은 시각(ISO 8601 UTC)
  at: string
}

export type ErrorStreak = {
  // 오류 이유. 바뀌면 처음부터 다시 센다
  reason: string
  // 같은 이유가 이어진 틱 수. 셋째 틱에 바로 한 번 보낸다
  count: number
  // 그 알림을 보냈는가. 전송에 성공한 뒤에만 참이고, 참이면 오류가 풀릴 때까지 다시 보내지 않는다
  sent: boolean
}

// items 가 목록이 아니면 null 이고 새로 쓴다. sent_at 이 없으면 빈 글, streaks 가 객체가 아니면 빈 객체다. 항목 안의 칸은 확인하지 않는다
export function parseNoticeDigest(value: unknown): NoticeDigest | null {
  const data = value as Partial<NoticeDigest> | null
  if (!data || typeof data !== "object" || !Array.isArray(data.items)) return null
  return { sent_at: String(data.sent_at ?? ""), items: data.items, streaks: data.streaks && typeof data.streaks === "object" ? data.streaks : {} }
}
