// 게시자와 수집기가 각각 인증한 읽기 전용 자료다. PR 본문이나 실행 로그에서 만들지 않는다.
// attempts는 진행 중과 실패를 포함한 최신순이다. 건너뜀은 바로 다음 원본만 가리킬 수 있다.
type Key = { run: number; attempt: number }
type Scope = { repoId: number; pr: number; head: string; ancestor: string }
type Source = { workflow: number; path: string; blob: string; tool: string }
export type ReviewTrust = Source & { repository: string; repoId: number; publisher: number; codex: number; events: string[]; required: string[] }
type Attempt = Key &
  Source &
  Scope & {
    headRepoId: number
    event: string
    inputPr?: number
    status: string
    prepared: Key & Scope & { base: string; input: string; count: number }
    parts: (Key & { input: string; index: number; result: string })[]
    published: Key & { result: string; checkId?: number; requestId?: number; previous?: Key }
  }
type Change = {
  sequence: number
  commentId: number
  app: number
  author: string
  task: number
  requestId: number
  started: number
  body: string
  scope: Scope
}
type Request = Scope & {
  id: number
  author: string
  publisher: number
  body: string
  state: string
  before: { sequence: number; task: number | null; completedHead: string | null }
  created: number
  changes: Change[]
}
export type ReviewEvidence = {
  version: 1
  current: Scope & { headRepoId: number; base: string; branch: string; baseBranch: string }
  // 조회를 마칠 때 다시 얻은 대상과 실행이다. 두 조회 사이에 바뀌면 다시 시작한다.
  after: Scope & Key & { base: string; baseBranch: string }
  latest: Key
  attempts: Attempt[]
  check?: { id: number; app: number; head: string; name: string; conclusion: string; externalId: string; url: string }
  request?: Request
  // 모든 페이지와 현재 범위를 다시 확인한 뒤에만 채운다. 누락과 조회 실패는 통과시키지 않는다.
  complete: boolean
  labels: string[]
  files: string[]
  requiredChecks: { name: string; conclusion: string; head: string }[]
  blockingFindings: number
  unresolvedThreads: number
}
export type ReviewSubject = { number: number; head: string; branch: string; base: string; repository?: string }
type Decision = { status: "blocked" | "pending" | "passed"; text: string }
const block = (text: string): Decision => ({ status: "blocked", text })
const pending = (text: string): Decision => ({ status: "pending", text })
const id = (n: number) => Number.isSafeInteger(n) && n > 0
const sha = (s: string) => typeof s === "string" && /^[\da-f]{40}$/.test(s)
const same = (a: Key, b: Key) => a.run === b.run && a.attempt === b.attempt
const matches = (a: Scope, b: Scope) => a.repoId === b.repoId && a.pr === b.pr && a.head === b.head && a.ancestor === b.ancestor

function validAttempt(t: ReviewTrust, c: Scope, a: Attempt): boolean {
  return (
    id(a.run) &&
    id(a.attempt) &&
    a.headRepoId === t.repoId &&
    matches(a, c) &&
    a.workflow === t.workflow &&
    a.path === t.path &&
    a.blob === t.blob &&
    a.tool === t.tool &&
    Array.isArray(t.events) &&
    t.events.includes(a.event) &&
    (a.event !== "workflow_dispatch" || a.inputPr === c.pr) &&
    same(a, a.prepared) &&
    matches(a.prepared, c) &&
    sha(a.prepared.base) &&
    same(a, a.published)
  )
}

// 부분의 결과는 실행기가 완결성과 차단 지적까지 검사해 분류한 값이다. 일반 실패가 소진보다 우선한다.
function resultOf(a: Attempt): string | null {
  const { input, count } = a.prepared
  if (!input?.trim() || !id(count) || a.parts.length !== count) return null
  const seen = new Set<number>()
  for (const p of a.parts) {
    if (!same(a, p) || p.input !== input || !id(p.index) || p.index > count || seen.has(p.index) || !["completed", "usage_exhausted"].includes(p.result)) return null
    seen.add(p.index)
  }
  return a.parts.some((p) => p.result === "usage_exhausted") ? "usage_exhausted" : "completed"
}

