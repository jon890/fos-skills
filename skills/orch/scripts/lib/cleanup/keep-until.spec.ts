// 남김 표시의 조건을 순수 입력으로 본다. lock 을 읽고 푸는 흐름은 cleanup/steps/keep-marks.spec.ts 가 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { hasTag, judgeMark, lockText, markDue, MARK_NOTICE_MS, parseUntil, readLock, updateMarks } from "./keep-until.ts"

const NOW = new Date(2026, 11, 20, 12, 0).getTime()
const ago = (ms: number) => new Date(NOW - ms).toISOString()

describe("조건 읽기", () => {
  test("PR 머지와 이 컴퓨터 시각만 조건으로 읽는다", () => {
    for (const text of ["PR #12 머지", "#12 머지", "PR #12 merge"]) assert.deepEqual(parseUntil(text), { pr: 12 }, text)
    assert.deepEqual(parseUntil("2026-12-31 09:00"), { at: "2026-12-31 09:00" })
    for (const text of ["", "PR #12", "PR #0 머지", "PR #12 머지 뒤", "2026-12-31", "2026-02-31 09:00", "사건 배포"]) assert.equal(parseUntil(text), null, text)
  })

  test("lock 에 적은 조건을 다시 읽고, 사람이 준 이유는 그대로 남는다", () => {
    for (const [reason, until] of [
      ["측정 결과 [초안] (PR #3 머지 뒤 볼 것)", { pr: 12 }],
      ["두 줄\n이유", { at: "2026-12-31 09:00" }],
    ] as const) {
      const lock = lockText(reason, until)
      assert.deepEqual(readLock(lock), { reason, until, broken: false })
    }
    assert.equal(lockText("다시 볼 것", { pr: 12 }), "다시 볼 것 [orch-until: PR #12 머지]")
  })

  test("꼬리표가 없거나 끝에 있지 않거나 조건을 읽지 못하면 조건이 없는 표시다", () => {
    for (const lock of ["", "다시 볼 것", "PR #12 머지", "[orch-until: PR #12 머지] 뒤에 붙은 글"]) assert.equal(readLock(lock).until, null, lock)
    assert.deepEqual(readLock("a [orch-until: 언젠가]"), { reason: "a", until: null, broken: true })
    assert.ok(hasTag("a [orch-until: PR #1 머지]"))
    assert.ok(!hasTag("orch 가 볼 것"))
  })
})

describe("표시 판정", () => {
  const pr = lockText("a", { pr: 12 })
  const cases: [string, string, [number, string][], string, string?][] = [
    ["머지된 PR 이면 푼다", pr, [[12, "MERGED"]], "release", "PR #12 머지"],
    ["열린 PR 이면 기다린다", pr, [[12, "OPEN"]], "wait"],
    ["PR 을 읽지 못했으면 풀지도 알리지도 않는다", pr, [[13, "MERGED"]], "wait"],
    ["머지하지 않고 닫힌 PR 이면 풀지 않고 까닭을 남긴다", pr, [[12, "CLOSED"]], "stuck", "PR #12 이 머지하지 않고 닫혔다"],
    ["정한 시각이 되면 푼다", lockText("a", { at: "2026-12-20 12:00" }), [], "release", "2026-12-20 12:00"],
    ["정한 시각 전이면 기다린다", lockText("a", { at: "2026-12-20 12:01" }), [], "wait"],
    ["조건이 없으면 까닭을 남긴다", "PR #12 머지", [[12, "MERGED"]], "stuck", "풀리는 조건이 없다"],
    ["조건을 읽지 못하면 까닭을 남긴다", "a [orch-until: 언젠가]", [], "stuck", "풀리는 조건을 읽지 못했다"],
  ]
  for (const [name, lock, states, kind, why] of cases) {
    test(name, () => {
      const state = judgeMark(lock, new Map(states), NOW)
      assert.equal(state.kind, kind)
      assert.equal("why" in state ? state.why : undefined, why)
    })
  }
})

describe("표시의 기록", () => {
  const stuck = { kind: "stuck", why: "풀리는 조건이 없다" } as const
  const seen = (over: object = {}) => ({ path: "/w", lock: "a", lockedAt: null as number | null, state: stuck, ...over })
  const old = { "/w": { lock: "a", since: ago(MARK_NOTICE_MS), stuck: stuck.why, notified_at: ago(1000) } }

  test("git 이 적은 때부터 세고, 읽지 못하면 처음 본 때부터 센다", () => {
    assert.equal(updateMarks({}, [seen({ lockedAt: NOW - MARK_NOTICE_MS })], NOW)["/w"].since, ago(MARK_NOTICE_MS))
    assert.equal(updateMarks({}, [seen()], NOW)["/w"].since, ago(0))
  })

  test("같은 표시는 알린 시각을 잇고, 이유가 바뀌거나 다시 표시하면 새로 센다", () => {
    assert.deepEqual(updateMarks(old, [seen()], NOW), old)
    assert.deepEqual(updateMarks(old, [seen({ lock: "b" })], NOW)["/w"], { lock: "b", since: ago(0), stuck: stuck.why })
    assert.deepEqual(updateMarks(old, [seen({ lockedAt: NOW - 1000 })], NOW)["/w"], { lock: "a", since: ago(1000), stuck: stuck.why })
    assert.deepEqual(updateMarks(old, [], NOW), {}, "풀린 표시의 기록은 남지 않는다")
  })

  test("저절로 풀리지 않는 채 7일이 지났고 알린 적 없는 것만 알린다", () => {
    const { notified_at: _, ...mark } = old["/w"]
    assert.ok(markDue(mark, NOW))
    assert.ok(!markDue({ ...mark, since: ago(MARK_NOTICE_MS - 1000) }, NOW))
    assert.ok(!markDue(old["/w"], NOW))
    assert.ok(!markDue({ lock: "a", since: mark.since }, NOW), "조건을 기다리는 표시")
  })
})
