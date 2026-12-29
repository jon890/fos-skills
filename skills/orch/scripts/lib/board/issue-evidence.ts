// 사람이 다시 연 이슈를 새 완료 근거로 닫는다(docs/features/board/board-refresh/design.md 의 「인터페이스와 데이터」, 「실패와 일관성」).
// 보드 새로 고침만 부른다. 처음 닫기는 상주 루프의 closeSharedIssue(issues.ts)가 맡고, 연결 항목과 설정의 확인은 closeTarget 을 함께 쓴다.
// 확인하지 못한 것이 하나라도 있으면 닫지 않고 이유를 돌려준다. GitHub 호출은 읽기와 쓰기 모두 새로 고침의 호출 장부에 센다.
import { createHash, randomUUID } from "node:crypto"
import {
  approvalText,
  approves,
  closeToken,
  completedChecklist,
  completesIssue,
  evidenceComment,
  hasOpenTask,
  insertedChecklist,
  insertedCompletion,
  withheldComment,
  type BodyRevision,
} from "../../core/issue-text.ts"
import { claimText, formalClaims, issueClaimLock, judgeClaims, parseMarker, sameSide } from "../distribution/claims.ts"
import { lockFile } from "../distribution/handoff-records.ts"
import { withGhCaller } from "../github/gh-caller.ts"
import { readIssueProof, type Doc, type IssueProof, type Login } from "../github/issue-proof.ts"
import { Deferred, lockBefore, Refused, type RefreshBudget } from "../github/refresh-budget.ts"
import { checkReverts } from "./issue-reverts.ts"
import { autoClose, closeTarget, readIssues, writeIssues } from "./issues.ts"

const WRITE = ["admin", "maintain", "write"]

// 댓글이 달렸는지 모르면 새로 달지 않는다. 사람이 끝낼 방법을 함께 알린다
const LOST_COMMENT = "앞서 단 완료 댓글을 찾지 못해 새로 달지 않는다. 끝난 이슈면 직접 닫는다. 자동으로 닫으려면 이슈를 닫았다가 다시 열고 완료 근거를 새로 쓴다"

// pr 은 근거가 PR 본문일 때의 번호다
type Evidence = { reason: string; rev: BodyRevision; source: Login; pr?: number }
// closed 는 코디네이터에게 알릴 줄이다. approval 은 쓰기 권한자가 이슈에 달면 근거가 인정되는 댓글이다
export type CloseResult = { closed: string } | { hold: string; approval?: string }
export type CanWrite = (login: string, fresh?: boolean) => Promise<boolean>

const revision = (doc: Doc): BodyRevision => ({ url: doc.url, id: doc.id, at: doc.edited ?? doc.created, sha: createHash("sha256").update(doc.body).digest("hex") })

// 근거를 쓴 사람. 고치지 않은 본문은 작성자, 고친 본문은 근거 전체를 넣은 마지막 편집자다. 가려낼 수 없으면 null 이다
function sourceOf(doc: Doc, inserted: (body: string, before: string) => boolean): Login {
  if (!doc.edited) return doc.author
  const [last, before] = doc.edits
  if (last?.at !== doc.edited || last.body !== doc.body || typeof before?.body !== "string") return null
  return inserted(doc.body, before.body) ? last.editor : null
}

// 마지막으로 다시 연 뒤에 쓴 근거만 모은다
export function evidenceOf(proof: IssueProof, slug: string, key: string): Evidence[] {
  const { doc, reopened, merged } = proof
  if (!reopened) return []
  const since = Date.parse(reopened.at)
  const later = (at: string) => Date.parse(at) > since
  const found: Evidence[] = []
  if (completedChecklist(doc.body) && later(revision(doc).at)) found.push({ reason: "이슈 본문의 완료 체크 목록이 모두 끝났습니다.", rev: revision(doc), source: sourceOf(doc, insertedChecklist) })
  for (const pr of merged) {
    const rev = revision(pr)
    // 머지 뒤에 고친 본문은 머지할 때 확인한 글이 아니다
    if (completesIssue(pr.body, slug) !== key || !later(rev.at) || !later(pr.mergedAt) || Date.parse(rev.at) > Date.parse(pr.mergedAt)) continue
    found.push({ reason: `머지된 PR #${pr.number} 가 이 이슈를 모두 끝냈다고 적었습니다.`, rev, source: sourceOf(pr, (body, before) => insertedCompletion(body, before, slug)), pr: pr.number })
  }
  return found
}

