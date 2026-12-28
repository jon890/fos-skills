// 작업 폴더의 store-gate/folder-hold.json 의 형식. 되돌린 저장소를 보류한다는 표시다. 파일이 있으면 스스로 옮기지 않는다. 쓰는 곳은 lib/layout/folder-move.ts 다.
export const STORED = {
  path: "store-gate/folder-hold.json",
  summary: "작업 폴더를 되돌린 뒤 이 저장소를 스스로 옮기지 않게 보류한 시각을 적는다.",
  cleanup: "`orch paths folder enable` 이나 `orch paths folder try` 가 지운다.",
}

export type FolderHold = {
  // 보류한 ISO 시각
  at: string
}