function codexResult(r: Request, t: ReviewTrust, c: Scope): Decision {
  const marker = "<!-- orch-bot-review-request:" + c.head + " -->"
  if (
    !matches(r, c) ||
    !id(r.id) ||
    r.state !== "confirmed" ||
    r.author !== "github-actions[bot]" ||
    r.publisher !== t.publisher ||
    !["@codex review\n" + marker, "@codex review\n\n" + marker].includes(r.body.trim().replaceAll("\r\n", "\n"))
  )
    return block("대체 요청의 원문이나 검토 범위가 다르다")
  const before = r.before
  if (!Number.isSafeInteger(before.sequence) || before.sequence < 0 || !id(r.created) || !(before.task === null || id(before.task)) || !(before.completedHead === null || sha(before.completedHead)))
    return block("요청 전 상태를 확인할 수 없다")
  let seq = before.sequence
  const first = r.changes[0]
  if (!Array.isArray(r.changes)) return block("대체 리뷰 이력을 확인할 수 없다")
  if (!first) return pending("대체 리뷰의 시작을 기다린다")
  let status = ""
  for (const change of r.changes) {
    if (
      change.sequence !== ++seq ||
      !id(change.commentId) ||
      change.app !== t.codex ||
      change.author !== "chatgpt-codex-connector[bot]" ||
      change.requestId !== r.id ||
      !id(change.task) ||
      change.task === before.task ||
      change.task !== first.task ||
      !id(change.started) ||
      change.started <= r.created ||
      change.started !== first.started ||
      !matches(change.scope, c)
    )
      return block("대체 리뷰의 요청, 작업 순서 또는 실제 검토 범위가 다르다")
    const states = [...change.body.matchAll(/^<!-- codex-review-state:v1 (.+) -->\r?$/gm)]
    if (states.length !== 1 || change.body.split("<!-- codex-review-state:").length !== 2) return block("대체 리뷰 상태를 확인할 수 없다")
    const state = JSON.parse(states[0][1]).code_review
    if (state.commit_sha !== c.head || !["queued", "in_progress", "completed"].includes(state.status) || status === "completed") return block("대체 리뷰가 실패했거나 완료 근거가 맞지 않는다")
    status = state.status
  }
  if (status !== "completed") return pending("대체 리뷰가 진행 중이다")
  if (before.completedHead === c.head && r.changes.length === 1) return block("요청 전 완료 상태를 다시 게시했다")
  return { status: "passed", text: "Codex 대체 리뷰 완료" }
}

type Proof = Decision | { status: "unlinked"; text: string }