// 쓰기 권한이 있는 사람이 썼거나 지금 개정을 승인한 근거만 남긴다
async function trusted(proof: IssueProof, found: Evidence[], canWrite: CanWrite): Promise<Evidence[]> {
  const kept: Evidence[] = []
  for (const one of found) {
    const approvers = proof.comments.filter((c) => !c.edited && approves(c.body, one.rev)).map((c) => c.login)
    for (const login of new Set([one.source, ...approvers])) {
      if (login === null || !(await canWrite(login))) continue
      kept.push(one)
      break
    }
  }
  return kept
}

// 다시 읽었을 때 달라졌는지 비교할 값. 우리가 방금 단 댓글은 뺀다
const fingerprint = (proof: IssueProof, token: string): string =>
  JSON.stringify([proof.doc, proof.state, proof.reopened, proof.merged, proof.comments.filter((c) => closeToken(c.body) !== token), proof.viewer, proof.repository])

// 권한은 회차마다 새로 읽고 그 회차 안에서만 나눠 쓴다
export function writeAccess(slug: string, budget: Pick<RefreshBudget, "rest">): CanWrite {
  const known = new Map<string, boolean>()
  return async (login, fresh) => {
    if (fresh || !known.has(login)) {
      const { status, body } = await budget.rest([`repos/${slug}/collaborators/${encodeURIComponent(login)}/permission`])
      if (status !== 200 && status !== 404) throw new Error("저장소 권한을 확인하지 못했다")
      known.set(login, status === 200 && WRITE.includes(String((body as { permission?: unknown } | null)?.permission)))
    }
    return known.get(login)!
  }
}

// 이 이슈를 지금 닫을 수 있는지 새로 확인하고 닫는다. 저장소의 인계 잠금과 이슈의 맡음 잠금을 이 차례로 잡는다
export async function closeByEvidence(repo: string, key: string, budget: Pick<RefreshBudget, "query" | "rest">, access: (slug: string) => CanWrite, deadline: number): Promise<CloseResult> {
  return await lockBefore(lockFile(repo), deadline, async () => await lockBefore(issueClaimLock(key), deadline, async () => await close(repo, key, budget, access)))
}

