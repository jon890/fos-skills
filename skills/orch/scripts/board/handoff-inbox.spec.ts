// 받은편지함의 네 갈래(인계, 주소 변경, 되돌림 실패, 질문 전달)가 메시지를 거절하고 통과시키는 규칙을 표로 본다.
// 갈래마다 출력 전체, 읽은 것으로 적는지(seen.json), 보류한 것으로 적는지(noticed.json)를 함께 본다.
// 준비 도구는 handoff-world.ts 에 있다. 보류했다가 설정을 고친 뒤 받는 흐름은 handoff-transfer.spec.ts 와 handoff-address.spec.ts 가 본다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { describe, test } from "node:test"
import { bodyHash, formatRelay } from "../core/relay.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { formatAddress, formatMessage, formatReturnFailed, readNoticed, readRecords, readSeen, writeRecord, type HandoffRecord } from "../lib/distribution/handoff-records.ts"
import { readRelays } from "../lib/distribution/relay-records.ts"
import { claimMarker, issuesState, ISSUE, KEY } from "../../tests/helpers/claims-data.ts"
import { A, B, asMac, byEnvironment, handoff, ok, peerConfig, world, type World } from "../../tests/helpers/handoff-world.ts"

type Text = { subject: string; body: string }
type Mail = Text & { from?: string }

const ID = "ho-20261224000000-abcd"
const QUESTION = `${ID}-q1`
const FROM_B = `${B.coordinator} on ${B.device}`
const route = { from: B.id, to: A.id }
const KINDS = {
  인계: formatMessage({ kind: "reply", id: ID, issue: ISSUE, branch: "feat/x", commit: "a".repeat(40), ...route, summary: "" }),
  "주소 변경": formatAddress({ ...route, coordinator: "term_b_new" }),
  "되돌림 실패": formatReturnFailed({ id: ID, ...route, reason: "push" }),
  "질문 전달": formatRelay({ type: "closed", id: QUESTION, ...route, by: "session" }),
} satisfies Record<string, Text>
type Kind = keyof typeof KINDS
const broken = (text: Text): Text => ({ ...text, body: "깨진 본문" })

// A 가 B 로 인계 ID 를 보냈고 B 가 맡은 상태. 두 맥은 서로를 환경과 장치 이름으로 알아본다
async function sentWorld(change: Partial<HandoffRecord> = {}): Promise<World> {
  const w = world()
  byEnvironment(w)
  writeFileSync(w.gh, JSON.stringify(issuesState({ [KEY]: { title: "두 맥 인계", comments: [{ id: 1, ...claimMarker("jon890", B) }] } })))
  const [item] = JSON.parse(readFileSync(w.a.board, "utf8")).items
  writeFileSync(w.a.board, JSON.stringify({ items: [{ ...item, handoff: ID }] }))
  const peer = { id: B.id, environment: B.environment, coordinator: B.coordinator }
  const record: HandoffRecord = {
    version: 1,
    id: ID,
    role: "send",
    state: "sent",
    issue: ISSUE,
    item: "feat-a",
    peer,
    branch: "feat/x",
    commit: "a".repeat(40),
    summary: "",
    messages: [],
    updatedAt: "",
  }
  await asMac(w, w.a, () => writeRecord(w.a.repo, { ...record, ...change }))
  return w
}

// A 의 받은편지함을 이 메시지들로 바꾼다. id 는 msg_1 부터다
function deliver(w: World, ...mails: Mail[]): void {
  const messages = mails.map(({ from = FROM_B, ...text }, i) => ({ id: `msg_${i + 1}`, to: A.environment, target: A.coordinator, from_handle: from, sequence: i + 1, ...text }))
  writeFileSync(w.box, JSON.stringify({ next: mails.length + 1, messages }))
}

async function sync(w: World, ...extra: string[]): Promise<string[]> {
  const done = await handoff(w.a, "--sync", "--run", "run_a", ...extra)
  ok(done)
  return String(done.stdout).trimEnd().split("\n")
}

