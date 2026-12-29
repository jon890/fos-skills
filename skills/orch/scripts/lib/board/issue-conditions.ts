// 이슈의 끝나는 조건과 머지된 PR 을 읽어 닫을 목록과 닫지 못하는 이유를 만든다(docs/features/board/board-refresh/design.md 의 「조건으로 닫기」).
// 읽기만 한다. 체크는 lib/board/issue-check.ts 가 넣는다. 확인하지 못한 것이 하나라도 있으면 닫을 이슈로 세지 않는다.
import { checkOwner, closeToken, hasOpenTask, issueConditions, issueKey, needsResult, type Condition } from "../../core/issue-text.ts"
import { claimText, formalClaims, judgeClaims, parseMarker, sameSide } from "../distribution/claims.ts"
import { loadMachinePolicy } from "../distribution/multi-mac-policy.ts"
import {
  editsOf,
  readComments,
  readIssueNow,
  readOpenIssues,
  readPrFacts,
  readPrTexts,
  revOf,
  type IssueBody,
  type IssueComment,
  type IssueComments,
  type IssueNow,
  type OpenIssue,
  type PrFact,
  type Query,
} from "../github/condition-query.ts"
import type { RefreshBudget } from "../github/refresh-budget.ts"
import type { Mark } from "./issue-check.schema.ts"
import type { CanWrite } from "./issue-evidence.ts"
import { BATCH, isStuck, emptyAnswers, weight, WRITTEN } from "./issue-compare.ts"
import type { Asked, Compare, IssueAnswers, Talk, Unit } from "./issue-compare.schema.ts"
import { readRevertCommits, readRevertStates, type RevertState } from "./issue-reverts.ts"
import { issueLinks, type IssueLink } from "./issues.ts"

// fill 은 근거 PR 이 채운 조건이다. close 면 이 조건을 채웠을 때 닫을 이슈이고, 아니면 reasons 에 이유가 있다
// other 는 이 이슈를 정식으로 맡은 다른 인스턴스와, 그쪽이 체크할 조건이다
// with 는 이슈 단위로 답했을 때 함께 근거가 된 나머지 PR 이다. written 은 체크 칸 없이 글로 적은 조건을 채운 PR 이고, 묻지 않았거나 채우지 못했으면 없다
export type ConditionRow = {
  key: string
  url: string
  title: string
  close: boolean
  fill: { text: string; pr: number; with?: number[] }[]
  written?: number[]
  reasons: string[]
  other?: { mac: string; texts: string[] }
}
export type Conditions = {
  // 처음 읽은 쌍만 기다린다. 새로 생긴 쌍은 다음 목록을 막지 않는다
  initial?: string[]
  first?: { id: string; omitted: string[] }
  // 목록을 끝까지 만든 시각
  at?: number
  // 마지막 회차가 끝나지 못한 이유. rows 는 앞 회차의 것이다
  error?: string
  login?: string
  // 목록은 만들었지만 메인 세션에 보낼 대조 자료를 만들거나 알리지 못한 이유
  compareError?: string
  rows: ConditionRow[]
  // 체크하려다 못 한 이슈마다 마지막으로 시도한 시각과 이유
  tried?: Record<string, { at: number; hold: string }>
  // 읽은 PR. 고친 시각이 그대로면 다시 읽지 않는다
  facts: PrFact[]
}

export const emptyConditions = (): Conditions => ({ rows: [], facts: [] })

// 이 컴퓨터가 넣은 체크. 열쇠는 조건의 글이고 edit 은 체크를 넣은 개정의 id 다
export type Known = ReadonlyMap<string, { id: string; prs: number[]; edit?: string }>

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
  // 메인 세션이 대조한 답
  answers?: IssueAnswers
  known?: Known
}

const list = (numbers: number[]) => numbers.map((n) => "#" + n).join(" ")

// 이 PR 을 근거로 쓸 수 없는 이유. 쓸 수 있으면 null 이다. 표식과 대조의 답에 함께 쓴다
function unusable(pr: PrFact, { stateOf, writers, issue }: Judged): string | null {
  const state = stateOf(pr.number)
  if (!pr.onBase) return "기본 브랜치에 머지되지 않았다"
  if (state === "undone") return "되돌려졌다"
  if (state === "unknown") return "되돌려졌는지 확인하지 못했다"
  if (!pr.writers) return "본문을 쓰거나 고친 사람을 확인하지 못했다"
  if (pr.writers.some((login) => !writers.has(login))) return "쓰기 권한이 없는 사람이 본문을 쓰거나 고쳤다"
  if (issue.reopened && Date.parse(pr.mergedAt) <= Date.parse(issue.reopened)) return "이슈를 다시 열기 전에 머지됐다"
  return null
}

