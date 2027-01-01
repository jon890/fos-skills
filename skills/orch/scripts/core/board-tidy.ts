// 아침 보드 정리(board/board-tidy.ts)의 판정. 파일과 GitHub 를 읽지 않고, 부르는 쪽이 모은 사실(TidyFacts)만 본다.
// 설계: docs/features/board/board-morning-tidy/design.md. 확인하지 못한 값이 있으면 바꾸지 않고 알린다.
import { absorbedIds } from "./board-details.ts"
import { prNumbers, stagesOf } from "./board-pr-stages.ts"

type Item = Record<string, unknown> & { id: string }
export type PrState = "OPEN" | "MERGED" | "CLOSED" | null

export type TidyFacts = {
  item: Item
  steps: { number: number; done: boolean; text: string }[]
  // 반영하지 않은 연결 PR 과 그 상태. null 은 조회하지 못한 것이다. 이 항목에서 제외한 PR 은 뺀다
  prs: { pr: string; state: PrState }[]
  // 이 항목에서 제외한 PR(orch board ignore). 기록이 항목 id 에 묶여 있어 합칠 때 옮기지 못한다
  ignored: string[]
  // 열린 단계가 모두 반영하지 않은 PR 하나의 머지로 끝나면 그 PR 과 단계 번호
  end: { pr: string; merge: number; prStep?: number } | null
  // 끝나지 않은 PR 이 하나일 때 그 PR 과 열린 머지 단계. 머지 단계가 없으면 merge 가 비고, 하나로 정하지 못하면 "unclear" 다
  link: { pr: string; merge?: number; prStep?: number } | "unclear" | null
  // link 의 단계 말고도 그 PR 의 머지로 끝나는 열린 단계의 글. PR 번호만 언급한 단계는 여기에 들지 않는다
  shared: string | null
  // 열린 [wait] 단계와 그 조건에 적힌 낱말. first 는 첫 열린 단계인지다
  waits: { first: boolean; words: string[] }[]
  // 작업 중인 worker 줄이 있다(줄이 없는 옛 항목은 워크트리가 남아 있다). 역할을 가리지 않고 합치기를 막는다
  working: boolean
  // 위와 같지만 구현과 후속 worker 만 센다. 닫기를 붙잡는다(lib/pr/last-pr.ts 의 holdsClose)
  holding: boolean
  // holding 이거나, 항목의 워크트리나 브랜치 워크트리가 남아 있다
  alive: boolean
  // 닫지 못하게 하는 남은 일(lib/board/board-ops.ts 의 leftWork). 답이 끝난 요청을 기다리던 단계는 뺀다
  left: string | null
  // 단계와 PR 말고 남은 일. 있으면 합치지 않는다
  loose: string | null
  // 이 항목을 통째로 바꾸면 안 되는 이유. 부르는 쪽만 아는 것이다(다른 저장소, 리뷰, 인계, 승인 카드, 배포 뒤 할 일 …)
  held: string | null
  // 사용자가 고른 묶음에서 held 대신 보는 이유. 끝난 줄에만 남은 사건 꼬리표는 이유로 보지 않는다
  heldPicked: string | null
  // 요청 항목이면 상태. from 은 우리가 보낸 요청이다. closed 가 null 이면 기록을 읽지 못한 것이다
  request: { side: "from" | "to"; closed: boolean | null; seed: string[] | null; own: number[] } | null
}

export type TidyPlan =
  | { kind: "same-pr"; keep: string; drop: string; reason: string }
  | { kind: "same-request"; keep: string; drop: string; reason: string }
  | { kind: "close"; id: string; reason: string }

// 합칠 때 값을 어떻게 할지 정한 칸. 여기 없는 칸이 있는 항목은 합치지 않는다. 새 칸이 생기면 값을 잃는 대신 합치기를 멈추게 한다
const KNOWN = new Set(
  "id title createdAt status stepAt completedAt completedEditAt completionEstimated details next auto-undo workers branch merged-pr request-to worktree stages pr auto-undone priority issue task task-ref progress owner checks approval-decline-handled absorbed done-reason".split(
    " ",
  ),
)
const filled = (value: unknown): boolean => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0)
const openSteps = (facts: TidyFacts) => facts.steps.filter((step) => !step.done)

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

