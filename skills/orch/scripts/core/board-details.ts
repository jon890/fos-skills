export { prNumbers } from "./board-pr-stages.ts"

export type BoardItem = Record<string, unknown> & { id: string }

// 중간 PR 판정이 하위 항목에 남기는 줄의 머리. 단계 줄이 아니라 진행률에 세지 않는다
export const NOTE = "남은 일: "

// 이 항목이 흡수한 항목의 id(modules/work-board/merge-items.ts 가 적는다). 하나라도 있으면 합친 항목이다.
// 합친 항목에는 PR 과 상관없는 단계가 섞여 있어, 머지는 그 PR 의 단계만 끝낸다(docs/features/board/board-morning-tidy/design.md)
export function absorbedIds(item: Record<string, unknown> | null | undefined): string[] {
  return Array.isArray(item?.absorbed) ? item.absorbed.filter((id): id is string => typeof id === "string" && id !== "") : []
}

// id 로 항목을 찾는다. 그 id 의 항목이 없으면 그 id 를 흡수한 항목이다. 합치기 전에 쓴 지시서가 합친 항목에 붙게 한다
export function itemById<T extends Record<string, unknown>>(items: T[], id: string | null | undefined): T | undefined {
  if (!id) return undefined
  return items.find((item) => item.id === id) ?? items.find((item) => absorbedIds(item).includes(id))
}

export type BoardDetail = string | { text: string; done?: unknown }

export type BoardStep = { number: number; done: boolean; text: string; localPrs?: false }

export function detailText(detail: BoardDetail): string {
  return typeof detail === "string" ? detail : detail.text
}

// 보드 동작 set 의 detail 값(줄마다 글 하나). 완료 값은 옛 입력 표시(✓)로 넘긴다. 빈 목록은 하위 항목을 지우는 [''] 다
export function detailLines(details: BoardDetail[]): string[] {
  if (details.length === 0) return [""]
  return details.map((d) => (typeof d === "string" ? d : (d.done === true ? "✓ " : "") + d.text))
}

// 남은 일 줄. 남은 PR 도 지시서도 없으면 null
export function noteLine(prs: string[], specs: string[]): string | null {
  const parts = [prs.length > 0 ? `PR ${prs.join(" ")}` : "", specs.length > 0 ? `지시서 ${specs.join(" ")}` : ""].filter(Boolean)
  return parts.length > 0 ? NOTE + parts.join(", ") : null
}

// 하위 항목에서 남은 일 줄을 빼고 note 를 붙인 목록
export function withNote(details: BoardDetail[], note: string | null): BoardDetail[] {
  const kept = details.filter((d) => !detailText(d).startsWith(NOTE))
  return note ? [...kept, note] : kept
}

// PR 없는 보고를 기다리는 단계의 글. core/board.ts 가 다시 낸다
export const WORKER_REPORT_STEP = "보고 받기(worker_done)"

export function isWorkerReportStep(text: string): boolean {
  return /^\d+[.)]?\s+(.+)$/.exec(text)?.[1] === WORKER_REPORT_STEP
}
