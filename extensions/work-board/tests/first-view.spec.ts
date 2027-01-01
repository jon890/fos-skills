import { title, items, waitingStep } from "./first-view-data.ts"
import assert from "node:assert/strict"
import { test } from "node:test"
import { byKey, elements, liveRun, paneHarness, textOf } from "./pane-harness.ts"

const file = "/repo/board.json"
const report = "work-board-report"
const press = (tree: unknown, key: string) => byKey(tree, key)!.props.onPress()
test("터미널과 외부 응답을 멈춰도 저장된 진행 중 작업부터 보이고, 나중에 읽은 정보가 펼침을 바꾸지 않는다", async () => {
  const gate = Promise.withResolvers<void>()
  const live = liveRun({})
  const pane = await paneHarness({
    files: { [file]: JSON.stringify({ items }) },
    run: async (args) => {
      if (args.includes("self") || args.includes("run-current") || args.at(-1) === "prs" || args.some((a) => a.endsWith("/board-approvals.ts"))) await gate.promise
      return live(args)
    },
  })
  const start = performance.now()
  await pane.start()
  await pane.open()
  const first = await pane.render()
  assert.deepEqual(pane.state.panes, ["work-board"])
  assert.match(textOf(first), /주문 검토.*░{10} 0\/2 \(0%\).*▶ 1\. 확인/)
  assert.equal(byKey(byKey(first, "item-work"), "title")!.props.color, "yellow")
  assert.doesNotMatch(textOf(byKey(first, "item-work")), /작업 중/)
  assert.doesNotMatch(textOf(first), /배포 승인 대기|배송일 선택|주문 정산|진행 중인 일이 없어요/)
  assert.equal(byKey(first, "new-task-repo"), undefined)
  const count = pane.state.calls.length
  const firstMs = performance.now() - start
  press(first, "fold-work-detail")
  press(await pane.render(), "fold-work-todo")
  gate.resolve()
  await pane.flush()
  const complete = await pane.render()
  assert.match(textOf(complete), /2\. 처리/)
  assert.doesNotMatch(textOf(complete), /배포 승인 대기|배송일 선택|주문 정산/)
  assert.equal(byKey(complete, "look-later"), undefined)
  assert.ok(pane.state.calls.length > count)
  assert.ok(performance.now() - start >= firstMs)
  press(complete, "wait-open")
  assert.match(textOf(await pane.render()), /배포 승인 대기/)
  press(await pane.render(), "decide-open")
  assert.match(textOf(await pane.render()), /배송일 선택/)
})

test("읽는 중과 진행 항목 없는 상태, 읽기 실패를 구분한다", async () => {
  const pane = await paneHarness({ files: { [file]: JSON.stringify({ items: items.slice(1) }) } })
  const loading = textOf(await pane.render())
  assert.match(loading, /작업을 읽는 중/)
  assert.doesNotMatch(loading, /진행 중인 일이 없어요/)
  await pane.open()
  assert.match(textOf(await pane.render()), /진행 중인 일이 없어요/)
  pane.state.files[file] = "{"
  await pane.tick(5000)
  const failed = textOf(await pane.render())
  assert.match(failed, /board.json 을 읽지 못했어요/)
  assert.doesNotMatch(failed, /진행 중인 일이 없어요/)
})

test("이력 제목 전체와 진척만 보이다가 완료 단계와 후속 실행을 따로 열고, 창을 다시 열면 접힌다", async () => {
  const pane = await paneHarness({ files: { [file]: JSON.stringify({ items }) } })
  await pane.open()
  press(await pane.render(), "done-open")
  const folded = byKey(await pane.render(), "item-finished")
  assert.equal(textOf(byKey(folded, "title")), title)
  assert.equal(byKey(folded, "title")!.props.wrap, "wrap")
  assert.equal(byKey(folded, "title")!.props.dimColor, true)
  assert.equal(byKey(folded, "title")!.props.strikethrough, true)
  assert.equal(byKey(folded, "title")!.props.bold, false)
  assert.equal(textOf(folded), "✓" + title + "완료 9/9자세히")
  assert.equal(byKey(folded, "now")!.props.flexDirection, "row")
  assert.equal(byKey(folded, "now")!.props.flexWrap, "wrap")
  assert.doesNotMatch(textOf(folded), /옛 기록|previous|작업 중/)
  press(folded, "fold-finished-detail")
  press(await pane.render(), "fold-finished-done")
  const step = byKey(await pane.render(), "item-finished")
  assert.match(textOf(step), /✓1\. 완료.*옛 기록.*9\. 정산 확정/)
  assert.doesNotMatch(textOf(step), /previous/)
  assert.ok(byKey(step, "fn-1")!.props.paddingLeft > byKey(step, "fd-0")!.props.paddingLeft)
  press(step, "fold-finished-follow")
  press(await pane.render(), "done-close")
  press(await pane.render(), "done-open")
  const reopened = textOf(byKey(await pane.render(), "item-finished"))
  assert.match(reopened, /previous.*last/)
  assert.equal(reopened.split("#2").length, 2)
  await pane.close()
  await pane.open()
  assert.equal(byKey(await pane.render(), "item-finished"), undefined)
})

