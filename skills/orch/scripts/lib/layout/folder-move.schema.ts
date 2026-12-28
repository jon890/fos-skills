// 작업 폴더의 store-gate/folder-move.json 의 형식. 읽고 쓰는 곳은 lib/layout/folder-move.ts 다. 이 파일이 있는 동안 아무도 작업 폴더를 읽거나 쓰지 않는다.
// 상태를 옮기는 move.json 과 이름을 나눈다. 같은 이름을 쓰면 이 이동을 모르는 옛 버전이 죽은 상태 옮기기로 보고 지운다.
import { objectOr, stringsIn } from "../../core/json.ts"

export const STORED = {
  path: "store-gate/folder-move.json",
  summary: "작업 폴더의 이름을 바꾸거나 되돌리는 일의 진행을 적어, 도중에 죽어도 다음 명령이 이어서 끝내거나 물러나게 한다.",
  cleanup: "이름 바꾸기가 끝나거나 물러날 때 지운다.",
}

export type FolderMoveRecord = {
  version: 1
  // new 는 .orch 에서 .foreman 으로, old 는 그 반대, parts 는 워크트리의 worker-specs 와 scratch 를 옮기는 동안이다
  direction: "new" | "old" | "parts"
  // ready 는 아직 아무것도 바꾸지 않았고, work 는 파일을 옮기기 시작했다
  stage: "ready" | "work"
  started_at: string
  // .foreman 에서 .orch 로 모은 추적 파일(폴더 기준 경로). 물러날 때 돌려놓는다
  tracked: string[]
  // 옮길 자리에 누가 만든 폴더를 치운 곳(폴더 기준 경로)
  late: string[]
}

export function parseFolderMove(value: unknown): FolderMoveRecord | null {
  const saved = objectOr(value)
  const { direction, stage } = saved
  if (direction !== "new" && direction !== "old" && direction !== "parts") return null
  if (stage !== "ready" && stage !== "work") return null
  return { version: 1, direction, stage, started_at: typeof saved.started_at === "string" ? saved.started_at : "", tracked: stringsIn(saved.tracked), late: stringsIn(saved.late) }
}
