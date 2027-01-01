// 열린 메인이 있는 저장소만 작업보드 선택지로 남기는지 가짜 입력으로 본다.
// Orca 와 git 을 실제로 띄우지 않는다. 페이지 조회와 주 체크아웃 합치기만 주입한 명령으로 확인한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, describe, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { RunEntry } from "../../core/loop-runs.schema.ts"
import type { TerminalFact } from "../../core/main-coordinator.ts"
import { real } from "../../lib/fs.ts"
import { registeredCheckoutRows, runCoordinators } from "../../lib/coordinator/main-coordinator.ts"
import { withRun } from "../../lib/proc.ts"
import type { Runner } from "../../lib/proc.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { createBoardRepos, createLiveBoardRepos } from "./board-repos.ts"
import { openMainRuns, readOpenMains } from "./read.ts"
import type { OpenMainDeps } from "./read.ts"
import { runOffThread } from "./thread.ts"

const root = "/virtual/order-shop"
const runId = "run_secret"
const handle = "term_secret"

let dir = ""
const refused: string[][] = []
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  assert.deepEqual(refused.splice(0), [], "가짜가 답하지 않은 명령을 띄우려 했다")
})

function shop(runs: string[], label = "예제 주문", checkout = root) {
  return { root: checkout, label, runs }
}

function entry(run: string, at: string, terminal: string | null = null): RunEntry {
  return { run, specs_dir: null, registered_at: at, coordinator_terminal: terminal }
}

function fact(id: string, connected = true): TerminalFact {
  return { handle: id, agent: true, connected }
}

function listedRepos(source: () => Promise<unknown>, timeoutMs?: number) {
  return createBoardRepos(source, timeoutMs === undefined ? undefined : { timeoutMs })
}

