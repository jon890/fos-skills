import { completedChecklist, completesIssue } from "../../core/issue-text.ts"
import type { Page } from "./refresh-budget.ts"

type Pr = { number: number; state: string; headRefName: string }
export type Snapshot = {
  // task 는 GitHub 가 아니라 업무 연결기에서 읽은 상태다
  kind: "issue" | "pr" | "branch" | "project" | "task"
  state: string
  stamp: string
  draft?: boolean
  head?: string
  prs?: Pr[]
  edited?: string | null
  checklist?: boolean
  completes?: string
  evidence?: string[]
  reopened?: string
  cursor?: string
  // 이 이슈가 들어 있는 Project 마다의 칸. 끝난 칸을 알 수 없는 Project 는 빼고, 비교할 것이 하나도 없으면 unsupported 다
  columns?: { url: string; column: string | null; done: boolean }[]
  unsupported?: boolean
}
type Card = {
  project: { url: string; closed: boolean; field: { options?: { name: string }[] } | null } | null
  fieldValueByName: { name?: string } | null
}
type Node = {
  __typename: string
  state: string
  number: number
  updatedAt: string
  headRefName: string
  isDraft: boolean
  body: string
  lastEditedAt: string | null
  mergedAt: string | null
  repository: { nameWithOwner: string }
  timelineItems: Connection<{ __typename: string; createdAt: string; source?: Node }>
}
type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null }; totalCount: number }
// project 는 이슈의 본문과 상태가 아니라 그 이슈가 놓인 Project 칸을 읽는 대상이다
export type Target = { key: string; repo: string; number?: number; branch?: string; project?: boolean; prHost?: string }
export type Read = { target: Target; previous?: Snapshot }
// 요약을 읽은 번호는 본문과 연결까지 읽는다. 브랜치는 요약과 상세가 같다
export const isDetail = ({ target, previous }: Read) => !!previous && target.branch === undefined
const pageInfo = "totalCount pageInfo{hasNextPage endCursor}"
const prFields = "number state headRefName"
const bodyFields = "body lastEditedAt"
const timeline = "itemTypes:[CROSS_REFERENCED_EVENT,REOPENED_EVENT]"
const status = 'field(name:"Status"){... on ProjectV2SingleSelectField{options{name}}}'
const cards = `projectItems(first:20,includeArchived:false){${pageInfo} nodes{project{url closed ${status}} fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}`
// GitHub 는 어느 칸이 끝난 칸인지 알려주지 않는다. 기본 이름과 한국어 이름만 끝난 칸으로 본다
const isDoneColumn = (name: string) => /^(done|완료)$/i.test(name.trim())
const quote = JSON.stringify

function field(row: Read) {
  const { target: t, previous } = row
  const detail = isDetail(row)
  const [owner, name] = t.repo.split("/")
  const after = previous?.cursor ? ",after:" + quote(previous.cursor) : ""
  const events = detail
    ? `timelineItems(first:25,${timeline}${after}){${pageInfo} nodes{__typename ... on ReopenedEvent{createdAt} ... on CrossReferencedEvent{source{... on PullRequest{number state mergedAt repository{nameWithOwner} ${bodyFields}}}}}}`
    : `timelineItems(last:1,${timeline}){${pageInfo}}`
  const value = t.project
    ? `issue(number:${t.number}){number ${cards}}`
    : t.branch !== undefined
      ? `pullRequests(first:50,headRefName:${quote(t.branch)},orderBy:{field:UPDATED_AT,direction:DESC}${after}){${pageInfo} nodes{${prFields}}}`
      : t.prHost
        ? `pullRequest(number:${t.number}){__typename ${prFields} updatedAt isDraft}`
        : `issueOrPullRequest(number:${t.number}){__typename ... on PullRequest{${prFields} updatedAt isDraft ${detail ? bodyFields + " mergedAt" : ""}} ... on Issue{number state updatedAt ${events} ${detail ? bodyFields : ""}}}`
  return `repository(owner:${quote(owner)},name:${quote(name)}){value:${value}}`
}

function next<T>(connection: Connection<T>) {
  if (!connection?.nodes || !connection.pageInfo || typeof connection.pageInfo.hasNextPage !== "boolean") throw new Error("페이지 미확인")
  if (!connection.pageInfo.hasNextPage) return undefined
  if (!connection.pageInfo.endCursor) throw new Error("커서 미확인")
  return connection.pageInfo.endCursor
}