// 합치지 않는 이유. 합쳐도 되면 null 이다. picked 는 사용자가 직접 고른 묶음이다.
// 단계와 PR 말고 남은 일(정할 것, 남은 일 줄, 번호 없는 다음 할 일)은 묻지 않고 합칠 때만 막는다. 합치면 그대로 옮기고, 합친 항목은 그 일이 남은 동안 닫히지 않는다
export function mergeBlock(facts: TidyFacts, picked = false): string | null {
  if (facts.working) return "worker 가 작업 중이다"
  const held = picked ? facts.heldPicked : facts.held
  if (held) return held
  if (facts.request?.side === "to") return "다른 저장소에서 받은 요청이다"
  if (facts.prs.some(({ state }) => state === null)) return "연결된 PR 의 상태를 조회하지 못했다"
  if (facts.prs.some(({ state }) => state !== "OPEN")) return "반영하지 않은 머지되거나 닫힌 PR 이 있다"
  if (deployOpen(facts)) return "PR 이 있고 배포나 릴리스 단계가 열려 있다"
  if (!picked && facts.loose) return facts.loose
  const unknown = Object.keys(facts.item).filter((key) => !KNOWN.has(key) && filled(facts.item[key]))
  return unknown.length ? `합칠 때 옮기지 못하는 칸이 있다(${unknown.join(", ")})` : null
}

const MANY = "끝나지 않은 PR 이 둘 이상이다"
const UNCLEAR = "PR 의 머지로 끝낼 단계를 하나로 정하지 못한다"

// 둘 다 값이 있고 다르면 하나를 잃는다
function conflict(keep: Item, drop: Item, keys: string[]): string | null {
  const key = keys.find((name) => filled(keep[name]) && filled(drop[name]) && keep[name] !== drop[name])
  return key ? `두 항목의 ${key} 값이 다르다` : null
}

// 번호 없이 주소만 있는 업무는 다른 항목의 업무와 같은 주소일 때만 합친다. 섞으면 번호와 주소가 다른 업무를 가리키거나 한쪽을 잃는다
function unclearTask(items: Item[]): string | null {
  const tasks = items.filter((item) => filled(item.task) || filled(item["task-ref"]))
  return tasks.some((item) => !filled(item["task-ref"]) && tasks.some((other) => other.task !== item.task)) ? "업무 주소가 같은지 알 수 없다" : null
}

// 합친 뒤에는 PR 의 머지가 다른 할 일까지 끝내는가. 이미 합친 항목의 단계는 앞 합치기가 그 머지로 끝나게 붙인 것이라 보지 않는다
function sharedMerge({ item, prs, link, shared }: TidyFacts): string | null {
  if (absorbedIds(item).length > 0) return null
  if (prs.length > 1) return MANY
  if (link === "unclear") return UNCLEAR
  return link && shared ? `PR #${link.pr} 머지로 함께 끝나는 단계가 있다: ${shared}` : null
}

// 제외 기록은 남길 항목의 것만 남는다. 그대로 합치면 없어질 항목의 정당한 PR 이 남길 항목의 기록에 가려지거나,
// 없어질 항목에서 제외한 PR 이 되살아난다. 남길 항목도 제외한 PR 이어도 막는다. 연결 확인이 없어진 항목의 기록을 지우고,
// 되돌리기는 항목만 되살리기 때문이다. 항목에 번호가 없어도 관계없다고 보지 않는다. 지시서가 없어진 id 를 가리키는 PR 은 absorbed 칸을 따라 합친 항목에 반영된다
function ignoreClash(keep: TidyFacts, drops: TidyFacts[], name = (item: Item) => item.id): string | null {
  for (const drop of drops) {
    if (drop.ignored.length > 0) return `${name(drop.item)} 에서 제외한 PR #${drop.ignored.join(", #")} 의 기록을 옮기지 못한다`
    const hidden = drop.prs.find(({ pr }) => keep.ignored.includes(pr))
    if (hidden) return `${name(keep.item)} 에서 제외한 PR #${hidden.pr} 가 ${name(drop.item)} 에 연결돼 있다`
  }
  return null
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
  const answered = request?.side === "from" && request.closed === true
  if (!answered && (facts.steps.length === 0 || openSteps(facts).length > 0 || facts.alive || facts.held || (request && !request.closed))) return null
  if (facts.holding || facts.prs.length > 0) return null
  const left = facts.held ?? facts.left
  if (left) return { notice: `${item.id}: ${answered ? "보낸 요청은 끝났지만" : "단계를 모두 끝냈지만"} 닫지 않았다. ${left}` }
  return { close: answered ? "보낸 요청의 답이 끝났다" : "단계를 모두 끝냈다" }
}