// 게시 직후에는 요청이 아직 없을 수 있다. 건너뜀으로 참조한 앞 실행은 완료 근거까지 필요하다.
function proof(pr: ReviewSubject, t: ReviewTrust, e: ReviewEvidence): Proof {
  const c = e.current
  if (
    e.version !== 1 ||
    e.complete !== true ||
    !id(t.repoId) ||
    !id(t.publisher) ||
    !id(t.codex) ||
    !id(t.workflow) ||
    !sha(t.blob) ||
    !sha(t.tool) ||
    !t.path?.trim() ||
    !t.repository?.trim() ||
    t.repository !== pr.repository ||
    c.repoId !== t.repoId ||
    c.headRepoId !== t.repoId ||
    !id(c.pr) ||
    c.pr !== pr.number ||
    !sha(c.head) ||
    c.head !== pr.head ||
    !matches(e.after, c) ||
    !same(e.after, e.latest) ||
    e.after.base !== c.base ||
    e.after.baseBranch !== c.baseBranch ||
    !sha(c.ancestor) ||
    !sha(c.base) ||
    !c.branch ||
    c.branch !== pr.branch ||
    !c.baseBranch ||
    c.baseBranch !== pr.base
  )
    return block("현재 PR과 검토 범위 또는 신뢰 설정을 확인할 수 없다")
  if (e.blockingFindings !== 0 || e.unresolvedThreads !== 0) return block("차단 지적 또는 미해결 리뷰 스레드가 있다")
  let skippedRetry = false
  let expected = e.latest
  const seen = new Set<string>()
  for (const a of e.attempts) {
    const key = a.run + "/" + a.attempt
    if (!same(a, expected) || seen.has(key)) return block("최신 실행이나 건너뜀 참조가 다르다")
    seen.add(key)
    if (a.status === "in_progress" || a.status === "queued") return pending("Claude 리뷰가 진행 중이다")
    if (a.status !== "success" || !validAttempt(t, c, a)) return block("Claude 실행의 출처나 시도가 다르다")
    const pub = a.published
    if (pub.result === "skipped" && pub.previous && pub.checkId === undefined && pub.requestId === undefined && a.parts.length === 0 && a.prepared.count === 0) {
      // 별개 실행의 건너뜀은 앞 완료를 이어 쓴다. 재시도는 그 시도에서 소진을 다시 입증해야 한다.
      skippedRetry ||= a.attempt > 1 || a.run === pub.previous.run
      expected = pub.previous
      continue
    }
    if (pub.previous || resultOf(a) !== pub.result) return block("Claude 리뷰 일부가 실패했거나 이번 시도에 빠졌다")
    if (pub.result === "completed") {
      if (pub.checkId !== undefined || pub.requestId !== undefined) return block("정상 완료와 소진 게시 기록이 섞였다")
      return { status: "passed", text: "Claude 리뷰 완료" }
    }
    if (skippedRetry) return block("재시도에서 사용량 소진을 다시 확인하지 못했다")
    const check = e.check
    if (
      pub.result !== "usage_exhausted" ||
      !check ||
      !id(check.id) ||
      check.id !== pub.checkId ||
      check.app !== t.publisher ||
      check.head !== c.head ||
      check.name !== "claude-review-quota" ||
      check.conclusion !== "neutral" ||
      check.externalId !== "claude-review-quota:v1:" + c.pr ||
      check.url !== "https://" + t.repository + "/actions/runs/" + a.run + "/attempts/" + a.attempt
    )
      return block("이번 시도의 사용량 소진 증거가 맞지 않는다")
    if (a === e.attempts[0] && e.request === undefined && pub.requestId === undefined) return { status: "unlinked", text: "게시 기록에 연결된 대체 요청이 없다" }
    if (!e.request || pub.requestId !== e.request.id) return block("게시 기록에 연결된 대체 요청이 없다")
    return codexResult(e.request, t, c)
  }
  return block("참조한 리뷰의 완료 기록이 없다")
}

export function judgePublishProof(pr: ReviewSubject, trust: ReviewTrust, evidence: ReviewEvidence): Proof {
  try {
    return proof(pr, trust, evidence)
  } catch {
    return block("리뷰 증거 형식이 올바르지 않다")
  }
}

export function judgeFallbackReview(pr: ReviewSubject, trust: ReviewTrust, evidence: ReviewEvidence, required: readonly string[] = []): Decision {
  try {
    if (
      !trust.required.length ||
      ![...trust.required, ...required].every((name) => name.trim() && evidence.requiredChecks.some((row) => row.name === name)) ||
      !evidence.requiredChecks.every((row) => row.name.trim() && row.head === evidence.current.head && row.conclusion === "SUCCESS")
    )
      return block("필수 검사 통과를 확인할 수 없다")
    const result = proof(pr, trust, evidence)
    return result.status === "unlinked" ? block(result.text) : result
  } catch {
    return block("리뷰 증거 형식이 올바르지 않다")
  }
}
