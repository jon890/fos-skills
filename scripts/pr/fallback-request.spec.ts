import assert from "node:assert/strict"
import { test } from "node:test"
import { evidence, trust } from "../../skills/orch/tests/fixtures/fallback-review.ts"
import { RequestStore, type Snapshot, type History } from "./fallback-request.ts"

function sample(head?: string) {
  const e = evidence(1, head)
  const { before, changes, state: _, ...raw } = e.request!
  const comment = { ...raw, kind: "request" as const }
  delete e.request
  delete e.attempts[0].published.requestId
  const s: Snapshot = {
    storage: "available",
    comments: [],
    before,
    movement: 4,
    input: {
      pr: { number: 1, head: e.current.head, branch: e.current.branch, base: "main", repository: trust.repository },
      trust,
      evidence: e,
      threads: [],
      plan: [1, 2].map((number) => ({ number, threads: [] })),
      executions: [
        { ...e.latest, index: 1, input: "changes", outcome: "success", finalError: null, output: JSON.stringify({ complete: true, summary: "정상", findings: [], previous: [] }) },
        { ...e.latest, index: 2, input: "changes", outcome: "failure", finalError: { code: "usage_exhausted" }, output: "" },
      ],
    },
  }
  const history: History = { last: 8, changes }
  const store = new RequestStore()
  const scope = e.current
  const lease = store.lock(scope)!
  const receipt = { ...e.latest, scope: structuredClone(changes[0].scope), id: comment.id, created: comment.created }
  return { store, scope, lease, s, comment, receipt, history }
}

function sent() {
  const x = sample()
  const { store, lease, s, comment, receipt } = x
  assert.ok(store.reserve(s, lease))
  const post = store.send(s, lease)
  assert.equal(post?.body, comment.body)
  assert.equal(post?.run, receipt.run)
  assert.equal(store.send(s, lease), null)
  s.comments.push(comment)
  return x
}

function confirmed() {
  const x = sent()
  assert.ok(x.store.confirm(x.s, x.lease, x.receipt))
  x.s.input.evidence.attempts[0].published.requestId = x.receipt.id
  return x
}

test("동시에 같은 키를 선점하면 한 실행만 예약하고 잠금 만료 뒤에는 누구도 다시 발송하지 못한다", async () => {
  const { store, scope, lease, s } = sample()
  store.release(scope, lease)
  const locks = await Promise.all([scope, { ...scope, ancestor: scope.base }].map(async (c) => store.lock(c)))
  const [first, second] = locks
  assert.ok(first)
  assert.equal(second, null)
  assert.ok(store.reserve(s, first))
  assert.equal(store.reserve(s, first), false)
  store.release(scope, first)
  const next = store.lock(scope)!
  store.release(scope, first)
  assert.equal(store.lock(scope), null)
  assert.equal(store.reserve(s, next), false)
  assert.equal(store.send(s, first), null)
  assert.equal(store.send(s, next), null)
})

test("응답 유실 뒤 원 실행의 게시 기록과 댓글을 대조해 확정하고 삭제돼도 재발송하지 않는다", () => {
  const { store, scope, lease, s, receipt, history } = sent()
  store.release(scope, lease)
  const next = store.lock(scope)!
  assert.equal(store.judge(s, history).status, "blocked")
  assert.equal(store.confirm(s, lease, receipt), false)
  assert.equal(store.confirm(s, next, { ...receipt, attempt: 1 }), false)
  assert.equal(store.confirm(s, next, { ...receipt, id: 28 }), false)
  assert.ok(store.confirm(s, next, receipt))
  s.input.evidence.attempts[0].published.requestId = receipt.id
  assert.equal(store.judge(s, history).status, "passed")
  s.comments = []
  assert.equal(store.judge(s, history).status, "blocked")
  assert.equal(store.reserve(s, next), false)
  assert.equal(store.send(s, next), null)
})