const marks = (w: World) => asMac(w, w.a, () => ({ seen: [...readSeen(w.a.repo)], noticed: [...readNoticed(w.a.repo)] }))
const sentRecord = (w: World) => asMac(w, w.a, () => readRecords(w.a.repo)[0])

// 끝냄은 읽은 것으로 적고 처리한 수에 센다. 보류는 다시 보되 같은 알림을 되풀이하지 않는다
async function rejects(w: World, why: string, then: "끝냄" | "보류"): Promise<void> {
  assert.deepEqual(await sync(w), [`HANDOFF-SKIP msg_1 ${why}`, `HANDOFF-SYNC ${then === "끝냄" ? 1 : 0}`])
  assert.deepEqual(await marks(w), then === "끝냄" ? { seen: ["msg_1"], noticed: [] } : { seen: [], noticed: ["msg_1"] })
  assert.deepEqual(await sync(w), ["HANDOFF-SYNC 0"], "다시 돌려도 같은 거절을 알리지 않는다")
}

const LOCAL = (from: string) => `보낸 쪽(${from})이 다른 맥에서 온 메시지가 아니다`
const STRANGER = "term_x on DEVICE-X"
const UNREGISTERED = `보낸 쪽(${STRANGER})이 이 저장소에 등록한 상대 코디네이터가 아니다`
const NOT_BY_DEVICE = (from: string) => `보낸 쪽(${from})이 환경으로 알아보는 상대(머신 정책 match: "environment")가 아니라 주소를 바꾸지 않는다`

describe("받은편지함의 네 갈래가 함께 하는 확인", () => {
  const rules: Array<{ kind: Kind; malformed: string; stranger: string; passed: string }> = [
    { kind: "인계", malformed: "인계 메시지의 꼴이 틀렸다", stranger: UNREGISTERED, passed: `HANDOFF-DONE feat-a ${ID} 원본 항목을 내렸다` },
    { kind: "주소 변경", malformed: "주소 변경 메시지의 꼴이 틀렸다", stranger: NOT_BY_DEVICE(STRANGER), passed: "HANDOFF-ADDRESS env-b term_bbbb term_b_new" },
    {
      kind: "되돌림 실패",
      malformed: "되돌림 실패 메시지의 꼴이 틀렸다",
      stranger: UNREGISTERED,
      passed: `HANDOFF-RETURN-FAILED feat-a ${ID} mac-b 가 되돌리지 못했다: 진행 중 커밋을 push 하지 못했다. 그 인스턴스의 코디네이터 세션에서 확인한다`,
    },
    { kind: "질문 전달", malformed: "질문 전달 메시지의 꼴이 틀렸다", stranger: UNREGISTERED, passed: `RELAY-CLOSED ${QUESTION} 원격 세션에서 답했다` },
  ]
  for (const { kind, malformed, stranger, passed } of rules) {
    const text = KINDS[kind]
    const cases: Array<{ name: string; mail: Mail; why: string; then: "끝냄" | "보류" }> = [
      { name: "꼴이 틀리면 끝낸다", mail: broken(text), why: malformed, then: "끝냄" },
      { name: "꼴과 보낸 쪽이 모두 틀리면 꼴을 먼저 알린다", mail: { ...broken(text), from: B.coordinator }, why: malformed, then: "끝냄" },
      { name: "로컬 메시지면 끝낸다", mail: { ...text, from: B.coordinator }, why: LOCAL(B.coordinator), then: "끝냄" },
      { name: "보낸 쪽이 비었으면 끝낸다", mail: { ...text, from: "" }, why: LOCAL("없음"), then: "끝냄" },
      { name: "등록하지 않은 상대면 보류한다", mail: { ...text, from: STRANGER }, why: stranger, then: "보류" },
    ]
    for (const { name, mail, why, then } of cases)
      test(`${kind}: ${name}`, async () => {
        const w = await sentWorld()
        deliver(w, mail)
        await rejects(w, why, then)
      })

    test(`${kind}: 확인을 통과하면 처리하고 읽은 것으로 적는다`, async () => {
      const w = await sentWorld()
      deliver(w, text)
      assert.deepEqual(await sync(w), [passed, "HANDOFF-SYNC 1"])
      assert.deepEqual(await marks(w), { seen: ["msg_1"], noticed: [] })
    })
  }
})

