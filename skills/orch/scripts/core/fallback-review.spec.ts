import assert from "node:assert/strict"
import { test } from "node:test"
import { evidence, skippedRetry, trust } from "../../tests/fixtures/fallback-review.ts"
import { judgeFallbackReview, type ReviewEvidence } from "./fallback-review.ts"
import { judgeReadiness, type ReadinessPolicy } from "./merge-readiness.ts"

const pr = { number: 1, head: "a".repeat(40), base: "main", branch: "feat-1", draft: true, repository: trust.repository }
const judge = (e: ReviewEvidence) => judgeFallbackReview(pr, trust, e).status

test("정상 부분과 명시한 소진만 있고 요청에 연결된 새 완료가 있으면 통과한다", () => {
  const e = evidence()
  assert.equal(judge(e), "passed")
  e.attempts[0].parts[1].result = "completed"
  e.attempts[0].published = { ...e.latest, result: "completed" }
  delete e.check
  delete e.request
  assert.equal(judge(e), "passed")
})

test("건너뜀은 같은 범위의 바로 앞 완료만 인정하고 실패나 순환을 건너뛰지 않는다", () => {
  const e = evidence()
  const skip = structuredClone(e.attempts[0])
  e.latest = { run: 42, attempt: 1 }
  Object.assign(e.after, e.latest)
  Object.assign(skip, e.latest)
  Object.assign(skip.prepared, e.latest, { count: 0 })
  skip.parts = []
  skip.published = { ...e.latest, result: "skipped", previous: { run: 41, attempt: 2 } }
  e.attempts.unshift(skip)
  assert.equal(judge(e), "passed")
  e.attempts[1].status = "failure"
  assert.equal(judge(e), "blocked")
  e.attempts.splice(1)
  assert.equal(judge(e), "blocked")
  skip.published.previous = e.latest
  e.attempts.push(skip)
  assert.equal(judge(e), "blocked")
})

const changes: [string, (e: ReviewEvidence) => unknown][] = [
  ["같은 커밋의 다른 PR", (e) => e.attempts[0].pr++],
  ["포크", (e) => e.current.headRepoId++],
  ["실행 입력이 없는 수동 실행", (e) => (e.attempts[0].event = "workflow_dispatch")],
  ["다른 워크플로가 복제한 체크", (e) => (e.attempts[0].blob = pr.head)],
  ["앞 시도의 체크", (e) => (e.check!.url = e.check!.url.replace(/2$/, "1"))],
  ["앞 시도의 준비 기록", (e) => e.attempts[0].prepared.attempt--],
  ["앞 시도 일부만 재사용", (e) => e.attempts[0].parts[1].attempt--],
  ["최신 실패 뒤의 옛 성공", (e) => e.latest.run++],
  ["누락된 부분", (e) => e.attempts[0].parts.pop()],
  ["중복 부분", (e) => e.attempts[0].parts[0].index++],
  ["소진과 섞인 인증 실패", (e) => (e.attempts[0].parts[0].result = "authentication_failed")],
  ["일반 API 제한", (e) => (e.attempts[0].parts[1].result = "rate_limit")],
  ["사용량 문구를 인용한 로그", (e) => (e.attempts[0].parts[1].result = "log: usage_exhausted")],
  ["단순 건너뜀", (e) => (e.attempts[0].published.result = "skipped")],
  ["기준 변경으로 달라진 공통 조상", (e) => (e.current.ancestor = pr.head)],
  ["미확인 범위와 빠진 중간 이력", (e) => Reflect.deleteProperty(e.request!.changes[0], "scope")],
  ["기준을 바꿔 검토하고 원복", (e) => (e.request!.changes[0].scope.ancestor = pr.head)],
  ["요청 전부터 있던 완료의 재게시", (e) => (e.request!.before.completedHead = pr.head)],
  ["수동 확인 댓글", (e) => (e.request!.author = "maintainer")],
  ["반응만 있는 댓글", (e) => (e.request!.changes[0].body = "👍")],
  ["출처가 다른 앱", (e) => e.request!.changes[0].app++],
  ["같은 커밋의 별개 요청", (e) => e.request!.changes[0].requestId++],
  ["요청보다 앞서 시작한 작업", (e) => e.request!.changes[0].started--],
  ["변경 순서 누락", (e) => e.request!.changes[0].sequence++],
  [
    "최신 한도 소진",
    (e) => {
      const a = e.request!.changes[0]
      e.request!.changes.push({ ...a, sequence: 9, body: a.body.replace("completed", "quota") })
    },
  ],
  ["조회 중 발생한 재실행", (e) => e.after.attempt++],
  ["조회 중 이동한 기준 브랜치", (e) => (e.after.base = pr.head)],
  ["조회 도중 변경된 head", (e) => (e.current.head = "f".repeat(40))],
  ["다른 검사만 성공", (e) => (e.requiredChecks[0].name = "unrelated")],
  ["앞 커밋의 검사 성공", (e) => (e.requiredChecks[0].head = "b".repeat(40))],
  ["필수 검사 실패", (e) => (e.requiredChecks[0].conclusion = "FAILURE")],
  ["차단 지적", (e) => e.blockingFindings++],
  ["스레드 재개", (e) => e.unresolvedThreads++],
  ["일부 페이지만 조회", (e) => (e.complete = false)],
]
for (const [title, change] of changes)
  test("완료를 거부한다 · " + title, () => {
    const e = evidence()
    change(e)
    assert.equal(judge(e), "blocked")
  })