test("발송 여부와 기록을 모두 잃으면 빈 댓글 목록만으로 복구하거나 재발송하지 않는다", () => {
  const { store, scope, lease, s, history } = sent()
  s.comments = []
  store.release(scope, lease)
  const next = store.lock(scope)!
  assert.equal(store.reserve(s, next), false)
  assert.equal(store.send(s, next), null)
  assert.equal(store.judge(s, history).status, "blocked")
})

const invalid: [string, (x: ReturnType<typeof sample>) => unknown][] = [
  ["커밋 불명인 실제 요청", (x) => x.s.comments.push({ ...x.comment, head: "" })],
  ["저장소 장애", (x) => (x.s.storage = "unavailable")],
  ["기록 유실", (x) => (x.s.storage = "lost")],
  ["출처 불명인 실제 요청", (x) => x.s.comments.push({ ...x.comment, author: "unknown" })],
  ["조회 누락", (x) => (x.s.input.evidence.complete = false)],
  ["새 커밋", (x) => (x.s.input.pr.head = x.scope.base)],
  ["최신 실행 변경", (x) => x.s.input.evidence.after.run++],
  ["일반 오류", (x) => (x.s.input.executions[1].finalError = { code: "timeout" })],
  ["직전 상태 누락", (x) => (x.s.before.sequence = -1)],
]
for (const [name, mutate] of invalid)
  test("예약과 발송 직전에 다시 확인해 막는다 · " + name, () => {
    const x = sample()
    const y = sample()
    assert.ok(y.store.reserve(y.s, y.lease))
    mutate(x)
    mutate(y)
    assert.equal(x.store.reserve(x.s, x.lease), false)
    assert.equal(y.store.send(y.s, y.lease), null)
  })

function progress() {
  const x = confirmed()
  const h = x.history
  const row = h.changes[0]
  h.changes = [{ ...row, body: row.body.replace("completed", "in_progress") }]
  assert.equal(x.store.judge(x.s, h).status, "pending")
  h.changes.unshift({ ...row, sequence: ++h.last })
  return x
}

test("같은 댓글의 진행과 완료를 원본 순서로 정렬하고 중복 전달을 제거한다", () => {
  const { store, s, history } = progress()
  history.changes.push(structuredClone(history.changes[0]))
  assert.equal(store.judge(s, history).status, "passed")
  assert.equal(s.input.evidence.request, undefined)
})

test("요청 전부터 같은 커밋에 있던 완료 값을 다시 올려도 인정하지 않는다", () => {
  const { store, s, lease, receipt, comment, history } = sample()
  s.before.completedHead = comment.head
  assert.ok(store.reserve(s, lease))
  assert.ok(store.send(s, lease))
  s.comments.push(comment)
  assert.ok(store.confirm(s, lease, receipt))
  s.input.evidence.attempts[0].published.requestId = receipt.id
  s.before.completedHead = null
  assert.equal(store.judge(s, history).status, "blocked")
})

for (const status of ["failed", "usage_exhausted", "in_progress"])
  test("완료 뒤 최신 상태로 앞 성공을 무효화한다 · " + status, () => {
    const { store, s, history } = confirmed()
    const row = history.changes[0]
    history.changes.push({ ...row, sequence: ++history.last, body: row.body.replace("completed", status) })
    assert.equal(store.judge(s, history).status, "blocked")
  })

