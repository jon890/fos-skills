import assert from "node:assert/strict"
import { test } from "node:test"
import { evidence, skippedRetry, trust } from "../../skills/orch/tests/fixtures/fallback-review.ts"
import { judgeFallbackReview } from "../../skills/orch/scripts/core/fallback-review.ts"
import { verifyPublish, type PublishInput } from "./fallback-publish.ts"

const clean = { complete: true, summary: "usage_exhausted 인용", findings: [], previous: [] }

function sample(): PublishInput {
  const e = evidence()
  delete e.request
  delete e.attempts[0].published.requestId
  return {
    pr: { number: 1, head: e.current.head, branch: "feat-1", base: "main", repository: trust.repository },
    trust,
    evidence: e,
    threads: [],
    plan: [
      { number: 1, threads: [] },
      { number: 2, threads: [] },
    ],
    executions: [
      { ...e.latest, index: 1, input: "changes", outcome: "success", finalError: null, output: JSON.stringify(clean) },
      { ...e.latest, index: 2, input: "changes", outcome: "failure", finalError: { code: "usage_exhausted" }, output: "" },
    ],
  }
}

test("정상 부분과 명시적 소진만 섞이면 대상과 미발송 상태를 경고하고 큐는 완료로 보지 않는다", () => {
  const x = sample()
  const before = structuredClone(x)
  x.executions.reverse()
  const verdict = verifyPublish(x)
  assert.deepEqual(verdict, { status: "warning", summary: `Claude 사용량 소진 · PR #1 · ${x.pr.head} · 대체 요청 미발송` })
  assert.deepEqual(x.evidence, before.evidence)
  assert.equal(judgeFallbackReview(x.pr, trust, x.evidence).status, "blocked")
})

function normal() {
  const x = sample()
  const e = x.evidence
  x.executions[1] = { ...x.executions[0], index: 2 }
  e.attempts[0].parts[1].result = "completed"
  e.attempts[0].published = { ...e.latest, result: "completed" }
  delete e.check
  return x
}

test("정상 출력에 소진을 인용해도 일반 완료로 큐를 통과한다", () => {
  const x = normal()
  assert.equal(verifyPublish(x).status, "completed")
  assert.equal(judgeFallbackReview(x.pr, trust, x.evidence).status, "passed")
})

test("재시도에서 새 소진을 입증하고 같은 범위의 앞 요청을 확인한다", () => {
  const x = sample()
  x.evidence = evidence()
  assert.match(verifyPublish(x).summary, /기존 기록 확인/)
  x.evidence.request!.ancestor = x.pr.head
  assert.equal(verifyPublish(x).status, "failed")
})

test("수동 실행은 입력 PR과 준비 시점의 대상이 같아야 한다", () => {
  const x = sample()
  const a = x.evidence.attempts[0]
  a.event = "workflow_dispatch"
  assert.equal(verifyPublish(x).status, "failed")
  a.inputPr = 2
  assert.equal(verifyPublish(x).status, "failed")
  a.inputPr = 1
  assert.equal(verifyPublish(x).status, "warning")
})

for (const code of ["authentication_failed", "rate_limit", "timeout", "log: usage_exhausted", ""])
  test("실행기 최종 오류가 소진이 아니면 거부한다 · " + (code || "빈 코드"), () => {
    const x = sample()
    x.executions[1].finalError = { code }
    assert.equal(verifyPublish(x).status, "failed")
  })

const cases: [string, (x: PublishInput) => unknown][] = [
  ["취소", (x) => (x.executions[1].outcome = "cancelled")],
  ["최종 오류 누락", (x) => (x.executions[1].finalError = null)],
  ["소진과 출력 혼재", (x) => (x.executions[1].output = "usage_exhausted")],
  ["다른 부분의 일반 실패", (x) => (x.executions[0].outcome = "failure")],
  ["잘못된 모델 출력", (x) => (x.executions[0].output = "usage_exhausted")],
  ["미완료", (x) => (x.executions[0].output = JSON.stringify({ ...clean, complete: false }))],
  ["차단 지적", (x) => (x.executions[0].output = JSON.stringify({ ...clean, findings: [{ severity: "P2", path: "a", line: null, title: "오류", body: "수정 필요" }] }))],
  ["부분 누락", (x) => x.executions.pop()],
  ["중복 번호", (x) => (x.executions[1].index = 1)],
  ["앞 시도 실행", (x) => x.executions[1].attempt--],
  ["입력 혼용", (x) => (x.executions[1].input = "old")],
  ["다른 실행", (x) => x.executions[1].run++],
  ["앞 준비", (x) => x.evidence.attempts[0].prepared.attempt--],
  ["앞 게시", (x) => x.evidence.attempts[0].published.attempt--],
  ["다른 부분 기록", (x) => (x.evidence.attempts[0].parts[0].result = "usage_exhausted")],
  ["다른 PR", (x) => x.evidence.attempts[0].pr++],
  ["포크", (x) => x.evidence.current.headRepoId++],
  ["복제한 워크플로", (x) => (x.evidence.attempts[0].blob = x.pr.head)],
  ["다른 실행 도구", (x) => (x.evidence.attempts[0].tool = x.pr.head)],
  ["앞 시도의 체크", (x) => (x.evidence.check!.url = x.evidence.check!.url.replace(/2$/, "1"))],
  ["발행 앱 불일치", (x) => x.evidence.check!.app++],
  ["체크 번호 불일치", (x) => x.evidence.check!.id++],
  ["체크 누락", (x) => delete x.evidence.check],
  ["최신 실패", (x) => (x.evidence.attempts[0].status = "failure")],
  ["최신 실행 중", (x) => (x.evidence.attempts[0].status = "in_progress")],
  ["조회 중 재시도", (x) => x.evidence.after.attempt++],
  ["게시 직전 push", (x) => (x.evidence.after.head = "f".repeat(40))],
  ["공통 조상 변경", (x) => (x.evidence.after.ancestor = x.pr.head)],
  ["불완전한 조회", (x) => (x.evidence.complete = false)],
]
for (const [title, mutate] of cases)
  test("소진 경고를 거부한다 · " + title, () => {
    const x = sample()
    mutate(x)
    assert.equal(verifyPublish(x).status, "failed")
  })

