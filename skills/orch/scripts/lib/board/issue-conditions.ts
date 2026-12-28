// 이슈의 끝나는 조건과 머지된 PR 을 읽어 닫을 목록과 닫지 못하는 이유를 만든다(docs/features/board/board-refresh/design.md 의 「조건으로 닫기」).
// 읽기만 한다. 체크, 댓글, 닫기, 다시 열기를 하지 않는다. 확인하지 못한 것이 하나라도 있으면 닫을 이슈로 세지 않는다.
import { closeToken, hasOpenTask, issueConditions, issueKey, needsResult } from "../../core/issue-text.ts"
import { claimText, judgeClaims, parseMarker, sameSide } from "../distribution/claims.ts"
import { loadMachinePolicy } from "../distribution/multi-mac-policy.ts"
import { readComments, readOpenIssues, readPrFacts, type IssueComments, type OpenIssue, type PrFact, type Query } from "../github/condition-query.ts"
import type { RefreshBudget } from "../github/refresh-budget.ts"
import type { CanWrite } from "./issue-evidence.ts"
import { readRevertCommits, readRevertStates, type RevertState } from "./issue-reverts.ts"
import { issueLinks, type IssueLink } from "./issues.ts"

// fill 은 근거 PR 이 채운 조건이다. close 면 이 조건을 채웠을 때 닫을 이슈이고, 아니면 reasons 에 이유가 있다
export type ConditionRow = { key: string; url: string; title: string; close: boolean; fill: { text: string; pr: number }[]; reasons: string[] }
export type Conditions = {
  // 목록을 끝까지 만든 시각
  at?: number
  // 마지막 회차가 끝나지 못한 이유. rows 는 앞 회차의 것이다
  error?: string
  login?: string
  rows: ConditionRow[]
  // 읽은 PR. 고친 시각이 그대로면 다시 읽지 않는다
  facts: PrFact[]
}

export const emptyConditions = (): Conditions => ({ rows: [], facts: [] })

export type Judged = {
  issue: OpenIssue
  link: IssueLink
  prs: PrFact[]
  stateOf: (n: number) => RevertState
  // 쓰기 권한을 확인한 계정
  writers: ReadonlySet<string>
  // 이 컴퓨터가 맡았는지 보는 값. 정책을 읽지 못했으면 null 이다
  self: { login: string; mac: string } | null
  // 닫거나 채울 것이 있는 이슈만 읽는다. 없으면 닫을 이슈로 세지 않는다
  comments?: IssueComments
}

const list = (numbers: number[]) => numbers.map((n) => "#" + n).join(" ")

// 이 PR 의 표식을 쓸 수 없는 이유. 쓸 수 있으면 null 이다
function unusable(pr: PrFact, { stateOf, writers, issue }: Judged): string | null {
  const state = stateOf(pr.number)
  if (!pr.onBase) return "기본 브랜치에 머지되지 않았다"
  if (state === "undone") return "되돌려졌다"
  if (state === "unknown") return "되돌려졌는지 확인하지 못했다"
  if (pr.editedLate) return "머지한 뒤에 본문을 고쳤다"
  if (!pr.writers) return "본문을 쓰거나 고친 사람을 확인하지 못했다"
  if (pr.writers.some((login) => !writers.has(login))) return "쓰기 권한이 없는 사람이 본문을 쓰거나 고쳤다"
  if (issue.reopened && Date.parse(pr.mergedAt) <= Date.parse(issue.reopened)) return "이슈를 다시 열기 전에 머지됐다"
  return null
}

function linkReasons(link: IssueLink, boxes: number, prs: number): string[] {
  if (link.kind === "linked") return link.hold ? [link.hold] : []
  if (link.kind === "preparing") return ["이슈를 보드 항목에 붙이는 중이거나 업무 칸과 인계 기록에만 있다"]
  if (link.kind === "detached") return ["사람이 보드에서 이 이슈의 연결을 떼었다"]
  if (link.kind === "unread") return ["보드나 이슈 기록을 읽지 못했다"]
  return [...(boxes ? [] : ["체크 칸도 연결한 보드 항목도 없다"]), ...(prs ? [] : ["이슈를 가리키는 머지된 PR 이 없다"])]
}

