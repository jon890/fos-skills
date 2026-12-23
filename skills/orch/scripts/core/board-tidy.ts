// 아침 보드 정리(board/board-tidy.ts)의 판정. 파일과 GitHub 를 읽지 않고, 부르는 쪽이 모은 사실(TidyFacts)만 본다.
// 설계: docs/features/board/board-morning-tidy/design.md. 확인하지 못한 값이 있으면 바꾸지 않고 알린다.
import { absorbedIds } from "./board-details.ts"
import { prNumbers, stagesOf } from "./board-pr-stages.ts"

type Item = Record<string, unknown> & { id: string }
export type PrState = "OPEN" | "MERGED" | "CLOSED" | null

export type TidyFacts = {
  item: Item
  steps: { number: number; done: boolean; text: string }[]
  // 반영하지 않은 연결 PR 과 그 상태. null 은 조회하지 못한 것이다
  prs: { pr: string; state: PrState }[]
  // 열린 단계가 모두 반영하지 않은 PR 하나의 머지로 끝나면 그 PR 과 단계 번호
  end: { pr: string; merge: number; prStep?: number } | null
  // 첫 열린 단계가 [wait] 면 그 조건에 적힌 낱말
  firstWait: string[]
  // 작업 중인 worker 줄이 있다(줄이 없는 옛 항목은 워크트리가 남아 있다)
  working: boolean
  // 작업 중이거나, 항목의 워크트리나 브랜치 워크트리가 남아 있다
  alive: boolean
  // 남은 일 줄이 있다
  note: boolean
  // 번호 단계로 세지 않는 next 줄에 끝나지 않은 것이 있다
  todo: boolean
  // 이 항목을 통째로 바꾸면 안 되는 이유. 부르는 쪽만 아는 것이다(다른 저장소, 리뷰, 인계, 승인 카드, 배포 뒤 할 일 …)
  held: string | null
  // 요청 항목이면 상태. from 은 우리가 보낸 요청이다. closed 가 null 이면 기록을 읽지 못한 것이다
  request: { side: "from" | "to"; closed: boolean | null; seed: string[] | null; own: number[] } | null
}

export type TidyPlan =
  | { kind: "same-pr"; keep: string; drop: string; reason: string }
  | { kind: "same-request"; keep: string; drop: string; reason: string }
  | { kind: "close"; id: string; reason: string }

// 합칠 때 값을 어떻게 할지 정한 칸. 여기 없는 칸이 있는 항목은 합치지 않는다. 새 칸이 생기면 값을 잃는 대신 합치기를 멈추게 한다
const KNOWN = new Set(
  "id title createdAt status stepAt details next auto-undo workers branch merged-pr request-to worktree stages pr auto-undone priority issue task task-ref progress owner checks approval-decline-handled absorbed done-reason".split(
    " ",
  ),
)
const filled = (value: unknown): boolean => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0)
const openSteps = (facts: TidyFacts) => facts.steps.filter((step) => !step.done)

// 단계만 보아서는 끝났는지 알 수 없는 할 일. 있으면 닫지도 합치지도 않는다
function leftover({ item, todo }: TidyFacts): string | null {
  if (item.status === "decide") return "정할 것이 남았다"
  return todo ? "번호 단계 밖의 다음 할 일이 있다" : null
}

// PR 이 있고 항목이나 worker 줄의 배포, 릴리스 단계가 열려 있는가. 단계를 옮기면 그 PR 과의 연결을 확인할 수 없다
function deployOpen(facts: TidyFacts): boolean {
  const { item } = facts
  if (prNumbers(item.pr).size + prNumbers(item["merged-pr"]).size === 0) return false
  const rows = Array.isArray(item.workers) ? (item.workers as Record<string, unknown>[]) : []
  const open = new Set(openSteps(facts).map((step) => step.number))
  return [item, ...rows].some((one) => {
    const stages = stagesOf(one)
    return [stages?.deploy, stages?.release].some((number) => number !== undefined && open.has(number))
  })
}

// 중복이어도 합치지 않는 이유. 합쳐도 되면 null 이다
export function mergeBlock(facts: TidyFacts): string | null {
  if (facts.working) return "worker 가 작업 중이다"
  if (facts.held) return facts.held
  if (facts.request?.side === "to") return "다른 저장소에서 받은 요청이다"
  if (facts.prs.some(({ state }) => state === null)) return "연결된 PR 의 상태를 조회하지 못했다"
  if (facts.prs.some(({ state }) => state !== "OPEN")) return "반영하지 않은 머지되거나 닫힌 PR 이 있다"
  if (deployOpen(facts)) return "PR 이 있고 배포나 릴리스 단계가 열려 있다"
  const left = leftover(facts)
  if (left) return left
  const unknown = Object.keys(facts.item).filter((key) => !KNOWN.has(key) && filled(facts.item[key]))
  return unknown.length ? `합칠 때 옮기지 못하는 칸이 있다(${unknown.join(", ")})` : null
}

// 둘 다 값이 있고 다르면 하나를 잃는다
function conflict(keep: Item, drop: Item, keys: string[]): string | null {
  const key = keys.find((name) => filled(keep[name]) && filled(drop[name]) && keep[name] !== drop[name])
  return key ? `두 항목의 ${key} 값이 다르다` : null
}

function samePr(a: TidyFacts, b: TidyFacts): boolean {
  return a.end !== null && b.end !== null && a.end.pr === b.end.pr && !a.request && !b.request
}