// 이 조건을 이 PR 로 채울 수 없는 이유. 체크를 뺀 때보다 뒤에 머지된 PR 만 다시 채운다. 편집 기록을 아직 읽지 않았으면 묻지 않는다
function staleFor(pr: PrFact, { comments }: Judged, text: string): string | null {
  if (!comments || text === WRITTEN) return null
  if (!comments.times) return "체크를 뺀 때를 알 수 없다"
  const removed = comments.times.get(text)?.removed
  return removed && Date.parse(pr.mergedAt) <= Date.parse(removed) ? "체크를 뺀 뒤에 머지된 PR 이 아니다" : null
}

// 근거가 있어야 채운 것으로 보는 체크 칸. 다시 열린 이슈는 남아 있는 체크도 본다. 다시 연 뒤에 뺐다가 넣은 체크는 채운 것이다
function openBoxes({ issue, comments }: Judged, boxes: Condition[]): Condition[] {
  const again = (text: string) => {
    const added = comments?.times?.get(text)?.added
    return !!added && Date.parse(added) > Date.parse(issue.reopened!)
  }
  return boxes.filter((one) => !one.checked || (issue.reopened && !again(one.text)))
}

function linkReasons(link: IssueLink, boxes: number, prs: number): string[] {
  if (link.kind === "linked") return link.hold ? [link.hold] : []
  if (link.kind === "preparing") return ["이슈를 보드 항목에 붙이는 중이거나 업무 칸과 인계 기록에만 있다"]
  if (link.kind === "detached") return ["사람이 보드에서 이 이슈의 연결을 떼었다"]
  if (link.kind === "unread") return ["보드나 이슈 기록을 읽지 못했다"]
  return [...(boxes ? [] : ["체크 칸도 연결한 보드 항목도 없다"]), ...(prs ? [] : ["이슈를 가리키는 머지된 PR 이 없다"])]
}

const known = (c: IssueComment, writers: ReadonlySet<string>) => writers.has(c.login) && (c.editor === null || writers.has(c.editor))

// unread 는 메인이 아직 읽지 않은 댓글이고, 쓰기 권한이 있는 사람이 쓰고 고친 것만 든다
function talkReasons({ link, comments, writers, self, answers }: Judged): { reasons: string[]; elsewhere: boolean; unread: IssueComment[]; other?: string } {
  if (!comments) return { reasons: [], elsewhere: false, unread: [] }
  const reasons: string[] = []
  const judged = judgeClaims(
    comments.comments.map((c) => ({ id: c.id, login: c.login, body: c.body })),
    (login) => writers.has(login),
  )
  const claims = self ? formalClaims(judged, self) : judged
  const mine = !claims.pending && sameSide(claims.holder, self)
  const elsewhere = !!claims.pending || (!!claims.holder && !mine)
  if (elsewhere) reasons.push(`다른 쪽이 맡았거나 넘기는 중이다(${claimText(claims)})`)
  if (mine && link.kind === "none") reasons.push("이 컴퓨터가 맡았지만 이 보드에 연결이 없다. 다른 저장소의 보드가 일하고 있을 수 있다")
  if (comments.comments.some((c) => hasOpenTask(c.body))) reasons.push("댓글에 끝나지 않은 할 일이 있다")
  const system = (c: IssueComments["comments"][number]) => writers.has(c.login) && (parseMarker(c.body) !== null || closeToken(c.body) !== null)
  const talks = comments.comments.filter((c) => !system(c) && !hasOpenTask(c.body))
  const strangers = talks.filter((c) => !known(c, writers)).length
  const answered = (c: IssueComment) => (answers?.comments[c.id]?.rev === c.rev ? answers.comments[c.id] : null)
  const unread = talks.filter((c) => known(c, writers) && !answered(c))
  const todo = talks.filter((c) => known(c, writers) && answered(c)?.todo).length
  if (strangers) reasons.push(`쓰기 권한이 없는 사람의 댓글 ${strangers}건을 사람이 읽어야 한다`)
  if (todo) reasons.push(`댓글에 더한 할 일이 있다고 답했다: ${todo}건`)
  if (unread.length) reasons.push(`더한 할 일이 있는지 읽지 않은 댓글 ${unread.length}건이 있다`)
  // 짧은 맡음은 그쪽이 지금 고치는 중이라 알리지 않는다
  return { reasons, elsewhere, unread, ...(claims.holder && !mine && !claims.pending && !claims.short ? { other: claims.holder.mac } : {}) }
}

// 체크 표시를 뺀 이슈 본문의 해시. 체크만 바뀐 이슈는 다시 대조하지 않는다
const issueRev = (body: string) => revOf(body.replaceAll("\r\n", "\n").replace(/\[[xX]\]/g, "[ ]"))

