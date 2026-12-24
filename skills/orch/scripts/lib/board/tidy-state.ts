// 아침 보드 정리의 상태 파일(<orch 루트>/store/board/board-tidy.json). 정리 명령(board/board-tidy.ts)이 쓰고, 안내 훅과 `orch board del --done` 이 읽는다.
// 자리는 보드 파일이 있는 저장소(boardRepo)다. 형식은 lib/board/board-tidy.schema.ts 가 정의한다.
import { saveText, savedText } from "../fs.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { nightDate } from "../records/night-log.ts"
import { stateFile } from "../state-layout.ts"
import { emptyTidy, parseTidy, type TidyState } from "./board-tidy.schema.ts"

const tidyFile = (repo: string) => stateFile(repo, "board-tidy.json")

// 파일이 없으면 빈 상태다. 깨졌으면 던진다. 되돌릴 사본을 빈 값으로 덮지 않으려는 것이다
export function readTidy(repo: string): TidyState {
  const file = tidyFile(repo)
  const text = savedText(file)
  if (text === null) return emptyTidy()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw new Error(`정리 기록을 읽지 못했다: ${file}: ${(e as Error).message}`)
  }
  const state = parseTidy(parsed)
  if (!state) throw new Error(`정리 기록의 꼴이 틀리다: ${file}`)
  return state
}

export function writeTidy(repo: string, state: TidyState): void {
  saveText(tidyFile(repo), JSON.stringify(state, null, 1))
}

// 동기화와 GitHub 조회가 잠금 안에서 돈다. 끊긴 정리의 잠금은 쥔 프로세스가 끝났으면 바로 넘겨받는다
export function withTidyLock<T>(repo: string, work: () => T): T {
  return withOwnerLock(tidyFile(repo).beside(".lock"), work)
}

export function tidiedToday(repo: string, now: Date): boolean {
  const state = readTidy(repo)
  return state.finished && state.date === nightDate(now)
}

// 오늘 정리가 닫은 항목. 되돌릴 수 있게 다음 날까지 보드에 남긴다
export function closedToday(repo: string, now: Date): string[] {
  const state = readTidy(repo)
  return state.date === nightDate(now) ? state.groups.filter((group) => group.kind === "close" && group.state !== "undone").map((group) => group.after.id) : []
}
