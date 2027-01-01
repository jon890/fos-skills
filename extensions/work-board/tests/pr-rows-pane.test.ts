// 실제 보드 렌더러로 PR 줄과 줄마다의 활동을 본다(docs/features/board/board-feature-pr-rows 의 REQ3, REQ7 과 작업 중 표시의 PR 줄 인수 조건)
import { expect, test } from "claude-code/testing"

const NOW = Date.parse("2026-12-08T11:00:00Z")
const APPROVALS = "/repo/.orch/state/approvals.json"
const PANE = {
  plugin: "fos-skills",
  component: "Pane",
  requestId: "work-board",
  surface: "terminal",
  props: { title: "작업 현황", isFocused: false, bodyColumns: 60, placement: "dock", scroll: { offset: 0, bodyRows: 90 }, view: {} },
} as const
const worker = (id: string, row: string, extra = {}) => ({ role: "impl", status: "working", dispatch: id, worktree: "tree-" + id, "pr-row": row, at: "2026-12-08T10:00:00Z", ...extra })
const prRow = (id: string, number: number, name: string, extra = {}) => ({ id, number, name, requirements: [], after: [], status: "계획 전", prs: [], ...extra })
const BOARD = JSON.stringify({
  items: [
    {
      id: "a",
      title: "기능 항목",
      status: "doing",
      details: [
        { text: "1. 기능 spec", done: true },
        { text: "2. 기능 technical-design", done: true },
        { text: "3. [ask] 기능 implementation 0/5", done: false },
        { text: "4. 배포 뒤 확인", done: false },
      ],
      workers: [worker("front", "r3", { status: "done", pr: 41 }), worker("dev", "r4"), worker("side", "r4")],
      "pr-rows": [
        prRow("r1", 1, "양식", { status: "머지됨", prs: [{ repo: "/repo", number: 1060, merged: true }] }),
        prRow("r2", 2, "저장", { status: "머지됨", prs: [{ repo: "/repo", number: 1100, merged: true }] }),
        prRow("r3", 3, "화면", { status: "머지 대기", prs: [{ repo: "/repo", number: 41 }] }),
        prRow("r4", 4, "알림", { status: "작업 중", progress: { text: "토큰 저장 구현 끝", status: "작업 중" }, "wait-note": "결정 답" }),
        prRow("r5", 5, "검색", { status: "차례 전", wait: "PR4 머지", after: ["r4"], prs: [{ repo: "/other", number: 41 }] }),
      ],
    },
  ],
})
const question = { id: "q", thread_id: "q", type: "question", run_id: "run", to_handle: "run:run", from_handle: "dispatch:dev" }
const answer = { ...question, id: "reply", type: "status", to_handle: "dispatch:dev", from_handle: "run:run" }
const ok = (value: unknown) => ({ value: { exitCode: 0, stderr: "", stdout: JSON.stringify(value) } })
const text = (value: string) => ({ value: { exitCode: 0, stderr: "", stdout: value } })
const failure = { value: { exitCode: 1, stderr: "터미널이 닫혔어요", stdout: "" } }

async function start($, on, board = BOARD) {
  const state = { approved: false, closed: false, side: false, queue: "direct" as "direct" | "inferred" }
  const toasts: string[] = []
  const switches: string[][] = []
  on("command.register", (_, e) => ({ value: { command: e.name } }))
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("ui.close", () => ({ value: undefined }))
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("session.cwd", () => ({ value: "/repo" }))
  on("env.get", (_, e) => ({ value: e.name === "ORCH_BOARD_REDUCED_MOTION" ? "1" : undefined }))
  on("clock.now", () => ({ value: NOW }))
  on("clock.every", () => new Promise(() => {}))
  on("clock.after", () => ({ value: undefined }))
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
    if (argv[0] === "git") return text("/repo/.git")
    if (argv[2]?.endsWith("/board-queries/board-approvals.ts")) return text(APPROVALS)
    if (argv[2]?.endsWith("/bin/approvals.ts")) return ok({ worker: false })
    if (argv[2]?.endsWith("/bin/gate-activity.ts")) return ok([])
    if (argv[2]?.endsWith("/bin/merge-queue.ts"))
      return ok({
        enabled: true,
        running: true,
        error: null,
        prs: { 41: { place: "turn", reason: "체크 대기" } },
        ...(state.queue === "direct" ? { activePrs: [41] } : {}),
      })
    if (argv.includes("run-current")) return ok({ result: { run: { id: "run" } } })
    if (argv.includes("worker-list"))
      return ok({
        result: {
          workers: ["front", "dev", "side"].map((id) => ({
            dispatchId: id,
            dispatchStatus: "dispatched",
            workerState: "ready",
            agentTerminalHandle: "term_" + id,
            resource: { worktreeId: "repo::tree-" + id },
            projection: {
              host: { id: "local" },
              evidence: { liveStatus: "fresh" },
              liveness: { verdict: "live" },
              stage: { activity: id === "dev" || (id === "side" && state.side) ? "working" : "done" },
            },
          })),
        },
      })
    if (argv.includes("check")) return ok({ messages: [question] })
    if (argv.includes("inbox")) return ok({ messages: [answer] })
    if (argv[1] === "terminal" && argv[2] === "list")
      return ok({
        ok: true,
        result: {
          terminals: ["front", "dev", "side"].map((id) => ({
            handle: "term_" + id,
            executionHostId: "local",
            connected: true,
            orphaned: false,
            lastOutputAt: NOW - 180_000,
          })),
        },
      })
    if (argv[1] === "terminal" && argv[2] === "switch") {
      switches.push(argv)
      return ok({ ok: true, result: { navigated: !state.closed } })
    }
    return failure
  })
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
  await $.command.run({ command: "board" })
  return { state, toasts, switches }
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
async function openItem(ui, id: string) {
  await waitFor(() => ui.find({ type: "Button", key: "fold-" + id + "-detail" }), Boolean)
  await ui.press({ key: "fold-" + id + "-detail" })
}

