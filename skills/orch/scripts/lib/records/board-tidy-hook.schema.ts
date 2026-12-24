// store/notes/board-tidy-hook/<세션 id> 의 형식. 내용이 없는 빈 파일이고, 읽고 쓰는 곳은 아침 안내 훅(skills/orch/hooks/night-log-morning.ts)이다.
//
// 파일이 있으면 훅이 그 세션의 사용자 입력에 보드 정리 안내를 넣은 것이다.
// 판정과 세션 id 의 꼴은 night-log-hook.schema.ts 의 표지와 같다. 수정 시각의 날짜(한국 시간 06시에 바뀐다)가 오늘이면 다시 안내하지 않는다.
// 세션 시작에서는 남기지 않는다. 사람이 치지 않은 입력에서도 남기지 않아, 그 뒤 사람의 첫 입력에서 안내한다. 사람 없는 원격 인스턴스는 어느 입력에서나 남긴다

export const STORED = {
  path: "store/notes/board-tidy-hook/<세션 id>",
  summary: "아침 안내 훅이 그 세션의 사용자 입력에 보드 정리 안내를 넣었다는 빈 표지로, 수정 시각의 날짜로 하루 한 번을 판정한다.",
  cleanup: "정기 정리가 `cleanup.state_days` 가 지난 표지를 옮긴다.",
}
