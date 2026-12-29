// 끝난 조건에 체크를 넣고, 넣은 체크를 뺀다(docs/features/board/board-refresh/design.md 의 「체크와 닫기의 차례」, 「되돌리기」). 이슈 본문은 이 파일에서만 고친다.
// GitHub 의 이슈 수정에는 조건을 걸 수 없어, 읽기와 쓰기 사이에 사람이 저장하면 우리 글이 덮는다. 그래서 보내기 전에 기록하고, 보낸 뒤 편집 기록에서 덮은 글이 있는지 본다.
// 개정은 시각으로 고르지 않는다. 같은 초에 두 개정이 남을 수 있고 계정도 같을 수 있다. 보내기 전 마지막 개정의 id 와 목록의 순서로 고른다.
// 확실하지 않으면 아무것도 보내지 않고 알린다. 새로 고침의 쓰기는 설정이 켜져 있고 사용자의 첫 답이 있을 때만 하고, 보낼 때마다 다시 본다.
// 기록은 회차 잠금 안에서만 쓴다. 이슈를 고칠 때는 그 안에서 저장소의 인계 잠금, 이슈의 맡음 잠금을 이 차례로 잡는다.
import { createHash, randomUUID } from "node:crypto"
import { checkOwner, closeStamp, closeToken, withheldComment, issueConditions, issueRef, markConditions, type Revision } from "../../core/issue-text.ts"
import { deliverNotice } from "../coordinator/run-notice.ts"
import { claimBody, claimText, issueClaimLock, judgeClaims, parseMarker, sameSide, type ClaimState } from "../distribution/claims.ts"
import { lockFile } from "../distribution/handoff-records.ts"
import type { SelfMac } from "../distribution/machine-policy.schema.ts"
import { loadMachinePolicy } from "../distribution/multi-mac-policy.ts"
import { saveText } from "../fs.ts"
import { BODY_READ, readIssueBody, readIssueNow, type IssueBody, type IssueNow } from "../github/condition-query.ts"
import { withGhCaller } from "../github/gh-caller.ts"
import { Deferred, lockBefore, pointsOf, Refused, type Gate, type RefreshBudget } from "../github/refresh-budget.ts"
import { stateFile } from "../state-layout.ts"
import { type Attempt, type CheckRecord, type Checks } from "./issue-check.schema.ts"
import type { Comparison, Conditions, Fresh, Known } from "./issue-conditions.ts"
import type { CanWrite } from "./issue-evidence.ts"
import { closeByConditions, withIssueLock, conditionMode, readChecks, readIssues, writeIssues, issueLinks } from "./issues.ts"
export { readChecks } from "./issues.ts"
import { hash, peerById, tellPeer } from "./refresh-state.ts"

// 한 회차에 고치는 이슈 수와, 새 이슈를 시작할 때 남아 있어야 하는 시간
const CHECK_MAX = 3
const START_MS = 10_000
// 답을 받지 못했거나 편집 기록에 보이지 않는 쓰기를 다시 판단하기까지 기다리는 시간
const SETTLE_MS = 60_000
// 본문을 보내고 확인하는 호출 하나에 잡는 시간
const CALL_MS = 1_500

const file = (repo: string) => stateFile(repo, "issue-conditions.json")
const sha = (body: string): string => createHash("sha256").update(body).digest("hex")

// 첫 답은 여기서 바꾸지 않는다. 회차가 도는 사이 지워진 답을 되살리지 않게 파일의 값을 그대로 둔다
function saveChecks(repo: string, data: Checks): void {
  const { start } = readChecks(repo)
  const { start: _, ...rest } = data
  saveText(file(repo), JSON.stringify({ ...(start ? { start } : {}), ...rest }))
}

// 설정을 껐을 때 회차 잠금 안에서 실행한다. 되돌리기 기록은 그대로 둔다
export async function resetConditions(repo: string) {
  if (!readChecks(repo).start && !readIssues(repo).conditionsStarted) return
  await withIssueLock(repo, () => {
    if (closeByConditions(repo) !== "off") return
    const data = readChecks(repo)
    const issues = readIssues(repo)
    if (data.start) {
      delete data.start
      saveText(file(repo), JSON.stringify(data))
    }
    if (issues.conditionsStarted) {
      delete issues.conditionsStarted
      writeIssues(repo, issues)
    }
  })
}

// 이 저장소의 이슈를 지금 바꿔도 되는가. 설정이 꺼졌거나, 읽지 못했거나, 첫 답이 없거나, 사용자가 뺀 이슈면 거짓이다
export function mayChange(repo: string, key?: string): boolean {
  if (conditionMode(repo) !== "started") return false
  const { start } = readChecks(repo)
  return !!start && (key === undefined || !start.except.includes(key))
}

// 이 컴퓨터가 넣은 체크. 조건마다 기록 번호와 근거 PR 이다
export function knownChecks({ records }: Checks): (key: string) => Known {
  return (key) => new Map(records.filter((one) => one.issue === key && one.state === "done").flatMap(({ id, edit, marks }) => marks.map((mark) => [mark.text, { id, prs: mark.prs, edit }])))
}

// ---- 덮어쓰기 확인 ----

// none 은 우리 개정이 없다, ok 는 덮은 글이 없다, over 는 사람의 글 human 을 덮었다(last 면 우리 개정이 아직 마지막이다), unsure 는 확인할 수 없다
export type Trace = { kind: "none" } | { kind: "ok"; edit: string } | { kind: "over"; edit: string; human: Revision; last: boolean } | { kind: "unsure"; human?: Revision }

