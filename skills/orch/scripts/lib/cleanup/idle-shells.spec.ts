// lib/cleanup/idle-shells.ts 의 판정과 loginShell 을 순수 입력으로 본다. Orca, ps 는 부르지 않는다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { withRun } from "../proc.ts"
import { closeHint, closeRechecked, endedShellVerdict, idleShellVerdict, loginShell, orcaTerminals, holderRows, ptyKeepReason } from "./idle-shells.ts"
import type { Holder, ShellTerminal } from "./idle-shells.ts"

const PATH = "/w/repo/worktrees/feat"
const shell = (handle: string, extra: ShellTerminal = {}): ShellTerminal => ({ handle, worktreePath: PATH, title: "Terminal 1", ...extra })

// 재부팅한 뒤 Orca 목록에 남은, 셸이 끝난 탭
const tab = (handle: string, extra: ShellTerminal = {}): ShellTerminal =>
  shell(handle, { ptyId: null, incarnationId: null, connected: false, writable: false, lastOutputAt: null, preview: "", verdict: "exited", ...extra })

const zsh = (pid: string, hasChildren = false): Holder => ({ pid, command: "-zsh", hasChildren })

describe("loginShell", () => {
  test("argv[0] 이 - 로 시작하는 셸만 로그인 셸이다", () => {
    assert.equal(loginShell("-zsh"), true)
    assert.equal(loginShell("-/bin/zsh"), true)
    assert.equal(loginShell("  -bash --foo"), true)
    assert.equal(loginShell("zsh"), false)
    assert.equal(loginShell("-node"), false)
    assert.equal(loginShell("node server.js"), false)
  })
})

describe("orcaTerminals", () => {
  test("잘린 목록은 읽지 못한 것이다", () => {
    const answer = (result: object) => () => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
    assert.deepEqual(withRun(answer({ terminals: [shell("t1")], truncated: false }), orcaTerminals), [shell("t1")])
    assert.equal(withRun(answer({ terminals: [shell("t1")], truncated: true }), orcaTerminals), null)
  })
})

