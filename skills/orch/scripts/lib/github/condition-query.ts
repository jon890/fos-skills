// 이슈의 끝나는 조건과 근거 PR 을 묶어 읽는다(docs/features/board/board-refresh/design.md 의 「조건으로 닫기」). 읽기만 한다.
// 판정은 lib/board/issue-conditions.ts 가 한다. 끝 페이지까지 읽지 못하면 던지거나 읽지 못했다고 적는다.
import { createHash } from "node:crypto"
import { checkTimes, conditionMark, revertedNumbers, type CheckTimes, type ConditionMark, type Revision } from "../../core/issue-text.ts"
import type { Page } from "./refresh-budget.ts"

export type Query = (text: string, shape: string, connections: number) => Promise<Page>
export type OpenIssue = {
  number: number
  url: string
  title: string
  body: string
  updatedAt: string
  // 기본 브랜치에 머지된 같은 저장소의 PR 번호와 고친 시각
  prs: { number: number; updatedAt: string }[]
  // 마지막으로 다시 연 시각
  reopened: string | null
}
// 머지된 PR 하나에서 조건 판정에 쓰는 것만 남긴 값. 본문은 저장하지 않는다
export type PrFact = {
  number: number
  // 제목과 본문의 해시. 대조의 답을 이 값에 묶는다
  rev: string
  updatedAt: string
  mergedAt: string
  // 기본 브랜치에 머지됐다
  onBase: boolean
  commit: string | null
  // 머지 뒤에 본문을 고쳤다
  editedLate: boolean
  // 본문을 쓰고 고친 계정. 앱이나 지워진 계정, 지워졌거나 20건을 넘는 편집 기록이 있으면 null 이다
  writers: string[] | null
  mark: ConditionMark
  // 이 PR 을 되돌린다고 적은, 기본 브랜치에 머지된 PR. 이 PR 을 가리키는 PR 이 많아 다 읽지 못했으면 null 이다
  revertedBy: number[] | null
}
// rev 는 마지막으로 고친 시각이고, 고친 적이 없으면 쓴 시각이다. editor 는 마지막으로 고친 계정이다. 고친 적이 없으면 null, 사람 계정인지 확인하지 못했으면 빈 문자열이다
export type IssueComment = { id: number; login: string; author: string; body: string; rev: string; editor: string | null }
// times 는 조건마다 체크가 빠지고 들어간 때다. 편집 기록이 20건을 넘거나 지워져 모르면 null 이다. history 는 본문의 최근 편집 기록이고, 읽지 못했으면 null 이다
export type IssueComments = { updatedAt: string; comments: IssueComment[]; times: CheckTimes | null; history: History | null }
// 이슈 본문의 편집 기록. 최근 20건이고 최근 것이 앞이다. body 가 null 이면 지워진 개정이다. 고친 적이 없으면 비어 있고, 처음 고치면 원래 본문도 개정으로 남는다
export type History = { total: number; edits: (Omit<Revision, "body"> & { body: string | null })[] }
// 대조할 때 메인 세션이 읽는 PR 의 글. more 는 파일이 100개를 넘어 이름을 다 넣지 못했다는 뜻이다
export type PrText = { number: number; rev: string; title: string; body: string; files: string[]; more: boolean }