test("건너뜀은 직전 완료만 유지하고 빈 참조와 순환, 실패, 범위 변경을 차단한다", () => {
  const x = normal()
  skippedRetry(x.evidence)
  x.executions = []
  x.plan = []
  assert.equal(verifyPublish(x).status, "skipped")
  const [skip, prior] = x.evidence.attempts
  prior.ancestor = x.pr.head
  assert.equal(verifyPublish(x).status, "failed")
  prior.ancestor = x.evidence.current.ancestor
  x.evidence.attempts.push(structuredClone(prior))
  prior.status = "failure"
  assert.equal(verifyPublish(x).status, "failed")
  x.evidence.attempts = [skip]
  assert.equal(verifyPublish(x).status, "failed")
  skip.published.previous = x.evidence.latest
  x.evidence.attempts.push(skip)
  assert.equal(verifyPublish(x).status, "failed")
})

test("같은 실행의 재시도가 건너뜀으로 앞 소진을 물려받지 않는다", () => {
  const x = sample()
  x.evidence = skippedRetry(evidence())
  x.executions = []
  x.plan = []
  assert.equal(verifyPublish(x).status, "failed")
})

test("정상 부분이 맡은 앞 지적의 답이 없거나 여전히 열려 있으면 소진보다 실패가 우선한다", () => {
  const x = sample()
  x.threads.push({ id: 7, url: "", path: "a", line: null, resolved: true, body: "🟠 **P2** 오류", replies: [] })
  assert.equal(verifyPublish(x).status, "failed")
  x.plan[0].threads = [7]
  assert.equal(verifyPublish(x).status, "failed")
  for (const status of ["open", "fixed"]) {
    x.executions[0].output = JSON.stringify({ ...clean, previous: [{ id: 7, status, note: "검토" }] })
    assert.equal(verifyPublish(x).status, status === "open" ? "failed" : "warning")
  }
})

test("신뢰 목록의 앱이나 부분별 지적 배정이 빠졌으면 미발송 경고도 만들지 않는다", () => {
  const x = sample()
  x.trust = { ...trust, codex: 0 }
  assert.equal(verifyPublish(x).status, "failed")
  x.trust = trust
  Reflect.deleteProperty(x.plan[0], "threads")
  assert.equal(verifyPublish(x).status, "failed")
})

test("필수 CI가 진행 중이면 기존 요청 연결은 확인하되 머지는 막는다", () => {
  const x = sample()
  x.evidence = evidence()
  x.evidence.requiredChecks[0].conclusion = "IN_PROGRESS"
  assert.equal(verifyPublish(x).status, "warning")
  assert.equal(judgeFallbackReview(x.pr, trust, x.evidence).status, "blocked")
})

test("건너뜀은 열린 P3를 허용하되 열린 차단 지적과 닫힌 뒤 확인하지 못한 지적은 막는다", () => {
  const x = normal()
  skippedRetry(x.evidence)
  x.executions = []
  x.plan = []
  x.threads = [{ id: 7, url: "", path: "a", line: null, resolved: false, body: "🟡 **P3** 권고", replies: [] }]
  assert.equal(verifyPublish(x).status, "skipped")
  x.threads[0].body = "🟠 **P2** 오류"
  assert.equal(verifyPublish(x).status, "failed")
  x.threads[0].resolved = true
  assert.equal(verifyPublish(x).status, "failed")
})

test("소진된 부분도 열린 P3만 맡으면 경고하고 차단 지적은 거부한다", () => {
  const x = sample()
  x.threads = [{ id: 7, url: "", path: "a", line: null, resolved: false, body: "🟡 **P3** 권고", replies: [] }]
  x.plan[1].threads = [7]
  assert.equal(verifyPublish(x).status, "warning")
  x.threads[0].body = "🟠 **P2** 오류"
  assert.equal(verifyPublish(x).status, "failed")
  x.threads[0].resolved = true
  assert.equal(verifyPublish(x).status, "failed")
})

test("모델이 앞 지적의 상태를 배열로 보내면 재확인에 실패한다", () => {
  const x = sample()
  x.threads = [{ id: 7, url: "", path: "a", line: null, resolved: true, body: "🟠 **P2** 오류", replies: [] }]
  x.plan[0].threads = [7]
  x.executions[0].output = JSON.stringify({ ...clean, previous: [{ id: 7, status: ["open"], note: "확인" }] })
  assert.equal(verifyPublish(x).status, "failed")
})

test("준비 뒤 기준 브랜치만 전진하고 공통 조상과 현재 조회가 같으면 경고를 유지한다", () => {
  const x = sample()
  x.evidence.current.base = x.evidence.after.base = "f".repeat(40)
  assert.equal(verifyPublish(x).status, "warning")
  x.evidence.after.base = "b".repeat(40)
  assert.equal(verifyPublish(x).status, "failed")
})