type Node = { props: { key?: string }; children: (Node | string)[] }
const visibleText = (node: Node | string | undefined): string => (typeof node === "string" ? node : node?.children?.map(visibleText).join("") || "")

test("항목의 끝낸 단계를 열면 머지된 PR 줄은 한 줄로 묶여 설계 단계 아래에 오고, 미머지 줄은 번호와 이름, 실제 PR, 진행, 기다림을 한 줄에 보인다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await openItem(ui, "a")
  const item = await waitFor(
    () => ui.find({ type: "Box", key: "item-a" }),
    (node) => visibleText(node).includes("답 기다림"),
  )
  expect(visibleText(item)).not.toContain("머지됨: PR1")
  await ui.press({ key: "fold-a-done" })
  const shown = visibleText(await ui.find({ type: "Box", key: "item-a" }))
  expect(shown).toContain("머지됨: PR1 #1060, PR2 #1100")
  expect(shown).toContain("PR3 화면 #41 · 머지 대기")
  expect(shown).toContain("PR4 알림 · 토큰 저장 구현 끝 · 기다림: 결정 답")
  expect(shown).toContain("PR5 검색 #41 · 차례 전 · 기다림: PR4 머지")
  // 구현 이후 자동 단계 줄은 보이지 않고, 남은 일반 단계는 PR 줄 아래에 그대로 보인다
  expect(shown).not.toContain("implementation")
  expect(shown.indexOf("머지됨: PR1")).toBeGreaterThan(shown.indexOf("기능 technical-design"))
  expect(shown.indexOf("PR5 검색")).toBeLessThan(shown.indexOf("4. 배포 뒤 확인"))
  // 단계 셋 가운데 둘, PR 다섯 가운데 둘
  expect(shown).toContain("4/8")
  await ui.unmount()
})

test("앞 PR 이 큐 차례에서 체크를 기다리고 뒤 PR 의 worker 가 답을 기다리면 각자 줄에 작업 중과 답 기다림이 보인다", async ($, on) => {
  const { state, switches, toasts } = await start($, on)
  const ui = await $.ui.mount(PANE)
  await openItem(ui, "a")
  const line = (id: string) => ui.find({ type: "Box", key: "pr-row-" + id })
  const back = await waitFor(
    () => line("r4"),
    (node) => visibleText(node).includes("답 기다림"),
  )
  expect(visibleText(back)).toContain("기다림: 결정 답답 기다림")
  expect(visibleText(back)).not.toContain("작업 중")
  expect(visibleText(await line("r3"))).toContain("PR3 화면 #41 · 머지 대기● 작업 중")
  // 다른 저장소의 같은 번호 PR 이 걸린 줄은 이 창의 큐와 맞추지 않는다
  expect(visibleText(await line("r5"))).not.toContain("작업 중")
  // 큐가 관여한 줄과 답을 기다리는 줄에는 PR 줄의 터미널 버튼이 없고, worker 줄의 버튼과 마지막 활동 시각은 그대로다
  expect(await ui.find({ type: "Button", key: "terminal-open-a-row-r3" })).toBeUndefined()
  expect(await ui.find({ type: "Button", key: "terminal-open-a-row-r4" })).toBeUndefined()
  expect((await ui.find({ type: "Button", key: "terminal-open-a-w-0" })).props.label).toBe("터미널 이동")
  expect(visibleText(await ui.find({ type: "Box", key: "item-a" }))).toContain("3분 전")

  // 사용자가 답하면 두 PR 줄이 함께 작업 중이다
  state.approved = true
  await $.command.run({ command: "board" })
  await openItem(ui, "a")
  const working = await waitFor(
    () => line("r4"),
    (node) => visibleText(node).includes("작업 중"),
  )
  expect(visibleText(working)).toContain("● 작업 중")
  expect(visibleText(await line("r3"))).toContain("● 작업 중")
  // 일하는 worker 가 하나로 특정된 줄의 버튼은 그 worker 의 터미널로 간다
  await ui.press({ key: "terminal-open-a-row-r4" })
  expect(switches).toEqual([["orca", "terminal", "switch", "--terminal", "term_dev", "--environment", "local", "--json"]])
  state.closed = true
  await ui.press({ key: "terminal-open-a-row-r4" })
  expect(toasts.at(-1)).toContain("터미널로 이동하지 못했어요")
  state.closed = false

  // 같은 줄에 일하는 worker 가 둘이면 버튼을 붙이지 않는다
  state.side = true
  await $.command.run({ command: "board" })
  await openItem(ui, "a")
  await waitFor(
    () => ui.find({ type: "Button", key: "terminal-open-a-row-r4" }),
    (button) => !button,
  )
  expect(await ui.find({ type: "Button", key: "terminal-open-a-row-r4" })).toBeUndefined()
  expect(visibleText(await line("r4"))).toContain("● 작업 중")

  // 큐 차례를 직접 확인하지 못한 다음 조회에서는 앞 줄의 표시가 사라진다
  state.queue = "inferred"
  await $.command.run({ command: "board" })
  await openItem(ui, "a")
  expect(
    visibleText(
      await waitFor(
        () => line("r3"),
        (node) => !visibleText(node).includes("작업 중"),
      ),
    ),
  ).not.toContain("작업 중")
  await ui.unmount()
})
