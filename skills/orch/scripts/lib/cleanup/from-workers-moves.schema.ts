// store/notes/from-workers-moves.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/legacy-handoff.ts 다.
// 같은 이름 옆 .lock 을 잡고 임시 파일을 쓴 뒤 이름을 바꾼다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/notes/from-workers-moves.json",
  summary: "옛 `handoff/` 에서 옮긴 파일마다 옛 경로와 새 경로를 적어, 옛 경로를 받은 명령이 새 경로를 알린다.",
  cleanup: "`--apply` 정리가 끝에 `to` 가 없어진 항목을 지우고, 비면 파일을 지운다.",
}

// 옮긴 파일 하나. 폴더째 옮겨도 파일마다 하나씩 적는다
export type Move = {
  // 옛 절대경로. 같은 경로가 두 번 옮겨졌으면 뒤 항목이 최근 것이다
  from: string
  // 옮긴 절대경로. 새 자리에 같은 이름이 있어 번호를 붙였으면 붙인 이름이다. 휴지통으로 갔으면 휴지통 경로다
  to: string
  // 옮긴 시각(ISO 8601 UTC)
  at: string
  // 휴지통으로 옮겼으면 참이다
  trashed?: boolean
}

export type Moves = {
  // 이 파일을 만든 옮기기를 시작한 시각(ISO 8601 UTC). 비어서 지운 뒤 다시 만들면 새 시각이다
  migratedAt: string
  moves: Move[]
}

// null(파일이 없거나 깨졌다)이면 null 이다. from 이나 to 가 글이 아닌 항목은 뺀다. at 과 trashed 는 검사하지 않는다. migratedAt 과 moves 는 형식이 다르면 비운다
export function parseMoves(value: unknown): Moves | null {
  if (value === null) return null
  const data = objectOr(value)
  return {
    migratedAt: typeof data.migratedAt === "string" ? data.migratedAt : "",
    moves: Array.isArray(data.moves) ? data.moves.filter((move): move is Move => typeof move?.from === "string" && typeof move?.to === "string") : [],
  }
}
