// store/notes/from-workers-moved 의 형식. 내용이 없는 빈 파일이고, 읽고 쓰는 곳은 lib/cleanup/legacy-handoff.ts 다.
//
// 옛 handoff/ 를 모두 옮겨 그 폴더를 지운 뒤 만든다. 옮기지 못한 파일이 남았으면 만들지 않는다.
// 이 표지가 있는데 옛 폴더가 다시 생기면 정리가 경고 줄을 먼저 낸다

export const STORED = {
  path: "store/notes/from-workers-moved",
  summary: "옛 `handoff/` 를 한 번 옮겼다는 빈 표지로, 있는데 옛 폴더가 다시 생기면 정리가 경고한다.",
  cleanup: "명령이 지우지 않는다.",
}
