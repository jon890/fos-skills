// 회차와 대조 답이 끝날 때 결과를 요약 파일에 쓴다(docs/features/board/board-refresh/design.md 의 「단축키」).
import { rethrowUnavailable } from "../folder-place.ts"
import { jsonOf, saveText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { isStuck, prCount, readCompare, waiting } from "./issue-compare.ts"
import type { Unit } from "./issue-compare.schema.ts"
import { questions } from "./refresh-state.ts"
import type { State } from "./refresh-state.schema.ts"
import { parseSummary, type RefreshSummary } from "./refresh-summary.schema.ts"

const file = (repo: string) => stateFile(repo, "refresh-summary.json")
export const readSummary = (repo: string): RefreshSummary | null => parseSummary(jsonOf(file(repo)))

// 메인 세션에 보낸 자료. 기록이 깨졌으면 빈 목록이고, 그 이유는 회차가 목록의 오류로 남긴다. 작업 폴더를 정하지 못했으면 던진다
export function sentUnits(repo: string): Unit[] {
  try {
    return readCompare(repo).units
  } catch (error) {
    rethrowUnavailable(error)
    return []
  }
}

// 여러 번 알려도 답이 없어 `q` 에 보일 이슈마다 그 자료들
export function stuckIssues(units: Unit[], now: number): Unit[][] {
  const stuck = units.filter((one) => isStuck(one, now))
  return [...new Set(stuck.map((one) => one.issue))].map((key) => stuck.filter((one) => one.issue === key))
}

// 요약에 적을 실패 이유. 시한이 지난 뒤의 실패는 원인보다 시간이 모자랐다는 것을 먼저 적는다. 시한으로 끊긴 오류는 글이 비어 있을 수 있다.
// 자식 프로세스의 시간 제한은 시한보다 조금 먼저 끝날 수 있어 그만큼 일찍부터 시한으로 본다
export function failReason(error: string | undefined, until: number): string | undefined {
  if (error === undefined) return undefined
  if (Date.now() < until - 50) return error || "이유를 알 수 없는 오류로 끝났다"
  return "시간이 모자라 끝내지 못했다" + (error ? `. ${error}` : "")
}

export type Outcome = { round: string; answers?: string[]; closed?: number; checked?: number; error?: string }

// state 를 읽지 못한 실패면 null 을 준다. 그때 확인할 것의 수는 앞 요약의 값이다. 요약을 쓰지 못해도 이미 끝난 일을 실패로 만들지 않는다
export function saveSummary(repo: string, state: Pick<State, "results" | "tasks" | "candidates" | "conditions"> | null, { round, answers, closed = 0, checked = 0, error }: Outcome): void {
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
      confirm: state
        ? questions(state as State, now).ask.length + Number(!!state.conditions?.first && !state.conditions.error && !state.conditions.compareError) + stuckIssues(units, now).length
        : (before?.confirm ?? 0),
      ...(error ? { error } : {}),
    }
    saveText(file(repo), JSON.stringify(summary))
  } catch (e) {
    console.error("새로 고침 요약을 쓰지 못했다:", (e as Error).message)
  }
}
