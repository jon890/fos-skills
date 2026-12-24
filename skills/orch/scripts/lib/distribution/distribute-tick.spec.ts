// 기다린 기능을 다른 인스턴스로 넘기는 분배(lib/distribution/distribute.ts 의 distributeTick)의 기본 흐름을 본다. 준비 도구는 distribute-tick-world.ts 에 있다.
// 넘기지 못하는 경우는 distribute-tick-blocked.spec.ts, 설정은 distribute-tick-config.spec.ts, 회신 대기는 distribute-tick-resend.spec.ts, 받는 쪽은 distribute-tick-receive.spec.ts 가 본다.

import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { readRecords } from "./handoff-records.ts"
import { SLUG, B, world, tick, waits, enqueue, items, setItems, box, ghState, ledger, kinds, syncB } from "../../../tests/helpers/distribute-tick-world.ts"

describe("기다린 기능을 다른 인스턴스로 넘긴다", () => {
  test("대기 10분이 되기 전에는 넘기지 않고, 10분이 되면 인계를 보내고 대기 항목을 지우고 코디네이터에게 알린다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 1/2" })
    const early = await tick(w.a, 9)
    assert.deepEqual(early.notices, [])
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1)

    const due = await tick(w.a, 10)
    assert.deepEqual(kinds(due), ["DISTRIBUTED"])
    const [record] = readRecords(w.a.repo)
    assert.equal(due.notices[0].text, `feat-a ${B.id} ${record.id}`, "어느 기능을 어느 인스턴스로 넘겼는지 알린다")
    assert.equal(record.auto, true)
    assert.equal(record.state, "sent")
    assert.deepEqual([record.branch, record.commit], ["", ""], "브랜치가 없는 기능은 브랜치 없이 넘긴다")
    const [mail] = box(w)
    assert.equal(mail.to, B.environment)
    assert.match(mail.body, /\n---\n자동 인계: 이 맥 대기 10분\. 다음 단계 implementation 1\/2\.$/)
    assert.deepEqual(waits(w.a), [], "넘긴 기능의 대기 항목을 지운다")
    assert.deepEqual(
      ledger(w.a).map((row) => [row.instance, row.item, row.handoff]),
      [[B.id, "feat-a", record.id]],
    )

    // 받는 인스턴스는 두 맥 인계 절차로 보드에 올리고 맡는다. 이 맥은 회신을 받으면 원본을 내린다
    const received = await syncB(w)
    assert.match(received.stdout, /^HANDOFF-RECEIVED issue-7 /m)
    const done = await tick(w.a, 11)
    assert.deepEqual(kinds(done), ["HANDOFF-DONE"])
    assert.equal(items(w.a).length, 0)
    assert.equal(ledger(w.a)[0].endedAt, undefined, "이슈가 닫히기 전에는 넘겨 둔 기능으로 센다")
  })

  test("루프가 넘긴 기능의 대기 항목 가운데 옛 id 로 남은 것도 클라우드에서 시작하지 않게 된다", async () => {
    const w = world()
    setItems(w.a, [{ ...items(w.a)[0], absorbed: ["old"] }])
    const cloud = { cloud: { key: null, issue: null } }
    enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 1/2", ...cloud })
    enqueue(w.a, "w2", "old", 1, { stage: "implementation 1/2", ...cloud })
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    const left = waits(w.a) as Array<Record<string, unknown>>
    assert.deepEqual(
      left.map((row) => [row.id, row.cloud]),
      [["w2", undefined]],
    )
    assert.match(String(left[0].cloudReturned), /다른 맥에 넘기기로/)
  })

  test("분배를 켜지 않은 저장소는 아무리 기다려도 넘기지 않고 상대에게 아무것도 보내지 않는다", async () => {
    const w = world()
    rmSync(join(w.a.repo, ".orch", "config.json"))
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 120)
    assert.deepEqual(done.notices, [])
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1)
    assert.equal(ghState(w).calls.length, 0, "GitHub 도 부르지 않는다")
  })

  test("이슈가 없는 기능은 보드 항목 제목으로 이슈를 만들어 맡은 뒤 넘긴다", async () => {
    const w = world()
    setItems(w.a, [{ id: "feat-b", title: "이슈 없는 기능", status: "wait" }])
    enqueue(w.a, "w1", "feat-b")
    const done = await tick(w.a, 10)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"])
    const created = ghState(w).issues[`${SLUG}#8`]
    assert.equal(created.title, "이슈 없는 기능")
    assert.equal(items(w.a)[0].issue, `https://github.com/${SLUG}/issues/8`)
    assert.match(box(w)[0].body, new RegExp(`^issue: https://github.com/${SLUG}/issues/8$`, "m"))
    assert.equal(ledger(w.a)[0].issue, `https://github.com/${SLUG}/issues/8`)
  })

  test("제목이 비공개 낱말에 걸리면 이슈를 만들지 않고 넘기지 않으며 한 번만 알린다", async () => {
    const w = world()
    setItems(w.a, [{ id: "feat-b", title: "SecretWord 연동", status: "wait" }])
    enqueue(w.a, "w1", "feat-b")
    const held = await tick(w.a, 10)
    assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
    assert.match(held.notices[0].text, /^feat-b issue ISSUE-LEAK feat-b: 제목$/)
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1, "이 맥 대기 목록에서 계속 기다린다")
    assert.deepEqual(ledger(w.a), [], "예약을 지운다")
    assert.deepEqual((await tick(w.a, 11)).notices, [], "같은 이유는 다시 알리지 않는다")
  })
})
