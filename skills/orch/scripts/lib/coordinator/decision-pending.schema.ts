// store/notices/decision-pending/<Run>.json 의 형식. 읽고 쓰는 곳은 lib/coordinator/decisions.ts 다. <Run> 은 core/loop.ts 의 runKey 로 바꾼 이름이다.

export const STORED = {
  path: "store/notices/decision-pending/<Run>.json",
  summary: "사용자 결정 가운데 코디네이터에게 이미 알린 것과 실패한 알림을 다시 낼 시각을 Run 마다 적는다.",
  cleanup:
    "답했거나 사라진 결정은 다음 확인이 목록에서 뺀다. 파일은 정리 작업이 `cleanup.state_days` 가 지난 뒤, 루프에 등록되지 않았고 코디네이터 터미널과 끝나지 않은 worker 가 없는 Run 의 것만 휴지통으로 옮긴다.",
}

// 결정의 열쇠는 core/decisions.ts 의 decisionEntries 가 만든다. 질문은 `question:<dispatch>:<본문 해시>`, 보드의 decide 항목은 남은 줄마다 `board:<항목 id>:<제목과 줄의 해시>` 다
export type DecisionPending = {
  // 마지막으로 알리려 한 결정의 열쇠. 전달을 시도하기 전에 적는다
  announced: string[]
  // 전달에 성공한 결정의 열쇠. 여기에 있는 결정은 답하거나 사라지기 전까지 다시 깨우지 않는다
  notified: string[]
  // 수락 답(core/decisions.ts 의 DECISION_ACK)을 worker 에게 보낸 질문의 id. 하나도 없으면 칸을 쓰지 않는다
  acknowledged?: string[]
  // 알릴 때의 코디네이터 터미널 핸들. 모르면 null 이다. 바뀌면 announced, notified, retry 를 버리고 새 코디네이터에게 다시 알린다. 칸이 없는 옛 기록은 같은 코디네이터로 본다
  coordinator?: string | null
  // 마지막 전달이 실패한 기록. 성공했거나 알릴 것이 없으면 null 이다
  retry?: DecisionRetry | null
}

export type DecisionRetry = {
  // 전달하지 못한 결정의 열쇠. 지금 알릴 묶음과 다르면(새 결정, 답한 결정) 기다리지 않고 바로 다시 낸다
  keys: string[]
  // 같은 묶음이 이어서 실패한 수. 기다리는 시간이 ORCH_DECISION_RETRY_SEC(기본 600초)부터 두 배씩 한 시간까지 는다
  failures: number
  // 다시 낼 시각(ms)
  at: number
  // 실패한 이유. 기다리는 동안 같은 글로 던져 루프가 같은 WATCH-ERROR 를 다시 쓰지 않게 한다
  reason: string
}

// 두 목록이 배열이 아니면 던진다. 빈 기록으로 보면 이미 알린 결정을 다시 알린다. retry.keys 는 쓰는 쪽이 배열인지 보고, 나머지 칸은 확인하지 않는다. file 은 오류에 적을 파일이다
export function parseDecisionPending(value: unknown, file: { toString(): string }): DecisionPending {
  const data = value as DecisionPending
  if (!Array.isArray(data.announced) || !Array.isArray(data.notified)) throw new Error(`결정 알림 기록 형식이 잘못됐다: ${file}`)
  return data
}