function talkReasons({ link, comments, writers, self }: Judged): { reasons: string[]; elsewhere: boolean } {
  if (!comments) return { reasons: [], elsewhere: false }
  const reasons: string[] = []
  const claims = judgeClaims(
    comments.comments.map((c) => ({ id: c.id, login: c.login, body: c.body })),
    (login) => writers.has(login),
  )
  const mine = !claims.pending && sameSide(claims.holder, self)
  const elsewhere = !!claims.pending || (!!claims.holder && !mine)
  if (elsewhere) reasons.push(`다른 쪽이 맡았거나 넘기는 중이다(${claimText(claims)})`)
  if (mine && link.kind === "none") reasons.push("이 컴퓨터가 맡았지만 이 보드에 연결이 없다. 다른 저장소의 보드가 일하고 있을 수 있다")
  if (comments.comments.some((c) => hasOpenTask(c.body))) reasons.push("댓글에 끝나지 않은 할 일이 있다")
  const system = (c: IssueComments["comments"][number]) => writers.has(c.login) && (parseMarker(c.body) !== null || closeToken(c.body) !== null)
  const talks = comments.comments.filter((c) => !system(c) && !hasOpenTask(c.body))
  const strangers = talks.filter((c) => !writers.has(c.login)).length
  if (strangers) reasons.push(`쓰기 권한이 없는 사람의 댓글 ${strangers}건을 사람이 읽어야 한다`)
  if (talks.length > strangers) reasons.push(`더한 할 일이 있는지 읽지 않은 댓글 ${talks.length - strangers}건이 있다`)
  return { reasons, elsewhere }
}

// 이슈 하나를 판정한다. GitHub 와 파일을 읽지 않는다
export function judgeIssue(input: Judged): ConditionRow {
  const { issue, link, prs, stateOf } = input
  const key = issueKey(issue.url)!
  const { boxes, repeated, written } = issueConditions(issue.body)
  const reasons = linkReasons(link, boxes.length, prs.length)
  const notes: string[] = []
  const fill: ConditionRow["fill"] = []
  const texts = new Set(boxes.map((one) => one.text))
  // 다시 열린 이슈의 체크는 다시 연 뒤에 나온 근거가 있어야 채운 것으로 본다
  const open = boxes.filter((one) => !one.checked || issue.reopened)
  for (const pr of prs) {
    if (pr.mark.problem) notes.push(`PR #${pr.number} ${pr.mark.problem}`)
    const claimed = pr.mark.claims.find((one) => one.issue === key)?.conditions ?? []
    if (!claimed.length) continue
    const why = unusable(pr, input)
    if (why) {
      notes.push(`PR #${pr.number} 의 표식을 쓰지 않는다. ${why}`)
      continue
    }
    for (const { text, result } of claimed) {
      if (!texts.has(text)) notes.push(`PR #${pr.number} 가 적은 조건이 지금 이슈에 없다: ${text}`)
      else if (needsResult(text) && !result) notes.push(`PR #${pr.number} 에 확인한 결과가 없다: ${text}`)
      else if (!repeated.includes(text) && open.some((one) => one.text === text) && !fill.some((one) => one.text === text)) fill.push({ text, pr: pr.number })
    }
  }
  if (repeated.length) reasons.push(`같은 글의 조건이 두 번 있다: ${repeated.join(", ")}`)
  const left = open.filter((one) => !fill.some((done) => done.text === one.text))
  const stale = left.filter((one) => one.checked).length
  if (left.length > stale) reasons.push(`채우지 못한 조건 ${left.length - stale}개가 있다`)
  if (stale) reasons.push(`다시 연 뒤에 나온 근거가 없는 조건 ${stale}개가 있다`)
  if (issue.reopened && !boxes.length) reasons.push("다시 열린 이슈다. 그 뒤에 머지된 PR 과 대조해야 한다")
  if (written) reasons.push("체크 칸이 아닌 글로 적은 조건이 있어 PR 과 대조해야 한다")
  // 누가 어느 PR 로 넣은 체크인지 기록이 없다. 되돌린 PR 로 넣은 체크일 수 있다
  const undone = prs.filter((pr) => stateOf(pr.number) !== "standing").map((pr) => pr.number)
  if (undone.length && boxes.some((one) => one.checked)) reasons.push(`이미 체크한 조건의 근거가 되돌려졌을 수 있다: PR ${list(undone)}`)
  if (!input.self) reasons.push("머신 정책을 읽지 못해 맡은 쪽을 확인하지 못했다")
  else if (!input.writers.has(input.self.login)) reasons.push("이슈를 쓸 권한이 없다")
  const talk = talkReasons(input)
  reasons.push(...talk.reasons)
  return { key, url: issue.url, title: issue.title, close: !reasons.length && !!input.comments, fill: talk.elsewhere ? [] : fill, reasons: reasons.length ? [...reasons, ...notes] : [] }
}

export type ConditionInput = {
  repo: string
  slug: string
  budget: Pick<RefreshBudget, "query">
  canWrite: CanWrite
  // 앞 회차의 결과. 읽은 PR 을 이 값에 더하고 save 를 부른다
  saved: Conditions
  save: () => void
}