// 대조해서 채울 수 있는 조건. 체크 칸마다 하나이고, 글로 적은 조건은 하나로 묶는다. 같은 글이 두 번 있으면 묻지 않는다
function askable(input: Judged): Asked[] {
  const { issue, link } = input
  const { boxes, repeated, written } = issueConditions(issue.body)
  const asked: Asked[] = openBoxes(input, boxes)
    .filter((one) => !repeated.includes(one.text))
    .map(({ text, detail }) => ({ text, key: detail ? `${text}\n${revOf(detail)}` : text, needsResult: needsResult(`${text}\n${detail ?? ""}`) }))
  // 체크 칸도 연결 항목도 없는 이슈는 채워도 닫지 않으므로 묻지 않는다
  const whole = written || (!!issue.reopened && !boxes.length)
  if (whole && (boxes.length || link.kind === "linked")) asked.push({ text: WRITTEN, key: `${WRITTEN}\n${issueRev(issue.body)}`, needsResult: needsResult(issue.body) })
  return asked
}

// 대조의 답으로 이 조건을 채운 PR. 답한 뒤 PR 이 바뀌었거나 근거로 쓸 수 없게 됐으면 답을 버린다
function answeredBy(input: Judged, { key, text }: Asked): { pr: number; with?: number[] } | null {
  const { answers, prs } = input
  if (!answers) return null
  const live = (n: number, rev: string) => {
    const pr = prs.find((one) => one.number === n)
    return !!pr && pr.rev === rev && !unusable(pr, input) && !staleFor(pr, input, text)
  }
  for (const pr of prs) {
    const saved = answers.prs[pr.number]
    if (saved?.conditions[key]?.verdict === "채움" && live(pr.number, saved.rev)) return { pr: pr.number }
  }
  const whole = answers.whole[key]
  const all = Object.entries(whole?.prs ?? {}).map(([n, rev]) => ({ n: Number(n), rev }))
  if (whole?.verdict !== "채움" || whole.pr === undefined || !all.length || !all.every(({ n, rev }) => live(n, rev))) return null
  const rest = all.map(({ n }) => n).filter((n) => n !== whole.pr)
  return { pr: whole.pr, ...(rest.length ? { with: rest } : {}) }
}

type Need = { id: string; whole: boolean; conditions: Asked[]; prs: PrFact[] }

// 아직 대조하지 않은 이슈와 PR 의 쌍. denied 는 쓰기 권한이 없다고 확인한 계정이다. 확인하지 않은 계정의 PR 도 내므로 자료로 만들기 전에 확인한다
function needsOf(input: Judged, denied: ReadonlySet<string>): Need[] {
  const { issue, link, prs, answers } = input
  // 다른 쪽이 맡은 이슈는 그쪽이 대조한다
  if (link.kind === "unread" || talkReasons(input).elsewhere) return []
  const { row } = judgeIssue(input)
  const left = askable(input).filter((one) => (one.text === WRITTEN ? !row.written : !row.fill.some((done) => done.text === one.text)))
  const maybe = new Set([...input.writers, ...prs.flatMap((pr) => pr.writers ?? []).filter((login) => !denied.has(login))])
  const usable = prs.filter((pr) => !unusable(pr, { ...input, writers: maybe })).sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt))
  const answer = (pr: PrFact, key: string) => (answers?.prs[pr.number]?.rev === pr.rev ? answers.prs[pr.number].conditions[key] : undefined)
  const pairs = usable.flatMap((pr): Need[] => {
    const conditions = left.filter((one) => !answer(pr, one.key) && !staleFor(pr, input, one.text))
    return conditions.length ? [{ id: `${issue.number}-${pr.number}`, whole: false, conditions, prs: [pr] }] : []
  })
  if (pairs.length || link.kind !== "linked" || link.hold !== null) return pairs
  // 보드 작업이 모두 끝났는데 조건이 남았다. 일부나 모름으로 답한 PR 을 모아 한 번만 더 묻는다
  const again = left.flatMap((asked) => {
    const some = usable.filter((pr) => ["일부", "모름"].includes(answer(pr, asked.key)?.verdict ?? "") && !staleFor(pr, input, asked.text)).slice(0, BATCH)
    const before = answers?.whole[asked.key]?.prs ?? {}
    return some.some((pr) => before[pr.number] !== pr.rev) ? [{ asked, some }] : []
  })
  if (!again.length) return []
  // 조건마다 PR 이 달라도 한 자료에 모은다. 자리가 넘치면 그 조건은 다음에 묻는다
  const joined: PrFact[] = []
  const conditions = again.flatMap(({ asked, some }) => {
    const more = some.filter((pr) => !joined.includes(pr))
    if (joined.length + more.length > BATCH) return []
    joined.push(...more)
    return [asked]
  })
  return [{ id: `${issue.number}-all`, whole: true, conditions, prs: joined }]
}

