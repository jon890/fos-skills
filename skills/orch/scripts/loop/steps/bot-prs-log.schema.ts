// store/merge/bot-prs/<YYYYMMDDTHHMMSSZ>.log 의 형식. 여는 곳은 loop/steps/bot-prs.ts 고, 띄운 merge-with-finish 가 이어 쓴다.
// 필드가 없는 글 로그다. 이름은 띄운 시각(UTC)이고 큐 하나에 파일 하나다. 줄은 그 명령의 stdout 과 stderr 그대로다.
// 봇 PR 단계는 QUEUE-DUP, QUEUE-CLAIM-FAIL 줄과 그 PR 의 끝 줄(core/bot-prs.ts 의 heldReason)을 읽는다

export const STORED = {
  path: "store/merge/bot-prs/<YYYYMMDDTHHMMSSZ>.log",
  summary: "봇 PR 단계가 띄운 `merge-with-finish` 의 출력이다.",
  cleanup: "정기 정리가 자동 머지 로그와 같은 기한과 조건으로, 그 PR 이 닫힌 로그만 휴지통으로 옮긴다.",
}
