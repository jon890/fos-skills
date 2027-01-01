// 저장소 연동을 검증하는 메모리 대역이다. 설정을 바꾸거나 검사와 리뷰를 게시하지 않는다.
import { isDeepStrictEqual } from "node:util"
import { judgeFallbackReview, judgePublishProof, type ReviewTrust } from "../../skills/orch/scripts/core/fallback-review.ts"
import { verifyPublish } from "./fallback-publish.ts"
import type { Snapshot, History, RequestStore } from "./fallback-request.ts"

export const completion = "orch-review-completion"
type Target = { repoId: number; pr: number; head: string }
type Check = Target & { name: string; app: number; generation: number; status: "in_progress" | "failure" | "success" }
type Source = { s: Snapshot; store: RequestStore; history: History; draft: boolean; rules: Pick<Proofs, "repoId" | "app" | "required"> }
type Read = () => Source
type Route = "ready" | "queue" | "direct" | "batch"

function review(source: Source, trust: ReviewTrust, target: Check, final: boolean): Check["status"] {
  const rules = final ? source.rules : null
  const { s, history, store } = source
  const { pr, evidence } = s.input
  if (!isDeepStrictEqual(trust, s.input.trust) || target.repoId !== trust.repoId || target.pr !== pr.number || target.head !== pr.head) return "failure"
  const attempt = evidence.attempts[0]
  if (["queued", "in_progress"].includes(attempt.status)) {
    return judgePublishProof(pr, trust, evidence).status === "pending" ? "in_progress" : "failure"
  }
  // 같은 범위의 건너뜀도 원래 요청에 연결된 예약과 이력을 확인한다.
  const original = evidence.attempts.find((a) => a.published.result !== "skipped")
  const fallback = original?.published.result === "usage_exhausted"
  if (fallback && s.storage !== "available") return "failure"
  if (fallback && original.published.requestId === undefined && verifyPublish(s.input).status === "warning" && judgePublishProof(pr, trust, evidence).status === "unlinked") return "in_progress"
  const linked = fallback ? store.linkedEvidence(s, history) : evidence
  if ("status" in linked || (!fallback && verifyPublish(s.input).status === "failed")) return "failure"
  // 리뷰 검사 자체는 발행 앱과 세대로 따로 확인한다.
  if (
    final &&
    (!rules ||
      rules.repoId !== target.repoId ||
      rules.app !== target.app ||
      !Array.isArray(rules.required) ||
      !rules.required.includes(completion) ||
      !trust.required.every((name) => rules.required.includes(name)))
  )
    return "failure"
  const result = rules
    ? judgeFallbackReview(
        pr,
        trust,
        linked,
        rules.required.filter((name) => name !== completion),
      )
    : judgePublishProof(pr, trust, linked)
  return result.status === "passed" ? "success" : result.status === "pending" ? "in_progress" : "failure"
}

// PR마다 한 인스턴스를 둔다. 알림과 주기 대조가 같은 갱신 절차를 거친다.
export class CompletionCheck {
  #trust: ReviewTrust
  #app: number
  #pr: number
  #current?: Check

  constructor(trust: ReviewTrust, app: number, pr: number) {
    this.#trust = structuredClone(trust)
    this.#app = app
    this.#pr = pr
  }

