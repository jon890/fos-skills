// store/records/limit-stops.jsonl 의 형식. 쓰는 곳은 loop/steps/stalls.ts 의 recordLimitStop, 읽는 곳은 lib/usage/dashboard-data.ts 다.
export const STORED = {
  path: "store/records/limit-stops.jsonl",
  summary: "상주 루프가 사용 한도 알림(`WORKER-LIMITED`)을 낸 dispatch 를 한 줄씩 덧붙인다.",
  cleanup: "지우지 않는다.",
}

// 로컬 대시보드의 토큰 절약 진단이 "한도 멈춤 뒤 이어 받음" 을 찾을 때 읽는다
export type LimitStop = {
  // 한도로 멈춘 것을 본 시각(ISO 8601 UTC)
  at: string
  dispatch: string
  // 한도에 걸린 제공자. 모르면 null
  provider: string | null
}

// 빈 줄과 JSON 이 깨진 줄은 알리지 않고 건너뛴다. JSON 인 줄의 모양은 확인하지 않는다
export function parseLimitStops(text: string): LimitStop[] {
  return text.split("\n").flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line) as LimitStop] : []
    } catch {
      return []
    }
  })
}
