// 보드 PR 줄의 자동 상태를 틱마다 맞춘다(docs/features/board/board-feature-pr-rows 의 REQ4). 루프의 PR 줄 단계(loop/steps/pr-rows.ts)가 부른다.
//   - 줄에 걸린 미머지 PR 가운데 이 저장소의 것만 본다. 열린 PR 은 머지 전 검사의 판정(open), 열린 목록에 없는 PR 은 닫혔는지(closed)를 받는다
//   - 조회에 실패한 PR 이 있는 줄은 open 을 보내지 않는다. 보드에 마지막으로 성공한 조회 값이 남는다
//   - 항목에서 제외한 PR(orch board ignore)은 줄에 걸려 있어도 보지 않는다. 볼 PR 이 없어진 줄은 남아 있던 상태를 지운다
//   - 결정 대기는 그 줄에 배정된 작업 중 worker 의 dispatch 에 답하지 않은 결정 질문이 있을 때다. 질문을 읽지 못한 틱(decisions 가 null)에는 보내지 않는다
//   - 보드와 달라진 줄만 `pr-row-sync` 로 쓴다. 달라진 줄이 없는 항목은 보드 명령을 부르지 않는다

import { prRowsOf, rowMerged, type PrRow } from "../../../../../modules/work-board/pr-rows.ts"
import { rowOpenFact, type OpenFact, type RowFact } from "../../core/pr-row-facts.ts"
import { ignoredPrs } from "./board-unmatched.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import type { BoardItem } from "../../core/board.ts"

export type RowLookups = {
  // 열린 PR 의 상태. 이 저장소의 열린 PR 이 아니면 undefined, 조회에 실패했으면 null 이다
  open: (pr: number) => Promise<OpenFact | null | undefined>
  // 열린 목록에 없는 PR 이 머지 없이 닫혔는가. 모르면 null 이다
  closed: (pr: number) => boolean | null
  // 답하지 않은 결정 질문이 있는 dispatch. 질문을 읽지 못했으면 null 이다
  decisions: Set<string> | null
}

const sameOpen = (a: OpenFact | undefined, b: OpenFact | null): boolean => (b === null ? a === undefined : a !== undefined && a.status === b.status && (a.wait ?? "") === (b.wait ?? ""))

// 항목 하나에서 보드와 달라진 줄의 사실. root 는 이 저장소의 주 checkout 경로다
export async function rowFacts(item: BoardItem, root: string, lookups: RowLookups, ignored?: ReadonlySet<string>): Promise<Record<string, RowFact>> {
  const facts: Record<string, RowFact> = {}
  const workers = boardWorkerRows(item)
  for (const row of prRowsOf(item) as PrRow[]) {
    if (rowMerged(row)) continue
    const fact: RowFact = {}
    const linked = row.prs.filter((pr) => !pr.merged && (!pr.repo || pr.repo === root)).map((pr) => pr.number)
    if (linked.length > 0) {
      ignored ??= ignoredPrs(root, item)
      const prs = linked.filter((pr) => !ignored!.has(String(pr)))
      const states = new Map<number, OpenFact | null>()
      const closed: number[] = []
      let unknown = false
      for (const pr of prs) {
        const state = await lookups.open(pr)
        if (state !== undefined) {
          states.set(pr, state)
          continue
        }
        const gone = lookups.closed(pr)
        if (gone === null) unknown = true
        else if (gone) closed.push(pr)
        // 머지됐지만 아직 반영 전인 PR 은 머지 반영이 줄을 고친다. 그때까지 마지막 상태를 둔다
        else unknown = true
      }
      const open = unknown ? undefined : rowOpenFact(states, closed)
      if (open !== undefined && !sameOpen(row.open, open)) fact.open = open
    }
    if (lookups.decisions) {
      const asked = workers.some((worker) => worker["pr-row"] === row.id && worker.status === "working" && worker.dispatch !== null && lookups.decisions!.has(worker.dispatch))
      if (asked !== (row.decision === true)) fact.decision = asked
    }
    if (Object.keys(fact).length > 0) facts[row.id] = fact
  }
  return facts
}