  begin(head: string): Check {
    this.#current = { repoId: this.#trust.repoId, pr: this.#pr, head, app: this.#app, name: completion, generation: (this.#current?.generation ?? 0) + 1, status: "in_progress" }
    return { ...this.#current }
  }

  finish(ticket: Check, read: Read) {
    if (!isDeepStrictEqual(ticket, this.#current) || ticket.status !== "in_progress") return null
    let status: Check["status"] = "failure"
    try {
      status = review(read(), this.#trust, ticket, false)
    } catch {
      // 조회 실패도 이전 성공을 무효화한다.
    }
    if (!isDeepStrictEqual(ticket, this.#current)) return null
    this.#current = { ...ticket, status }
    return { ...this.#current }
  }

  current(check: Check) {
    return Number.isSafeInteger(this.#app) && this.#app > 0 && check.status === "success" && isDeepStrictEqual(check, this.#current)
  }

  allows(route: Route, check: Check, source: Source) {
    return this.current(check) && (route === "ready" || source.draft === false) && review(source, this.#trust, check, true) === "success"
  }
}

type Member = { gate: CompletionCheck; check: Check; read: Read; loadRules: () => void }

// 조회가 돌려준 합성 원본은 마지막 조회까지 갱신된다. 예약 저장소는 읽기 전용으로 판정에만 쓴다.
function snapshot(sources: Source[]) {
  const rows = structuredClone(sources.map(({ s, history, draft, rules }) => ({ s, history, draft, rules })))
  return rows.map((row, i) => ({ ...row, store: sources[i].store }))
}

export function runIfReady(route: Route, members: Member[], send: (heads: string[]) => void) {
  if (!members.length || (route !== "batch" && members.length !== 1)) return
  try {
    const sources = members.map((m) => m.read())
    for (const member of members) member.loadRules()
    // 여기부터 전송까지는 조회 콜백을 실행하지 않는다.
    const rows = snapshot(sources)
    if (!members.every((m, i) => m.gate.allows(route, m.check, rows[i]))) return
  } catch {
    return
  }
  send(members.map((m) => m.check.head))
}

type Stage = "claude" | "guards" | "dual" | "replacement" | "active" | "restored" | "silent"
export type Proofs = {
  repoId: number
  app: number
  required: string[]
  guards: boolean
  simulation: boolean
  executionLink: boolean
  history: boolean
  atomicReservation: boolean
  retention: boolean
  draftReview: boolean
  directMergeGuard: boolean
  invalidation: boolean
  incompleteBlocked: boolean
  lookupBlocked: boolean
  claudeBlocked: boolean
}

// 허용한 다음 단계만 반환한다. 복원 도중에도 예약 저장소는 교체하지 않는다.
export function transition(trust: ReviewTrust, app: number, from: Stage, to: Stage, proof: Proofs): boolean {
  if (
    !Number.isSafeInteger(trust.repoId) ||
    trust.repoId <= 0 ||
    proof.repoId !== trust.repoId ||
    !Array.isArray(proof.required) ||
    !trust.required.length ||
    !trust.required.every((name) => name.trim() && proof.required.includes(name)) ||
    proof.retention !== true
  )
    return false
  if (to === "restored") return ["dual", "replacement", "active"].includes(from) && proof.claudeBlocked === true
  if ((from === "restored" && to === "silent") || (from === "silent" && to === "claude")) return proof.claudeBlocked === true
  if (proof.guards !== true) return false
  if (from === "claude" && to === "guards") return proof.claudeBlocked === true
  if (
    !Number.isSafeInteger(app) ||
    app <= 0 ||
    proof.app !== app ||
    proof.simulation !== true ||
    proof.executionLink !== true ||
    proof.history !== true ||
    proof.atomicReservation !== true ||
    proof.draftReview !== true ||
    proof.directMergeGuard !== true ||
    proof.invalidation !== true
  )
    return false
  if (from === "guards" && to === "dual") return proof.claudeBlocked === true
  if (!proof.required.includes(completion) || proof.incompleteBlocked !== true || proof.lookupBlocked !== true) return false
  return (from === "dual" && to === "replacement" && proof.claudeBlocked === true) || (from === "replacement" && to === "active")
}

// 전환과 복원은 발송 허용 여부만 바꾼다. 이미 사용한 키는 같은 저장소에서 계속 조회한다.
export class Rollout {
  #stage: Stage = "claude"
  #trust: ReviewTrust
  #app: number
  readonly store: RequestStore

  constructor(trust: ReviewTrust, app: number, store: RequestStore) {
    this.#trust = structuredClone(trust)
    this.#app = app
    this.store = store
  }

  move(next: Stage, proof: Proofs) {
    if (!transition(this.#trust, this.#app, this.#stage, next, proof)) return false
    this.#stage = next
    return true
  }

  publish(s: Snapshot) {
    if (this.#stage !== "active" || !isDeepStrictEqual(this.#trust, s.input.trust)) return null
    const scope = s.input.evidence.current
    const lease = this.store.lock(scope)
    if (!lease) return null
    try {
      return this.store.reserve(s, lease) ? this.store.send(s, lease) : null
    } finally {
      this.store.release(scope, lease)
    }
  }
}
