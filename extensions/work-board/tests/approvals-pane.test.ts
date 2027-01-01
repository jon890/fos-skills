// 보드 창의 승인 대기 상자와 버튼을 그려 눌러 본다. 승인 파일은 가짜 fs 가 주고, 창 전용 스크립트(bin/approvals.ts)는 가짜 process.run 이 대신한다.
import { test, expect } from "claude-code/testing"

const APPROVALS = "/repo/.orch/state/approvals.json"
const NOW = Date.parse("2026-11-10T12:00:00+09:00")
const PANE = {
  plugin: "fos-skills",
  component: "Pane",
  requestId: "work-board",
  props: { title: "작업 현황", isFocused: false, bodyColumns: 100, placement: "dock", scroll: { offset: 0, bodyRows: 80 }, view: {} },
} as const

const entry = (over: Record<string, unknown>) => ({
  id: "post-1",
  version: 3,
  kind: "post",
  title: "361 마무리 댓글 등록",
  state: "open",
  run: "R",
  terminal: "term_c",
  preview: { path: "/p/361.html", sha256: "x" },
  item: null,
  step: null,
  then: "두레이 361 에 댓글 등록",
  real: null,
  command: null,
  createdAt: "2026-11-10T11:30:00+09:00",
  closedAt: null,
  press: null,
  note: null,
  reason: null,
  ...over,
})

const file = (...entries: unknown[]) => JSON.stringify({ seq: 9, entries })

type Calls = { argv: string[] }[]

async function start(
  $,
  on,
  opts: {
    approvals?: string
    selfResult?: { exitCode: number; stdout: string; stderr: string }
    self?: { terminal: string | null; worker: boolean | null; timeout?: boolean }
    selves?: { terminal: string | null; worker: boolean | null; timeout?: boolean }[]
    press?: (argv: string[]) => { exitCode: number; stdout: string; stderr: string }
  } = {},
) {
  const calls: Calls = []
  const filled: string[] = []
  const toasts: string[] = []
  const statuses: string[] = []
  const timers: unknown[] = []
  const state = { approvals: opts.approvals ?? file(entry({})) }
  on("command.register", (_, e) => ({ value: { command: e.name } }))
  on("ui.open", () => ({ value: { isPlaced: true } }))
  on("session.start", (_, e) => ({ cwd: e.cwd }))
  on("session.cwd", () => ({ value: "/repo" }))
  on("process.run", (_, e) => {
    calls.push({ argv: e.argv })
    if (e.argv[0] === "git") return { value: { exitCode: 0, stdout: "/repo/.git\n", stderr: "" } }
    if (e.argv[2]?.endsWith("/board-queries/board-approvals.ts")) {
      return { value: { exitCode: 0, stdout: APPROVALS + "\n", stderr: "" } }
    }
    const script = e.argv.find((a) => a.endsWith("bin/approvals.ts"))
    if (script) {
      const verb = e.argv[e.argv.indexOf(script) + 1]
      // selves 는 부를 때마다 앞에서 하나씩 쓰고, 마지막 것은 계속 쓴다
      const self = opts.selves ? (opts.selves.length > 1 ? opts.selves.shift() : opts.selves[0]) : opts.self
      if (verb === "self") return { value: opts.selfResult ?? { exitCode: 0, stdout: JSON.stringify(self ?? { terminal: "term_c", worker: false }) + "\n", stderr: "" } }
      if (verb === "preview") return { value: { exitCode: 0, stdout: JSON.stringify({ canApprove: true, kind: "new", after: "원문" }), stderr: "" } }
      if (verb === "press") return { value: (opts.press ?? (() => ({ exitCode: 0, stdout: "PRESS-OK msg_1\n", stderr: "" })))(e.argv) }
    }
    return { value: { exitCode: 1, stdout: "", stderr: "없음" } }
  })
  on("fs.exists", (_, e) => ({ value: e.path === APPROVALS }))
  on("fs.read", (_, e) => ({ value: e.path === APPROVALS ? state.approvals : "" }))
  on("clock.now", () => ({ value: NOW }))
  on("clock.every", (_, e) => {
    timers.push(e)
    return { value: undefined }
  })
  on("clock.after", (_, e) => {
    timers.push(e)
    return { value: undefined }
  })
  on("ui.status", (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on("ui.toast", (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on("prompt.fill", (_, e) => {
    filled.push(e.text)
    return { isFilled: true }
  })
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true })
  return { calls, filled, toasts, statuses, state, timers }
}

const presses = (calls: Calls) => calls.filter((c) => c.argv.includes("press")).map((c) => c.argv.slice(c.argv.findIndex((a) => a === "press")))

test("코디네이터만 상태 줄과 주기 조회를 시작한다", async ($, on) => {
  const h = await start($, on, { approvals: file() })
  await $.command.run({ command: "board" })
  expect(h.statuses.length).toBeGreaterThan(0)
  expect(h.timers.length).toBeGreaterThan(0)
  expect(h.calls.some(({ argv }) => argv.includes("run-current"))).toBe(true)
  const scripts = ["worker-marks.ts", "github.ts", "feedback-count.ts"]
  const missing = () => scripts.filter((script) => !h.calls.some(({ argv }) => argv.some((arg) => arg.endsWith("/" + script))))
  const until = Date.now() + 2000
  while (missing().length > 0 && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  expect(missing()).toEqual([])
})

test("worker 는 첫 판정만 하고 보드를 직접 열어도 실시간 조회를 시작하지 않는다", async ($, on) => {
  const h = await start($, on, { approvals: file(), self: { terminal: "term_w", worker: true } })
  await $.command.run({ command: "board" })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /로컬 보드/ })).toBeTruthy()
  await ui.unmount()
  expect(h.statuses).toEqual([])
  expect(h.timers).toEqual([])
  expect(h.calls.filter(({ argv }) => argv.includes("self"))).toHaveLength(1)
  expect(h.calls.filter(({ argv }) => argv[0] === "orca" || argv[0] === "gh" || argv.some((arg) => /\/(worker-marks|github|merge-queue)\.ts$/.test(arg)))).toEqual([])
})

