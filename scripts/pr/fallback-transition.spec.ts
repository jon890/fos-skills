import assert from "node:assert/strict"
import { test } from "node:test"
import { trust } from "../../skills/orch/tests/fixtures/fallback-review.ts"
import { confirmed, sample } from "./fallback-sample.ts"
import { Rollout, CompletionCheck, completion, runIfReady, transition, type Proofs } from "./fallback-transition.ts"

const app = 51
const routes = ["ready", "queue", "direct", "batch"] as const

function fixture(x = confirmed()) {
  const gate = new CompletionCheck(trust, app, x.scope.pr)
  const source = { ...x, draft: false, rules: structuredClone(proof) }
  const read = () => source
  const refresh = () => gate.finish(gate.begin(x.scope.head), read)!
  const check = refresh()
  const member = { gate, read, check, loadRules: (): void => {} }
  const calls: string[][] = []
  const run = (route: (typeof routes)[number]) => runIfReady(route, [member], (heads) => calls.push(heads))
  return { ...source, source, refresh, member, calls, run, e: x.s.input.evidence }
}

function normal() {
  const x = sample()
  const { evidence: e, executions } = x.s.input
  executions[1] = { ...executions[0], index: 2 }
  e.attempts[0].parts[1].result = "completed"
  e.attempts[0].published = { ...e.latest, result: "completed" }
  delete e.check
  return x
}

test("Claude 정상 완료와 예약에 연결된 대체 완료는 지정 앱의 검사와 각 경로를 통과한다", () => {
  for (const x of [fixture(normal()), fixture()]) {
    const { check } = x.member
    assert.deepEqual([check.name, check.app, check.head, check.status], [completion, app, x.scope.head, "success"])
    for (const route of routes) x.run(route)
    assert.deepEqual(
      x.calls,
      routes.map(() => [x.scope.head]),
    )
  }
})

test("다른 부분이 실패하면 소진 기록과 대체 완료가 있어도 필수 리뷰 검사는 실패한다", () => {
  const x = confirmed()
  x.s.input.executions[0].outcome = "failure"
  assert.equal(fixture(x).member.check.status, "failure")
})

test("CI가 진행 중이어도 리뷰는 마치고 준비 보고는 CI 성공 뒤에만 허용한다", () => {
  const x = confirmed()
  const ci = x.s.input.evidence.requiredChecks[0]
  ci.conclusion = "PENDING"
  const y = fixture(x)
  assert.equal(y.member.check.status, "success")
  y.run("ready")
  assert.deepEqual(y.calls, [])
  ci.conclusion = "SUCCESS"
  y.run("ready")
  assert.deepEqual(y.calls, [[x.scope.head]])
})

test("Draft도 검토를 마쳐야 보고할 수 있고 해제 전에는 머지하지 않는다", () => {
  const x = fixture()
  x.source.draft = true
  x.e.attempts[0].status = "queued"
  x.run("ready")
  assert.deepEqual(x.calls, [])
  x.e.attempts[0].status = "success"
  for (const route of routes) x.run(route)
  assert.deepEqual(x.calls, [[x.scope.head]])
})

type Case = ReturnType<typeof fixture>
const changes: [string, (x: Case) => void][] = [
  ["필수 검사 실패", (x) => (x.e.requiredChecks[0].conclusion = "FAILURE")],
  ["필수 검사 누락", (x) => (x.e.requiredChecks = [])],
  ["기준 변경", (x) => (x.e.current.ancestor = x.e.after.ancestor = x.scope.base)],
  ["다른 PR", (x) => x.s.input.pr.number++],
  ["새 커밋", (x) => (x.s.input.pr.head = x.scope.base)],
  ["재개된 스레드", (x) => x.e.unresolvedThreads++],
  ["차단 지적", (x) => x.e.blockingFindings++],
  ["앱의 최신 실패", (x) => (x.history.changes[0].body = x.history.changes[0].body.replace("completed", "failed"))],
  ["조회 누락", (x) => (x.e.complete = false)],
  [
    "조회 실패",
    (x) =>
      (x.member.read = () => {
        throw new Error()
      }),
  ],
  ["다른 발행 앱", (x) => x.member.check.app++],
  ["다른 저장소", (x) => x.member.check.repoId++],
  ["새 실행", (x) => (x.e.attempts[0].status = "in_progress")],
  ["요청 원문 삭제", (x) => (x.s.comments = [])],
]
for (const [title, change] of changes)
  test("앞 성공이 있어도 준비 보고와 큐·직접·묶음 머지를 호출하지 않는다 · " + title, () => {
    const x = fixture()
    assert.equal(x.member.check.status, "success")
    change(x)
    for (const route of routes) x.run(route)
    assert.deepEqual(x.calls, [])
  })

test("묶음에서 뒤쪽 PR만 실패해도 머지를 요청하지 않는다", () => {
  const a = fixture(),
    b = fixture(confirmed(2))
  b.e.unresolvedThreads++
  runIfReady("batch", [a.member, b.member], () => assert.fail("머지 호출"))
})