export const revOf = (...parts: string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex")

type Actor = { __typename: string; login: string } | null
type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type Source = { __typename?: string; number: number; state: string; body: string; updatedAt: string; baseRefName: string; repository: { nameWithOwner: string } }
type Events = Connection<{ __typename: string; createdAt?: string; source?: Source | null }>
type Edited = { body: string; lastEditedAt: string | null; userContentEdits: { totalCount: number; nodes: { id: string; editedAt: string; deletedAt: string | null; diff: string | null }[] } | null }
type IssueNode = { number: number; url: string; title: string; body: string; updatedAt: string; viewerDidAuthor: boolean; timelineItems: Events }
type PrNode = {
  number: number
  state: string
  title: string
  body: string
  updatedAt: string
  mergedAt: string | null
  lastEditedAt: string | null
  baseRefName: string
  mergeCommit: { oid: string } | null
  author: Actor
  userContentEdits: { totalCount: number; nodes: { deletedAt: string | null; editor: Actor }[] } | null
  timelineItems: Events
}

const ISSUES = 50
const EVENTS = 50
const PRS = 30
const EDITS = 20
const TALKS = 20
const quote = JSON.stringify
const rate = "rateLimit{cost limit remaining resetAt}"
const page = "pageInfo{hasNextPage endCursor}"
const actor = "{__typename login}"
const history = `body lastEditedAt userContentEdits(first:${EDITS}){totalCount nodes{id editedAt deletedAt diff}}`

const events = (size: number, fields: string, kinds: string, after = "") =>
  `timelineItems(first:${size},itemTypes:[${kinds}]${after ? ",after:" + quote(after) : ""}){${page} nodes{__typename ... on ReopenedEvent{createdAt} ... on CrossReferencedEvent{source{__typename ... on PullRequest{number state updatedAt baseRefName repository{nameWithOwner} ${fields}}}}}}`

const linkEvents = (after: string | null = "") => events(EVENTS, "", "CROSS_REFERENCED_EVENT,REOPENED_EVENT", after ?? "")

function next(connection: Connection<unknown> | undefined): string | null {
  if (!connection?.nodes || typeof connection.pageInfo?.hasNextPage !== "boolean") throw new Error("마지막 페이지인지 확인하지 못했다")
  if (!connection.pageInfo.hasNextPage) return null
  if (!connection.pageInfo.endCursor) throw new Error("다음 페이지를 확인하지 못했다")
  return connection.pageInfo.endCursor
}

const chunks = <T>(all: T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size))

async function ask<T>(slug: string, fields: string, shape: string, connections: number, query: Query, head = ""): Promise<{ viewer?: { login: string }; repository: T }> {
  const [owner, name] = slug.split("/")
  const got = await query(`query{${rate} ${head} repository(owner:${quote(owner)},name:${quote(name)}){${fields}}}`, shape, connections)
  const data = got.data as { viewer?: { login: string }; repository?: T | null } | undefined
  if (got.errors?.length || !data?.repository) throw new Error("이슈의 조건을 읽지 못했다")
  return { viewer: data.viewer, repository: data.repository }
}

// 지금 계정이 만든 열린 이슈를 모두 읽는다. login 은 앞 회차에 읽은 계정이다. 계정으로 고르는 조회라 모르거나 바뀌었으면 먼저 확인한다
export async function readOpenIssues(slug: string, login: string | undefined, query: Query): Promise<{ login: string; base: string; issues: OpenIssue[] }> {
  type Answer = { defaultBranchRef: { name: string } | null; issues?: Connection<IssueNode> }
  let who = login
  let base = ""
  let after: string | null = null
  const issues = new Map<number, OpenIssue>()
  for (;;) {
    const list = who
      ? `issues(states:OPEN,first:${ISSUES},filterBy:{createdBy:${quote(who)}},orderBy:{field:CREATED_AT,direction:ASC}${after ? ",after:" + quote(after) : ""}){${page} nodes{number url title body updatedAt viewerDidAuthor ${linkEvents()}}}`
      : ""
    const { viewer, repository }: { viewer?: { login: string }; repository: Answer } = await ask<Answer>(slug, `defaultBranchRef{name} ${list}`, "conditions-list", ISSUES + 1, query, "viewer{login}")
    if (!viewer?.login || !repository.defaultBranchRef?.name) throw new Error("계정이나 기본 브랜치를 확인하지 못했다")
    base = repository.defaultBranchRef.name
    if (viewer.login !== who) {
      who = viewer.login
      after = null
      issues.clear()
      continue
    }
    after = next(repository.issues)
    for (const node of repository.issues!.nodes) {
      if (!node.viewerDidAuthor || typeof node.body !== "string") throw new Error("이슈의 작성자나 본문을 확인하지 못했다")
      const found = [...node.timelineItems.nodes]
      for (let cursor = next(node.timelineItems); cursor;) {
        const more: { repository: { issue: IssueNode | null } } = await ask<{ issue: IssueNode | null }>(
          slug,
          `issue(number:${node.number}){updatedAt ${linkEvents(cursor)}}`,
          "conditions-links",
          1,
          query,
        )
        if (more.repository.issue?.updatedAt !== node.updatedAt) throw new Error("읽는 동안 이슈가 바뀌었다")
        found.push(...more.repository.issue.timelineItems.nodes)
        cursor = next(more.repository.issue.timelineItems)
      }
      issues.set(node.number, { number: node.number, url: node.url, title: node.title, body: node.body, updatedAt: node.updatedAt, ...linksOf(found, slug, base) })
    }
    if (!after) return { login: who, base, issues: [...issues.values()] }
  }
}

