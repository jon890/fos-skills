// store/merge/merged-at/<PR> 의 형식. 쓰는 곳은 lib/queue/finish-marks.ts 고 읽는 곳은 session/report.ts, lib/cloud/merged.ts 다.
// queue/merge-with-finish.ts 의 extendFinish 는 파일이 있는지만 보고 마무리에 다시 돌기 표시를 남길지 정한다.
// 파일 이름은 PR 번호다. 내용은 머지를 확인한 시각 한 줄이고 ISO 8601 UTC 에서 밀리초를 뺀 꼴이다(`2026-11-02T03:04:05Z`).
// 마무리가 머지를 확인한 직후 한 번만 만들고, 이미 있으면 다시 쓰지 않는다. 다시 돈 마무리가 확인 시각을 뒤로 밀지 않게 하려는 것이다

export const STORED = {
  path: "store/merge/merged-at/<PR>",
  summary: "머지 뒤 마무리가 그 PR 의 머지를 처음 확인한 시각이다.",
  cleanup: "정기 정리가 수정 시각에서 `cleanup.state_days` 가 지난 파일을 휴지통으로 옮긴다.",
}
