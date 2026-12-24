// store/notices/test-times-notified.json 의 형식. 읽고 쓰는 곳은 lib/records/test-times.ts 의 틱이다. `orch test-times` 는 empty_reason 만 읽는다.
// 바꿀 칸만 앞 기록에 덮어 쓴다. 파일을 잠그고 쓴다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/test-times-notified.json",
  summary: "테스트 시간 기록이 CI 를 마지막으로 조회한 시각과 알림을 보낸 시각, 아직 보내지 못한 알림을 적는다.",
  cleanup: "명령이 지우지 않는다. 지우면 CI 를 바로 다시 조회하고 주간 알림을 한 번 더 보내며, 보내지 못한 알림과 기억한 닫은 시각을 잃는다.",
}

// 시각은 모두 ISO 8601 UTC 다. 아직 쓰지 않은 칸은 없다
export type TestTimesNotified = {
  // CI 를 마지막으로 조회한 시각. 30분에 한 번만 조회한다
  polled_at?: string
  // TEST-TIMES-WEEKLY 를 마지막으로 보낸 시각. 7일이 지나야 다시 보낸다
  weekly_at?: string
  // 느린 테스트 보드 항목을 닫은 시각. 항목을 보드에서 지운 뒤에도 이 시각 뒤의 기록으로만 판단해 새로 만든다. 항목을 만들거나 다시 열면 null 이다
  closed_at?: string | null
  // 아직 보내지 못한 TEST-TIMES-SLOW 의 본문. 보내기 전에 적고 보낸 뒤 null 로 바꾼다. 남아 있으면 다음 조회가 다시 보낸다
  slow_pending?: string | null
  // CI 기록이 하나도 없는 이유. `orch test-times` 가 보인다. 기록이 있으면 null 이다
  empty_reason?: string | null
}

// 객체가 아니면 빈 기록이다. 칸은 확인하지 않는다
export function parseTestTimesNotified(value: unknown): TestTimesNotified {
  return objectOr(value)
}
