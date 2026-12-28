// 창이 지금 볼 것을 맨 위에 모으고 나머지를 접는지, 상자와 상태마다 정한 색을 쓰는지 본다. 고치는 중과 막힘은 상주 루프가 클라우드 작업에 남긴 기록(problems)으로 가린다.
//
// 실행: node --test extensions/work-board/tests/calm-pane.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { byKey, elements, liveRun, paneHarness, textOf, workerRow } from "./pane-harness.ts"

const NOW = Date.parse("2026-11-20T01:00:00Z")
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

type Problem = { state: "sent" | "stuck"; at: string }
type Session = { id: string; pr?: number | null; state?: string; problems?: Record<string, Problem>; item?: string }

const check = (name: string, conclusion: string, minutes = 30) => ({ name, conclusion, completedAt: conclusion ? ago(minutes) : undefined })

const openPr = (number: number, checks: object[], extra: object = {}) => ({
  number,
  title: "작업 " + number,
  headRefName: "b" + number,
  mergeStateStatus: "BLOCKED",
  author: { login: "dev" },
  statusCheckRollup: checks,
  ...extra,
})

const failing = (number: number, extra: object = {}) => openPr(number, [check("quality", "FAILURE")], extra)
const mergeable = (number: number) => openPr(number, [check("quality", "SUCCESS")], { mergeStateStatus: "CLEAN" })
const session = ({ id, pr = null, state = pr ? "pr-open" : "running", ...rest }: Session) => ({ id, title: id + " 작업", state, startedAt: ago(90), url: null, item: null, pr, ...rest })
const sent = (minutes = 20): Problem => ({ state: "sent", at: ago(minutes) })
const stuck = (minutes = 20): Problem => ({ state: "stuck", at: ago(minutes) })

type Setup = { items?: object[]; prs?: object[]; clouds?: Session[] | null; approvals?: object[]; workers?: object[]; failed?: Set<string> }

// clouds 가 null 이면 기록을 읽는 명령이 실패한다. failed 에 적은 이름이 인자의 끝에 있는 명령은 실패한다
async function board({ items = [], prs = [], clouds = [], approvals = [], workers = [], failed = new Set() }: Setup) {
  const live = liveRun({ prs, workers })
  const pane = await paneHarness({
    files: { "/repo/board.json": JSON.stringify({ items }), "/repo/approvals.json": JSON.stringify({ entries: approvals }) },
    visible: true,
    run(argv) {
      if (argv.some((arg) => [...failed].some((name) => arg.endsWith(name)))) return { exitCode: 1, stderr: "연결이 끊겼다" }
      if (argv.some((arg) => arg.endsWith("/cloud-sessions.ts")))
        return clouds ? { stdout: JSON.stringify({ sessions: clouds.map(session), waits: [], error: null }) } : { exitCode: 1, stderr: "기록을 읽지 못했다" }
      if (argv.includes("check")) return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
      return live(argv)
    },
  })
  await pane.start()
  return pane
}

const colored = (tree: unknown, color: string) => elements(tree).filter((one) => one.props.color === color)
// 줄바꿈하지 않는 공백(U+00A0)을 보통 공백으로 바꾼 글
const said = (tree: unknown) => textOf(tree).replace(/\u00a0/g, " ")
const redTexts = (tree: unknown) => colored(tree, "red").map(said)
const press = (tree: unknown, key: string) => byKey(tree, key)!.props.onPress()

test("담당이 고치는 중인 실패는 접힌 화면에 줄로 나오지 않고 수로만 세며, 펼치면 고치는 중으로 보인다", async () => {
  const pane = await board({ prs: [failing(41), mergeable(42)], clouds: [{ id: "a", pr: 41, problems: { ci: sent() } }] })
  const tree = await pane.render()
  assert.equal(textOf(byKey(tree, "look-now")), "지금 볼 것이 없어요")
  assert.equal(byKey(tree, "pr-41"), undefined)
  assert.equal(textOf(byKey(tree, "fold-live-prs-rest")), "나머지 PR 1개 (고치는 중 1)")
  assert.deepEqual(colored(tree, "red"), [])
  press(tree, "fold-live-prs-rest")
  const row = byKey(await pane.render(), "pr-41")
  assert.equal(textOf(byKey(row, "verdict")), "고치는 중")
  assert.equal(byKey(row, "verdict")!.props.color, "yellow")
  assert.match(textOf(row), /✗ 실패 quality/)
  // 고치는 중인지 가리려고 GitHub 을 더 부르지 않는다
  assert.equal(pane.state.calls.filter((argv) => argv.at(-1) === "prs").length, 1)
  assert.equal(pane.state.calls.filter((argv) => argv[0] === "gh").length, 0)
})