describe("idleShellVerdict", () => {
  test("자식 없는 로그인 셸만 쥐었으면 그 경로의 터미널을 모두 닫는다", () => {
    const terminals = [shell("t1"), shell("t2"), { handle: "other", worktreePath: "/w/elsewhere" }]
    assert.deepEqual(idleShellVerdict({ path: PATH, terminals, holders: [zsh("1"), zsh("2")] }), { close: ["t1", "t2"], exited: [] })
  })

  test("셸이 끝난 탭만 남았고 쓰는 프로세스가 없으면 그 탭을 닫는다", () => {
    assert.deepEqual(idleShellVerdict({ path: PATH, terminals: [tab("t1"), tab("t2")], holders: [] }), { close: ["t1", "t2"], exited: ["t1", "t2"] })
  })

  test("빈 셸과 끝난 탭이 섞였으면 셸만 프로세스와 견주고 함께 닫는다", () => {
    assert.deepEqual(idleShellVerdict({ path: PATH, terminals: [shell("t1"), tab("t2")], holders: [zsh("1")] }), { close: ["t1", "t2"], exited: ["t2"] })
  })

  const UNSEEN = "터미널의 셸이 그 경로에서 보이지 않는다. 연결만 끊겼거나 작업 폴더를 옮긴 셸일 수 있다"

  // 머리 주석의 판정 순서대로 남길 이유를 낸다
  const keeps: { name: string; terminals: ShellTerminal[]; holders: Holder[]; claimed?: Set<unknown>; want: string }[] = [
    { name: "그 경로의 터미널이 없다", terminals: [{ handle: "x", worktreePath: "/w/elsewhere" }], holders: [zsh("1")], want: "그 경로에 Orca 터미널이 없다" },
    { name: "에이전트 터미널이 있다", terminals: [shell("t1", { agentIdentity: { agent: "claude" } })], holders: [zsh("1")], want: `에이전트 터미널 t1. ${closeHint(["t1"])}` },
    { name: "살아 있는 worker 터미널이다", terminals: [shell("t1")], holders: [zsh("1")], claimed: new Set(["t1"]), want: "worker 터미널 t1. 그 worker 가 끝나면 닫을 수 있다" },
    { name: "쥔 프로세스가 없다", terminals: [shell("t1")], holders: [], want: `${UNSEEN}(터미널 t1). ${closeHint(["t1"])}` },
    { name: "자식이 있는 셸", terminals: [shell("t1")], holders: [zsh("1", true)], want: `자식이 있는 셸 1(터미널 t1). ${closeHint(["t1"])}` },
    {
      name: "셸이 아닌 프로세스",
      terminals: [shell("t1")],
      holders: [{ pid: "9", command: "/usr/bin/node server.js", hasChildren: false }],
      want: `셸이 아닌 프로세스 9 node(터미널 t1). ${closeHint(["t1"])}`,
    },
    {
      name: "셸 수가 터미널 수보다 적다",
      terminals: [shell("t1"), shell("t2")],
      holders: [zsh("1")],
      want: `셸 수가 터미널 수보다 적다. 작업 폴더를 옮긴 터미널이 있다(터미널 t1, t2). ${closeHint(["t1", "t2"])}`,
    },
    { name: "연결만 끊긴 터미널", terminals: [shell("t1", { connected: false })], holders: [], want: `${UNSEEN}(터미널 t1). ${closeHint(["t1"])}` },
    { name: "연결만 끊긴 터미널과 끝난 탭", terminals: [shell("t1", { connected: false }), tab("t2")], holders: [], want: `${UNSEEN}(터미널 t1). ${closeHint(["t1"])}` },
    { name: "연결된 터미널에 끝났다는 값이 있다", terminals: [tab("t1", { connected: true })], holders: [], want: `${UNSEEN}(터미널 t1). ${closeHint(["t1"])}` },
    { name: "끝난 탭과 일하는 셸", terminals: [tab("t1"), shell("t2")], holders: [zsh("1", true)], want: `자식이 있는 셸 1(터미널 t2). ${closeHint(["t2"])}` },
    { name: "셸이 끝난 에이전트 터미널", terminals: [tab("t1", { agentIdentity: "claude" })], holders: [], want: `에이전트 터미널 t1. ${closeHint(["t1"])}` },
    { name: "셸이 끝난 살아 있는 worker 의 터미널", terminals: [tab("t1")], holders: [], claimed: new Set(["t1"]), want: "worker 터미널 t1. 그 worker 가 끝나면 닫을 수 있다" },
    {
      name: "끝난 탭뿐인데 다른 프로세스가 경로를 쓴다",
      terminals: [tab("t1")],
      holders: [zsh("1")],
      want: "Orca 터미널 t1 은 셸이 끝난 탭인데 다른 프로세스가 그 경로를 쓴다(pid 1). 그 프로세스를 끝낸다",
    },
    { name: "프로세스를 읽지 못했다", terminals: [tab("t1")], holders: [{ pid: "?", command: "", hasChildren: false, unread: true }], want: "그 경로를 쓰는 프로세스를 읽지 못했다" },
  ]
  for (const item of keeps) {
    test(`남긴다: ${item.name}`, () => {
      assert.deepEqual(idleShellVerdict({ path: PATH, terminals: item.terminals, holders: item.holders, claimed: item.claimed }), { keep: item.want })
    })
  }

  test("에이전트 판정이 worker 판정보다 먼저다", () => {
    const verdict = idleShellVerdict({ path: PATH, terminals: [shell("t1", { agentIdentity: "codex" })], holders: [zsh("1")], claimed: new Set(["t1"]) })
    assert.deepEqual(verdict, { keep: `에이전트 터미널 t1. ${closeHint(["t1"])}` })
  })
})

