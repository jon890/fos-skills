// store/board/distribute.json 의 형식. 읽고 쓰는 곳은 lib/distribution/distribute.ts 다.

export const STORED = {
  path: "store/board/distribute.json",
  summary: "상주 루프의 분배 단계가 저장소마다 기억하는 마지막으로 알린 설정 문제와 맞춘 넘김 장부를 적는다.",
  cleanup: "명령이 지우지 않는다. 지워도 된다. 지우면 같은 설정 문제를 한 번 더 알리고 장부의 줄을 다시 맞춘다.",
}

export type DistributeMemo = {
  // 마지막으로 주 Run 에 간 분배 설정 문제. 같은 문제는 다시 알리지 않는다
  configNote?: string
  // 분배 설정은 맞지만 인계를 보낼 준비가 안 된 이유(머신 정책에 self 가 없다 등) 가운데 마지막으로 주 Run 에 간 것
  envNote?: string
  // 이 저장소가 줄을 다시 만든 넘김 장부의 id
  ledger?: string
}

// 객체가 아니면 빈 기록이다. 칸의 형식은 확인하지 않는다
export function parseDistributeMemo(value: unknown): DistributeMemo {
  const data = value as DistributeMemo | null
  return data && typeof data === "object" ? data : {}
}