// 다음에 할 정리 하나와, 고치지 않고 알리기만 할 것. 하나를 쓰고 나면 부르는 쪽이 보드를 다시 읽어 다시 부른다.
// skip 은 되돌린 정리처럼 다시 하지 않을 것을 거른다. once 는 notices 가운데 한 번만 알릴 것이다. 제외 기록 때문에 합치지 않은 것은 제외를 풀 때까지 그대로다
export function nextTidy(all: TidyFacts[], skip: (plan: TidyPlan) => boolean): { plan: TidyPlan | null; notices: string[]; once: string[] } {
  const notices: string[] = []
  const once: string[] = []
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
    const clash = block ? null : ignoreClash(keep, [drop])
    const why = block ?? clash
    if (!why) plans.push(plan)
    else if (!skip(plan)) {
      const line = `${keep.item.id}, ${drop.item.id}: ${reason}. 합치지 않았다: ${why}`
      notices.push(line)
      if (clash) once.push(line)
    }
  }
  for (const [index, a] of rows.entries()) {
    for (const b of rows.slice(index + 1)) {
      if (!samePr(a, b)) continue
      const [keep, drop] = keepFirst(a, b)
      const block =
        mergeBlock(keep) ??
        mergeBlock(drop) ??
        conflict(keep.item, drop.item, ["issue", "task-ref", "task", "owner"]) ??
        unclearTask([keep.item, drop.item]) ??
        sharedMerge(keep) ??
        sharedMerge(drop) ??
        // 이슈가 있는 항목을 앞에 두므로(keepFirst), 없어질 항목에 이슈가 있으면 둘 다 있는 것이다
        (filled(drop.item.issue) ? "이슈가 연결된 항목이 둘 이상이다" : null) ??
        (filled(drop.item.checks) ? "없어질 항목에 배포 뒤 확인이 있다" : null)
      add("same-pr", keep, drop, `PR #${a.end!.pr} 의 머지만 남았다`, block)
    }
  }
  for (const request of rows.filter((facts) => facts.request?.side === "from")) {
    for (const other of rows) {
      if (other === request || !other.waits.some((wait) => wait.first && wait.words.includes(request.item.id))) continue
      const block =
        mergeBlock(request) ??
        mergeBlock(other) ??
        (request.request!.closed !== false ? "요청이 끝났거나 상태를 읽지 못했다" : null) ??
        (other.request ? "둘 다 요청 항목이다" : null) ??
        (request.request!.seed === null ? "요청 항목에 기본 단계 말고 다른 진행이 있다" : null) ??
        // 이슈 기록은 항목 id 로 찾아, 이슈가 연결된 항목의 id 를 없애면 끝난 일로 보일 수 있다
        (filled(other.item.issue) ? "기다리는 항목에 이슈가 연결됐다" : null) ??
        conflict(request.item, other.item, ["task-ref", "task", "owner"]) ??
        unclearTask([request.item, other.item]) ??
        sharedMerge(other)
      add("same-request", request, other, `${request.item.id} 의 답을 기다린다`, block)
    }
  }
  return { plan: plans.find((plan) => !skip(plan)) ?? null, notices: [...new Set(notices)], once }
}

// 묶음의 첫 항목이 남는다. request 면 요청 항목이 남고 같은 요청의 규칙으로 옮긴다
export type BundlePlan = { kind: "items" | "request"; parts: TidyFacts[] }

// 항목 하나만 보고 정하는, 묶지 않는 이유
function pickBlock(facts: TidyFacts): string | null {
  const block = mergeBlock(facts, true)
  if (block) return block
  if (facts.prs.length > 1) return MANY
  return facts.link === "unclear" ? UNCLEAR : null
}

// 요청의 답을 기다리는 단계가 있는가. id 를 그대로 적었거나, 조건에 저장소 이름과 요청 번호를 함께 적은 것이다
function waitsRequest(facts: TidyFacts, id: string): boolean {
  const [, repo, number] = /^req-(.+)-(\d+)$/.exec(id) ?? []
  return facts.waits.some(({ words }) => words.includes(id) || (repo !== undefined && words.some((word) => word.toLowerCase() === repo.toLowerCase()) && words.includes(number)))
}