// 남길 항목을 앞에 둔다. 이슈가 연결된 항목, 없으면 가장 먼저 만든 항목이다. 만든 시각이 없는 옛 항목은 먼저 만든 것으로 본다
function keepFirst(a: TidyFacts, b: TidyFacts): [TidyFacts, TidyFacts] {
  if (filled(a.item.issue) !== filled(b.item.issue)) return filled(a.item.issue) ? [a, b] : [b, a]
  const at = (facts: TidyFacts) => Date.parse(String(facts.item.createdAt ?? "")) || 0
  return at(b) < at(a) ? [b, a] : [a, b]
}

function closeReason(facts: TidyFacts): { close: string } | { notice: string } | null {
  const { item, request } = facts
  const open = openSteps(facts)
  if (request?.side === "from" && request.closed) {
    const left = open.filter((step) => !request.own.includes(step.number))
    if (facts.working || facts.prs.length > 0) return null
    if (left.length > 0) return { notice: `${item.id}: 보낸 요청은 끝났지만 남은 단계가 있어 닫지 않았다` }
    const why = facts.held ?? (facts.note ? "남은 일 줄이 있다" : leftover(facts))
    if (why) return { notice: `${item.id}: 보낸 요청은 끝났지만 닫지 않았다. ${why}` }
    return { close: "보낸 요청의 답이 끝났다" }
  }
  if (facts.steps.length === 0 || open.length > 0) return null
  if (facts.alive || facts.note || facts.held || facts.prs.length > 0 || (request && !request.closed)) return null
  const left = leftover(facts)
  return left ? { notice: `${item.id}: 단계를 모두 끝냈지만 닫지 않았다. ${left}` } : { close: "단계를 모두 끝냈다" }
}

// 다음에 할 정리 하나와, 고치지 않고 알리기만 할 것. 하나를 쓰고 나면 부르는 쪽이 보드를 다시 읽어 다시 부른다.
// skip 은 되돌린 정리처럼 다시 하지 않을 것을 거른다
export function nextTidy(all: TidyFacts[], skip: (plan: TidyPlan) => boolean): { plan: TidyPlan | null; notices: string[] } {
  const notices: string[] = []
  const plans: TidyPlan[] = []
  const rows = all.filter((facts) => facts.item.status !== "done")
  for (const facts of rows) {
    for (const { pr, state } of facts.prs) if (state === "CLOSED") notices.push(`${facts.item.id}: PR #${pr} 가 머지되지 않고 닫혔다`)
    if (facts.request && facts.request.closed === null) notices.push(`${facts.item.id}: 요청 기록을 읽지 못해 끝났는지 모른다`)
    const closing = closeReason(facts)
    if (closing && "notice" in closing) notices.push(closing.notice)
    if (closing && "close" in closing) plans.push({ kind: "close", id: facts.item.id, reason: closing.close })
  }
  const add = (kind: "same-pr" | "same-request", keep: TidyFacts, drop: TidyFacts, reason: string, block: string | null) => {
    const plan: TidyPlan = { kind, keep: keep.item.id, drop: drop.item.id, reason }
    if (!block) plans.push(plan)
    else if (!skip(plan)) notices.push(`${keep.item.id}, ${drop.item.id}: ${reason}. 합치지 않았다: ${block}`)
  }
  for (const [index, a] of rows.entries()) {
    for (const b of rows.slice(index + 1)) {
      if (!samePr(a, b)) continue
      const [keep, drop] = keepFirst(a, b)
      const block =
        mergeBlock(keep) ?? mergeBlock(drop) ?? conflict(keep.item, drop.item, ["issue", "task-ref", "task", "owner"]) ?? (filled(drop.item.checks) ? "없어질 항목에 배포 뒤 확인이 있다" : null)
      add("same-pr", keep, drop, `PR #${a.end!.pr} 의 머지만 남았다`, block)
    }
  }
  for (const request of rows.filter((facts) => facts.request?.side === "from")) {
    for (const other of rows) {
      if (other === request || !other.firstWait.includes(request.item.id)) continue
      const block =
        mergeBlock(request) ??
        mergeBlock(other) ??
        (request.request!.closed !== false ? "요청이 끝났거나 상태를 읽지 못했다" : null) ??
        (other.request ? "둘 다 요청 항목이다" : null) ??
        (request.request!.seed === null ? "요청 항목에 기본 단계 말고 다른 진행이 있다" : null) ??
        // 이슈 기록은 항목 id 로 찾아, 이슈가 연결된 항목의 id 를 없애면 끝난 일로 보일 수 있다
        (filled(other.item.issue) ? "기다리는 항목에 이슈가 연결됐다" : null) ??
        conflict(request.item, other.item, ["task-ref", "task", "owner"])
      add("same-request", request, other, `${request.item.id} 의 답을 기다린다`, block)
    }
  }
  return { plan: plans.find((plan) => !skip(plan)) ?? null, notices: [...new Set(notices)] }
}

// 되돌린 합치기의 id 집합 안에 드는 합치기인가. 앞서 흡수한 id 도 함께 본다
export function declinedMerge(items: Item[], ids: string[], declined: string[][]): boolean {
  const all = ids.flatMap((id) => [id, ...absorbedIds(items.find((item) => item.id === id))])
  return declined.some((set) => all.every((id) => set.includes(id)))
}

// 보드에 남은 id 가 둘보다 적은 집합은 다시 쓸 일이 없다
export function keptDeclined(items: Item[], declined: string[][]): string[][] {
  const ids = new Set(items.flatMap((item) => [item.id, ...absorbedIds(item)]))
  return declined.filter((set) => set.filter((id) => ids.has(id)).length >= 2)
}

// 합친 항목의 상태. 정할 것이 있으면 decide, 진행 중인 것이 있으면 doing 이다. 사람 차례 판정은 동기화의 humanStatus 가 이어서 한다
export function joinedStatus(statuses: unknown[]): "decide" | "doing" | "wait" {
  return statuses.includes("decide") ? "decide" : statuses.includes("doing") ? "doing" : "wait"
}
