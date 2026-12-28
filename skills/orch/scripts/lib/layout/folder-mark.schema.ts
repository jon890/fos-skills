// 작업 폴더의 store-gate/root.json 의 형식. 이동 표시라고 부른다. 쓰는 곳은 lib/layout/folder-move.ts 이고, lib/folder-place.ts 는 파일이 있는지만 본다.
export const STORED = {
  path: "store-gate/root.json",
  summary: "작업 폴더를 `.foreman` 으로 옮긴 저장소라는 이동 표시이고, 없으면 `.foreman` 을 다른 도구의 폴더로 본다.",
  cleanup: "작업 폴더를 되돌릴 때 지운다.",
}

export type FolderMark = {
  // 옮긴 ISO 시각
  moved_at: string
}
