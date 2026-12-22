// worker 에게 보내는 본문 끝에 붙이는 줄들과 그 줄을 붙이고 떼는 함수.
// send-to-worker 가 붙이고, 머지 전 검사(lib/pr/merge-readiness.ts)가 코디네이터 답을 비교하기 전에 뗀다.
// 본문 첫 줄이 메시지 제목이 되므로 앞이 아니라 뒤에 붙인다
export const FOLLOW_UP_TURN = [
  "할 일: 위 답이나 지시를 이 턴에서 실행한다. 확인 답만으로 턴을 끝내지 않는다.",
  "완료 조건: 코디네이터가 이어서 처리할 결과는 orch worker report --body 로 보낸다. 맡은 일이 모두 끝났으면 worker_done 을, 판단이 필요하면 ask 를 보낸다.",
  "중간 진행과 의도한 대기는 orca orchestration task-update --note 로 기록한다.",
].join("\n")

// 본문 끝에 FOLLOW_UP_TURN 을 붙인다. 빈 본문과 이미 붙은 본문은 그대로 둔다
export function withFollowUpTurn(body: string): string {
  if (!body || body.includes(FOLLOW_UP_TURN)) return body
  return `${body}\n\n${FOLLOW_UP_TURN}`
}

// 본문 끝에 붙은 FOLLOW_UP_TURN 을 떼고 앞뒤 공백을 지운다. 끝이 아닌 자리의 같은 줄은 그대로 둔다
export function withoutFollowUpTurn(body: string): string {
  const text = body.trim()
  return (text.endsWith(FOLLOW_UP_TURN) ? text.slice(0, -FOLLOW_UP_TURN.length) : text).trim()
}
