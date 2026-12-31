import { isDeepStrictEqual } from "node:util"
import { sameBranch, unknownProtection, type Protection, type Target } from "../../core/review-only.ts"
import { isObject } from "../../core/json.ts"
import { executors, type Evidence, type Executor, type Reply, type Request } from "../launch/isolated.ts"
import { branchTarget, lookupBranch, lookupPr } from "./review-only.ts"
import { lockedJournal, owns, type Owner } from "./write-record.ts"
import { actions, pullNumber, validOid, type Attempt, type Journal } from "./write-record.schema.ts"

type Result = { status: "held"; reason: string; protection?: Protection; previous?: Attempt; attempt?: never } | { status: "recorded"; attempt: Attempt; previous?: never; protection?: never }
const held = (reason: string, previous?: Attempt, protection?: Protection): Result => ({ status: "held", reason, previous, protection })

function requestOf(value: unknown): Request | null {
  if (!isObject(value) || Object.keys(value).length !== 2 || typeof value.id !== "string" || !value.id.trim()) return null
  const action = actions.find((a) => a === value.action)
  return action ? { action, id: value.id } : null
}

function evidence(executor: Executor, req: Request) {
  const e = structuredClone(executor.inspect(Object.freeze(req)))
  return e?.readOnlyTree === true && e.noWriteCredentials === true && e.brokerOnly === true && e.permitted === true && validOid(e.oid) && e.assignment.trim() ? e : null
}

function resolveTarget(e: Evidence, history: Attempt[]): Target | null {
  const hints = [...e.hints]
  const linked = history.find((row) => row.action !== "queue" && row.assignment === e.assignment && row.url !== null)
  if (linked?.url) {
    const [host, ...repo] = linked.base.slice(8).split("/")
    hints.push({ base: { host, slug: repo.join("/") }, number: pullNumber(linked.base, linked.url)!, linked: true })
  }
  return branchTarget(e.cwd, e.remote, e.ref, hints)
}

function protection(e: Evidence, t: Target, req: Request, base: string): Protection {
  if (!t.base) return unknownProtection("기준 저장소가 없다")
  const edit = req.action === "edit-body"
  if (edit && t.number !== undefined) return lookupPr(e.cwd, { ...t.base, number: t.number }, t.head, { oid: e.oid })
  const { pr, branch } = lookupBranch(e.cwd, t)
  if (!edit && branch.status !== "꺼짐") return branch
  if (!pr) return edit ? unknownProtection("편집할 PR이 없다") : branch
  if (pr.status !== "꺼짐") return pr
  if (req.action === "create") return unknownProtection("이미 연결할 PR이 있다", pr.url)
  const number = pr.url && pullNumber(base, pr.url)
  if (!number) return unknownProtection("PR 주소를 확인하지 못했다")
  // 이전에 닫힌 PR이 공유 브랜치를 보호해도 단건 편집은 현재 PR만 다시 확인한다.
  return edit ? lookupPr(e.cwd, { ...t.base, number }, t.head, { oid: e.oid, openOnly: true }) : pr
}

function settle(row: Attempt, reply: Reply, cwd: string, owner: Owner) {
  if (reply.outcome === "accepted" && row.outcome === "unknown") row.outcome = "accepted"
  if (reply.outcome === "failed") row.outcome = "failed"
  if (reply.outcome !== "completed") return
  if (row.action === "create") {
    const created = reply.created
    if (!created || created.oid !== row.oid || typeof created.url !== "string") return
    const number = pullNumber(row.base, created.url)
    const [host, ...repo] = row.base.slice(8).split("/")
    if (!number || lookupPr(cwd, { host, slug: repo.join("/"), number }, owner.head, { oid: row.oid }).status === "확인 불가") return
    row.url = created.url
  }
  row.outcome = "completed"
}

function pending(journal: Journal) {
  const last = journal.history.at(-1)
  return last?.outcome === "unknown" || last?.outcome === "accepted" ? last : undefined
}

