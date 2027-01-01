import { test, expect } from "claude-code/testing"
import { START_PROMPT, DECIDE_PROMPT, NIGHT_PROMPT, WRAPUP_PROMPT, PR_LIMIT, parsePullRequests, statusLine } from "../hooks/register.js"

const BOARD = JSON.stringify({
  updatedAt: "2026-10-22T10:00:00+09:00",
  items: [
    { id: "a", title: "단계 항목", status: "doing", owner: "worker", pr: "#9", worktree: "wt-a", next: "✓ 1. 구현\n2. 리뷰\n3. 머지\n참고: 머지 뒤 갱신" },
    { id: "b", title: "옛 항목", status: "doing" },
    {
      id: "c",
      title: "대기 항목",
      status: "wait",
      details: [
        { text: "1 a", done: true },
        { text: "2 b", done: false },
      ],
    },
  ],
})

const PANE = {
  plugin: "fos-skills",
  component: "Pane",
  requestId: "work-board",
  props: { title: "작업 현황", isFocused: false, bodyColumns: 100, placement: "dock", scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

test("예약이 없으면 예약 구역을 그리지 않는다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "schedules" })).toBeUndefined()
  await ui.unmount()
})

test("성공한 CronCreate 뒤 예약 구역에 일정과 할 일을 그린다", async ($, on) => {
  const at = Date.parse("2026-10-22T10:05:00+09:00")
  on("tool.call", () => ({ result: { id: "job-1", humanSchedule: "5분마다", recurring: true, nextFireAt: at + 5 * 60 * 1000 } }))
  await start($, on, undefined, BOARD, [], at)
  const created = await $.tool.call({ tool: "CronCreate", cron: "*/5 * * * *", prompt: "CI 확인\n상세", recurring: true })
  expect(created).toEqual({ result: { id: "job-1", humanSchedule: "5분마다", recurring: true, nextFireAt: at + 5 * 60 * 1000 } })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "schedules" })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /^오늘 \d+\/\d+ \(.\)$/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /^\d\d:\d\d$/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /^CI 확인  5분 뒤  ↻ 5분마다$/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /^cron / })).toBeUndefined()
  await ui.press({ key: "fold-schedule:job-1:detail" })
  expect(await ui.find({ type: "Text", text: /^cron \*\/5 \* \* \* \* · 만료 / })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: "CI 확인\n상세" })).toBeTruthy()
  await ui.unmount()
})

test("한 번만 도는 예약은 실행 시각이 지나면 화면에서 사라진다", async ($, on) => {
  const at = Date.parse("2026-10-22T10:05:00+09:00")
  let now = at
  on("tool.call", () => ({ result: { id: "once", humanSchedule: "한 번", recurring: false, nextFireAt: at + 5 * 60 * 1000 } }))
  await start($, on, undefined, BOARD, [], () => now)
  await $.tool.call({ tool: "CronCreate", cron: "10 10 * * *", prompt: "한 번 알림", recurring: false })
  let ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "schedules" })).toBeTruthy()
  await ui.unmount()
  now = at + 5 * 60 * 1000
  ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "schedules" })).toBeUndefined()
  await ui.unmount()
})

// 머지 큐 명령의 답에 독립 검증 판정이 없으면 모든 PR 이 막히지 않은 것으로 채운다. 검증 표시는 look-now.spec.ts 가 본다
function withVerifications(argv: string[], result) {
  if (!argv.some((arg) => String(arg).endsWith("/work-board/bin/merge-queue.ts")) || !argv.includes("--prs")) return result
  const view = result.exitCode === 0 ? JSON.parse(result.stdout) : { enabled: false, running: false, prs: {}, error: null }
  const pulls = JSON.parse(argv[argv.indexOf("--prs") + 1]) as { number: number; head: string }[]
  const verifications = Object.fromEntries(pulls.map(({ number, head }) => [number, { head, state: "clear" }]))
  return { exitCode: 0, stdout: JSON.stringify({ verifications, ...view }), stderr: "" }
}

async function start(
  $,
  on,
  processResult = (_argv) => ({ exitCode: 1, stdout: "", stderr: "없음" }),
  board = BOARD,
  commands = [],
  now: number | (() => number) = Date.parse("2026-10-22T10:05:00+09:00"),
) {
  on("command.register", (_, e) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("session.cwd", () => ({ value: "/repo" }))
  on("process.run", (_, e) => ({ value: e.argv[0] === "git" ? { exitCode: 0, stdout: "/repo/.git\n", stderr: "" } : withVerifications(e.argv, processResult(e.argv)) }))
  on("fs.exists", (_, e) => ({ value: e.path === "/repo/.orch/board.json" }))
  on("fs.read", () => ({ value: typeof board === "function" ? board() : board }))
  on("clock.now", () => ({ value: typeof now === "function" ? now() : now }))
  on("clock.every", () => ({ value: undefined }))
  on("ui.status", () => ({ value: undefined }))

  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
}

test("창 맨 위에 전체 진행률을, 항목 제목 아래 줄에 막대나 「진행률 없음」 을 그린다", async ($, on) => {
  await start($, on)

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: "Text", text: /^전체 진행률$/ }))?.text).toBe("전체 진행률")
    expect((await ui.find({ type: "Text", text: /1\/3 \(33%\)/ }))?.text).toContain("█")
    expect(await ui.find({ type: "Text", text: /진행률 없는 항목 1/ })).toBeTruthy()
    expect(await ui.find({ type: "Text", text: /^진행률 없음$/ })).toBeTruthy()
    if (await ui.find({ type: "Button", key: "wait-open" })) await pressDrawn(ui, "wait-open")
    expect(await ui.find({ type: "Text", text: /1\/2 \(50%\)/ })).toBeTruthy()
    await ui.unmount()
  }
})

// 항목 Box 의 자식 수가 줄 수다(좁은 창에서 줄바꿈되는 것은 빼고)
const lines = async (ui, id) => ((await ui.find({ type: "Box", key: "item-" + id }))?.children ?? []).length

// 그린 트리의 한 요소가 보이는 글. find 는 Text 의 key 를 남기지 않아 단계 줄은 그 줄의 Box 로 찾는다
type Drawn = { type: string; props: Record<string, unknown>; children: (Drawn | string)[] }
const textOf = (node: Drawn | string): string => (typeof node === "string" ? node : node.children.map(textOf).join(""))

test("다시 읽은 보드의 우선순위로 같은 상태의 항목 순서를 바꾼다", async ($, on) => {
  const items = [
    { id: "a", status: "doing", priority: undefined },
    { id: "b", status: "doing", priority: 3 },
    { id: "c", status: "doing", priority: 1 },
    { id: "d", status: "doing" },
    { id: "e", status: "wait", priority: 1 },
  ]
  await start($, on, undefined, () => JSON.stringify({ items }))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  const ids = async (status: string) =>
    ((await ui.find({ type: "Box", key: "section-" + status })).children as Drawn[])
      .filter((child) => child.type === "Box" && String(child.props.key).startsWith("item-"))
      .map((child) => child.props.key)

  expect(await ids("doing")).toEqual(["item-c", "item-b", "item-a", "item-d"])
  await pressDrawn(ui, "wait-open")
  expect(await ids("wait")).toEqual(["item-e"])
  items[0].priority = 1
  delete items[2].priority
  await $.command.run({ command: "board" })
  expect(await ids("doing")).toEqual(["item-a", "item-b", "item-c", "item-d"])
  items[1].priority = 1
  await $.command.run({ command: "board" })
  expect(await ids("doing")).toEqual(["item-a", "item-b", "item-c", "item-d"])
  await ui.unmount()
})

// 단계 줄 Box 를 표시 칸, 본문의 첫 Text 로 나눈다
const stepParts = (row) => {
  const [mark, body] = row.children as Drawn[]
  return { row: row.props, mark, markText: textOf(mark), body: (body.children as Drawn[])[0], bodyText: textOf(body) }
}

const LONG_TITLE = "제목이 아주 길어서 좁은 창에서는 여러 줄로 줄바꿈되는 진행 중 항목의 제목 ".repeat(3)
const BAR_BOARD = JSON.stringify({
  updatedAt: "2026-10-22T10:00:00+09:00",
  items: [
    {
      id: "s",
      title: "짧은",
      status: "doing",
      owner: "worker",
      pr: "#1",
      details: [
        { text: "1 a", done: true },
        { text: "2 b", done: false },
      ],
    },
    {
      id: "l",
      title: LONG_TITLE,
      status: "doing",
      details: [
        { text: "1 a", done: true },
        { text: "2 b", done: false },
      ],
    },
    { id: "n", title: "진행률 없는 항목", status: "doing" },
    { id: "d", title: "끝난 항목", status: "done", details: [{ text: "1 a", done: true }] },
  ],
})

// 항목 Box 의 자식 key 를 위에서 아래로
const keys = async (ui, id) => {
  const box = await ui.find({ type: "Box", key: "item-" + id })
  expect(box).toBeDefined()
  return (box.children as Drawn[]).map((child) => child.props.key)
}

// 누르기 전에 버튼이 그려질 때까지 기다린다. 보드를 읽는 동안에는 버튼이 아직 없다
const pressDrawn = async (ui, key) => {
  const until = Date.now() + 3000
  while (!(await ui.find({ type: "Button", key })) && Date.now() < until) await new Promise((done) => setTimeout(done, 50))
  await ui.press({ key })
}

// 진행 중과 대기 항목은 접혀 있다. 「자세히」 를 눌러 펼친다
const openItems = async (ui, ...ids: string[]) => {
  for (const id of ids) await pressDrawn(ui, "fold-" + id + "-detail")
}

test("펼친 항목의 막대는 제목이 짧든 길든 제목 바로 아래 줄에 그리고, 완료 항목에는 그리지 않는다", async ($, on) => {
  await start($, on, undefined, BAR_BOARD)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal", props: { ...PANE.props, bodyColumns: 40 } })
  await openItems(ui, "s", "l")
  for (const id of ["s", "l"]) {
    const [head, bar] = await keys(ui, id)
    expect([head, bar]).toEqual(["head", "bar"])
    const item = await ui.find({ type: "Box", key: "item-" + id })
    const [headBox, barBox] = item.children as Drawn[]
    expect(textOf(headBox)).not.toMatch(/█|░|진행률 없음/)
    expect(barBox.props.paddingLeft).toBe(2)
  }
  expect(textOf((await ui.find({ type: "Box", key: "item-n" })) as Drawn)).toBe("▶진행률 없는 항목진행률 없음")
  // 담당·PR 줄은 막대 아래, 단계 줄 위에 있다. 완료 항목에는 막대가 없다. 완료 칸은 눌러서 펼쳐야 보인다
  expect((await keys(ui, "s")).slice(0, 4)).toEqual(["head", "bar", "detail", "meta"])
  await pressDrawn(ui, "done-open")
  expect((await keys(ui, "d")).includes("bar")).toBe(false)
  expect((await keys(ui, "d"))[0]).toBe("head")
  await ui.unmount()
})

test("펼친 항목은 제목 줄, 담당·PR 줄, 지금 단계 줄, worker 줄을 그리고 끝낸 단계와 남은 단계는 수로 접는다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  expect(await lines(ui, "a")).toBe(8)
  const now = stepParts(await ui.find({ type: "Box", key: "steps" }))
  expect(now.markText).toBe("▶")
  expect(now.bodyText).toBe("2. 리뷰")
  expect(await ui.find({ type: "Button", text: /끝낸.단계.1개.펼치기/ })).toBeTruthy()
  expect(await ui.find({ type: "Button", text: /남은.단계.1개.펼치기/ })).toBeTruthy()
  expect(now.body.props.bold).toBe(true)
  expect(await ui.find({ type: "Text", text: /구현/ })).toBeUndefined()
  expect(await ui.find({ type: "Text", text: /참고: 머지 뒤 갱신/ })).toBeUndefined()
  expect(await ui.find({ type: "Text", text: /worker 없음 \(wt-a\)/ })).toBeTruthy()
  // 펼칠 것이 없는 옛 항목은 제목 줄과 「진행률 없음」 줄이다
  expect(await lines(ui, "b")).toBe(2)
  await ui.unmount()
})