// 보낸 본문이 편집 기록의 어디에 있는지 찾고, 그 바로 앞 개정이 보내기 전 본문과 같은지 본다
export function trace(now: IssueBody, { after, before, sent }: Pick<Attempt, "after" | "before" | "sent">): Trace {
  const unsure: Trace = { kind: "unsure" }
  if (!now.history) return unsure
  const { total, edits } = now.history
  // 한 번도 고치지 않은 이슈는 처음 고칠 때 원래 본문이 가장 오래된 개정으로 남는다
  if (after === null && total === 0) return sha(now.body) === before ? { kind: "none" } : unsure
  const base = after !== null ? edits.findIndex((one) => one.id === after) : edits.length === total ? total - 1 : -1
  if (base < 0 || edits[0].body !== now.body) return unsure
  if (after === null && (edits[base].body === null || sha(edits[base].body!) !== before)) return unsure
  const newer = edits.slice(0, base).flatMap((one) => (one.body === null ? [] : [{ ...one, body: one.body, sha: sha(one.body) }]))
  if (newer.length !== base) return unsure
  const hits = newer.flatMap((one, i) => (one.sha === sent ? [i] : []))
  if (!hits.length) return { kind: "none" }
  // 앞 개정이 보내기 전 본문이거나 보낸 본문과 같으면 사라진 글이 없다
  const safe = (i: number) => i + 1 === base || [before, sent].includes(newer[i + 1].sha)
  const bad = hits.find((i) => !safe(i))
  if (bad === undefined) return { kind: "ok", edit: newer[hits.at(-1)!].id }
  const { id, at, body } = newer[bad + 1]
  // 같은 본문의 개정이 또 있으면 어느 것이 우리 것인지 모른다
  if (hits.length > 1) return { kind: "unsure", human: { id, at, body } }
  return { kind: "over", edit: newer[bad].id, human: { id, at, body }, last: bad === 0 }
}

// ---- 이슈 하나를 고치는 일 ----

type Budget = Pick<RefreshBudget, "query" | "rest">
export type Work = {
  repo: string
  slug: string
  budget: Budget
  canWrite: CanWrite
  // 잠금을 기다리는 시한
  deadline: number
  // 지금 이 이슈에 써도 되는가. 쓰기마다 직전에 부른다
  allowed: (key: string) => boolean
}

// 쓰기 직전에 설정이나 첫 답이 사라졌다
class Stopped extends Error {}

// sure 는 이미 보낸 쓰기를 확인하고 덮은 글을 되살리는 조회다. 이슈 조건 조회의 몫이 찼어도 미루지 않는다
const query =
  (work: Work, sure = false): Parameters<typeof readIssueNow>[2] =>
  (text, shape, connections) =>
    work.budget.query(text, shape, connections, "conditions", sure)

// 본문을 보내기 전에 남아 있어야 하는 시간과 몫. 시간은 보내는 호출까지 센다.
// 처음 보낼 때는 보내기, 확인, 되살리기, 그 확인의 네 번이고, 되살릴 때는 되살리기와 그 확인의 두 번이다
const CHECK_POINTS = pointsOf(BODY_READ.connections)
const FIRST: Gate["after"] = { ms: 4 * CALL_MS, shape: BODY_READ.shape, points: 2 * CHECK_POINTS, rest: 1, share: "conditions" }
const AGAIN: Gate["after"] = { ms: 2 * CALL_MS, shape: BODY_READ.shape, points: CHECK_POINTS, rest: 0 }

// 보내지 못한 것이 확실한 실패인가. 요청 전에 미뤘거나 GitHub 가 한도로 거절했다
const unsent = (e: unknown): boolean => e instanceof Deferred || e instanceof Refused || e instanceof Stopped
const old = (at: string): boolean => Date.now() - Date.parse(at) >= SETTLE_MS
const kst = (at: string): string => new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })
const numberOf = (url: string): number => issueRef(url, "")!.number

// 허락은 호출 장부의 잠금을 얻고 보내기 직전에 본다. 잠금을 기다리는 사이 설정이 꺼질 수 있다
function write(work: Work, key: string, args: string[], after?: Gate["after"], beforeSend?: () => void) {
  const ready = () => {
    if (!work.allowed(key)) throw new Stopped("설정이 꺼졌거나 사용자의 첫 답이 없어 이슈를 바꾸지 않는다")
    beforeSend?.()
  }
  return work.budget.rest(args, { after, ready })
}

async function sendBody(work: Work, record: CheckRecord, body: string, attempt: Attempt, after: Gate["after"], save: () => void, forget: () => void): Promise<void> {
  let status: number
  try {
    ;({ status } = await write(work, record.issue, ["-X", "PATCH", `repos/${work.slug}/issues/${numberOf(record.url)}`, "-f", `body=${body}`], after))
  } catch (e) {
    if (unsent(e)) forget()
    else {
      attempt.lost = true
      save()
    }
    throw e
  }
  if (status >= 400 && status < 500) {
    forget()
    throw new Error(`이슈 본문을 고치지 못했다(HTTP ${status})`)
  }
  if (status === 200) attempt.accepted = true
  else attempt.lost = true
  save()
}

// 알림은 사람에게 낸 뒤에만 지운다. 지우는 자리는 모두 dropSeen 을, 새로 적는 자리는 addAlert 를 거친다. told 는 실제로 낸 자리(tellAlerts, undoCheck)만 적는다
const unseen = ({ alert }: CheckRecord): boolean => !!alert && !alert.told

const dropSeen = (record: CheckRecord): void => {
  if (!unseen(record)) delete record.alert
}

const addAlert = (record: CheckRecord, text: string): void => {
  record.alert = { text: unseen(record) ? `${record.alert!.text}. ${text}` : text }
}

// done 은 고쳤다, dropped 는 보내지 못했다, held 는 확실하지 않아 알릴 것을 남겼다, later 는 다음 회차에 다시 본다. texts 는 확인을 마친 뒤 실제로 바꾼 조건이다
type Settled = { end: "done"; now: IssueBody; texts: string[] } | { end: "dropped" | "held" | "later"; now: IssueBody }

// 되돌리며 빼지 않은 조건마다 그 이유를 낸다. changed 는 뺀 조건이다
function leftOf({ marks, edit }: CheckRecord, { body, history }: IssueBody, changed: string[]): string[] {
  const { boxes } = issueConditions(body)
  return marks
    .filter((mark) => !changed.includes(mark.text))
    .map((mark) => {
      const same = boxes.filter((one) => one.text === mark.text && one.detail === mark.detail)
      if (same.length === 1 && !same[0].checked) return `이미 체크가 빠져 있다: ${mark.text}`
      const again = same.length === 1 && checkOwner(history?.edits ?? [], edit, mark.text) === "gone"
      return again ? `그 뒤에 빠졌다가 다시 들어간 체크라 건드리지 않았다: ${mark.text}` : `조건의 글이나 설명이 바뀌어 건드리지 않았다: ${mark.text}`
    })
}

