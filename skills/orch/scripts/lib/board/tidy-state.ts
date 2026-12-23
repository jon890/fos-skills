// 아침 보드 정리의 상태 파일(<orch 루트>/state/board-tidy.json). 정리 명령(board/board-tidy.ts)이 쓰고, 안내 훅과 `orch board del --done` 이 읽는다.
// 자리는 보드 파일이 있는 저장소(boardRepo)다. 칸의 뜻은 docs/data-schema.md 가 설명한다.
import type { Item } from "../../../../../modules/work-board/ops.ts"
import { isObject } from "../../core/json.ts"
import { saveText, savedText, withLongStateLock } from "../fs.ts"
import { nightDate } from "../records/night-log.ts"
import { stateFile } from "../state-layout.ts"

// 정리 하나의 전후 사본. before 의 at 은 보드에서의 자리다. 첫 before 가 남는 항목이다
export type TidyGroup = {
  kind: "merge" | "close"
  // writing 은 보드에 쓰기 직전에 적는다. 끊기면 다음 실행이 보드를 보고 done 인지 정한다
  state: "writing" | "done" | "undone"
  reason: string
  before: { item: Item; at: number }[]
  after: Item
}

export type TidyState = {
  // 정리한 날(nightDate). finished 가 거짓이면 그날 정리가 중간에 멈춘 것이라 다음 실행이 이어서 한다
  date: string
  finished: boolean
  // 끝나지 않은 항목 수
  before: number
  after: number
  // 정리에 앞선 동기화가 바꾼 항목
  synced: string[]
  notices: string[]
  groups: TidyGroup[]
  // 다시 합치지 않을 id 집합
  declined: string[][]
  // 되돌린 닫기. 항목 id 에서 그때의 내용 지문으로 간다. 지문이 같은 동안 다시 닫지 않는다
  reopened: Record<string, string>
}

const tidyFile = (repo: string) => stateFile(repo, "board-tidy.json")
// 동기화와 GitHub 조회가 잠금 안에서 돈다. 이보다 오래 걸린 잠금은 끊긴 실행이 남긴 것으로 보고 넘겨받는다
const STALE_MS = 15 * 60_000

export function emptyTidy(): TidyState {
  return { date: "", finished: false, before: 0, after: 0, synced: [], notices: [], groups: [], declined: [], reopened: {} }
}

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
  const state = { ...emptyTidy(), ...(isObject(parsed) ? parsed : {}) } as TidyState
  const lists = [state.synced, state.notices, state.groups, state.declined]
  if (!isObject(parsed) || typeof state.date !== "string" || !lists.every(Array.isArray) || !isObject(state.reopened)) throw new Error(`정리 기록의 꼴이 틀리다: ${file}`)
  return state
}

export function writeTidy(repo: string, state: TidyState): void {
  saveText(tidyFile(repo), JSON.stringify(state, null, 1))
}

export function withTidyLock<T>(repo: string, work: () => T): T {
  return withLongStateLock(tidyFile(repo), work, { staleMs: STALE_MS })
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