describe("선택 키", () => {
  test("같은 구성은 키와 버전을 유지하고, 구성이 바뀌면 키는 두고 버전만 새로 준다", async () => {
    let runs = ["run_a"]
    const repos = listedRepos(async () => ({ ok: true, repos: [shop(runs)] }))
    const first = await repos.list()
    if (!first.ok) throw new Error("첫 목록이 실패했다")
    runs = ["run_a", "run_b"]
    const second = await repos.list()
    if (!second.ok) throw new Error("둘째 목록이 실패했다")
    assert.equal(second.repos.length, 1)
    assert.equal(second.repos[0].key, first.repos[0].key)
    assert.notEqual(second.repos[0].version, first.repos[0].version)
    const stale = await repos.resolve(first.repos[0].key, first.repos[0].version)
    assert.deepEqual(stale, { ok: false, kind: "changed" })
    const fresh = await repos.resolve(second.repos[0].key, second.repos[0].version)
    assert.deepEqual(fresh, { ok: true, root, runs: ["run_a", "run_b"] })
    const same = await repos.list()
    if (!same.ok) throw new Error("같은 구성의 다시 읽기가 실패했다")
    assert.equal(same.repos[0].version, second.repos[0].version)
  })

  test("마지막 메인이 빠졌다가 돌아오면 새 키를 주고 닫힌 키는 다시 쓰지 않는다", async () => {
    let open = true
    const repos = listedRepos(async () => ({ ok: true, repos: open ? [shop(["run_a"])] : [] }))
    const first = await repos.list()
    if (!first.ok) throw new Error("첫 목록이 실패했다")
    const closedKey = first.repos[0].key
    open = false
    assert.deepEqual(await repos.list(), { ok: true, repos: [] })
    open = true
    const again = await repos.list()
    if (!again.ok) throw new Error("다시 연 목록이 실패했다")
    assert.notEqual(again.repos[0].key, closedKey)
    assert.deepEqual(await repos.resolve(closedKey, first.repos[0].version), { ok: false, kind: "missing" })
    const resolved = await repos.resolve(again.repos[0].key, again.repos[0].version)
    assert.deepEqual(resolved, { ok: true, root, runs: ["run_a"] })
  })

  test("다른 목록 인스턴스의 키와 경로처럼 보이는 입력은 저장소를 열지 않는다", async () => {
    const calls: unknown[][] = []
    const source = (...args: unknown[]) => {
      calls.push(args)
      return Promise.resolve({ ok: true, repos: [shop(["run_a"])] })
    }
    const first = createBoardRepos(source)
    const second = createBoardRepos(source)
    const listed = await first.list()
    if (!listed.ok) throw new Error("목록이 실패했다")
    assert.deepEqual(await second.resolve(listed.repos[0].key, listed.repos[0].version), { ok: false, kind: "missing" })
    assert.deepEqual(await first.resolve(root, "1"), { ok: false, kind: "missing" })
    assert.deepEqual(await first.resolve(runId, listed.repos[0].version), { ok: false, kind: "missing" })
    assert.ok(calls.every((args) => args.length === 0))
  })

  test("같은 표시명은 서버가 기억한 번호로 구분하고, 하나만 남으면 번호를 붙이지 않는다", async () => {
    const left = shop(["run_a"], "예제 주문", "/virtual/order-a")
    const right = shop(["run_b"], "예제 주문", "/virtual/order-b")
    const third = shop(["run_c"], "예제 주문", "/virtual/order-c")
    let rows = [left, right]
    const repos = listedRepos(async () => ({ ok: true, repos: rows }))
    const both = await repos.list()
    if (!both.ok) throw new Error("동명 목록이 실패했다")
    assert.deepEqual(
      both.repos.map((row) => row.label),
      ["예제 주문 1", "예제 주문 2"],
    )
    rows = [left]
    const alone = await repos.list()
    if (!alone.ok) throw new Error("하나 남은 목록이 실패했다")
    assert.equal(alone.repos[0].label, "예제 주문")
    rows = [right, left]
    const swapped = await repos.list()
    if (!swapped.ok) throw new Error("순서를 바꾼 목록이 실패했다")
    assert.deepEqual(
      swapped.repos.map((row) => row.label),
      ["예제 주문 2", "예제 주문 1"],
    )
    rows = [left, third]
    const added = await repos.list()
    if (!added.ok) throw new Error("새 동명 목록이 실패했다")
    assert.deepEqual(
      added.repos.map((row) => row.label),
      ["예제 주문 1", "예제 주문 3"],
    )
  })

  test("이미 있는 표시명과 겹치는 번호는 건너뛰고, 순서가 바뀌어도 같은 저장소의 번호를 유지한다", async () => {
    const rows = [shop(["run_a"], "예제", "/virtual/order-a"), shop(["run_b"], "예제", "/virtual/order-b"), shop(["run_c"], "예제 1", "/virtual/order-c")]
    let order = rows
    const repos = listedRepos(async () => ({ ok: true, repos: order }))
    const listed = await repos.list()
    if (!listed.ok) throw new Error("겹치는 이름 목록이 실패했다")
    assert.deepEqual(
      listed.repos.map((row) => row.label),
      ["예제 2", "예제 3", "예제 1"],
    )
    const byRoot = new Map<string, string>()
    for (const row of listed.repos) {
      const resolved = await repos.resolve(row.key, row.version)
      if (!resolved.ok) throw new Error("표시명 확인 조회가 실패했다")
      byRoot.set(resolved.root, row.label)
    }
    order = [...rows].reverse()
    const flipped = await repos.list()
    if (!flipped.ok) throw new Error("순서를 바꾼 목록이 실패했다")
    for (const row of flipped.repos) {
      const resolved = await repos.resolve(row.key, row.version)
      if (!resolved.ok) throw new Error("순서 변경 뒤 조회가 실패했다")
      assert.equal(row.label, byRoot.get(resolved.root))
    }
  })

  test("Run, 터미널, 작업 식별자로 된 표시명과 폴더 이름은 화면에 두지 않는다", async () => {
    const repos = listedRepos(async () => ({
      ok: true,
      repos: [
        shop(["run_a"], "run_0123456789ab", "/virtual/order-shop"),
        shop(["run_b"], "term_abcdef12-1234", "/virtual/pay-shop"),
        shop(["run_c"], "ctx_01234567", "/virtual/ctx_89abcdef"),
        shop(["run_d"], "run_secret", "/virtual/stock-shop"),
        shop(["run_e"], "run_01234567", "/virtual/run_89abcdef"),
        shop(["run_f"], "term_01234567", "/virtual/term_89abcdef"),
      ],
    }))
    const listed = await repos.list()
    if (!listed.ok) throw new Error("식별자 목록이 실패했다")
    assert.deepEqual(
      listed.repos.map((row) => row.label),
      ["order-shop", "pay-shop", "저장소 1", "run_secret", "저장소 2", "저장소 3"],
    )
  })

  test("화면 목록에는 경로와 Run, 터미널 식별자가 없다", async () => {
    const repos = listedRepos(async () => ({ ok: true, repos: [{ root, label: root, runs: [runId] }] }))
    const listed = await repos.list()
    if (!listed.ok) throw new Error("목록이 실패했다")
    const text = JSON.stringify(listed)
    assert.equal(listed.repos[0].label, "order-shop")
    assert.equal(text.includes(root), false)
    assert.equal(text.includes(runId), false)
    assert.equal(text.includes(handle), false)
    assert.deepEqual(Object.keys(listed.repos[0]).sort(), ["key", "label", "version"])
  })

  test("조회 실패와 빈 목록을 구분하고, 실패하면 키를 닫힌 것으로 보지 않는다", async () => {
    assert.deepEqual(await listedRepos(async () => ({ ok: false })).list(), { ok: false, kind: "unavailable" })
    assert.deepEqual(await listedRepos(async () => ({ ok: true, repos: [] })).list(), { ok: true, repos: [] })
    assert.deepEqual(await listedRepos(async () => ({ ok: true, repos: [shop([])] })).list(), { ok: true, repos: [] })
    assert.deepEqual(
      await listedRepos(async () => {
        throw new Error("읽기 실패")
      }).list(),
      { ok: false, kind: "unavailable" },
    )
    assert.deepEqual(await listedRepos(async () => ({ ok: false })).resolve(root, "1"), { ok: false, kind: "unavailable" })
  })

  test("응답 직전에 구성이 바뀌거나 메인이 없어지거나 조회가 실패하면 이전 성공을 돌려주지 않는다", async () => {
    const cases = [
      { name: "구성 변경", next: { ok: true, repos: [shop(["run_a", "run_b"])] }, kind: "changed" },
      { name: "메인 종료", next: { ok: true, repos: [] }, kind: "missing" },
      { name: "조회 실패", next: { ok: false }, kind: "unavailable" },
    ] as const
    for (const item of cases) {
      let calls = 0
      const repos = listedRepos(async () => {
        calls += 1
        if (calls === 1) return { ok: true, repos: [shop(["run_a"])] }
        return item.next
      })
      const listed = await repos.list()
      if (!listed.ok) throw new Error(`${item.name} 준비 목록이 실패했다`)
      const resolved = await repos.resolve(listed.repos[0].key, listed.repos[0].version)
      assert.equal(calls, 2, item.name)
      assert.equal(resolved.ok, false, item.name)
      if (!resolved.ok) assert.equal(resolved.kind, item.kind, item.name)
    }
  })

  test("진행 중인 조회만 공유하고, 제한 시간을 넘긴 결과는 다음 요청에 쓰지 않는다", async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((done) => {
      release = done
    })
    const shared = listedRepos(async () => {
      calls += 1
      await gate
      return { ok: true, repos: [] }
    }, 5_000)
    const pending = Promise.all([shared.list(), shared.list()])
    assert.equal(calls, 1)
    release()
    assert.deepEqual(await pending, [
      { ok: true, repos: [] },
      { ok: true, repos: [] },
    ])
    await shared.list()
    assert.equal(calls, 2)

    let late!: (value: unknown) => void
    const hung = new Promise((done) => {
      late = done
    })
    let timed = 0
    const repos = listedRepos(() => {
      timed += 1
      if (timed === 1) return hung
      return Promise.resolve({ ok: true, repos: [shop(["run_a"])] })
    }, 40)
    assert.deepEqual(await repos.list(), { ok: false, kind: "unavailable" })
    const second = await repos.list()
    if (!second.ok) throw new Error("시간 초과 뒤의 목록이 실패했다")
    late({ ok: true, repos: [] })
    await delay(20)
    assert.deepEqual(await repos.resolve(second.repos[0].key, second.repos[0].version), { ok: true, root, runs: ["run_a"] })
  })

  test("같은 목록을 고르는 resolve 여러 번은 조회를 한 번만 한다", async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((done) => {
      release = done
    })
    const repos = listedRepos(async () => {
      calls += 1
      if (calls > 1) await gate
      return { ok: true, repos: [shop(["run_a"]), shop(["run_b"], "예제 결제", "/virtual/pay-shop")] }
    })
    const listed = await repos.list()
    if (!listed.ok) throw new Error("목록이 실패했다")
    const pending = Promise.all(listed.repos.map((row) => repos.resolve(row.key, row.version)))
    assert.equal(calls, 2)
    release()
    const resolved = await pending
    assert.equal(calls, 2)
    assert.ok(resolved.every((row) => row.ok))
  })

  test("같은 주 체크아웃이 한 응답에 두 번 있으면 먼저 온 행만 남긴다", async () => {
    const repos = listedRepos(async () => ({
      ok: true,
      repos: [shop(["run_a"], "예제 주문"), shop(["run_b"], "다른 이름")],
    }))
    const listed = await repos.list()
    if (!listed.ok) throw new Error("중복 행 목록이 실패했다")
    assert.equal(listed.repos.length, 1)
    assert.equal(listed.repos[0].label, "예제 주문")
    assert.deepEqual(await repos.resolve(listed.repos[0].key, listed.repos[0].version), { ok: true, root, runs: ["run_a"] })
  })
})