// 목록을 새로 만들어 saved 에 적는다. 끝까지 읽지 못하면 던지고, 앞 목록과 읽은 PR 은 남긴다
export async function readConditions({ repo, slug, budget, canWrite, saved, save }: ConditionInput): Promise<void> {
  const query: Query = (text, shape, connections) => budget.query(text, shape, connections, "conditions")
  const { login, base, issues } = await readOpenIssues(slug, saved.login, query)
  saved.login = login
  const links = issueLinks(
    repo,
    issues.map((one) => issueKey(one.url)!),
  )
  // 연결하지 않은 이슈는 머지된 PR 이 가리키는 것만 본다
  const targets = issues.filter((one) => one.prs.length || links.get(issueKey(one.url)!)!.kind === "linked")

  const stamps = new Map(targets.flatMap((one) => one.prs.map((pr) => [pr.number, pr.updatedAt])))
  const facts = new Map(saved.facts.filter((pr) => stamps.get(pr.number) === pr.updatedAt).map((pr) => [pr.number, pr]))
  const fresh = new Set<number>()
  const load = async (numbers: number[]) => {
    await readPrFacts(slug, numbers, query, (rows) => {
      for (const row of rows) {
        facts.set(row.number, row)
        fresh.add(row.number)
      }
      saved.facts = [...facts.values()]
      save()
    })
  }
  await load([...stamps.keys()].filter((n) => !facts.has(n)))

  const policy = loadMachinePolicy()
  const self = policy.ok && policy.value.self ? { login, mac: policy.value.self.id } : null
  const writers = new Set<string>()
  const allow = async (logins: (string | null)[]) => {
    for (const one of new Set(logins)) if (one && (await canWrite(one))) writers.add(one)
  }
  const talks = new Map<number, IssueComments>()
  const commits = readRevertCommits(repo, base)
  const judge = async (rows: OpenIssue[]) => {
    const stateOf = await readRevertStates(repo, slug, facts, commits, query)
    return rows.map((issue) => ({
      issue,
      row: judgeIssue({ issue, link: links.get(issueKey(issue.url)!)!, prs: issue.prs.map((pr) => facts.get(pr.number)!), stateOf, writers, self, comments: talks.get(issue.number) }),
    }))
  }
  // 표식이 있는 PR 을 쓴 사람만 권한을 확인한다
  const marked = (issue: OpenIssue) => issue.prs.map((pr) => facts.get(pr.number)!).filter((pr) => pr.mark.claims.length)
  await allow([login, ...targets.flatMap((one) => marked(one).flatMap((pr) => pr.writers ?? []))])
  let last = await judge(targets)

  // 닫거나 채울 것이 있는 이슈만 댓글을 읽는다. 그 PR 은 새로 읽는다. PR 의 고친 시각은 다른 PR 이 되돌려도 바뀌지 않을 수 있다.
  // 새로 읽은 PR 이 다른 이슈의 판정을 바꿀 수 있어, 댓글을 읽지 않은 이슈가 남지 않을 때까지 되풀이한다
  for (;;) {
    const hopeful = last.filter(({ row, issue }) => (!row.reasons.length || row.fill.length) && !talks.has(issue.number)).map(({ issue }) => issue)
    if (!hopeful.length) break
    await load([...new Set(hopeful.flatMap((one) => one.prs.map((pr) => pr.number)))].filter((n) => !fresh.has(n)))
    const numbers = hopeful.map((one) => one.number)
    for (const [n, row] of await readComments(slug, numbers, query)) talks.set(n, row)
    if (hopeful.some((one) => talks.get(one.number)!.updatedAt !== one.updatedAt)) throw new Error("읽는 동안 이슈가 바뀌었다")
    await allow(hopeful.flatMap((one) => [...talks.get(one.number)!.comments.map((c) => c.login), ...marked(one).flatMap((pr) => pr.writers ?? [])]))
    last = await judge(targets)
  }
  saved.rows = last.map(({ row }) => row).sort((a, b) => Number(b.close) - Number(a.close) || b.fill.length - a.fill.length)
  saved.facts = [...facts.values()].filter((pr) => stamps.has(pr.number))
  saved.at = Date.now()
  delete saved.error
}

// 화면과 명령에 내는 줄. 이유는 닫지 못하는 이슈에만 붙는다
export function conditionLines(found: Conditions, now: string): string[] {
  const close = found.rows.filter((one) => one.close)
  const rest = found.rows.filter((one) => !one.close)
  const filled = (row: ConditionRow) => row.fill.map((one) => `  채울 조건(PR #${one.pr}): ${one.text}`)
  return [
    `BOARD-CONDITIONS 닫을 이슈 ${close.length}, 후보 ${rest.length}, 마지막 확인 ${now}`,
    ...(found.error ? [`새 목록을 만들지 못했다: ${found.error}`] : []),
    ...close.flatMap((row) => [`닫을 이슈 ${row.url} ${row.title}`, ...filled(row)]),
    ...rest.flatMap((row) => [`후보 ${row.url} ${row.title}`, ...filled(row), ...row.reasons.map((why) => `  이유: ${why}`)]),
  ]
}