test("같은 댓글에서 요청 뒤 진행 중이던 작업이 완료로 바뀌면 대기를 끝낸다", () => {
  const e = evidence()
  const a = e.request!.changes[0]
  const done = { ...a, sequence: 9 }
  a.body = a.body.replace("completed", "in_progress")
  assert.equal(judge(e), "pending")
  e.request!.changes.push(done)
  assert.equal(judge(e), "passed")
})

test("Draft 준비됨도 로그 한도, 앞 커밋 한도, 확인 댓글과 회차 상한으로 실패를 넘길 수 없다", () => {
  const policy: ReadinessPolicy = {
    reviewTrust: trust,
    required: ["CI"],
    allowFail: [],
    allowNoChecks: false,
    review: { checks: ["CI"] },
    integrationRules: [],
    migrationDirs: {},
    privateWords: false,
  }
  const e = evidence()
  e.attempts[0].status = "failure"
  const result = judgeReadiness(
    {
      pr,
      facts: {
        reviewEvidence: { ok: true, value: e },
        checks: { ok: true, value: [{ name: "CI", status: "COMPLETED", conclusion: "FAILURE" }] },
        reviewQuota: { ok: true, value: ["CI"] },
        inheritedReviewQuota: { ok: true, value: ["CI"] },
        reviewQuotaConfirmed: { ok: true, value: true },
      },
    },
    policy,
    { scope: "light", only: ["ci", "review"], reviewCapAck: "yes" },
  )
  assert.deepEqual(
    result.reasons.map((r) => [r.code, r.stage]),
    [
      ["ci-failed", "ready"],
      ["review-blocked", "ready"],
    ],
  )
})

test("같은 실행을 재시도해 건너뛰면 앞 시도의 소진으로 대체 완료를 인정하지 않는다", () => {
  const e = evidence()
  skippedRetry(e)
  assert.equal(judge(e), "blocked")
})

test("묶음 구성 PR의 라벨에 필요한 검사를 확인하지 못하면 리뷰 완료로 통과할 수 없다", () => {
  const policy: ReadinessPolicy = {
    reviewTrust: trust,
    required: ["CI"],
    requiredRules: [{ label: "full", paths: null, require: ["integration"] }],
    allowFail: [],
    allowNoChecks: false,
    review: null,
    integrationRules: [],
    migrationDirs: {},
    privateWords: false,
  }
  const e = evidence()
  const result = judgeReadiness({ pr, facts: { labels: { ok: true, value: ["full"] }, reviewEvidence: { ok: true, value: e }, checks: { ok: true, value: [] } } }, policy, {
    scope: "light",
    only: ["ci", "review"],
    batchMember: { head: pr.head },
  })
  assert.ok(result.reasons.some((r) => r.text.includes("필수 검사")))
})
