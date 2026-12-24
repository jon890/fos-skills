import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { GRACE_MS, STALL_MS, updateEntries, type Judged } from "./orphan-record.ts"
import type { Verdict } from "./orphan-judge.ts"
import type { Entries } from "./orphans.schema.ts"

const START = Date.parse("2026-12-01T00:00:00Z")
const MINUTE = 60_000

const verdict = (kind: Verdict["kind"], unknown = false): Verdict => ({ kind, unknown, reasons: kind === "delete" ? [] : [kind] })

function target(kind: Verdict["kind"] = "delete", over: Partial<Judged> = {}, unknown = false): Judged {
  return { key: "/w/a", path: "/w/a", branch: "a", tip: "abc", ahead: 0, dirty: 0, lastCommitAt: null, kept: [], lost: [], fingerprint: "f1", verdict: verdict(kind, unknown), ...over }
}

// 30분 간격으로 from 부터 to 까지 확인한다
function run(entries: Entries, from: number, to: number, judged: Judged = target()): Entries {
  for (let now = from; now <= to; now += 30 * MINUTE) entries = updateEntries(entries, [judged], now).entries
  return entries
}

describe("주인 없는 대상의 기록", () => {
  test("처음 주인이 없어진 때부터 24시간이 지나야 지울 예정을 적는다", () => {
    const before = run({}, START, START + GRACE_MS - 30 * MINUTE)
    assert.equal(before["/w/a"].would_delete_at, undefined)
    assert.ok(run(before, START + GRACE_MS, START + GRACE_MS)["/w/a"].would_delete_at)
  })

  test("지문이 바뀌면 처음부터 다시 세고 알린 시각은 남긴다", () => {
    const old = run({}, START, START + GRACE_MS)
    old["/w/a"].notified_at = "x"
    const update = updateEntries(old, [target("delete", { fingerprint: "f2" })], START + GRACE_MS + MINUTE)
    const entry = update.entries["/w/a"]
    assert.equal(entry.first_seen, new Date(START + GRACE_MS + MINUTE).toISOString())
    assert.equal(entry.would_delete_at, undefined)
    assert.equal(entry.notified_at, "x")
    assert.deepEqual(
      update.history.map((row) => row.event),
      ["changed"],
    )
  })

  test("주인이 생기면 항목과 알린 시각을 지우고, 지울 예정이었으면 이력에 남긴다", () => {
    const old = run({}, START, START + GRACE_MS)
    const update = updateEntries(old, [target("owned")], START + GRACE_MS + MINUTE)
    assert.deepEqual(update.entries, {})
    assert.deepEqual(
      update.history.map((row) => row.event),
      ["owner"],
    )
    assert.equal(updateEntries(update.entries, [target("notify")], START + GRACE_MS + 2 * MINUTE).entries["/w/a"].notified_at, undefined)
  })

  test("남김 표시하면 항목을 지워 풀었을 때 유예를 새로 센다", () => {
    const old = run({}, START, START + GRACE_MS)
    assert.deepEqual(updateEntries(old, [target("marked")], START + GRACE_MS + MINUTE).entries, {})
  })

  test("확인에 실패하면 첫 시각을 두고 이유만 바꾼다", () => {
    const old = run({}, START, START + MINUTE)
    const entry = updateEntries(old, [target("keep", { fingerprint: "" }, true)], START + 2 * MINUTE).entries["/w/a"]
    assert.equal(entry.first_seen, old["/w/a"].first_seen)
    assert.equal(entry.fingerprint, "f1")
    assert.deepEqual(entry.reasons, ["keep"])
  })

  test("알림 대상의 지문을 읽지 못한 확인은 첫 시각을 새로 잡지 않는다", () => {
    const old = run({}, START, START + MINUTE, target("notify"))
    const entry = updateEntries(old, [target("notify", { fingerprint: "" }, true)], START + 2 * MINUTE).entries["/w/a"]
    assert.equal(entry.first_seen, old["/w/a"].first_seen)
    assert.equal(entry.fingerprint, "f1")
  })

  test("루프가 멈췄다 다시 돌면 1시간이 지나기 전에는 지울 예정을 적지 않는다", () => {
    const old = run({}, START, START + MINUTE)
    const back = START + GRACE_MS + 3 * STALL_MS
    const resumed = updateEntries(old, [target()], back).entries
    assert.equal(resumed["/w/a"].would_delete_at, undefined)
    assert.equal(resumed["/w/a"].first_seen, old["/w/a"].first_seen)
    const later = run(resumed, back + 30 * MINUTE, back + STALL_MS)
    assert.ok(later["/w/a"].would_delete_at)
  })

  test("정리 주기의 3배가 1시간보다 길면 그 간격까지는 멈춤으로 보지 않는다", () => {
    const old = run({}, START, START + MINUTE)
    const later = START + 2 * STALL_MS
    assert.ok(updateEntries(old, [target()], later).entries["/w/a"].resumed_at)
    assert.equal(updateEntries(old, [target()], later, STALL_MS).entries["/w/a"].resumed_at, undefined)
  })

  test("대상에서 사라진 항목은 지운다", () => {
    const old = run({}, START, START + MINUTE)
    assert.deepEqual(updateEntries(old, [], START + 2 * MINUTE).entries, {})
  })
})