// 보낸 뒤의 확인. 끊긴 기록도 여기서 이어 간다. hold 는 끊긴 쓰기를 이어 받아 사람의 글을 되살리기 전에 이 이슈를 맡는다. 이미 맡고 있으면 주지 않는다
async function settle(work: Work, data: Checks, record: CheckRecord, hold?: () => Promise<boolean>): Promise<Settled> {
  const save = () => saveChecks(work.repo, data)
  const drop = () => {
    // 되돌리던 것이면 체크를 넣은 기록은 남는다
    if (record.state === "undoing") record.state = "done"
    else data.records.splice(data.records.indexOf(record), 1)
    delete record.write
    save()
  }
  const alert = (now: IssueBody, found?: Trace): Settled => {
    const human = found && "human" in found ? found.human : undefined
    const where = human ? `이슈의 편집 기록에서 ${kst(human.at)} 개정을` : "이슈의 최근 편집 기록을"
    addAlert(record, `이슈 본문을 고치는 사이 사람이 저장한 글이 지금 본문에 없을 수 있다. ${where} 확인한다`)
    record.state = "done"
    // 사람이 바꾼 조건은 우리 기록에서 뺀다. 남겨 두면 다음 되돌리기가 사람의 체크까지 뺀다
    const { again, checked, texts } = record.write!
    const ours = !checked ? texts : again ? again.texts : found?.kind === "over" ? redo(found.human, record.write!).changed : texts
    record.marks = record.marks.filter((mark) => ours.includes(mark.text))
    // 되돌리다 멈췄으면 체크를 넣은 개정을 그대로 둔다. 우리가 뺀 뒤에 다시 들어간 체크는 사람의 것이다
    if (checked && found?.kind === "over") record.edit = found.edit
    delete record.write
    save()
    return { end: "held", now }
  }
  // texts 는 우리가 바꾼 조건이다. 보낸 조건 가운데 일부를 사람이 먼저 바꿨으면 나머지만 준다
  const finish = (now: IssueBody, edit: string, texts: string[]): Settled => {
    if (record.write!.checked) {
      record.edit = edit
      record.marks = record.marks.filter((mark) => texts.includes(mark.text))
      if (!record.marks.length) {
        drop()
        return { end: "dropped", now }
      }
      record.state = "done"
    } else {
      record.state = "undone"
      record.undoneAt = new Date().toISOString()
      // 우리가 뺀 뒤 사람이 벌써 다시 넣은 체크도 함께 알린다
      const back = issueConditions(now.body).boxes.filter((one) => one.checked)
      record.left = leftOf(
        record,
        now,
        texts.filter((text) => !back.some((one) => one.text === text)),
      )
    }
    delete record.write
    save()
    return { end: "done", now, texts }
  }
  // 덮은 사람의 글에 이번에 바꾸기로 한 조건만 다시 바꾼 본문. 되돌릴 때 사람의 체크로 보고 뺀 조건은 여기서도 건드리지 않는다
  const redo = (human: Revision, { texts }: Attempt) =>
    markConditions(
      human.body,
      record.marks.filter((mark) => texts.includes(mark.text)),
      record.write!.checked,
    )
  // 그 본문이 보낸 본문과 같은가. 사람이 같은 조건 일부를 먼저 바꾼 것뿐이라 사라진 글이 없다. 나머지 조건의 글을 낸다
  const merged = (found: Trace, attempt: Attempt): string[] | null => {
    if (found.kind !== "over") return null
    const next = redo(found.human, attempt)
    return sha(next.body) === attempt.sent ? next.changed : null
  }
  for (;;) {
    // 이미 시작한 쓰기의 확인이다. 자동 회차도 다른 서비스의 몫 때문에 쉬지 않는다
    const now = await withGhCaller("board close issue", () => readIssueBody(work.slug, numberOf(record.url), query(work, true)))
    const sent = record.write!
    if (sent.again) {
      const found = trace(now, sent.again)
      const rest = merged(found, sent.again)
      if (sent.checked && "edit" in found) data.restored.push(found.edit)
      if (found.kind === "ok" || (found.kind === "over" && rest)) return finish(now, found.edit, rest ?? sent.again.texts)
      if (found.kind !== "none") return alert(now, found)
      if ((sent.again.accepted || sent.again.lost) && !old(sent.again.at)) return { end: "later", now }
      if (sent.again.accepted) return alert(now)
      // 되살리는 글을 보내지 못했다. 처음 보낸 글부터 다시 본다
      delete sent.again
      save()
    }
    const found = trace(now, sent)
    if (found.kind === "ok") return finish(now, found.edit, sent.texts)
    if (found.kind === "none") {
      if ((sent.accepted || sent.lost) && !old(sent.at)) return { end: "later", now }
      if (sent.accepted) return alert(now)
      drop()
      return { end: "dropped", now }
    }
    const rest = merged(found, sent)
    if (found.kind === "over" && rest) return finish(now, found.edit, rest)
    if (found.kind === "unsure" || !found.last) return alert(now, found)
    if (hold) {
      if (!(await hold())) return alert(now, found)
      // 맡는 사이 바뀌었을 수 있어 다시 읽는다
      hold = undefined
      continue
    }
    // 덮은 글에 체크만 다시 넣는다. 그 글에서 조건이 없어졌거나 바뀌었으면 사람의 글을 그대로 되살린다
    const next = redo(found.human, sent)
    sent.again = { after: found.edit, before: sent.sent, sent: sha(next.body), at: new Date().toISOString(), texts: next.changed }
    save()
    await sendBody(work, record, next.body, sent.again, AGAIN, save, () => {
      delete sent.again
      save()
    })
  }
}

// ---- 짧은 맡음 ----

type Side = { state: ClaimState; self: SelfMac; login: string }

// 댓글로 지금 맡은 쪽을 판정한다. 머신 정책이나 쓰기 권한이 없으면 던진다
async function sideOf(work: Work, now: IssueNow): Promise<Side> {
  const policy = loadMachinePolicy()
  if (!policy.ok || !policy.value.self) throw new Error("머신 정책을 읽지 못해 맡은 쪽을 확인하지 못했다")
  if (!(await work.canWrite(now.login))) throw new Error("이슈를 쓸 권한이 없다")
  const { comments } = now.comments
  const writers = new Set<string>()
  for (const login of new Set(comments.filter((c) => parseMarker(c.body)).map((c) => c.login))) if (login && (await work.canWrite(login))) writers.add(login)
  return { state: judgeClaims(comments, (login) => writers.has(login)), self: policy.value.self, login: now.login }
}

const mine = ({ state, self, login }: Side): boolean => !state.pending && sameSide(state.holder, { login, mac: self.id })