test("끝낸 단계와 남은 단계는 누른 목록만 펼쳐 적힌 순서대로 그리고, 끝낸 줄에 취소선을 긋는다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  // 참고 줄은 접힌 보기에 없다가 항목의 목록을 펼치면 함께 보인다
  expect((await keys(ui, "a")).includes("fn-3")).toBe(false)
  await pressDrawn(ui, "fold-a-done")
  await pressDrawn(ui, "fold-a-todo")
  expect((await keys(ui, "a")).slice(0, 10)).toEqual(["head", "bar", "detail", "meta", "steps", "fold-a-todo-indent", "ft-0", "fn-3", "fold-a-done-indent", "fd-0"])
  const done = stepParts(await ui.find({ type: "Box", key: "fd-0" }))
  const now = stepParts(await ui.find({ type: "Box", key: "steps" }))
  const todo = stepParts(await ui.find({ type: "Box", key: "ft-0" }))
  expect([done.markText, done.bodyText]).toEqual(["✓", "1. 구현"])
  expect([now.markText]).toEqual(["▶"])
  expect([todo.markText, todo.bodyText]).toEqual(["·", "3. 머지"])
  // 정렬: 모든 줄이 같은 왼쪽 여백과 같은 폭의 표시 칸을 갖는다
  for (const row of [done, now, todo]) {
    expect(row.row).toMatchObject({ flexDirection: "row", paddingLeft: 2 })
    expect(row.mark.props).toMatchObject({ width: 2, flexShrink: 0 })
    expect(row.body.type).toBe("Text")
  }
  expect(done.body.props).toMatchObject({ strikethrough: true, dimColor: true })
  expect(now.body.props.bold).toBe(true)
  expect(todo.body.props ?? {}).toEqual({})
  const note = stepParts(await ui.find({ type: "Box", key: "fn-3" }))
  expect(note.bodyText).toBe("참고: 머지 뒤 갱신")
  expect(note.body.props.dimColor).toBe(true)
  await ui.unmount()
})

test("열린 PR 에 작성자를 붙이고, a 로 한 작성자의 PR 만 거른다", async ($, on) => {
  const list = JSON.stringify([
    { number: 7, title: "하나", headRefName: "x", author: { login: "octocat" }, statusCheckRollup: [] },
    { number: 8, title: "둘", headRefName: "y", author: { login: "teammate" }, statusCheckRollup: [] },
  ])
  await start($, on, (argv) =>
    String(argv[2]).endsWith("/github.ts") && argv[3] === "prs"
      ? { exitCode: 0, stdout: list, stderr: "" }
      : String(argv[2]).endsWith("/github.ts") && argv[3] === "url"
        ? { exitCode: 0, stdout: "https://github.com/o/r\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "없음" },
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "fold-live-prs-rest")
  let pr7
  for (let i = 0; i < 50 && !pr7; i++) pr7 = await ui.find({ type: "Box", key: "pr-7" })
  expect(textOf(pr7 as Drawn)).toContain("@octocat")
  let linkedPr
  for (let i = 0; i < 50 && !linkedPr; i++) linkedPr = await ui.find({ type: "Link", text: "[PR #7]" })
  expect(linkedPr?.props.href).toBe("https://github.com/o/r/pull/7")
  expect(await ui.find({ type: "Button", text: /작성자: 전체/ })).toBeTruthy()
  await ui.press({ key: "pr-author" })
  expect(await ui.find({ type: "Box", key: "pr-7" })).toBeTruthy()
  expect(await ui.find({ type: "Box", key: "pr-8" })).toBeFalsy()
  expect(await ui.find({ type: "Text", text: /작성자 @octocat/ })).toBeTruthy()
  await ui.press({ key: "pr-author" })
  expect(await ui.find({ type: "Box", key: "pr-7" })).toBeFalsy()
  expect(await ui.find({ type: "Box", key: "pr-8" })).toBeTruthy()
  await ui.press({ key: "pr-author" })
  expect(await ui.find({ type: "Box", key: "pr-7" })).toBeTruthy()
  expect(await ui.find({ type: "Button", text: /작성자: 전체/ })).toBeTruthy()
  await ui.unmount()
})

// 열린 PR 이 count 개인 창. 앞의 두 PR 만 octocat 이 열었다
async function mountPrs($, on, count) {
  const list = JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      number: i + 1,
      title: "PR " + (i + 1),
      headRefName: "b" + (i + 1),
      author: { login: i < 2 ? "octocat" : "teammate" },
      mergeStateStatus: "CLEAN",
      statusCheckRollup: [],
    })),
  )
  await start($, on, (argv) => (String(argv[2]).endsWith("/github.ts") && argv[3] === "prs" ? { exitCode: 0, stdout: list, stderr: "" } : { exitCode: 1, stdout: "", stderr: "없음" }))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  let first
  for (let i = 0; i < 50 && !first; i++) first = await ui.find({ type: "Box", key: "pr-1" })
  const box = async () => (await ui.find({ type: "Box", key: "live-prs" })).children as Drawn[]
  return {
    ui,
    head: async () => textOf((await box())[0]),
    shown: async () => (await box()).filter((child) => String(child.props.key).startsWith("pr-")).length,
  }
}

test("열린 PR 이 한도만큼 오면 창의 수와 작성자로 거른 수에 + 를 붙인다", async ($, on) => {
  const { ui, head } = await mountPrs($, on, PR_LIMIT)
  expect(await head()).toBe("열린 PR  " + PR_LIMIT + "+  ·  머지 가능 " + PR_LIMIT + "+  ·  검사 실패 0+")
  await ui.press({ key: "pr-author" })
  expect(await head()).toBe("열린 PR  2+  ·  머지 가능 2+  ·  검사 실패 0+  ·  작성자 @octocat")
  await ui.unmount()
})

test("열린 PR 이 30개를 넘으면 나머지를 접고 눌러서 펼치고 접는다", async ($, on) => {
  const { ui, head, shown } = await mountPrs($, on, 38)
  expect(await head()).toBe("열린 PR  38  ·  머지 가능 38")
  expect(await shown()).toBe(30)
  expect(textOf((await ui.find({ type: "Button", key: "fold-live-prs-rest" })) as Drawn)).toBe("나머지 PR 8개")
  await ui.press({ key: "fold-live-prs-rest" })
  expect(await shown()).toBe(38)
  await ui.press({ key: "fold-live-prs-rest" })
  expect(await shown()).toBe(30)
  await ui.unmount()
})

test("모두 머지할 수 있는 열린 PR 30개는 접어도 모두 보이고, 버튼은 검사 수를 펼친다", async ($, on) => {
  const { ui, shown } = await mountPrs($, on, 30)
  expect(await shown()).toBe(30)
  expect(await shownText(ui, "pr-1")).not.toContain("CI ")
  expect(textOf((await ui.find({ type: "Button", key: "fold-live-prs-rest" })) as Drawn)).toBe("자세히")
  await ui.press({ key: "fold-live-prs-rest" })
  expect(await shown()).toBe(30)
  expect(await shownText(ui, "pr-1")).toContain("CI ")
  await ui.unmount()
})

test("업무 주소가 있으면 제목의 업무 번호에, 저장소 주소를 읽었으면 PR 번호에 밑줄 친 링크를 건다", async ($, on) => {
  const task = "https://example.dooray.com/project/tasks/1234567890123456789"
  const board = JSON.stringify({
    items: [
      { id: "t", title: "#342 감지상황 잇기", status: "wait", pr: 877, task, "task-ref": "P/342" },
      { id: "n", title: "#343 주소 없는 업무", status: "wait" },
    ],
  })
  const repo = (argv) => (String(argv[2]).endsWith("/github.ts") && argv[3] === "url" ? { exitCode: 0, stdout: "https://github.com/o/r\n", stderr: "" } : { exitCode: 1, stdout: "", stderr: "없음" })
  await start($, on, repo, board)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "wait-open")
  await openItems(ui, "t")
  // 저장소 주소는 실제 상태를 읽을 때 채워지므로 PR 링크가 그려질 때까지 기다린다
  let prLink
  for (let i = 0; i < 50 && !prLink; i++) prLink = await ui.find({ type: "Link", text: "[PR #877]" })
  expect(prLink?.props.href).toBe("https://github.com/o/r/pull/877")
  const taskLink = await ui.find({ type: "Link", text: "[두레이 P/342]" })
  expect(taskLink?.props.href).toBe(task)
  expect(((taskLink as Drawn).children[0] as Drawn).props).toMatchObject({ underline: true, color: "cyan" })
  expect(((prLink as Drawn).children[0] as Drawn).props).toMatchObject({ underline: true, color: "magenta" })
  expect(await ui.find({ type: "Link", text: /#343/ })).toBeFalsy()
  // 업무와 PR 을 머리말로 가린다
  const title = textOf((await ui.find({ type: "Box", key: "item-t" })) as Drawn)
  expect(title).toContain("[두레이 P/342]#342 감지상황 잇기")
  expect(title).toContain("[PR #877]")
  await ui.unmount()
})

test("새로 읽기 버튼은 없고 오늘 시작, 정할 것 묻기, 오늘 마무리 버튼을 보인다", async ($, on) => {
  await start($, on)

  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Button", text: /새로 읽기|읽는 중/ })).toBeFalsy()
  expect(await ui.find({ type: "Button", text: /오늘 시작/ })).toBeTruthy()
  expect(await ui.find({ type: "Button", text: /정할 것 묻기/ })).toBeTruthy()
  expect(await ui.find({ type: "Button", text: /오늘 마무리/ })).toBeTruthy()
  expect(await ui.find({ type: "Button", text: /이력.*펼치기/ })).toBeFalsy()
  expect(await ui.find({ type: "Button", key: "toggle-done" })).toBeFalsy()
  await ui.unmount()
})

// start 는 .orch/config.json 을 두지 않아 루프 설정이 없는 저장소의 창이다
test("루프 설정이 없는 저장소의 창에도 세션 끝내기 버튼이 오늘 마무리 바로 뒤에 보인다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  const buttons = (await ui.find({ type: "Box", key: "shortcut-row" })).children as Drawn[]
  expect(buttons.map((button) => button.props.label).slice(0, 5)).toEqual(["오늘 시작", "정할 것 묻기", "업무 상태 동기화", "오늘 마무리", "세션 끝내기"])
  await ui.unmount()
})

test("완료 칸은 기본으로 접혀 있고, 누르면 펴지고, 펴진 칸의 맨 위 줄을 누르면 접힌다", async ($, on) => {
  await start(
    $,
    on,
    undefined,
    JSON.stringify({
      items: [
        { id: "a", title: "진행", status: "doing" },
        { id: "d", title: "끝난 항목", status: "done", details: [{ text: "1. 구현", done: true }] },
      ],
    }),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "item-d" })).toBeUndefined()
  expect(await ui.find({ type: "Button", text: /이력.*펼치기/ })).toBeTruthy()
  await pressDrawn(ui, "done-open")
  expect(await ui.find({ type: "Box", key: "item-d" })).toBeTruthy()
  expect(await ui.find({ type: "Button", text: /이력.*접기/ })).toBeTruthy()
  await pressDrawn(ui, "done-close")
  expect(await ui.find({ type: "Box", key: "item-d" })).toBeUndefined()
  expect(await ui.find({ type: "Button", text: /이력.*펼치기/ })).toBeTruthy()
  await ui.unmount()
})

test("명령은 /board 만 등록한다", async ($, on) => {
  const commands = []
  await start($, on, undefined, BOARD, commands)
  expect(commands).toEqual(["board"])
})

for (const [key, hotkey, prompt] of [
  ["start-today", "s", START_PROMPT],
  ["ask-decisions", "q", DECIDE_PROMPT],
  ["wrap-up-night", "n", NIGHT_PROMPT],
  ["end-session", "e", WRAPUP_PROMPT],
] as const) {
  test(key + " 버튼은 보내지 않고 입력란에 요청문을 채운다", async ($, on) => {
    const filled = []
    const submitted = []
    const toasts = []
    on("prompt.fill", (_, e) => {
      filled.push(e.text)
      return { isFilled: true }
    })
    on("prompt.submit", (_, e) => {
      submitted.push(e.text)
      return { drop: "테스트에서 요청만 확인" }
    })
    on("ui.toast", (_, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    expect((await ui.find({ type: "Button", key })).props.hotkey).toBe(hotkey)
    await ui.press({ key })
    expect(filled).toEqual([prompt])
    expect(submitted).toEqual([])
    expect(toasts.join("\n")).toContain("Enter 를 누르면")
    await ui.unmount()
  })
}

test("질문 조회 실패를 결정 필요 0 대신 확인 불가로 표시한다", async ($, on) => {
  await start($, on, (argv) => (argv.includes("run-current") ? { exitCode: 0, stdout: JSON.stringify({ result: { run: { id: "r" } } }), stderr: "" } : { exitCode: 1, stdout: "", stderr: "offline" }))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /결정 필요  0/ })).toBeUndefined()
  expect(await ui.find({ type: "Text", text: /작업자 목록을 읽지 못해/ })).toBeTruthy()
  await ui.unmount()
})

