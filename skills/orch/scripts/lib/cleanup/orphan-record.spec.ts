import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { deletable, GRACE_MS, STALL_MS, updateEntries, type Judged } from "./orphan-record.ts"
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

  test("스스로 지우기 전 버전이 적은 지울 예정 시각은 쓰지 않고, 새 버전이 처음 본 때부터 하루를 센다", () => {
    const { auto_since: _, ...old } = run({}, START - 3 * GRACE_MS, START - 30 * MINUTE)["/w/a"]
    assert.ok(old.would_delete_at)
    const first = updateEntries({ "/w/a": old }, [target()], START).entries
    assert.equal(first["/w/a"].would_delete_at, undefined)
    assert.equal(first["/w/a"].first_seen, old.first_seen, "알림에 쓰는 처음 본 때는 되돌리지 않는다")
    assert.equal(run(first, START + 30 * MINUTE, START + GRACE_MS - 30 * MINUTE)["/w/a"].would_delete_at, undefined)
    assert.ok(run(first, START + 30 * MINUTE, START + GRACE_MS)["/w/a"].would_delete_at)
    const unsure = updateEntries({ "/w/a": old }, [target("keep", {}, true)], START).entries
    assert.equal(unsure["/w/a"].would_delete_at, undefined, "확인하지 못한 차례도 옛 시각을 이어 두지 않는다")
  })

  test("앞 차례에 지울 예정으로 적은 것이 그대로 이어졌을 때만 지울 수 있다", () => {
    const now = START + GRACE_MS
    const before = run({}, START, now - 30 * MINUTE)["/w/a"]
    const planned = updateEntries({ "/w/a": before }, [target()], now).entries["/w/a"]
    assert.ok(planned.would_delete_at)
    assert.equal(deletable(before, planned, now), false, "적은 차례에는 지우지 않는다")
    assert.equal(deletable(undefined, planned, now), false)
    const later = now + 5 * MINUTE
    const next = (judged: Judged, at = later) => updateEntries({ "/w/a": planned }, [judged], at).entries["/w/a"]
    assert.equal(deletable(planned, next(target()), later), true)
    assert.equal(deletable(planned, next(target("delete", { fingerprint: "f2" })), later), false, "내용이 바뀌었다")
    assert.equal(deletable(planned, next(target("delete", { fingerprint: "" })), later), true, "지문을 못 읽은 차례는 앞 지문을 두고 직전 확인이 막는다")
    assert.equal(deletable(planned, next(target("notify")), later), false)
    assert.equal(deletable(planned, next(target("keep", {}, true)), later), false)
    assert.equal(deletable(planned, next(target("owned")), later), false)
    const { auto_since: _, ...old } = planned
    assert.equal(deletable(old, next(target()), later), false, "옛 버전의 기록이다")
    const stalled = now + STALL_MS + 5 * MINUTE
    assert.equal(deletable(planned, next(target(), stalled), stalled), false, "루프가 멈췄다가 다시 돈 첫 한 시간이다")
  })

  test("지우려다 막힌 까닭은 판정이 그대로인 동안만 둔다", () => {
    const old = run({}, START, START + GRACE_MS)
    Object.assign(old["/w/a"], { tried_at: "t", blocked: "저장소 핸들러 거부" })
    const now = START + GRACE_MS + MINUTE
    assert.equal(updateEntries(old, [target()], now).entries["/w/a"].blocked, "저장소 핸들러 거부")
    assert.equal(updateEntries(old, [target("delete", { fingerprint: "f2" })], now).entries["/w/a"].blocked, undefined)
    assert.equal(updateEntries(old, [target("notify")], now).entries["/w/a"].blocked, undefined)
  })

  test("대상에서 사라진 항목은 지운다", () => {
    const old = run({}, START, START + MINUTE)
    assert.deepEqual(updateEntries(old, [], START + 2 * MINUTE).entries, {})
  })
})

