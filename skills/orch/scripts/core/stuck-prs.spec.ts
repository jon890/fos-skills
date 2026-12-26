// 멈춘 PR 판정(core/stuck-prs.ts)의 이유 고르기, 빼는 경우, 되풀이 억제와 알림 글을 본다.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { readStuckRecord, stuckRecordText } from "./stuck-prs.schema.ts"
import type { StuckReason, StuckRecord } from "./stuck-prs.schema.ts"
import { ciRunning, judgeStuck, lastMove, planNotice, STUCK_MS, stuckText } from "./stuck-prs.ts"
import type { StuckFacts, StuckVerdict } from "./stuck-prs.ts"

const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)
const NOW = Date.parse("2026-12-24T12:00:00Z")
const MIN = 60_000
const NO_VERIFICATION = { status: "none", failedCommit: null, passedCommit: null } as const

// 기본은 두 시간 전에 멈춘, CI 를 통과한 Ready PR 이다
function facts(more: Partial<StuckFacts> = {}): StuckFacts {
  return {
    number: 7,
    head: HEAD,
    draft: false,
    movedAt: NOW - 120 * MIN,
    ci: "passed",
    conflict: false,
    threads: 0,
    verification: NO_VERIFICATION,
    queued: () => false,
    held: () => false,
    ...more,
  }
}

const judge = (more: Partial<StuckFacts> = {}) => judgeStuck(facts(more), NOW)

const reason = (more: Partial<StuckFacts> = {}) => {
  const got = judge(more)
  return got.kind === "stuck" ? got.reason : got.kind
}

const note = (more: Partial<StuckFacts>) => {
  const got = judge(more)
  return got.kind === "stuck" ? got.note : got.kind
}

describe("멈춘 이유", () => {
  const failed = { status: "failed", failedCommit: HEAD, passedCommit: null } as const

  test("기준 브랜치와 충돌한 PR 은 다른 이유가 있어도 충돌로 알린다", () => {
    assert.equal(reason({ conflict: true, threads: 2, draft: true, verification: failed }), "conflict")
  })

  test("충돌해서 CI 가 뜨지 않은 PR 도 충돌로 알린다", () => {
    assert.equal(reason({ conflict: true, ci: "waiting" }), "conflict")
  })

  test("풀리지 않은 리뷰 스레드가 있으면 검증 실패와 Draft 보다 먼저 미해결 리뷰로 알린다", () => {
    assert.equal(reason({ threads: 1, draft: true, verification: failed }), "threads")
  })

  test("독립 검증이 실패했고 새 커밋이 없으면 검증 실패로 알린다", () => {
    assert.equal(reason({ draft: true, verification: failed }), "verification")
  })

  test("독립 검증이 실패한 뒤 새 커밋이 있으면 검증 실패로 보지 않는다", () => {
    assert.equal(reason({ draft: true, verification: { ...failed, failedCommit: OLD } }), "draft")
    assert.equal(note({ draft: true, verification: { ...failed, failedCommit: OLD } }), "검증 실패 뒤 새 커밋")
  })

  test("CI 를 통과한 Draft 는 검증 기록이 있는지와 함께 알린다", () => {
    assert.equal(reason({ draft: true }), "draft")
    assert.equal(note({ draft: true }), "검증 기록 없음")
    assert.equal(note({ draft: true, verification: { status: "passed", failedCommit: HEAD, passedCommit: HEAD } }), "검증 통과")
    assert.equal(note({ draft: true, verification: { status: "passed", failedCommit: OLD, passedCommit: OLD } }), "검증 통과 뒤 새 커밋")
  })

  test("막는 조건이 없는 Ready PR 이 머지 큐에 없으면 알린다", () => {
    assert.equal(reason(), "queue")
    assert.equal(note({}), undefined)
  })

  test("미해결 스레드 수를 읽지 못한 Ready PR 은 확인하지 못했다고 함께 적는다", () => {
    assert.equal(note({ threads: null }), "미해결 리뷰 확인 못 함")
  })
})

