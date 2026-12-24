// store/workers/resume/launch-fail-<대기 id>/output.log 의 형식. 쓰는 곳은 loop/steps/launch-queue.ts 이고, 코드는 읽지 않는다. 사람이 알림의 경로로 연다.
//
// 내용은 실행의 전체 출력에서 비밀값 꼴을 가린 글이고, 소유자만 읽고 쓴다(0600). 출력이 비었으면 만들지 않는다.
// `resume/` 아래에 두는 것은 끝난 dispatch 의 폴더를 지우는 정리가 잠금 없는 이 폴더도 함께 지우기 때문이다.

export const STORED = {
  path: "store/workers/resume/launch-fail-<대기 id>/output.log",
  summary: "대기 목록에서 띄우다 실패한 실행의 전체 출력이며 실패 알림의 끝에 이 경로를 적는다.",
  cleanup: "`cleanup.state_days` 동안 바뀌지 않으면 폴더째 휴지통으로 옮긴다.",
}