// 이 이슈를 고치는 동안 맡는다. 다른 쪽이 맡았으면 이유를 돌려준다. 짧은 맡음을 달았으면 다시 읽어 이겼는지 본다.
// 이미 정식으로 맡았으면 댓글을 달지 않는다. claimIssue 는 맡음 잠금을 스스로 잡으므로 잠금 안인 여기서 부르지 않는다
async function takeHold(work: Work, data: Checks, key: string, url: string, first: IssueNow, reread: () => Promise<IssueNow>): Promise<string | null> {
  const side = await sideOf(work, first)
  if (mine(side) && !side.state.short) return null
  if (side.state.pending || (side.state.holder && !mine(side))) return `다른 쪽이 맡았거나 넘기는 중이다(${claimText(side.state)})`
  const at = new Date().toISOString()
  if (side.state.short) {
    // 죽은 회차가 남긴 이 컴퓨터의 짧은 맡음이다. 맡음 잠금을 쥐었으므로 지금 쓰는 쪽은 없다
    data.claims[key] = { token: side.state.short, url, comment: side.state.holderComment!, at }
    saveChecks(work.repo, data)
  } else {
    const token = randomUUID()
    data.claims[key] = { token, url, at }
    saveChecks(work.repo, data)
    const forget = () => {
      delete data.claims[key]
      saveChecks(work.repo, data)
    }
    const text = claimBody({ kind: "claim", mac: side.self.id, name: side.self.name, short: token }, side.login)
    const posted = await write(work, key, [`repos/${work.slug}/issues/${numberOf(url)}/comments`, "-f", `body=${text}`]).catch((e: unknown) => {
      if (unsent(e)) forget()
      throw e
    })
    const id = Number((posted.body as { id?: unknown } | null)?.id)
    if (posted.status !== 201 || !Number.isSafeInteger(id)) {
      if (posted.status >= 400 && posted.status < 500) forget()
      throw new Error("맡음 댓글을 달지 못했다")
    }
    data.claims[key].comment = id
    saveChecks(work.repo, data)
  }
  // 앞서 이긴 컴퓨터가 이미 고쳤을 수 있어 처음부터 다시 읽는다
  const after = await sideOf(work, await reread())
  return mine(after) && after.state.short === data.claims[key].token ? null : `먼저 맡은 쪽이 있어 양보한다(${claimText(after.state)})`
}

// 단 맡음 댓글을 지운다. 같은 컴퓨터가 그 사이 정식 맡음으로 바꿨으면 두고 표시만 잊는다
async function dropHold(work: Work, data: Checks, key: string): Promise<void> {
  const claim = data.claims[key]
  if (!claim) return
  const forget = () => {
    delete data.claims[key]
    saveChecks(work.repo, data)
  }
  if (claim.comment === undefined) {
    // 단 뒤 번호를 적기 전에 끊겼다. 답을 받지 못한 댓글은 늦게 보일 수 있어 바로 잊지 않는다
    const { comments } = (await readIssueNow(work.slug, numberOf(claim.url), query(work))).comments
    const found = comments.find((c) => parseMarker(c.body)?.short === claim.token)
    if (!found) return old(claim.at) ? forget() : undefined
    claim.comment = found.id
    saveChecks(work.repo, data)
  }
  const at = `repos/${work.slug}/issues/comments/${claim.comment}`
  const read = await work.budget.rest([at])
  if (read.status === 404) return forget()
  const body = (read.body as { body?: unknown } | null)?.body
  if (read.status !== 200 || typeof body !== "string") throw new Error("맡음 댓글을 다시 읽지 못했다")
  if (parseMarker(body)?.short !== claim.token) return forget()
  const { status } = await write(work, key, ["-X", "DELETE", at])
  if (status !== 204 && status !== 404) throw new Error("맡음 댓글을 지우지 못했다")
  forget()
}

async function inLocks<T>(work: Work, key: string, action: () => Promise<T>): Promise<T> {
  return await lockBefore(lockFile(work.repo), work.deadline, async () => await lockBefore(issueClaimLock(key), work.deadline, action))
}

// 맡음 댓글을 지우지 못하면 표시가 남아 다음 회차가 지운다. 앞서 한 일의 결과나 오류를 가리지 않는다
async function release(work: Work, data: Checks, key: string): Promise<void> {
  try {
    await dropHold(work, data, key)
  } catch (e) {
    console.error(`${key} 의 짧은 맡음을 지우지 못해 다음 회차에 다시 한다:`, (e as Error).message)
  }
}

const newId = (records: CheckRecord[]): string => {
  for (;;) {
    const id = `chk-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 6)}`
    if (!records.some((one) => one.id === id)) return id
  }
}

const attemptOf = (now: IssueNow, { body, changed }: { body: string; changed: string[] }): Attempt => ({
  after: now.history?.edits[0]?.id ?? null,
  before: sha(now.issue.body),
  sent: sha(body),
  at: new Date().toISOString(),
  texts: changed,
})

// 완료 댓글과 잠깐 맡은 댓글은 회차 사이에 달거나 지울 수 있다. 그 밖의 변경은 닫기를 멈춘다
function snapshot({ now, proof }: Fresh, token: string) {
  const { issue, comments, history } = now
  return hash([issue.body, issue.title, issue.reopened, history, proof, comments.comments.filter((c) => closeToken(c.body) !== token && !parseMarker(c.body)?.short)])
}

function markClosed(work: Work, data: Checks, record: CheckRecord) {
  const issues = readIssues(work.repo)
  const closure = (issues.closures[record.issue] ??= {})
  closure.closed = true
  closure.reason = "completed"
  delete closure.hold
  writeIssues(work.repo, issues)
  record.close!.closed = new Date().toISOString()
  saveChecks(work.repo, data)
}

// 사람이 고친 댓글은 덮지 않는다. 응답을 잃었으면 같은 표지를 찾고, 고쳤다고 확인한 뒤에만 취소를 적는다
async function cancelClose(work: Work, data: Checks, record: CheckRecord, now: IssueNow) {
  const c = record.close!
  const matches = now.comments.comments.filter((one) => one.login === c.login && closeToken(one.body) === c.token)
  if (matches.length > 1 || (c.sent && !matches.length)) throw new Error("앞서 보낸 완료 댓글을 한 건으로 확인하지 못했다")
  const comment = matches[0]
  if (comment?.body === c.body) {
    if (c.login !== now.login || (c.comment && c.comment !== comment.id)) throw new Error("완료 댓글의 작성자나 번호가 달라졌다")
    const side = await sideOf(work, now)
    if (side.state.pending || (side.state.holder && !mine(side))) throw new Error("다른 쪽이 맡았거나 넘기는 중이다")
    const changed = await write(work, record.issue, ["-X", "PATCH", `repos/${work.slug}/issues/comments/${comment.id}`, "-f", "body=" + withheldComment(c.token)])
    if (changed.status !== 200) throw new Error("완료 댓글을 고치지 못했다")
    c.comment = comment.id
  }
  c.cancelled = true
  saveChecks(work.repo, data)
}