// 이슈 하나를 판정한다. GitHub 와 파일을 읽지 않는다
// onlyTalk 는 읽지 않은 댓글만 남기고 닫을 수 있는 이슈인지다
function judgeIssue(input: Judged): { row: ConditionRow; onlyTalk: boolean } {
  const { issue, link, prs, stateOf } = input
  const key = issueKey(issue.url)!
  const { boxes, repeated, written } = issueConditions(issue.body)
  const reasons = linkReasons(link, boxes.length, prs.length)
  const notes: string[] = []
  const fill: ConditionRow["fill"] = []
  // 운영에서 확인하라는 말은 조건 아래의 설명에만 있을 수 있다
  const texts = new Map(boxes.map((one) => [one.text, `${one.text}\n${one.detail ?? ""}`]))
  // 다시 열린 이슈의 체크는 다시 연 뒤에 나온 근거가 있어야 채운 것으로 본다
  const open = openBoxes(input, boxes)
  for (const pr of prs) {
    if (pr.mark.problem) notes.push(`PR #${pr.number} ${pr.mark.problem}`)
    const claimed = pr.mark.claims.find((one) => one.issue === key)?.conditions ?? []
    if (!claimed.length) continue
    const why = unusable(pr, input) ?? (pr.editedLate ? "머지한 뒤에 본문을 고쳤다" : null)
    if (why) {
      notes.push(`PR #${pr.number} 의 표식을 쓰지 않는다. ${why}`)
      continue
    }
    for (const { text, result } of claimed) {
      if (!texts.has(text)) notes.push(`PR #${pr.number} 가 적은 조건이 지금 이슈에 없다: ${text}`)
      else if (needsResult(texts.get(text)!) && !result) notes.push(`PR #${pr.number} 에 확인한 결과가 없다: ${text}`)
      else if (!repeated.includes(text) && open.some((one) => one.text === text) && !fill.some((one) => one.text === text)) {
        const stale = staleFor(pr, input, text)
        if (stale) notes.push(`PR #${pr.number} 의 표식을 쓰지 않는다. ${stale}: ${text}`)
        else fill.push({ text, pr: pr.number })
      }
    }
  }
  const asked = askable(input)
  const compared = (text: string) => {
    const one = asked.find((row) => row.text === text)
    return one ? answeredBy(input, one) : null
  }
  for (const { text } of asked) {
    const by = text === WRITTEN || fill.some((one) => one.text === text) ? null : compared(text)
    if (by) fill.push({ text, ...by })
  }
  const whole = compared(WRITTEN)
  const prose = whole ? [whole.pr, ...(whole.with ?? [])] : undefined
  if (repeated.length) reasons.push(`같은 글의 조건이 두 번 있다: ${repeated.join(", ")}`)
  const left = open.filter((one) => !fill.some((done) => done.text === one.text))
  const stale = left.filter((one) => one.checked).length
  if (open.length && input.comments && !input.comments.times) reasons.push("이슈의 편집 기록이 20건을 넘거나 지워져, 체크를 뺀 때를 모르는 조건을 저절로 채우지 않는다")
  if (left.length > stale) reasons.push(`채우지 못한 조건 ${left.length - stale}개가 있다`)
  if (stale) reasons.push(`다시 연 뒤에 나온 근거가 없는 조건 ${stale}개가 있다`)
  if (issue.reopened && !boxes.length && !prose) reasons.push("다시 열린 이슈다. 그 뒤에 머지된 PR 과 대조해야 한다")
  if (written && !prose) reasons.push("체크 칸이 아닌 글로 적은 조건이 있어 PR 과 대조해야 한다")
  // 이 컴퓨터가 넣은 체크는 기록의 근거 PR 을 본다. 넣은 뒤에 빠졌다가 다시 들어간 체크는 다른 사람의 것이라 기록을 쓰지 않는다.
  // 편집 기록을 아직 읽지 않았으면 우리 것으로 본다. 닫을 이슈와 근거가 되돌려진 이슈는 읽은 뒤 다시 판정한다
  const mine = (text: string) => {
    const one = input.known?.get(text)
    return one && { ...one, owner: input.comments ? checkOwner(input.comments.history?.edits ?? [], one.edit, text) : ("ours" as const) }
  }
  const ticked = boxes.filter((one) => one.checked).map(({ text }) => ({ text, by: mine(text) }))
  for (const { text, by } of ticked) {
    const fallen = by && by.owner !== "gone" ? by.prs.filter((n) => stateOf(n) !== "standing") : []
    const how = by?.owner === "ours" ? `orch board conditions undo ${by.id} 로 체크를 뺀다` : "편집 기록에서 누가 넣은 체크인지 확인한다"
    if (fallen.length) reasons.push(`체크한 조건의 근거가 되돌려졌을 수 있다(PR ${list(fallen)}): ${text}. ${how}`)
  }
  // 우리 것으로 확인한 체크가 아니면 누가 어느 PR 로 넣었는지 모른다. 다른 컴퓨터가 되돌린 PR 로 넣은 체크일 수 있다
  const undone = prs.filter((pr) => stateOf(pr.number) !== "standing").map((pr) => pr.number)
  if (undone.length && ticked.some(({ by }) => by?.owner !== "ours")) reasons.push(`이미 체크한 조건의 근거가 되돌려졌을 수 있다: PR ${list(undone)}`)
  if (!input.self) reasons.push("머신 정책을 읽지 못해 맡은 쪽을 확인하지 못했다")
  else if (!input.writers.has(input.self.login)) reasons.push("이슈를 쓸 권한이 없다")
  const talk = talkReasons(input)
  reasons.push(...talk.reasons)
  const row: ConditionRow = {
    key,
    url: issue.url,
    title: issue.title,
    close: !reasons.length && !!input.comments,
    fill: talk.elsewhere ? [] : fill,
    ...(prose && !talk.elsewhere ? { written: prose } : {}),
    reasons: reasons.length ? [...reasons, ...notes] : [],
    ...(talk.other && fill.length ? { other: { mac: talk.other, texts: fill.map((one) => one.text) } } : {}),
  }
  return { row, onlyTalk: talk.unread.length > 0 && reasons.length === 1 }
}