// 사용자가 고른 항목들을 어떻게 합칠지. 합칠 수 없으면 이유다. name 은 이유에 보일 항목 이름을 만든다
export function planBundle(all: TidyFacts[], name: (item: Item) => string): BundlePlan | { problem: string } {
  for (const facts of all) {
    const block = pickBlock(facts)
    if (block) return { problem: `${name(facts.item)}: ${block}` }
  }
  const differ = (key: string) => new Set(all.map(({ item }) => item[key]).filter(filled)).size > 1
  if (differ("owner")) return { problem: "담당자가 서로 다르다" }
  const task = unclearTask(all.map(({ item }) => item))
  if (task) return { problem: task }
  const requests = all.filter((facts) => facts.request)
  if (requests.length) {
    const [request] = requests
    const other = all.find((facts) => facts !== request)!
    const only = "보낸 요청의 항목은 그 요청의 답을 기다리는 항목 하나와만 묶는다"
    if (requests.length > 1 || all.length !== 2 || !waitsRequest(other, request.item.id)) return { problem: `${name(request.item)}: ${only}` }
    if (request.request!.closed !== false) return { problem: `${name(request.item)}: 요청이 끝났거나 상태를 읽지 못했다` }
    if (request.request!.seed === null) return { problem: `${name(request.item)}: 요청 항목에 기본 단계 말고 다른 진행이 있다` }
    if (filled(other.item.issue)) return { problem: `${name(other.item)}: 이슈가 연결됐다` }
    if (differ("task") || differ("task-ref")) return { problem: "업무 번호가 서로 다르다" }
    const clash = ignoreClash(request, [other], name)
    if (clash) return { problem: clash }
    return { kind: "request", parts: [request, other] }
  }
  if (all.filter(({ item }) => filled(item.issue)).length > 1) return { problem: "이슈가 연결된 항목이 둘 이상이다" }
  if (new Set(all.flatMap(({ prs }) => prs.map(({ pr }) => pr))).size > 1) return { problem: "끝나지 않은 PR 이 둘 이상이다. PR 이 끝난 뒤 다시 묶는다" }
  const [first, ...rest] = all
  const keep = rest.reduce((kept, facts) => keepFirst(kept, facts)[0], first)
  const drops = all.filter((facts) => facts !== keep)
  const clash = ignoreClash(keep, drops, name)
  if (clash) return { problem: clash }
  return { kind: "items", parts: [keep, ...drops] }
}

// 묶음 제안의 재료. hints 는 제목이 달라도 이어져 보이는 항목들이다. 비슷한 작업인지는 코디네이터가 판단한다
export type Candidates = { items: TidyFacts[]; hints: { ids: string[]; reason: string }[] }

export function candidates(all: TidyFacts[], declined: (ids: string[]) => boolean): Candidates {
  const rows = all.filter((facts) => facts.item.status !== "done" && pickBlock(facts) === null)
  const plain = rows.filter((facts) => !facts.request)
  const hints: Candidates["hints"] = []
  const shown = new Set(plain)
  const joins = (group: TidyFacts[]) => !("problem" in planBundle(group, (item) => item.id))
  for (const request of rows.filter((facts) => facts.request)) {
    for (const other of plain) {
      const ids = [request.item.id, other.item.id]
      if (!joins([request, other]) || declined(ids)) continue
      hints.push({ ids, reason: "보낸 요청과 그 답을 기다리는 일이다" })
      shown.add(request)
    }
  }
  // 합칠 수 없는 묶음을 권하면 날마다 같은 거절을 되풀이한다. 전부를 한꺼번에 묶지 못하면 묶을 수 있는 짝만 권한다
  for (const pr of new Set(plain.flatMap(({ prs }) => prs.map((one) => one.pr)))) {
    const linked = plain.filter(({ prs }) => prs.some((one) => one.pr === pr))
    if (linked.length < 2) continue
    const groups = joins(linked) ? [linked] : linked.flatMap((a, index) => linked.slice(index + 1).map((b) => [a, b])).filter(joins)
    for (const group of groups) {
      const ids = group.map(({ item }) => item.id)
      if (!declined(ids)) hints.push({ ids, reason: `같은 PR #${pr} 에 연결돼 있다` })
    }
  }
  const items = rows.filter((facts) => shown.has(facts))
  return items.length < 2 || declined(items.map(({ item }) => item.id)) ? { items: [], hints: [] } : { items, hints }
}

// 되돌렸거나 사용자가 고르지 않은 id 집합 안에 드는 합치기인가. 앞서 흡수한 id 도 함께 본다
export function declinedMerge(items: Item[], ids: string[], declined: string[][]): boolean {
  const all = ids.flatMap((id) => [id, ...absorbedIds(items.find((item) => item.id === id))])
  return declined.some((set) => all.every((id) => set.includes(id)))
}

// 보드에 남은 id 가 둘보다 적은 집합은 다시 쓸 일이 없다
export function keptDeclined(items: Item[], declined: string[][]): string[][] {
  const ids = new Set(items.flatMap((item) => [item.id, ...absorbedIds(item)]))
  return declined.filter((set) => set.filter((id) => ids.has(id)).length >= 2)
}

// 합친 항목의 상태. 정할 것이 있으면 decide, 진행 중인 것이 있으면 doing 이다. 기다리는 단계 판정은 board/board-activity.ts 의 nextStatus 가 이어서 한다
export function joinedStatus(statuses: unknown[]): "decide" | "doing" | "wait" {
  return statuses.includes("decide") ? "decide" : statuses.includes("doing") ? "doing" : "wait"
}
