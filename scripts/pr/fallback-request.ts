// 게시자와 수집기의 합성 자료만 다룬다. 외부 발송과 저장소 연결은 없다.
import { isDeepStrictEqual } from "node:util"
import { judgeFallbackReview, type ReviewEvidence } from "../../skills/orch/scripts/core/fallback-review.ts"
import { verifyPublish, type PublishInput } from "./fallback-publish.ts"

type Request = NonNullable<ReviewEvidence["request"]>
type Change = Request["changes"][number]
type Scope = Change["scope"]
type Owner = ReviewEvidence["latest"]
type Receipt = Owner & { scope: Scope } & Pick<Request, "id" | "created">
type Comment = { kind: "request" | "copy" } & Omit<Request, "before" | "changes" | "state">
// 실제 요청 여부는 댓글 본문과 별개로 수집기가 확인한다. 인용과 표식 복사는 제외한다.
export type Snapshot = {
  input: PublishInput
  storage: "available" | "lost" | "unavailable"
  comments: Comment[]
  before: Request["before"]
  movement: number
}
export type History = {
  // 마지막 원본 순번은 조회한 목록과 별도로 읽는다. 꼬리가 빠진 목록도 거부한다.
  last: number
  changes: (Omit<Change, "scope"> & { scope?: Scope })[]
  movements?: { last: number; rows: (Scope & { sequence: number; base: string; baseBranch: string })[] }
}
type Reservation = {
  generation: number
  owner: Owner
  scope: Scope
  before: Request["before"]
  movement: number
  base: string
  baseBranch: string
  attempted: boolean
  receipt?: Receipt
}
const key = (c: Scope) => `v1/repos/${c.repoId}/requests/${c.pr}/${c.head}`
const sameOwner = (a: Owner, b: Owner) => a.run === b.run && a.attempt === b.attempt
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0
const sha = (s: string) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s)
const blocked = (text: string) => ({ status: "blocked" as const, text })

function eligible(s: Snapshot) {
  const e = s.input.evidence
  return s.storage === "available" && Array.isArray(s.comments) && e.request === undefined && e.attempts[0]?.published.requestId === undefined && verifyPublish(s.input).status === "warning"
}

function baseline(s: Snapshot) {
  const b = s.before
  return b && counter(s.movement) && counter(b.sequence) && (b.task === null || (counter(b.task) && b.task > 0)) && (b.completedHead === null || sha(b.completedHead))
}

function ordered<T extends { sequence: number }>(rows: T[], start: number, last: number) {
  if (!Array.isArray(rows) || !counter(last)) return null
  const unique = new Map<number, T>()
  for (const row of rows) {
    if (!counter(row.sequence) || (unique.has(row.sequence) && !isDeepStrictEqual(unique.get(row.sequence), row))) return null
    unique.set(row.sequence, row)
  }
  const result = [...unique.values()].sort((a, b) => a.sequence - b.sequence)
  return start + result.length === last && result.every((row, i) => row.sequence === start + i + 1) ? result : null
}

function restoreScope(r: Reservation, s: Snapshot, movements: History["movements"]) {
  if (!movements || movements.last !== s.movement) return false
  const rows = ordered(movements.rows, r.movement, movements.last)
  const end = rows?.at(-1) ?? r
  const current = s.input.evidence.current
  return end.base === current.base && end.baseBranch === current.baseBranch && rows?.every((row) => sha(row.base) && row.baseBranch.trim() && sameScope(row, r.scope))
}

function sameScope(a: Scope, b: Scope) {
  return a.repoId === b.repoId && a.pr === b.pr && a.head === b.head && a.ancestor === b.ancestor
}

// 범위를 알 수 없는 실제 요청은 다른 커밋의 댓글로 단정하지 않는다.
function candidates(s: Snapshot) {
  const current = key(s.input.evidence.current)
  return s.comments.filter((c) => c.kind !== "copy" && (!counter(c.repoId) || !c.repoId || !counter(c.pr) || !c.pr || !sha(c.head) || key(c) === current))
}

function original(s: Snapshot, r: Reservation, receipt: Receipt) {
  const requests = candidates(s)
  const c = requests[0]
  if (
    requests.length !== 1 ||
    c.kind !== "request" ||
    !receipt?.scope ||
    !sameScope(receipt.scope, r.scope) ||
    !sameOwner(receipt, r.owner) ||
    !counter(receipt.id) ||
    !receipt.id ||
    !counter(receipt.created) ||
    !receipt.created ||
    c.id !== receipt.id ||
    c.created !== receipt.created ||
    !sameScope(c, r.scope) ||
    c.publisher !== s.input.trust.publisher ||
    c.author !== "github-actions[bot]"
  )
    return false
  const marker = "<!-- orch-bot-review-request:" + r.scope.head + " -->"
  return typeof c.body === "string" && ["@codex review\n" + marker, "@codex review\n\n" + marker].includes(c.body.trim().replaceAll("\r\n", "\n"))
}