test("루프가 더 보내지 않기로 한 작업은 접혀 있어도 지금 볼 것에 막힘으로 보인다", async () => {
  const pane = await board({
    prs: [failing(41), mergeable(42), mergeable(43)],
    clouds: [
      { id: "ci", pr: 41, problems: { ci: stuck() } },
      { id: "review", pr: 42, problems: { review: stuck() } },
      // 막혔던 실패가 풀린 것을 열린 PR 목록에서 봤다
      { id: "solved", pr: 43, problems: { ci: stuck() } },
    ],
  })
  const tree = await pane.render()
  const look = byKey(tree, "look-now")
  assert.equal(textOf(byKey(look, "look-cloud-ci")), "✗ ☁ ci 작업  ·  [PR #41]  ·  막힘 · 실패 quality · 자동으로 더 고치지 않아요")
  assert.match(textOf(byKey(look, "look-cloud-review")), /막힘 · 리뷰 지적/)
  assert.equal(byKey(look, "look-cloud-solved"), undefined)
  assert.ok(colored(byKey(look, "look-cloud-ci"), "red").length > 0)
  // 같은 PR 을 실패 줄로 한 번 더 적지 않는다
  assert.equal(byKey(look, "look-pr-41"), undefined)
})

test("막힌 작업은 검사가 취소됐거나 없거나 선택 검사만 실패해도 풀린 것으로 보지 않는다", async () => {
  const prs = {
    취소: openPr(41, [check("quality", "CANCELLED")]),
    "모으는 검사의 실패와 취소": openPr(41, [check("required", "FAILURE"), check("quality", "CANCELLED")]),
    "선택 검사의 실패": openPr(41, [check("quality", "SUCCESS"), check("claude-review", "FAILURE")], { mergeStateStatus: "UNSTABLE" }),
    "검사 없음": openPr(41, []),
    "새 커밋의 검사 중": openPr(41, [check("quality", "")]),
  }
  for (const [name, pr] of Object.entries(prs)) {
    const tree = await (await board({ prs: [pr], clouds: [{ id: "a", pr: 41, problems: { ci: stuck() } }] })).render()
    assert.match(textOf(byKey(byKey(tree, "look-now"), "look-cloud-a")), /막힘 · 실패/, name)
    assert.deepEqual(redTexts(byKey(tree, "live-prs")), [], name)
  }
})

test("조회가 한 번 실패해도 펼친 상자는 펼친 채 남는다", async () => {
  const failed = new Set<string>()
  const pane = await board({
    prs: [failing(41), openPr(42, [check("quality", "")])],
    clouds: [{ id: "a", item: "d" }],
    workers: [workerRow("w1", "loose")],
    failed,
    items: [{ id: "d", title: "정할 일", status: "decide", details: [{ text: "1. 이름 정하기", done: false }] }],
  })
  // 항목 d 는 도는 클라우드 작업이 있어 진행 중으로 보이고, 조회가 실패한 동안에는 결정 필요로 돌아간다
  const keys = ["fold-live-prs-rest", "fold-live-clouds-rows", "fold-live-workers-rows", "fold-d-detail", "fold-d-cloud"]
  const opened = async () => {
    const tree = await pane.render()
    return keys.map((key) => textOf(byKey(tree, key)).endsWith("접기"))
  }
  // 열린 PR 은 5분마다, 사용자가 창을 쓰는 동안만 다시 읽는다
  const later = async () => {
    pane.state.at += 6 * 60_000
    await pane.typed()
    for (const every of [5000, 45_000]) await pane.tick(every)
  }
  for (const key of keys) press(await pane.render(), key)
  assert.deepEqual(
    await opened(),
    keys.map(() => true),
  )
  for (const name of ["prs", "cloud-sessions.ts", "worker-list"]) failed.add(name)
  await later()
  const broken = await pane.render()
  assert.match(textOf(byKey(broken, "live-prs")), /읽지 못했어요/)
  assert.match(textOf(byKey(broken, "live-workers")), /읽지 못했어요/)
  assert.equal(byKey(broken, "live-clouds"), undefined)
  failed.clear()
  await later()
  assert.deepEqual(
    await opened(),
    keys.map(() => true),
  )
})