describe("확인을 마친 뒤 갈래마다 보는 조건", () => {
  const missing = `이 맥이 그 상대로 보낸 인계 ${ID} 의 기록이 없다`
  const failed = (change: Partial<typeof route>) => formatReturnFailed({ id: ID, ...route, ...change, reason: "push" })
  const other = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }
  const addressMismatch = "주소 변경의 보낸 맥이나 받는 맥이 등록한 값과 다르다"
  const cases: Array<{ name: string; record?: Partial<HandoffRecord>; mail: Mail; why: string; then: "끝냄" | "보류" }> = [
    { name: "되돌림 실패: 그 번호의 기록이 아예 없으면 끝낸다", record: { id: "ho-20261224000000-wxyz" }, mail: failed({}), why: missing, then: "끝냄" },
    { name: "인계 회신: 그 번호의 기록이 아예 없으면 끝낸다", record: { id: "ho-20261224000000-wxyz" }, mail: KINDS.인계, why: `이 맥이 보낸 인계 ${ID} 의 기록이 없다`, then: "끝냄" },
    {
      name: "인계 회신: 이슈가 인계 기록과 다르면 끝낸다",
      mail: formatMessage({ kind: "reply", id: ID, issue: ISSUE.replace(/7$/, "8"), branch: "feat/x", commit: "a".repeat(40), ...route, summary: "" }),
      why: "회신의 이슈나 보낸 맥이 인계 기록과 다르다",
      then: "끝냄",
    },
    { name: "주소 변경: 보낸 맥이 등록한 값과 다르면 보류한다", mail: formatAddress({ ...route, from: "env-z", coordinator: "term_b_new" }), why: addressMismatch, then: "보류" },
    { name: "주소 변경: 받는 맥이 이 맥이 아니면 보류한다", mail: formatAddress({ ...route, to: "env-z", coordinator: "term_b_new" }), why: addressMismatch, then: "보류" },
    { name: "되돌림 실패: 이 맥이 받은 인계면 끝낸다", record: { role: "receive", state: "replied" }, mail: failed({}), why: missing, then: "끝냄" },
    { name: "되돌림 실패: 다른 상대로 보낸 인계면 보류한다", record: { peer: other }, mail: failed({}), why: missing, then: "보류" },
    { name: "되돌림 실패: 보낸 맥이 등록한 값과 다르면 보류한다", mail: failed({ from: "env-z" }), why: missing, then: "보류" },
    { name: "되돌림 실패: 받는 맥이 이 맥이 아니면 보류한다", mail: failed({ to: "env-z" }), why: missing, then: "보류" },
    { name: "인계 회신: 이 맥이 보낸 기록이 없으면 끝낸다", record: { role: "receive", state: "replied" }, mail: KINDS.인계, why: `이 맥이 보낸 인계 ${ID} 의 기록이 없다`, then: "끝냄" },
    { name: "인계 회신: 다른 상대로 보낸 인계면 보류한다", record: { peer: other }, mail: KINDS.인계, why: "회신한 쪽이 지금 등록한 상대가 아니다", then: "보류" },
    {
      name: "인계 회신: 보낸 맥이 인계 기록과 다르면 끝낸다",
      mail: formatMessage({ kind: "reply", id: ID, issue: ISSUE, branch: "feat/x", commit: "a".repeat(40), ...route, from: "env-z", summary: "" }),
      why: "회신의 이슈나 보낸 맥이 인계 기록과 다르다",
      then: "끝냄",
    },
    {
      name: "인계 요청: 이 맥이 보낸 인계면 끝낸다",
      mail: formatMessage({ kind: "request", id: ID, issue: ISSUE, branch: "", commit: "", ...route, summary: "요약" }),
      why: `인계 ${ID} 는 이 맥이 보낸 인계다`,
      then: "끝냄",
    },
    {
      name: "인계 요청: 이슈 주소가 틀리면 끝낸다",
      mail: formatMessage({ kind: "request", id: "ho-20261224000000-wxyz", issue: "이슈-7", branch: "", commit: "", ...route, summary: "요약" }),
      why: "이슈 주소가 틀렸다: 이슈-7",
      then: "끝냄",
    },
    {
      name: "인계 요청: 받는 맥이 이 맥이 아니면 보류한다",
      mail: formatMessage({ kind: "request", id: "ho-20261224000000-wxyz", issue: ISSUE, branch: "", commit: "", from: B.id, to: "env-z", summary: "요약" }),
      why: "받는 맥(env-z)이 이 맥(env-a)이 아니다",
      then: "보류",
    },
  ]
  for (const { name, record, mail, why, then } of cases)
    test(name, async () => {
      const w = await sentWorld(record)
      deliver(w, mail)
      await rejects(w, why, then)
    })

  test("되돌림 실패: 기다리던 가져오기 요청을 끝난 것으로 적는다", async () => {
    const w = await sentWorld({ pullRequestedAt: "2026-12-24T00:00:00.000Z" })
    deliver(w, KINDS["되돌림 실패"])
    await sync(w)
    assert.ok((await sentRecord(w)).pullSettledAt)
  })

  test("주소 변경: 보류한 사이 그 상대가 다른 터미널에서 메시지를 보냈으면 옛 주소로 바꾸지 않고 끝낸다", async () => {
    const w = await sentWorld()
    const known = readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, "utf8")
    writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, known.replace(B.device, "DEVICE-OLD"))
    const old: Mail = { ...formatAddress({ ...route, coordinator: "term_b_old" }), from: `term_b_old on ${B.device}` }
    deliver(w, old)
    assert.deepEqual(await sync(w), [`HANDOFF-SKIP msg_1 ${NOT_BY_DEVICE(old.from!)}`, "HANDOFF-SYNC 0"])
    writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, known)
    deliver(w, old, { ...KINDS["되돌림 실패"], from: `term_b_new on ${B.device}` })
    const lines = await sync(w)
    assert.equal(lines.length, 2, lines.join("\n"))
    assert.match(lines[0], /^HANDOFF-RETURN-FAILED /)
    assert.equal(lines[1], "HANDOFF-SYNC 2")
    assert.equal(peerConfig(w.a).peer?.coordinator, B.coordinator, "주소는 그대로다")
    assert.deepEqual((await marks(w)).seen, ["msg_1", "msg_2"])
  })

  test("주소 변경: 보류한 적이 없으면 그 상대가 옛 터미널에서 보낸 메시지가 뒤에 있어도 주소를 바꾼다", async () => {
    const w = await sentWorld()
    deliver(w, KINDS["주소 변경"], KINDS["되돌림 실패"])
    assert.equal((await sync(w))[0], "HANDOFF-ADDRESS env-b term_bbbb term_b_new")
  })

  test("주소 변경: 보류한 뒤 그 상대의 다른 메시지가 없으면 설정을 고친 다음 주소를 바꾼다", async () => {
    const w = await sentWorld()
    const known = readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, "utf8")
    writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, known.replace(B.device, "DEVICE-OLD"))
    deliver(w, KINDS["주소 변경"])
    await sync(w)
    writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, known)
    assert.deepEqual(await sync(w), ["HANDOFF-ADDRESS env-b term_bbbb term_b_new", "HANDOFF-SYNC 1"])
  })
})

