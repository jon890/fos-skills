import assert from "node:assert/strict"
import { test } from "node:test"
import { boardActivity } from "../activity.ts"
import { activityFrame, activityPlaces, createMotion } from "./activity-frame.ts"

const working = { working: true, answering: false }
const waitingForReply = { working: false, answering: true }
const screen = { visible: true, interactive: true, reducedMotion: false, moving: true }

test("여러 줄을 수시로 다시 그려도 예약은 하나이고 120ms마다 원본의 10프레임을 순환한다", () => {
  let state = activityFrame(null, screen)
  let elapsed = 0
  for (const mark of "·✢✳✶✻✽✻✶✳✢") {
    assert.equal(state.text, mark + " 작업 중")
    const pending = state.pending!
    assert.equal(pending.afterMs, 120)
    for (let i = 0; i < 5; i++) {
      state = activityFrame(state, screen)
      assert.equal(state.pending, pending)
    }
    elapsed += pending.afterMs
    state = activityFrame(state, screen, pending)
    assert.notEqual(state.pending, pending)
    assert.equal(activityFrame(state, screen, pending).pending, state.pending)
  }
  assert.equal(elapsed, 1200)
  assert.equal(state.text, "· 작업 중")
})

test("마지막 활동 종료와 숨김은 예약을 해제하고 닫은 창의 늦은 응답은 새 창에 영향을 주지 않는다", () => {
  const first = activityFrame(null, screen)
  const second = activityFrame(first, screen, first.pending!)
  for (const off of [{ visible: false }, { moving: false }]) {
    const stopped = activityFrame(second, { ...screen, ...off })
    assert.equal(stopped.pending, null)
    assert.equal(stopped.text, "")
    for (const before of [stopped, null]) {
      const opened = activityFrame(before, screen)
      const late = activityFrame(opened, screen, second.pending!)
      assert.equal(late.text, "· 작업 중")
      assert.equal(late.pending, opened.pending)
    }
  }
})

test("동작 줄이기와 비대화형 출력은 정지 기호를 쓰고 예약하지 않는다", () => {
  for (const mode of [{ reducedMotion: true }, { interactive: false }]) {
    const still = activityFrame(activityFrame(null, screen), { ...screen, ...mode })
    assert.equal(still.pending, null)
    assert.equal(still.text, "● 작업 중")
  }
})

test("활동은 막대에서 상세 제목과 미완료 줄로 옮기고 완료 이력에서는 펼친 담당만 움직인다", () => {
  const rows = [
    { kind: "step", ended: false, working: true },
    { kind: "pr", ended: true, working: true },
    { kind: "worker", ended: false, working: true },
  ] as const
  const card = { rows, active: true, expanded: false, status: "doing" } as const
  assert.deepEqual(activityPlaces(card), { item: "bar", rows: [null, null, null], moving: true })
  assert.deepEqual(activityPlaces({ ...card, expanded: true }), { item: "title", rows: [working, null, working], moving: true })
  const done = { ...card, status: "done" } as const
  assert.equal(activityPlaces(done).moving, false)
  assert.deepEqual(activityPlaces({ ...done, expanded: true }), { item: null, rows: [null, null, working], moving: true })
  assert.equal(activityPlaces({ ...done, expanded: true, rows: rows.slice(0, 2) }).moving, false)
})

test("실제 담당의 답 대기와 재개, 확인 실패를 구별하고 활동이 불명확하면 멈춘다", () => {
  const row = { dispatch: "a", status: "working", worktree: "a", "feature-steps": "1" }
  const workers = [{ id: "a", worktree: "a", terminal: "a", activity: "working" }]
  const steps = [{ number: 1, counted: true, state: "now" }]
  function places(answering: Set<string> | null) {
    const live = boardActivity([row], steps, { workers, terminals: [], gateWaits: new Set(), answering, now: 0 })
    return activityPlaces({ active: live.active, status: "doing", expanded: true, rows: [{ kind: "step", ended: false, ...live.steps.get(0) }] })
  }
  const waiting = places(new Set(["a"]))
  assert.deepEqual(waiting, { item: null, rows: [waitingForReply], moving: false })
  assert.equal(places(new Set()).moving, true)
  assert.equal(places(null).moving, false)
})

test("머지 차례 대기에는 붙이지 않고 실제 머지 중인 PR만 연결하며 후보가 여럿이면 제목만 움직인다", () => {
  function places(activePrs: number[], count: number) {
    const rows = Array.from({ length: count }, (_, i) => ({ id: String(i), open: true, prs: [11] }))
    const input = { workers: [], terminals: [], answering: new Set<string>(), gateWaits: null, now: 0 }
    const live = boardActivity([], [], input, { item: { pr: 11 }, activePrs }, rows)
    return activityPlaces({
      active: live.active,
      status: "doing",
      expanded: true,
      rows: rows.map((r) => ({ kind: "pr", ended: false, ...live.rows.get(r.id) })),
    })
  }
  assert.equal(places([], 1).moving, false)
  assert.deepEqual(places([11], 1).rows, [working])
  assert.deepEqual(places([11], 2), { item: "title", rows: [null, null], moving: true })
})

test("같은 단계에 일하는 담당과 답을 기다리는 담당이 함께 있으면 두 상태를 모두 보인다", () => {
  const rows = [{ kind: "step", ended: false, working: true, answering: true }] as const
  const places = activityPlaces({ status: "doing", active: true, expanded: true, rows })
  assert.deepEqual(places.rows, [{ working: true, answering: true }])
})

test("같은 창의 중복 그리기는 예약을 늘리지 않고 취소된 콜백은 다시 연 창을 바꾸지 않는다", () => {
  const pending = new Set<() => void>()
  let draws = 0
  const clock = createMotion(
    (ms, tick) => {
      assert.equal(ms, 120)
      pending.add(tick)
      return () => {
        pending.delete(tick)
      }
    },
    () => draws++,
  )
  const visible = { visible: true, interactive: true, reducedMotion: false, moving: true }
  for (let i = 0; i < 5; i++) assert.equal(clock.update(visible), "· 작업 중")
  assert.equal(pending.size, 1)
  const [late] = pending
  clock.update({ ...visible, moving: false })
  assert.equal(pending.size, 0)
  clock.update(visible)
  late()
  assert.equal(draws, 0)
  const [next] = pending
  pending.delete(next)
  next()
  next()
  assert.equal(draws, 1)
  assert.equal(clock.update(visible), "✢ 작업 중")
  clock.stop()
  assert.equal(pending.size, 0)
})