async function close(repo: string, key: string, budget: Pick<RefreshBudget, "query" | "rest">, access: (slug: string) => CanWrite): Promise<CloseResult> {
  const data = readIssues(repo)
  const target = closeTarget(repo, key, data, true)
  if (!target) return { hold: "연결된 항목이 남아 있거나 확인하지 못했다" }
  if (target.problem || !target.machine.ok) return { hold: target.problem ?? "머신 정책을 확인하지 못했다" }
  const { issue, machine } = target
  const enabled = () => autoClose(repo) && autoClose(target.featureRepo)
  if (!enabled()) return { hold: "설정 issues.auto_close 가 꺼져 있다" }

  const canWrite = access(issue.repo)
  const proof = await readIssueProof(issue.repo, issue.number, budget.query)
  const allowed = target.allowed(proof.repository, machine.owner)
  if (!allowed.ok) return { hold: allowed.reason }
  if (target.mode() !== "old" && proof.doc.author?.toLowerCase() !== proof.viewer.toLowerCase()) return { hold: "지금 계정이 만든 이슈가 아니다" }
  if (proof.state !== "OPEN") return { hold: "이슈가 이미 닫혀 있다" }
  if (!proof.reopened) return { hold: "이슈를 다시 연 기록을 찾지 못했다" }
  if (hasOpenTask(proof.doc.body)) return { hold: "이슈 본문에 끝나지 않은 할 일이 있다" }
  const { viewer } = proof
  if (!(await canWrite(viewer))) return { hold: "이슈를 쓸 권한이 없다" }

  const writers = new Set<string>()
  for (const login of new Set(proof.comments.filter((c) => parseMarker(c.body)).map((c) => c.author))) if (login && (await canWrite(login))) writers.add(login)
  const claims = formalClaims(
    judgeClaims(
      proof.comments.map((c) => ({ id: c.id, login: c.author, body: c.body })),
      (login) => writers.has(login),
    ),
    { login: viewer, mac: machine.self.id },
  )
  if (claims.pending || !sameSide(claims.holder, { login: viewer, mac: machine.self.id })) return { hold: claimText(claims) }

  const used = new Set(Object.values(data.closures[key].again ?? {}).flatMap((one) => (one.closed ? one.evidence : [])))
  const idOf = (one: Evidence) => `${one.rev.id}@${one.rev.at}`
  const found = evidenceOf(proof, issue.repo, key).filter((one) => !used.has(idOf(one)))
  if (!found.length) return { hold: "다시 연 뒤에 쓴 완료 근거가 없다" }
  const accepted = await trusted(proof, found, canWrite)
  if (!accepted.length) return { hold: "쓰기 권한이 있는 사람의 근거인지 확인하지 못했다", approval: approvalText(found[0].rev) }
  // 되돌린 PR 은 근거에서 뺀다
  const prs = accepted.flatMap((one) => one.pr ?? [])
  const stateOf = prs.length ? await checkReverts(target.featureRepo, issue.repo, prs, budget.query) : null
  const kept = accepted.filter((one) => one.pr === undefined || stateOf?.(one.pr) === "standing")
  if (!kept.length) return { hold: "완료를 적은 PR 이 되돌려졌거나 되돌려졌는지 확인하지 못했다" }

  // 댓글을 달기 전에 표지를 적는다. 응답을 놓치면 다음 회차가 이 표지로 찾는다
  const again = (data.closures[key].again ??= {})
  const entry = (again[proof.reopened.id] ??= { evidence: [], comment: { token: randomUUID(), login: viewer } })
  const { token } = entry.comment
  if (entry.comment.login.toLowerCase() !== viewer.toLowerCase()) return { hold: `완료 댓글을 쓴 계정과 지금 계정이 다르다. gh 를 ${entry.comment.login} 계정으로 바꾼다` }
  const mine = proof.comments.filter((c) => c.author.toLowerCase() === viewer.toLowerCase() && closeToken(c.body) === token)
  const attempted = entry.evidence.length > 0
  if (mine.length > 1) return { hold: "같은 완료 댓글이 여러 건이다. 이슈에서 한 건만 남기고 지운다" }
  if (attempted && !mine.length) return { hold: LOST_COMMENT }
  const text = evidenceComment(
    kept.map((one) => one.reason),
    token,
  )
  entry.evidence = kept.map(idOf)
  writeIssues(repo, data)
  const event = proof.reopened.id
  const forget = () => {
    delete again[event]
    writeIssues(repo, data)
  }
  const comments = `repos/${issue.repo}/issues/comments`
  if (!mine.length) {
    const posted = await budget.rest([`repos/${issue.repo}/issues/${issue.number}/comments`, "-f", `body=${text}`]).catch((e: unknown) => {
      // 보내지 못했거나 GitHub 가 거절했으면 댓글이 없는 것이 확실하다. 표지를 지워 다음 회차에 새로 단다
      if (e instanceof Deferred || e instanceof Refused) forget()
      throw e
    })
    const id = Number((posted.body as { id?: unknown } | null)?.id)
    if (posted.status !== 201 || !Number.isSafeInteger(id)) {
      if (posted.status >= 400 && posted.status < 500) forget()
      return { hold: "완료 댓글을 달지 못했다. 다음 회차에 댓글이 달렸는지 다시 본다" }
    }
    entry.comment.id = id
    writeIssues(repo, data)
  } else {
    entry.comment.id = mine[0].id
    if (mine[0].body !== text && (await budget.rest(["-X", "PATCH", `${comments}/${mine[0].id}`, "-f", `body=${text}`])).status !== 200) return { hold: "완료 댓글을 고치지 못했다" }
  }

  // 닫기 직전에 모두 다시 확인한다. 조건을 걸어 닫는 API 가 없어, 이 조회와 닫기 사이에 사람이 고친 것은 막지 못한다.
  // 댓글을 단 뒤라 이미 시작한 일이다. 자동 회차도 다른 서비스의 몫 때문에 쉬지 않는다. 쉬면 바뀌지 않은 이슈에 바뀌었다는 댓글이 남는다
  const same = await withGhCaller("board close issue", () => readIssueProof(issue.repo, issue.number, budget.query)).then(
    (now) => fingerprint(now, token) === fingerprint(proof, token),
    () => false,
  )
  if (!same || !target.boardUnchanged() || target.taskLinkProblem() || !enabled()) {
    await budget.rest(["-X", "PATCH", `${comments}/${entry.comment.id}`, "-f", `body=${withheldComment(token)}`])
    return { hold: "닫기 직전에 이슈나 보드가 바뀌었거나 다시 확인하지 못했다" }
  }
  const reason = target.decision.reason === "completed" ? "completed" : "not_planned"
  const done = await budget.rest(["-X", "PATCH", `repos/${issue.repo}/issues/${issue.number}`, "-f", "state=closed", "-f", `state_reason=${reason}`])
  if (done.status !== 200 || (done.body as { state?: unknown } | null)?.state !== "closed") return { hold: "이슈를 닫지 못했다" }
  entry.closed = true
  writeIssues(repo, data)
  return { closed: `${target.label} ${target.url} ${reason.replace("_", "-")}` }
}