describe("받은편지함을 도는 순서와 처리 도중의 오류", () => {
  test("네 갈래가 섞여 있으면 온 순서대로 처리하고, 인계가 아닌 메시지는 건드리지 않는다", async () => {
    const w = await sentWorld()
    deliver(
      w,
      broken(KINDS["질문 전달"]),
      { ...KINDS["되돌림 실패"], from: STRANGER },
      { subject: "작업 상태", body: "인계와 상관없는 글" },
      KINDS["되돌림 실패"],
      { ...KINDS.인계, from: B.coordinator },
      KINDS["질문 전달"],
      { ...KINDS["주소 변경"], from: STRANGER },
      KINDS.인계,
    )
    const lines = await sync(w)
    assert.deepEqual(
      lines.map((line) => line.split(" ").slice(0, 2).join(" ")),
      ["HANDOFF-SKIP msg_1", "HANDOFF-SKIP msg_2", "HANDOFF-RETURN-FAILED feat-a", "HANDOFF-SKIP msg_5", `RELAY-CLOSED ${QUESTION}`, "HANDOFF-SKIP msg_7", "HANDOFF-DONE feat-a", "HANDOFF-SYNC 5"],
    )
    assert.deepEqual(await marks(w), { seen: ["msg_1", "msg_4", "msg_5", "msg_6", "msg_8"], noticed: ["msg_2", "msg_7"] })
  })

  test("--relay-only 는 질문 전달만 처리하고 나머지는 다음 --sync 에 남긴다", async () => {
    const w = await sentWorld()
    deliver(w, broken(KINDS.인계), broken(KINDS["주소 변경"]), broken(KINDS["되돌림 실패"]), broken(KINDS["질문 전달"]))
    assert.deepEqual(await sync(w, "--relay-only"), ["HANDOFF-SKIP msg_4 질문 전달 메시지의 꼴이 틀렸다", "HANDOFF-SYNC 1"])
    assert.deepEqual(await marks(w), { seen: ["msg_4"], noticed: [] })
    assert.equal((await sync(w)).at(-1), "HANDOFF-SYNC 3")
  })

  test("--relay-only 로 받은 질문은 GitHub 에서 이슈 제목을 읽지 않는다", async () => {
    const w = await sentWorld()
    const body = "결정: 캐시 만료 시간"
    deliver(w, formatRelay({ type: "question", id: QUESTION, rev: 1, handoff: ID, issue: ISSUE, ...route, kind: "decision", hash: bodyHash(body), body }))
    assert.deepEqual(await sync(w, "--relay-only"), [`RELAY-QUESTION ${QUESTION} mac-b ${ISSUE}`, "HANDOFF-SYNC 1"])
    assert.equal(await asMac(w, w.a, () => readRelays(w.a.repo)[0].title), "이슈 #7")
  })

  test("이번에 받은 인계를 맡지 못했으면 메시지 없이 이어 가는 단계에서 같은 인계를 또 처리하지 않는다", async () => {
    const w = await sentWorld()
    writeFileSync(w.a.board, JSON.stringify({ items: [] }))
    deliver(w, formatMessage({ kind: "request", id: "ho-20261224000000-wxyz", issue: ISSUE, branch: "", commit: "", ...route, summary: "요약" }))
    const lines = await sync(w)
    assert.equal(lines.length, 2, lines.join("\n"))
    assert.match(lines[0], /^HANDOFF-WAIT issue-7 맡음 댓글을 달지 못해 작업 대기로 둔다: /)
    assert.equal(lines[1], "HANDOFF-SYNC 0")
  })

  // 기록에 상대가 없으면 상대를 대조하다 오류가 난다. 인계와 질문 전달은 인계나 질문의 번호로, 나머지는 메시지 id 로 알린다
  const thrown: Array<{ kind: Kind; mail: Mail; head: string }> = [
    { kind: "인계", mail: KINDS.인계, head: `HANDOFF-WAIT ${ID} ` },
    { kind: "되돌림 실패", mail: KINDS["되돌림 실패"], head: "HANDOFF-WAIT msg_1 " },
    { kind: "질문 전달", mail: KINDS["질문 전달"], head: `RELAY-WAIT ${QUESTION} ` },
  ]
  for (const { kind, mail, head } of thrown)
    test(`${kind}: 처리하다 오류가 나면 이유를 알리고 다음 --sync 에서 다시 본다`, async () => {
      const w = await sentWorld({ peer: undefined })
      deliver(w, mail)
      for (const _ of [1, 2]) {
        const lines = await sync(w)
        assert.equal(lines.length, 2, lines.join("\n"))
        assert.ok(lines[0].startsWith(head), lines[0])
        assert.equal(lines[1], "HANDOFF-SYNC 0")
      }
      assert.deepEqual(await marks(w), { seen: [], noticed: [] })
    })
})