test("기록이 없거나 읽지 못한 실패와 충돌은 고치는 중이라고 하지 않고 지금 볼 것에 보인다", async () => {
  const prs = [failing(41), openPr(42, [], { mergeStateStatus: "DIRTY" })]
  for (const clouds of [null, [], [{ id: "a", pr: 41 }], [{ id: "a", pr: 77, problems: { ci: sent() } }]]) {
    const tree = await (await board({ prs, clouds })).render()
    const look = byKey(tree, "look-now")
    assert.equal(said(byKey(look, "look-pr-41")), "✗[PR #41] 작업 41  @dev  실패 quality", JSON.stringify(clouds))
    assert.match(textOf(byKey(look, "look-pr-42")), /충돌/)
    assert.doesNotMatch(textOf(tree), /고치는 중/)
    assert.equal(/읽지 못한 것: 클라우드 작업/.test(textOf(look)), clouds === null)
  }
})

test("보낸 뒤 새로 실패했으면 검사가 도는 동안만 고치는 중이고, 모두 끝났으면 다시 보낼 때까지 지금 볼 것에 보인다", async () => {
  const clouds = [{ id: "a", pr: 41, problems: { ci: sent(20) } }]
  const later = check("quality", "FAILURE", 5)
  const running = await (await board({ prs: [openPr(41, [later, check("test", "")])], clouds })).render()
  assert.equal(byKey(running, "look-pr-41"), undefined)
  assert.match(textOf(byKey(running, "live-prs")), /고치는 중 1/)
  const ended = await (await board({ prs: [openPr(41, [later])], clouds })).render()
  assert.ok(byKey(ended, "look-pr-41"))
})

test("실패와 충돌이 함께 있으면 둘 다 보냈을 때만 고치는 중이다", async () => {
  const prs = [failing(41, { mergeStateStatus: "DIRTY" })]
  const one = await (await board({ prs, clouds: [{ id: "a", pr: 41, problems: { ci: sent() } }] })).render()
  assert.match(said(byKey(one, "look-pr-41")), /충돌 · 실패 quality/)
  const both = await (await board({ prs, clouds: [{ id: "a", pr: 41, problems: { ci: sent(), conflict: sent() } }] })).render()
  assert.equal(byKey(both, "look-pr-41"), undefined)
})