test("누락 알림을 대조하면 앞 성공은 즉시 무효가 되고 늦은 완료가 재개된 지적을 덮지 않는다", () => {
  const x = fixture()
  const { gate, read } = x.member
  const old = gate.begin(x.scope.head)
  assert.equal(old.status, "in_progress")
  x.run("direct")
  assert.deepEqual(x.calls, [])
  x.e.unresolvedThreads++
  assert.equal(x.refresh().status, "failure")
  x.e.unresolvedThreads--
  assert.equal(gate.finish(old, read), null)
  assert.equal(
    gate.finish(gate.begin(x.scope.head), () => {
      throw new Error()
    })?.status,
    "failure",
  )
  x.history.changes[0].body = x.history.changes[0].body.replace("completed", "in_progress")
  assert.equal(x.refresh().status, "in_progress")
})

test("기준만 바뀌면 같은 키로 재발송하지 않고 새 커밋은 Claude 판정부터 시작한다", () => {
  const x = fixture()
  x.e.current.ancestor = x.e.after.ancestor = x.scope.base
  assert.equal(x.refresh().status, "failure")
  x.store.release(x.scope, x.lease)
  const retry = sample()
  const lease = x.store.lock(retry.scope)!
  assert.equal(x.store.reserve(retry.s, lease), false)
  assert.equal(x.store.send(retry.s, lease), null)
  const next = sample("f".repeat(40))
  const token = x.store.lock(next.scope)!
  next.s.input.evidence.attempts[0].status = "queued"
  assert.equal(x.store.reserve(next.s, token), false)
  next.s.input.evidence.attempts[0].status = "success"
  assert.ok(x.store.reserve(next.s, token))
  assert.ok(x.store.send(next.s, token))
  assert.equal(x.store.send(next.s, token), null)
})

const proof: Proofs = {
  repoId: trust.repoId,
  app,
  required: ["CI", completion],
  guards: true,
  simulation: true,
  executionLink: true,
  history: true,
  atomicReservation: true,
  retention: true,
  draftReview: true,
  directMergeGuard: true,
  invalidation: true,
  incompleteBlocked: true,
  lookupBlocked: true,
  claudeBlocked: true,
}

test("저장소별 연동 근거가 하나라도 빠지면 모의 성공만으로 전환하지 않는다", () => {
  for (const key of Object.keys(proof) as (keyof Proofs)[]) {
    const bad = { ...proof, [key]: key === "required" ? [] : false }
    assert.equal(transition(trust, app, "dual", "replacement", bad), false, key)
  }
  assert.equal(transition(trust, app, "guards", "dual", { ...proof, repoId: 11 }), false)
  assert.equal(transition(trust, app, "replacement", "active", { ...proof, app: 52 }), false)
  assert.equal(transition(trust, app, "guards", "active", proof), false)
  assert.equal(transition(trust, app, "dual", "replacement", { ...proof, required: ["CI"] }), false)
  assert.equal(transition(trust, app, "replacement", "active", { ...proof, required: [completion] }), false)
})

test("차단 배포와 병행 검사를 거쳐 발송을 켜고 복원 때 Claude 차단 확인과 발송 중지 뒤에만 새 검사를 뺀다", () => {
  const stages = ["claude", "guards", "dual", "replacement", "active", "restored", "silent", "claude"] as const
  for (let i = 1; i < stages.length; i++) assert.ok(transition(trust, app, stages[i - 1], stages[i], proof))
  assert.equal(transition(trust, app, "active", "restored", { ...proof, claudeBlocked: false }), false)
  assert.equal(transition(trust, app, "active", "silent", proof), false)
  assert.equal(transition(trust, app, "restored", "claude", proof), false)
  assert.equal(transition(trust, app, "silent", "claude", { ...proof, retention: false }), false)
})

test("소진만 확인하고 아직 요청과 연결하지 못한 동안에는 검사와 머지를 대기한다", () => {
  const x = fixture(sample())
  assert.equal(x.member.check.status, "in_progress")
  for (const route of routes) x.run(route)
  assert.deepEqual(x.calls, [])
})

test("건너뛴 실행도 원래 요청과 이력이 있어야 통과한다", () => {
  const x = confirmed()
  const e = x.s.input.evidence
  const skip = structuredClone(e.attempts[0])
  const previous = e.latest
  e.latest = { run: 42, attempt: 1 }
  Object.assign(e.after, e.latest)
  Object.assign(skip, e.latest)
  Object.assign(skip.prepared, e.latest, { count: 0 })
  skip.parts = []
  skip.published = { ...e.latest, result: "skipped", previous }
  e.attempts.unshift(skip)
  x.s.input.plan = []
  x.s.input.executions = []
  const y = fixture(x)
  assert.equal(y.member.check.status, "success")
  y.s.storage = "lost"
  assert.equal(y.refresh().status, "failure")
})