describe("알리지 않는 PR", () => {
  test("미해결 리뷰로 알린 PR 은 스레드 수를 읽지 못한 틱에 다른 이유로 바꿔 알리지 않는다", () => {
    const told = (more: Partial<StuckFacts>) => {
      const got = judgeStuck(facts(more), NOW, "threads")
      return got.kind === "stuck" ? got.reason : got.kind
    }
    assert.equal(told({ threads: null }), "unknown")
    assert.equal(told({ threads: null, draft: true }), "unknown")
    for (const ci of ["failed", "waiting"] as const) assert.equal(told({ threads: null, ci }), "unknown", ci)
    assert.equal(told({ threads: 0 }), "queue")
    assert.equal(told({ threads: null, conflict: true }), "conflict")
  })

  test("마지막 움직임에서 60분이 지나지 않았으면 알리지 않고 60분이 되면 알린다", () => {
    assert.equal(reason({ movedAt: NOW - STUCK_MS + 1 }), "clear")
    assert.equal(reason({ movedAt: NOW - STUCK_MS }), "queue")
  })

  test("CI 가 도는 중이면 충돌했어도 알리지 않는다", () => {
    assert.equal(reason({ ci: "running", conflict: true }), "clear")
  })

  test("독립 검증이 진행 중이면 알리지 않는다", () => {
    assert.equal(reason({ draft: true, verification: { ...NO_VERIFICATION, status: "running" } }), "clear")
  })

  test("worker, 클라우드 세션, 보드가 잡고 있으면 알리지 않는다", () => {
    assert.equal(reason({ held: () => true }), "clear")
  })

  test("CI 가 실패했을 뿐인 PR 은 CI-FAILED 가 맡으므로 알리지 않는다", () => {
    assert.equal(reason({ ci: "failed" }), "clear")
    assert.equal(reason({ ci: "failed", draft: true }), "clear")
  })

  test("머지 큐에 든 PR 은 알리지 않는다", () => {
    assert.equal(reason({ queued: () => true }), "clear")
  })

  test("독립 검증이 남은 Ready PR 은 머지할 수 있다고 알리지 않는다", () => {
    for (const status of ["waiting", "stopped"] as const) assert.equal(reason({ verification: { ...NO_VERIFICATION, status } }), "clear", status)
    assert.equal(reason({ verification: { status: "passed", failedCommit: OLD, passedCommit: OLD } }), "clear")
  })

  test("읽지 못한 값이 있으면 멈췄다고 보지 않는다", () => {
    const missing: Partial<StuckFacts>[] = [{ movedAt: null }, { ci: null }, { conflict: null }, { verification: null }, { queued: () => null }, { held: () => null }]
    for (const one of missing) assert.equal(reason(one), "unknown", Object.keys(one)[0])
  })

  test("이유가 없는 PR 은 worker 를 확인하지 않는다", () => {
    const held = () => assert.fail("worker 를 확인했다")
    assert.equal(reason({ ci: "failed", held }), "clear")
    assert.equal(reason({ movedAt: NOW, held }), "clear")
  })
})