describe("회신을 받아 원본을 정리하는 조건", () => {
  const board = (w: World) => JSON.parse(readFileSync(w.a.board, "utf8")).items as Array<Record<string, unknown>>
  const comments = (w: World, login: string, mac: typeof A) => {
    writeFileSync(
      w.gh,
      JSON.stringify(
        issuesState(
          { [KEY]: { title: "두 맥 인계", comments: [{ id: 1, ...claimMarker(login, mac) }], assignees: ["jon890", "other"] } },
          { permissions: { jon890: "admin", Jon890: "admin", other: "write" } },
        ),
      ),
    )
  }

  test("장치로 알아보는 상대는 기록의 주소가 옛 것이어도 회신을 받고, 터미널로 알아보는 상대면 보류한다", async () => {
    const old = { peer: { id: B.id, environment: B.environment, coordinator: "term_b_old" } }
    const byDevice = await sentWorld(old)
    deliver(byDevice, KINDS.인계)
    assert.deepEqual(await sync(byDevice), [`HANDOFF-DONE feat-a ${ID} 원본 항목을 내렸다`, "HANDOFF-SYNC 1"])
    const byTerminal = await sentWorld(old)
    writeFileSync(byTerminal.a.env.ORCH_MULTI_MAC_POLICY!, readFileSync(world().a.env.ORCH_MULTI_MAC_POLICY!, "utf8"))
    deliver(byTerminal, KINDS.인계)
    await rejects(byTerminal, "회신한 쪽이 지금 등록한 상대가 아니다", "보류")
  })

  test("이슈를 이 맥이 다시 맡고 있으면 회신이 와도 원본 항목을 내리지 않는다", async () => {
    const w = await sentWorld()
    comments(w, "jon890", A)
    deliver(w, KINDS.인계)
    assert.match((await sync(w))[0], /^HANDOFF-WAIT feat-a 회신은 왔지만 이슈의 맡은 쪽이 아직 받는 맥이 아니다/)
    assert.deepEqual([board(w).length, (await sentRecord(w)).state], [1, "sent"])
  })

  test("받은 맥이 다른 계정이면 이 맥의 계정만 담당자에서 빼고, 같은 계정이면 그대로 둔다", async () => {
    for (const [login, expected] of [
      ["other", ["other"]],
      ["Jon890", ["jon890", "other"]],
    ] as const) {
      const w = await sentWorld()
      comments(w, login, B)
      deliver(w, KINDS.인계)
      assert.match((await sync(w))[0], /^HANDOFF-DONE /)
      assert.deepEqual(JSON.parse(readFileSync(w.gh, "utf8")).issues[KEY].assignees, expected)
    }
  })

  test("원본 항목이 이미 없으면 인계를 끝내고, 보드에 쓰지 못하면 끝내지 않고 다음 --sync 에서 다시 본다", async () => {
    const gone = await sentWorld()
    writeFileSync(gone.a.board, JSON.stringify({ items: [] }))
    deliver(gone, KINDS.인계)
    assert.deepEqual(await sync(gone), [`HANDOFF-DONE feat-a ${ID} 원본 항목이 이미 없다`, "HANDOFF-SYNC 1"])
    const w = await sentWorld()
    deliver(w, KINDS.인계)
    boardWriteSeam.before = () => ({ ok: false, refusal: { kind: "invalid", message: "거절" }, warnings: [] })
    try {
      assert.match((await sync(w))[0], /^HANDOFF-WAIT feat-a 원본 항목을 내리지 못했다/)
    } finally {
      delete boardWriteSeam.before
    }
    assert.equal((await sentRecord(w)).state, "sent")
    assert.deepEqual(await sync(w), [`HANDOFF-DONE feat-a ${ID} 원본 항목을 내렸다`, "HANDOFF-SYNC 1"])
  })

  test("끝난 인계의 회신이 다시 오면 읽은 것으로만 적는다", async () => {
    const w = await sentWorld({ state: "done" })
    deliver(w, KINDS.인계)
    assert.deepEqual(await sync(w), ["HANDOFF-SYNC 1"])
    assert.equal(board(w)[0].handoff, ID, "그 사이 같은 표시가 남은 항목을 지우지 않는다")
  })
})

