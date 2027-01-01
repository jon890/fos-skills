import assert from "node:assert/strict"
import { test } from "node:test"
import { canDeliverInquiry, decideInquiry, inquiryToken, inquiryTopic, issueInquiryTicket, newerInquiryReply, type InquirySnapshot, type InquiryReceipt, type InquirySubject } from "./inquiry.ts"

const token = "a".repeat(32)
const input = { token }
const source = "원본 실체"
const current: InquirySnapshot = {
  source,
  owner: "소속 실체",
  subject: { kind: "pr", number: 42 },
  selection: "창1-공간1-세대1",
  version: "원본1",
  sourceAllowed: true,
  ownerAllowed: true,
  mainOwner: "소속 실체",
  mains: ["소속 메인"],
}
const ticket = issueInquiryTicket(token, current, 0)!
const row: InquiryReceipt = { toRun: ticket.main, topic: ticket.topic, number: 7, previous: 0, state: "reserved", version: 1 }

test("같은 번호의 다른 저장소 PR은 소속 메인만 대상으로 삼고 선택한 저장소로 대신 보내지 않는다", () => {
  const other = { ...current, owner: source, mains: ["원본 메인"] }
  assert.deepEqual(decideInquiry(input, ticket, current, []), { kind: "create", owner: current.owner, main: "소속 메인", topic: ticket.topic, previous: 0 })
  assert.notEqual(inquiryTopic(other), ticket.topic)
  assert.equal(decideInquiry(input, ticket, other, []).kind, "blocked")
  assert.equal(decideInquiry(input, ticket, current, [{ ...row, topic: inquiryTopic(other)! }]).kind, "create")
  assert.ok(!canDeliverInquiry(ticket, other, row, 7))
})

test("양쪽 권한, 작업 공간, 원문, 소속 실체나 메인이 바뀌면 등록과 직전 전달을 모두 막는다", () => {
  const changes: Partial<InquirySnapshot>[] = [
    { sourceAllowed: false },
    { ownerAllowed: false },
    { selection: "창1-공간1-세대3" },
    { version: "원본2" },
    { source: "경로는 같고 교체된 발신처" },
    { owner: "교체된 수신처" },
    { mains: [] },
    { mains: ["새 메인"] },
    { mains: ["소속 메인", "다른 메인"] },
    { subject: { kind: "pr", number: 43 } },
  ]
  for (const delta of changes) {
    const changed = { ...current, ...delta }
    assert.equal(decideInquiry(input, ticket, changed, []).kind, "blocked")
    assert.equal(canDeliverInquiry(ticket, changed, row, 7), false)
  }
  assert.equal(decideInquiry(input, ticket, null, []).kind, "blocked")
  assert.equal(issueInquiryTicket(token, { ...current, mains: [] }, 0), null)
  assert.equal(issueInquiryTicket(token, { ...current, sourceAllowed: false }, 0), null)
})

test("화면은 발급한 토큰만 돌려주며 임의 경로, 메인, 명령, 승인과 본문은 거부한다", () => {
  for (const extra of [{ repo: "다른 곳" }, { run: "다른 메인" }, { command: "실행" }, { action: "approve" }, { body: "임의 글" }, { previous: 7 }]) {
    assert.equal(inquiryToken({ ...input, ...extra }), null)
  }
  for (const data of [null, [], {}, { token: " " }, { token: "b".repeat(32) }, Object.create(input)]) assert.equal(decideInquiry(data, ticket, current, []).kind, "blocked")
  assert.equal(decideInquiry(input, null, current, []).kind, "blocked")
})

test("두 창이 다른 토큰으로 같은 항목을 눌러도 잠금 안에서 한 번만 접수한다", () => {
  const alt = { ...current, selection: "창2" }
  const other = issueInquiryTicket("b".repeat(32), alt, 0)!
  const history: InquiryReceipt[] = []
  let writes = 0
  for (const [click, snapshot] of [
    [ticket, current],
    [other, alt],
    [ticket, current],
  ] as const) {
    const d = decideInquiry({ token: click.token }, click, snapshot, history)
    if (d.kind === "create") {
      writes++
      history.push(row)
    } else {
      assert.equal(d.kind, "existing")
      assert.equal(d.receipt.number, 7)
    }
  }
  assert.equal(writes, 1)
  assert.ok(canDeliverInquiry(ticket, current, row, 7))
  assert.ok(!canDeliverInquiry(ticket, current, row, 8))
})