test("열린 대기가 있으면 상자와 상태 줄에 보이고 24시간 넘은 대기의 시간은 노랑이다", async ($, on) => {
  const h = await start($, on, { approvals: file(entry({}), entry({ id: "old", version: 4, createdAt: "2026-11-09T09:00:00+09:00" }), entry({ id: "done", version: 5, state: "approved" })) })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /^승인 대기  2$/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /361 마무리 댓글 등록/ })).toBeTruthy()
  expect(h.statuses.some((s) => s.includes("승인 2"))).toBe(true)
  expect((await ui.find({ type: "Text", text: /^1일$/ })).props.color).toBe("yellow")
  expect((await ui.find({ type: "Text", text: /^30분$/ })).props.color).toBeUndefined()
  await ui.unmount()
})

test("열린 대기가 없으면 상자도 상태 줄의 「승인 n」 도 없다", async ($, on) => {
  const h = await start($, on, { approvals: file(entry({ state: "used" })) })
  expect(h.statuses.some((s) => s.includes("승인"))).toBe(false)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /승인 대기/ })).toBeFalsy()
  await ui.unmount()
})

test("승인 파일 꼴이 틀리면 같은 오류를 보이고 버튼은 그리지 않는다", async ($, on) => {
  const h = await start($, on, { approvals: '{"seq":1}' })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /^승인 대기를 읽지 못했어요: 승인 파일 꼴이 틀려요$/ })).toBeTruthy()
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeFalsy()
  expect(h.statuses.some((s) => s.includes("승인"))).toBe(false)
  await ui.unmount()
})

test("worker 가 아닌 창은 「승인」, 「고쳐 달라」 를 그리고 worker 창은 버튼 없이 안내만 보인다", async ($, on) => {
  await start($, on, { self: { terminal: "term_c", worker: false } })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeTruthy()
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:revise" })).toBeTruthy()
  await ui.unmount()
})

for (const self of [
  { terminal: "term_w", worker: true },
  { terminal: "term_w", worker: null },
]) {
  test(`worker ${self.worker === null ? "여부를 모르는" : "터미널의"} 창은 승인 대기와 안내만 보이고 버튼이 없다`, async ($, on) => {
    const h = await start($, on, { self })
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    const reason = self.worker ? /worker=true/ : /worker 여부를 판정하지 못했어요 \(worker=null\)/
    expect(await ui.find({ type: "Text", text: reason })).toBeTruthy()
    expect(await ui.find({ type: "Text", text: /터미널 term_w .*종료 코드 0 .*ms .*플러그인/ })).toBeTruthy()
    expect(await ui.find({ type: "Text", text: /361 마무리 댓글 등록/ })).toBeTruthy()
    // worker 창만 「코디네이터 창이나 다른 창」 이다. 모르면 곧 다시 확인한다고 알린다
    const guide = await ui.find({ type: "Text", text: /코디네이터 창이나 다른 창에서 누르세요/ })
    const unknown = await ui.find({ type: "Text", text: /^누를 수 있는 창인지 확인하지 못했어요. 곧 다시 확인해요$/ })
    expect(Boolean(guide)).toBe(self.worker === true)
    expect(Boolean(unknown)).toBe(self.worker === null)
    expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeFalsy()
    expect(await ui.find({ type: "Button", key: "approval:post-1:3:revise" })).toBeFalsy()
    expect(presses(h.calls)).toEqual([])
    await ui.unmount()
  })
}