async function finishClose(work: Work, data: Checks, record: CheckRecord, fresh: Fresh, judge: Comparison["judge"]): Promise<boolean> {
  const key = record.issue
  const save = () => saveChecks(work.repo, data)
  const endpoint = `repos/${work.slug}/issues/${numberOf(record.url)}`
  if (!record.close) {
    const token = randomUUID()
    const reasons = fresh.evidence!.map(({ text, prs }) => `- ${text}: ${prs.length ? prs.map((n) => "#" + n).join(" ") : "이미 체크됨"}`)
    const body = ["완료 조건을 확인했습니다.", ...reasons, `기록 ${record.id} · 되돌리기: \`orch board conditions undo ${record.id}\``, closeStamp(token)].join("\n\n")
    record.close = { token, login: fresh.now.login, reopened: fresh.now.issue.reopened, snapshot: snapshot(fresh, token), evidence: fresh.evidence, body }
    delete record.pendingClose
    save()
  }
  const c = record.close
  const find = (now: IssueNow) => now.comments.comments.filter((one) => one.login === c.login && closeToken(one.body) === c.token)
  const same = (one: Fresh) => one.now.open && one.now.authored && one.now.login === c.login && one.row?.close && !one.marks.length && snapshot(one, c.token) === c.snapshot
  if (c.login !== fresh.now.login) throw new Error("완료 댓글을 쓴 계정이 달라졌다")
  const matches = find(fresh.now)
  if (matches.length > 1 || (c.sent && !matches.length)) throw new Error("앞서 보낸 완료 댓글을 한 건으로 확인하지 못했다")
  if (matches.length) {
    c.comment = matches[0].id
    save()
  } else {
    if (!same(fresh)) {
      await cancelClose(work, data, record, fresh.now)
      return false
    }
    c.sent = true
    save()
    const posted = await write(work, key, [endpoint + "/comments", "-f", "body=" + c.body]).catch((e: unknown) => {
      if (unsent(e)) {
        delete c.sent
        save()
      }
      throw e
    })
    const id = Number((posted.body as { id?: number })?.id)
    if (posted.status !== 201 || !Number.isSafeInteger(id)) {
      if (posted.status >= 400 && posted.status < 500) {
        delete c.sent
        save()
      }
      throw new Error("완료 댓글을 확인하지 못했다")
    }
    c.comment = id
    save()
  }
  const last = await judge(key, true)
  // PR 과 권한을 다시 읽는 사이에도 사람이 이슈를 고칠 수 있다
  last.now = await readIssueNow(work.slug, numberOf(record.url), query(work))
  const comment = find(last.now)
  const link = issueLinks(work.repo, [key]).get(key)!
  const ready = link.kind === "none" || (link.kind === "linked" && !link.hold)
  if (comment.length !== 1 || comment[0].id !== c.comment) throw new Error("완료 댓글을 다시 확인하지 못했다")
  if (!same(last) || !ready || comment[0].body !== c.body || !mine(await sideOf(work, last.now))) {
    await cancelClose(work, data, record, last.now)
    return false
  }
  const forget = () => {
    delete c.requested
    save()
  }
  const done = await write(work, key, ["-X", "PATCH", endpoint, "-f", "state=closed", "-f", "state_reason=completed"], undefined, () => {
    c.requested = true
    save()
  }).catch((e: unknown) => {
    if (unsent(e) && c.requested) forget()
    throw e
  })
  if (done.status >= 400 && done.status < 500) forget()
  if (done.status !== 200 || (done.body as { state?: string })?.state !== "closed") throw new Error("닫은 결과를 확인하지 못했다")
  markClosed(work, data, record)
  return true
}

// 이슈 하나의 끝난 조건에 체크를 넣는다. judge 는 이슈와 근거 PR 을 새로 읽어 판정한다
async function checkIssue(
  work: Work,
  data: Checks,
  key: string,
  judge: (key: string) => Promise<Fresh>,
): Promise<{ closed?: CheckRecord; record?: CheckRecord; fresh?: Fresh; after?: IssueBody; hold?: string }> {
  return await inLocks(work, key, async () => {
    let fresh = await judge(key)
    if (!fresh.marks.length && !fresh.row?.close) return { fresh, hold: "새로 읽으니 채울 조건이 없다" }
    try {
      const refused = await takeHold(work, data, key, fresh.now.issue.url, fresh.now, async () => (fresh = await judge(key)).now)
      if (refused) return { hold: refused }
      const { issue } = fresh.now
      const next = markConditions(issue.body, fresh.marks, true)
      if (!next.changed.length) {
        if (!fresh.row?.close) return { fresh, hold: "새로 읽으니 닫을 수 없다" }
        let prior = data.records.find((r) => r.issue === key && r.state === "done" && (r.pendingClose || (r.close && !r.close.closed && !r.close.cancelled)))
        if (!prior) {
          prior = { id: newId(data.records), issue: key, url: issue.url, state: "done", at: new Date().toISOString(), marks: [] }
          data.records.push(prior)
        }
        const closed = await finishClose(work, data, prior, fresh, judge)
        if (closed) fresh.now.open = false
        return closed ? { fresh, closed: prior } : { fresh, hold: "닫기 직전에 이슈가 바뀌었다" }
      }
      const marks = fresh.marks.filter((mark) => next.changed.includes(mark.text))
      const record: CheckRecord = {
        id: newId(data.records),
        issue: key,
        url: issue.url,
        state: "writing",
        at: new Date().toISOString(),
        marks,
        pendingClose: fresh.row?.close,
        write: { ...attemptOf(fresh.now, next), checked: true },
      }
      data.records.push(record)
      const save = () => saveChecks(work.repo, data)
      save()
      await sendBody(work, record, next.body, record.write!, FIRST, save, () => {
        data.records.splice(data.records.indexOf(record), 1)
        save()
      })
      const { end, now } = await settle(work, data, record)
      if (end === "done" && record.pendingClose && now.body === next.body) {
        try {
          const latest = await judge(key)
          if (latest.row?.close && latest.proof === fresh.proof && latest.now.issue.body === next.body && !latest.marks.length && (await finishClose(work, data, record, latest, judge))) {
            latest.now.open = false
            return { record, closed: record, fresh: latest }
          }
          delete record.pendingClose
          save()
        } catch (e) {
          return { record, fresh, after: now, hold: (e as Error).message }
        }
      }
      return end === "done" ? { record, fresh, after: now } : { fresh, after: now, hold: end === "held" ? record.alert!.text : "보낸 체크를 편집 기록에서 아직 확인하지 못했다" }
    } finally {
      await release(work, data, key)
    }
  })
}