test("뒤쪽 PR을 확인하는 동안 앞 검사 세대가 바뀌면 묶음을 보내지 않는다", () => {
  const a = fixture(),
    b = fixture(confirmed(2))
  assert.equal(b.member.check.status, "success")
  const members = [a.member, b.member]
  runIfReady("batch", members, (heads) => a.calls.push(heads))
  assert.deepEqual(a.calls, [[a.scope.head, b.scope.head]])
  b.member.read = () => {
    a.member.gate.begin(a.scope.head)
    return b.source
  }
  runIfReady("batch", members, () => assert.fail("머지 호출"))
})

test("복원 뒤 같은 커밋의 발송 기록을 유지하고 다시 전환해도 중복 예약과 발송을 거부한다", () => {
  const x = confirmed()
  x.store.release(x.scope, x.lease)
  const repo = new Rollout(trust, app, x.store)
  const enable = () => {
    for (const stage of ["guards", "dual", "replacement", "active"] as const) assert.ok(repo.move(stage, proof))
  }
  enable()
  assert.equal(repo.move("silent", proof), false)
  for (const stage of ["restored", "silent", "claude"] as const) assert.ok(repo.move(stage, proof))
  const fresh = sample("f".repeat(40))
  assert.equal(repo.publish(fresh.s), null)
  enable()
  assert.equal(repo.store.judge(x.s, x.history).status, "passed")
  const retry = sample()
  const lease = repo.store.lock(retry.scope)!
  assert.equal(repo.store.reserve(retry.s, lease), false)
  repo.store.release(retry.scope, lease)
  assert.equal(repo.publish(retry.s), null)
  assert.ok(repo.publish(fresh.s))
  assert.equal(repo.publish(fresh.s), null)
})

test("저장소가 추가한 필수 검사를 직전에 읽어 누락과 조회 실패를 막고 성공하면 각 경로를 연다", () => {
  for (const x of [fixture(), fixture(normal())]) {
    const rules = { ...proof, required: ["CI", "integration", completion] }
    assert.ok(transition(trust, app, "dual", "replacement", rules))
    x.source.rules = rules
    for (const route of routes) x.run(route)
    assert.deepEqual(x.calls, [])
    x.e.requiredChecks.push({ name: "integration", head: x.scope.head, conclusion: "SUCCESS" })
    x.member.loadRules = () => {
      throw new Error("필수 검사 조회 실패")
    }
    for (const route of routes) x.run(route)
    assert.deepEqual(x.calls, [])
    x.member.loadRules = () => {}
    for (const route of routes) x.run(route)
    assert.deepEqual(
      x.calls,
      routes.map(() => [x.scope.head]),
    )
  }
})

test("재개 알림이 없어 검사 세대가 같아도 뒤쪽 PR 조회 중 앞 스레드가 열리면 묶음을 막는다", () => {
  const a = fixture(),
    b = fixture(confirmed(2))
  b.member.read = () => {
    a.e.unresolvedThreads++
    return b.source
  }
  runIfReady("batch", [a.member, b.member], () => assert.fail("머지 호출"))
})

test("요청 번호 연결 전에도 저장소 장애나 기록 유실이면 대기를 끝내고 실패한다", () => {
  for (const storage of ["lost", "unavailable"] as const) {
    const x = sample()
    x.s.storage = storage
    assert.equal(fixture(x).member.check.status, "failure")
  }
})

test("마지막 필수 목록 조회가 앞 PR의 스레드를 열면 묶음 전체의 원본을 대조해 머지를 막는다", () => {
  const a = fixture(),
    b = fixture(confirmed(2))
  b.member.loadRules = () => {
    a.e.unresolvedThreads++
  }
  runIfReady("batch", [a.member, b.member], (heads) => a.calls.push(heads))
  assert.equal(a.e.unresolvedThreads, 1)
  assert.deepEqual(a.calls, [])
})

test("필수 목록을 읽는 동안 CI가 실패하면 단일 PR의 보고와 머지를 막고 성공 뒤에만 허용한다", () => {
  for (const route of ["ready", "queue", "direct"] as const) {
    const x = fixture()
    const ci = x.e.requiredChecks[0]
    x.member.loadRules = () => {
      ci.conclusion = "FAILURE"
    }
    x.run(route)
    assert.equal(ci.conclusion, "FAILURE")
    assert.deepEqual(x.calls, [])
    x.member.loadRules = () => {}
    ci.conclusion = "SUCCESS"
    x.run(route)
    assert.deepEqual(x.calls, [[x.scope.head]])
  }
})

test("마지막 PR 조회가 앞 PR의 필수 목록을 교체하면 추가 검사 성공 뒤에만 묶음을 보낸다", () => {
  const a = fixture(),
    b = fixture(confirmed(2))
  const run = () => runIfReady("batch", [a.member, b.member], (heads) => a.calls.push(heads))
  b.member.loadRules = () => {
    a.source.rules = { ...proof, required: [...proof.required, "integration"] }
  }
  run()
  assert.ok(a.source.rules.required.includes("integration"))
  assert.deepEqual(a.calls, [])
  a.e.requiredChecks.push({ name: "integration", head: a.scope.head, conclusion: "SUCCESS" })
  run()
  assert.deepEqual(a.calls, [[a.scope.head, b.scope.head]])
})
