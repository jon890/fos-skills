import { cycle } from "./first-view-data.ts"
import { expect, test } from "claude-code/testing"

const NOW = Date.parse("2026-12-08T11:00:00Z")
const APPROVALS = "/repo/.orch/state/approvals.json"
const PANE = {
  plugin: "fos-skills",
  component: "Pane",
  requestId: "work-board",
  surface: "terminal",
  props: { title: "작업 현황", isFocused: false, bodyColumns: 50, placement: "dock", scroll: { offset: 0, bodyRows: 90 }, view: {} },
} as const

const row = (id: string, step: string) => ({
  role: "impl",
  status: "working",
  dispatch: id,
  worktree: "tree-" + id,
  "feature-steps": step,
  at: "2026-12-08T10:00:00Z",
})

const BOARD = JSON.stringify({
  items: [
    { id: "a", title: "첫 항목", status: "doing", details: ["1. 준비", "2. 스펙", "3. 개발", "4. 확인"], workers: [row("spec", "2"), row("dev", "3"), row("check", "4")] },
    { id: "b", title: "둘째 항목", status: "doing", details: ["1. 다른 단계"], workers: [row("idle", "1")] },
  ],
})
const question = {
  id: "q",
  thread_id: "q",
  type: "question",
  run_id: "run",
  to_handle: "run:run",
  from_handle: "dispatch:dev",
}
const answer = { ...question, id: "reply", type: "status", to_handle: "dispatch:dev", from_handle: "run:run" }
const ok = (value: unknown) => ({ value: { exitCode: 0, stderr: "", stdout: JSON.stringify(value) } })
const text = (value: string) => ({ value: { exitCode: 0, stderr: "", stdout: value } })
const failure = { value: { exitCode: 1, stderr: "터미널이 닫혔어요", stdout: "" } }