describe("열린 메인 고르기", () => {
  test("둘째 페이지에만 있는 Run 도 메인이 되고, 루프만 남은 저장소는 빠진다", () => {
    const saved = {
      ORCA: process.env.ORCA,
      ORCA_PANE_KEY: process.env.ORCA_PANE_KEY,
      ORCA_AGENT_PANE: process.env.ORCA_AGENT_PANE,
      ORCH_LOOP_BOUND: process.env.ORCH_LOOP_BOUND,
    }
    delete process.env.ORCA_PANE_KEY
    delete process.env.ORCA_AGENT_PANE
    delete process.env.ORCH_LOOP_BOUND
    delete process.env.ORCA
    const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
    const runner: Runner = (argv) => {
      if (basename(argv[0]) !== "orca") {
        refused.push(argv)
        return { code: 127, stdout: "", stderr: "", timedOut: false }
      }
      const result = argv.includes("--cursor") ? { runs: [{ id: "run_live", coordinator_handle: handle }] } : { runs: [{ id: "run_loop", coordinator_handle: "term_loop" }], nextCursor: "next" }
      return { code: 0, stdout: envelope(result), stderr: "", timedOut: false }
    }
    try {
      const got = withRun(runner, () =>
        readOpenMains({
          checkouts: () => ({
            ok: true,
            repos: [
              { root: "/virtual/loop-only", label: "루프만" },
              { root, label: "예제 주문" },
            ],
          }),
          coordinators: () => runCoordinators(),
          terminals: () =>
            new Map<string, TerminalFact>([
              ["term_loop", fact("term_loop", false)],
              [handle, fact(handle)],
            ]),
          runs: (checkout) => ({
            ok: true,
            entries: checkout === root ? [entry("run_loop", "2026-01-01T00:00:00.000Z"), entry("run_live", "2026-01-02T00:00:00.000Z")] : [entry("run_loop", "2026-01-01T00:00:00.000Z")],
          }),
        }),
      )
      assert.deepEqual(got, { ok: true, repos: [{ root, label: "예제 주문", runs: ["run_live"] }] })
      assert.equal(JSON.stringify(got).includes(handle), false)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test("등록을 읽지 못하면 읽힌 저장소만 돌려주지 않고, 등록이 없으면 그 저장소만 뺀다", () => {
    let coordinatorCalls = 0
    let terminalCalls = 0
    const asked: string[] = []
    const deps = (fail: string | null): OpenMainDeps => ({
      checkouts: () => ({
        ok: true,
        repos: [
          { root, label: "예제 주문" },
          { root: "/virtual/other", label: "다른 저장소" },
        ],
      }),
      coordinators: () => {
        coordinatorCalls += 1
        return new Map([
          ["run_a", handle],
          ["run_b", "term_b"],
        ])
      },
      terminals: () => {
        terminalCalls += 1
        return new Map([
          [handle, fact(handle)],
          ["term_b", fact("term_b")],
        ])
      },
      runs: (checkout) => {
        asked.push(checkout)
        if (checkout === fail) return { ok: false }
        return { ok: true, entries: [entry(checkout === root ? "run_a" : "run_b", "2026-01-01T00:00:00.000Z")] }
      },
    })
    assert.deepEqual(readOpenMains(deps("/virtual/other")), { ok: false })
    assert.deepEqual(asked, [root, "/virtual/other"])
    assert.equal(coordinatorCalls, 1)
    assert.equal(terminalCalls, 1)
    const empty = readOpenMains({
      ...deps(null),
      runs: () => ({ ok: true, entries: [] }),
    })
    assert.deepEqual(empty, { ok: true, repos: [] })
    assert.deepEqual(
      readOpenMains({
        checkouts: () => ({ ok: false }),
        coordinators: () => "run-list 실패",
        terminals: () => "터미널 목록 실패",
        runs: () => ({ ok: true, entries: [] }),
      }),
      { ok: false },
    )
  })

  test("워크트리와 주 체크아웃은 등록 순서의 첫 표시명으로 한 번만 고르고, 목록 조회 실패는 빈 목록이 아니다", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "board-repos-")))
    const main = join(dir, "shop")
    const work = join(dir, "shop-wt")
    const other = join(dir, "pay")
    const plain = join(dir, "plain-name")
    const nested = join(main, "nested")
    mkdirSync(join(main, ".git"), { recursive: true })
    mkdirSync(join(other, ".git"), { recursive: true })
    mkdirSync(join(plain, ".git"), { recursive: true })
    mkdirSync(nested)
    linkedWorktree(main, work)
    const rows = [
      { path: work, displayName: "예제 주문", kind: "git" },
      { path: main, displayName: "주 체크아웃", kind: "git" },
      { path: nested, displayName: "하위", kind: "git" },
      { path: other, displayName: "예제 결제", kind: "git" },
      { path: plain, displayName: "  ", kind: "git" },
      { path: other, displayName: "메모", kind: "notes" },
    ]
    const refuse: Runner = (argv) => {
      refused.push(argv)
      return { code: 127, stdout: "", stderr: "테스트는 프로세스를 띄우지 않는다", timedOut: false }
    }
    const answer =
      (code: number): Runner =>
      (argv) => {
        if (basename(argv[0]) === "git") return repoGit(refuse)(argv)
        if (basename(argv[0]) === "orca") {
          return { code, stdout: code === 0 ? JSON.stringify({ ok: true, result: { repos: rows } }) : "", stderr: "", timedOut: false }
        }
        return refuse(argv)
      }
    const commands: string[][] = []
    const listed = withRun(
      (argv) => {
        if (argv[0] === "git") commands.push(argv)
        return answer(0)(argv)
      },
      () => registeredCheckoutRows(),
    )
    assert.equal(commands.length, rows.filter((row) => row.kind === "git").length)
    assert.deepEqual(listed, {
      ok: true,
      repos: [
        { root: real(main), label: "예제 주문" },
        { root: real(other), label: "예제 결제" },
        { root: real(plain), label: "plain-name" },
      ],
    })
    const failed = withRun(answer(1), () => registeredCheckoutRows())
    assert.equal(failed.ok, false)
    if (!failed.ok) assert.equal("repos" in failed, false)
  })

  test("다른 저장소의 작업 폴더는 이 저장소 등록을 바꾸지 않는다", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "board-repos-")))
    const shopDir = join(dir, "shop")
    const payDir = join(dir, "pay")
    const moved = join(dir, "moved")
    mkdirSync(join(shopDir, ".git"), { recursive: true })
    mkdirSync(join(payDir, ".git"), { recursive: true })
    mkdirSync(join(moved, ".foreman/store-gate"), { recursive: true })
    writeFileSync(join(moved, ".foreman/store-gate/root.json"), "{}\n")
    const writeRun = (place: string, run: string) => {
      const folder = join(place, ".orch/state/loop-runs")
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, `${run}.json`), JSON.stringify({ run, registered_at: "2026-01-01T00:00:00.000Z" }))
    }
    writeRun(shopDir, "run_shop")
    writeRun(payDir, "run_pay")
    const previous = process.env.ORCH_DIR
    const refuse: Runner = (argv) => {
      refused.push(argv)
      return { code: 127, stdout: "", stderr: "테스트는 프로세스를 띄우지 않는다", timedOut: false }
    }
    const readBoth = () =>
      withRun(
        (argv) => (basename(argv[0]) === "git" ? repoGit(refuse)(argv) : refuse(argv)),
        () =>
          readOpenMains({
            checkouts: () => ({
              ok: true,
              repos: [
                { root: real(shopDir), label: "예제 주문" },
                { root: real(payDir), label: "예제 결제" },
              ],
            }),
            coordinators: () =>
              new Map([
                ["run_shop", handle],
                ["run_pay", "term_pay"],
              ]),
            terminals: () =>
              new Map<string, TerminalFact>([
                [handle, fact(handle)],
                ["term_pay", fact("term_pay")],
              ]),
            runs: openMainRuns,
          }),
      )
    try {
      process.env.ORCH_DIR = join(shopDir, ".orch")
      assert.deepEqual(readBoth(), {
        ok: true,
        repos: [
          { root: real(shopDir), label: "예제 주문", runs: ["run_shop"] },
          { root: real(payDir), label: "예제 결제", runs: ["run_pay"] },
        ],
      })
      process.env.ORCH_DIR = join(moved, ".orch")
      assert.deepEqual(readBoth(), {
        ok: true,
        repos: [
          { root: real(shopDir), label: "예제 주문", runs: ["run_shop"] },
          { root: real(payDir), label: "예제 결제", runs: ["run_pay"] },
        ],
      })
    } finally {
      if (previous === undefined) delete process.env.ORCH_DIR
      else process.env.ORCH_DIR = previous
    }
  })
})

