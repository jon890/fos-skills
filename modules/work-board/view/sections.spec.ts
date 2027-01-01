import assert from "node:assert/strict"
import { test } from "node:test"
import { boardCards, cardData } from "./index.ts"
import { openPrStatus } from "../pulls.ts"
import { cardSections, pullSection } from "./sections.ts"

test("진행 중만 먼저 보이고 공통 대기와 결정은 열 수 있지만 옛 펼침 상태로도 완료 구역은 생기지 않는다", () => {
  const cards = ["doing", "doing", "done", "decide"].map((status, i) => cardData({ status, id: String(i) }))
  const render = (...keys: string[]) => cardSections(boardCards(cards, new Set(keys), ["공통 원인"]), [{ id: "d" }, { id: "d" }])
  const first = render()
  assert.equal(first.doing.length, 2)
  assert.deepEqual(first.counts, { doing: 2, wait: 0 })
  assert.deepEqual(first.wait, { expandable: true, causes: [], rows: [] })
  assert.deepEqual(first.decide, { count: 1, rows: [], originals: [] })
  assert.equal("done" in first, false)
  assert.deepEqual(render("wait").wait.causes, ["공통 원인"])
  assert.deepEqual(render("decide").decide, { count: 1, rows: [], originals: [{ id: "d" }] })
  assert.deepEqual(render("done", "2:detail"), first)
  assert.deepEqual(render(), first)
})

test("진행과 대기는 접힘과 공통 원인에 관계없이 작업만 세고 빈 목록도 두 수를 남긴다", () => {
  const items = ["doing", "wait", "wait", "decide", "done"].map((status, i) => cardData({ id: String(i), status }))
  for (const open of [new Set<string>(), new Set(["wait"])]) {
    const sections = cardSections(boardCards(items, open, ["승인", "시간"]), null)
    assert.deepEqual(sections.counts, { doing: 1, wait: 2 })
    assert.equal(sections.wait.rows.length, open.has("wait") ? 2 : 0)
  }
  const empty = cardSections(boardCards([], new Set(), []), null)
  assert.deepEqual(empty.counts, { doing: 0, wait: 0 })
  assert.equal(empty.wait.expandable, false)
})

test("작성자를 거른 뒤 판정과 번호순으로 머지 가능과 머지 중만 30건 남기고 나머지는 상태별로 센다", () => {
  const pulls = Array.from({ length: 35 }, (_, i) => ({ number: 35 - i, author: i === 0 ? "other" : "dev", merge: "CLEAN", head: "current" }))
  const original = structuredClone(pulls)
  const queue = {
    enabled: true,
    prs: { 1: { place: "turn" }, 2: { place: "queued", rank: 1 } },
    verifications: Object.fromEntries(pulls.map((p) => [p.number, { state: p.number === 3 ? "wait" : "clear", head: p.number === 4 ? "old" : p.head }])),
  }
  const status = (pr: (typeof pulls)[number]) => openPrStatus(pr, queue, null)
  const compact = pullSection(pulls, status, "dev", false)
  assert.equal(compact.total, 34)
  assert.deepEqual(
    compact.rows.map((p) => p.number),
    [1, ...Array.from({ length: 29 }, (_, i) => i + 5)],
  )
  assert.equal(compact.groups.get("merging"), 1)
  assert.equal(compact.groups.get("merge"), 30)
  assert.equal(compact.hidden, 4)
  assert.equal(compact.rest.get("merge"), 1)
  assert.equal(compact.rest.get("verify"), 1)
  assert.equal(compact.rest.get("other"), 2)
  const open = pullSection(pulls, status, "dev", true)
  assert.equal(open.rows.length, 34)
  assert.deepEqual(open.groups, compact.groups)
  assert.equal(pullSection(pulls, status, "gone", false).total, 35)
  assert.deepEqual(pulls, original)
})

test("결정 원문을 기다릴 때만 저장 카드를 쓰고 확인된 빈 결과에는 과거 결정을 내놓지 않는다", () => {
  const cards = boardCards([cardData({ status: "decide", id: "a" })], new Set(["decide"]), [])
  assert.equal(cardSections(cards, null).decide.rows.length, 1)
  assert.equal(cardSections(cards, []).decide.count, 0)
})

test("완료 항목은 살아 있는 담당을 펼칠 때만 움직이고 같은 단계의 작업과 답 대기를 함께 표시한다", () => {
  const item = { id: "a", status: "doing", details: ["1. 구현"] }
  const live = { working: true, steps: [{ text: "1. 구현", state: "now", activity: "working", answering: true }], workers: [{ role: "impl", name: "작업자", status: "working", activity: "working" }] }
  const card = cardData(item, undefined, live)
  const done = cardData({ ...item, status: "done" }, undefined, live)
  const view = boardCards([card, done], new Set(["a:detail"]), [])
  assert.deepEqual(view.doing[0].places.rows[0], { working: true, answering: true })
  assert.equal(view.done[0].places.item, null)
  assert.equal(view.done[0].places.rows.filter(Boolean).length, 1)
  assert.equal(view.done[0].places.moving, true)
  assert.equal(boardCards([done], new Set(), []).done[0].places.moving, false)
})