// 이슈의 연결 기록에서 기본 브랜치에 머지된 PR 과 마지막으로 다시 연 시각을 고른다
function linksOf(events: Events["nodes"], slug: string, base: string): Pick<OpenIssue, "prs" | "reopened"> {
  const prs = new Map<number, { number: number; updatedAt: string }>()
  let reopened: string | null = null
  for (const event of events) {
    if (event.__typename === "ReopenedEvent" && event.createdAt && (!reopened || Date.parse(event.createdAt) >= Date.parse(reopened))) reopened = event.createdAt
    if (mergedHere(event.source, slug, base)) prs.set(event.source!.number, { number: event.source!.number, updatedAt: event.source!.updatedAt })
  }
  return { prs: [...prs.values()], reopened }
}

const mergedHere = (pr: Source | null | undefined, slug: string, base: string): boolean =>
  pr?.__typename === "PullRequest" && pr.state === "MERGED" && pr.baseRefName === base && pr.repository?.nameWithOwner.toLowerCase() === slug.toLowerCase()

function writersOf(pr: PrNode): string[] | null {
  const edits = pr.userContentEdits
  if (!edits || edits.totalCount > EDITS || edits.nodes.length !== edits.totalCount || edits.nodes.some((one) => one.deletedAt)) return null
  if (pr.lastEditedAt && !edits.nodes.length) return null
  const people = [pr.author, ...edits.nodes.map((one) => one.editor)]
  return people.every((one) => one?.__typename === "User") ? [...new Set(people.map((one) => one!.login))] : null
}

// PR 을 30개씩 묶어 읽는다. 묶음마다 save 를 불러, 시한이나 예산으로 끊겨도 읽은 것은 남긴다
export async function readPrFacts(slug: string, numbers: number[], query: Query, save: (facts: PrFact[]) => void = () => {}): Promise<{ base: string; facts: PrFact[] }> {
  const all: PrFact[] = []
  let base = ""
  const fields = `number state title body updatedAt mergedAt lastEditedAt baseRefName mergeCommit{oid} author${actor} userContentEdits(first:${EDITS}){totalCount nodes{deletedAt editor${actor}}} ${events(EVENTS, "body", "CROSS_REFERENCED_EVENT")}`
  for (const batch of chunks([...new Set(numbers)], PRS)) {
    const { repository } = await ask<Record<string, PrNode | null> & { defaultBranchRef: { name: string } | null }>(
      slug,
      `defaultBranchRef{name} ${batch.map((n) => `p${n}:pullRequest(number:${n}){${fields}}`).join(" ")}`,
      "conditions-prs",
      batch.length * 2,
      query,
    )
    if (!repository.defaultBranchRef?.name) throw new Error("기본 브랜치를 확인하지 못했다")
    base = repository.defaultBranchRef.name
    const facts = batch.map((n): PrFact => {
      const pr: PrNode | null = repository["p" + n]
      if (pr?.number !== n || pr.state !== "MERGED" || !pr.mergedAt || typeof pr.body !== "string" || typeof pr.title !== "string") throw new Error(`PR #${n} 을 읽지 못했다`)
      const more = next(pr.timelineItems) !== null
      const revertedBy = pr.timelineItems.nodes.flatMap(({ source }) => (mergedHere(source, slug, base) && revertedNumbers(source!.body, slug).includes(n) ? [source!.number] : []))
      return {
        number: n,
        rev: revOf(pr.title, pr.body),
        updatedAt: pr.updatedAt,
        mergedAt: pr.mergedAt,
        onBase: pr.baseRefName === base,
        commit: pr.mergeCommit?.oid ?? null,
        editedLate: !!pr.lastEditedAt && Date.parse(pr.lastEditedAt) > Date.parse(pr.mergedAt),
        writers: writersOf(pr),
        mark: conditionMark(pr.body, slug),
        revertedBy: more ? null : [...new Set(revertedBy)],
      }
    })
    all.push(...facts)
    save(facts)
  }
  return { base, facts: all }
}