describe("보낸 터미널로 상대의 주소를 맞추는 조건", () => {
  const coordinator = (w: World) => {
    const { peer, peers } = peerConfig(w.a)
    return (peer ?? peers?.[0])?.coordinator
  }

  test("나중에 온 메시지가 인계와 상관없는 글이면 인계를 보낸 터미널로 맞춘다", async () => {
    const w = await sentWorld()
    deliver(w, { ...KINDS.인계, from: `term_b_new on ${B.device}` }, { subject: "작업 상태", body: "다른 세션의 글", from: `term_b_worker on ${B.device}` })
    await sync(w)
    assert.equal(coordinator(w), "term_b_new")
  })

  test("본문의 보낸 맥이나 받는 맥이 틀린 메시지, 터미널이 아닌 곳에서 온 메시지로는 바꾸지 않는다", async () => {
    const reply = (change: Partial<typeof route>) => formatMessage({ kind: "reply", id: ID, issue: ISSUE, branch: "feat/x", commit: "a".repeat(40), ...route, ...change, summary: "" })
    for (const mail of [
      { ...reply({ from: "env-z" }), from: `term_b_new on ${B.device}` },
      { ...reply({ to: "env-z" }), from: `term_b_new on ${B.device}` },
      { ...reply({}), from: `pane-1 on ${B.device}` },
    ]) {
      const w = await sentWorld()
      deliver(w, mail)
      await sync(w)
      assert.equal(coordinator(w), B.coordinator)
    }
  })

  test("보류한 주소 변경 뒤에 온 메시지가 그 새 터미널에서 온 것이면 주소를 바꾼다", async () => {
    const w = await sentWorld()
    const known = readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, "utf8")
    writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, known.replace(B.device, "DEVICE-OLD"))
    deliver(w, KINDS["주소 변경"])
    await sync(w)
    writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, known)
    deliver(w, KINDS["주소 변경"], { ...KINDS["되돌림 실패"], from: `term_b_new on ${B.device}` })
    assert.equal((await sync(w))[0], "HANDOFF-ADDRESS env-b term_bbbb term_b_new")
  })

  test("주소를 바꿀 때 다른 상대로 보낸 인계와 끝난 인계의 주소는 그대로 둔다", async () => {
    const w = await sentWorld()
    const record = await sentRecord(w)
    const other = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }
    await asMac(w, w.a, () => {
      writeRecord(w.a.repo, { ...record, id: "ho-20261224000000-cccc", peer: other })
      writeRecord(w.a.repo, { ...record, id: "ho-20261224000000-dddd", state: "done" })
    })
    deliver(w, KINDS["주소 변경"])
    await sync(w)
    assert.deepEqual((await asMac(w, w.a, () => readRecords(w.a.repo))).map((r) => [r.id.slice(-4), r.peer.coordinator]).sort(), [
      ["abcd", "term_b_new"],
      ["cccc", "term_cccc"],
      ["dddd", "term_bbbb"],
    ])
  })
})