// 지금 체크를 넣을 조건. 판정이 채웠다고 본 것 가운데 체크가 비어 있는 칸이다. 보드나 맡은 쪽을 확인하지 못했거나 쓸 권한이 없으면 없다
function marksOf(input: Judged, row: ConditionRow): Mark[] {
  if (!input.comments || input.link.kind === "unread" || !input.self || !input.writers.has(input.self.login)) return []
  const { boxes, repeated } = issueConditions(input.issue.body)
  return row.fill.flatMap(({ text, pr, with: rest = [] }) => {
    const box = boxes.find((one) => one.text === text && !one.checked)
    return box && !repeated.includes(text) ? [{ text, ...(box.detail === undefined ? {} : { detail: box.detail }), prs: [pr, ...rest] }] : []
  })
}

// 이슈 하나를 새로 읽어 판정한 결과
export type Fresh = { now: IssueNow; marks: Mark[]; row?: ConditionRow; evidence?: Mark[]; proof?: string }

export type ConditionInput = {
  repo: string
  slug: string
  budget: Pick<RefreshBudget, "query">
  canWrite: CanWrite
  // 앞 회차의 결과. 읽은 PR 을 이 값에 더하고 save 를 부른다
  saved: Conditions
  save: () => void
  // 메인 세션이 대조한 답
  answers: Compare["answers"]
  // 이 컴퓨터가 이슈마다 넣은 체크
  known?: (key: string) => Known
  // 이 컴퓨터가 되살린 개정의 id. 체크를 넣는 사이에 늘 수 있다
  restored?: readonly string[]
  // 이슈와 PR 을 읽고 판정하기 전에 부른다. 자료를 만든 뒤 바뀐 것의 답을 answers 에서 뺄 때 쓴다
  settle?: (changed: (unit: Unit) => string | null) => void
}

// 목록을 만들며 읽은 것으로 대조할 자료를 고른다
export type Comparison = {
  // 아직 대조하지 않은 쌍과 댓글 자료의 id 목록
  outstanding: () => string[]
  // 아직 대조하지 않은 PR 과 이슈의 쌍 수
  pairs: number
  // 지금도 물을 것만 남긴다. 이슈나 PR 이 바뀐 자료는 버리고 다음에 새로 고른다
  keep: (units: Unit[]) => Unit[]
  // units 에 더할 자료를 room 자리까지 새로 만든다. 본문과 댓글을 읽는다
  pick: (units: Unit[], room: number, round: string) => Promise<Unit[]>
  // 체크를 넣을 조건이 있는 이슈의 열쇠
  ready: () => string[]
  // 이슈 하나와 근거 PR 을 새로 읽어 다시 판정한다
  judge: (key: string, final?: boolean) => Promise<Fresh>
  // 새로 읽은 이슈로 목록의 줄을 고친다. after 는 고친 뒤에 읽은 본문이고, 없으면 읽은 그대로다
  update: (fresh: Fresh, after: IssueBody | undefined, known: Known) => void
}