// 끊긴 기록 하나를 이어 처리한다
async function resumeRecord(work: Work, data: Checks, record: CheckRecord): Promise<Settled> {
  const read = () => readIssueNow(work.slug, numberOf(record.url), query(work, true))
  const hold = async () => (await takeHold(work, data, record.issue, record.url, await read(), read)) === null
  return await inLocks(work, record.issue, async () => {
    try {
      return await settle(work, data, record, () => withGhCaller("board close issue", hold))
    } finally {
      await release(work, data, record.issue)
    }
  })
}

// ---- 회차 ----

export type Round = {
  work: Work
  data: Checks
  saved: Conditions
  // 알릴 메인 Run. 없으면 기록에만 남는다
  run: string | null
  // 이번에 체크한 조건 수와 화면에 낼 줄
  closed?: number
  checked: number
  lines: string[]
  // 이번에 고친 이슈
  touched: Set<string>
}

const enough = ({ work }: Round): boolean => work.deadline - Date.now() >= START_MS
const stops = (e: unknown): boolean => e instanceof Deferred || e instanceof Refused || e instanceof Stopped

const note = (round: Round, record: CheckRecord) => {
  round.checked += record.marks.length
  round.lines.push(`ISSUE-CHECKED ${record.url} 조건 ${record.marks.length}개에 체크했다. 되돌리기: orch board conditions undo ${record.id}`)
}

function noteClosed(round: Round, record: CheckRecord) {
  round.closed = (round.closed ?? 0) + 1
  round.lines.push(`ISSUE-CLOSED ${record.url} 되돌리기: orch board conditions undo ${record.id}`)
}

// 앞 회차가 끝내지 못한 쓰기와 남은 맡음 댓글을 먼저 정리한다. 사람의 글이 가려져 있을 수 있어 목록을 만들기 전에 한다
export async function resumeChecks(round: Round): Promise<void> {
  const { work, data } = round
  if (!mayChange(work.repo)) return
  for (const record of data.records.filter((one) => one.write && work.allowed(one.issue))) {
    if (round.touched.size >= CHECK_MAX || !enough(round)) return
    round.touched.add(record.issue)
    const adding = record.state === "writing"
    try {
      if ((await resumeRecord(work, data, record)).end === "done" && adding) note(round, record)
    } catch (e) {
      if (stops(e)) return
      console.error(`${record.id} 를 이어 처리하지 못했다:`, (e as Error).message)
    }
  }
  for (const record of data.records.filter((r) => r.close?.sent && !r.close.closed && !r.close.cancelled && work.allowed(r.issue))) {
    if (!enough(round)) return
    try {
      await inLocks(work, record.issue, async () => {
        const now = await readIssueNow(work.slug, numberOf(record.url), query(work))
        const c = record.close!
        if (now.issue.reopened !== c.reopened || (!now.open && !c.requested)) {
          await cancelClose(work, data, record, now)
        } else if (!now.open) {
          markClosed(work, data, record)
          noteClosed(round, record)
        } else if (c.requested) {
          delete c.requested
          saveChecks(work.repo, data)
        }
      })
    } catch (e) {
      if (stops(e)) return
      round.touched.add(record.issue)
      console.error(`${record.id} 의 닫기 결과를 확인하지 못했다:`, (e as Error).message)
    }
  }
  for (const key of Object.keys(data.claims).filter((one) => work.allowed(one))) {
    if (!enough(round)) return
    await inLocks(work, key, () => release(work, data, key)).catch(() => {})
  }
}

// 목록에서 끝난 조건을 찾은 이슈에 체크를 넣는다. 오래전에 시도한 이슈부터 본다
export async function applyChecks(round: Round, found: Comparison): Promise<void> {
  const { work, data, saved } = round
  if (!mayChange(work.repo)) return
  const tried = (saved.tried ??= {})
  // 새 조건이나 할 일이 생긴 이슈는 닫기 대상에서 빠져 finishClose 로 들어가지 않는다
  for (const record of data.records) {
    const key = record.issue
    if (round.touched.has(key) || !record.close || record.close.closed || record.close.cancelled || !work.allowed(key) || saved.rows.some((row) => row.key === key && row.close)) continue
    if (!enough(round) || round.touched.size >= CHECK_MAX) return
    round.touched.add(key)
    try {
      await inLocks(work, key, async () => {
        const now = await readIssueNow(work.slug, numberOf(record.url), query(work))
        if (now.open) await cancelClose(work, data, record, now)
      })
    } catch (e) {
      if (stops(e)) return
      console.error(`${record.id} 완료 댓글을 고치지 못했다:`, (e as Error).message)
    }
  }
  const ready = found.ready().filter((key) => !data.records.some((r) => r.issue === key && (r.write || (r.state === "undone" && r.close?.closed && !r.close.reverted))))
  for (const key of Object.keys(tried)) if (!ready.includes(key)) delete tried[key]
  for (const key of ready.filter((one) => work.allowed(one) && !round.touched.has(one)).sort((a, b) => (tried[a]?.at ?? 0) - (tried[b]?.at ?? 0))) {
    if (round.touched.size >= CHECK_MAX || !enough(round)) break
    round.touched.add(key)
    try {
      const done = await checkIssue(work, data, key, found.judge)
      if (done.record) note(round, done.record)
      if (done.closed) noteClosed(round, done.closed)
      if (done.hold) tried[key] = { at: Date.now(), hold: done.hold }
      else delete tried[key]
      if (done.fresh) found.update(done.fresh, done.after, knownChecks(data)(key))
    } catch (e) {
      tried[key] = { at: Date.now(), hold: (e as Error).message }
      if (stops(e)) break
    }
  }
  tellHolders(round)
}