test("상자 제목과 항목 표시, 진행 막대는 진행 중 노랑, 대기 하늘색, 완료 초록, 클라우드 자주색이고 링크는 하늘색, PR 꼬리표는 자주색이다", async () => {
  const details = [
    { text: "1. 구현", done: true },
    { text: "2. 확인", done: false },
  ]
  const items = [
    { id: "a", title: "하는 일", status: "doing", pr: 42, task: "https://example.invalid/task/1", details },
    { id: "w", title: "기다리는 일", status: "wait", details },
    { id: "e", title: "끝난 일", status: "done", details },
  ]
  const pane = await board({ items, prs: [mergeable(42)], clouds: [{ id: "c" }] })
  press(await pane.render(), "done-open")
  press(await pane.render(), "fold-a-detail")
  const tree = await pane.render()
  const colorOf = (box: string, text: string) => elements(byKey(tree, box)).find((one) => one.type === "Text" && textOf(one) === text)?.props.color
  assert.deepEqual([colorOf("section-doing", "진행 중  1"), colorOf("item-a", "▶"), colorOf("item-a", "█████░░░░░ 1/2 (50%)")], ["yellow", "yellow", "yellow"])
  assert.deepEqual([colorOf("section-wait", "대기  1"), colorOf("item-w", "◇"), colorOf("item-w", "█████░░░░░ 1/2 (50%)")], ["cyan", "cyan", "cyan"])
  assert.deepEqual([colorOf("section-done", "완료  1"), colorOf("item-e", "✓")], ["green", "green"])
  assert.equal(colorOf("live-clouds", "클라우드 작업  도는 중 1"), "magenta")
  assert.equal(colorOf("live-prs", "열린 PR  1  ·  머지 가능 1"), "cyan")
  // 같은 PR 이 여러 자리에 나와도 자리마다 색이 있다
  for (const place of ["item-a", "live-prs"])
    assert.ok(
      colored(byKey(tree, place), "magenta").some((one) => textOf(one) === "[PR #42]"),
      place,
    )
  assert.equal(elements(byKey(byKey(tree, "item-a"), "task")).find((one) => one.type === "Text")?.props.color, "cyan")
  assert.ok(colored(byKey(tree, "live-prs"), "green").length > 0)
})

test("빨강은 아무도 고치지 않는 실패와 충돌, 막힌 작업, 끊긴 worker, 정할 것에 쓴다", async () => {
  const lost = { id: "a", title: "끊긴 일", status: "doing", details: [{ text: "1. 구현", done: false }], workers: [{ role: "impl", worktree: "t", dispatch: "d1", status: "lost", at: ago(60) }] }
  const decide = { id: "d", title: "정할 것", status: "decide", details: [{ text: "1. 방식을 정한다", done: false }] }
  const tree = await (
    await board({
      items: [lost, decide],
      prs: [failing(41), openPr(42, [], { mergeStateStatus: "DIRTY" }), failing(43)],
      clouds: [{ id: "s", pr: 43, problems: { ci: stuck() } }],
    })
  ).render()
  assert.deepEqual(redTexts(byKey(tree, "look-pr-41")), ["✗", "실패 quality"])
  assert.deepEqual(redTexts(byKey(tree, "look-pr-42")), ["✗", "충돌"])
  assert.deepEqual(redTexts(byKey(tree, "look-cloud-s")), ["✗ ☁ ", "막힘 · 실패 quality · 자동으로 더 고치지 않아요"])
  assert.deepEqual(redTexts(byKey(tree, "item-a")), ["⚠ 끊긴 worker 1"])
  assert.ok(redTexts(byKey(tree, "live-decide")).includes("결정 필요  1"))
})

test("고치는 중이거나, 멈췄거나, 기한이 지났거나, 기다리는 작업과 PR 은 모두 펼쳐도 빨갛지 않다", async () => {
  const pane = await board({
    items: [{ id: "a", title: "고치는 일", status: "doing", details: [{ text: "1. 확인 (PR #41)", done: false }] }],
    prs: [failing(41), openPr(42, [check("quality", "CANCELLED")]), openPr(43, [check("quality", "")]), openPr(44, [check("quality", "SUCCESS")], { reviewDecision: "REVIEW_REQUIRED" })],
    clouds: [
      { id: "fixing", item: "a", pr: 41, problems: { ci: sent() } },
      { id: "stopped", pr: 42 },
      { id: "late", state: "overdue" },
    ],
  })
  for (const key of ["fold-live-prs-rest", "fold-live-clouds-rows", "fold-a-detail", "fold-a-cloud"]) press(await pane.render(), key)
  const tree = await pane.render()
  assert.deepEqual(redTexts(tree), [])
  for (const place of ["pr-41", "cloud-fixing", "/repo#41"])
    assert.ok(
      colored(byKey(tree, place), "yellow").some((one) => textOf(one) === "고치는 중"),
      place,
    )
  assert.ok(elements(byKey(tree, "cloud-stopped")).some((one) => textOf(one) === "검사 멈춤" && one.props.dimColor))
})

