// store/merge/finish-rerun/<PR> 의 형식. 읽고 쓰는 곳은 lib/queue/finish-claim.ts 다.
// 내용이 빈 표지다. 파일 이름은 PR 번호고, 파일이 있는지만 본다.
// 최초·직접 호출은 회차를 바꾸기 전에 같은 폴더에 <PR>.start-<PID>-<난수> 표시를 만든다.
// 회차가 바뀐 뒤 자기 표시와 종료한 호출의 표시만 지운다(routing-retry.ts).

export const STORED = {
  path: "store/merge/finish-rerun/<PR>",
  summary: "도는 머지 뒤 마무리에게 끝날 때 한 번 더 돌라고 청하는 빈 표지다.",
  cleanup: "마무리가 새 회차를 시작한 뒤 지운다. 머지 대기 기한만 다시 재려고 쓴 표지는 그 사이 머지가 확인됐으면 쓴 쪽이 지운다.",
}