for (const hasQuestion of [false, true]) {
  test(`턴 종료 알림이 와도 실제 질문이 있을 때만 결정 필요 상자를 그린다 (${hasQuestion})`, async ($, on) => {
    const message = { run_id: "r", to_handle: "run:r", from_handle: "dispatch:d" }
    const ready = { ...message, id: "ready", type: "status", subject: `준비됨 #7, head ${"a".repeat(40)}` }
    const stop = { ...message, id: "msg_stop_wait", type: "escalation", subject: "Worker stopped without reporting" }
    const question = { ...message, id: "q", type: "question", body: "결정: 검사 범위를 정해 주세요" }
    await start($, on, (argv) => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        result: argv.includes("run-current")
          ? { run: { id: "r" } }
          : argv.includes("worker-list")
            ? { workers: [{ dispatchId: "d", dispatchStatus: "dispatched" }] }
            : argv.includes("check")
              ? { messages: [ready, ...(hasQuestion ? [question] : []), stop] }
              : { messages: [] },
      }),
    }))
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    if (hasQuestion) {
      await pressDrawn(ui, "decide-open")
      expect(await ui.find({ type: "Text", text: /^결정 필요  1$/ })).toBeTruthy()
      expect(await ui.find({ type: "Text", text: /검사 범위를 정해 주세요/ })).toBeTruthy()
    } else {
      expect(await ui.find({ type: "Box", key: "live-decide" })).toBeUndefined()
    }
    expect(await ui.find({ type: "Text", text: /Worker stopped without reporting/ })).toBeUndefined()
    await ui.unmount()
  })
}

test("최근 질문 상한이면 답변이 모두 끝났어도 지금 볼 것이 없다고 하지 않고 조회 범위를 알린다", async ($, on) => {
  const q = { id: "q", type: "question", run_id: "r", to_handle: "run:r", from_handle: "dispatch:d" }
  await start($, on, (argv) => ({
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({
      result: argv.includes("run-current")
        ? { run: { id: "r" } }
        : argv.includes("check")
          ? { messages: Array(100).fill(q) }
          : argv.includes("inbox")
            ? { messages: [{ id: "answer", thread_id: "q", run_id: "r", from_handle: "run:r", to_handle: "dispatch:d" }] }
            : { workers: [{ dispatchId: "d", dispatchStatus: "dispatched", workerState: "ready" }] },
    }),
  }))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /조회 한도보다 오래된 질문/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /지금 볼 것이 없어요/ })).toBeUndefined()
  await ui.unmount()
})

const decided = (lines) => JSON.stringify({ updatedAt: "2026-10-22T10:00:00+09:00", items: [{ id: "d", title: "모음 결정", status: "decide", details: lines }] })

test("줄이 모두 끝난 decide 항목만 있으면 결정 필요 상자를 그리지 않는다", async ($, on) => {
  await start(
    $,
    on,
    undefined,
    decided([
      { text: "A 를 고를지", done: true },
      { text: "B 를 고를지", done: true },
    ]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "live-decide" })).toBeUndefined()
  await ui.unmount()
})

test("decide 항목에 남은 줄이 있으면 결정 필요 상자에 그 수를 보인다", async ($, on) => {
  await start(
    $,
    on,
    undefined,
    decided([
      { text: "A 를 고를지", done: true },
      { text: "B 를 고를지", done: false },
    ]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "live-decide" })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /^결정 필요  1$/ })).toBeTruthy()
  await ui.unmount()
})

// 미답변 질문 하나를 주고 창을 mount 한다
async function mountWithQuestion($, on, body) {
  const q = { id: "q", type: "question", run_id: "r", to_handle: "run:r", from_handle: "dispatch:d", body }
  await start($, on, (argv) => ({
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({
      result: argv.includes("run-current")
        ? { run: { id: "r" } }
        : argv.includes("check")
          ? { messages: [q] }
          : argv.includes("inbox")
            ? { messages: [] }
            : { workers: [{ dispatchId: "d", dispatchStatus: "dispatched", workerState: "ready" }] },
    }),
  }))
  return $.ui.mount({ ...PANE, surface: "terminal" })
}

test("결정 형식의 질문은 제목을 굵게, 권장안을 그 아래 줄로 보인다", async ($, on) => {
  const ui = await mountWithQuestion($, on, "결정: 저장 형식을 바꿀까요\n배경: 마이그레이션이 필요해요\n선택지:\n- 바꾼다: 빠르다\n- 둔다: 안전하다\n권장: 둔다. 사용자 데이터가 있다")
  await pressDrawn(ui, "decide-open")
  const box = await ui.find({ type: "Box", key: "q-q" })
  const [, title, report, recommend, ...rest] = box.children as Drawn[]
  expect(textOf(title)).toBe("저장 형식을 바꿀까요")
  expect((title.children[0] as Drawn).props.bold).toBe(true)
  expect(textOf(report)).toBe("상세 보고서 보기")
  expect(textOf(recommend)).toBe("권장: 둔다. 사용자 데이터가 있다")
  expect(rest).toEqual([])
  expect(await ui.find({ type: "Text", text: /마이그레이션이 필요해요/ })).toBeUndefined()
  await ui.unmount()
})

test("결정 형식이 없는 내부 질문의 상자와 본문을 숨긴다", async ($, on) => {
  const ui = await mountWithQuestion($, on, "A 와 B 중 무엇으로 할까요?")
  expect(await ui.find({ type: "Box", key: "q-q" })).toBeUndefined()
  expect(await ui.find({ type: "Text", text: /A 와 B 중/ })).toBeUndefined()
  await ui.unmount()
})

// 창을 연 뒤 s, q, d 는 포커스가 있을 때 hotkey 로 눌린다. 시험 환경의 ui.key 는 Client 전용이라
// hotkey 경로를 직접 칠 수 없어, 상자 안 Button 이 hotkey 를 갖는지와 key 로 누른 동작을 확인한다.
for (const [name, boardAt, liveAt] of [
  ["실시간 조회가 늦음", "2026-10-22T10:00:00+09:00", Date.parse("2026-10-22T10:05:00+09:00")],
  ["보드 파일이 늦음", "2026-10-22T10:10:00+09:00", Date.parse("2026-10-22T10:05:00+09:00")],
  ["둘 다 없음", "", 0],
] as const) {
  test("머리 줄은 갱신 시각 하나를, 맨 아래 줄은 단축키를 보인다: " + name, async ($, on) => {
    const runId = "run-visible-id-must-be-hidden"
    await start(
      $,
      on,
      (argv) => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({ result: argv.includes("run-current") ? { run: { id: runId } } : argv.includes("worker-list") ? { workers: [] } : { messages: [] } }),
      }),
      JSON.stringify({ updatedAt: boardAt, items: [] }),
      [],
      liveAt,
    )
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    const timestamp = Math.max(Date.parse(boardAt) || 0, liveAt)
    const date = new Date(timestamp)
    const label = timestamp ? String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0") + " 업데이트" : "읽는 중"
    expect(await ui.find({ type: "Text", text: new RegExp("^" + label + "  ·  $") })).toBeTruthy()
    expect(await ui.find({ type: "Text", text: /run-visible-id-must-be-hidden|수동|자동|실제 상태/ })).toBeUndefined()
    // 단축키는 상자 없이 창의 맨 아래 한 줄이다
    const shortcuts = await ui.find({ type: "Box", key: "shortcut-row" })
    expect(shortcuts.props.borderStyle).toBeUndefined()
    const buttons = shortcuts.children as Drawn[]
    expect(buttons.map((button) => button.props.hotkey)).toEqual(["s", "q", "u", "n", "e", "a"])
    await ui.unmount()
  })
}

// 항목 상태 확인 단축키(c 다음 번호)는 없앴다. 진행 중·대기 항목이 있어도 단축키 상자에 c 가 없고 제목 줄에 번호 단축키가 붙지 않는다
test("진행 중·대기 항목이 있어도 단축키에 c 가 없다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "wait-open")
  expect(await ui.find({ type: "Button", key: "item-check" })).toBeFalsy()
  const hotkeys = (await ui.findAll({ type: "Button" })).map((button) => button.props.hotkey).filter(Boolean)
  expect(hotkeys).not.toContain("c")
  for (const key of ["check-a", "check-b", "check-c"]) {
    expect((await ui.find({ type: "Button", key })).props.hotkey).toBeUndefined()
  }
  await ui.unmount()
})

// 알림처럼 진행 중·대기 항목의 제목 줄도 클릭이나 Enter 로 누를 수 있다 (REQ5)
test("진행 중·대기 항목의 제목 줄을 누르면 상태 확인 요청문을 채운다 (REQ5)", async ($, on) => {
  const filled = []
  on("prompt.fill", (_, e) => {
    filled.push(e.text)
    return { isFilled: true }
  })
  on("ui.toast", () => ({ value: undefined }))
  await start(
    $,
    on,
    undefined,
    JSON.stringify({
      updatedAt: "2026-10-22T10:00:00+09:00",
      items: [
        { id: "a", title: "단계 항목", status: "doing", next: "✓ 1. 구현\n2. 리뷰" },
        { id: "w", title: "대기 항목", status: "wait" },
        { id: "d", title: "끝난 항목", status: "done" },
        { id: "q", title: "결정 항목", status: "decide" },
      ],
    }),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  const head = await ui.find({ type: "Button", key: "check-a" })
  expect(head.props.hotkey).toBeUndefined()
  expect(textOf(head)).toBe("단계 항목")
  // 완료와 결정 항목은 누를 대상이 아니다
  expect(await ui.find({ type: "Button", key: "check-d" })).toBeFalsy()
  expect(await ui.find({ type: "Button", key: "check-q" })).toBeFalsy()
  await pressDrawn(ui, "wait-open")

  await ui.press({ key: "check-w" })
  expect(filled).toHaveLength(1)
  expect(filled[0]).toContain("보드 항목 w ")
  await ui.press({ key: "check-a" })
  expect(filled[1]).toContain("끝나지 않은 단계: 2. 리뷰")

  // 끝낸 단계를 펼쳐도 머리 줄만 Button 이고 상세 줄은 Button 이 아니다
  await openItems(ui, "a")
  await pressDrawn(ui, "fold-a-done")
  expect(
    (await ui.findAll({ type: "Button" }))
      .map((b) => b.props.key)
      .filter((k) => String(k).startsWith("check-"))
      .sort(),
  ).toEqual(["check-a", "check-w"])
  await ui.unmount()
})

// 대기 항목은 접힌 보기, 대기 칸, 9개를 넘는 자리에서도 제목 줄을 눌러 재개 요청문을 채운다
test("대기 항목의 제목 줄은 9개를 넘어도 눌리고 재개 요청문을 채운다", async ($, on) => {
  const filled = []
  on("prompt.fill", (_, e) => {
    filled.push(e.text)
    return { isFilled: true }
  })
  on("ui.toast", () => ({ value: undefined }))
  const doing = Array.from({ length: 9 }, (_, i) => ({ id: "d" + i, title: "진행 " + i, status: "doing", next: "1. 구현" }))
  await start(
    $,
    on,
    undefined,
    JSON.stringify({
      updatedAt: "2026-10-22T10:00:00+09:00",
      items: [
        {
          id: "w",
          title: "기획 답을 기다리는 항목",
          status: "wait",
          pr: 41,
          task: "https://tasks.example.com/task/7",
          details: [
            { text: "1. 구현", done: true },
            { text: "기획 답 대기", done: false },
          ],
        },
        ...doing,
      ],
    }),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "wait-open")
  const head = await ui.find({ type: "Button", key: "check-w" })
  expect(textOf(head)).toBe("기획 답을 기다리는 항목")

  await ui.press({ key: "check-w" })
  expect(filled).toHaveLength(1)
  expect(filled[0]).toContain("보드 항목 w 의 대기 사유를 다시 확인하고 조사를 재개해 줘. (기획 답을 기다리는 항목)")
  expect(filled[0]).toContain("- 대기 사유: 기획 답 대기")
  expect(filled[0]).toContain("- 업무: https://tasks.example.com/task/7")
  expect(filled[0]).toContain("- PR: #41")
  expect(filled[0]).toContain("재촉하거나 우회할 방법")
  // 진행 중 항목은 그대로 상태 확인 요청문이다
  await ui.press({ key: "check-d0" })
  expect(filled[1]).toContain("보드 항목 d0 의 지금 상태를 확인하고 다음 단계를 이어 가 줘.")

  // 단계를 펼친 뒤에도 대기 항목의 제목 줄은 눌린다
  await openItems(ui, "w")
  await pressDrawn(ui, "fold-w-done")
  await ui.press({ key: "check-w" })
  expect(filled[2]).toContain("대기 사유를 다시 확인하고 조사를 재개해 줘")
  await ui.unmount()
})

test("칩이 있으면 첫 줄에 표시와 칩, 다음 줄에 들여 쓴 제목 버튼을 그리고 칩이 없으면 한 줄이다", async ($, on) => {
  await start(
    $,
    on,
    undefined,
    JSON.stringify({
      items: [
        { id: "t", title: "배포 #342 정리", status: "doing", task: "https://example.dooray.com/task/342", "task-ref": "P/342" },
        { id: "n", title: "칩 없음", status: "doing" },
      ],
    }),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "t")
  const heads = await ui.findAll({ type: "Box", key: "head" })
  const [withChip, noChip] = heads as Drawn[]
  const [chipLine, titleLine] = withChip.children as Drawn[]
  expect(withChip.props.flexDirection).toBe("column")
  const [mark, chipBox] = chipLine.children as Drawn[]
  expect(textOf(mark)).toBe("▶")
  expect(mark.props.flexShrink).toBe(0)
  const link = (chipBox.children as Drawn[])[0]
  expect(link.type).toBe("Link")
  expect(textOf(link)).toBe("[두레이 P/342]")
  expect(chipBox.props.flexShrink).toBe(0)
  expect(titleLine.props.paddingLeft).toBe(2)
  const button = (titleLine.children as Drawn[])[0]
  expect(button.type).toBe("Button")
  expect(textOf(button)).toBe("배포 #342 정리")
  // 칩이 없는 항목은 표시와 제목이 가로 한 줄이다
  expect(noChip.props.flexDirection).toBe("row")
  expect((noChip.children as Drawn[]).map((c) => c.props.key)).toEqual(["mark", "title-box"])
  await ui.unmount()
})

test("요청 항목은 하는 일부터 보이고, 보낸 저장소와 요청 번호는 뒤에 흐리게 둔다", async ($, on) => {
  await start(
    $,
    on,
    undefined,
    JSON.stringify({
      items: [
        { id: "req-fos-skills-46", title: "보드 단계 정리", status: "doing", "request-from": "private-repo", next: "1. PR 머지 (#670)" },
        { id: "req-fos-skills-43", title: "요청 R43: 등록 승인 방식 정정 (PrivateSkill)", status: "doing", next: "1. 구현" },
        { id: "req-other-7", title: "보낸 일", status: "wait", "request-to": "other" },
        { id: "req-fos-skills-8", title: "같은 저장소 일", status: "wait" },
        { id: "plain", title: "기능 단위 보드 항목", status: "doing", next: "1. 구현" },
      ],
    }),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "wait-open")
  const titles = await Promise.all(
    ["req-fos-skills-46", "req-fos-skills-43", "plain", "req-other-7", "req-fos-skills-8"].map(async (id) => spaced(textOf((await ui.find({ type: "Button", key: "check-" + id })) as Drawn))),
  )
  expect(titles).toEqual([
    "보드 단계 정리  [private-repo 요청] REQ46",
    "등록 승인 방식 정정  [PrivateSkill 요청] REQ43",
    "기능 단위 보드 항목",
    "보낸 일  [other 에 보낸 요청] REQ7",
    "같은 저장소 일  REQ8",
  ])
  const parts = (((await ui.find({ type: "Button", key: "check-req-fos-skills-46" })) as Drawn).children[0] as Drawn).children as Drawn[]
  const tag = parts.at(-1)!
  expect(textOf(parts[0])).toBe("보드 단계 정리")
  expect(spaced(textOf(tag))).toBe("[private-repo 요청] REQ46")
  expect(tag.props).toMatchObject({ dimColor: true, bold: false })
  await ui.unmount()
})

test("번호만 있는 흐린 칩, 주소만 있는 링크와 결정·완료 줄도 설정 이름을 쓴다", async ($, on) => {
  const board = JSON.stringify({
    items: [
      { id: "ref", title: "번호만", status: "wait", "task-ref": "PROJ-1" },
      { id: "url", title: "주소만", status: "wait", task: "https://example.dooray.com/task/1" },
      { id: "none", title: "둘 다 없음", status: "wait" },
      { id: "decide", title: "결정", status: "decide", "task-ref": "PROJ-2" },
      { id: "done", title: "끝", status: "done", "task-ref": "PROJ-3", task: "https://x/3" },
    ],
  })
  await start($, on, (argv) => (String(argv[2]).endsWith("/task-tool.ts") ? { exitCode: 0, stdout: '{"name":"Jira","error":null}', stderr: "" } : { exitCode: 1, stdout: "", stderr: "" }), board)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "wait-open")
  await openItems(ui, "ref", "url")
  await pressDrawn(ui, "done-open")
  await pressDrawn(ui, "decide-open")
  await openItems(ui, "done")
  const chip = await ui.find({ type: "Text", text: "[Jira PROJ-1]" })
  expect(chip?.props.dimColor).toBe(true)
  expect((await ui.find({ type: "Link", text: "[Jira]" }))?.props.href).toBe("https://example.dooray.com/task/1")
  expect(await ui.find({ type: "Text", text: "[Jira PROJ-2]" })).toBeTruthy()
  const done = await ui.find({ type: "Link", text: "[Jira PROJ-3]" })
  expect((done.children[0] as Drawn).props.dimColor).toBe(true)
  expect((done.children[0] as Drawn).props.strikethrough).toBeFalsy()
  await ui.unmount()
})