// 시작과 재개를 연결할 진입점이다. 등록되지 않은 제공자에게는 실행 권한을 주지 않는다.
export function requestWrite(owner: Owner, environment: keyof typeof executors, value: unknown): Result {
  return mediate(owner, executors[environment], value)
}

// 신뢰 경계 안의 실행기만 owner와 executor를 고른다. value만 작업자의 입력이다.
export function mediate(owner: Owner, executor: Executor | null, value: unknown, beforeSend?: { protection: () => Protection; holdReason: () => string | null }): Result {
  let sent: Attempt | undefined
  try {
    const req = requestOf(value)
    if (!req) return held("허용한 개별 작업이 아니다")
    return lockedJournal(owner, (journal, save): Result => {
      if (!owns(owner, journal)) return held("담당 또는 인계 기록을 확인하지 못했다")
      const previous = pending(journal) ?? journal.history.find((a) => a.id === req.id)
      if (!executor) return held("실행기 격리를 확인하지 못했다", previous)
      const e = evidence(executor, req)
      if (!e) return held("격리나 작업 권한을 확인하지 못했다", previous)
      const t = resolveTarget(e, journal.history)
      if (!t?.base || !sameBranch(t.head, owner.head)) return held("실제 대상과 배정이 다르다", previous)
      const base = "https://" + t.base.host.toLowerCase() + "/" + t.base.slug.toLowerCase()
      const check = protection(e, t, req, base)
      if (check.status !== "꺼짐") return held(check.reason ?? check.status, previous, check)
      if (previous) return held("이미 보낸 요청이 있다", previous, check)
      const fresh = evidence(executor, req)
      if (!fresh || !isDeepStrictEqual(fresh, e) || !owns(owner, journal)) return held("발송 직전 배정이나 권한이 바뀌었다")
      if (beforeSend) {
        const final = beforeSend.protection()
        if (final.status !== "꺼짐") return held(final.reason ?? final.status, previous, final)
        // 원격 조회가 끝난 뒤 실행 권한과 격리 증거부터 다시 읽고 마지막에 배정 상태를 본다.
        if (!isDeepStrictEqual(evidence(executor, req), e)) return held("발송 직전 실행 권한이나 격리 증거가 바뀌었다")
        const reason = beforeSend.holdReason()
        if (reason || !owns(owner, journal)) return held(reason ?? "발송 직전 담당이 바뀌었다")
      }
      const row: Attempt = { ...req, assignment: e.assignment, base, url: check.url ?? null, oid: e.oid, attempt: journal.history.length + 1, outcome: "unknown" }
      journal.history.push(row)
      save(journal)
      sent = { ...row }
      const reply = executor.execute(Object.freeze({ ...row }), Object.freeze({ ...t.head }))
      settle(row, reply, e.cwd, owner)
      save(journal)
      return { status: "recorded", attempt: row }
    })
  } catch {
    return sent ? { status: "recorded", attempt: sent } : held("쓰기 기록이나 실행 조건을 확인하지 못했다")
  }
}

// 보호 중에도 결과는 읽는다. 시작 보고, 원격 ref, PR 응답을 대조하는 책임은 실행기에 있다.
export function reconcile(owner: Owner, executor: Executor, cwd: string): Result {
  try {
    return lockedJournal(owner, (journal, save): Result => {
      if (!owns(owner, journal)) return held("담당을 확인하지 못했다")
      const row = pending(journal)
      if (!row) return held("미결 요청이 없다")
      if (row.action === "queue") return held("큐 실행기가 결과를 확인해야 한다", row)
      const reply = executor.observe(Object.freeze({ ...row }), Object.freeze({ ...owner.head }))
      settle(row, reply, cwd, owner)
      save(journal)
      return { status: "recorded", attempt: row }
    })
  } catch {
    return held("미결 결과를 확인하지 못했다")
  }
}
