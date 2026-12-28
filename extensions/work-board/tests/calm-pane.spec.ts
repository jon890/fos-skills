// 창이 지금 볼 것만 강조하고 나머지를 접는지 본다. 고치는 중과 막힘은 상주 루프가 클라우드 작업에 남긴 기록(problems)으로 가린다.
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

const ACCENTS = ["red", "warning", "green"]
const colored = (tree: unknown, color?: string) => elements(tree).filter((one) => (color ? one.props.color === color : ACCENTS.includes(one.props.color)))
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
  assert.equal(byKey(row, "verdict")!.props.color, "warning")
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
    assert.deepEqual(colored(byKey(tree, "live-prs")), [], name)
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
    assert.match(textOf(byKey(look, "look-pr-41")), /✗\[PR #41\] 작업 41 {2}@dev실패 quality/, JSON.stringify(clouds))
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
  assert.match(textOf(byKey(one, "look-pr-41")), /충돌 · 실패 quality/)
  const both = await (await board({ prs, clouds: [{ id: "a", pr: 41, problems: { ci: sent(), conflict: sent() } }] })).render()
  assert.equal(byKey(both, "look-pr-41"), undefined)
})

test("같은 PR 의 강조는 모두 펼쳐도 화면에 한 번만 나온다", async () => {
  const numbers = [41, 42, 43, 44]
  const items = numbers.map((number) => ({ id: "i" + number, title: "항목 " + number, status: "doing", details: [{ text: `1. 확인 (PR #${number})`, done: false }] }))
  const pane = await board({
    items,
    prs: [failing(41), failing(42), failing(43), mergeable(44)],
    clouds: [
      { id: "a", item: "i41", pr: 41 },
      { id: "b", item: "i42", pr: 42, problems: { ci: sent() } },
      { id: "c", item: "i43", pr: 43, problems: { ci: stuck() } },
      { id: "d", item: "i44", pr: 44 },
    ],
  })
  // 한 줄 안의 표시와 판정은 강조 한 번이다
  const rowsOf = (tree: unknown, number: number) =>
    elements(tree)
      .filter((one) => ["look-pr-" + number, "look-cloud-c", "pr-" + number, "/repo#" + number].includes(one.props.key) || /^cloud-[a-d]$/.test(one.props.key ?? ""))
      .filter((one) => textOf(one).includes("#" + number) && colored(one).length > 0)
      .map((one) => one.props.key)
  const folded = await pane.render()
  assert.deepEqual(
    numbers.map((number) => rowsOf(folded, number)),
    [["look-pr-41"], [], ["look-cloud-c"], ["pr-44"]],
  )
  for (const key of ["fold-live-prs-rest", "fold-live-clouds-rows", ...numbers.map((number) => `fold-i${number}-detail`)]) press(folded, key)
  for (const number of numbers) press(await pane.render(), `fold-i${number}-cloud`)
  const opened = await pane.render()
  for (const number of numbers) assert.ok(byKey(opened, "/repo#" + number), "항목에도 PR 상태가 보인다")
  assert.deepEqual(
    numbers.map((number) => rowsOf(opened, number)),
    [["look-pr-41"], ["cloud-b"], ["look-cloud-c"], ["pr-44"]],
  )
})

test("결정 필요 항목과 승인 대기에 적힌 PR 은 열린 PR 상자에서 강조하지 않는다", async () => {
  const items = [{ id: "d", title: "정할 것", status: "decide", pr: 44, details: [{ text: "1. 방식을 정한다", done: false }] }]
  const approval = { id: "p", version: 1, kind: "post", title: "댓글 등록", state: "open", createdAt: ago(5), links: ["https://example.invalid/o/r/pull/46#issue"] }
  const tree = await (await board({ items, prs: [mergeable(44), mergeable(45), mergeable(46)], approvals: [approval] })).render()
  assert.match(textOf(byKey(tree, "look-now")), /정할 것.*\[PR #44\]/)
  for (const number of [44, 46]) assert.deepEqual(colored(byKey(tree, "pr-" + number)), [])
  assert.ok(colored(byKey(tree, "pr-45"), "green").length > 0)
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

test("진행 중 항목은 접힌 채 제목과 진행률, 지금 단계 두 줄이고 끊긴 worker 의 수를 적으며, 자세히를 눌러야 나머지를 편다", async () => {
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
  assert.equal(folded.props.children.length, 2)
  assert.match(textOf(folded.props.children[0]), /주문 취소.*1\/2 \(50%\)/)
  assert.equal(textOf(folded.props.children[1]), "▶ 2. 리뷰자세히 · 확인할 worker 1")
  assert.ok(
    elements(folded)
      .filter((one) => one.type === "Text")
      .every((one) => one.props.wrap !== "wrap"),
    "좁은 창에서도 줄이 늘지 않는다",
  )
  press(folded, "fold-a-detail")
  const opened = textOf(byKey(await pane.render(), "item-a"))
  for (const text of ["담당", "[PR #41]", "⚠ 끊김 구현 lost-tree"]) assert.ok(opened.includes(text), text)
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
  assert.deepEqual(colored(tree, "red"), [])
  assert.equal(textOf(byKey(tree, "look-now")), "지금 볼 것이 없어요")
  assert.equal(textOf(byKey(tree, "counts")), "진행 중 20 · 열린 PR 50 (머지 가능 6 · 검사 중 32) · 클라우드 20")
  // 상자마다의 줄: 제목 하나와, 항목마다 두 줄, 머지 가능한 PR 마다 한 줄, 나머지 PR 단추 하나
  const lines = (key: string) => byKey(tree, key)!.props.children.flatMap((child: any) => (String(child.props.key).startsWith("item-") ? child.props.children : [child])).length
  assert.deepEqual([lines("section-doing"), lines("live-prs"), lines("live-clouds")], [41, 8, 1])
  // 단축키는 맨 아래 한 줄이다
  assert.equal((tree.props.children as any[]).at(-1).props.key, "shortcut-row")
})
