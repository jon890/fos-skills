// store/merge/review-requests.json 의 형식. 읽고 쓰는 곳은 loop/steps/review-request.ts 다.
// 읽고 고쳐 쓰는 동안 옆의 review-requests.json.lock 을 잡고, 임시 파일에 쓴 뒤 이름을 바꾼다

export const STORED = {
  path: "store/merge/review-requests.json",
  summary: "상주 루프가 내 열린 PR 마다 봇 리뷰를 언제 확인했고 언제 다시 확인할지 적는다.",
  cleanup: "내 열린 PR 목록에 없는 번호를 루프가 지운다. HEAD 가 바뀌면 그 PR 의 기록을 새로 쓴다.",
}

export type Observation = {
  // 확인한 PR HEAD
  head: string
  // HEAD 를 처음 본 시각이거나 마지막으로 확인한 시각(ms)
  since: number
  // 다음에 읽을 시각(ms). 없으면 since 에서 `queue.auto_review.request_after_sec` 가 지난 때 읽는다
  next?: number
  // 마지막 확인 결과의 종류. 없으면 HEAD 를 처음 보고 기다리는 중이거나 아래 셋이 아닌 결과다
  //   receipt    지금 HEAD 의 봇 영수증이 있다. 같은 HEAD 동안 다시 읽지 않는다
  //   requested  이미 요청했다. 간격을 늘려 다시 읽는다(loop/steps/review-request.ts 의 nextRecheck)
  //   quota      봇이 사용 한도 댓글을 남겼다. 해제될 때까지 요청을 멈춘다
  last?: "receipt" | "requested" | "quota"
  // last 가 quota 일 때 한도 댓글의 시각(ISO 8601 UTC)과 댓글에 적힌 해제 시각. 해제 시각이 없으면 null 이다
  quota?: { at: string; reset: string | null }
  // 한도를 코디네이터에게 이미 알렸다는 표시. HEAD 가 바뀌어도 이어 가고, 정상 영수증을 본 때 지운다. 없으면 알리지 않았다
  quotaNotified?: true
}

// 열쇠는 PR 번호다
export type Observations = Record<string, Observation>

// 확인하지 않고 그대로 받는다. 루프만 쓰는 파일이고, HEAD 가 지금과 다른 항목은 새로 쓴다
export function parseObservations(value: unknown): Observations {
  return value as Observations
}