describe("closeRechecked", () => {
  const verdict = { close: ["t1", "t2"], exited: ["t2"] }

  // 목록을 차례로 돌려주며 닫는다. 닫은 핸들과 남길 이유를 낸다
  function run(chosen: { close: string[]; exited: string[] }, ...lists: (ShellTerminal[] | null)[]): { closed: string[]; kept: string | null } {
    const closed: string[] = []
    const kept = closeRechecked(
      chosen,
      (handle) => void closed.push(handle),
      () => (lists.length ? lists.shift()! : assert.fail("더 읽었다")),
    )
    assert.equal(lists.length, 0, "닫을 때마다 바로 앞에서 읽는다")
    return { closed, kept }
  }

  test("여전히 끝난 탭이면 하나씩 닫고, 그사이 사라진 터미널은 뺀다", () => {
    assert.deepEqual(run(verdict, [shell("t1"), tab("t2")], [tab("t2")]), { closed: ["t1", "t2"], kept: null })
    assert.deepEqual(run(verdict, [shell("t1")], []), { closed: ["t1"], kept: null })
  })

  test("그사이 셸이나 에이전트가 다시 열렸거나 목록을 읽지 못하면 아무것도 닫지 않는다", () => {
    const cases: [ShellTerminal[] | null, RegExp][] = [
      [[shell("t1"), shell("t2", { connected: true })], /셸이 다시 열렸다\(터미널 t2\)/],
      [[shell("t1"), tab("t2", { agentIdentity: "claude" })], /터미널 t2/],
      [null, /^터미널 목록 조회 실패$/],
    ]
    for (const [listed, want] of cases) {
      const { closed, kept } = run(verdict, listed)
      assert.deepEqual(closed, [])
      assert.match(kept ?? "", want)
    }
  })

  test("앞 탭을 닫는 동안 뒤 탭의 셸이 다시 열렸거나 목록을 읽지 못하면 뒤 탭은 닫지 않고 멈춘다", () => {
    const tabs = { close: ["t1", "t2", "t3"], exited: ["t1", "t2", "t3"] }
    const first = [tab("t1"), tab("t2"), tab("t3")]
    // 바로 다음 차례가 아닌 탭이 살아나도 멈춘다
    for (const again of ["t2", "t3"]) {
      const { closed, kept } = run(
        tabs,
        first,
        ["t2", "t3"].map((one) => (one === again ? shell(one, { connected: true }) : tab(one))),
      )
      assert.deepEqual(closed, ["t1"])
      assert.match(kept ?? "", new RegExp(`다시 열렸다\\(터미널 ${again}\\)`))
    }
    assert.deepEqual(run(tabs, first, null), { closed: ["t1"], kept: "터미널 목록 조회 실패" })
  })

  test("끝난 탭이 없으면 목록을 다시 읽지 않는다", () => {
    assert.deepEqual(run({ close: ["t1", "t2"], exited: [] }), { closed: ["t1", "t2"], kept: null })
  })
})

