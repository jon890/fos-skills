// store/records/orphan-history.jsonl 의 형식. 쓰는 곳은 lib/cleanup/orphan-record.ts 의 appendHistory 다. 사람이 읽는 기록이고 읽는 코드가 없어 읽기 함수를 두지 않는다.
export const STORED = {
  path: "store/records/orphan-history.jsonl",
  summary: "주인 없는 워크트리와 브랜치 가운데 지운 것과, 지울 예정이었다가 주인이 생기거나 내용이 바뀐 것, 조건이 차서 남김 표시를 푼 것을 한 줄씩 덧붙인다.",
  cleanup: "지우지 않는다.",
}

export type OrphanHistory = {
  // 적은 시각(ISO 8601 UTC)
  at: string
  // deleted 는 루프나 수동 정리가 스스로 지운 것(cleanup/steps/orphan-delete.ts), discarded 는 사람이 버린 것(cleanup/discard.ts), owner 는 지울 예정이었다가 주인이나 남김 표시가 확인된 것,
  // changed 는 지울 예정이었다가 내용이 바뀌었거나 지울 대상에서 빠진 것, unmarked 는 조건이 차서 남김 표시를 푼 것이다
  event: "owner" | "changed" | "discarded" | "deleted" | "unmarked"
  // 대상. 워크트리의 실경로나 `branch:<이름>`
  key: string
  // 임시 워크트리면 빈 글이다
  branch: string
  // 브랜치 끝 커밋의 전체 해시. 임시 워크트리면 HEAD 다. 되살리는 명령은 restore 칸에 있다
  tip: string
  // 판정 이유를 쉼표로 이은 글. discarded 나 deleted 인데 브랜치를 지우지 않았으면 "브랜치 남김" 이 붙는다
  reason: string
  // discarded 와 deleted 에만 있다. 지운 워크트리의 경로이고 브랜치만 있던 대상이면 null 이다
  path?: string | null
  // deleted 에만 있다. 지운 브랜치와, 기준 브랜치에 없어 보관한 커밋을 되살리는 셸 명령. 되살릴 것이 없으면 없다
  restore?: string
  // deleted 에만 있다. 커밋을 보관한 git bundle 의 경로. 휴지통에 있어 휴지통을 비우면 사라진다
  bundle?: string
  // discarded 에만 있다. 함께 버린 무시 파일의 상대 경로. 다시 만들 수 있는 것은 넣지 않는다
  ignored?: string[]
}
