import { withoutEvidence } from "./evidence.ts"
import { prNumbers } from "./board-details.ts"
import type { BoardStep } from "./board-details.ts"
import { stagesOf } from "./milestones.ts"

export { NOTE, absorbedIds, detailLines, detailText, itemById, noteLine, prNumbers, withNote } from "./board-details.ts"
export type { BoardDetail, BoardItem, BoardStep } from "./board-details.ts"

// CI 고침, 리뷰 반영, 충돌 해결처럼 기존 PR 을 마무리하는 지시서의 줄 머리. 단계 줄이 아니라 진행률에 세지 않는다
export const INTERIM = "중간 과정: "
// 보고 받기 단계 판정은 core/board-workers.ts 도 쓰므로 import 가 없는 board-details.ts 에 두고 여기서 다시 낸다
export { WORKER_REPORT_STEP, isWorkerReportStep } from "./board-details.ts"

// 이미 반영한 PR. merged-pr 와 되돌린 PR(auto-undone)을 합친다. 되돌린 PR 을 다시 반영하지 않으려는 것이다(board.ts 의 「자동 반영 기록」)
export function reflectedPrs(item: Record<string, unknown>): Set<string> {
  return new Set([...prNumbers(item["merged-pr"]), ...prNumbers(item["auto-undone"])])
}

// 근거 괄호 밖에 그 PR 번호(#N)가 적힌 단계. 뒤에 영문자가 이어지면 16진 id 나 색 값(#49dfc2)이라 번호로 보지 않는다. includeDone 은 참조 판정에서도 같은 규칙을 쓰게 한다.
export function prSteps(steps: BoardStep[], pr: string, includeDone = false): number[] {
  const pattern = new RegExp(`#${pr}(?![0-9A-Za-z])`)
  return steps.filter((step) => (includeDone || !step.done) && pattern.test(withoutEvidence(step.text))).map((step) => step.number)
}

// 이미 끝난 줄도 참조로 센다. 꼬리표가 있으면 글의 번호보다 꼬리표 사건을 우선한다.
export type BoardEventReference = { pr: string; event: string; done: boolean }

export function mergeTagsComplete(tagged: BoardEventReference[]): boolean {
  const merges = tagged.filter((step) => step.event === "merge")
  return merges.length > 0 && merges.every((step) => step.done)
}

export function unmatchedMerge(item: Record<string, unknown>, steps: BoardStep[], pr: string, tagged: BoardEventReference[] = []): boolean {
  if (item.status === "done" || prNumbers(item["merged-pr"]).has(pr) || steps.every((step) => step.done)) return false
  if (tagged.length > 0) return !mergeTagsComplete(tagged) && !tagged.some((step) => step.pr === pr)
  const stages = stagesOf(item)
  if (stages) return !steps.some((step) => step.number === stages.pr || step.number === stages.merge)
  return prSteps(steps, pr, true).length === 0
}

export function unmatchedResolved(steps: BoardStep[], pr: string, tagged: BoardEventReference[] = []): boolean {
  return steps.every((step) => step.done) || tagged.some((step) => step.done && step.pr === pr)
}