// 대조할 PR 의 본문과 바뀐 파일 이름을 읽는다
export async function readPrTexts(slug: string, numbers: number[], query: Query): Promise<Map<number, PrText>> {
  type Node = { number: number; title: string; body: string; files: { totalCount: number; nodes: { path: string }[] } | null }
  const found = new Map<number, PrText>()
  for (const batch of chunks([...new Set(numbers)], PRS)) {
    const fields = batch.map((n) => `t${n}:pullRequest(number:${n}){number title body files(first:100){totalCount nodes{path}}}`)
    const { repository } = await ask<Record<string, Node | null>>(slug, fields.join(" "), "conditions-texts", batch.length, query)
    for (const n of batch) {
      const pr = repository["t" + n]
      if (pr?.number !== n || typeof pr.title !== "string" || typeof pr.body !== "string") throw new Error(`PR #${n} 의 본문을 읽지 못했다`)
      const files = (pr.files?.nodes ?? []).map((one) => one.path)
      found.set(n, { number: n, rev: revOf(pr.title, pr.body), title: pr.title, body: pr.body, files, more: !pr.files || pr.files.totalCount > files.length })
    }
  }
  return found
}

// 편집 기록을 읽지 못했으면 null 이다. 고친 적이 있는데 기록이 비었을 때도 그렇다
export function historyOf(node: Edited): History | null {
  const found = node.userContentEdits
  if (!found || typeof node.body !== "string" || (node.lastEditedAt && !found.nodes.length)) return null
  return { total: found.totalCount, edits: found.nodes.map((one) => ({ id: one.id, at: one.editedAt, body: one.deletedAt ? null : one.diff })) }
}

// 처음부터 지금까지의 개정을 모두 안다면 그 목록이다. 하나라도 모르거나 맨 앞이 지금 본문과 다르면 null 이다
export function wholeHistory(found: History | null, body: string): Revision[] | null {
  if (!found || found.edits.length !== found.total) return null
  const known = found.edits.flatMap((one) => (one.body === null ? [] : [{ ...one, body: one.body }]))
  return known.length === found.total && (!known.length || known[0].body === body) ? known : null
}

// 본문과 최근 편집 기록. 기록을 읽지 못했으면 history 가 null 이다
export type IssueBody = { body: string; history: History | null }

// restored 는 이 컴퓨터가 되살린 개정의 id 다(checkTimes)
export const editsOf = ({ body, history }: IssueBody, restored?: readonly string[]): Pick<IssueComments, "times" | "history"> => {
  const known = wholeHistory(history, body)
  return { times: known && checkTimes(known, restored), history }
}

type TalkNode = { databaseId: number; body: string; createdAt: string; lastEditedAt: string | null; author: Actor; editor: Actor }
const talkFields = (after?: string | null) => `comments(first:100${after ? ",after:" + quote(after) : ""}){${page} nodes{databaseId body createdAt lastEditedAt author${actor} editor${actor}}}`

function talkOf(c: TalkNode, number: number): IssueComment {
  // login 은 사람 계정일 때만 채운다. 앱의 댓글은 쓰기 권한을 확인할 수 없다
  const person = (who: Actor) => (who?.__typename === "User" ? who.login : "")
  const rev = c.lastEditedAt ?? c.createdAt
  if (!rev) throw new Error(`이슈 #${number} 의 댓글을 쓴 시각을 읽지 못했다`)
  return { id: c.databaseId, login: person(c.author), author: c.author?.login ?? "", body: c.body, rev, editor: c.lastEditedAt ? person(c.editor) : null }
}

// 이슈 하나를 고치기 직전에 새로 읽은 것. history 는 읽지 못했으면 null 이다
export type IssueNow = { login: string; base: string; open: boolean; authored: boolean; issue: OpenIssue; comments: IssueComments; history: History | null }