test("큐를 쓰는 저장소에서 열린 PR 아래에 머지 줄을 붙이고, 머지 큐 상자와 항목 줄의 큐 표시는 없다", async ($, on) => {
  const list = JSON.stringify([
    { number: 7, title: "대기", headRefName: "x", author: { login: "octocat" }, statusCheckRollup: [] },
    { number: 8, title: "두 번째", headRefName: "y", author: { login: "octocat" }, statusCheckRollup: [] },
    { number: 9, title: "차례", headRefName: "z", author: { login: "octocat" }, statusCheckRollup: [] },
    { number: 6, title: "기록 없음", headRefName: "w", author: { login: "octocat" }, statusCheckRollup: [] },
  ])
  const queue = JSON.stringify({
    enabled: true,
    running: true,
    error: null,
    prs: {
      9: { place: "turn", rank: 1, reason: "update-branch 뒤 체크 대기", at: "2026-10-22T01:02:00.000Z" },
      8: { place: "queued", rank: 2, reason: "#9 차례 대기", at: "2026-10-22T01:02:00.000Z" },
      7: { place: "out", rank: null, reason: "미해결 스레드 2", at: "2026-10-22T00:40:00.000Z" },
    },
  })
  const board = JSON.stringify({ items: [{ id: "q", title: "큐 항목", status: "doing", pr: 8, next: "1. 머지" }] })
  const calls = []
  await start(
    $,
    on,
    (argv) => {
      calls.push(argv)
      if (String(argv[2]).endsWith("/github.ts") && argv[3] === "prs") return { exitCode: 0, stdout: list, stderr: "" }
      if (argv[0] === "node" && String(argv[2]).endsWith("/work-board/bin/merge-queue.ts")) return { exitCode: 0, stdout: queue, stderr: "" }
      return { exitCode: 1, stdout: "", stderr: "없음" }
    },
    board,
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "fold-live-prs-rest")
  let row
  for (let i = 0; i < 50 && !row; i++) row = await ui.find({ type: "Box", key: "pr-9" })
  const lineOf = async (n) => {
    const pr = (await ui.find({ type: "Box", key: "pr-" + n })) as Drawn
    const line = (pr.children as Drawn[]).find((child) => child.props?.key === "merge-line")
    return line ? textOf(line) : null
  }
  expect(await lineOf(9)).toContain("머지 중 · update-branch 뒤 체크 대기")
  expect(await lineOf(9)).toMatch(/\d\d:\d\d 부터/)
  expect(await lineOf(8)).toContain("머지 큐 2 번째")
  expect(await lineOf(7)).toContain("대기: 미해결 대화 2")
  expect(await lineOf(6)).toBeNull()
  expect(await ui.find({ type: "Box", key: "live-queue" })).toBeFalsy()
  expect(await ui.find({ type: "Text", text: /#8 큐|큐 상태 모름/ })).toBeFalsy()
  // 머지 줄은 gh 를 부르지 않는다. PR 은 별도 주기로 orch 공유 캐시를 읽는다.
  expect(calls.filter((argv) => argv[0] === "gh")).toEqual([])
  expect(calls.filter((argv) => String(argv[2]).endsWith("/github.ts") && argv[3] === "prs").length).toBeGreaterThan(0)
  expect(calls.find((argv) => String(argv[2]).endsWith("merge-queue.ts"))).toEqual([
    "node",
    "--disable-warning=ExperimentalWarning",
    expect.stringContaining("merge-queue.ts"),
    "--repo",
    "/repo",
    "--prs",
    expect.any(String),
  ])
  await ui.unmount()
})

test("클라우드에서 도는 작업을 시작 시각, 세션 주소와 함께 보인다", async ($, on) => {
  const url = "https://claude.ai/code/session_TEST"
  const sessions = [{ id: "a", title: "오타 고치기", state: "running", startedAt: "2026-12-24T01:02:00.000Z", url, pr: null }]
  await start($, on, (argv) =>
    String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts") ? { exitCode: 0, stdout: JSON.stringify({ sessions, error: null }), stderr: "" } : { exitCode: 1, stdout: "", stderr: "없음" },
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "fold-live-clouds-rows")
  const found = await ui.find({ type: "Box", key: "live-clouds" })
  expect(textOf(found as Drawn)).toMatch(/클라우드 작업  도는 중 1  접기[^]*오타 고치기  ·  작업 중  ·  \d\d:\d\d 시작/)
  expect((await ui.find({ type: "Link", text: "오타 고치기" }))?.props.href).toBe(url)
  await ui.unmount()
})

test("클라우드에서 시작하기를 기다리는 작업만 있어도 상자에 제목과 이유를 보인다", async ($, on) => {
  const waits = [{ id: "w", title: "문서 고치기", reason: "동시 수가 찼다" }]
  await start($, on, (argv) =>
    String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts")
      ? { exitCode: 0, stdout: JSON.stringify({ sessions: [], waits, error: null }), stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "없음" },
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "fold-live-clouds-rows")
  const found = await ui.find({ type: "Box", key: "live-clouds" })
  expect(textOf(found as Drawn)).toMatch(/클라우드 작업  대기 1  접기[^]*문서 고치기  ·  시작 대기  ·  동시 수가 찼다/)
  await ui.unmount()
})

test("클라우드에서 도는 작업이 없으면 상자를 그리지 않는다", async ($, on) => {
  await start($, on, (argv) =>
    String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts") ? { exitCode: 0, stdout: JSON.stringify({ sessions: [], error: null }), stderr: "" } : { exitCode: 1, stdout: "", stderr: "없음" },
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "live-clouds" })).toBeFalsy()
  await ui.unmount()
})

for (const [phase, state, pr] of [
  ["작업 시작", "running", null],
  ["PR 열림", "pr-open", 42],
  ["작업 종료", null, null],
] as const) {
  test(`클라우드 ${phase} 상태에 맞춰 항목과 진행 중 수, 확인과 재개 요청문을 그린다`, async ($, on) => {
    const filled: string[] = []
    on("prompt.fill", (_, e) => {
      filled.push(e.text)
      return { isFilled: true }
    })
    const startedAt = "2026-12-24T01:02:00.000Z"
    const url = "https://example.test/session/board"
    const sessions = [
      { id: "legacy", title: "연결 정보 없는 작업", state: "running", startedAt },
      ...(state
        ? [
            { id: "impl", item: "doing", title: "클라우드 구현", state, startedAt, url, pr },
            { id: "verify", item: "old", title: "클라우드 검증", state: "running", startedAt },
            { id: "wait", item: "wait", title: "클라우드 문서", state: "running", startedAt },
          ]
        : []),
    ]
    const items = [
      { id: "doing", status: "doing", pr: "#9", worktree: "wt-doing", absorbed: ["old"], next: "1. 구현" },
      { id: "wait", status: "wait", worktree: "wt-wait", next: "1. [ask] 문구 확인\n2. [wait: 검수 회신] 배포" },
      { id: "other", status: "wait", next: "1. [wait: 검수 회신] 배포" },
    ]
    await start(
      $,
      on,
      (argv) =>
        String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts") ? { exitCode: 0, stdout: JSON.stringify({ sessions, error: null }), stderr: "" } : { exitCode: 1, stdout: "", stderr: "없음" },
      JSON.stringify({ items }),
    )
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    await pressDrawn(ui, "fold-live-clouds-rows")
    await pressDrawn(ui, "wait-open")
    await openItems(ui, "doing", "wait")
    if (state) await pressDrawn(ui, "fold-doing-cloud")
    expect(textOf((await ui.find({ type: "Box", key: "live-clouds" })) as Drawn)).toContain("연결 정보 없는 작업")
    const item = (await ui.find({ type: "Box", key: "item-doing" })) as Drawn
    const shown = textOf(item)
    expect(shown).not.toContain("연결 정보 없는 작업")
    expect(await ui.find({ type: "Text", text: state ? "진행 중  2" : "진행 중  1" })).toBeTruthy()
    expect(await ui.find({ type: "Text", text: /^검수 회신을 기다리는 항목 2개$/ })).toBeTruthy()
    expect(textOf((await ui.find({ type: "Box", key: "item-wait" })) as Drawn)).toContain("문구 확인")
    await ui.press({ key: "check-doing" })
    await ui.press({ key: "check-wait" })
    expect(filled[1]).toContain("대기 사유를 다시 확인")
    if (state) {
      expect(shown).toMatch(/☁ 클라우드 2개.*클라우드 구현.*\d\d:\d\d 시작/)
      expect(shown).toContain("클라우드 검증")
      expect(shown).toContain("기록 PR")
      expect(shown).not.toContain("worker 없음")
      expect((await ui.find({ type: "Link", text: "클라우드 구현" }))?.props.href).toBe(url)
      expect(filled[0]).toMatch(/- worker: .*클라우드 구현.*클라우드 검증/)
      // 창에서는 접은 세션 주소가 복사하는 요청문에는 그대로 남는다
      expect(filled[0]).toContain(url)
      expect(filled[1]).toMatch(/- worker: .*클라우드 문서/)
      if (pr) {
        expect(shown.indexOf("[PR #42]")).toBeGreaterThan(-1)
        expect(shown.indexOf("[PR #42]")).toBeLessThan(shown.indexOf("[PR #9]"))
        expect(filled[0]).toContain("- PR: #42 / 기록 PR #9")
      }
    } else {
      expect(shown).not.toContain("☁")
      expect(shown).toContain("worker 없음")
    }
    await ui.unmount()
  })
}

for (const [kind, view, expected] of [
  ["조회 실패", null, "확인하지 못함"],
  ["기록 오류", { sessions: [], error: "기록 오류" }, "확인하지 못함"],
  ["항목 id 가 없는 옛 조회", { sessions: [{ id: "legacy", state: "running" }], error: null }, "확인하지 못함"],
  ["빈 목록", { sessions: [], error: null }, "없음"],
] as const) {
  test(`로컬 worker 가 없을 때 클라우드 ${kind} 결과에 맞게 요청문에 적는다`, async ($, on) => {
    const filled: string[] = []
    on("prompt.fill", (_, e) => {
      filled.push(e.text)
      return { isFilled: true }
    })
    const ok = (value) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" })
    await start($, on, (argv) => {
      if (String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts")) return view ? ok(view) : { exitCode: 1, stdout: "", stderr: "없음" }
      return liveWorkers(argv)
    })
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    let updated
    for (let i = 0; i < 50 && !updated; i++) updated = await ui.find({ type: "Box", key: "live-workers" })
    expect(updated).toBeTruthy()
    await pressDrawn(ui, "wait-open")
    for (const key of ["check-a", "check-c"]) await ui.press({ key })
    expect(filled).toHaveLength(2)
    for (const prompt of filled) expect(prompt).toContain("- worker: " + expected)
    await ui.unmount()
  })
}

for (const [where, repoFields, paths] of [
  ["항목의 저장소", { "feature-repo": "/other-repo" }, ["/other-repo"]],
  [
    "두 저장소의 PR 줄",
    {
      "pr-rows": ["/repo", "/teams/one/api", "/teams/two/api"].map((repo, i) => ({
        id: "r" + i,
        number: i + 1,
        name: "작업 " + i,
        status: "계획 전",
        requirements: [],
        after: [],
        prs: [{ repo, number: 42 }],
      })),
    },
    ["/teams/one/api", "/teams/two/api"],
  ],
] as const) {
  test(`${where}에 기록된 PR 번호가 클라우드가 연 번호와 같아도 저장소를 구별한다`, async ($, on) => {
    const sessions = [{ id: "impl", item: "a", title: "클라우드 구현", state: "pr-open", pr: 42 }]
    const items = [{ id: "a", status: "doing", pr: 42, ...repoFields, next: "1. 구현" }]
    const filled: string[] = []
    on("prompt.fill", (_, e) => {
      filled.push(e.text)
      return { isFilled: true }
    })
    await start(
      $,
      on,
      (argv) => {
        if (String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts")) return { exitCode: 0, stdout: JSON.stringify({ sessions }), stderr: "" }
        if (String(argv[2]).endsWith("/github.ts") && argv[3] === "url") return { exitCode: 0, stdout: "https://github.com/o/r\n", stderr: "" }
        return { exitCode: 1, stdout: "", stderr: "없음" }
      },
      JSON.stringify({ items }),
    )
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    await openItems(ui, "a")
    let opened
    for (let i = 0; i < 50 && !opened; i++) opened = await ui.find({ type: "Link", text: "[PR #42]" })
    expect(opened?.props.href).toBe("https://github.com/o/r/pull/42")
    const shown = textOf((await ui.find({ type: "Box", key: "item-a" })) as Drawn)
    expect(shown).toContain("[PR #42]  ·  기록 PR ")
    for (const repo of paths) expect(shown).toContain("[PR #42 " + repo + "]")
    await ui.press({ key: "check-a" })
    expect(filled[0]).toContain("- PR: #42 / 기록 PR " + paths.map((repo) => "#42 (" + repo + ")").join(", "))
    await ui.unmount()
  })
}

test("흡수한 항목과 같은 id 가 다시 생기면 클라우드 작업을 새 항목에만 표시한다", async ($, on) => {
  const sessions = [{ id: "impl", item: "old", title: "새 항목 작업", state: "running" }]
  const items = [
    { id: "combined", status: "wait", absorbed: ["old"], next: "1. 답 대기" },
    { id: "old", status: "wait", next: "1. 구현" },
  ]
  await start(
    $,
    on,
    (argv) => (String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts") ? { exitCode: 0, stdout: JSON.stringify({ sessions }), stderr: "" } : { exitCode: 1, stdout: "", stderr: "없음" }),
    JSON.stringify({ items }),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "wait-open")
  await openItems(ui, "old", "combined")
  await pressDrawn(ui, "fold-old-cloud")
  expect(textOf((await ui.find({ type: "Box", key: "section-doing" })) as Drawn)).toContain("새 항목 작업")
  expect(textOf((await ui.find({ type: "Box", key: "section-wait" })) as Drawn)).toContain("combined")
  expect(textOf((await ui.find({ type: "Box", key: "item-combined" })) as Drawn)).not.toContain("새 항목 작업")
  await ui.unmount()
})

for (const [name, queue] of [
  ["큐를 쓰지 않는 저장소", JSON.stringify({ enabled: false, running: false, prs: {}, error: null })],
  ["머지 줄 출력을 읽지 못했을 때", null],
]) {
  test(name + "는 열린 PR 상자에 큐에 관한 말이 없다", async ($, on) => {
    const list = JSON.stringify([{ number: 7, title: "하나", headRefName: "x", author: { login: "octocat" }, statusCheckRollup: [] }])
    await start($, on, (argv) => {
      if (String(argv[2]).endsWith("/github.ts") && argv[3] === "prs") return { exitCode: 0, stdout: list, stderr: "" }
      if (queue && argv[0] === "node" && String(argv[2]).endsWith("/work-board/bin/merge-queue.ts")) return { exitCode: 0, stdout: queue, stderr: "" }
      return { exitCode: 1, stdout: "", stderr: "없음" }
    })
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    await pressDrawn(ui, "fold-live-prs-rest")
    let pr
    for (let i = 0; i < 50 && !pr; i++) pr = await ui.find({ type: "Box", key: "pr-7" })
    expect((pr as Drawn).children as Drawn[]).toHaveLength(2)
    expect(textOf((await ui.find({ type: "Box", key: "live-prs" })) as Drawn)).not.toMatch(/큐|대기:|머지 중/)
    await ui.unmount()
  })
}

// worker 줄 그리기: 작업 중 둘(구현, 리뷰), 끝남 둘, 끊김 하나인 항목과 그 worker 를 Orca 가 낸다
const row = (extra = {}) => ({ role: "impl", worktree: "wa", branch: "feat/a", dispatch: "d1", pr: null, status: "working", at: "2026-11-13T01:00:00Z", endedAt: null, ...extra })
const ROWS = [
  row(),
  row({ role: "review", worktree: "wr", dispatch: "d2", pr: 7, at: "2026-11-13T02:00:00Z" }),
  row({ role: "follow", worktree: "wf", dispatch: "d3", status: "done", at: "2026-11-13T03:00:00Z", endedAt: "2026-11-13T03:30:00Z" }),
  row({ role: "review", worktree: "wg", dispatch: "d4", status: "done", pr: 7, at: "2026-11-13T04:00:00Z", endedAt: "2026-11-13T04:30:00Z" }),
  row({ role: "verify", worktree: "wl", dispatch: "d5", status: "lost", pr: 7, at: "2026-11-13T05:00:00Z", endedAt: "2026-11-13T05:10:00Z" }),
]
const WORKER_BOARD = (items) => JSON.stringify({ updatedAt: "2026-10-22T10:00:00+09:00", items })

const liveWorkers = (argv) => ({
  exitCode: 0,
  stderr: "",
  stdout: JSON.stringify({
    result: argv.includes("run-current")
      ? { run: { id: "r" } }
      : argv.includes("worker-list")
        ? {
            workers: [
              { dispatchId: "d1", dispatchStatus: "dispatched", workerState: "ready", resource: { worktreeId: "repo::wa" } },
              { dispatchId: "d2", dispatchStatus: "dispatched", workerState: "busy", resource: { worktreeId: "repo::wr" } },
            ],
          }
        : { messages: [] },
  }),
})

const texts = async (ui, id) => ((await ui.find({ type: "Box", key: "item-" + id })).children as Drawn[]).map((child) => child.props.key + ":" + textOf(child))

test("펼친 항목은 작업 중 worker 를 한 줄씩, 끊김을 빨간 ⚠ 줄로, 끝난 worker 를 개수 한 줄로 그린다", async ($, on) => {
  await start($, on, liveWorkers, WORKER_BOARD([{ id: "a", title: "w", status: "doing", worktree: "wa", details: [{ text: "1. 구현", done: false }], workers: ROWS }]))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  const got = (await texts(ui, "a")).filter((line) => line.startsWith("w"))
  expect(got).toEqual(["w-0:⚙ 구현 wa", "w-1:⚙ 리뷰 wr  PR #7  busy", "wl-0:⚠ 끊김 검증 wl"])
  expect(await ui.find({ type: "Button", text: /종료한.담당.1개/ })).toBeTruthy()
  expect(await ui.find({ type: "Button", text: /후속.이력.1개/ })).toBeTruthy()
  const lost = (await ui.find({ type: "Box", key: "item-a" })).children.find((child) => child.props.key === "wl-0") as Drawn
  expect((lost.children[0] as Drawn).props.color).toBe("red")
  expect(await ui.find({ type: "Text", text: /worker 없음/ })).toBeUndefined()
  await ui.unmount()
})

test("리뷰 줄만 작업 중인 항목에는 「worker 없음」 이 없고, 작업 중 줄이 없으면 그린다", async ($, on) => {
  const items = [
    {
      id: "r",
      title: "리뷰만",
      status: "doing",
      worktree: "wa",
      details: [{ text: "1. 구현", done: false }],
      workers: [row({ status: "done", endedAt: "2026-11-13T02:00:00Z" }), row({ role: "review", worktree: "wr", dispatch: "d2", pr: 7, at: "2026-11-13T02:00:00Z" })],
    },
    {
      id: "n",
      title: "없음",
      status: "doing",
      worktree: "wn",
      details: [{ text: "1. 구현", done: false }],
      workers: [row({ worktree: "wn", dispatch: "dn", status: "done", endedAt: "2026-11-13T02:00:00Z" })],
    },
  ]
  await start($, on, liveWorkers, WORKER_BOARD(items))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "r", "n")
  expect((await texts(ui, "r")).some((line) => /worker 없음/.test(line))).toBe(false)
  expect((await texts(ui, "r")).some((line) => /⚙ 리뷰 wr/.test(line))).toBe(true)
  expect((await texts(ui, "n")).some((line) => /worker 없음 \(wn\)/.test(line))).toBe(true)
  expect((await texts(ui, "n")).some((line) => /종료한.담당.1개/.test(line))).toBe(true)
  await ui.unmount()
})

test("완료 항목은 작업 중 줄만 그리고 끝난 줄과 끊김 줄은 그리지 않는다(완료 칸은 펼쳐야 보인다)", async ($, on) => {
  const done = {
    id: "x",
    title: "끝",
    status: "done",
    details: [{ text: "1. 구현", done: true }],
    workers: [
      row({ status: "done", endedAt: "2026-11-13T02:00:00Z" }),
      row({ role: "review", worktree: "wr", dispatch: "d2", pr: 7, at: "2026-11-13T02:00:00Z" }),
      row({ role: "verify", worktree: "wl", dispatch: "d5", status: "lost", at: "2026-11-13T03:00:00Z" }),
    ],
  }
  await start($, on, liveWorkers, WORKER_BOARD([done]))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "done-open")
  expect((await texts(ui, "x")).some((line) => line.startsWith("w"))).toBe(false)
  await openItems(ui, "x")
  const got = (await texts(ui, "x")).filter((line) => line.startsWith("w"))
  expect(got).toEqual(["w-0:⚙ 리뷰 wr  PR #7  busy"])
  await ui.unmount()
})

// 실시간 조회가 끝난 뒤에 칸을 본다.
// worker 목록을 읽기 전에는 「worker 없음」 에 경과 시간을 붙이지 않는다. 경과 시간이 보이면 목록 결과가 반영된 뒤다.
// 질문은 살아 있는 worker 가 없으면 걸러져, 빈 목록의 신호로 쓸 수 없다.
const liveResult = (argv, workers) => ({
  exitCode: 0,
  stderr: "",
  stdout: JSON.stringify({
    result: argv.includes("run-current")
      ? { run: { id: "r" } }
      : argv.includes("check")
        ? { messages: [{ id: "q", type: "question", run_id: "r", to_handle: "run:r", from_handle: "dispatch:d", body: "결정: 검사 범위를 정해 주세요" }] }
        : argv.includes("inbox")
          ? { messages: [] }
          : argv.includes("worker-list")
            ? { workers }
            : { messages: [] },
  }),
})

test("일하는 worker 가 없으면 worker 칸과 빈 안내를 그리지 않는다", async ($, on) => {
  const board = JSON.stringify({
    updatedAt: "2026-10-22T10:00:00+09:00",
    items: [
      {
        id: "a",
        title: "맡은 worker 없는 항목",
        status: "doing",
        worktree: "idle-wt",
        stepAt: "2026-10-22T08:00:00+09:00",
        details: [{ text: "1. 구현", done: false }],
      },
    ],
  })
  await start($, on, (argv) => liveResult(argv, []), board)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  let idle
  for (let i = 0; i < 50 && !idle; i++) idle = await ui.find({ type: "Text", text: /⚙ worker 없음 · .+ \(idle-wt\)/ })
  expect(idle).toBeTruthy()
  expect(await ui.find({ type: "Box", key: "live-workers" })).toBeUndefined()
  expect(await ui.find({ type: "Text", text: /일하는 worker 가 없어요/ })).toBeUndefined()
  await ui.unmount()
})

test("모든 worker 가 항목에 붙으면 worker 칸과 붙은 안내를 그리지 않는다", async ($, on) => {
  await start(
    $,
    on,
    (argv) => liveResult(argv, [{ dispatchId: "d1", dispatchStatus: "dispatched", workerState: "ready", resource: { worktreeId: "repo::attached" } }]),
    WORKER_BOARD([{ id: "a", title: "붙은 항목", status: "doing", worktree: "attached", details: [{ text: "1. 구현", done: false }] }]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  expect(await ui.find({ type: "Text", text: /⚙ worker attached/ })).toBeTruthy()
  expect(await ui.find({ type: "Box", key: "live-workers" })).toBeUndefined()
  expect(await ui.find({ type: "Text", text: /모든 worker 가 항목에 붙어 있어요/ })).toBeUndefined()
  await ui.unmount()
})

test("항목에 붙지 않은 worker 만 항목에 안 붙은 worker N 칸에 그린다", async ($, on) => {
  await start(
    $,
    on,
    (argv) =>
      liveResult(argv, [
        { dispatchId: "d1", dispatchStatus: "dispatched", workerState: "ready", resource: { worktreeId: "repo::attached" } },
        { dispatchId: "d2", dispatchStatus: "dispatched", workerState: "busy", resource: { worktreeId: "repo::loose-wt" } },
      ]),
    WORKER_BOARD([{ id: "a", title: "붙은 항목", status: "doing", worktree: "attached", details: [{ text: "1. 구현", done: false }] }]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  expect(await shownText(ui, "live-workers")).toBe("항목에 안 붙은 worker  1")
  await ui.press({ key: "fold-live-workers-rows" })
  const box = (await ui.find({ type: "Box", key: "live-workers" })) as Drawn
  expect(textOf(box)).toContain("▶ loose-wt  busy")
  expect(textOf(box)).not.toContain("attached")
  expect(await ui.find({ type: "Text", text: /⚙ worker attached/ })).toBeTruthy()
  await ui.unmount()
})

test("worker 목록을 읽지 못하면 오류 칸을 그대로 보이고 빈 안내는 없다", async ($, on) => {
  await start(
    $,
    on,
    (argv) => {
      if (argv.includes("run-current")) return { exitCode: 0, stderr: "", stdout: JSON.stringify({ result: { run: { id: "r" } } }) }
      if (argv.includes("worker-list")) return { exitCode: 1, stderr: "offline", stdout: "" }
      return { exitCode: 1, stdout: "", stderr: "없음" }
    },
    JSON.stringify({ updatedAt: "2026-10-22T10:00:00+09:00", items: [] }),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /^worker  -$/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /작업자 목록을 읽지 못해/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /일하는 worker 가 없어요|모든 worker 가 항목에 붙어 있어요/ })).toBeUndefined()
  await ui.unmount()
})

test("workers 칸이 없는 옛 항목은 지금 그림과 같고 worker 가 없으면 「worker 없음」 을 그린다", async ($, on) => {
  await start(
    $,
    on,
    liveWorkers,
    WORKER_BOARD([
      { id: "o", title: "옛", status: "doing", worktree: "wa", details: [{ text: "1. 구현", done: false }] },
      { id: "p", title: "옛 없음", status: "doing", worktree: "wp", details: [{ text: "1. 구현", done: false }] },
    ]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "o", "p")
  expect(await texts(ui, "o")).toContain("w:⚙ worker wa")
  expect(await texts(ui, "p")).toContain("w:⚙ worker 없음 (wp)")
  await ui.unmount()
})

// 접힌 보기의 요약 줄(「끝낸 단계 n개」, 「남은 단계 n개」, 「✓ 끝난 worker N」)은 항목별로 펼치고 접는 버튼이다 (board-summary-toggle)
const FOLD_ROWS = [
  row(),
  row({ role: "follow", worktree: "wf", dispatch: "d3", status: "done", at: "2026-11-13T03:00:00Z", endedAt: "2026-11-13T03:30:00Z" }),
  row({ role: "review", worktree: "wg", dispatch: "d4", status: "done", pr: 7, at: "2026-11-13T04:00:00Z", endedAt: "2026-11-13T04:30:00Z" }),
]
const FOLD_STEPS = [
  { text: "1. 구현", done: true },
  { text: "2. 설계", done: true },
  { text: "3. 리뷰", done: false },
  { text: "4. 머지", done: false },
  { text: "5. 배포", done: false },
  { text: "참고: 메모", done: false },
]

const FOLD_BOARD = () =>
  WORKER_BOARD([
    { id: "a", title: "첫째", status: "doing", worktree: "wa", details: FOLD_STEPS, workers: FOLD_ROWS },
    { id: "b", title: "둘째", status: "doing", worktree: "wa", details: FOLD_STEPS, workers: FOLD_ROWS },
    { id: "w", title: "대기", status: "wait", details: FOLD_STEPS },
  ])

const folds = async (ui) => (await ui.findAll({ type: "Button" })).map((b) => String(b.props.key)).filter((k) => k.startsWith("fold-") && !k.startsWith("fold-live-") && !k.endsWith("-detail"))
const foldTexts = async (ui, id) => (await texts(ui, id)).filter((line) => /^(f[dt]-|steps:|wd)/.test(line))

test("요약 줄은 버튼이고 누른 항목의 그 목록만 펼쳐진다 (REQ1, REQ6, REQ7)", async ($, on) => {
  await start($, on, liveWorkers, FOLD_BOARD())
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await pressDrawn(ui, "wait-open")
  await openItems(ui, "a", "b", "w")
  expect((await folds(ui)).sort()).toEqual([
    "fold-a-done",
    "fold-a-follow",
    "fold-a-todo",
    "fold-a-workers",
    "fold-b-done",
    "fold-b-follow",
    "fold-b-todo",
    "fold-b-workers",
    "fold-w-done",
    "fold-w-todo",
  ])
  const closed = await foldTexts(ui, "a")
  expect(closed).toEqual(["steps:▶3. 리뷰"])
  await ui.press({ key: "fold-a-todo" })
  expect(await foldTexts(ui, "a")).toEqual(["steps:▶3. 리뷰", "ft-0:·4. 머지", "ft-1:·5. 배포"])
  expect(await ui.find({ type: "Text", text: /참고: 메모/ })).toBeTruthy()
  expect((await texts(ui, "b")).some((line) => /참고/.test(line))).toBe(false)
  expect(await foldTexts(ui, "b")).toEqual(closed)
  expect(await foldTexts(ui, "w")).toEqual(closed)
  await ui.press({ key: "fold-a-done" })
  const got = await foldTexts(ui, "a")
  expect(got.map((line) => line.split(":")[0])).toEqual(["steps", "ft-0", "ft-1", "fd-0", "fd-1"])
  const first = stepParts(await ui.find({ type: "Box", key: "fd-0" }))
  expect([first.markText, first.bodyText]).toEqual(["✓", "1. 구현"])
  expect(first.body.props).toMatchObject({ strikethrough: true, dimColor: true })
  await ui.unmount()
})

test("펼친 버튼을 다시 누르면 접히고, 펼친 글에 「접기」 가 보인다 (REQ2)", async ($, on) => {
  await start($, on, liveWorkers, FOLD_BOARD())
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  const label = async (key) => textOf((await ui.find({ type: "Button", key })) as Drawn)
  expect(await label("fold-a-done")).toBe("끝낸\u00a0단계\u00a02개\u00a0펼치기")
  await ui.press({ key: "fold-a-done" })
  expect(await label("fold-a-done")).toBe("끝낸\u00a0단계\u00a02개\u00a0접기")
  await ui.press({ key: "fold-a-done" })
  expect(await label("fold-a-done")).toBe("끝낸\u00a0단계\u00a02개\u00a0펼치기")
  expect((await foldTexts(ui, "a")).map((line) => line.split(":")[0])).toEqual(["steps"])
  await ui.unmount()
})

test("끝난 worker 를 펼치면 끝난 줄만 버튼 아래에 생기고 작업 중과 끊김 줄 자리는 그대로다 (REQ8)", async ($, on) => {
  const lost = row({ role: "verify", worktree: "wl", dispatch: "d5", status: "lost", pr: 7, at: "2026-11-13T05:00:00Z", endedAt: "2026-11-13T05:10:00Z" })
  await start($, on, liveWorkers, WORKER_BOARD([{ id: "a", title: "w", status: "doing", worktree: "wa", details: FOLD_STEPS, workers: [...FOLD_ROWS, lost] }]))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  const before = (await texts(ui, "a")).filter((line) => line.startsWith("w"))
  expect(before).toEqual(["w-0:⚙ 구현 wa", "wl-0:⚠ 끊김 검증 wl"])
  await ui.press({ key: "fold-a-workers" })
  expect((await texts(ui, "a")).filter((line) => line.startsWith("w"))).toEqual(before)
  expect(await ui.find({ type: "Text", text: /리뷰.*wg.*#7/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /후속.*wf/ })).toBeUndefined()
  await ui.press({ key: "fold-a-follow" })
  expect(await ui.find({ type: "Text", text: /후속.*wf/ })).toBeTruthy()
  await ui.press({ key: "fold-a-workers" })
  expect((await texts(ui, "a")).filter((line) => line.startsWith("w"))).toEqual(before)
  await ui.unmount()
})

test("줄이 없는 요약은 버튼이 아니고, 단계가 없는 항목에는 버튼이 없다 (REQ7)", async ($, on) => {
  await start(
    $,
    on,
    liveWorkers,
    WORKER_BOARD([
      { id: "p", title: "진행률만", status: "doing", progress: "7/10", next: "메모만" },
      { id: "n", title: "없음", status: "doing" },
    ]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "p")
  expect(await folds(ui)).toEqual([])
  expect(await ui.find({ type: "Button", key: "fold-n-detail" })).toBeUndefined()
  // 요약 수는 progress 값에서 나므로 글은 그대로 보인다
  expect(await ui.find({ type: "Text", text: /끝낸.단계.7개/ })).toBeTruthy()
  await ui.unmount()
})

test("지금 단계가 없으면 끝낸 단계 수가 다른 줄의 표시와 같은 열에서 시작하며, 눌러 펼칠 수 있다", async ($, on) => {
  await start(
    $,
    on,
    liveWorkers,
    WORKER_BOARD([
      {
        id: "a",
        title: "끝난 단계만",
        status: "doing",
        details: [
          { text: "1. 구현", done: true },
          { text: "2. 설계", done: true },
        ],
      },
    ]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  const steps = await ui.find({ type: "Box", key: "fold-a-done-indent" })
  expect(steps.props.paddingLeft).toBe(2)
  expect(spaced(textOf(steps as Drawn))).toBe("끝낸 단계 2개 펼치기")
  await ui.press({ key: "fold-a-done" })
  expect((await foldTexts(ui, "a")).map((line) => line.split(":")[0])).toEqual(["fd-0", "fd-1"])
  // 펼친 줄의 ✓ 도 같은 여백에서 시작한다
  expect((await ui.find({ type: "Box", key: "fd-0" })).props.paddingLeft).toBe(2)
  await ui.unmount()
})

test("완료 항목과 결정 항목에는 요약 버튼이 없고, 완료 칸을 펼쳐도 그렇다", async ($, on) => {
  await start(
    $,
    on,
    liveWorkers,
    WORKER_BOARD([
      { id: "d", title: "끝", status: "done", details: [{ text: "1. 구현", done: true }] },
      { id: "q", title: "결정", status: "decide", details: FOLD_STEPS, workers: FOLD_ROWS },
    ]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await folds(ui)).toEqual([])
  expect(await ui.find({ type: "Box", key: "item-q" })).toBeUndefined()
  await pressDrawn(ui, "decide-open")
  expect(textOf((await ui.find({ type: "Box", key: "item-q" })) as Drawn)).toContain("3. 리뷰")
  expect(await folds(ui)).toEqual([])
  await pressDrawn(ui, "done-open")
  expect(await folds(ui)).toEqual([])
  await ui.unmount()
})

test("단계를 순서와 다르게 끝내도 현재 단계를 앞에 두고 목록 안에서는 원래 순서를 지킨다 (REQ6)", async ($, on) => {
  await start(
    $,
    on,
    liveWorkers,
    WORKER_BOARD([
      {
        id: "a",
        title: "첫째",
        status: "doing",
        details: [
          { text: "1. 구현", done: true },
          { text: "2. 리뷰", done: false },
          { text: "3. 머지", done: true },
          { text: "4. 배포", done: false },
        ],
      },
    ]),
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  await ui.press({ key: "fold-a-done" })
  await ui.press({ key: "fold-a-todo" })
  const got = (await foldTexts(ui, "a")).map((line) => line.split(":")[0])
  expect(got).toEqual(["steps", "ft-0", "fd-0", "fd-1"])
  const third = stepParts(await ui.find({ type: "Box", key: "fd-1" }))
  expect([third.markText, third.bodyText]).toEqual(["✓", "3. 머지"])
  const last = stepParts(await ui.find({ type: "Box", key: "ft-0" }))
  expect([last.markText, last.bodyText]).toEqual(["·", "4. 배포"])
  expect(last.body.props ?? {}).toEqual({})
  await ui.unmount()
})

test("목록이 비어 버튼이 사라지면 펼침 상태를 버려 다시 생겨도 접힌 채 나온다 (REQ3)", async ($, on) => {
  const step = (n, done) => ({ text: n + ". 단계", done })
  let details = [step(1, true), step(2, false), step(3, false)]
  await start($, on, liveWorkers, () => WORKER_BOARD([{ id: "a", title: "첫째", status: "doing", details }]))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a")
  const reload = () => $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
  await ui.press({ key: "fold-a-todo" })
  expect((await foldTexts(ui, "a")).map((line) => line.split(":")[0])).toEqual(["steps", "ft-0"])
  // 남은 단계를 모두 끝내면 남은 단계 버튼이 사라진다
  details = [step(1, true), step(2, true), step(3, true)]
  await reload()
  expect(await ui.find({ type: "Button", key: "fold-a-todo" })).toBeUndefined()
  // 새 단계가 생겨도 접힌 채 나온다
  details = [step(1, true), step(2, true), step(3, true), step(4, false), step(5, false)]
  await reload()
  expect(await ui.find({ type: "Button", key: "fold-a-todo" })).toBeTruthy()
  expect((await foldTexts(ui, "a")).map((line) => line.split(":")[0])).toEqual(["steps"])
  await ui.unmount()
})

test("/board 를 새로 열면 펼쳐 둔 요약이 모두 접혀 있다 (REQ3)", async ($, on) => {
  await start($, on, liveWorkers, FOLD_BOARD())
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a", "b")
  await ui.press({ key: "fold-a-todo" })
  await ui.press({ key: "fold-b-workers" })
  expect((await foldTexts(ui, "a")).length).toBe(3)
  await $.command.run({ command: "board" })
  expect((await ui.findAll({ type: "Box", key: "steps" })).length).toBe(0)
  await openItems(ui, "a", "b")
  expect((await foldTexts(ui, "a")).map((line) => line.split(":")[0])).toEqual(["steps"])
  expect((await foldTexts(ui, "b")).map((line) => line.split(":")[0])).toEqual(["steps"])
  await ui.unmount()
})

// 클라우드 작업은 항목 아래 한 줄과 상자 제목 줄로 접고, 사람이 볼 작업만 접힌 채 보인다 (board-summary-toggle)
const SESSION_URL = "https://claude.ai/code/session_"
const cloudJob = (id: string, item: string, state = "running", pr: number | null = null) => ({ id, item, title: id + " 작업", state, pr, url: SESSION_URL + id })
const CLOUD_BOARD = JSON.stringify({
  items: [
    { id: "a", title: "첫째", status: "doing", next: "1. 구현" },
    { id: "b", title: "둘째", status: "doing", next: "1. 구현" },
  ],
})

// view 는 cloud-sessions.ts 의 출력이다. 부를 때마다 새로 읽어 테스트가 중간에 바꿀 수 있다
const cloudRun =
  (view: () => object, prs: object[] = []) =>
  (argv: string[]) => {
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" })
    if (String(argv[2]).endsWith("/work-board/bin/cloud-sessions.ts")) return ok(JSON.stringify(view()))
    if (String(argv[2]).endsWith("/github.ts") && argv[3] === "prs") return ok(JSON.stringify(prs))
    if (String(argv[2]).endsWith("/github.ts") && argv[3] === "url") return ok("https://github.com/o/r\n")
    return { exitCode: 1, stdout: "", stderr: "없음" }
  }

const sessionLinks = async (ui) => (await ui.findAll({ type: "Link" })).map((link) => String(link.props.href)).filter((href) => href.startsWith(SESSION_URL))
const shownText = async (ui, key: string) => textOf((await ui.find({ type: "Box", key })) as Drawn)

const until = async (done: () => Promise<boolean>) => {
  const limit = Date.now() + 3000
  while (!(await done()) && Date.now() < limit) await new Promise((next) => setTimeout(next, 50))
}

const FOLD_CLOUDS = [cloudJob("a1", "a"), cloudJob("a2", "a", "pr-open", 41), { ...cloudJob("a3", "a", "pr-open", 43), url: null }, cloudJob("b1", "b")]
const FOLD_VIEW = () => ({ sessions: FOLD_CLOUDS, waits: [{ id: "w", title: "기다리는 작업", reason: "동시 수가 찼다" }] })

test("클라우드 작업은 처음에 접혀 있어 항목 아래 한 줄과 상자 제목의 수만 보인다", async ($, on) => {
  await start($, on, cloudRun(FOLD_VIEW), CLOUD_BOARD)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a", "b")
  await until(async () => Boolean(await ui.find({ type: "Button", key: "fold-a-cloud" })))
  expect(textOf((await ui.find({ type: "Button", key: "fold-a-cloud" })) as Drawn)).toBe("☁ 클라우드 3개  ·  PR 열림 2")
  expect(textOf((await ui.find({ type: "Button", key: "fold-b-cloud" })) as Drawn)).toBe("☁ 클라우드 1개")
  expect(await shownText(ui, "item-a")).not.toContain("a1 작업")
  expect(await shownText(ui, "live-clouds")).toBe("클라우드 작업  도는 중 4  ·  대기 1")
  expect(await sessionLinks(ui)).toEqual([])
  await ui.unmount()
})

test("누른 항목의 클라우드 작업만 펼쳐지고 다시 누르면 접힌다", async ($, on) => {
  await start($, on, cloudRun(FOLD_VIEW), CLOUD_BOARD)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await openItems(ui, "a", "b")
  await pressDrawn(ui, "fold-a-cloud")
  expect(textOf((await ui.find({ type: "Button", key: "fold-a-cloud" })) as Drawn)).toBe("☁ 클라우드 3개  ·  PR 열림 2 접기")
  // 주소는 따로 줄을 두지 않고 제목에, PR 링크는 번호에 건다
  expect((await ui.find({ type: "Link", text: "a1 작업" }))?.props.href).toBe(SESSION_URL + "a1")
  expect((await ui.find({ type: "Link", text: "[PR #41]" }))?.props.href).toBe("https://github.com/o/r/pull/41")
  expect(await sessionLinks(ui)).toEqual([SESSION_URL + "a1", SESSION_URL + "a2"])
  expect(await shownText(ui, "item-a")).not.toContain(SESSION_URL)
  expect(await shownText(ui, "item-a")).toContain("a3 작업")
  expect(await shownText(ui, "item-b")).not.toContain("b1 작업")
  expect(await shownText(ui, "live-clouds")).not.toContain("작업 중")

  await ui.press({ key: "fold-a-cloud" })
  expect(await shownText(ui, "item-a")).not.toContain("a1 작업")
  expect(await sessionLinks(ui)).toEqual([])

  // 상자를 펼치면 도는 작업 전부와 기다리는 작업이 보이고 항목은 접힌 채다
  await ui.press({ key: "fold-live-clouds-rows" })
  const box = await shownText(ui, "live-clouds")
  for (const text of ["클라우드 작업  도는 중 4  ·  대기 1  접기", "a1 작업", "b1 작업", "기다리는 작업  ·  시작 대기", "웹 목록에서 orch-a3 를 찾아요"]) expect(box).toContain(text)
  expect(await shownText(ui, "item-a")).not.toContain("a1 작업")
  await ui.press({ key: "fold-live-clouds-rows" })
  expect(await shownText(ui, "live-clouds")).toBe("클라우드 작업  도는 중 4  ·  대기 1")
  await ui.unmount()
})

test("기한이 지났거나 되돌리는 중인 클라우드 작업은 접힌 제목에 수로만 세고 펼치면 상태가 보인다", async ($, on) => {
  const sessions = [cloudJob("late", "a", "overdue"), cloudJob("back", "a", "ended"), cloudJob("fine", "a")]
  await start(
    $,
    on,
    cloudRun(() => ({ sessions })),
    CLOUD_BOARD,
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await until(async () => Boolean(await ui.find({ type: "Box", key: "live-clouds" })))
  expect(await shownText(ui, "live-clouds")).toBe("클라우드 작업  도는 중 2  ·  코디네이터가 처리 중 2")
  expect(await ui.find({ type: "Text", text: /late 작업/ })).toBeUndefined()
  expect(await shownText(ui, "item-a")).not.toContain("late 작업")
  await ui.press({ key: "fold-live-clouds-rows" })
  const shown = await shownText(ui, "live-clouds")
  expect(shown).toMatch(/late 작업  ·  기한 지남/)
  expect(shown).toMatch(/back 작업  ·  시작하지 못해 되돌리는 중/)
  // 막히지 않은 작업에는 빨간색을 쓰지 않는다
  expect(redTexts((await ui.find({ type: "Box", key: "live-clouds" })) as Drawn)).toEqual([])
  await ui.press({ key: "fold-live-clouds-rows" })
  // 세션 링크는 펼친 줄에만 건다
  expect(await sessionLinks(ui)).toEqual([])
  await ui.unmount()
})

test("클라우드 기록을 읽지 못한 이유는 접혀 있어도 보인다", async ($, on) => {
  await start(
    $,
    on,
    cloudRun(() => ({ sessions: [], waits: [{ id: "w", title: "기다리는 작업" }], error: "기록을 읽지 못했다" })),
    CLOUD_BOARD,
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await until(async () => Boolean(await ui.find({ type: "Box", key: "live-clouds" })))
  expect(await shownText(ui, "live-clouds")).toBe("클라우드 작업  -읽지 못했어요: 기록을 읽지 못했다")
  await ui.unmount()
})

test("펼친 클라우드 작업은 창을 다시 열거나 사라졌다 다시 생기면 접힌 채 나온다", async ($, on) => {
  let view: object = FOLD_VIEW()
  await start(
    $,
    on,
    cloudRun(() => view),
    CLOUD_BOARD,
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  const open = async () => {
    await openItems(ui, "a")
    await pressDrawn(ui, "fold-a-cloud")
    await pressDrawn(ui, "fold-live-clouds-rows")
  }
  const closed = async () => [await shownText(ui, "item-a"), await shownText(ui, "live-clouds")].every((shown) => !shown.includes("a1 작업"))

  await open()
  expect(await closed()).toBe(false)
  await $.command.run({ command: "board" })
  await until(closed)
  expect(await closed()).toBe(true)

  await open()
  const reload = () => $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
  view = { sessions: [], waits: [] }
  await reload()
  await until(async () => !(await ui.find({ type: "Box", key: "live-clouds" })))
  expect(await ui.find({ type: "Button", key: "fold-a-cloud" })).toBeUndefined()
  view = FOLD_VIEW()
  await reload()
  await until(async () => Boolean(await ui.find({ type: "Button", key: "fold-a-cloud" })))
  expect(await closed()).toBe(true)
  await ui.unmount()
})

test("클라우드 작업이 없으면 항목 아래 줄도 상자도 없다", async ($, on) => {
  await start(
    $,
    on,
    cloudRun(() => ({ sessions: [], waits: [] })),
    CLOUD_BOARD,
  )
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Box", key: "item-a" })).toBeTruthy()
  expect(await ui.find({ type: "Box", key: "live-clouds" })).toBeFalsy()
  expect(await ui.find({ type: "Button", key: "fold-a-cloud" })).toBeUndefined()
  expect(await shownText(ui, "item-a")).not.toContain("☁")
  await ui.unmount()
})

// 옛 위치(.omc)의 보드는 읽지 않고, 새 보드가 없을 때 옮길 자리를 알린다
test("창은 옛 .omc 보드를 읽지 않고 .orch/board.json 으로 옮기라고 알린다", async ($, on) => {
  const reads: string[] = []
  on("command.register", (_, e) => ({ value: { command: e.name } }))
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("session.cwd", () => ({ value: "/repo" }))
  on("process.run", (_, e) => ({
    value:
      e.argv[0] === "git"
        ? { exitCode: 0, stdout: "/repo/.git\n", stderr: "" }
        : e.argv.some((arg) => arg.endsWith("/bin/board-file.ts"))
          ? { exitCode: 0, stdout: JSON.stringify({ path: "/repo/.orch/board.json", error: null }), stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "없음" },
  }))
  on("fs.exists", (_, e) => ({ value: e.path === "/repo/.omc/board.json" }))
  on("fs.read", (_, e) => {
    reads.push(e.path)
    return { value: BOARD }
  })
  on("clock.now", () => ({ value: Date.parse("2026-10-22T10:05:00+09:00") }))
  on("clock.every", () => ({ value: undefined }))
  on("ui.status", () => ({ value: undefined }))
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  const notice = await ui.find({ type: "Text", text: /옛 위치의 보드/ })
  expect(notice?.text).toContain("/repo/.omc/board.json")
  expect(notice?.text).toContain("/repo/.orch/board.json 로 옮겨 주세요")
  expect(await ui.find({ type: "Text", text: /단계 항목/ })).toBeUndefined()
  expect(reads).not.toContain("/repo/.omc/board.json")
  await ui.unmount()
})

// 경로를 구하는 명령이 실패해도 창은 옮긴 저장소의 새 폴더를 읽는다
for (const [name, folder] of [
  ["폴더를 옮긴 저장소", ".foreman"],
  ["옮기지 않은 저장소", ".orch"],
])
  test(`보드 경로를 구하는 명령이 실패하면 ${name}에서는 ${folder} 의 보드를 읽는다`, async ($, on) => {
    const reads: string[] = []
    on("command.register", (_, e) => ({ value: { command: e.name } }))
    on("ui.open", () => ({ value: { isPlaced: true } }))
    on("session.start", (_, e) => ({ cwd: e.cwd }))
    on("session.cwd", () => ({ value: "/repo" }))
    on("process.run", (_, e) => ({ value: e.argv[0] === "git" ? { exitCode: 0, stdout: "/repo/.git\n", stderr: "" } : { exitCode: 1, stdout: "", stderr: "없음" } }))
    on("fs.exists", (_, e) => ({ value: e.path === `/repo/${folder}/board.json` || (folder === ".foreman" && e.path === "/repo/.foreman/store-gate/root.json") }))
    on("fs.read", (_, e) => {
      reads.push(e.path)
      return { value: BOARD }
    })
    on("clock.now", () => ({ value: Date.parse("2026-10-22T10:05:00+09:00") }))
    on("clock.every", () => ({ value: undefined }))
    on("ui.status", () => ({ value: undefined }))
    await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    expect(await ui.find({ type: "Text", text: /단계 항목/ })).toBeTruthy()
    expect(reads).toContain(`/repo/${folder}/board.json`)
    await ui.unmount()
  })

// 공유 보드: bin/board-file.ts 가 finish.board 경로를 돌려주면 주 checkout 의 .orch/board.json 대신 그 파일을 읽는다
test("창은 orch 가 정한 공유 보드 파일을 읽는다", async ($, on) => {
  const reads: string[] = []
  on("command.register", (_, e) => ({ value: { command: e.name } }))
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("session.cwd", () => ({ value: "/repo" }))
  on("process.run", (_, e) => ({
    value:
      e.argv[0] === "git"
        ? { exitCode: 0, stdout: "/repo/.git\n", stderr: "" }
        : e.argv.some((arg) => arg.endsWith("/bin/board-file.ts"))
          ? { exitCode: 0, stdout: JSON.stringify({ path: "/shared/board.json", error: null }), stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "없음" },
  }))
  on("fs.exists", (_, e) => ({ value: e.path === "/shared/board.json" || e.path === "/repo/.orch/board.json" }))
  on("fs.read", (_, e) => {
    reads.push(e.path)
    return { value: e.path === "/shared/board.json" ? BOARD : JSON.stringify({ items: [{ id: "x", title: "주 checkout 항목", status: "doing" }] }) }
  })
  on("clock.now", () => ({ value: Date.parse("2026-10-22T10:05:00+09:00") }))
  on("clock.every", () => ({ value: undefined }))
  on("ui.status", () => ({ value: undefined }))
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /단계 항목/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /주 checkout 항목/ })).toBeUndefined()
  expect(reads).not.toContain("/repo/.orch/board.json")
  await ui.unmount()
})

// 검사 결과: 취소만 있으면 멈춤이고, 진짜 실패만 검사 이름을 적는다. 모든 자리가 같은 판정과 색을 쓴다
const check = (name: string, conclusion = "SUCCESS") => ({ name, conclusion })

const checkedPr = (number: number, checks: object[], extra: object = {}) => ({
  number,
  title: "작업 " + number,
  headRefName: "b" + number,
  mergeStateStatus: "BLOCKED",
  statusCheckRollup: checks,
  ...extra,
})

const CANCELLED_SHARDS = [check("Tests shard 1", "CANCELLED"), check("Tests shard 2", "CANCELLED"), check("Checks", "CANCELLED")]
const STOPPED_PR = checkedPr(61, [...CANCELLED_SHARDS, check("required", "FAILURE")])
const BROKEN_PR = checkedPr(62, [check("quality", "FAILURE"), ...CANCELLED_SHARDS, check("required", "FAILURE")])
const UNKNOWN_PR = checkedPr(63, [check("lint"), check("required", "FAILURE")])

const checkBoard = (numbers: number[]) =>
  JSON.stringify({
    items: [
      {
        id: "a",
        title: "첫째",
        status: "doing",
        next: "1. 구현",
        "pr-rows": numbers.map((number, i) => ({ id: "r" + i, number: i + 1, name: "화면 " + number, status: "리뷰 대기", prs: [{ repo: "", number }] })),
      },
    ],
  })

// 줄바꿈하지 않는 공백(U+00A0)을 보통 공백으로 바꾼 글
const spaced = (text: string) => text.replace(/\u00a0/g, " ")

// 빨간 글의 목록. 빨간 Text 안은 더 내려가지 않는다
const redTexts = (node: Drawn | string): string[] => (typeof node === "string" ? [] : node.props?.color === "red" ? [textOf(node)] : node.children.flatMap(redTexts))

// PR 하나가 보이는 세 자리(항목 아래 PR 줄, 펼친 열린 PR 상자, 클라우드 줄)를 그린 대로 돌려준다. row 는 pr-rows 안의 순서다
const places = async (ui, number: number, row: number) =>
  Promise.all(["pr-row-r" + row + "-with-prs", "pr-" + number, "cloud-job" + number].map(async (key) => (await ui.find({ type: "Box", key })) as Drawn))

const startChecks = async ($, on, prs: { number: number }[], answer: (argv: string[]) => object | null = () => null) => {
  const sessions = prs.map((pr) => cloudJob("job" + pr.number, "a", "pr-open", pr.number))
  const run = cloudRun(() => ({ sessions }), prs)
  await start($, on, (argv) => (answer(argv) as ReturnType<typeof run>) ?? run(argv), checkBoard(prs.map((pr) => pr.number)))
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await until(async () => Boolean(await ui.find({ type: "Box", key: "live-prs" })))
  await until(async () => Boolean(await ui.find({ type: "Box", key: "live-clouds" })))
  await ui.press({ key: "fold-live-clouds-rows" })
  await ui.press({ key: "fold-live-prs-rest" })
  await openItems(ui, "a")
  return ui
}

test("취소 여럿과 required 실패만 있으면 모든 자리가 검사 멈춤이고 지금 볼 것에 넣지 않는다", async ($, on) => {
  const ui = await startChecks($, on, [STOPPED_PR])
  for (const place of await places(ui, 61, 0)) {
    expect(textOf(place)).toContain("검사 멈춤")
    expect(textOf(place)).not.toContain("실패 quality")
    expect(textOf(place)).not.toContain("✗")
    expect(textOf(place)).not.toContain("머지 가능")
    expect(redTexts(place)).toEqual([])
  }
  expect((await ui.find({ type: "Text", text: /^검사 멈춤$/ }))?.props.dimColor).toBe(true)
  expect(textOf((await ui.find({ type: "Button", key: "fold-live-prs-rest" })) as Drawn)).not.toContain("처리 중")
  expect(await shownText(ui, "pr-61")).toContain("CI 0/4 · 취소 3")
  expect(await shownText(ui, "live-prs")).toContain("머지 가능 0")
  expect(statusLine([], { prs: parsePullRequests(JSON.stringify([STOPPED_PR])) })).toBe("PR 1   /board")
  // 접으면 멈춘 작업은 한 줄로 남지 않는다
  await ui.press({ key: "fold-live-clouds-rows" })
  expect(await shownText(ui, "live-clouds")).not.toContain("job61 작업")
  await ui.unmount()
})

test("아무도 고치지 않는 실패는 모든 자리가 같은 검사 이름을 빨갛게 적고, 멈춘 검사는 빨갛게 쓰지 않는다", async ($, on) => {
  const prs = [STOPPED_PR, BROKEN_PR, UNKNOWN_PR]
  const ui = await startChecks($, on, prs)
  const said = ["검사 멈춤", "✗ 실패 quality", "✗ 실패 required"]
  const marks = [[], ["◐"], []] // 열린 PR 상자는 줄 앞의 표시도 판정의 색이다
  for (const [i, pr] of prs.entries()) {
    for (const [at, place] of (await places(ui, pr.number, i)).entries()) {
      expect(textOf(place)).toContain(said[i])
      expect(redTexts(place)).toEqual(i === 0 ? [] : [...marks[at], said[i]])
    }
  }
  await ui.press({ key: "fold-live-prs-rest" })
  expect(textOf((await ui.find({ type: "Button", key: "fold-live-prs-rest" })) as Drawn)).toBe("나머지 PR 3개 (코디네이터가 처리 중 2 · 멈춤 1)")
  expect(redTexts((await ui.find({ type: "Box", key: "live-prs" })) as Drawn)).toEqual([])
  expect(statusLine([], { prs: parsePullRequests(JSON.stringify(prs)) })).toBe("PR 3(CI 실패 2)   /board")
  await ui.unmount()
})

test("초안이어도 멈춤과 실패를 가리지 않는다", async ($, on) => {
  const prs = [
    { ...STOPPED_PR, isDraft: true },
    { ...BROKEN_PR, isDraft: true },
  ]
  const ui = await startChecks($, on, prs)
  for (const place of (await places(ui, 61, 0)).slice(0, 2)) expect(textOf(place)).toMatch(/초안\s+·\s+검사 멈춤/)
  for (const place of (await places(ui, 62, 1)).slice(0, 2)) expect(textOf(place)).toMatch(/초안\s+·\s+✗ 실패 quality/)
  await ui.unmount()
})

test("멈춘 PR 아래에는 큐의 머지 가능 줄과 체크 실패 대기 줄을 붙이지 않는다", async ($, on) => {
  const stopped = (number: number) => ({ ...STOPPED_PR, number, headRefName: "b" + number })
  const queue = { "61": { place: "ready" }, "64": { place: "out", reason: "CI failed" }, "65": { place: "out", reason: "지시서 보류: 사람" } }
  const ui = await startChecks($, on, [stopped(61), stopped(64), stopped(65)], (argv) =>
    argv.some((arg) => arg.endsWith("/merge-queue.ts")) ? { exitCode: 0, stdout: JSON.stringify({ enabled: true, running: true, prs: queue, error: null }), stderr: "" } : null,
  )
  await until(async () => (await shownText(ui, "pr-65")).includes("지시서 보류"))
  expect(await shownText(ui, "pr-61")).not.toContain("머지 가능")
  expect(await shownText(ui, "pr-64")).not.toContain("체크 실패")
  expect(await shownText(ui, "pr-65")).toContain("대기: 지시서 보류")
  await ui.unmount()
})