// 다시 열린 뒤 또 닫힌 이슈도 세기 위해 새로 읽은 목록을 닫기 전에 본다
export function reportWeek({ work, data, run, saved }: Round) {
  const start = data.start
  if (!start || start.reported || !mayChange(work.repo)) return
  const closed = data.records.filter((r) => r.close?.closed && Date.parse(r.close.closed) >= Date.parse(start.at))
  const open = new Set(saved.rows.map((row) => row.key))
  let changed = false
  for (const record of closed) {
    const c = record.close!
    if (!c.manual && !c.opened && record.state === "done" && open.has(record.issue)) {
      c.manual = true
      changed = true
    }
  }
  if (changed) saveChecks(work.repo, data)
  if (!run || Date.now() - Date.parse(start.at) < 7 * 86400000) return
  const current = readChecks(work.repo)
  if (current.start?.list !== start.list) return
  current.start.reported = true
  saveText(file(work.repo), JSON.stringify(current))
  const sent = deliverNotice(
    run,
    "BOARD-REFRESH",
    `조건으로 닫기 첫 주 결과. 닫은 이슈 ${closed.length}건, 되돌린 이슈 ${closed.filter((r) => r.close?.reverted).length}건, 사람이 다시 연 이슈 ${closed.filter((r) => r.close?.manual).length}건`,
  )
  if (!sent.ok && !sent.unconfirmed) {
    delete current.start.reported
    saveText(file(work.repo), JSON.stringify(current))
  }
}

// 다른 인스턴스가 맡은 이슈에 끝난 조건이 있으면 등록한 상대에게 한 번 알린다. 보내기 전에 적어, 도착을 모르는 알림을 되풀이하지 않는다
function tellHolders({ work: { repo, slug, allowed }, data, saved }: Round): void {
  for (const row of saved.rows) {
    const peer = row.other && allowed(row.key) ? peerById(repo, slug, row.other.mac) : undefined
    if (!peer) continue
    const what = hash([row.other!.mac, row.other!.texts])
    if (data.told[row.key] === what) continue
    const before = data.told[row.key]
    data.told[row.key] = what
    saveChecks(repo, data)
    const sent = tellPeer(peer, [row.key])
    if (sent.ok || sent.unconfirmed) continue
    if (before === undefined) delete data.told[row.key]
    else data.told[row.key] = before
    saveChecks(repo, data)
  }
}

// 사람의 글이 가려졌을 수 있는 기록을 메인 세션에 한 번 알린다. GitHub 를 부르지 않는다
export function tellAlerts({ work: { repo }, data, run }: Pick<Round, "work" | "data" | "run">): void {
  const waiting = data.records.filter((one) => unseen(one) && !one.alert!.sent)
  if (!run || !waiting.length) return
  const sent = deliverNotice(run, "BOARD-REFRESH", waiting.map((one) => `${one.url} ${one.alert!.text}`).join("\n"))
  if (!sent.ok && !sent.unconfirmed) return
  for (const one of waiting) one.alert![sent.ok ? "told" : "sent"] = true
  saveChecks(repo, data)
}

// ---- 되돌리기 ----

// 체크를 뺀 기록과 다시 연 기록을 나눈다. 다시 열기나 댓글을 고치다 끊겨도 본문은 다시 보내지 않는다
async function reopen(work: Work, data: Checks, record: CheckRecord) {
  const c = record.close!
  const key = record.issue
  const save = () => saveChecks(work.repo, data)
  await inLocks(work, key, async () => {
    const read = () => readIssueNow(work.slug, numberOf(record.url), query(work))
    let now = await read()
    const reread = async () => (now = await read())
    try {
      const refused = await takeHold(work, data, key, record.url, now, reread)
      if (refused) throw new Error(refused)
      if (!now.open && !c.opened && now.issue.reopened === c.reopened) {
        const result = await write(work, key, ["-X", "PATCH", `repos/${work.slug}/issues/${numberOf(record.url)}`, "-f", "state=open"])
        if (result.status !== 200 || (result.body as { state?: string })?.state !== "open") throw new Error("다시 열었는지 확인하지 못했다")
      } else if (!now.open && !c.opened) throw new Error("그 뒤 다시 닫힌 이슈라 열지 않았다")
      c.opened = true
      save()
      const comment = now.comments.comments.find((one) => one.id === c.comment && one.login === c.login && closeToken(one.body) === c.token)
      if (!comment) throw new Error("되돌린 사실을 적을 완료 댓글을 찾지 못했다")
      const body = c.body.replace(closeStamp(c.token), "이 기록을 되돌렸습니다.\n\n" + closeStamp(c.token))
      if (comment.body !== body) {
        if (comment.body !== c.body) throw new Error("완료 댓글이 바뀌어 고치지 않았다")
        const result = await write(work, key, ["-X", "PATCH", `repos/${work.slug}/issues/comments/${c.comment}`, "-f", "body=" + body])
        if (result.status !== 200) throw new Error("완료 댓글을 고치지 못했다")
      }
      c.reverted = true
      save()
    } finally {
      await release(work, data, key)
    }
  })
}

// 이 기록이 넣은 체크만 뺀다. say 는 사용자에게 보일 결과를 화면에 낸다. 중간에 끊기면 같은 명령이 남은 것만 한다
export async function undoCheck(work: Work, data: Checks, id: string, say: (lines: string[]) => void): Promise<boolean> {
  const pending = data.records.find((r) => r.id === id)
  const key = pending?.issue
  if (pending?.close && !pending.close.closed && !pending.close.cancelled) {
    await inLocks(work, pending.issue, async () => {
      const now = await readIssueNow(work.slug, numberOf(pending.url), query(work))
      if (!now.open && pending.close!.requested && now.issue.reopened === pending.close!.reopened) markClosed(work, data, pending)
      else await cancelClose(work, data, pending, now)
    })
  }
  const { ok, lines } = await undoRecord(work, data, id)
  const record = data.records.find((one) => one.id === id)
  if (ok && record?.close?.closed && !record.close.reverted) {
    await reopen(work, data, record)
    lines.push(`${record.url} 다시 열고 완료 댓글에 되돌렸다고 적었다`)
  }
  if (record && unseen(record)) {
    say([`${record.url} ${record.alert!.text}`, ...lines])
    // 부른 사람이 화면에서 보았으므로 메인 세션에 또 알리지 않는다. 내기 전에 끊기면 적지 않아 다음에 다시 낸다
    record.alert!.told = true
    saveChecks(work.repo, data)
  } else say(lines)
  // 앞서 끝내기 직전에 끊겨 남은 맡음 댓글을 지운다
  if (key && data.claims[key]) await inLocks(work, key, () => release(work, data, key))
  return ok
}

