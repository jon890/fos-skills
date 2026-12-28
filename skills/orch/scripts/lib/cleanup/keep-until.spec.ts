// 남김 표시의 조건을 순수 입력으로 본다. lock 을 읽고 푸는 흐름은 cleanup/steps/keep-marks.spec.ts 가 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { parseKeepRecord, type KeepUntil } from "./keep-records.schema.ts"
import { hasTag, judgeMark, lockText, markDue, MARK_NOTICE_MS, parseUntil, prsIn, reasonOf, untilText, updateMarks } from "./keep-until.ts"

const NOW = new Date(2026, 11, 20, 12, 0).getTime()
const ago = (ms: number) => new Date(NOW - ms).toISOString()

describe("조건 읽기", () => {
  test("PR 머지와 이 컴퓨터 시각만 조건으로 읽는다", () => {
    for (const text of ["PR #12 머지", "#12 머지", "PR #12 merge"]) assert.deepEqual(parseUntil(text), { pr: 12 }, text)
    assert.deepEqual(parseUntil("2026-12-31 09:00"), { at: "2026-12-31 09:00" })
    for (const text of ["", "PR #12", "PR #0 머지", "PR #12 머지 뒤", "2026-12-31", "2026-02-31 09:00", "사건 배포"]) assert.equal(parseUntil(text), null, text)
  })

  test("lock 의 이유 글 끝에 조건을 붙여 git 목록에서도 보이게 한다", () => {
    assert.equal(lockText("다시 볼 것", { pr: 12 }), "다시 볼 것 [orch-until: PR #12 머지]")
    assert.equal(lockText("다시 볼 것", null), "다시 볼 것")
    assert.equal(lockText("날마다 도는 폴더", { forever: true }), "날마다 도는 폴더")
    assert.equal(untilText({ forever: true }), "없음(--forever)")
    assert.ok(hasTag("a [orch-until: PR #1 머지]"))
    assert.ok(!hasTag("orch 가 볼 것"))
    for (const reason of ["다시 볼 것", "다시 볼 것 [orch-until: PR #12 머지]"]) assert.equal(reasonOf(reason), "다시 볼 것")
  })
})

describe("이유 글에 적힌 PR 번호", () => {
  const origins = ["https://github.example/Owner/repo.git", "git@github.example:Owner/repo.git", "ssh://git@github.example/Owner/repo"]
  const cases: [string, number[]][] = [
    ["PR #12 와 #13 의 측정", [12, 13]],
    ["PR#12, (#12) 다시", [12]],
    ["owner/repo#7 을 본다", [7]],
    ["https://github.example/owner/repo/pull/8 뒤", [8]],
    ["other/repo#7 과 my-owner/repo#9", []],
    ["https://github.example/other/repo/pull/8", []],
    ["https://elsewhere.example/owner/repo/pull/8", []],
    ["#0, #12a, 이슈 12, &#39;", []],
    ["", []],
  ]
  for (const [reason, want] of cases)
    test(`${reason || "(빈 이유)"} 에서 이 저장소의 번호는 ${want.length ? want.map((n) => `#${n}`).join(", ") : "없다"}`, () => {
      for (const origin of origins) assert.deepEqual(prsIn(reason, origin), want, origin)
    })
})

describe("관리 기록 읽기", () => {
  const record = { path: "/w", reason: "a", until: { pr: 12, host: "github.example", slug: "o/r" }, ino: "1", mtime_ns: "2" }

  test("칸이 빠졌거나 꼴이 다르면 기록이 없는 것으로 본다", () => {
    assert.deepEqual(parseKeepRecord(record), record)
    assert.deepEqual(parseKeepRecord({ ...record, until: { at: "2026-12-31 09:00" } })?.until, { at: "2026-12-31 09:00" })
    assert.deepEqual(parseKeepRecord({ ...record, until: { forever: true } })?.until, { forever: true })
    for (const until of [
      { pr: 12 },
      { pr: 0, host: "h", slug: "o/r" },
      { pr: 12, host: "h", slug: "" },
      { at: "언젠가" },
      { ...record.until, at: "2026-12-31 09:00" },
      { ...record.until, forever: true },
      { forever: false },
      null,
    ])
      assert.equal(parseKeepRecord({ ...record, until }), null, JSON.stringify(until))
    for (const key of ["path", "reason", "ino", "mtime_ns"]) assert.equal(parseKeepRecord({ ...record, [key]: undefined }), null, key)
  })
})

describe("표시 판정", () => {
  const pr = { pr: 12, host: "github.example", slug: "o/r" }
  const cases: [string, KeepUntil | null, string | undefined, string, string?, string?][] = [
    ["머지된 PR 이면 푼다", pr, "MERGED", "release", "PR #12 머지"],
    ["열린 PR 이면 기다린다", pr, "OPEN", "wait"],
    ["PR 을 읽지 못했으면 풀지도 알리지도 않는다", pr, undefined, "wait"],
    ["머지하지 않고 닫힌 PR 이면 풀지 않고 까닭을 남긴다", pr, "CLOSED", "stuck", "PR #12 이 머지하지 않고 닫혔다"],
    ["정한 시각이 되면 푼다", { at: "2026-12-20 12:00" }, undefined, "release", "2026-12-20 12:00"],
    ["정한 시각 전이면 기다린다", { at: "2026-12-20 12:01" }, undefined, "wait"],
    ["끝이 없다고 한 표시는 풀지도 알리지도 않는다", { forever: true }, undefined, "wait"],
    ["기록이 없으면 까닭을 남긴다", null, undefined, "stuck", "풀리는 조건이 없다", "PR #12 머지"],
    ["이유 글에 꼬리표만 있으면 기록이 없다고 남긴다", null, undefined, "stuck", "이유에 적힌 조건의 관리 기록이 없거나 지금 표시의 것이 아니다", "a [orch-until: 2026-01-02 03:04]"],
  ]
  for (const [name, until, pulled, kind, why, lock = "a"] of cases) {
    test(name, () => {
      const state = judgeMark(lock, until, pulled, NOW)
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

  test("이유의 PR 이 끝났으면 7일을 기다리지 않고 한 번 알린다. 7일이 지나 알린 표시도 한 번 더 알린다", () => {
    const ended = { ...old["/w"], ended: "PR #12 머지", since: ago(0) }
    const { notified_at: _, ...fresh } = ended
    assert.ok(markDue(fresh, NOW))
    assert.ok(markDue(ended, NOW))
    assert.ok(!markDue({ ...ended, ended_notified_at: ago(1000) }, NOW))
    assert.ok(!markDue({ lock: "a", since: ago(0), ended: ended.ended }, NOW), "조건을 기다리는 표시")
  })

  test("이유의 PR 이 끝난 것과 알린 시각은 같은 표시일 때만 잇는다", () => {
    const ended = { "/w": { ...old["/w"], ended: "PR #12 머지", ended_notified_at: ago(1000) } }
    assert.deepEqual(updateMarks(ended, [seen()], NOW), ended)
    assert.deepEqual(updateMarks(ended, [seen({ lock: "b" })], NOW)["/w"], { lock: "b", since: ago(0), stuck: stuck.why })
  })
})