describe("임시 워크트리의 기록", () => {
  const facts = { run: null, reason: null, left: [], rest: 0, why: null, finished: false, busy: false, cut: null as string[] | null }
  const temp = (kind: Verdict["kind"] = "delete", over: Partial<typeof facts> = {}, unknown = false, more: Partial<Judged> = {}) =>
    target(kind, { branch: "", temp: { ...facts, ...over }, ...more }, unknown)
  const iso = (ms: number) => new Date(ms).toISOString()

  test("마지막으로 쓴 때부터 하루가 지나야 지울 예정이고, 생성 기록의 조건이 끝났으면 바로다", () => {
    const early = run({}, START, START + GRACE_MS - 30 * MINUTE, temp())
    assert.equal(early["/w/a"].would_delete_at, undefined)
    assert.ok(run(early, START + GRACE_MS, START + GRACE_MS, temp())["/w/a"].would_delete_at)
    assert.ok(updateEntries({}, [temp("delete", { finished: true })], START).entries["/w/a"].would_delete_at)
  })

  test("옛 버전의 루프가 ORPHAN-KEPT 로 알리지 않게 처음 본 시각을 브랜치 워크트리의 칸에 적지 않는다", () => {
    const entry = updateEntries({}, [temp("notify")], START).entries["/w/a"]
    assert.equal(entry.first_seen, undefined)
    assert.deepEqual([entry.temp?.used_at, entry.temp?.unowned_since], [iso(START), iso(START)])
  })

  test("사용 중인 것을 봤으면 다른 조건이 모름이어도 쓴 때를 고치고, 처음 본 때는 되돌리지 않는다", () => {
    const old = run({}, START, START + MINUTE, temp())
    const now = START + GRACE_MS
    const busy = updateEntries(old, [temp("keep", { busy: true }, true)], now).entries["/w/a"]
    assert.deepEqual([busy.temp?.used_at, busy.temp?.unowned_since], [iso(now), iso(START)])
    const unsure = updateEntries(old, [temp("keep", {}, true)], now).entries["/w/a"]
    assert.equal(unsure.temp?.used_at, iso(START))
  })

  test("처음부터 모름이면 처음 본 때만 적고, 확인되면 그때부터 하루를 센다", () => {
    const first = updateEntries({}, [temp("keep", {}, true)], START).entries
    assert.deepEqual([first["/w/a"].temp?.unowned_since, first["/w/a"].temp?.used_at, first["/w/a"].checked_at], [iso(START), undefined, undefined])
    const next = updateEntries(first, [temp()], START + GRACE_MS).entries["/w/a"]
    assert.deepEqual([next.temp?.unowned_since, next.temp?.used_at, next.would_delete_at], [iso(START), iso(START + GRACE_MS), undefined])
  })

  test("옛 버전이 적은 브랜치 워크트리의 지울 예정 시각은 임시 워크트리가 함께 있어도 그대로다", () => {
    const old = run({}, START, START + GRACE_MS)
    const now = START + GRACE_MS + 30 * MINUTE
    const { entries, history } = updateEntries(old, [target(), temp("notify", {}, false, { key: "/w/t", path: "/w/t" })], now)
    assert.deepEqual([entries["/w/a"].would_delete_at, entries["/w/a"].first_seen, history], [iso(START + GRACE_MS), iso(START), []])
  })

  test("끝난 dispatch 를 확인 사이에 이어 띄웠다가 끊겼으면 지울 예정을 거두고 그때부터 하루를 센다", () => {
    const ended = updateEntries({}, [temp("delete", { finished: true })], START).entries
    assert.ok(ended["/w/a"].would_delete_at)
    const now = START + GRACE_MS + MINUTE
    // 한 번 조회하지 못한 것은 이어 띄운 것이 아니다
    const unsure = updateEntries(ended, [temp("keep", {}, true)], now - MINUTE).entries
    assert.equal(unsure["/w/a"].would_delete_at, iso(START))
    const { entries, history } = updateEntries(unsure, [temp()], now)
    assert.deepEqual([entries["/w/a"].would_delete_at, entries["/w/a"].temp?.used_at, entries["/w/a"].temp?.ended], [undefined, iso(now), undefined])
    assert.deepEqual(
      history.map((row) => row.event),
      ["changed"],
    )
    assert.ok(updateEntries(unsure, [temp("delete", { finished: true })], now).entries["/w/a"].would_delete_at)
  })

  test("끊긴 dispatch 를 새로 봤으면 지울 예정을 거두고 하루를 세며, 읽지 못한 차례에는 본 것을 잊지 않는다", () => {
    const done = (cut: string[] | null) => temp("delete", { finished: true, cut })
    const start = updateEntries({}, [done([])], START).entries
    assert.ok(start["/w/a"].would_delete_at)
    const seen = START + 2 * GRACE_MS
    const cut = updateEntries(start, [done(["ctx_1"])], seen).entries
    assert.deepEqual([cut["/w/a"].would_delete_at, cut["/w/a"].temp?.used_at, cut["/w/a"].temp?.cut], [undefined, iso(seen), ["ctx_1"]])
    const unread = updateEntries(cut, [temp("keep", {}, true)], seen + MINUTE).entries
    const almost = run(unread, seen + 30 * MINUTE, seen + GRACE_MS - 30 * MINUTE, done(["ctx_1"]))
    assert.deepEqual([almost["/w/a"].would_delete_at, almost["/w/a"].temp?.used_at], [undefined, iso(seen)])
    assert.ok(run(almost, seen + GRACE_MS, seen + GRACE_MS, done(["ctx_1"]))["/w/a"].would_delete_at)
    assert.ok(updateEntries(cut, [done([])], seen + MINUTE).entries["/w/a"].would_delete_at, "이어받은 dispatch 가 끝났으면 기다리지 않는다")
  })

  test("사용 중인데 worker 목록은 읽지 못한 차례가 끼어도 앞서 본 끊긴 dispatch 를 잊지 않아 하루가 이어진다", () => {
    const done = temp("delete", { finished: true, cut: ["ctx_1"] })
    const cut = updateEntries({}, [done], START).entries
    const used = START + 30 * MINUTE
    const unread = updateEntries(cut, [temp("keep", { busy: true, cut: null }, true)], used).entries
    assert.deepEqual(unread["/w/a"].temp?.cut, ["ctx_1"])
    const back = run(unread, used + 30 * MINUTE, used + GRACE_MS - 30 * MINUTE, done)
    assert.deepEqual([back["/w/a"].temp?.used_at, back["/w/a"].would_delete_at], [iso(used), undefined], "돌아온 것을 새로 본 것으로 세지 않는다")
    assert.ok(run(back, used + GRACE_MS, used + GRACE_MS, done)["/w/a"].would_delete_at)
  })

  test("컴퓨터를 껐다 켜면 하루가 지났어도 1시간을 더 지켜본다", () => {
    const old = updateEntries({}, [temp()], START).entries
    const back = START + 2 * GRACE_MS
    const woke = updateEntries(old, [temp()], back).entries
    assert.equal(woke["/w/a"].would_delete_at, undefined)
    assert.ok(run(woke, back + 30 * MINUTE, back + STALL_MS, temp())["/w/a"].would_delete_at)
  })

  test("보관할 것이 잠깐 사용 중이어도 하루를 다시 세지 않는다. 남은 작업이 됐다가 풀리면 다시 센다", () => {
    const saved = target("delete", { saves: true })
    const at = (hours: number) => START + hours * 60 * MINUTE
    const day = run({}, START, at(20), saved)
    const used = run(day, at(20.5), at(20.5), target("keep"))
    assert.ok(run(used, at(21), at(24), saved)["/w/a"].would_delete_at)
    const worked = run(day, at(20.5), at(20.5), target("notify"))
    assert.equal(run(worked, at(21), at(44.5), saved)["/w/a"].would_delete_at, undefined)
    assert.ok(run(worked, at(21), at(45), saved)["/w/a"].would_delete_at)
  })

  test("같은 자리에서 브랜치를 꺼내거나 놓으면 시각을 이어 세지 않는다", () => {
    const branch = run({}, START, START + GRACE_MS)
    assert.ok(branch["/w/a"].would_delete_at)
    const released = updateEntries(branch, [temp()], START + GRACE_MS + MINUTE)
    assert.equal(released.entries["/w/a"].would_delete_at, undefined)
    const taken = updateEntries(run({}, START, START + GRACE_MS, temp()), [target()], START + GRACE_MS + MINUTE).entries["/w/a"]
    assert.deepEqual([taken.would_delete_at, taken.temp, taken.first_seen], [undefined, undefined, iso(START + GRACE_MS + MINUTE)])
  })
})