// 이슈 하나의 본문, 편집 기록, 댓글, 연결 기록을 끝까지 새로 읽는다
export async function readIssueNow(slug: string, number: number, query: Query, restored?: readonly string[]): Promise<IssueNow> {
  type Node = IssueNode & Edited & { state: string; comments?: Connection<TalkNode>; timelineItems?: Events }
  type Answer = { defaultBranchRef: { name: string } | null; issue: Node | null }
  let first: { login: string; base: string; node: Node } | undefined
  let talks: string | null | undefined
  let links: string | null | undefined
  const comments: IssueComment[] = []
  const events: Events["nodes"] = []
  while (talks !== null || links !== null) {
    const parts = [talks === null ? "" : talkFields(talks), links === null ? "" : linkEvents(links)]
    const { viewer, repository }: { viewer?: { login: string }; repository: Answer } = await ask<Answer>(
      slug,
      `defaultBranchRef{name} issue(number:${number}){state number url title updatedAt viewerDidAuthor ${history} ${parts.join(" ")}}`,
      "conditions-now",
      3,
      query,
      "viewer{login}",
    )
    const node = repository.issue
    if (!viewer?.login || !repository.defaultBranchRef?.name || !node || typeof node.body !== "string") throw new Error(`이슈 #${number} 을 새로 읽지 못했다`)
    if (first && (first.node.updatedAt !== node.updatedAt || first.node.body !== node.body)) throw new Error("읽는 동안 이슈가 바뀌었다")
    first ??= { login: viewer.login, base: repository.defaultBranchRef.name, node }
    if (talks !== null) {
      talks = next(node.comments)
      comments.push(...node.comments!.nodes.map((one) => talkOf(one, number)))
    }
    if (links !== null) {
      links = next(node.timelineItems)
      events.push(...node.timelineItems!.nodes)
    }
  }
  const { login, base, node } = first!
  return {
    login,
    base,
    open: node.state === "OPEN",
    authored: node.viewerDidAuthor === true,
    issue: { number, url: node.url, title: node.title, body: node.body, updatedAt: node.updatedAt, ...linksOf(events, slug, base) },
    comments: { updatedAt: node.updatedAt, comments, ...editsOf({ body: node.body, history: historyOf(node) }, restored) },
    history: historyOf(node),
  }
}

// readIssueBody 가 보내는 조회
export const BODY_READ = { shape: "conditions-body", connections: 1 }

// 본문을 보낸 뒤 덮은 글이 있는지 볼 때 쓴다
export async function readIssueBody(slug: string, number: number, query: Query): Promise<IssueBody> {
  const { repository } = await ask<{ issue: Edited | null }>(slug, `issue(number:${number}){${history}}`, BODY_READ.shape, BODY_READ.connections, query)
  if (typeof repository.issue?.body !== "string") throw new Error(`이슈 #${number} 의 본문을 읽지 못했다`)
  return { body: repository.issue.body, history: historyOf(repository.issue) }
}

// 이슈마다 댓글을 끝까지 읽고, 본문의 편집 기록에서 체크가 바뀐 때를 읽는다
export async function readComments(slug: string, numbers: number[], query: Query, restored?: readonly string[]): Promise<Map<number, IssueComments>> {
  type Node = Partial<Edited> & { updatedAt: string; comments: Connection<TalkNode> }
  const found = new Map<number, IssueComments>()
  const cursors = new Map<number, string | null>(numbers.map((n) => [n, null]))
  while (cursors.size) {
    const batch = [...cursors].slice(0, TALKS)
    const fields = batch.map(([n, after]) => `i${n}:issue(number:${n}){updatedAt ${after ? "" : history} ${talkFields(after)}}`)
    const { repository } = await ask<Record<string, Node | null>>(slug, fields.join(" "), "conditions-comments", batch.length * 2, query)
    for (const [n] of batch) {
      const issue = repository["i" + n]
      if (!issue) throw new Error(`이슈 #${n} 의 댓글을 읽지 못했다`)
      const row = found.get(n) ?? { updatedAt: issue.updatedAt, comments: [], ...editsOf({ body: issue.body ?? "", history: historyOf(issue as Edited) }, restored) }
      if (row.updatedAt !== issue.updatedAt) throw new Error("읽는 동안 이슈가 바뀌었다")
      row.comments.push(...issue.comments.nodes.map((one) => talkOf(one, n)))
      found.set(n, row)
      const cursor = next(issue.comments)
      if (cursor) cursors.set(n, cursor)
      else cursors.delete(n)
    }
  }
  return found
}
