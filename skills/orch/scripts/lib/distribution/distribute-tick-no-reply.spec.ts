// 독립 검증 기록을 넣어 보낸 인계(v2)에 회신이 없을 때의 알림을 본다. 옛 버전의 상대는 이 메시지를 버리고도 알리지 않는다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { putRecord, request } from "../../../tests/fixtures/verification-events.ts"
import { B, box, enqueue, handoff, items, kinds, MIN, onMac, setItems, syncB, T0, tick, world, type World } from "../../../tests/helpers/distribute-tick-world.ts"
import { readRecords, writeRecord } from "./handoff-records.ts"

// 항목의 worker 줄 브랜치에 검증을 맡겨 둔다. 항목에 브랜치를 적으면 push 한 브랜치가 필요하다
function verified(): World {
  const w = world()
  setItems(w.a, [{ ...items(w.a)[0], workers: [{ role: "impl", worktree: "wt", branch: "feat/a", status: "done" }] }])
  putRecord(join(w.a.repo, ".orch"), "feat/a", [request(1)])
  return w
}

const direct = async (w: World) => {
  const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다.")
  assert.equal(sent.status, 0, sent.stdout + sent.stderr)
}

const record = (w: World) => readRecords(w.a.repo)[0]
// 그 시각을 담은 틱의 분. 기록의 시각은 실제 시계다
const minute = (at: string | undefined) => (Date.parse(at!) - T0) / MIN

describe("검증 기록을 넣은 인계의 회신 없음", () => {
  test("분배를 끈 저장소에서도 사람이 직접 넘긴 지 30분 뒤 한 번 알리고, 다시 보내면 다시 센다", async () => {
    const w = verified()
    writeFileSync(join(w.a.repo, ".orch", "config.json"), "{}")
    await direct(w)
    const at = minute(record(w).sentAt)
    assert.deepEqual((await tick(w.a, at + 29)).notices, [])
    const silent = await tick(w.a, at + 30)
    assert.deepEqual(kinds(silent), ["HANDOFF-NO-REPLY"])
    assert.match(silent.notices[0].text, /^feat-a ho-\S+ mac-b .*업데이트.*orch board handoff feat-a --on mac-b/)
    assert.deepEqual((await tick(w.a, at + 90)).notices, [], "한 번만 알린다")
    assert.equal(box(w).length, 1, "자동으로 다시 보내지 않는다")
    await direct(w)
    assert.deepEqual(kinds(await tick(w.a, minute(record(w).sentAt) + 30)), ["HANDOFF-NO-REPLY"])
  })

  test("회신이 없는 인계가 여럿이면 30분이 지난 것만 알린다", async () => {
    const w = verified()
    await direct(w)
    const first = record(w)
    const late = { ...first, id: "ho-20260101000000-late", item: "feat-late", sentAt: new Date(Date.parse(first.sentAt!) + 10 * MIN).toISOString() }
    await onMac(w.a, () => writeRecord(w.a.repo, late))
    const at = minute(first.sentAt)
    const told = async (minutes: number) => (await tick(w.a, at + minutes)).notices.map((n) => `${n.kind} ${n.text.split(" ")[0]}`)
    assert.deepEqual([await told(30), await told(40)], [["HANDOFF-NO-REPLY feat-a"], ["HANDOFF-NO-REPLY feat-late"]])
  })

  test("회신을 받았으면 알리지 않는다", async () => {
    const w = verified()
    await direct(w)
    await syncB(w)
    assert.deepEqual(kinds(await tick(w.a, minute(record(w).sentAt) + 60)), ["HANDOFF-DONE"])
    assert.deepEqual((await tick(w.a, minute(record(w).sentAt) + 120)).notices, [])
  })

  test("루프가 넘긴 인계는 30분 뒤 다시 보내고, 그 뒤 30분에 이 알림 하나만 낸다", async () => {
    const w = verified()
    enqueue(w.a, "w1", "feat-a")
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    const at = minute(record(w).recordedAt)
    assert.deepEqual(kinds(await tick(w.a, at + 30)), ["DISTRIBUTE-RESENT"])
    assert.deepEqual((await tick(w.a, at + 59)).notices, [])
    assert.deepEqual(kinds(await tick(w.a, at + 61)), ["HANDOFF-NO-REPLY"])
    assert.deepEqual((await tick(w.a, at + 200)).notices, [])
  })

  test("루프의 첫 전송과 다시 보내기가 모두 실패해도 알린다", async () => {
    const w = verified()
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10, { FAKE_ORCA_FAIL: "1" })
    const at = minute(record(w).recordedAt)
    assert.match((await tick(w.a, at + 30, { FAKE_ORCA_FAIL: "1" })).notices[0].text, / 다시 보내지 못했다: /)
    assert.equal(record(w).sentAt, undefined)
    assert.deepEqual(kinds(await tick(w.a, at + 61)), ["HANDOFF-NO-REPLY"])
  })
})