describe("마지막 움직임과 도는 CI", () => {
  const check = (more: Record<string, unknown>) => ({ name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-24T09:00:00Z", completedAt: "2026-12-24T09:10:00Z", ...more })

  test("PR 갱신, 체크, 검증 사건 가운데 가장 늦은 시각을 쓴다", () => {
    const updated = "2026-12-24T08:00:00Z"
    assert.equal(lastMove(updated, [], HEAD), Date.parse(updated))
    assert.equal(lastMove(updated, [check({})], HEAD), Date.parse("2026-12-24T09:10:00Z"))
    assert.equal(lastMove(updated, [check({})], HEAD, ["2026-12-24T10:00:00Z"]), Date.parse("2026-12-24T10:00:00Z"))
  })

  test("밀리초로 적은 시각도 함께 세고, PR 갱신보다 이르면 바꾸지 않는다", () => {
    const updated = Date.parse("2026-12-24T08:00:00Z")
    assert.equal(lastMove("2026-12-24T08:00:00Z", [], HEAD, [updated + MIN, "2026-12-24T07:00:00Z"]), updated + MIN)
    assert.equal(lastMove("2026-12-24T08:00:00Z", [], HEAD, [updated - MIN]), updated)
  })

  test("PR 갱신 시각을 읽지 못하면 다른 시각이 있어도 모르는 것이다", () => {
    for (const at of [undefined, "", "x"]) assert.equal(lastMove(at, [check({})], HEAD), null)
  })

  test("끝나지 않은 체크가 있을 때만 CI 가 돈다고 본다", () => {
    assert.equal(ciRunning([], HEAD), false)
    assert.equal(ciRunning([check({})], HEAD), false)
    assert.equal(ciRunning([check({}), check({ name: "b", status: "IN_PROGRESS", conclusion: null })], HEAD), true)
    assert.equal(ciRunning([{ context: "ci", state: "PENDING" }], HEAD), true)
  })
})

describe("되풀이 억제", () => {
  const EMPTY: StuckRecord = { sentAt: null, prs: {} }
  const stuck = (number: number, why: StuckReason, minutes = 70): StuckVerdict => ({ kind: "stuck", number, reason: why, minutes })
  const sent = (minutesAgo: number, prs: Record<string, StuckReason>): StuckRecord => ({ sentAt: NOW - minutesAgo * MIN, prs })

  test("처음 멈춘 PR 을 알리고 같은 상태의 다음 틱에는 보내지 않는다", () => {
    const first = planNotice(EMPTY, [stuck(1, "draft")], NOW)
    assert.ok(first.send)
    const later = planNotice(first.send.sent, [stuck(1, "draft", 500)], NOW + 430 * MIN)
    assert.equal(later.send, null)
    assert.deepEqual(later.kept, first.send.sent)
  })

  test("파일에 적었다가 다시 읽은 기록으로도 같은 PR 을 다시 알리지 않는다", () => {
    const first = planNotice(EMPTY, [stuck(1, "draft")], NOW)
    assert.ok(first.send)
    const again = readStuckRecord(JSON.parse(stuckRecordText(first.send.sent)))
    assert.deepEqual(again, first.send.sent)
    assert.equal(planNotice(again, [stuck(1, "draft")], NOW + 120 * MIN).send, null)
  })

  test("새로 멈춘 PR 이 있으면 앞서 알린 PR 까지 모두 적어 보낸다", () => {
    const { send } = planNotice(sent(61, { 1: "draft" }), [stuck(1, "draft"), stuck(2, "conflict")], NOW)
    for (const pr of [/#1 /, /#2 /]) assert.match(send?.text ?? "", pr)
    assert.deepEqual(send?.sent, { sentAt: NOW, prs: { 1: "draft", 2: "conflict" } })
    assert.match(send?.text ?? "", /^열린 PR 2개가/)
  })

  test("이유가 바뀌면 다시 보낸다", () => {
    assert.ok(planNotice(sent(61, { 1: "draft" }), [stuck(1, "conflict")], NOW).send)
  })

  test("마지막 알림에서 60분이 지나지 않았으면 미루고, 지난 뒤에 보낸다", () => {
    const early = planNotice(sent(59, { 1: "draft" }), [stuck(1, "draft"), stuck(2, "queue")], NOW)
    assert.equal(early.send, null)
    assert.deepEqual(early.kept.prs, { 1: "draft" })
    assert.ok(planNotice(early.kept, [stuck(1, "draft"), stuck(2, "queue")], NOW + MIN).send)
  })

  test("다시 움직인 PR 은 기록에서 빼 다음에 멈추면 다시 알린다", () => {
    const moved = planNotice(sent(61, { 1: "draft" }), [{ kind: "clear", number: 1 }], NOW)
    assert.deepEqual(moved.kept.prs, {})
    assert.ok(planNotice(moved.kept, [stuck(1, "draft")], NOW + 60 * MIN).send)
  })

  test("한 틱 읽지 못한 PR 은 기록을 남겨 다시 알리지 않는다", () => {
    const missed = planNotice(sent(61, { 1: "draft" }), [{ kind: "unknown", number: 1 }], NOW)
    assert.deepEqual(missed.kept.prs, { 1: "draft" })
    assert.equal(planNotice(missed.kept, [stuck(1, "draft")], NOW + 5 * MIN).send, null)
  })

  test("열린 목록에 없는 PR 은 기록에서 뺀다", () => {
    assert.deepEqual(planNotice(sent(61, { 1: "draft" }), [], NOW).kept.prs, {})
  })

  test("깨졌거나 모르는 이유가 든 기록은 그 부분만 버린다", () => {
    assert.deepEqual(readStuckRecord(null), EMPTY)
    assert.deepEqual(readStuckRecord({ sent_at: "x", prs: { 1: "draft", 2: "toString", 3: 1 } }), { sentAt: null, prs: { 1: "draft" } })
  })
})

test("알림은 이유마다 한 줄에 개수, PR 번호, 멈춘 시간을 적고 오래 멈춘 PR 을 앞에 둔다", () => {
  const text = stuckText([
    { number: 3, reason: "draft", minutes: 90, note: "검증 기록 없음" },
    { number: 4, reason: "draft", minutes: 500, note: "검증 통과" },
    { number: 5, reason: "conflict", minutes: 61 },
  ])
  assert.equal(text, ["열린 PR 3개가 60분 넘게 멈춰 있다", "- 충돌 1개: #5 61분", "- Draft 인데 CI 통과 2개: #4 8시간(검증 통과), #3 90분(검증 기록 없음)"].join("\n"))
})