describe("endedShellVerdict", () => {
  const row = (over: Record<string, unknown> = {}, resource: Record<string, unknown> = {}) => ({
    runId: "run_a",
    dispatchId: "ctx_1",
    dispatchStatus: "completed",
    workerState: "succeeded",
    agentTerminalHandle: "t1",
    resource: { worktreeId: `r::${PATH}`, terminalHandle: "t1", ownershipState: "owned", ...resource },
    ...over,
  })
  const verdict = (...rows: Record<string, unknown>[]) => endedShellVerdict({ path: PATH, handle: "t1", launched: new Set(["ctx_1"]), rows })

  test("띄운 dispatch 가 모두 끝나고 Orca 가 orch 의 것으로 적은 터미널이면 그 dispatch 를 낸다", () => {
    assert.deepEqual(verdict(row(), row({ dispatchId: "ctx_2" })), { dispatches: ["ctx_1", "ctx_2"] })
  })

  const keeps: [string, Record<string, unknown>[], RegExp][] = [
    [
      "그 워크트리에 살아 있는 dispatch 가 있다",
      [row(), row({ dispatchId: "ctx_2", dispatchStatus: "running", workerState: "working", agentTerminalHandle: "t2" }, { terminalHandle: "t2" })],
      /살아 있는 dispatch \(ctx_2\)/,
    ],
    ["다른 폴더로 적혔어도 그 터미널에서 도는 dispatch 가 있다", [row(), row({ dispatchId: "ctx_2", dispatchStatus: "running" }, { worktreeId: "r::/w/elsewhere" })], /살아 있는 dispatch \(ctx_2\)/],
    ["끊긴 dispatch 를 이어 갈 수 있다", [row({ dispatchStatus: "failed", workerState: "failed", projection: { stage: { detail: "process_exited" } } })], /끊긴 dispatch/],
    ["띄운 dispatch 가 목록에 없다", [row({ dispatchId: "ctx_other" })], /worker 목록에서 찾지 못했다/],
    ["끝난 뒤 사람이 입력했다", [row({}, { ownershipState: "user_owned", retainedReason: "user_takeover" })], /user_owned, user_takeover/],
    ["앞 dispatch 때 사람이 입력했다", [row(), row({ dispatchId: "ctx_0" }, { ownershipState: "user_owned" })], /user_owned/],
    ["이어 쓴 터미널이라 입력을 알 수 없다", [row({}, { ownershipState: "external", retainedReason: "external_terminal" })], /external/],
    ["사용자가 남기기로 했다", [row({}, { retainedReason: "user_requested" })], /user_requested/],
    ["소유 상태가 없다", [row({}, { ownershipState: undefined })], /소유 상태 없음/],
  ]
  for (const [name, rows, why] of keeps) {
    test(`남긴다: ${name}`, () => {
      const got = verdict(...rows)
      assert.match("keep" in got ? got.keep : "", why)
    })
  }
})

describe("터미널과 작업 폴더를 쓰는 셸의 관계", () => {
  const terminal = shell("t", { ptyId: "s" })
  const tree = "20 1 /usr/bin/login -pfl user\n21 20 -/bin/zsh -l"
  function proof(ps = tree, sessions = new Map([["s", "20"]]), terminals = [terminal], pids = ["21"]) {
    const holders = withRun(
      () => ({ code: 0, stdout: ps, stderr: "", timedOut: false }),
      () => holderRows(pids),
    )
    return ptyKeepReason(terminals, holders!, sessions)
  }

  test("진단이 셸 또는 그 셸만 띄운 로그인 프로세스를 가리키면 허용한다", () => {
    assert.equal(proof(tree, new Map([["s", "21"]])), null)
    assert.equal(proof(), null)
  })

  for (const [why, ps] of [
    ["다른 폴더에 형제 프로세스가 있다", tree + "\n22 20 sleep 1"],
    ["셸에서 명령을 실행한다", tree + "\n22 21 vim"],
    ["부모가 다른 프로그램이다", tree.replace("/usr/bin/login", "/tmp/login")],
    ["부모 정보가 없다", "21 20 -zsh"],
    ["직계 자식이 아니다", tree.replace("21 20", "22 20 sh\n21 22")],
    ["로그인 셸이 아니다", tree.replace("-/bin/zsh", "zsh")],
  ])
    test(`셸을 남긴다. ${why}`, () => assert.ok(proof(ps)))

  test("같은 부모나 셸을 다른 세션이 가리키거나 같은 세션을 두 터미널이 쓰면 남긴다", () => {
    for (const other of ["20", "21"])
      assert.ok(
        proof(
          tree,
          new Map([
            ["s", "20"],
            ["other", other],
          ]),
        ),
      )
    assert.ok(proof(tree, undefined, [terminal, shell("other", { ptyId: "s" })]))
  })

  test("다른 워크트리의 자식 대신 이 폴더에 있는 별개 셸로 증명하지 않는다", () => {
    assert.ok(proof(tree + "\n31 1 -zsh", undefined, undefined, ["31"]))
  })
})