// 공유 저장소 대역. 각 메서드는 한 번의 조건부 쓰기다. 잠금이 끝나도 예약과 시도 기록은 남는다.
export class RequestStore {
  #locks = new Map<string, number>()
  #records = new Map<string, Reservation>()
  #generation = 0

  lock(scope: Scope) {
    const k = key(scope)
    if (this.#locks.has(k)) return null
    const generation = ++this.#generation
    this.#locks.set(k, generation)
    return generation
  }

  release(scope: Scope, generation: number) {
    if (this.#locks.get(key(scope)) === generation) this.#locks.delete(key(scope))
  }

  reserve(s: Snapshot, generation: number) {
    const { current: c, latest } = s.input.evidence
    const k = key(c)
    if (!generation || this.#locks.get(k) !== generation || this.#records.has(k) || !eligible(s) || candidates(s).length || !baseline(s)) return false
    const { repoId, pr, head, ancestor } = c
    this.#records.set(k, {
      generation,
      owner: structuredClone(latest),
      scope: { repoId, pr, head, ancestor },
      before: structuredClone(s.before),
      movement: s.movement,
      base: c.base,
      baseBranch: c.baseBranch,
      attempted: false,
    })
    return true
  }

  // 예약한 세대의 첫 호출만 모의 발송을 만든다. 반환 뒤 응답을 잃어도 다시 시도하지 않는다.
  send(s: Snapshot, generation: number) {
    const { current: c, latest } = s.input.evidence
    const k = key(c)
    const r = this.#records.get(k)
    if (
      !r ||
      this.#locks.get(k) !== generation ||
      r.generation !== generation ||
      r.attempted ||
      !sameOwner(r.owner, latest) ||
      r.scope.ancestor !== c.ancestor ||
      !eligible(s) ||
      candidates(s).length ||
      s.movement !== r.movement ||
      c.base !== r.base ||
      c.baseBranch !== r.baseBranch ||
      !isDeepStrictEqual(s.before, r.before)
    )
      return null
    r.attempted = true
    return { ...r.owner, ...r.scope, body: "@codex review\n<!-- orch-bot-review-request:" + c.head + " -->" }
  }

  // 새 게시 실행도 원 예약자의 인증된 게시 기록으로만 복구한다.
  confirm(s: Snapshot, generation: number, receipt: Receipt) {
    const c = s.input.evidence.current
    const r = this.#records.get(key(c))
    if (
      !generation ||
      !r?.attempted ||
      this.#locks.get(key(c)) !== generation ||
      !eligible(s) ||
      r.scope.ancestor !== c.ancestor ||
      !original(s, r, receipt) ||
      (r.receipt && !isDeepStrictEqual(r.receipt, receipt))
    )
      return false
    r.receipt = structuredClone(receipt)
    return true
  }

  judge(s: Snapshot, history: History) {
    const linked = this.linkedEvidence(s, history)
    return "status" in linked ? linked : judgeFallbackReview(s.input.pr, s.input.trust, linked)
  }

  linkedEvidence(s: Snapshot, history: History) {
    try {
      const { evidence: e } = s.input
      const r = this.#records.get(key(e.current))
      if (!r?.receipt || s.storage !== "available" || e.attempts.find((a) => a.published.result !== "skipped")?.published.requestId !== r.receipt.id || !original(s, r, r.receipt))
        return blocked("예약과 요청 원문을 확인할 수 없다")
      const rows = ordered(history.changes, r.before.sequence, history.last)
      if (!rows) return blocked("앱 변경 이력이 빠지거나 충돌했다")
      if (rows.some((row) => row.scope === undefined) && !restoreScope(r, s, history.movements)) return blocked("검토 중 범위를 복원할 수 없다")
      const changes = rows.map((row) => ({ ...row, scope: row.scope === undefined ? r.scope : row.scope }))
      // 판정자는 게시자가 남긴 요청 번호를 바꾸지 않는다. 수집한 원문과 이력만 조립한다.
      const { kind: _, ...comment } = candidates(s)[0]
      const request = { ...comment, before: r.before, state: "confirmed", changes }
      if (e.request !== undefined && !isDeepStrictEqual(e.request, request)) return blocked("게시한 요청과 수집한 이력이 다르다")
      const linked = { ...e, request }
      const verdict = verifyPublish({ ...s.input, evidence: linked })
      if (verdict.status !== "warning" && verdict.status !== "skipped") return blocked("이번 게시 기록에서 소진과 요청을 확인할 수 없다")
      return structuredClone(linked)
    } catch {
      return blocked("요청 이력을 확인할 수 없다")
    }
  }
}