describe("받은편지함을 읽는 조건", () => {
  const answer = (w: World, result: Record<string, unknown>) => {
    const inner = w.orca.get(w.a.env.ORCA!)!
    w.orca.set(w.a.env.ORCA!, (argv, env) => (argv[1] === "inbox" ? { code: result.ok ? 0 : 1, stdout: JSON.stringify(result), stderr: "", timedOut: false } : inner(argv, env)))
  }

  test("받은편지함을 읽지 못하면 처리한 메시지가 없다고 하지 않고 실패로 알린다", async () => {
    const w = await sentWorld()
    answer(w, { ok: false, error: { code: "busy", message: "읽지 못했다" } })
    const done = await handoff(w.a, "--sync", "--run", "run_a")
    assert.equal(done.status, 1)
    assert.match(String(done.stdout), /^HANDOFF-REFUSED 받은편지함을 읽지 못했다: /m)
    assert.doesNotMatch(String(done.stdout), /HANDOFF-SYNC/)
  })

  for (const [name, result] of [
    ["응답에 결과가 없으면", null],
    ["응답에 메시지 목록이 없으면", {}],
    ["메시지 목록이 null 이면", { messages: null }],
    ["메시지 목록이 배열이 아니면", { messages: { id: "msg_1" } }],
  ] as const)
    test(`${name} 메시지가 없다고 하지 않고 받은편지함을 읽지 못한 것으로 알린다`, async () => {
      const w = await sentWorld()
      answer(w, { ok: true, result })
      const done = await handoff(w.a, "--sync", "--run", "run_a")
      assert.equal(done.status, 1, String(done.stderr))
      assert.match(String(done.stdout), /^HANDOFF-REFUSED 받은편지함을 읽지 못했다: /m)
      assert.doesNotMatch(String(done.stdout), /HANDOFF-SYNC/)
    })

  test("메시지 목록이 빈 배열이면 메시지가 없는 것이다", async () => {
    const w = await sentWorld()
    answer(w, { ok: true, result: { messages: [] } })
    assert.deepEqual(await sync(w), ["HANDOFF-SYNC 0"])
  })

  test("제목, 본문, 순서가 빠진 메시지가 섞여도 나머지를 처리한다", async () => {
    const w = await sentWorld()
    const row = (id: string, extra: Record<string, unknown>) => ({ id, from_handle: FROM_B, ...extra })
    answer(w, { ok: true, result: { messages: [row("msg_1", {}), row("msg_2", { subject: KINDS.인계.subject }), row("msg_3", { ...KINDS["되돌림 실패"] })] } })
    assert.deepEqual(
      (await sync(w)).map((line) => line.split(" ").slice(0, 2).join(" ")),
      ["HANDOFF-SKIP msg_2", "HANDOFF-RETURN-FAILED feat-a", "HANDOFF-SYNC 2"],
    )
    assert.equal((await sentRecord(w)).pullSettledAt, undefined, "가져오기를 요청하지 않은 인계에는 답을 받았다고 적지 않는다")
  })

  test("--relay-only 가 아니면 받은 질문의 이슈 제목을 GitHub 에서 읽는다", async () => {
    const w = await sentWorld()
    const body = "결정: 캐시 만료 시간"
    deliver(w, formatRelay({ type: "question", id: QUESTION, rev: 1, handoff: ID, issue: ISSUE, ...route, kind: "decision", hash: bodyHash(body), body }))
    await sync(w)
    assert.equal(await asMac(w, w.a, () => readRelays(w.a.repo)[0].title), "두 맥 인계")
  })
})