test("worker 판정이 Orca 지연으로 모름이면 걸린 시간과 곧 다시 확인한다는 안내를 보이고 짧은 간격으로 한 번만 다시 확인한다", async ($, on) => {
  const h = await start($, on, { self: { terminal: "term_c", worker: null, timeout: true } })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /^Orca 응답이 늦어 누를 수 있는 창인지 확인하지 못했어요 \(\d+초\). 곧 다시 확인해요$/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /worker=null, Orca 시간 초과/ })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /코디네이터 창이나 다른 창에서 누르세요/ })).toBeFalsy()
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeFalsy()
  // 짧은 간격의 다시 확인은 한 번만 건다. 계속 모르면 그 뒤는 60초 주기 조회에 맡긴다
  expect(h.timers.filter((t) => (t as { ms?: number }).ms === 10000)).toHaveLength(1)
  expect(h.calls.filter(({ argv }) => argv.includes("self")).length).toBeGreaterThan(1)
  await ui.unmount()
})

test("Orca 지연으로 모르던 창이 다시 확인에서 worker 가 아니면 「승인」 을 그린다", async ($, on) => {
  const h = await start($, on, {
    selves: [
      { terminal: "term_c", worker: null, timeout: true },
      { terminal: "term_c", worker: false, timeout: false },
    ],
  })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(h.timers.filter((t) => (t as { ms?: number }).ms === 10000)).toHaveLength(1)
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeTruthy()
  expect(await ui.find({ type: "Text", text: /Orca 응답이 늦어/ })).toBeFalsy()
  await ui.unmount()
})

for (const { result, reason } of [
  { result: { exitCode: 0, stdout: "broken", stderr: "" }, reason: /조회 결과를 JSON으로 읽지 못했어요 .*종료 코드 0/ },
  { result: { exitCode: 1, stdout: "", stderr: "STALE-BUNDLE orch: old\n시간 초과 40초\n다음 줄" }, reason: /self 조회 실패: 시간 초과 40초 .*종료 코드 1/ },
]) {
  test(`self 조회 오류를 표시하고 버튼을 숨긴다: ${reason}`, async ($, on) => {
    await start($, on, { selfResult: result })
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
    expect(await ui.find({ type: "Text", text: reason })).toBeTruthy()
    expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeFalsy()
    await ui.unmount()
  })
}

test("「승인」 을 누르면 press 를 부르고 성공하면 상자에서 빠진다", async ($, on) => {
  let h: Awaited<ReturnType<typeof start>>
  h = await start($, on, {
    press: () => {
      h.state.approvals = file(entry({ state: "approved" }))
      return { exitCode: 0, stdout: "PRESS-OK msg_1\n", stderr: "" }
    },
  })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await ui.press({ key: "approval:post-1:3:approve" })
  expect(presses(h.calls)).toEqual([["press", "post-1", "3", "approve", "--origin", "engine", "--repo", "/repo", "--file", APPROVALS, "--sha", "x"]])
  expect(h.toasts).toContain("승인을 보내는 중이에요: 361 마무리 댓글 등록")
  expect(h.toasts).toContain("승인을 보냈어요: 361 마무리 댓글 등록")
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeFalsy()
  expect(await ui.find({ type: "Text", text: /승인 대기/ })).toBeFalsy()
  await ui.unmount()
})

test("예전 화면의 버튼은 스크립트가 거절하고 toast 가 스펙 문구이며 상자는 그대로다", async ($, on) => {
  const h = await start($, on, { press: () => ({ exitCode: 1, stdout: "", stderr: "내용이 바뀌었어요\n" }) })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await ui.press({ key: "approval:post-1:3:approve" })
  expect(h.toasts).toContain("내용이 바뀌었어요. 새 미리보기를 확인하세요")
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:approve" })).toBeTruthy()
  await ui.unmount()
})

