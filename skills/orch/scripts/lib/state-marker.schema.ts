// state 파일의 형식. 상태 파일을 store/ 로 옮긴 저장소의 orch 루트에 옛 폴더 이름으로 두는 파일이다. 쓰고 지우는 곳은 lib/state-move.ts 다.
// 내용은 lib/state-folders.ts 의 MARKER_TEXT 그대로다. 새 위치와 되돌리는 방법을 적은 글이다. 옛 버전이 이 자리에 폴더를 다시 만들지 못하게 막는다.
// 아직 옮기지 않았거나 되돌린 저장소에서는 같은 이름이 상태 폴더다. 파일인지 폴더인지로 배치를 구분한다(lib/state-layout.ts 의 layoutAt)

export const STORED = {
  path: "state",
  summary: "상태 파일을 옮긴 저장소의 표지로, 옛 버전이 같은 자리에 폴더를 다시 만들지 못하게 막는다.",
  cleanup: "`orch paths layout revert` 가 되돌릴 때 지운다. 사람이 지우면 다음 명령이 다시 만든다.",
}