describe("동기 조회 스레드", () => {
  test("다른 스레드는 이 프로세스의 Git 작업 폴더 환경을 받지 않는다", async () => {
    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
      PATH: process.env.PATH,
    }
    process.env.GIT_DIR = "/virtual/other/.git"
    process.env.GIT_WORK_TREE = "/virtual/other"
    process.env.GIT_COMMON_DIR = "/virtual/other/.git"
    const worker = new URL(
      `data:text/javascript,${encodeURIComponent(
        'import { parentPort } from "node:worker_threads"\nparentPort.postMessage({ gitDir: process.env.GIT_DIR ?? null, workTree: process.env.GIT_WORK_TREE ?? null, commonDir: process.env.GIT_COMMON_DIR ?? null, path: process.env.PATH ?? null })\n',
      )}`,
    )
    try {
      assert.deepEqual(await runOffThread(worker, 2_000), { gitDir: null, workTree: null, commonDir: null, path: saved.PATH ?? null })
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test("동기 대기가 길어져도 메인 스레드의 타이머는 계속 돈다", async () => {
    const worker = new URL(
      `data:text/javascript,${encodeURIComponent(
        'import { parentPort } from "node:worker_threads"\nconst shared = new SharedArrayBuffer(4)\nAtomics.wait(new Int32Array(shared), 0, 0, 80)\nparentPort.postMessage({ ok: true, repos: [] })\n',
      )}`,
    )
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
    }, 10)
    try {
      const got = await runOffThread(worker, 2_000)
      assert.deepEqual(got, { ok: true, repos: [] })
      assert.ok(ticks >= 2, `타이머가 ${ticks} 번 돌았다`)
    } finally {
      clearInterval(timer)
    }
  })

  test("제한 시간을 넘기면 빈 목록 대신 실패를 돌려주고 스레드를 끝낸다", async () => {
    const worker = new URL(
      `data:text/javascript,${encodeURIComponent(
        'import { parentPort } from "node:worker_threads"\nconst shared = new SharedArrayBuffer(4)\nAtomics.wait(new Int32Array(shared), 0, 0, 5000)\nparentPort.postMessage({ ok: true, repos: [{ root: "/virtual/late", label: "늦음", runs: ["run_late"] }] })\n',
      )}`,
    )
    const started = Date.now()
    const repos = createLiveBoardRepos({ timeoutMs: 40, workerUrl: worker })
    assert.deepEqual(await repos.list(), { ok: false, kind: "unavailable" })
    assert.ok(Date.now() - started < 1_000)
  })
})
