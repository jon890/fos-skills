// 회신이 없는 인계의 다시 보내기, 전송 실패, 넘긴 수와 상태 명령, 장부 복구를 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { main as orch } from "../../../bin/orch.ts"
import { freshReference, throughEntry } from "../../../tests/helpers/entry-start.ts"
import { distributeStatus, distributeSummary, ledgerSynced, rebuildLedger } from "./distribute.ts"
import { editLedger, readLedger } from "./handoff-ledger.ts"
import { readRecords, writeRecord } from "./handoff-records.ts"
import { ISSUE } from "../../../tests/helpers/claims-fixture.ts"
import { onMac, A, B, MIN, T0, world, tick, waits, enqueue, items, patchGh, setItems, box, ledger, kinds, syncB, handoff, reserve, status } from "../../../tests/helpers/distribute-tick-world.ts"

const ok = (r: { status: number | null; stdout: string; stderr: string }) => assert.equal(r.status, 0, r.stdout + r.stderr)

describe("회신이 없는 인계와 넘긴 수", () => {
  test("보낸 뒤 30분 동안 회신이 없으면 같은 인계를 한 번 다시 보내고, 다시 30분 뒤 한 번 알린다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    assert.deepEqual((await tick(w.a, sentAt + 29)).notices, [])
    const again = await tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(again), ["DISTRIBUTE-RESENT"])
    assert.match(again.notices[0].text, /^feat-a ho-\S+ 회신이 없어 같은 인계를 다시 보냈다$/)
    assert.equal(box(w).length, 2)
    assert.equal(box(w)[1].subject, box(w)[0].subject, "같은 번호로 다시 보낸다")
    assert.equal(box(w)[1].body, box(w)[0].body, "같은 본문으로 다시 보낸다")
    assert.deepEqual((await tick(w.a, sentAt + 59)).notices, [])
    const silent = await tick(w.a, sentAt + 60)
    assert.deepEqual(kinds(silent), ["DISTRIBUTE-NO-REPLY"])
    assert.match(silent.notices[0].text, /^feat-a ho-\S+ mac-b /)
    assert.deepEqual((await tick(w.a, sentAt + 200)).notices, [], "다시 보내기도 알림도 한 번뿐이다")
    assert.equal(box(w).length, 2)
    assert.equal(readRecords(w.a.repo)[0].state, "sent", "자동으로 인계를 거두지 않는다")
    assert.equal(items(w.a)[0].handoff, readRecords(w.a.repo)[0].id)
  })

  test("사람이 직접 보낸 인계는 루프가 다시 보내지 않지만 넘긴 수에는 센다", async () => {
    const w = world()
    const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다.")
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    assert.deepEqual((await tick(w.a, sentAt + 90)).notices, [])
    assert.equal(box(w).length, 1)
    const result = await status(w.a)
    assert.match(result.stdout, /^DISTRIBUTE env-b 1\/2$/m)
  })

  test("전송에 실패한 인계는 기록을 남기고 대기 항목을 지운 뒤, 30분 뒤 같은 번호로 이어 보낸다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    const failed = await tick(w.a, 10, { FAKE_ORCA_FAIL: "1" })
    assert.deepEqual(kinds(failed), ["DISTRIBUTED"])
    assert.match(failed.notices[0].text, /보내지 못해 30분 뒤 다시 보낸다/)
    const [record] = readRecords(w.a.repo)
    assert.equal(record.state, "recorded")
    assert.deepEqual(waits(w.a), [], "기록이 남은 기능은 이 맥에서 띄우지 않는다")
    assert.equal(ledger(w.a)[0].handoff, record.id)
    const sentAt = (Date.parse(record.recordedAt!) - T0) / MIN
    const retried = await tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(retried), ["DISTRIBUTE-RESENT"])
    assert.equal(readRecords(w.a.repo)[0].state, "sent")
    assert.equal(box(w).length, 1)
    assert.match(box(w)[0].subject, new RegExp(record.id))
  })

  test("상태 명령은 인스턴스마다 넘겨 둔 기능 수와 상한, 기능마다 회신 여부를 보여 준다", async () => {
    const w = world()
    assert.match((await status(w.a)).stdout, /^DISTRIBUTE env-b 0\/2$/m)
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    const before = await status(w.a)
    assert.equal(before.status, 0, before.stderr)
    assert.match(before.stdout, /^DISTRIBUTE env-b 1\/2$/m)
    assert.match(before.stdout, new RegExp(`^  ${w.a.repo} feat-a ${ISSUE} \\S+ 회신 없음$`, "m"))
    await syncB(w)
    await tick(w.a, 11)
    assert.match((await status(w.a)).stdout, / 회신함$/m)
    const json = JSON.parse((await status(w.a, "--json")).stdout)
    assert.deepEqual([json.instances[0].id, json.instances[0].open, json.instances[0].max], [B.id, 1, 2])
  })

  test("다시 보낼 때 GitHub 로그인 계정을 읽지 못하면 틱을 멈추지 않고 다시 보내지 못했다고 알린다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    patchGh(w, (state) => void Object.assign(state, { fail: ["api user"] }))
    const done = await tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(done), ["DISTRIBUTE-RESENT"])
    assert.match(done.notices[0].text, /^feat-a ho-\S+ 다시 보내지 못했다: gh api /)
  })

  test("다시 보낼 기능이 보드에 없으면 틱을 멈추지 않고 다시 보내지 못했다고 알린다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    const sentAt = (Date.parse(readRecords(w.a.repo)[0].recordedAt!) - T0) / MIN
    setItems(w.a, [])
    const done = await tick(w.a, sentAt + 30)
    assert.deepEqual(kinds(done), ["DISTRIBUTE-RESENT"])
    assert.match(done.notices[0].text, /^feat-a ho-\S+ 다시 보내지 못했다: 보드에 항목이 없다/)
    assert.equal(box(w).length, 1)
  })

  test("넘긴 수와 회신 여부는 인스턴스와 인계마다 따로 세고, 머신 설정에 없는 인스턴스로 넘긴 것도 보인다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: "env-c", max: 5 }, { id: B.id, max: 2 }, { id: "env-idle" }] } }))
    const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다.")
    ok(sent)
    const [base] = readRecords(w.a.repo)
    const got = await onMac(w.a, () => {
      writeRecord(w.a.repo, { ...base, id: "ho-20260101000000-done", state: "done" })
      const row = { repo: w.a.repo, recordedAt: new Date(T0).toISOString() }
      editLedger((book) => {
        book.rows = [
          { ...row, instance: "env-c", item: "예약" },
          { ...row, instance: B.id, item: "회신함", handoff: "ho-20260101000000-done" },
          { ...row, instance: B.id, item: "회신 없음", handoff: base.id },
          { ...row, instance: "env-gone", item: "기록 없음", handoff: "ho-20260101000000-none" },
        ]
      })
      return { ...distributeStatus(), summary: distributeSummary() }
    })
    assert.deepEqual(
      got.instances.map((row) => [row.id, row.open, row.max, row.rows.map((r) => [r.item, r.replied])]),
      [
        ["env-c", 1, 5, [["예약", false]]],
        [
          B.id,
          2,
          2,
          [
            ["회신함", true],
            ["회신 없음", false],
          ],
        ],
        ["env-idle", 0, 2, []],
        ["env-gone", 1, null, [["기록 없음", null]]],
      ],
    )
    assert.equal(got.summary, "env-c 1/5, env-b 2/2, env-gone 1/?")
  })

  test("머신 설정의 분배 절이 틀려도 상태는 그 이유와 함께 넘겨 둔 기능을 보인다", async () => {
    const w = world()
    await reserve(w.a, w.a.repo, "feat-a", 2)
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: "env-b" } }))
    const got = await onMac(w.a, () => distributeStatus())
    assert.match(String(got.problem), /instances/)
    assert.deepEqual(
      got.instances.map((row) => [row.id, row.open, row.max]),
      [[B.id, 1, null]],
    )
  })

  test("넘김 장부를 잃으면 끝나지 않은 보낸 기록으로 줄을 다시 만든다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    const [record] = readRecords(w.a.repo)
    rmSync(join(w.a.machine, "distribute"), { recursive: true })
    await tick(w.a, 12)
    assert.deepEqual(
      ledger(w.a).map((row) => [row.instance, row.item, row.handoff, row.recordedAt]),
      [[B.id, "feat-a", record.id, record.recordedAt]],
    )
  })

  test("장부에 없는 보낸 기록은 준비 중인 것을 빼고 줄을 만든다. 회신까지 끝난 기록은 장부를 새로 만들 때만 넣는다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    await tick(w.a, 10)
    await tick(w.a, 11)
    const [record] = readRecords(w.a.repo)
    const add = (item: string, change: Partial<typeof record>) => onMac(w.a, () => writeRecord(w.a.repo, { ...record, id: `ho-20260101000000-${item}`, item, ...change }))
    await add("preparing", { state: "preparing" })
    await add("sent", { state: "sent" })
    await add("done", { state: "done" })
    const rebuilt = async () => {
      await onMac(w.a, () => rebuildLedger(w.a.repo))
      return ledger(w.a)
        .map((row) => row.item)
        .sort()
    }
    assert.deepEqual(await rebuilt(), ["feat-a", "sent"])
    rmSync(join(w.a.machine, "distribute"), { recursive: true })
    assert.deepEqual(await rebuilt(), ["done", "feat-a", "sent"])
  })

  test("분배를 끈 저장소도 넘김 장부를 잃으면 회신까지 끝난 보낸 기록으로 줄을 다시 만든다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, ".orch", "config.json"), "{}")
    const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다.")
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    await syncB(w)
    await tick(w.a, 1)
    const [record] = readRecords(w.a.repo)
    assert.equal(record.state, "done")
    rmSync(join(w.a.machine, "distribute"), { recursive: true })
    await tick(w.a, 2)
    await tick(w.a, 3)
    assert.deepEqual(
      ledger(w.a).map((row) => [row.instance, row.item, row.handoff]),
      [[B.id, "feat-a", record.id]],
    )
    assert.match((await status(w.a)).stdout, /^DISTRIBUTE env-b 1\/2$/m)
  })

  for (const [when, lostBeforeLast] of [
    ["지금 인계 뒤에", false],
    ["지금 인계 바로 전에", true],
  ] as const)
    test(`여러 번 넘기고 되돌아온 기능은 ${when} 장부를 잃어도 지금 넘겨 둔 것으로 센다`, async () => {
      const w = world()
      writeFileSync(join(w.a.repo, ".orch", "config.json"), "{}")
      let minute = 0
      const move = async (from: typeof w.a, item: string, to: string) => {
        const done = await handoff(from, item, "--on", to, "--summary", "사람이 직접 넘긴다.")
        assert.equal(done.status, 0, done.stdout + done.stderr)
        await syncB(w)
        await tick(w.a, ++minute)
        await syncB(w)
      }
      await move(w.a, "feat-a", B.environment)
      await move(w.b, "issue-7", A.environment)
      await move(w.a, "issue-7", B.environment)
      await move(w.b, "issue-7", A.environment)
      const lose = () => rmSync(join(w.a.machine, "distribute"), { recursive: true })
      if (lostBeforeLast) lose()
      await move(w.a, "issue-7", B.environment)
      assert.match((await status(w.a)).stdout, /^DISTRIBUTE env-b 1\/2$/m)
      if (!lostBeforeLast) lose()
      for (let i = 0; i < 3; i++) await tick(w.a, ++minute)
      assert.match((await status(w.a)).stdout, /^DISTRIBUTE env-b 1\/2$/m)
      const last = readRecords(w.a.repo)
        .filter((r) => r.role === "send")
        .sort((a, b) => Date.parse(a.recordedAt!) - Date.parse(b.recordedAt!))
        .at(-1)!
      assert.deepEqual(
        ledger(w.a)
          .filter((row) => !row.endedAt)
          .map((row) => row.handoff),
        [last.id],
      )
    })

  test("되돌아온 인계만 남은 저장소는 장부를 잃으면 한 번만 맞춘다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, ".orch", "config.json"), "{}")
    ok(await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다."))
    await syncB(w)
    await tick(w.a, 1)
    ok(await handoff(w.b, "issue-7", "--on", A.environment, "--summary", "되돌려 보낸다."))
    await tick(w.a, 2)
    rmSync(join(w.a.machine, "distribute"), { recursive: true })
    await tick(w.a, 3)
    assert.deepEqual(ledger(w.a), [])
    assert.equal(await onMac(w.a, () => ledgerSynced(w.a.repo, readLedger())), true, "맞춘 장부 번호가 남아 다음 틱이 다시 만들지 않는다")
  })

  test("처음 적은 시각이 없는 옛 보낸 기록의 기능도 되돌아오면 넘긴 수에서 뺀다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, ".orch", "config.json"), "{}")
    const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다.")
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    const [{ recordedAt: _, ...old }] = readRecords(w.a.repo)
    writeFileSync(join(w.a.repo, ".orch", "state", "handoffs", `${old.id}.json`), JSON.stringify({ ...old, updatedAt: "2026-12-01T00:00:00.000Z" }))
    rmSync(join(w.a.machine, "distribute"), { recursive: true })
    await syncB(w)
    const back = await handoff(w.b, "issue-7", "--on", A.environment, "--summary", "되돌려 보낸다.")
    assert.equal(back.status, 0, back.stdout + back.stderr)
    for (const minute of [1, 2, 3]) await tick(w.a, minute)
    assert.equal(readRecords(w.a.repo).find((r) => r.id === old.id)?.recordedAt, "2026-12-01T00:00:00.000Z")
    assert.match((await status(w.a)).stdout, /^DISTRIBUTE env-b 0\/2$/m)
  })

  test("루프가 죽어 남은 예약은 10분 뒤 인계 기록이 없으면 지운다", async () => {
    const w = world()
    assert.deepEqual(await reserve(w.a, w.a.repo, "feat-a", 2), { instance: { id: B.id, max: 2 } })
    const reservedAt = (Date.parse(String(ledger(w.a)[0].recordedAt)) - T0) / MIN
    await tick(w.a, reservedAt + 5)
    assert.equal(ledger(w.a).length, 1)
    await tick(w.a, reservedAt + 11)
    assert.deepEqual(ledger(w.a), [])
  })
})

test("진입점은 인계와 분배 상태 명령을 알맞은 스크립트에 전달한다", async () => {
  const w = world()
  freshReference(join(w.a.repo, ".orch"))
  const sent = await throughEntry((start) => orch(["board", "handoff", "feat-a", "--on", "mac-b", "--prepare"], start), w.a.repo)
  const viewed = await throughEntry((start) => orch(["distribute", "status", "--json"], start), w.a.repo)
  assert.deepEqual(
    sent.started.map(({ script, args }) => ({ script, args })),
    [{ script: "board/board-handoff.ts", args: ["feat-a", "--on", "mac-b", "--prepare"] }],
  )
  assert.deepEqual(
    viewed.started.map(({ script, args }) => ({ script, args })),
    [{ script: "distribute/distribute-status.ts", args: ["--json"] }],
  )
})
