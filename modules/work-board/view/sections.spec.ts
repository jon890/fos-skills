import assert from "node:assert/strict"
import { test } from "node:test"
import { boardCards, cardData } from "./index.ts"
import { openPrStatus } from "../pulls.ts"
import { cardSections, pullSection } from "./sections.ts"

test("진행 중만 먼저 보이고 공통 대기와 결정 원문, 이력은 각 구역을 열 때만 보인다", () => {
  const cards = ["doing", "doing", "done", "decide"].map((status, i) => cardData({ status, id: String(i) }))
  const render = (...keys: string[]) => cardSections(boardCards(cards, new Set(keys), ["공통 원인"]), [{ id: "d" }, { id: "d" }], 2)
  const first = render()
  assert.equal(first.doing.length, 2)
  assert.deepEqual(first.wait, { count: 1, causes: [], rows: [] })
  assert.deepEqual(first.decide, { count: 1, rows: [], originals: [] })
  assert.deepEqual(first.done, { count: 3, rows: [], showHistory: false })
  assert.deepEqual(render("wait").wait.causes, ["공통 원인"])
  assert.deepEqual(render("decide").decide, { count: 1, rows: [], originals: [{ id: "d" }] })
  assert.equal(render("done").done.rows.length, 1)
  assert.equal(render("done").done.showHistory, true)
  assert.deepEqual(render(), first)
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
  assert.equal(cardSections(cards, null, 0).decide.rows.length, 1)
  assert.equal(cardSections(cards, [], 0).decide.count, 0)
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
