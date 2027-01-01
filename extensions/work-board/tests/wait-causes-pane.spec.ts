// 대기 항목의 첫 원인 줄과, 여러 항목이 함께 기다리는 원인을 묶은 줄을 실제 register 로 본다.
//
// 실행: node --test extensions/work-board/tests/wait-causes-pane.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { byKey, elements, liveRun, openItem, paneHarness, textOf } from "./pane-harness.ts"

const step = (text: string, done = false) => ({ text, done })
const item = (id: string, status: string, lines: string[], extra: object = {}) => ({ id, title: id + " 항목", status, details: lines.map((line) => step(line)), ...extra })
const openPr = (number: number, title: string) => ({ number, title, headRefName: "b" + number, mergeStateStatus: "CLEAN", statusCheckRollup: [] })

async function drawn(items: object[], prs: object[] = []) {
  const pane = await paneHarness({ files: { "/repo/board.json": JSON.stringify({ items }) }, run: liveRun({ prs }) })
  await pane.start()
  byKey(await pane.render(), "wait-open")?.props.onPress()
  return { tree: await pane.render(), calls: pane.state.calls, pane }
}

const keysOf = (node: any) => node.props.children.map((child: any) => child.props.key)

const causeOf = (tree: unknown, id: string) => textOf(byKey(byKey(tree, "item-" + id), "cause-line"))

const groupTexts = (tree: unknown) =>
  elements(tree)
    .filter((one) => /^wait-cause-\d+$/.test(one.props.key ?? ""))
    .map(textOf)

test("대기 항목은 접힌 채로 제목 바로 아래 막대 줄에 첫 원인을 보이고, 진행 중 항목과 원인이 없는 항목에는 줄이 없다", async () => {
  const { tree } = await drawn([item("a", "wait", ["1. 구현", "2. [wait: 기획 답] 문구", "3. [wait: PR #12 머지]"]), item("b", "wait", ["1. 구현"]), item("c", "doing", ["1. [wait: 디자인]"])])
  assert.deepEqual(keysOf(byKey(tree, "item-a")), ["head", "now"])
  assert.equal(causeOf(tree, "a"), "기획 답을 기다림")
  assert.equal(byKey(byKey(tree, "item-b"), "cause-line"), undefined)
  assert.equal(byKey(byKey(tree, "item-c"), "cause-line"), undefined)
})

test("대기 이유는 무엇을 기다리는지만 짧게 보이고, PR 제목은 항목을 펼쳤을 때 자르지 않고 보인다", async () => {
  const long = "아주 긴 이름 ".repeat(20).trim()
  const { tree, pane } = await drawn([item("a", "wait", ["1. [wait: PR #12 머지]"]), item("b", "wait", ["1. [wait: PR #12 머지]"])], [openPr(12, long)])
  assert.equal(causeOf(tree, "a"), "PR #12 머지를 기다림")
  assert.deepEqual(groupTexts(tree), ["PR #12 를 기다리는 항목 2개"])
  const opened = await openItem(pane, "a")
  assert.equal(causeOf(opened, "a"), "PR #12 머지를 기다림  ·  " + long)
  for (const line of [byKey(tree, "cause-line"), byKey(tree, "wait-cause-0"), byKey(opened, "cause-line")]) assert.equal(line!.props.wrap, "wrap")
})

test("같은 PR 을 기다리는 항목이 둘 이상이면 대기 묶음 맨 위 한 줄에 번호와, 진행 중 항목까지 센 항목 수만 보인다", async () => {
  const { tree } = await drawn([
    item("a", "wait", ["1. [wait: PR #12 머지]", "2. 배포 (#12 deploy)"]),
    item("b", "wait", ["1. [wait: #12 merge]"]),
    item("c", "doing", ["1. 구현", "2. 머지 (#12 merge)"]),
    item("d", "wait", ["1. [wait: 디자인]"]),
  ])
  assert.deepEqual(groupTexts(tree), ["PR #12 를 기다리는 항목 3개"])
  assert.deepEqual(keysOf(byKey(tree, "section-wait")).slice(1), ["wait-causes", "item-a", "item-b", "item-d"])
})

