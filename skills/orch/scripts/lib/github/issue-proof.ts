// 이슈를 닫기 직전에 근거로 쓸 사실을 새로 읽는다. 본문과 마지막 편집, 댓글, 다시 연 사건, 이 이슈를 가리키는 PR 이다.
// 묶음 조회(refresh-query.ts)는 후보를 찾는 데 쓰고, 여기서 읽은 것으로만 닫는다. 끝 페이지까지 읽지 못하면 던진다.
import type { Page } from "./refresh-budget.ts"

// 확인된 GitHub 사용자의 계정. 앱이나 지워진 계정이면 null 이다
export type Login = string | null
// body 는 그 개정의 본문 전체다. GitHub 가 diff 칸에 전체 글을 준다(2026-12-28 실측). 지워진 개정이면 null 이다
export type Edit = { at: string; editor: Login; body: string | null }
// edits 는 마지막 개정과 그 앞 개정이다
export type Doc = { url: string; id: string; number: number; body: string; created: string; edited: string | null; author: Login; edits: Edit[] }
export type Comment = { id: number; login: Login; author: string; body: string; edited: boolean }
export type IssueProof = {
  doc: Doc
  state: string
  // 마지막으로 다시 연 사건. 다시 연 적이 없으면 null 이다
  reopened: { id: string; at: string } | null
  comments: Comment[]
  // 같은 저장소의 머지된 PR
  merged: (Doc & { mergedAt: string })[]
  viewer: string
  repository: { visibility: "public" | "private" | "unknown"; owner: string; ownerType: string }
}

type Actor = { __typename: string; login: string } | null
type Body = {
  id: string
  url: string
  number: number
  body: string
  createdAt: string
  lastEditedAt: string | null
  author: Actor
  userContentEdits: { nodes: { editedAt: string; deletedAt: string | null; diff: string | null; editor: Actor }[] } | null
}
type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type PrNode = Body & { __typename: string; state: string; mergedAt: string | null; repository: { nameWithOwner: string } }
type Node = Body & {
  state: string
  updatedAt: string
  comments?: Connection<{ databaseId: number; body: string; lastEditedAt: string | null; author: Actor }>
  timelineItems?: Connection<{ __typename: string; id?: string; createdAt?: string; source?: PrNode }>
}
type Answer = { viewer: { login: string }; repository: { visibility: string; owner: { __typename: string; login: string }; issue: Node } }

const actor = "{__typename login}"
const body = `id url number body createdAt lastEditedAt author${actor} userContentEdits(first:2){nodes{editedAt deletedAt diff editor${actor}}}`
const page = "pageInfo{hasNextPage endCursor}"
const EVENTS = 50
const quote = JSON.stringify
const user = (who: Actor): Login => (who?.__typename === "User" ? who.login : null)

const readable = (node: Body) => [node.id, node.url, node.body, node.createdAt].every((v) => typeof v === "string") && !!node.userContentEdits

function doc(node: Body): Doc {
  if (!readable(node) || !node.userContentEdits) throw new Error("본문이나 편집 기록을 읽지 못했다")
  return {
    url: node.url,
    id: node.id,
    number: node.number,
    body: node.body,
    created: node.createdAt,
    edited: node.lastEditedAt,
    author: user(node.author),
    edits: node.userContentEdits.nodes.map((e) => ({ at: e.editedAt, editor: user(e.editor), body: e.deletedAt ? null : e.diff })),
  }
}

// undefined 는 아직 읽지 않음, null 은 끝까지 읽음이다
function nextCursor(connection: Connection<unknown>): string | null {
  const more: unknown = connection.pageInfo?.hasNextPage
  if (typeof more !== "boolean") throw new Error("마지막 페이지인지 확인하지 못했다")
  if (!more) return null
  if (!connection.pageInfo.endCursor) throw new Error("다음 페이지를 확인하지 못했다")
  return connection.pageInfo.endCursor
}

export async function readIssueProof(slug: string, number: number, query: (text: string, shape: string, connections: number) => Promise<Page>): Promise<IssueProof> {
  const [owner, name] = slug.split("/")
  let first: Answer | undefined
  let comments: string | null | undefined
  let events: string | null | undefined
  const proof: Pick<IssueProof, "reopened" | "comments" | "merged"> = { reopened: null, comments: [], merged: [] }
  while (comments !== null || events !== null) {
    const after = (cursor: string | undefined) => (cursor ? ",after:" + quote(cursor) : "")
    const parts = [
      comments === null ? "" : `comments(first:100${after(comments)}){${page} nodes{databaseId body lastEditedAt author${actor}}}`,
      events === null
        ? ""
        : `timelineItems(first:${EVENTS},itemTypes:[CROSS_REFERENCED_EVENT,REOPENED_EVENT]${after(events)}){${page} nodes{__typename ... on ReopenedEvent{id createdAt} ... on CrossReferencedEvent{source{__typename ... on PullRequest{state mergedAt repository{nameWithOwner} ${body}}}}}}`,
    ]
    const got = await query(
      `query{rateLimit{cost limit remaining resetAt} viewer{login} repository(owner:${quote(owner)},name:${quote(name)}){visibility owner${actor} issue(number:${number}){state updatedAt ${body} ${parts.join(" ")}}}}`,
      "proof",
      EVENTS + 4,
    )
    const data = got.data as Answer | undefined
    const issue = data?.repository?.issue
    if (got.errors?.length || !issue || !data.viewer?.login) throw new Error("이슈의 완료 근거를 읽지 못했다")
    if (first && first.repository.issue.updatedAt !== issue.updatedAt) throw new Error("근거를 읽는 동안 이슈가 바뀌었다")
    first ??= data
    if (issue.comments) {
      for (const c of issue.comments.nodes) proof.comments.push({ id: c.databaseId, login: user(c.author), author: c.author?.login ?? "", body: c.body, edited: c.lastEditedAt !== null })
      comments = nextCursor(issue.comments)
    } else if (comments !== null) throw new Error("이슈 댓글을 읽지 못했다")
    if (issue.timelineItems) {
      for (const event of issue.timelineItems.nodes) {
        if (event.__typename === "ReopenedEvent" && (!proof.reopened || Date.parse(event.createdAt!) >= Date.parse(proof.reopened.at))) proof.reopened = { id: event.id!, at: event.createdAt! }
        const pr = event.source
        if (pr?.__typename !== "PullRequest" || pr.state !== "MERGED" || !pr.mergedAt || pr.repository?.nameWithOwner.toLowerCase() !== slug.toLowerCase()) continue
        // 읽지 못한 PR 은 근거로 쓰지 않을 뿐이다. 그 PR 하나가 다른 근거까지 막지 않게 한다
        if (!readable(pr)) continue
        if (!proof.merged.some((one) => one.id === pr.id)) proof.merged.push({ ...doc(pr), mergedAt: pr.mergedAt })
      }
      events = nextCursor(issue.timelineItems)
    } else if (events !== null) throw new Error("이슈의 연결 기록을 읽지 못했다")
  }
  const { viewer, repository } = first!
  const visibility = repository.visibility?.toLowerCase()
  return {
    ...proof,
    doc: doc(repository.issue),
    state: repository.issue.state,
    viewer: viewer.login,
    repository: { visibility: visibility === "public" ? "public" : visibility ? "private" : "unknown", owner: repository.owner.login, ownerType: repository.owner.__typename },
  }
}
