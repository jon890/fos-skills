// store/merge/queue-join/<merge-with-finish pid>/reply.json 의 형식. 쓰는 곳은 queue/steps/join.ts 의 settleJoin, 읽는 곳은 queue/steps/handover.ts 다.
// 모양과 읽기 함수는 넘긴 PR 의 기록과 같다(queue-join.schema.ts). 폴더 이름의 pid 는 PR 을 받은 큐가 아니라 넘긴 큐를 띄운 merge-with-finish 다.
// 넘긴 쪽은 pr 과 at 이 지금 넘긴 것과 같고 status 가 pending 이 아닌 것만 결과로 읽는다

export const STORED = {
  path: "store/merge/queue-join/<merge-with-finish pid>/reply.json",
  summary: "이 큐가 다른 도는 큐에 넘긴 PR 의 결과다.",
  cleanup: "PR 을 새로 넘기기 직전에 앞 결과를 지운다. 큐를 띄운 `merge-with-finish` 가 큐가 끝나면 폴더째 지운다.",
}