test("읽지 못한 원천이 있거나 아직 읽지 않았으면 지금 볼 것이 없다고 하지 않는다", async () => {
  const pane = await paneHarness({ files: { "/repo/board.json": "{" }, run: (argv) => (argv.at(-1) === "prs" ? { exitCode: 1, stderr: "offline" } : null) })
  const before = textOf(byKey(await pane.render(), "look-now"))
  assert.match(before, /아직 읽지 않은 것: 실제 상태, 열린 PR/)
  await pane.start()
  const look = textOf(byKey(await pane.render(), "look-now"))
  assert.match(look, /board\.json 을 읽지 못했어요/)
  assert.match(look, /읽지 못한 것: 보드, worker 와 질문, 열린 PR, 클라우드 작업/)
  for (const text of [before, look]) assert.doesNotMatch(text, /없어요/)
})

test("작성자로 거르면 다른 작성자의 고칠 PR 이 있다는 것을 지금 볼 것에 적는다", async () => {
  const pane = await board({ prs: [failing(41, { author: { login: "zoe" } }), mergeable(42)] })
  press(await pane.render(), "pr-author")
  const look = byKey(await pane.render(), "look-now")
  assert.equal(byKey(look, "look-pr-41"), undefined)
  assert.match(textOf(look), /다른 작성자의 고칠 PR 1개/)
})

test("진행 중 항목은 접힌 채 제목, 막대 줄, 지금 단계만 보이고 끊긴 worker 의 수를 적으며, 자세히를 눌러야 나머지를 편다", async () => {
  const item = {
    id: "a",
    title: "주문 취소",
    status: "doing",
    owner: "담당",
    pr: 41,
    details: [
      { text: "1. 구현", done: true },
      { text: "2. 리뷰", done: false },
    ],
    workers: [{ role: "impl", worktree: "lost-tree", dispatch: "d1", status: "lost", at: ago(60) }],
  }
  const pane = await board({ items: [item] })
  const folded = byKey(await pane.render(), "item-a")!
  assert.deepEqual(folded.props.children.map(textOf), ["▶주문 취소", "█████░░░░░ 1/2 (50%)자세히⚠ 끊긴 worker 1", "▶ 2. 리뷰"])
  press(folded, "fold-a-detail")
  const opened = textOf(byKey(await pane.render(), "item-a"))
  for (const text of ["담당", "[PR #41]", "⚠ 끊김 구현 lost-tree"]) assert.ok(opened.includes(text), text)
})

test("접힌 항목과 PR 줄의 긴 제목은 자르지 않고 다음 줄로 넘기고, 진행 막대는 항목마다 같은 열에서 시작한다", async () => {
  const long = "아주 긴 제목 ".repeat(20).trim()
  const steps = (count: number) => Array.from({ length: count }, (_, i) => ({ text: `${i + 1}. 단계`, done: i < count - 1 }))
  const items = [
    { id: "a", title: long, status: "doing", details: steps(12) },
    { id: "b", title: "짧은 제목", status: "doing", details: steps(2) },
    { id: "c", title: long, status: "wait", details: [{ text: "1. [wait: PR #42 머지]", done: false }] },
  ]
  const tree = await (await board({ items, prs: [{ ...failing(41), title: long }] })).render()
  const texts = (box: string, key: string) => elements(byKey(byKey(tree, box), key)).filter((one) => one.type === "Text")
  for (const { id, title } of items) {
    const head = byKey(byKey(tree, "item-" + id), "head")
    assert.ok(textOf(head).endsWith(title), id)
    assert.equal(byKey(head, "title")!.props.wrap, "wrap", id)
    // 표시가 눌리거나 줄 끝의 글자가 잘리지 않게 제목 칸만 줄어든다
    assert.deepEqual([byKey(head, "mark")!.props.flexShrink, byKey(head, "title-box")!.props.flexShrink], [0, 1], id)
    // 막대는 제목과 다른 줄의 첫 칸이고, 칸의 폭이 같아 뒤의 글도 같은 열에서 시작한다
    const now = byKey(byKey(tree, "item-" + id), "now")!
    assert.equal(now.props.paddingLeft, 2, id)
    assert.deepEqual([now.props.children[0].props.key, now.props.children[0].props.width, now.props.children[0].props.flexShrink], ["bar", 23, 0], id)
  }
  for (const [box, key] of [
    ["look-now", "look-pr-41"],
    ["live-prs", "pr-41"],
  ]) {
    assert.ok(textOf(byKey(byKey(tree, box), key)).includes(long), key)
    assert.ok(
      texts(box, key).every((one) => one.props.wrap !== "truncate"),
      key,
    )
  }
})