test("real 대기는 대상 환경, 바꿀 것, 되돌리는 법을 빨강으로 보이고 두 번 눌러야 신호가 간다", async ($, on) => {
  const h = await start($, on, {
    approvals: file(entry({ id: "real-1", kind: "real", real: { target: "운영 | 실제 대상", change: "전환\n기존 연결 종료", rollback: "수동 복원. 먼저 서비스를 중지하세요." } })),
  })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  for (const text of [/대상 환경: 운영 \| 실제 대상/, /바꿀 것: 전환\n기존 연결 종료/, /되돌리는 법: 수동 복원\. 먼저 서비스를 중지하세요\./])
    expect((await ui.find({ type: "Text", text })).props.color).toBe("red")
  await ui.press({ key: "approval:real-1:3:approve" })
  expect(presses(h.calls)).toEqual([])
  expect(h.toasts.some((t) => t.startsWith("real 에 씁니다. 10초 안에 승인을 한 번 더 누르세요"))).toBe(true)
  expect(await ui.find({ type: "Text", text: /10초 안에 「승인」 을 한 번 더 누르세요/ })).toBeTruthy()
  expect((await ui.find({ type: "Button", key: "approval:real-1:3:approve" })).props.label).toBe("⚠ 한 번 더 누르세요")
  await ui.press({ key: "approval:real-1:3:approve" })
  expect(presses(h.calls)).toHaveLength(1)
  expect(presses(h.calls)[0].slice(0, 4)).toEqual(["press", "real-1", "3", "approve"])
  await ui.unmount()
})

test("「고쳐 달라」 는 글칸을 열고, 빈 글은 아무것도 부르지 않고 글을 적으면 --note 로 부른다", async ($, on) => {
  const h = await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Input" })).toBeFalsy()
  await ui.press({ key: "approval:post-1:3:revise" })
  // 「고쳐 달라」 버튼은 글칸만 열고 승인이든 고쳐 달라든 press 를 부르지 않는다
  expect(presses(h.calls)).toEqual([])
  const input = await ui.find({ type: "Input", key: "approval-note:post-1:3" })
  expect(input.props.label).toBe("고칠 내용")
  await ui.input({ key: "approval-note:post-1:3", text: "   " })
  expect(presses(h.calls)).toEqual([])
  expect(await ui.find({ type: "Input", key: "approval-note:post-1:3" })).toBeTruthy()
  await ui.input({ key: "approval-note:post-1:3", text: "제목을 짧게" })
  expect(presses(h.calls)).toEqual([["press", "post-1", "3", "revise", "--origin", "engine", "--repo", "/repo", "--file", APPROVALS, "--sha", "x", "--note=제목을 짧게"]])
  expect(h.toasts).toContain("고쳐 달라를 보냈어요: 361 마무리 댓글 등록")
  await ui.unmount()
})

const COMMAND = entry({ id: "cmd-1", kind: "command", preview: null, command: "orch ship --approve", then: null })

test("외부 게시만 보내지 않음을 보이고 이유를 비우거나 적어 한 번에 제출한다", async ($, on) => {
  const otherCards = [
    { ...COMMAND, version: 5 },
    entry({ id: "spec-1", version: 6, kind: "spec" }),
    entry({ id: "step-1", version: 7, kind: "step" }),
    entry({ id: "real-1", version: 8, kind: "real" }),
  ]
  let h: Awaited<ReturnType<typeof start>>
  const open = [entry({}), entry({ id: "post-2", version: 4 })]
  h = await start($, on, {
    approvals: file(...open, ...otherCards),
    press: (argv) => {
      h.state.approvals = file(...otherCards, ...open.filter((card) => !argv.includes(card.id)))
      if (argv.includes("post-2")) h.state.approvals = file(...otherCards)
      return { exitCode: 0, stdout: "PRESS-OK msg_1\n", stderr: "" }
    },
  })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  for (const card of otherCards) expect(await ui.find({ type: "Button", key: `approval:${card.id}:${card.version}:decline` })).toBeFalsy()
  await ui.press({ key: "approval:post-1:3:decline" })
  expect(presses(h.calls)).toHaveLength(0)
  expect((await ui.find({ type: "Input", key: "approval:post-1:3:decline-note" })).props.label).toBe("이유 (선택)")
  await ui.input({ key: "approval:post-1:3:decline-note", text: "" })
  expect(await ui.find({ type: "Button", key: "approval:post-1:3:decline" })).toBeFalsy()
  await ui.press({ key: "approval:post-2:4:decline" })
  await ui.input({ key: "approval:post-2:4:decline-note", text: "게시 보류" })
  expect(presses(h.calls)).toEqual([
    ["press", "post-1", "3", "decline", "--origin", "engine", "--repo", "/repo", "--file", APPROVALS, "--sha", "x"],
    ["press", "post-2", "4", "decline", "--origin", "engine", "--repo", "/repo", "--file", APPROVALS, "--sha", "x", "--note=게시 보류"],
  ])
  await ui.unmount()
})