const failures: [string, (x: ReturnType<typeof confirmed>, row: History["changes"][number]) => unknown][] = [
  ["다른 요청", (_, row) => row.requestId++],
  ["요청 전 작업", (_, row) => (row.task = 6)],
  ["시작 순서 동률", (_, row) => (row.started = 100)],
  ["다른 앱", (_, row) => row.app++],
  ["다른 작성자", (_, row) => (row.author = "user")],
  ["잘못된 요청 원문", (x) => (x.comment.body = "인용 " + x.comment.body)],
  ["다른 댓글", (x) => x.comment.id++],
  ["사람의 승인", (_, row) => (row.body = "확인했습니다")],
  ["반응", (_, row) => (row.body = "👍")],
  ["검토 범위 축소", (_, row) => (row.scope!.ancestor = row.scope!.head)],
  ["실제 범위와 이동 이력 모두 누락", (_, row) => delete row.scope],
  ["앱 이력 끝 누락", (x) => x.history.last++],
  ["앱 이력 중간 누락", (x, row) => (row.sequence = ++x.history.last)],
  ["같은 순번에 다른 값", (x, row) => x.history.changes.push({ ...row, task: 9 })],
  ["필수 검사 실패", (x) => (x.s.input.evidence.requiredChecks[0].conclusion = "FAILURE")],
]
for (const [name, mutate] of failures)
  test("연결된 완료를 확인할 수 없으면 막는다 · " + name, () => {
    const x = confirmed()
    mutate(x, x.history.changes[0])
    assert.equal(x.store.judge(x.s, x.history).status, "blocked")
  })

test("작업 범위가 없으면 모든 이동을 복원하고 중간에 범위를 좁혔다가 되돌렸어도 막는다", () => {
  const { store, s, scope, history } = confirmed()
  const row = history.changes[0]
  delete row.scope
  const middle = { ...scope, sequence: 5, baseBranch: "other" }
  const end = { ...scope, sequence: 6 }
  s.movement = 6
  history.movements = { last: 6, rows: [end, middle] }
  assert.equal(store.judge(s, history).status, "passed")
  middle.ancestor = scope.base
  assert.equal(store.judge(s, history).status, "blocked")
  history.movements.rows = [end]
  assert.equal(store.judge(s, history).status, "blocked")
  history.movements.rows = []
  assert.equal(store.judge(s, history).status, "blocked")
})

test("인용과 표식 복사는 실제 요청에 포함하지 않는다", () => {
  const { store, lease, s, comment } = sample()
  s.comments.push({ ...comment, kind: "copy" })
  assert.ok(store.reserve(s, lease))
  assert.ok(store.send(s, lease))
})

test("다른 범위의 게시 기록은 같은 실행과 댓글 번호여도 복구에 쓰지 않는다", () => {
  const { store, lease, s, receipt } = sent()
  assert.equal(store.confirm(s, lease, { ...receipt, scope: { ...receipt.scope, pr: 2 } }), false)
})

test("새 시도의 소진을 다시 입증해야 원래 요청을 재사용한다", () => {
  const { store, s, history } = confirmed()
  const e = s.input.evidence
  const a = e.attempts[0]
  for (const item of [e.latest, e.after, a, a.prepared, a.published, ...a.parts, ...s.input.executions]) item.attempt++
  assert.equal(store.judge(s, history).status, "blocked")
  e.check!.url = e.check!.url.replace("attempts/2", "attempts/3")
  delete a.published.requestId
  assert.equal(store.judge(s, history).status, "blocked")
  a.published.requestId = 28
  assert.equal(store.judge(s, history).status, "blocked")
  a.published.requestId = 27
  assert.equal(store.judge(s, history).status, "passed")
  s.input.executions[1].finalError = null
  assert.equal(store.judge(s, history).status, "blocked")
})

test("새 커밋에는 새 소진 증거로 별도 요청을 예약할 수 있다", () => {
  const { store, comment: old } = confirmed()
  const { scope, s, comment, receipt, history } = sample("f".repeat(40))
  s.comments.push(old)
  comment.id = receipt.id = history.changes[0].requestId = 29
  const lease = store.lock(scope)!
  assert.ok(store.reserve(s, lease))
  assert.equal(store.send(s, lease)?.head, scope.head)
  s.comments.push(comment)
  assert.ok(store.confirm(s, lease, receipt))
  s.input.evidence.attempts[0].published.requestId = receipt.id
  assert.equal(store.judge(s, history).status, "passed")
})
