// 회차와 대조 답이 끝날 때 결과를 요약 파일에 쓴다(docs/features/board/board-refresh/design.md 의 「단축키」).
import { jsonOf, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { isStuck, prCount, readCompare, waiting } from "./issue-compare.ts"
import type { Unit } from "./issue-compare.schema.ts"
import { questions } from "./refresh-state.ts"
import type { State } from "./refresh-state.schema.ts"
import { parseSummary, type RefreshSummary } from "./refresh-summary.schema.ts"

const file = (repo: string) => stateFile(repo, "refresh-summary.json")
export const readSummary = (repo: string): RefreshSummary | null => parseSummary(jsonOf(file(repo)))

// 메인 세션에 보낸 자료. 기록이 깨졌으면 빈 목록이고, 그 이유는 회차가 목록의 오류로 남긴다
export function sentUnits(repo: string): Unit[] {
  try {
    return readCompare(repo).units
  } catch {
    return []
  }
}

// 여러 번 알려도 답이 없어 `q` 에 보일 이슈마다 그 자료들
export function stuckIssues(units: Unit[], now: number): Unit[][] {
  const stuck = units.filter((one) => isStuck(one, now))
  return [...new Set(stuck.map((one) => one.issue))].map((key) => stuck.filter((one) => one.issue === key))
}

export type Outcome = { round: string; answers?: string[]; closed?: number; checked?: number; error?: string }

// state 를 읽지 못한 실패면 null 을 준다. 그때 확인할 것의 수는 앞 요약의 값이다. 요약을 쓰지 못해도 이미 끝난 일을 실패로 만들지 않는다
export function saveSummary(repo: string, state: Pick<State, "results" | "tasks" | "candidates"> | null, { round, answers, closed = 0, checked = 0, error }: Outcome): void {
  try {
    const now = Date.now()
    const at = new Date(now).toISOString()
    const before = readSummary(repo)
    const units = sentUnits(repo)
    const success = error ? before?.success : at
    const summary: RefreshSummary = {
      round,
      ...(answers ? { answers } : {}),
      at,
      ...(success ? { success } : {}),
      closed,
      checked,
      comparing: prCount(waiting(units, now)),
      confirm: state ? questions(state as State, now).ask.length + stuckIssues(units, now).length : (before?.confirm ?? 0),
      ...(error ? { error } : {}),
    }
    saveText(file(repo), JSON.stringify(summary))
  } catch (e) {
    console.error("새로 고침 요약을 쓰지 못했다:", (e as Error).message)
  }
}