// 목록을 새로 만들어 saved 에 적는다. 끝까지 읽지 못하면 던지고, 앞 목록과 읽은 PR 은 남긴다
export async function readConditions({ repo, slug, budget, canWrite, saved, save, answers, settle, known, restored }: ConditionInput): Promise<Comparison> {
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
  const facts = new Map(saved.facts.filter((pr) => stamps.get(pr.number) === pr.updatedAt && typeof pr.rev === "string").map((pr) => [pr.number, pr]))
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

  const byKey = new Map(targets.map((one) => [issueKey(one.url)!, one]))
  const changed = (unit: Unit): string | null => {
    const issue = byKey.get(unit.issue)
    if (!issue) return "이슈가 닫혔거나 이제 대상이 아니다"
    if (issueRev(issue.body) !== unit.rev) return "자료를 만든 뒤 이슈 본문이 바뀌었다"
    const pr = unit.prs.find((one) => !issue.prs.some((row) => row.number === one.number) || facts.get(one.number)?.rev !== one.rev)
    return pr ? `자료를 만든 뒤 PR #${pr.number} 이 바뀌었다` : null
  }
  settle?.(changed)
  const open = new Set(issues.map((one) => issueKey(one.url)!))
  for (const key of Object.keys(answers)) if (!open.has(key)) delete answers[key]

  const policy = loadMachinePolicy()
  const self = policy.ok && policy.value.self ? { login, mac: policy.value.self.id } : null
  const writers = new Set<string>()
  const denied = new Set<string>()
  const allow = async (logins: (string | null)[]) => {
    for (const one of new Set(logins)) if (one && !writers.has(one) && !denied.has(one)) ((await canWrite(one)) ? writers : denied).add(one)
  }
  const talks = new Map<number, IssueComments>()
  let commits = readRevertCommits(repo, base)
  let stateOf: Judged["stateOf"] = () => "unknown"
  const checked = new Map<string, Known>()
  const inputOf = (issue: OpenIssue): Judged => {
    const key = issueKey(issue.url)!
    if (known && !checked.has(key)) checked.set(key, known(key))
    return {
      issue,
      link: links.get(key)!,
      prs: issue.prs.map((pr) => facts.get(pr.number)!),
      stateOf,
      writers,
      self,
      comments: talks.get(issue.number),
      answers: answers[key],
      known: checked.get(key),
    }
  }
  const judge = async (rows: OpenIssue[]) => {
    stateOf = await readRevertStates(repo, slug, facts, commits, query)
    return rows.map((issue) => ({ issue, ...judgeIssue(inputOf(issue)) }))
  }
  // 표식이 있거나 대조한 PR 을 쓴 사람만 권한을 확인한다
  const marked = (issue: OpenIssue) => {
    const { prs, whole } = answers[issueKey(issue.url)!] ?? emptyAnswers()
    const compared = new Set([...Object.keys(prs), ...Object.values(whole).flatMap((one) => Object.keys(one.prs))].map(Number))
    return issue.prs.map((pr) => facts.get(pr.number)!).filter((pr) => pr.mark.claims.length || compared.has(pr.number))
  }
  await allow([login, ...targets.flatMap((one) => marked(one).flatMap((pr) => pr.writers ?? []))])
  const talkers = (issue: OpenIssue) => talks.get(issue.number)!.comments.flatMap((c) => [c.login, c.editor])
  let last = await judge(targets)

  // 이 컴퓨터가 넣은 체크의 근거가 되돌려졌는가. 그 체크가 아직 우리 것인지 편집 기록을 읽어야 안다
  const fallen = (issue: OpenIssue) => [...(inputOf(issue).known?.values() ?? [])].some(({ prs }) => prs.some((n) => stateOf(n) !== "standing"))

  // 닫거나 채울 것이 있는 이슈와 근거가 되돌려진 이슈만 댓글을 읽는다. 그 PR 은 새로 읽는다. PR 의 고친 시각은 다른 PR 이 되돌려도 바뀌지 않을 수 있다.
  // 새로 읽은 PR 이 다른 이슈의 판정을 바꿀 수 있어, 댓글을 읽지 않은 이슈가 남지 않을 때까지 되풀이한다
  for (;;) {
    const hopeful = last.filter(({ row, issue }) => (!row.reasons.length || row.fill.length || row.written || issue.reopened || fallen(issue)) && !talks.has(issue.number)).map(({ issue }) => issue)
    if (!hopeful.length) break
    await load([...new Set(hopeful.flatMap((one) => one.prs.map((pr) => pr.number)))].filter((n) => !fresh.has(n)))
    const numbers = hopeful.map((one) => one.number)
    for (const [n, row] of await readComments(slug, numbers, query, restored)) talks.set(n, row)
    if (hopeful.some((one) => talks.get(one.number)!.updatedAt !== one.updatedAt)) throw new Error("읽는 동안 이슈가 바뀌었다")
    await allow(hopeful.flatMap((one) => [...talkers(one), ...marked(one).flatMap((pr) => pr.writers ?? [])]))
    last = await judge(targets)
  }
  const relist = () => (saved.rows = last.map(({ row }) => row).sort((a, b) => Number(b.close) - Number(a.close) || b.fill.length - a.fill.length))
  relist()
  saved.facts = [...facts.values()].filter((pr) => stamps.has(pr.number))
  saved.at = Date.now()
  delete saved.error

  const unreadOf = (issue: OpenIssue): Talk[] => talkReasons(inputOf(issue)).unread.map(({ id, login, rev, body }) => ({ id, login, rev, body }))
  const keep = (units: Unit[]): Unit[] =>
    units.flatMap((unit) => {
      if (changed(unit)) return []
      const issue = byKey.get(unit.issue)!
      const need = needsOf(inputOf(issue), denied).find((one) => one.id === unit.id)
      // 이슈 단위의 자료는 모은 PR 이 달라졌으면 새로 만든다
      const same = need && (!unit.whole || need.prs.every((pr) => unit.prs.some((one) => one.number === pr.number)))
      const conditions = same ? unit.conditions.filter((one) => need.conditions.some((row) => row.key === one.key)) : []
      const unread = talks.has(issue.number) ? unreadOf(issue) : null
      const comments = unit.comments.filter((one) => !unread || unread.some((row) => row.id === one.id && row.rev === one.rev))
      return conditions.length || comments.length ? [{ ...unit, conditions, comments }] : []
    })

  const pick = async (units: Unit[], room: number, round: string): Promise<Unit[]> => {
    // 보드 작업이 끝난 이슈, 연결이 없는 이슈, 진행 중인 이슈의 차례다
    const order = ({ issue }: { issue: OpenIssue }) => {
      const link = links.get(issueKey(issue.url)!)!
      return link.kind === "linked" && link.hold === null ? 0 : link.kind === "none" ? 1 : 2
    }
    const queue = last.filter(({ issue, onlyTalk }) => onlyTalk || needsOf(inputOf(issue), denied).length).sort((a, b) => order(a) - order(b))
    const moved = new Set<number>()
    const picked: (Omit<Unit, "prs"> & { prs: PrFact[] })[] = []
    for (const [i, { issue, onlyTalk }] of queue.entries()) {
      if (room <= 0) break
      if (!talks.has(issue.number)) {
        const batch = queue
          .slice(i)
          .map((one) => one.issue)
          .filter((one) => !talks.has(one.number))
          .slice(0, BATCH)
        for (const [n, got] of await readComments(
          slug,
          batch.map((one) => one.number),
          query,
          restored,
        )) {
          talks.set(n, got)
          if (got.updatedAt !== batch.find((one) => one.number === n)!.updatedAt) moved.add(n)
        }
      }
      if (moved.has(issue.number)) continue
      await allow(talkers(issue))
      const have = [...units, ...picked].filter((one) => one.issue === issueKey(issue.url))
      const fresh = () => needsOf(inputOf(issue), denied).filter((one) => !have.some((unit) => unit.id === one.id))
      let needs = fresh()
      // 자료로 만들 PR 을 쓴 사람의 권한을 확인하고, 권한이 없는 사람의 PR 이 빠진 자리를 다시 채운다
      for (;;) {
        const unknown = needs
          .slice(0, room)
          .flatMap((one) => one.prs.flatMap((pr) => pr.writers ?? []))
          .filter((login) => !writers.has(login) && !denied.has(login))
        if (!unknown.length) break
        await allow(unknown)
        needs = fresh()
      }
      let comments = unreadOf(issue).filter((one) => !have.some((unit) => unit.comments.some((row) => row.id === one.id && row.rev === one.rev)))
      if (!needs.length && onlyTalk && comments.length) needs = [{ id: `${issue.number}-talk`, whole: false, conditions: [], prs: [] }]
      for (const need of needs) {
        // 한 자료가 남은 자리보다 크면 빈 회차에 묻는다
        if (weight(need) > room) break
        room -= weight(need)
        picked.push({ ...need, issue: issueKey(issue.url)!, url: issue.url, title: issue.title, rev: issueRev(issue.body), body: issue.body, comments, round, asked: 0, at: 0 })
        comments = []
      }
    }
    const texts = await readPrTexts(slug, [...new Set(picked.flatMap((one) => one.prs.map((pr) => pr.number)))], query)
    // 목록을 읽은 뒤 바뀐 PR 은 쓴 사람을 확인하지 않은 글이다
    return picked.filter((one) => one.prs.every((pr) => texts.get(pr.number)!.rev === pr.rev)).map((one) => ({ ...one, prs: one.prs.map((pr) => texts.get(pr.number)!) }))
  }
  // 목록에 있던 이슈의 줄을 바꾼다. 닫혔거나 이제 대상이 아니면 뺀다
  const replace = (issue: OpenIssue, keepIt: boolean) => {
    const key = issueKey(issue.url)!
    last = last.flatMap((one) => (issueKey(one.issue.url) !== key ? [one] : keepIt ? [{ issue, ...judgeIssue(inputOf(issue)) }] : []))
    relist()
  }

  const ready = () => last.flatMap(({ issue, row }) => (row.close || marksOf(inputOf(issue), row).length ? [row.key] : []))

  const judgeOne = async (key: string, final = false): Promise<Fresh> => {
    const now = await readIssueNow(slug, byKey.get(key)!.number, query, restored)
    const { issue } = now
    // 연결한 항목도 지금 보드에서 다시 본다
    links.set(key, issueLinks(repo, [key]).get(key)!)
    if (!now.open || !now.authored || now.login !== login) return { now, marks: [] }
    await load(issue.prs.map((pr) => pr.number))
    if (known) checked.set(key, known(key))
    byKey.set(key, issue)
    talks.set(issue.number, now.comments)
    const accounts = [...talkers(issue), ...marked(issue).flatMap((pr) => pr.writers ?? [])]
    if (final) {
      commits = readRevertCommits(repo, now.base)
      for (const account of new Set([login, ...accounts])) {
        if (!account) continue
        writers.delete(account)
        denied.delete(account)
        ;((await canWrite(account, true)) ? writers : denied).add(account)
      }
    } else await allow(accounts)
    const [{ row }] = await judge([issue])
    const input = inputOf(issue)
    const evidence = issueConditions(issue.body).boxes.map(({ text }) => {
      const fill = row.fill.find((one) => one.text === text)
      const saved = input.known?.get(text)
      const ours = saved && checkOwner(now.history?.edits ?? [], saved.edit, text) === "ours"
      return { text, prs: fill ? [fill.pr, ...(fill.with ?? [])] : ours ? saved.prs : [] }
    })
    if (row.written) evidence.push({ text: WRITTEN, prs: row.written })
    // 댓글이나 라벨만 바뀌어도 갱신 시각은 달라진다
    const proof = input.prs.map((pr) => ({ ...pr, updatedAt: undefined }))
    return { now, row, evidence, proof: revOf(JSON.stringify([proof, input.link, evidence])), marks: marksOf(input, row) }
  }

  const update = ({ now }: Fresh, after: IssueBody | undefined, mine: Known) => {
    const issue = after ? { ...now.issue, body: after.body } : now.issue
    const key = issueKey(issue.url)!
    byKey.set(key, issue)
    checked.set(key, mine)
    talks.set(issue.number, after ? { ...now.comments, ...editsOf(after, restored) } : now.comments)
    replace(issue, now.open && now.authored)
  }

  const outstanding = () =>
    last.flatMap(({ issue, onlyTalk }) => {
      const needs = needsOf(inputOf(issue), denied)
      return needs.length ? needs.map((n) => n.id) : onlyTalk ? [issue.number + "-talk"] : []
    })
  return { outstanding, ready, judge: judgeOne, update, pairs: targets.reduce((sum, one) => sum + needsOf(inputOf(one), denied).filter((need) => !need.whole).length, 0), keep, pick }
}

