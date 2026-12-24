// store/board/requests/closing/R<n>/ 의 형식. 잡고 놓는 곳은 lib/coordinator/requests.ts 의 closingClaim 을 쓰는 함수다.
// 폴더 안의 owner 파일은 PR 실행권과 같은 lib/queue/pr-claim.ts 가 쓰고 읽는다.
// 요청의 외부 완료 후크부터 최종 저장까지 마무리 프로세스가 보유한다. 같은 요청을 끝내거나 새 범위를 수락하는 명령이 겹치면 현재 마무리가 끝날 때까지 미룬다.

export const STORED = {
  path: "store/board/requests/closing/R<n>/",
  summary: "요청 하나를 끝내는 중인 프로세스가 쥔 실행권이다.",
  cleanup:
    "마무리가 끝나면 놓는다. 쥔 프로세스가 종료됐으면 다음 명령이 회수한다. 한 시간이 지난 묘비와 임시 폴더는 다음에 실행권을 잡는 쪽이 지운다. 그래도 남은 것은 정기 정리가 `cleanup.state_days` 가 지나면 휴지통으로 옮긴다.",
}
