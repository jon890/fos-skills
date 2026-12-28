// store-gate/mover.lock 의 형식. 쥐고 놓는 곳은 lib/state-move.ts 의 holdMover(잠금은 lib/owner-lock.ts)다. 상태를 옮기거나 last.json, hold.json 을 쓰는 동안과, 작업 폴더의 이름을 바꾸는 동안(lib/layout/folder-move.ts) 쥔다.
// 내용은 `<pid> <프로세스 시작 epoch ms>-<무작위>` 한 줄이다. 시작 시각도 비교하는 것은 맥이 다시 켜져 다른 프로세스가 그 pid 를 물려받을 수 있어서다(moverAlive)

export const STORED = {
  path: "store-gate/mover.lock",
  summary: "상태나 작업 폴더를 옮기는 프로세스가 하나만 돌게 하는 잠금이다.",
  cleanup: "일이 끝나거나 실패하면 놓는다. 쥔 프로세스가 죽었으면 다음 프로세스가 회수한다.",
}