test("응답 유실과 이미 전달된 문의는 접수를 다시 읽고 발송하지 않는다", () => {
  for (const state of ["uncertain", "delivered", "closed"] as const) {
    const receipt = { ...row, state }
    assert.deepEqual(decideInquiry(input, ticket, current, [receipt]), { kind: "existing", receipt })
    assert.ok(!canDeliverInquiry(ticket, current, receipt, 7))
  }
})

test("종결을 본 뒤에만 새 문의를 받으며 늦은 클릭은 원래 접수로 돌린다", () => {
  const closed = { ...row, state: "closed" as const }
  const next = issueInquiryTicket(token, current, 7)!
  assert.equal(decideInquiry(input, next, current, [row]).kind, "blocked")
  assert.equal(decideInquiry(input, next, current, [closed]).kind, "create")
  const second = { ...row, previous: 7, number: 11 }
  assert.deepEqual(decideInquiry(input, ticket, current, [second, closed]), { kind: "existing", receipt: closed })
  assert.deepEqual(decideInquiry(input, next, current, [closed, second]), { kind: "existing", receipt: second })
})

test("접수 확인 실패, 중복 번호, 끊긴 이력과 미종결 중복은 새 문의로 바꾸지 않는다", () => {
  for (const history of [null, [row, row], [{ ...row, previous: 4 }], [row, { ...row, previous: 7, number: 11 }], [{ ...row, version: 0 }]]) {
    assert.equal(decideInquiry(input, ticket, current, history).kind, "blocked")
  }
})

test("같은 제목의 재생성 항목과 대기, 작업자, 경고별 PR 및 예약과 세션은 서로 다른 대상이다", () => {
  const subjects: InquirySubject[] = [
    { kind: "item", id: "x", created: "시각1" },
    { kind: "item", id: "x", created: "시각2" },
    { kind: "pr", number: 42 },
    { kind: "wait", reasonId: "검사", number: 42 },
    { kind: "wait", reasonId: "검사", number: 43 },
    { kind: "worker", dispatch: "1" },
    { kind: "worker", dispatch: "2" },
    { kind: "warning", source: "검사", cause: "지연", number: 42 },
    { kind: "warning", source: "검사", cause: "지연", number: 43 },
    { kind: "schedule", id: "1" },
    { kind: "session", id: "1" },
  ]
  const keys = subjects.map((subject) => inquiryTopic({ ...current, subject }))
  assert.equal(new Set(keys).size, subjects.length)
  assert.ok(!keys.includes(null))
  for (const subject of [
    { kind: "pr", number: 0 },
    { kind: "pr", number: 1.5 },
    { kind: "item", id: "x", created: "" },
    { kind: "worker", dispatch: " " },
  ] as const)
    assert.equal(issueInquiryTicket(token, { ...current, subject }, 0), null)
})

test("응답은 양쪽 저장소 실체와 접수 번호가 같고 버전이 증가한 종결 결과만 붙인다", () => {
  const done = { ...row, state: "closed" as const, version: 2 }
  assert.ok(newerInquiryReply(row, done))
  for (const delta of [
    { number: 9 },
    { previous: 3 },
    { version: 1 },
    { topic: inquiryTopic({ ...current, source: "다른 발신처" })! },
    { topic: inquiryTopic({ ...current, owner: "다른 수신처" })! },
  ]) {
    assert.ok(!newerInquiryReply(row, { ...done, ...delta }))
  }
})

test("선택한 저장소의 메인을 다른 저장소의 PR에 붙일 수 없고 메인이 바뀌면 이전 번호를 새 메인에 전달하지 않는다", () => {
  const mixed = { ...current, mainOwner: source, mains: ["원본 메인"] }
  assert.equal(issueInquiryTicket(token, mixed, 0), null)
  const replaced = { ...current, mains: ["새 메인"] }
  const next = issueInquiryTicket("c".repeat(32), replaced, 0)!
  assert.ok(!canDeliverInquiry(next, replaced, row, row.number))
  assert.equal(decideInquiry({ token: next.token }, next, replaced, [row]).kind, "existing")
  const failed = { ...row, state: "closed" as const, version: 2 }
  const fresh = issueInquiryTicket("d".repeat(32), replaced, row.number)!
  assert.equal(decideInquiry({ token: fresh.token }, fresh, replaced, [failed]).kind, "create")
  assert.ok(!newerInquiryReply(row, { ...failed, toRun: "새 메인" }))
})
