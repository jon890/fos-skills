// store/notes/night-log-hook/<세션 id> 의 형식. 내용이 없는 빈 파일이고, 읽고 쓰는 곳은 아침 안내 훅(skills/orch/hooks/night-log-morning.ts)이다.
//
// 파일이 있으면 훅이 그 세션에 밤사이 기록이나 지식 묶음 안내를 넣은 것이다. 언제 넣었는지는 수정 시각으로 안다.
// 수정 시각의 날짜(한국 시간 06시에 바뀌는 nightDate)가 오늘이면 그 세션의 입력에는 다시 안내하지 않는다. 그래서 세션마다 하루 한 번이다.
// 세션 시작에서 안내한 세션도 표지를 남겨, 같은 날 첫 입력에 안내가 겹치지 않는다.
// 세션 id 가 영문, 숫자, `.`, `_`, `-` 만이 아니면 표지를 남기지 않는다

export const STORED = {
  path: "store/notes/night-log-hook/<세션 id>",
  summary: "아침 안내 훅이 그 세션에 안내를 넣었다는 빈 표지로, 수정 시각의 날짜로 하루 한 번을 판정한다.",
  cleanup: "정기 정리가 `cleanup.state_days` 가 지난 표지를 옮긴다.",
}