test("단계가 100개여도 접힌 막대의 글은 잘리지 않고, 칸을 넘칠 때만 퍼센트를 뺀다", async () => {
  const items = ["9/14", "99/100", "100/100"].map((progress, i) => ({ id: "p" + i, title: "항목 " + i, status: "doing", progress, details: [{ text: "1. 구현", done: false }] }))
  const pane = await board({ items })
  const tree = await pane.render()
  const bars = items.map(({ id }) => byKey(byKey(tree, "item-" + id), "bar")!)
  assert.deepEqual(bars.map(textOf), ["██████░░░░ 9/14 (64%)", "██████████ 99/100 (99%)", "██████████ 100/100"])
  for (const bar of bars) assert.ok(textOf(bar).length <= bar.props.width)
  press(tree, "fold-p2-detail")
  assert.equal(textOf(byKey(byKey(await pane.render(), "item-p2"), "bar")), "██████████ 100/100 (100%)")
})

test("클라우드 줄의 시작 시각은 펼쳤을 때만 보인다", async () => {
  const pane = await board({ clouds: [{ id: "late", state: "overdue" }, { id: "fine" }] })
  const tree = await pane.render()
  assert.match(textOf(tree), /late 작업 {2}· {2}기한 지남/)
  assert.doesNotMatch(textOf(tree), /\d\d:\d\d 시작/)
  press(tree, "fold-live-clouds-rows")
  assert.match(textOf(byKey(await pane.render(), "live-clouds")), /fine 작업 {2}· {2}작업 중 {2}· {2}\d\d:\d\d 시작/)
})

test("열린 PR 50개, 진행 중 20개, 클라우드 20개에서 고칠 것이 없으면 빨간 글자가 없고 접힌 줄이 정해진 수를 넘지 않는다", async () => {
  const running = (number: number) => openPr(number, [check("test", "")])
  const numbers = Array.from({ length: 50 }, (_, i) => 500 + i)
  const prs = numbers.map((number, i) => (i < 6 ? mergeable(number) : i < 38 ? running(number) : failing(number)))
  const items = Array.from({ length: 20 }, (_, i) => ({
    id: "i" + i,
    title: "항목 " + i,
    status: "doing",
    pr: 500 + i,
    details: [{ text: "1. 구현", done: true }, { text: `2. 머지 (PR #${500 + i})` }],
  }))
  const clouds = Array.from({ length: 20 }, (_, i) => ({ id: "c" + i, item: "i" + i, pr: i < 12 ? 538 + i : null, ...(i < 12 ? { problems: { ci: sent() } } : {}) }))
  const tree = await (await board({ items, prs, clouds })).render()
  assert.deepEqual(redTexts(tree), [])
  assert.equal(textOf(byKey(tree, "look-now")), "지금 볼 것이 없어요")
  assert.equal(textOf(byKey(tree, "counts")), "진행 중 20 · 열린 PR 50 (머지 가능 6 · 검사 중 32) · 클라우드 20")
  // 상자마다의 줄: 제목 하나와, 항목마다 제목, 막대, 지금 단계 세 줄, 머지 가능한 PR 마다 한 줄, 나머지 PR 단추 하나
  const lines = (key: string) => byKey(tree, key)!.props.children.flatMap((child: any) => (String(child.props.key).startsWith("item-") ? child.props.children : [child])).length
  assert.deepEqual([lines("section-doing"), lines("live-prs"), lines("live-clouds")], [61, 8, 1])
  // 단축키는 맨 아래 한 줄이다
  assert.equal((tree.props.children as any[]).at(-1).props.key, "shortcut-row")
})
