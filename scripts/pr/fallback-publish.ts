// 합성 게시 기록을 대조한다. 실행기와 게시자가 독립적으로 인증한 자료만 받으며 외부 쓰기는 없다.
import { judgeFallbackReview, type ReviewEvidence, type ReviewSubject, type ReviewTrust } from "../../skills/orch/scripts/core/fallback-review.ts"
import { buildReview, parseResult, type Part, type Thread } from "./review-report.ts"

type Attempt = ReviewEvidence["attempts"][number]
type Key = ReviewEvidence["latest"]
// 실제 제공자 응답을 해석하는 규격이 아니다. 최종 오류는 모델 본문과 분리한 실행기 값이다.
type Execution = Key & { input: string; index: number; outcome: string; finalError: { code: string } | null; output: string }
export type PublishInput = {
  pr: ReviewSubject
  trust: ReviewTrust
  evidence: ReviewEvidence
  plan: Part[]
  threads: Thread[]
  executions: Execution[]
}
type Verdict = { status: "failed" | "completed" | "skipped" | "warning"; summary: string }
const failed = (summary: string): Verdict => ({ status: "failed", summary })
const same = (a: Key, b: Key) => a.run === b.run && a.attempt === b.attempt
const id = (n: number) => Number.isSafeInteger(n) && n > 0
const sha = (s: string) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s)

// 요청이 아직 없어도 확인할 수 있는 게시 시점의 조건이다. 머지 가능 여부는 큐가 별도로 판정한다.
function trusted({ pr, trust: t, evidence: e }: PublishInput, a: Attempt): boolean {
  const { current: c, after, latest } = e
  const p = a.prepared
  return (
    e.version === 1 &&
    e.complete === true &&
    id(t.repoId) &&
    id(t.publisher) &&
    id(t.codex) &&
    id(t.workflow) &&
    sha(t.blob) &&
    sha(t.tool) &&
    t.repository.trim() !== "" &&
    t.repository === pr.repository &&
    t.path.trim() !== "" &&
    a.workflow === t.workflow &&
    a.path === t.path &&
    a.blob === t.blob &&
    a.tool === t.tool &&
    Array.isArray(t.events) &&
    !!a.event.trim() &&
    t.events.includes(a.event) &&
    (a.event !== "workflow_dispatch" || a.inputPr === pr.number) &&
    id(pr.number) &&
    sha(pr.head) &&
    sha(c.ancestor) &&
    sha(c.base) &&
    c.branch === pr.branch &&
    !!pr.branch &&
    c.baseBranch === pr.base &&
    !!pr.base &&
    c.headRepoId === t.repoId &&
    a.headRepoId === t.repoId &&
    after.baseBranch === c.baseBranch &&
    after.base === c.base &&
    p.base === c.base &&
    [a, p, c, after].every((s) => s.repoId === t.repoId && s.pr === pr.number && s.head === pr.head && s.ancestor === c.ancestor) &&
    id(latest.run) &&
    id(latest.attempt) &&
    [a, p, a.published, after].every((k) => same(k, latest)) &&
    a.status === "success" &&
    e.blockingFindings === 0 &&
    e.unresolvedThreads === 0
  )
}

function classify(x: Execution, threads: Thread[], a: Attempt) {
  if (x.outcome === "failure" && x.finalError?.code === "usage_exhausted" && x.output === "" && !threads.length) return "usage_exhausted"
  if (x.outcome !== "success" || x.finalError !== null) return null
  const result = parseResult(x.output, threads)
  if (!result.complete || result.previous.length !== threads.length || new Set(result.previous.map((row) => row.id)).size !== threads.length) return null
  const review = buildReview({ result, threads, last: null, files: [], head: a.head, ancestor: a.ancestor, key: x.input, scope: "", model: "Claude" })
  return review.blocking ? null : "completed"
}

function inspect(input: PublishInput): Verdict {
  const { pr, trust, evidence: e, plan, threads, executions } = input
  const a = e.attempts[0]
  if (!Array.isArray(e.attempts) || !trusted(input, a)) return failed("실행 출처나 게시 직전 검토 범위를 확인할 수 없다")
  const pub = a.published
  if (![plan, threads, executions, a.parts].every(Array.isArray)) return failed("부분 자료가 빠졌다")
  if (pub.result === "skipped") {
    if (plan.length || executions.length || threads.length || judgeFallbackReview(pr, trust, e).status !== "passed") return failed("직전 리뷰 완료를 확인할 수 없다")
    return { status: "skipped", summary: "같은 범위의 직전 리뷰 완료를 유지한다" }
  }
  const { count, input: key } = a.prepared
  if (!id(count) || !key.trim() || pub.previous !== undefined || [plan, executions, a.parts].some((rows) => rows.length !== count)) return failed("준비한 부분과 결과 수가 다르다")
  if (!plan.every((part) => Array.isArray(part.threads) && part.threads.every(id))) return failed("앞 지적 배정이 빠졌다")
  const assigned = plan.flatMap((part) => part.threads)
  if (new Set(assigned).size !== assigned.length || assigned.length !== threads.length || threads.some((t) => !assigned.includes(t.id)) || new Set(threads.map((t) => t.id)).size !== threads.length)
    return failed("앞 지적의 검토 범위가 다르다")
  let exhausted = false
  for (let index = 1; index <= count; index++) {
    const part = plan.find((p) => p.number === index)
    const x = executions.find((p) => p.index === index)
    const record = a.parts.find((p) => p.index === index)
    if (!part || !x || !record || !same(x, a) || !same(record, a) || x.input !== key || record.input !== key) return failed("이번 시도의 부분이 빠지거나 섞였다")
    const result = classify(
      x,
      threads.filter((t) => part.threads.includes(t.id)),
      a,
    )
    if (!result || record.result !== result) return failed("부분 검토에 실패했거나 기록과 다르다")
    exhausted ||= result === "usage_exhausted"
  }
  if (!exhausted) {
    if (pub.result !== "completed" || pub.checkId !== undefined || pub.requestId !== undefined || e.check !== undefined) return failed("정상 완료와 소진 증거가 섞였다")
    return { status: "completed", summary: "Claude 리뷰를 마쳤다" }
  }
  const check = e.check
  if (
    pub.result !== "usage_exhausted" ||
    !check ||
    !id(check.id) ||
    check.id !== pub.checkId ||
    check.app !== trust.publisher ||
    check.head !== pr.head ||
    check.name !== "claude-review-quota" ||
    check.conclusion !== "neutral" ||
    check.externalId !== "claude-review-quota:v1:" + pr.number ||
    check.url !== "https://" + trust.repository + "/actions/runs/" + a.run + "/attempts/" + a.attempt
  )
    return failed("이번 시도의 소진 체크를 확인할 수 없다")
  const linked = pub.requestId !== undefined || e.request !== undefined
  if (linked && judgeFallbackReview(pr, trust, e).status === "blocked") return failed("앞 요청과의 연결을 확인할 수 없다")
  return { status: "warning", summary: `Claude 사용량 소진 · PR #${pr.number} · ${pr.head} · 대체 요청 ${linked ? "기존 기록 확인" : "미발송"}` }
}

export function verifyPublish(input: PublishInput): Verdict {
  try {
    return inspect(input)
  } catch {
    return failed("실행 기록이나 모델 출력 형식이 잘못됐다")
  }
}
