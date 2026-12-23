import assert from "node:assert/strict"
import { test } from "node:test"
import { humanTurn, LIMITED_PAUSE_MS as PAUSE, readyNotices, waitTimeMs } from "./step-ready.ts"
import type { ReadyNotice, ReadyStep } from "./step-ready.ts"

const now = 2_000_000_000
const step: ReadyStep = { id: "a", active: true, done: false, step: "2. [auto] 다음", mark: "auto", busy: false, launched: false }
const notice: ReadyNotice = { step: step.step!, mark: "auto", at: now, again: null }

test("새 단계는 알리고 같은 글은 유지한다. 성공 전에는 기록하지 않는다", () => {
  const first = readyNotices({}, [step], now, null)
  assert.deepEqual(first.records, {})
  assert.deepEqual(first.fire, [{ id: "a", key: "a", kind: "STEP-READY", notice }])
  const same = readyNotices({ a: notice }, [step], now + 1, null)
  assert.deepEqual(same, { records: { a: notice }, fire: [] })
  assert.equal(readyNotices({ a: notice }, [{ ...step, step: "2. [auto] 다른 일" }], now + 1, null).fire.length, 1)
})

test("worker 가 떠도 기록은 유지하고, 글이 바뀌거나 항목이 끝나면 지운다", () => {
  assert.deepEqual(readyNotices({ a: notice }, [{ ...step, busy: true }], now, null), { records: { a: notice }, fire: [] })
  assert.deepEqual(readyNotices({ a: notice }, [{ ...step, step: "3. 다른 단계", mark: null }], now, null).records, {})
  assert.deepEqual(readyNotices({ a: notice }, [{ ...step, done: true }], now, null).records, {})
  assert.deepEqual(readyNotices({ a: notice }, [], now, null).records, {})
})

test("조회 실패는 auto 기록을 그대로 두고 ask 는 worker·PR 에 관계없이 알린다", () => {
  const unknown = { ...step, busy: null, step: "2. [auto] 바뀐 글" }
  assert.deepEqual(readyNotices({ a: notice }, [unknown], now, null), { records: { a: notice }, fire: [] })
  for (const busy of [true, null]) assert.equal(readyNotices({}, [{ ...step, mark: "ask", busy }], now, null).fire.length, 1)
  for (const row of [
    { ...step, active: false },
    { ...step, mark: "wait" as const },
    { ...step, mark: null },
  ])
    assert.equal(readyNotices({}, [row], now, null).fire.length, 0)
})

test("바로 띄울 줄(once)은 worker·PR 상태와 상관없이 글마다 한 번만 알리고 한도 뒤에도 다시 알리지 않는다", () => {
  for (const busy of [true, null, false]) {
    const got = readyNotices({}, [{ ...step, busy, once: true }], now, null)
    assert.deepEqual(
      got.fire.map((one) => one.notice.mark),
      ["auto"],
    )
    assert.deepEqual(readyNotices({ a: got.fire[0].notice }, [{ ...step, busy, once: true }], now + PAUSE, now).fire, [])
  }
})

test("한도 30분 경계에서 기존 미실행 auto 만 한 번 더 알린다", () => {
  const previous = { a: notice }
  assert.deepEqual(readyNotices(previous, [step], now + PAUSE - 1, now).fire, [])
  const again = readyNotices(previous, [step], now + PAUSE, now).fire
  assert.deepEqual(again, [{ id: "a", key: "a", kind: "STEP-READY", notice: { ...notice, at: now + PAUSE, again: now } }])
  assert.deepEqual(readyNotices({ a: again[0].notice }, [step], now + PAUSE + 1, now).fire, [])
  assert.deepEqual(readyNotices(previous, [{ ...step, launched: true }], now + PAUSE, now).fire, [])
  assert.deepEqual(readyNotices(previous, [{ ...step, mark: "ask" }], now + PAUSE, now).fire, [])
  const late = { ...notice, at: now + PAUSE }
  assert.deepEqual(readyNotices({ a: late }, [step], now + PAUSE + 1, now).fire, [])
  const newerLimit = now + PAUSE
  assert.equal(readyNotices({ a: again[0].notice }, [step], newerLimit + PAUSE, newerLimit).fire.length, 1)
})

test("시각은 로컬 시간으로 읽으며 자동 보정된 날짜와 글 조건은 거절한다", () => {
  const parsed = waitTimeMs("2026-11-12 19:05")!
  const local = new Date(parsed)
  assert.deepEqual([local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes()], [2026, 10, 12, 19, 5])
  for (const value of [null, "내일 아침", "2026-02-30 19:00", "2026-13-01 19:00", "2026-11-12 24:00", "2026-11-12 19:60", "2026-1-12 19:00"]) assert.equal(waitTimeMs(value), null, String(value))
})

test("사람 차례는 ask 와 시각도 사건도 아닌 wait 다", () => {
  const human: Array<[string | null, string | null]> = [
    ["ask", null],
    ["wait", "사용자 확인"],
    ["wait", "ai-analysis 회신"],
    ["wait", null],
    ["wait", "2026-02-30 19:00"],
    ["wait", "사건 Bad_Name"],
  ]
  const loop: Array<[string | null, string | null]> = [
    ["wait", "2026-11-12 19:05"],
    ["wait", "사건 dev-eval"],
    ["auto", null],
    [null, null],
  ]
  for (const [mark, condition] of human) assert.equal(humanTurn(mark, condition), true, `${mark} ${condition}`)
  for (const [mark, condition] of loop) assert.equal(humanTurn(mark, condition), false, `${mark} ${condition}`)
})

test("한 항목의 PR 줄 알림은 줄마다 따로 기록해 병렬로 차례가 된 줄을 각각 한 번씩 알리고, 차례가 끝난 줄의 기록만 지운다", () => {
  const row = (key: string, text: string, kind?: string): ReadyStep => ({ id: "a", key, kind, active: true, done: false, step: text, mark: "ask", busy: null, launched: false })
  const rows = [row("a#r2", "PR2 화면"), row("a#r3", "PR3 알림"), row("a#r9#kept", "옛 줄 #102", "BOARD-PR-ROW-KEPT")]
  const first = readyNotices({}, rows, now, null)
  assert.deepEqual(
    first.fire.map((one) => [one.id, one.key, one.kind, one.notice.step]),
    [
      ["a", "a#r2", "STEP-READY", "PR2 화면"],
      ["a", "a#r3", "STEP-READY", "PR3 알림"],
      ["a", "a#r9#kept", "BOARD-PR-ROW-KEPT", "옛 줄 #102"],
    ],
  )
  // 전송에 성공한 줄만 기록한다. 실패한 줄은 다음 틱에 다시 나온다
  const sent = { "a#r2": first.fire[0].notice }
  const next = readyNotices(sent, rows, now + 1, null)
  assert.deepEqual(
    next.fire.map((one) => one.key),
    ["a#r3", "a#r9#kept"],
  )
  assert.deepEqual(Object.keys(next.records), ["a#r2"])
  // PR2 가 머지돼 목록에서 빠지면 그 기록만 지운다
  assert.deepEqual(readyNotices({ ...sent, "a#r3": first.fire[1].notice }, [rows[1]], now + 2, null), { records: { "a#r3": first.fire[1].notice }, fire: [] })
})
