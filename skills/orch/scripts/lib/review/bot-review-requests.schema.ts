// store/merge/bot-review-requests/<키> 의 형식. 읽고 쓰는 곳은 lib/review/review-request.ts 다.
// 확장자 없는 글 파일이다. <키>는 `<호스트>/<owner>/<repo>/<PR 번호>` 의 SHA-256(16진수 64자리)이라 PR 하나에 파일 하나다.
//   첫 줄   마지막으로 요청 댓글을 단 HEAD(40자리 SHA)
//   둘째 줄 그 요청 댓글에 함께 단 표지. 이미 있던 실패나 한도 댓글 없이 처음 요청했으면 없다
//     <!-- orch-bot-review-retry:<실패 지문> -->     그 실행 실패 뒤에 다시 요청했다. 한 HEAD 에 한 번만 한다
//     <!-- orch-bot-review-baseline:<실패 지문> -->  이 HEAD 에 처음 요청할 때 이미 있던 실패다. 새 실패로 세지 않는다
//     <!-- orch-bot-review-resume:<한도 댓글 시각> --> 그 사용 한도 댓글 뒤에 다시 요청했다
// 첫 줄이 지금 HEAD 와 다르면 기록이 없는 것으로 읽는다. 같은 표지가 댓글에도 있어 다른 워크트리에서도 시도 횟수를 안다.
// 이 파일은 방금 단 댓글이 조회에 아직 나오지 않을 때 쓴다

export const STORED = {
  path: "store/merge/bot-review-requests/<키>",
  summary: "PR 마다 봇 리뷰를 마지막으로 요청한 HEAD 를 적어 댓글 조회가 늦어도 같은 HEAD 에 두 번 요청하지 않게 한다.",
  cleanup: "정기 정리가 첫 줄의 HEAD 가 열린 PR 의 것이 아니고 `cleanup.state_days` 가 지난 파일을 휴지통으로 옮긴다. 열린 PR 목록을 읽지 못한 정리는 모두 남긴다.",
}