async function start($, on, motion = false, board = BOARD, { startSession = true, openBoard = true } = {}) {
  const state = { question: true, answered: true, approved: false, done: false, broken: false, closed: false, queue: "direct" as "direct" | "inferred" | "failed" }
  const toasts: string[] = []
  const switches: string[][] = []
  const calls: string[][] = []
  const frames: (() => void)[] = []
  on("command.register", (_, e) => ({ value: { command: e.name } }))
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("ui.close", () => ({ value: undefined }))
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("session.cwd", () => ({ value: "/repo" }))
  on("env.get", (_, e) => ({ value: e.name === "ORCH_BOARD_REDUCED_MOTION" && !motion ? "1" : undefined }))
  on("clock.now", () => ({ value: NOW }))
  // 주기 타이머를 즉시 반환하면 모의 시계에서 45초 조회가 계속 실행된다.
  on("clock.every", () => new Promise(() => {}))
  on("clock.after", async (_, e) => {
    if (e.ms === 120) await new Promise<void>((resolve) => frames.push(resolve))
    return { value: undefined }
  })
  on("ui.status", () => ({ value: undefined }))
  on("ui.toast", (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on("fs.exists", (_, e) => ({ value: e.path === APPROVALS || e.path === "/repo/.orch/board.json" }))
  on("fs.read", (_, e) => ({
    value:
      e.path === APPROVALS
        ? JSON.stringify({
            entries: [
              {
                id: "decision-q",
                state: state.approved ? "approved" : "open",
                version: 1,
                title: "결정 확인",
                kind: "spec",
                run: "run",
              },
            ],
          })
        : board,
  }))
  on("process.run", (_, e) => {
    const argv = e.argv
    calls.push(argv)
    if (argv[0] === "git") return text("/repo/.git")
    if (argv[2]?.endsWith("/board-queries/board-approvals.ts")) return text(APPROVALS)
    if (argv[2]?.endsWith("/bin/approvals.ts")) return ok({ worker: false })
    if (argv[2]?.endsWith("/bin/gate-activity.ts")) return ok([])
    if (argv[2]?.endsWith("/bin/merge-queue.ts"))
      return state.queue === "failed"
        ? failure
        : ok({
            enabled: true,
            running: true,
            error: null,
            prs: { 41: { place: "turn", reason: "체크 대기" }, 42: { place: "turn", reason: "머지" }, 43: { place: "queued", rank: 2 } },
            ...(state.queue === "direct" ? { activePrs: [41, 42] } : {}),
          })
    if (argv.includes("run-current")) return ok({ result: { run: { id: "run" } } })
    if (argv.includes("worker-list"))
      return state.broken
        ? failure
        : ok({
            result: {
              workers: ["spec", "dev", "check", "idle"].map((id) => ({
                dispatchId: id,
                dispatchStatus: "dispatched",
                workerState: "ready",
                agentTerminalHandle: "term_" + id,
                resource: { worktreeId: "repo::tree-" + id },
                projection: {
                  host: { id: "local" },
                  evidence: { liveStatus: "fresh" },
                  liveness: { verdict: "live" },
                  stage: { activity: id === "idle" || id === "check" || state.done ? "done" : "working" },
                },
              })),
            },
          })
    if (argv.includes("check")) return ok({ messages: state.question ? [question] : [] })
    if (argv.includes("inbox")) return ok({ messages: state.answered ? [answer] : [] })
    if (argv[1] === "terminal" && argv[2] === "list")
      return ok({
        ok: true,
        result: {
          terminals: ["spec", "dev", "check"].map((id) => ({
            handle: "term_" + id,
            executionHostId: "local",
            connected: !(state.closed && id === "spec"),
            orphaned: false,
            lastOutputAt: id === "check" ? null : NOW - 180_000,
          })),
        },
      })
    if (argv[1] === "terminal" && argv[2] === "switch") {
      switches.push(argv)
      return ok({ ok: true, result: { navigated: !state.closed } })
    }
    return failure
  })
  if (startSession) await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
  if (openBoard) await $.command.run({ command: "board" })
  return { state, toasts, switches, calls, frames, scheduled: () => frames.length }
}

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  const until = Date.now() + 3000
  let value = await read()
  while (!ready(value) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}

// 접힌 항목을 「자세히」 로 펼친다. 보드를 새로 열면 다시 접힌다
async function openItem(ui, ...ids: string[]) {
  for (const id of ids) {
    await waitFor(() => ui.find({ type: "Button", key: "fold-" + id + "-detail" }), Boolean)
    await ui.press({ key: "fold-" + id + "-detail" })
  }
}

type Node = { props: { key?: string }; children: (Node | string)[] }
const visibleText = (node: Node | string | undefined): string => (typeof node === "string" ? node : node?.children?.map(visibleText).join("") || "")

test("좁은 보드의 펼친 항목에서 실제 활동과 답변 대기를 구분하고 두 버튼이 같은 터미널로 이동한다", async ($, on) => {
  const { state, switches, toasts, scheduled } = await start($, on)
  const ui = await $.ui.mount(PANE)
  await openItem(ui, "a")
  const item = (id: string) => ui.find({ type: "Box", key: "item-" + id })
  const first = await waitFor(
    () => item("a"),
    (node) => visibleText(node).includes("답 기다림") && visibleText(node).includes("작업 중"),
  )
  expect(visibleText(first.children.find((child) => child.props.key === "head"))).toContain("● 작업 중")
  expect(visibleText(await item("b"))).not.toContain("작업 중")
  expect(visibleText(await ui.find({ type: "Box", key: "a-activity-1" }))).toContain("스펙● 작업 중")
  expect(visibleText(await ui.find({ type: "Box", key: "a-activity-2" }))).toContain("개발답 기다림")
  expect(visibleText(first)).toContain("남은\u00a0단계\u00a01개")
  expect(scheduled()).toBe(0)
  expect(visibleText(first)).toContain("3분 전")
  expect(await ui.find({ type: "Button", key: "terminal-open-a-activity-2" })).toBeUndefined()
  await ui.press({ key: "terminal-open-a-activity-1" })
  await ui.press({ key: "terminal-open-a-w-0" })
  expect(switches).toEqual(Array.from({ length: 2 }, () => ["orca", "terminal", "switch", "--terminal", "term_spec", "--environment", "local", "--json"]))
  expect((await ui.find({ type: "Button", key: "terminal-open-a-w-1" })).props.label).toBe("터미널 이동")
  state.closed = true
  await ui.press({ key: "terminal-open-a-w-0" })
  expect(toasts.at(-1)).toContain("터미널로 이동하지 못했어요")
  await waitFor(
    () => ui.find({ type: "Button", key: "terminal-open-a-w-0" }),
    (button) => !button,
  )
  expect(await ui.find({ type: "Button", key: "terminal-open-a-w-0" })).toBeUndefined()
  expect(visibleText(await item("a"))).toContain("작업 중")
  await ui.unmount()
})

test("작업 중 표시는 단계 본문과 터미널 이동 사이를 한 칸씩 띄우고, 뒤의 단계 수에는 그 한 칸을 더하지 않는다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await openItem(ui, "a")
  const steps = await waitFor(
    () => ui.find({ type: "Box", key: "a-activity-1" }),
    (node) => visibleText(node).includes("작업 중"),
  )
  // 표시와 본문은 한 열씩 차지하고, 접힘 버튼은 다음 줄에 둔다.
  const line = steps.children[1]
  expect(line.props.columnGap).toBe(1)
  expect(visibleText(line)).toContain("스펙● 작업 중")
  const now = await ui.find({ type: "Box", key: "steps" })
  expect(now.children[1].props.columnGap).toBeUndefined()
  expect(visibleText(now)).not.toContain("남은")
  expect(visibleText(await ui.find({ type: "Button", key: "fold-a-todo" }))).toContain("남은\u00a0단계")
  await ui.unmount()
})

test("세션 시작 훅 없이 연 대화형 보드에서 작업 중 표시가 순서대로 움직인다", async ($, on) => {
  const { frames, calls } = await start($, on, true, BOARD, { startSession: false })
  expect(frames).toHaveLength(0)
  const ui = await $.ui.mount({ ...PANE, surface: "desktop" })
  await openItem(ui, "a")
  const badge = (mark: string) => ui.find({ type: "Text", text: mark + " 작업 중" })
  expect(await waitFor(() => badge("·"), Boolean)).toBeTruthy()
  expect(frames).toHaveLength(1)
  const callsBefore = calls.length
  expect(await badge("●")).toBeFalsy()
  const marks = cycle.slice(1)
  for (const [i, mark] of marks.entries()) {
    frames[i]()
    expect(await waitFor(() => badge(mark), Boolean)).toBeTruthy()
    expect(frames).toHaveLength(i + 2)
    expect(visibleText(await ui.find({ type: "Box", key: "a-activity-2" }))).toBe("·3. 개발답 기다림")
  }
  expect(calls).toHaveLength(callsBefore)
  await ui.unmount()
})

test("움직임을 줄이는 설정에서는 작업 중 표시를 고정하고 프레임을 예약하지 않는다", async ($, on) => {
  const { frames } = await start($, on)
  const ui = await $.ui.mount(PANE)
  expect(await waitFor(() => ui.find({ type: "Text", text: "● 작업 중" }), Boolean)).toBeTruthy()
  expect(frames).toHaveLength(0)
  await ui.unmount()
})

test("모듈을 다시 불러온 뒤 열려 있던 창에서도 작업 중 표시가 다음 프레임으로 바뀐다", async ($, on) => {
  // 새 모듈에서 세션 시작만 실행하고, 이미 열려 있던 보드의 렌더 요청을 보낸다.
  const { frames } = await start($, on, true, BOARD, { openBoard: false })
  const ui = await $.ui.mount(PANE)
  const badge = (mark: string) => ui.find({ type: "Text", text: mark + " 작업 중" })
  expect(await waitFor(() => badge("·"), Boolean)).toBeTruthy()
  expect(frames).toHaveLength(1)
  frames[0]()
  expect(await waitFor(() => badge("✢"), Boolean)).toBeTruthy()
  await ui.unmount()
})

test("ORCH_BOARD_REDUCED_MOTION=1이면 모듈을 다시 불러온 뒤에도 작업 중 표시를 고정한다", async ($, on) => {
  const { frames } = await start($, on, false, BOARD, { openBoard: false })
  const ui = await $.ui.mount(PANE)
  expect(await waitFor(() => ui.find({ type: "Text", text: "● 작업 중" }), Boolean)).toBeTruthy()
  expect(frames).toHaveLength(0)
  await ui.unmount()
})

test(
  "보드를 닫으면 예약한 프레임을 취소하고 다시 열면 첫 모양부터 그린다",
  {
    plugins: [
      {
        name: "close-board-test",
        register(on) {
          on("command.run", { command: "close-board-test" }, async ($) => {
            await $.ui.close({ id: "work-board" })
            return {}
          })
        },
      },
    ],
  },
  async ($, on) => {
    const { frames } = await start($, on, true)
    const ui = await $.ui.mount(PANE)
    const badge = (mark: string) => ui.find({ type: "Text", text: mark + " 작업 중" })
    expect(await waitFor(() => badge("·"), Boolean)).toBeTruthy()
    frames[0]()
    expect(await waitFor(() => badge("✢"), Boolean)).toBeTruthy()
    expect(frames).toHaveLength(2)
    await $.command.run({ command: "close-board-test" })
    frames[1]()
    // 테스트 화면은 계속 마운트해 둬서 취소하지 않은 콜백의 화면 갱신도 잡는다.
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(await badge("✢")).toBeTruthy()
    expect(frames).toHaveLength(2)
    await ui.unmount()
    await $.command.run({ command: "board" })
    const reopened = await $.ui.mount(PANE)
    expect(await reopened.find({ type: "Text", text: "· 작업 중" })).toBeTruthy()
    expect(frames).toHaveLength(3)
    await reopened.unmount()
  },
)

test("사용자가 답하면 두 단계가 함께 일하고 워커 조회가 끊기면 이전 표시가 사라진다", async ($, on) => {
  const { state } = await start($, on)
  const ui = await $.ui.mount(PANE)
  await openItem(ui, "a")
  const item = () => ui.find({ type: "Box", key: "item-a" })
  expect(visibleText(await waitFor(item, (node) => visibleText(node).includes("답 기다림")))).toContain("답 기다림")
  state.approved = true
  await $.command.run({ command: "board" })
  await openItem(ui, "a")
  const dev = () => ui.find({ type: "Box", key: "a-activity-2" })
  expect(visibleText(await waitFor(dev, (node) => visibleText(node).includes("작업 중")))).toContain("개발● 작업 중")
  expect(visibleText(await ui.find({ type: "Box", key: "a-activity-1" }))).toContain("스펙● 작업 중")
  state.broken = true
  await $.command.run({ command: "board" })
  await openItem(ui, "a")
  expect(visibleText(await waitFor(item, (node) => !visibleText(node).includes("작업 중")))).not.toContain("작업 중")
  expect(await ui.find({ type: "Button", key: "terminal-open-a-w-0" })).toBeUndefined()
  await ui.unmount()
})

test("직접 확인한 머지 차례만 접힌 보드에 보이고 다음 조회에서 확인하지 못하면 사라진다", async ($, on) => {
  const [first] = JSON.parse(BOARD).items
  const queueItem = (id: string, pr: number) => ({
    id,
    title: id,
    pr,
    status: "doing",
    stages: "merge=2",
    details: ["1. 준비", "2. 머지", "3. 확인"],
  })
  const board = JSON.stringify({ items: [{ ...first, pr: 41, stages: "merge=2" }, queueItem("workerless", 42), queueItem("waiting", 43)] })
  const { state, scheduled } = await start($, on, false, board)
  const ui = await $.ui.mount(PANE)
  await openItem(ui, "a", "workerless")
  const item = (id: string) => ui.find({ type: "Box", key: "item-" + id })
  const workerless = () => item("workerless")
  const direct = await waitFor(workerless, (node) => visibleText(node).includes("작업 중"))
  expect(visibleText(direct.children.find((child) => child.props.key === "head"))).toContain("● 작업 중")
  expect(visibleText(direct).match(/머지/g)).toHaveLength(1)
  expect(visibleText(await ui.find({ type: "Box", key: "workerless-activity-1" }))).toContain("머지● 작업 중")
  expect(visibleText(await item("waiting"))).not.toContain("작업 중")
  expect(visibleText(await item("a"))).toContain("개발답 기다림")
  expect(await ui.find({ type: "Button", key: "terminal-open-a-activity-1" })).toBeUndefined()
  expect(await ui.find({ type: "Button", key: "terminal-open-a-w-0" })).toBeTruthy()
  expect(await ui.find({ type: "Button", key: "terminal-open-workerless-activity-1" })).toBeUndefined()
  expect(scheduled()).toBe(0)

  state.queue = "inferred"
  await $.command.run({ command: "board" })
  await openItem(ui, "a", "workerless")
  expect(visibleText(await waitFor(workerless, (node) => !visibleText(node).includes("작업 중")))).not.toContain("작업 중")
  expect(await ui.find({ type: "Button", key: "terminal-open-a-activity-1" })).toBeTruthy()

  state.queue = "direct"
  state.broken = true
  await $.command.run({ command: "board" })
  await openItem(ui, "a", "workerless")
  expect(visibleText(await waitFor(workerless, (node) => visibleText(node).includes("작업 중")))).toContain("작업 중")
  state.queue = "failed"
  await $.command.run({ command: "board" })
  await openItem(ui, "a", "workerless")
  expect(visibleText(await waitFor(workerless, (node) => !visibleText(node).includes("작업 중")))).not.toContain("작업 중")
  await ui.unmount()
})