const undone = ({ url, left = [] }: CheckRecord, texts: string[]) => ({ ok: true, lines: [texts.length ? `${url} 조건 ${texts.length}개의 체크를 뺐다` : `${url} 뺄 체크가 없다`, ...left] })

// 알림의 글은 내지 않는다. undoCheck 가 낸다
async function undoRecord(work: Work, data: Checks, id: string): Promise<{ ok: boolean; lines: string[] }> {
  const record = data.records.find((one) => one.id === id)
  if (!record) return { ok: false, lines: [`이 컴퓨터에 기록 ${id} 가 없다. 그 기록을 남긴 컴퓨터에서 부른다. 번호는 orch board refresh --show 에 있다`] }
  if (record.state === "undone") {
    dropSeen(record)
    saveChecks(work.repo, data)
    return { ok: true, lines: [`${id} 는 이미 되돌렸다`, ...(record.left ?? [])] }
  }
  if (record.write) {
    const undoing = record.state === "undoing"
    const { texts } = record.write
    const left = undoing ? record.marks.filter((mark) => !texts.includes(mark.text)).map((mark) => `이번에 건드리지 않은 조건: ${mark.text}`) : []
    const done = await resumeRecord(work, data, record)
    const { end } = done
    if (end === "later") return { ok: false, lines: ["앞서 보낸 글을 편집 기록에서 아직 확인하지 못했다. 1분 뒤에 다시 부른다"] }
    if (end === "held") return { ok: false, lines: ["확인한 뒤 다시 부른다", ...left] }
    if (end === "dropped" && !undoing) return { ok: true, lines: [`${id} 는 이슈에 넣지 못한 체크라 되돌릴 것이 없다`] }
    if (done.end === "done" && undoing) return undone(record, done.texts)
  }
  const { issue: key, url } = record
  return await inLocks(work, key, async () => {
    let now = await readIssueNow(work.slug, numberOf(url), query(work))
    const read = async () => (now = await readIssueNow(work.slug, numberOf(url), query(work)))
    if (record.close?.closed && !now.open && now.issue.reopened !== record.close.reopened) return { ok: false, lines: ["그 뒤 다시 닫힌 이슈라 체크를 빼지 않았다"] }
    // 그 뒤에 사람이 뺐다가 다시 넣은 체크는 사람의 것이라 두고, 글이나 설명이 바뀐 조건도 건드리지 않는다
    const plan = () => {
      const ours = record.marks.filter((mark) => checkOwner(now.history?.edits ?? [], record.edit, mark.text) !== "gone")
      const next = markConditions(now.issue.body, ours, false)
      return { next, left: leftOf(record, { body: now.issue.body, history: now.history }, next.changed) }
    }
    const close = (left: string[]) => {
      record.state = "undone"
      record.undoneAt = new Date().toISOString()
      record.left = left
      dropSeen(record)
      saveChecks(work.repo, data)
      return undone(record, [])
    }
    if (!plan().next.changed.length) return close(plan().left)
    try {
      const refused = await takeHold(work, data, key, url, now, read)
      if (refused) return { ok: false, lines: [`${url} 되돌리지 않았다. ${refused}`] }
      const { next, left } = plan()
      if (!next.changed.length) return close(left)
      if (!now.history || (now.history.total > 0 && now.history.edits[0]?.body !== now.issue.body)) return { ok: false, lines: [`${url} 편집 기록을 읽지 못해 되돌리지 않았다`] }
      record.state = "undoing"
      dropSeen(record)
      record.write = { ...attemptOf(now, next), checked: false }
      const save = () => saveChecks(work.repo, data)
      save()
      await sendBody(work, record, next.body, record.write, FIRST, save, () => {
        record.state = "done"
        delete record.write
        save()
      })
      const done = await settle(work, data, record)
      if (done.end === "done") return undone(record, done.texts)
      return { ok: false, lines: [done.end === "held" ? "확인한 뒤 다시 부른다" : "보낸 글을 편집 기록에서 아직 확인하지 못했다. 1분 뒤에 다시 부른다", ...left] }
    } finally {
      await release(work, data, key)
    }
  })
}

// ---- 화면 ----

const SHOWN = 10

// 바꾼 기록과 사람이 볼 것. 최근 기록부터 낸다. 끝내지 못한 쓰기는 설정을 꺼도 보인다
export function checkLines({ records, claims }: Checks): string[] {
  const state = { writing: "체크를 넣다 끊김", done: "체크함", undoing: "되돌리다 끊김", undone: "되돌림" }
  const urgent = records.filter((one) => one.alert || one.write || (one.close && !one.close.cancelled && (!one.close.closed || (one.state === "undone" && !one.close.reverted))))
  const rest = records.filter((one) => !urgent.includes(one)).slice(-SHOWN)
  const line = (one: CheckRecord) => {
    const prs = [...new Set((one.close?.evidence ?? one.marks).flatMap((mark) => mark.prs))]
    const label = one.close?.closed ? (one.close.reverted ? "다시 열었음" : one.state === "undone" ? "다시 열기 미완료" : "닫음") : one.close && !one.close.cancelled ? "닫기 미완료" : state[one.state]
    return `${label} ${one.id} ${one.url} 조건 ${one.marks.length}개(PR ${prs.map((n) => "#" + n).join(" ")}) ${kst(one.undoneAt ?? one.at)}`
  }
  return [
    ...[...urgent.reverse(), ...rest.reverse()].flatMap((one) => [
      line(one),
      ...(one.close?.evidence ?? one.marks).map((mark) => `  조건(PR ${mark.prs.map((n) => "#" + n).join(" ")}): ${mark.text}`),
      ...(one.alert ? [`  ${one.alert.text}`] : []),
      ...(one.write ? [`  다음 새로 고침이 이어 간다. 설정을 껐으면 orch board conditions undo ${one.id} 로 정리한다`] : []),
    ]),
    ...Object.values(claims).map((one) => `남은 맡음 댓글 ${one.url} 다음 새로 고침이 지운다. 설정을 껐으면 이슈에서 "맡음" 댓글을 직접 지운다`),
  ]
}
