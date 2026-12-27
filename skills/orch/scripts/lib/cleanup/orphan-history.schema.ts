// store/records/orphan-history.jsonl 의 형식. 쓰는 곳은 lib/cleanup/orphan-record.ts 의 appendHistory 다. 사람이 읽는 기록이고 읽는 코드가 없어 읽기 함수를 두지 않는다.
export const STORED = {
  path: "store/records/orphan-history.jsonl",
  summary: "주인 없는 워크트리와 브랜치 가운데 지운 것과, 지울 예정이었다가 주인이 생기거나 내용이 바뀐 것을 한 줄씩 덧붙인다.",
  cleanup: "지우지 않는다.",
}

export type OrphanHistory = {
  // 적은 시각(ISO 8601 UTC)
  at: string
  // deleted 는 루프나 수동 정리가 스스로 지운 것(cleanup/steps/orphan-delete.ts), discarded 는 사람이 버린 것(cleanup/discard.ts), owner 는 지울 예정이었다가 주인이나 남김 표시가 확인된 것,
  // changed 는 지울 예정이었다가 내용이 바뀌었거나 지울 대상에서 빠진 것이다
  event: "owner" | "changed" | "discarded" | "deleted"
  // 대상. 워크트리의 실경로나 `branch:<이름>`
  key: string
  // 임시 워크트리면 빈 글이다
  branch: string
  // 브랜치 끝 커밋의 전체 해시. 임시 워크트리면 HEAD 다. 지운 브랜치는 `git branch <branch> <tip>` 으로 되살린다
  tip: string
  // 판정 이유를 쉼표로 이은 글. discarded 나 deleted 인데 브랜치를 지우지 않았으면 "브랜치 남김" 이 붙는다
  reason: string
  // discarded 와 deleted 에만 있다. 지운 워크트리의 경로이고 브랜치만 있던 대상이면 null 이다
  path?: string | null
  // discarded 에만 있다. 함께 버린 무시 파일의 상대 경로. 다시 만들 수 있는 것은 넣지 않는다
  ignored?: string[]
}