const proof = (repo: string, pr: Node) => repo.toLowerCase() + "#" + pr.number + "@" + (pr.lastEditedAt ?? pr.mergedAt)

function explicit(pr: Node, repo: string) {
  if (pr.state !== "MERGED" || !pr.mergedAt || typeof pr.body !== "string" || (pr.lastEditedAt && Date.parse(pr.lastEditedAt) > Date.parse(pr.mergedAt))) return undefined
  return completesIssue(pr.body, repo) ?? undefined
}

function parseCards(value: unknown, number: number | undefined): Snapshot {
  const n = value as { number: number; projectItems: Connection<Card> }
  if (!n || n.number !== number) throw new Error("이슈 미확인")
  // 20개를 넘는 이슈는 다 읽지 못한 것으로 본다
  if (next(n.projectItems) || n.projectItems.nodes.some((card) => !card?.project)) throw new Error("Project 미확인")
  const open = n.projectItems.nodes.filter((card) => !card.project!.closed)
  const columns = open.flatMap((card) => {
    if (!card.project!.field?.options?.some((option) => isDoneColumn(option.name))) return []
    const column = card.fieldValueByName?.name ?? null
    return [{ url: card.project!.url, column, done: column !== null && isDoneColumn(column) }]
  })
  return { kind: "project", state: "checked", stamp: JSON.stringify(columns), columns, unsupported: open.length > 0 && !columns.length }
}

function parse(value: unknown, row: Read): Snapshot {
  if (row.target.project) return parseCards(value, row.target.number)
  const { target: t, previous } = row
  const detail = isDetail(row)
  if (t.branch !== undefined) {
    const page = value as Connection<Pr>
    const cursor = next(page)
    if (page.nodes.some((p) => !p || p.headRefName !== t.branch || !Number.isSafeInteger(p.number) || !["OPEN", "MERGED", "CLOSED"].includes(p.state))) throw new Error("브랜치 미확인")
    const prs = [...(previous?.prs ?? []), ...page.nodes]
    if (!cursor && prs.length !== page.totalCount) throw new Error("브랜치 변경")
    return { kind: "branch", state: "checked", stamp: JSON.stringify(prs), prs, cursor }
  }
  const n = value as Node
  if (!n || n.number !== t.number || !n.updatedAt || !["Issue", "PullRequest"].includes(n.__typename) || !["OPEN", "CLOSED", "MERGED"].includes(n.state)) throw new Error("상태 미확인")
  if (t.prHost && n.__typename !== "PullRequest") throw new Error("PR 미확인")
  if (n.__typename === "PullRequest") {
    if (!n.headRefName || typeof n.isDraft !== "boolean") throw new Error("PR 미확인")
    const completes = detail ? explicit(n, t.repo) : undefined
    return { kind: "pr", state: n.state, stamp: n.updatedAt, draft: n.isDraft, head: n.headRefName, completes, evidence: completes ? [proof(t.repo, n)] : undefined }
  }
  const events = n.timelineItems
  const stamp = n.updatedAt + "/" + events.totalCount
  if (!detail) return { kind: "issue", state: n.state, stamp }
  if (previous?.cursor && previous.stamp !== stamp) throw new Error("이슈 변경")
  const cursor = next(events)
  const evidence = new Set(previous?.evidence)
  let reopened = previous?.reopened
  for (const event of events.nodes) {
    if (event.__typename === "ReopenedEvent") reopened = event.createdAt
    const pr = event.source
    if (pr?.repository?.nameWithOwner.toLowerCase() === t.repo.toLowerCase() && explicit(pr, t.repo) === t.key) evidence.add(proof(t.repo, pr))
  }
  return { kind: "issue", state: n.state, stamp, edited: n.lastEditedAt, checklist: completedChecklist(n.body), evidence: [...evidence], cursor, reopened }
}

export async function readBatch(rows: Read[], query: (text: string, shape: string, connections: number) => Promise<Page>) {
  const fields = rows.map((row, i) => "r" + i + ":" + field(row))
  const shape = rows.some((row) => row.target.project) ? "project" : rows.some(isDetail) ? "detail" : "metadata"
  const page = await query("query{rateLimit{cost limit remaining resetAt} " + fields.join(" ") + "}", shape, rows.length)
  return rows.map((row, i) => {
    const key = "r" + i
    if (page.errors?.some((e) => !e.path?.length || e.path[0] === key)) return null
    try {
      return parse((page.data?.[key] as { value?: unknown })?.value, row)
    } catch {
      return null
    }
  })
}
