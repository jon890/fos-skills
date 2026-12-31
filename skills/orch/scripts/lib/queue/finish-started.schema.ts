// store/merge/finish-started/<PR> 의 형식. 읽고 쓰는 곳은 lib/queue/finish-marks.ts 다.
// 파일 이름은 PR 번호다. 내용은 표시를 남긴 시각 한 줄이고 ISO 8601 UTC 에서 밀리초를 뺀 꼴이다(`2026-11-02T03:04:05Z`).
// 누락 판정은 대기 기록과 파일 식별자를 대조한다. 배정 이력은 수정 시각을 본다. 큐 재시도는 수정 시각만 갱신하고 직접 실행은 새 파일로 교체한다

export const STORED = {
  path: "store/merge/finish-started/<PR>",
  summary: "그 PR 의 머지 뒤 마무리가 돈 적이 있다는 표시다.",
  cleanup:
    "정기 정리가 `cleanup.state_days` 가 지났고, PR 이 닫혔고, 그 브랜치의 워크트리가 없고, 마무리가 돌지 않는 표시를 휴지통으로 옮긴다. 워크트리가 남은 PR 의 표시가 없으면 마무리가 빠졌다고 알린다.",
}
