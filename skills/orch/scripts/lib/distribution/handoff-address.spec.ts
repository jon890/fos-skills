// 맥 사이 인계에서 상대를 환경과 장치 이름으로 알아보는 규칙과 코디네이터 주소 변경을 본다. 준비 도구는 handoff-world.ts 에 있다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { describe, test } from "node:test"
import { peerDeviceLines } from "../../doctor/orch-doctor.ts"
import { formatAddress, readRecords } from "./handoff-records.ts"
import { A, B, type Mac, asMac, gitIn, world, worldOf, send, syncB, syncA, items, ok, byEnvironment, rawBox, peerConfig, orcaSend, notifyAddress } from "../../../tests/helpers/handoff-world.ts"

describe("환경으로 알아보는 상대와 주소 변경", () => {
  test("세션이 다시 떠 터미널이 바뀐 상대의 인계와 회신을 장치 이름으로 알아보고 받는다", async () => {
    const w = world()
    byEnvironment(w)
    ok(await send(w, { FAKE_ORCA_SELF: "term_a_new" }))
    const received = await syncB(w, { FAKE_ORCA_SELF: "term_b_new" })
    ok(received)
    assert.match(String(received.stdout), /^HANDOFF-RECEIVED issue-7 /m, "등록한 주소와 다른 터미널에서 온 요청도 장치가 맞으면 받는다")
    // 걸린 기능 없이 다시 뜬 상대는 주소 변경을 보내지 않는다. 받은 메시지의 보낸 터미널로 주소를 맞춰 회신이 새 터미널로 간다
    assert.match(String(received.stdout), /^HANDOFF-ADDRESS env-a term_aaaa term_a_new$/m)
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, "term_a_new")
    assert.equal(rawBox(w).messages.at(-1)!.target, "term_a_new", "회신은 요청을 보낸 새 터미널로 간다")
    const done = await syncA(w)
    assert.match(String(done.stdout), /^HANDOFF-DONE feat-a /m, "기록에 적힌 주소와 다른 터미널의 회신도 받는다")
    assert.match(String(done.stdout), /^HANDOFF-ADDRESS env-b term_bbbb term_b_new$/m, "회신을 보낸 새 터미널로 상대 주소를 맞춘다")
  })

  test("다음 동기화로 미뤄진 옛 터미널의 요청이 그 뒤에 받은 새 주소를 되돌리지 않는다", async () => {
    const w = world()
    byEnvironment(w)
    ok(await send(w, { FAKE_ORCA_SELF: "term_a_old" }))
    // 요청을 보낸 뒤 GitHub 브랜치가 앞으로 가 받는 쪽이 요청을 다음 동기화로 미룬다
    gitIn(w, w.worktree, "commit", "-q", "--allow-empty", "-m", "more")
    gitIn(w, w.worktree, "push", "-q", "origin", "feat/x")
    ok(orcaSend(w.a, B.environment, B.coordinator, formatAddress({ from: A.id, to: B.id, coordinator: "term_a_new" }), { FAKE_ORCA_SELF: "term_a_new" }))
    const first = await syncB(w)
    assert.match(String(first.stdout), /^HANDOFF-WAIT /m)
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, "term_a_new")
    const second = await syncB(w)
    assert.doesNotMatch(String(second.stdout), /HANDOFF-ADDRESS/)
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, "term_a_new", "옛 요청을 다시 처리해도 새 주소가 남는다")
  })

  test("터미널 주소로 등록한 상대는 다른 터미널에서 보낸 메시지로 주소를 바꾸지 않는다", async () => {
    const w = world()
    ok(await send(w, { FAKE_ORCA_SELF: "term_a_new" }))
    const skipped = await syncB(w)
    assert.match(String(skipped.stdout), /^HANDOFF-SKIP msg_1 /m)
    assert.equal(peerConfig(w.b).peer?.coordinator, A.coordinator)
  })

  test("장치 이름이 머신 정책의 devices 에 없는 메시지는 처리하지 않는다", async () => {
    const w = world()
    byEnvironment(w)
    ok(await send(w, { FAKE_ORCA_DEVICE: "OTHER-DEVICE" }))
    const skipped = await syncB(w)
    ok(skipped)
    assert.match(String(skipped.stdout), /^HANDOFF-SKIP msg_1 보낸 쪽\(term_aaaa on OTHER-DEVICE\)이 이 저장소에 등록한 상대 코디네이터가 아니다$/m)
    assert.equal(items(w.b).length, 0)
  })

  test("머신 정책에 장치 이름을 더하면 보류했던 인계를 다음 --sync 에서 한 번 받는다", async () => {
    const w = world()
    byEnvironment(w)
    ok(await send(w, { FAKE_ORCA_DEVICE: "OTHER-DEVICE" }))
    assert.match(String((await syncB(w)).stdout), /HANDOFF-SKIP msg_1 /)
    assert.doesNotMatch(String((await syncB(w)).stdout), /HANDOFF-SKIP/)
    const file = w.b.env.ORCH_MULTI_MAC_POLICY!
    const policy = JSON.parse(readFileSync(file, "utf8"))
    for (const peer of policy.peers) if (peer.id === A.id) peer.devices = [...(peer.devices ?? []), "OTHER-DEVICE"]
    writeFileSync(file, JSON.stringify(policy))
    const fixed = await syncB(w)
    ok(fixed)
    assert.match(String(fixed.stdout), /^HANDOFF-RECEIVED issue-7 /m)
    assert.equal(items(w.b).length, 1)
    assert.match(String((await syncB(w)).stdout), /^HANDOFF-SYNC 0$/m)
  })

  test("doctor 는 환경으로 알아보는 상대가 있는 저장소의 받은편지함에서 등록되지 않은 장치 이름을 알린다", async () => {
    const lines = (mac: Mac) => asMac(worldOf(mac), mac, () => peerDeviceLines(mac.repo, "run_b"))
    const w = world()
    ok(await send(w, { FAKE_ORCA_DEVICE: "OTHER-DEVICE" }))
    assert.deepEqual(await lines(w.b), [], "터미널 주소로만 대조하는 저장소는 받은편지함을 보지 않는다")
    byEnvironment(w)
    assert.equal((await lines(w.b))[0], "PEER-DEVICE-UNKNOWN OTHER-DEVICE")
    const known = world()
    byEnvironment(known)
    ok(await send(known))
    assert.deepEqual(await lines(known.b), [], "등록한 장치의 메시지는 알리지 않는다")
    // 한 저장소에 환경으로 알아보는 상대와 터미널 주소로 대조하는 상대가 함께 있다. 주소로 대조하는 상대는 devices 가 없다
    const mixed = world()
    const policy = JSON.parse(readFileSync(mixed.b.env.ORCH_MULTI_MAC_POLICY!, "utf8"))
    writeFileSync(
      mixed.b.env.ORCH_MULTI_MAC_POLICY!,
      JSON.stringify({
        ...policy,
        peers: [...policy.peers, { id: "env-h", names: ["home"], addresses: [], devices: ["DEVICE-H"] }],
        repos: [...policy.repos, { repo: "jon890/fos-skills", peer: "env-h", match: "environment" }],
      }),
    )
    ok(await send(mixed))
    assert.deepEqual(await lines(mixed.b), [], "터미널 주소로 대조하는 상대가 그 주소에서 보낸 메시지는 알리지 않는다")
  })

  test("주소 변경 메시지는 저장소 경계 설정과 끝나지 않은 인계 기록의 주소만 바꾸고 머신 정책은 그대로 둔다", async () => {
    const w = world()
    byEnvironment(w)
    ok(await send(w))
    const policyBefore = readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, "utf8")
    // 받는 쪽(B) 코디네이터가 다시 떠 새 터미널을 알린다
    ok(orcaSend(w.b, A.environment, A.coordinator, formatAddress({ from: B.id, to: A.id, coordinator: "term_b_new" }), { FAKE_ORCA_SELF: "term_b_new" }))
    const changed = await syncA(w)
    ok(changed)
    assert.match(String(changed.stdout), /^HANDOFF-ADDRESS env-b term_bbbb term_b_new$/m)
    assert.equal(peerConfig(w.a).peers?.[0].coordinator, "term_b_new", "저장소 경계 설정의 주소가 바뀐다")
    assert.equal(readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, "utf8"), policyBefore, "머신 정책은 바뀌지 않는다")
    assert.equal(readRecords(w.a.repo)[0].peer.coordinator, "term_b_new", "끝나지 않은 인계 기록의 주소도 바뀐다")
    // 회신이 없어 같은 인계를 다시 보내면 새 주소로 간다
    ok(await send(w))
    assert.equal(rawBox(w).messages.at(-1)!.target, "term_b_new")
    ok(await syncB(w, { FAKE_ORCA_SELF: "term_b_new" }))
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-DONE feat-a /m, "새 주소의 상대가 보낸 회신으로 인계가 끝난다")
    // 같은 주소 변경을 다시 받아도 바뀌는 것이 없다
    ok(orcaSend(w.b, A.environment, A.coordinator, formatAddress({ from: B.id, to: A.id, coordinator: "term_b_new" }), { FAKE_ORCA_SELF: "term_b_new" }))
    assert.doesNotMatch(String((await syncA(w)).stdout), /HANDOFF-ADDRESS/)
  })

  test("터미널 주소로 등록한 상대(coordinators 규칙)의 주소 변경 메시지는 받지 않는다", async () => {
    const w = world()
    ok(orcaSend(w.b, A.environment, A.coordinator, formatAddress({ from: B.id, to: A.id, coordinator: "term_b_new" })))
    const skipped = await syncA(w)
    ok(skipped)
    assert.match(String(skipped.stdout), /^HANDOFF-SKIP msg_1 .*환경으로 알아보는 상대.*가 아니라 주소를 바꾸지 않는다$/m)
    assert.equal(peerConfig(w.a).peer?.coordinator, B.coordinator)
  })

  test("코디네이터 터미널이 바뀌면 넘긴 쪽과 받은 쪽 모두 진행 중인 기능의 상대에게 한 번만 알린다", async () => {
    const w = world()
    byEnvironment(w)
    ok(await send(w))
    ok(await syncB(w))
    // 받은 쪽(사람 없는 원격 인스턴스)이 다시 떴다. 받은 기능의 이슈가 열려 있어 넘긴 맥에 알린다
    const fromB = await notifyAddress(w.b, "term_b_new", { FAKE_ORCA_SELF: "term_b_new" })
    ok(fromB)
    assert.equal(String(fromB.stdout).trim(), "ADDRESS-NOTICE env-a term_b_new")
    assert.equal(String((await notifyAddress(w.b, "term_b_new")).stdout), "", "같은 터미널로는 다시 보내지 않는다")
    // 넘긴 쪽도 넘김 장부에 끝나지 않은 줄이 있어 받은 쪽에 알린다
    const fromA = await notifyAddress(w.a, "term_a_new", { FAKE_ORCA_SELF: "term_a_new" })
    assert.equal(String(fromA.stdout).trim(), "ADDRESS-NOTICE env-b term_a_new")
    const subjects = rawBox(w).messages.map((m) => m.subject)
    assert.deepEqual(
      subjects.filter((x) => x.startsWith("[orch 주소 변경]")),
      ["[orch 주소 변경] env-b", "[orch 주소 변경] env-a"],
    )
    ok(await syncA(w))
    ok(await syncB(w))
    assert.equal(peerConfig(w.a).peers?.[0].coordinator, "term_b_new")
    assert.equal(peerConfig(w.b).peers?.[0].coordinator, "term_a_new")
  })

  test("주소 변경을 보내지 못한 상대는 기억해 두고 다음에 다시 보내며, 진행 중인 기능이 없으면 보내지 않는다", async () => {
    const w = world()
    byEnvironment(w)
    assert.equal(String((await notifyAddress(w.b, "term_b_new")).stdout), "", "받은 기능이 없으면 알릴 상대가 없다")
    ok(await send(w))
    ok(await syncB(w))
    const failed = await notifyAddress(w.b, "term_b_2", { FAKE_ORCA_FAIL: "1" })
    assert.match(String(failed.stdout), /^ADDRESS-NOTICE-FAIL env-a /m)
    const retried = await notifyAddress(w.b, "term_b_2")
    assert.equal(String(retried.stdout).trim(), "ADDRESS-NOTICE env-a term_b_2")
    assert.equal(String((await notifyAddress(w.b, "term_b_2")).stdout), "", "알린 뒤에는 같은 터미널로 다시 보내지 않는다")
    const closed = await notifyAddress(w.b, "term_b_3", {}, true)
    assert.equal(String(closed.stdout), "", "받은 기능의 이슈가 닫혔으면 알리지 않는다")
  })

  test("걸린 기능 없이 다시 뜬 뒤에 기능을 넘겨받으면 같은 터미널이어도 그때 새 주소를 알린다", async () => {
    const w = world()
    byEnvironment(w)
    assert.equal(String((await notifyAddress(w.b, "term_b_new")).stdout), "", "다시 뜬 때에는 걸린 기능이 없어 보내지 않는다")
    ok(await send(w))
    ok(await syncB(w))
    const later = await notifyAddress(w.b, "term_b_new", { FAKE_ORCA_SELF: "term_b_new" })
    assert.equal(String(later.stdout).trim(), "ADDRESS-NOTICE env-a term_b_new", "터미널은 그대로지만 이 상대에게는 아직 알리지 않았다")
    assert.equal(String((await notifyAddress(w.b, "term_b_new")).stdout), "")
    assert.match(String((await syncA(w)).stdout), /^HANDOFF-ADDRESS env-b term_bbbb term_b_new$/m)
  })
})