test("펼친 항목은 이미 읽은 PR 제목, 없으면 그 PR 을 가진 항목의 제목을 번호 뒤에 두고 그 때문에 명령을 더 부르지 않는다", async () => {
  const waits = [item("a", "wait", ["1. [wait: PR #12 머지]", "2. 확인"]), item("b", "wait", ["1. [wait: PR #13 머지]", "2. 확인"])]
  const owner = item("c", "doing", ["1. 구현"], { pr: 13, title: "주문 조회" })
  const { calls, pane } = await drawn([...waits, owner], [openPr(12, "결제 정리")])
  assert.equal(causeOf(await openItem(pane, "a"), "a"), "PR #12 머지를 기다림  ·  결제 정리")
  assert.equal(causeOf(await openItem(pane, "b"), "b"), "PR #13 머지를 기다림  ·  주문 조회")
  const plain = await drawn([owner], [openPr(12, "결제 정리")])
  const readsSavedPrs = (argv: string[]) => argv.some((arg) => arg.endsWith("/pr-refresh.ts"))
  assert.equal(calls.filter(readsSavedPrs).length, 1)
  assert.deepEqual(
    calls.filter((argv) => !readsSavedPrs(argv)),
    plain.calls,
  )
})

test("다른 저장소의 같은 번호 PR 은 따로 묶고, 저장소 이름을 붙이며, 이 저장소의 PR 제목을 쓰지 않는다", async () => {
  const wait = ["1. [wait: PR #12 머지]"]
  const other = { "feature-repo": "/work/other" }
  const { tree, pane } = await drawn([item("a", "wait", wait), item("b", "wait", wait), item("c", "wait", wait, other), item("d", "wait", wait, other)], [openPr(12, "결제 정리")])
  assert.deepEqual(groupTexts(tree), ["PR #12 를 기다리는 항목 2개", "other PR #12 를 기다리는 항목 2개"])
  assert.equal(causeOf(await openItem(pane, "c"), "c"), "other PR #12 머지를 기다림")
})

test("원인이 많으면 많이 막는 순서로 세 줄만 보이고 나머지 개수를 적는다", async () => {
  const causes = ["가", "나", "다", "라", "마"]
  const lines = (count: number) => causes.slice(0, count).map((name, i) => i + 1 + ". [wait: " + name + "]")
  const { tree } = await drawn([item("a", "wait", lines(5)), item("b", "wait", lines(5)), item("c", "wait", ["1. [wait: 마]"])])
  assert.deepEqual(groupTexts(tree), ["마를 기다리는 항목 3개", "가를 기다리는 항목 2개", "나를 기다리는 항목 2개"])
  assert.equal(textOf(byKey(tree, "wait-cause-rest")), "함께 기다리는 원인 2개 더 있음")
})

test("대기 항목이 없어도 진행 중 항목이 함께 기다리는 원인은 대기 묶음에 보이고, 함께 기다리는 원인이 없으면 줄이 없다", async () => {
  const shared = await drawn([item("a", "doing", ["1. [wait: 2026-11-30 09:00]"]), item("b", "doing", ["1. [wait: 2026-11-30 09:00]"])])
  assert.match(textOf(byKey(shared.tree, "section-wait")), /^대기 {2}0  접기2026-11-30 09:00 을 기다리는 항목 2개$/)
  const alone = await drawn([item("a", "doing", ["1. [wait: 디자인]"])])
  assert.equal(textOf(byKey(alone.tree, "section-wait")), "대기  0")
  assert.equal(byKey(alone.tree, "wait-open"), undefined)
  assert.deepEqual(groupTexts((await drawn([item("a", "wait", ["1. [wait: 디자인]"])])).tree), [])
})