test("검증한 전문만 별도 창에 표시하고 시안과 버전이 바뀌면 이전 링크와 승인을 막는다", async () => {
  const entry = { id: "p", version: 1, kind: "post", title: "댓글을 올릴까요", state: "open", preview: { path: "/preview.html", sha256: "original" } }
  let after = "## 제목\n권장: 검토\n| 이름 | 값 |\n| --- | --- |\n| 예시 | 긴 원문 |\n~~~\n  코드\n~~~\n<img src='https://invalid.example'>"
  const pane = await paneHarness({
    files: { [file]: JSON.stringify({ items }), "/repo/approvals.json": () => JSON.stringify({ entries: [entry] }) },
    run: (args) => (args.includes("preview") ? { stdout: JSON.stringify({ canApprove: true, kind: "revision", before: "이전 원문", after }) } : null),
  })
  await pane.open()
  const first = await pane.render()
  assert.match(textOf(first), /권장: 검토/)
  assert.doesNotMatch(textOf(first), /긴 원문|이전 원문|코드|preview.html/)
  await press(first, "approval:p:1:open")
  assert.equal(pane.state.panes.at(-1), report)
  const view = await pane.render(report)
  assert.match(textOf(view), /이전 원문.*값 · .*긴 원문.*  코드/)
  assert.ok(elements(view).every((node) => !["Button", "Link", "Input"].includes(node.type)))
  after = "바뀐 내용"
  await press(first, "approval:p:1:open")
  assert.equal(byKey(await pane.render(), "approval:p:1:approve"), undefined)
  entry.version++
  await pane.tick(5000)
  await press(first, "approval:p:1:open")
  assert.equal(pane.state.panes.filter((id) => id === report).length, 1)
  assert.ok(!pane.state.calls.some((a) => a.includes("press") || a[0] === "sh"))
})

test("오래 막힌 PR은 마지막 변경 일수와 검증한 원본 링크를 보이고 같은 번호의 다른 저장소 주소는 연결하지 않는다", async () => {
  const pull = (number: number, days: number, repo: string) => ({
    number,
    title: "주문 " + number,
    url: "https://example.invalid/" + repo + "/pull/" + number,
    updatedAt: new Date(Date.parse("2026-11-20T01:00:00Z") - days * 86400000).toISOString(),
    mergeStateStatus: "DIRTY",
    statusCheckRollup: [],
  })
  const pane = await paneHarness({ files: { [file]: JSON.stringify({ items: [] }) }, run: liveRun({ prs: [pull(12, 3, "o/other"), pull(15, 19, "o/r")] }) })
  await pane.open()
  const first = await pane.render()
  assert.equal(byKey(first, "blocked-0")?.props.href, "https://example.invalid/o/r/pull/15")
  assert.match(textOf(byKey(first, "blocked-0")), /#15 주문 15.*충돌.*마지막 변경 19일 전/)
  assert.equal(byKey(first, "blocked-1"), undefined)
  press(first, "fold-blocked-rest")
  const other = byKey(await pane.render(), "blocked-1")
  assert.match(textOf(other), /#12 주문 12/)
  assert.equal(other?.props.href, undefined)
})

test("진행 항목의 대기 조건은 읽을 수 있는 글로 보이고 실제 질문이 없으면 답 기다림으로 표시하지 않는다", async () => {
  const pane = await paneHarness({ files: { [file]: JSON.stringify({ items: [waitingStep] }) } })
  await pane.open()
  const first = await pane.render()
  const item = (tree) => textOf(byKey(tree, "item-waiting-step"))
  assert.match(item(first), /대기 조건 · 사용자 검토/)
  assert.doesNotMatch(item(first), /\[wait:|답 기다림|작업 중/)
  press(first, "fold-waiting-step-detail")
  press(await pane.render(), "fold-waiting-step-todo")
  const detail = item(await pane.render())
  assert.match(detail, /대기 조건 · 사용자 검토/)
  assert.doesNotMatch(detail, /\[wait:|\[auto\]/)
})
