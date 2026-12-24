// store/notices/notice-digest/<Run>.network.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/notice-digest.ts 의 reportNetworkChanges 다.
// <Run> 은 core/loop.ts 의 runKey 로 바꾼 이름이다. 파일을 잠그고 쓴다.

export const STORED = {
  path: "store/notices/notice-digest/<Run>.network.json",
  summary: "GitHub 조회가 연결 장애로 실패하고 있는 호스트를 적어 `NETWORK-DOWN` 과 `NETWORK-UP` 을 장애마다 한 번만 알리게 한다.",
  cleanup:
    "`ticks` 의 장애가 모두 풀리면 그 호스트를 뺀다. 파일은 정리 작업이 `cleanup.state_days` 가 지난 뒤, 루프에 등록되지 않았고 코디네이터 터미널과 끝나지 않은 worker 가 없는 Run 의 것만 휴지통으로 옮긴다.",
}

// 루프 틱의 종류. all 은 빠른 단계와 느린 단계를 함께 도는 틱이다
export type TickKind = "fast" | "slow" | "all"

export type NetworkOutage = {
  host: string
  // 이 장애를 겪고 아직 풀리지 않은 틱의 종류. 느린 단계의 실패는 빠른 단계의 성공만으로 지우지 않고, 반대도 같다.
  // all 틱의 성공은 모두 지우고, all 틱에서 겪은 장애는 어느 틱이 성공해도 지운다
  ticks: TickKind[]
}

// 목록이 아니면 빈 목록이다. host 가 문자열이고 ticks 가 목록인 항목만 남긴다
export function parseNetworkOutages(value: unknown): NetworkOutage[] {
  return Array.isArray(value) ? value.filter((entry) => entry && typeof entry.host === "string" && Array.isArray(entry.ticks)) : []
}