// 대조하지 못한 이슈는 따로 보인다. 시작한 뒤에도 사용자가 뺀 이슈는 후보로만 둔다
export function prepareList(saved: Conditions, found: Comparison, units: Unit[], except?: string[]) {
  delete saved.first
  let skipped = except ?? []
  if (!except) {
    const outstanding = new Set(found.outstanding())
    saved.initial ??= [...outstanding]
    const stuck = units.filter((u) => isStuck(u, Date.now()))
    const waiting = saved.initial.filter((id) => outstanding.has(id))
    if (waiting.some((id) => !stuck.some((u) => u.id === id))) return
    skipped = [...new Set(stuck.filter((u) => waiting.includes(u.id)).map((u) => u.issue))]
    saved.first = { id: revOf(JSON.stringify(saved.rows), JSON.stringify(skipped)).slice(0, 16), omitted: skipped }
  } else delete saved.initial
  for (const row of saved.rows)
    if (skipped.includes(row.key)) {
      row.close = false
      row.fill = []
      row.reasons.unshift(except ? "사용자가 첫 목록에서 뺐다" : "대조 답이 없어 첫 목록에서 뺐다")
    }
}

// 화면과 명령에 내는 줄. 이유는 닫지 못하는 이슈에만 붙는다
export function conditionLines(found: Conditions, now: string): string[] {
  const close = found.rows.filter((one) => one.close)
  const rest = found.rows.filter((one) => !one.close)
  const filled = (row: ConditionRow) => [
    ...row.fill.map((one) => `  채울 조건(PR ${list([one.pr, ...(one.with ?? [])])}): ${one.text}`),
    ...(row.written ? [`  글로 적은 조건을 채운 PR: ${list(row.written)}`] : []),
  ]
  return [
    `BOARD-CONDITIONS 닫을 이슈 ${close.length}, 후보 ${rest.length}, 마지막 확인 ${now}`,
    ...(found.error ? [`새 목록을 만들지 못했다: ${found.error}`] : []),
    ...Object.entries(found.tried ?? {}).map(([key, one]) => `체크하지 않음 ${key}: ${one.hold}`),
    ...(found.compareError ? [`대조 자료를 만들지 못했다: ${found.compareError}`] : []),
    ...close.flatMap((row) => [`닫을 이슈 ${row.url} ${row.title}`, ...filled(row)]),
    ...rest.flatMap((row) => [`후보 ${row.url} ${row.title}`, ...filled(row), ...row.reasons.map((why) => `  이유: ${why}`)]),
  ]
}