test("거절 폼을 카드별로 열고 실패한 버전이 목록에 남아 있으면 다시 제출한다", async ($, on) => {
  const h = await start($, on, {
    approvals: file(entry({}), entry({ id: "post-2", version: 4 })),
    press: () => ({ exitCode: 1, stdout: "", stderr: "Orca가 거절 신호를 받지 않았어요. 이 카드에서 다시 제출할 수 있어요\n" }),
  })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await ui.press({ key: "approval:post-1:3:decline" })
  await ui.press({ key: "approval:post-2:4:revise" })
  expect(await ui.find({ type: "Input", key: "approval:post-1:3:decline-note" })).toBeFalsy()
  expect(await ui.find({ type: "Input", key: "approval-note:post-2:4" })).toBeTruthy()
  await ui.press({ key: "approval:post-1:3:decline" })
  await ui.input({ key: "approval:post-1:3:decline-note", text: "게시 보류" })
  expect(h.toasts.some((toast) => toast.includes("다시 제출할 수 있어요"))).toBe(true)
  await ui.input({ key: "approval:post-1:3:decline-note", text: "게시 보류" })
  expect(presses(h.calls)).toHaveLength(2)
  await ui.unmount()
})

test("command 대기는 올린 터미널의 창에서 명령 채우기를 그리고 누르면 입력란에 ! 명령을 채운다", async ($, on) => {
  const h = await start($, on, { approvals: file(COMMAND), self: { terminal: "term_c", worker: false } })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Button", key: "approval:cmd-1:3:approve" })).toBeFalsy()
  await ui.press({ key: "approval:cmd-1:3:fill" })
  expect(h.filled).toEqual(["! orch ship --approve"])
  expect(presses(h.calls)).toEqual([])
  await ui.unmount()
})

test("command 대기는 다른 터미널의 창에 명령 글만 보이고 버튼이 없다", async ($, on) => {
  const h = await start($, on, { approvals: file(COMMAND), self: { terminal: "term_other", worker: false } })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Button", key: "approval:cmd-1:3:fill" })).toBeFalsy()
  expect(await ui.find({ type: "Text", text: /orch ship --approve/ })).toBeTruthy()
  expect(h.filled).toEqual([])
  await ui.unmount()
})

test("상세 보고서는 원문을 다시 대조하고 파일을 직접 열거나 승인하지 않는다", async ($, on) => {
  const h = await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  await ui.press({ key: "approval:post-1:3:open" })
  expect(h.calls.filter((c) => c.argv.includes("preview")).length).toBeGreaterThan(1)
  expect(h.calls.some((c) => c.argv[0] === "sh")).toBe(false)
  expect(presses(h.calls)).toEqual([])
  await ui.unmount()
})

test("게시 대상 링크는 누를 수 있는 링크로 보이고 https 가 아닌 주소는 그리지 않는다", async ($, on) => {
  await start($, on, { approvals: file(entry({ links: ["https://github.com/o/r/pull/9", "http://example.com/x", "javascript:alert(1)"] })) })
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  const link = await ui.find({ type: "Link", text: "↗ https://github.com/o/r/pull/9" })
  expect(link?.props.href).toBe("https://github.com/o/r/pull/9")
  expect(await ui.find({ type: "Link", text: /example\.com/ })).toBeFalsy()
  expect(await ui.find({ type: "Link", text: /javascript/ })).toBeFalsy()
  await ui.unmount()
})

test("링크 칸이 없는 옛 승인 기록도 링크 없이 그대로 그린다", async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" })
  expect(await ui.find({ type: "Text", text: /361 마무리 댓글 등록/ })).toBeTruthy()
  expect(await ui.find({ type: "Link", text: /^↗ / })).toBeFalsy()
  await ui.unmount()
})
