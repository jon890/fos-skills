// store/loop/hooks.jsonl 의 형식. 쓰는 곳은 lib/coordinator/events.ts 다. 결과마다 한 줄을 더한다.
// 사람이 뒤에 확인하는 기록이라 읽는 코드가 없다. 핸들러가 없으면(none) 적지 않는다.

export const STORED = {
  path: "store/loop/hooks.jsonl",
  summary: "이벤트 핸들러의 실행 결과를 한 줄씩 적는다.",
  cleanup: "더하기 전에 1MB 를 넘으면 `hooks.jsonl.1` 로 옮기고 하나만 남긴다.",
}

export type HookLogLine = {
  // 적은 시각(ISO 8601 UTC)
  time: string
  // 이벤트 이름
  event: string
  // 핸들러 파일의 경로
  handler: string
  // 핸들러의 종료 코드. 시간 초과이거나 잠금을 얻지 못했으면 null
  exit: number | null
  // 종료 코드를 해석한 결과. 뜻은 lib/coordinator/events.ts 머리 주석의 「종료 코드와 결과」 가 정한다
  result: "pass" | "reject" | "update" | "fail" | "timeout"
  // 잠금을 기다린 시간을 포함해 걸린 시간(ms)
  duration_ms: number
  // 거부, 합치기 요청, 실패의 이유. pass 면 빈 문자열
  reason: string
}
