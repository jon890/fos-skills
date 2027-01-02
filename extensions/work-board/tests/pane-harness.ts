// 가짜 $ 로 창의 실제 register 를 돌린다. 프로세스와 파일은 넘겨받은 값이 답하고, 그린 트리는 { type, props } 객체다.
// register.js 의 상태는 모듈에 남으므로 부를 때마다 새 모듈로 불러온다
type Element = { type: string; props: Record<string, any> }
type Answer = { exitCode?: number; stdout?: string; stderr?: string }
type Options = { schedules?: object[]; files?: Record<string, string | (() => string)>; run?: (argv: string[]) => Answer | null | undefined | Promise<Answer | null | undefined>; visible?: boolean }

let loaded = 0

export async function paneHarness({ schedules, files = {}, run, visible = false }: Options = {}) {
  const { register } = await import("../hooks/register.js?pane=" + ++loaded)
  const hooks = new Map<string, Function>()
  const timers: { ms: number; fn: Function }[] = []
  const state = {
    at: Date.parse("2026-11-20T01:00:00Z"),
    files,
    run,
    toasts: [] as string[],
    filled: [] as string[],
    commands: [] as string[],
    panes: [] as string[],
    calls: [] as string[][],
    inits: [] as (Record<string, any> | undefined)[],
  }
  register((event: string, filter: any, handler?: Function) => {
    hooks.set(event, handler || filter)
  })
  const element =
    (type: string) =>
    (props: Record<string, any> = {}) => ({ type, props })
  const $ = {
    plugin: { root: "/plugin", name: "fos-skills" },
    session: { root: async () => "/repo", cwd: async () => "/repo" },
    env: { get: async () => "1" },
    state: { get: async (ref) => ({ value: ref.key === "board-schedules" ? schedules : undefined }), set: async () => ({ isSet: true }) },
    clock: {
      now: async () => state.at,
      every: (ms: number, fn: Function) => void timers.push({ ms, fn }),
      after: () => ({ cancel() {} }),
    },
    fs: {
      exists: async (path: string) => path in state.files,
      read: async (path: string) => {
        const held = state.files[path]
        return typeof held === "function" ? held() : held
      },
    },
    command: { register: async (command: { name: string }) => void state.commands.push(command.name) },
    prompt: { fill: async (prompt: { text: string }) => void state.filled.push(prompt.text) },
    ui: {
      open({ id }: { id: string }) {
        state.panes.push(id)
      },
      invalidate() {},
      status() {},
      toast: (text: string) => void state.toasts.push(text),
      panes: async () => (visible ? [{ id: "work-board", isPlaced: true, isShown: true }] : []),
      resolve: () => Object.fromEntries(["Box", "Text", "Button", "Link", "Input"].map((type) => [type, element(type)])),
    },
    process: {
      run: async (argv: string[], init?: Record<string, any>) => {
        state.calls.push(argv)
        state.inits.push(init)
        const found = await state.run?.(argv)
        if (found) return { exitCode: 0, stdout: "", stderr: "", ...found }
        const script = argv.find((arg) => arg.endsWith(".ts")) || ""
        if (argv[0] === "git") return { exitCode: 0, stdout: "/repo/.git\n", stderr: "" }
        if (script.endsWith("/board-file.ts")) return { exitCode: 0, stdout: JSON.stringify({ path: "/repo/board.json", error: null }), stderr: "" }
        if (script.endsWith("/board-approvals.ts")) return { exitCode: 0, stdout: "/repo/approvals.json\n", stderr: "" }
        if (script.endsWith("/approvals.ts") && argv.includes("self")) return { exitCode: 0, stdout: JSON.stringify({ terminal: "t", worker: false }), stderr: "" }
        return { exitCode: 1, stdout: "", stderr: "없음" }
      },
    },
  }
  const next = async (event: unknown) => event
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    state,
    flush,
    start: async () => {
      await hooks.get("session.start")!($, {}, next)
      await flush()
    },
    open: async () => {
      await hooks.get("command.run")!($)
      await flush()
    },
    close: async () => {
      await hooks.get("ui.close")!($, {}, next)
      await flush()
    },
    tick: async (ms: number) => {
      await Promise.all(timers.filter((timer) => timer.ms === ms).map((timer) => timer.fn()))
      await flush()
    },
    // 사용자가 입력란에 글을 친 것처럼 한다
    typed: () => hooks.get("prompt.edit")!($, {}, next),
    render: (requestId = "work-board") => hooks.get("ui.render")!($, { requestId, surface: "terminal" }, next) as Promise<Element>,
  }
}

export function elements(tree: unknown, out: Element[] = []): Element[] {
  if (Array.isArray(tree)) for (const child of tree) elements(child, out)
  else if (tree && typeof tree === "object") {
    out.push(tree as Element)
    elements((tree as Element).props?.children, out)
  }
  return out
}

export const byKey = (tree: unknown, key: string) => elements(tree).find((one) => one.props.key === key)

// 접힌 항목을 「자세히」 로 펼친 뒤 다시 그린 트리
export async function openItem(pane: { render: () => Promise<Element> }, id: string): Promise<Element> {
  byKey(await pane.render(), "fold-" + id + "-detail")!.props.onPress()
  return pane.render()
}

export function textOf(tree: unknown): string {
  if (typeof tree === "string") return tree
  if (Array.isArray(tree)) return tree.map(textOf).join("")
  return tree ? textOf((tree as Element).props?.label ?? (tree as Element).props?.children ?? "") : ""
}

// 창이 --prs 로 넘긴 PR 마다의 독립 검증 판정. waits 에 적지 않은 PR 은 막지 않는다(clear)
export function verificationsFor(argv: string[], waits: Record<number, string> = {}) {
  const pulls = JSON.parse(argv[argv.indexOf("--prs") + 1]) as { number: number; head: string }[]
  return Object.fromEntries(pulls.map(({ number, head }) => [number, { head, state: waits[number] ?? "clear" }]))
}

// Orca 의 worker 목록과 PR 목록으로 답하는 run
export function liveRun({ workers = [], prs = [], activePrs = [], verifications = {} }: { workers?: object[]; prs?: object[]; activePrs?: number[]; verifications?: Record<number, string> }) {
  return (argv: string[]): Answer | null => {
    if (argv.includes("run-current")) return { stdout: JSON.stringify({ ok: true, result: { run: { id: "run_1" } } }) }
    if (argv.includes("worker-list")) return { stdout: JSON.stringify({ ok: true, result: { workers } }) }
    if (argv.some((arg) => arg.endsWith("/merge-queue.ts")))
      return { stdout: JSON.stringify({ enabled: true, running: true, prs: {}, activePrs, error: null, verifications: verificationsFor(argv, verifications) }) }
    if (argv.at(-1) === "prs") return { stdout: JSON.stringify(prs) }
    if (argv.at(-1) === "url") return { stdout: "https://example.invalid/o/r\n" }
    return null
  }
}

export const workerRow = (id: string, worktree: string, extra: object = {}) => ({
  dispatchId: id,
  workerState: "ready",
  dispatchStatus: "dispatched",
  agentTerminalHandle: "term_" + id,
  resource: { worktreeId: "x::/tmp/" + worktree },
  ...extra,
})
