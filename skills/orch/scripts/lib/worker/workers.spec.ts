// 워크트리와 worker 행 찾기, worker 멈추기를 본다. git 과 orca 는 가짜 응답이 답하고, 보드와 워크트리 표지는 임시 폴더에만 쓴다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { withRun, type RunResult } from "../proc.ts"
import { branchWorktree, stopWorker, workerFor, workerRows } from "./workers.ts"

const result = (code: number, stdout: string, stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
const orcaOk = (value: unknown) => result(0, JSON.stringify({ ok: true, result: value }))
const orcaFail = (code: string) => result(1, JSON.stringify({ ok: false, error: { code, message: code } }))

function tempFolder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "workers-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// worker-list 는 최신 dispatch 를 먼저 낸다(newest-dispatches.ts 머리 주석의 실측)
const row = (id: string, status: string, path = "/w/feat") => ({ dispatchId: id, dispatchStatus: status, resource: { worktreeId: `repo::${path}` } })

test("한 워크트리에 dispatch 가 여럿이면 살아 있는 것을 먼저, 같은 상태끼리는 가장 최근 것을 고른다", () => {
  assert.equal(workerFor([row("ctx_new", "completed"), row("ctx_old", "failed")], "/w/feat")?.dispatchId, "ctx_new")
  assert.equal(workerFor([row("ctx_new", "dispatched"), row("ctx_lost", "dispatched")], "/w/feat")?.dispatchId, "ctx_new")
  assert.equal(workerFor([row("ctx_done", "completed"), row("ctx_live", "running"), row("ctx_old", "failed")], "/w/feat")?.dispatchId, "ctx_live")
  assert.equal(workerFor([row("ctx_other", "running", "/w/other")], "/w/feat"), null)
})

test("경로 끝이나 앞이 같은 다른 워크트리의 worker 를 이 워크트리의 worker 로 고르지 않는다", () => {
  assert.equal(workerFor([row("ctx_deep", "running", "/mnt/w/feat"), row("ctx_long", "running", "/w/feat-2")], "/w/feat"), null)
})

describe("worker 목록 읽기", () => {
  // 답을 차례로 낸다. 마지막 답은 되풀이하고, 끝없이 부르면 던져 멈춘다
  function read(pages: unknown[], options: Parameters<typeof workerRows>[2] = {}) {
    let calls = 0
    const value = withRun(
      () => {
        calls += 1
        if (calls > 10) throw new Error("worker-list 를 끝없이 부른다")
        return orcaOk(pages[Math.min(calls, pages.length) - 1])
      },
      () => workerRows("run_1", undefined, options),
    )
    return { calls, value }
  }

  test("다음 페이지가 앞 페이지와 같은 커서를 내면 끝없이 읽지 않고 실패로 낸다", () => {
    const { calls, value } = read([{ workers: [], page: { nextCursor: "same" } }])
    assert.equal(value.ok, false)
    assert.equal(calls, 2)
  })

  test("앞 페이지에 worker 목록이 없었으면 뒤 페이지가 정상이어도 형식 실패로 알린다", () => {
    const { value } = read([{ page: { nextCursor: "2" } }, { workers: [] }], { shapeStatus: true })
    assert.deepEqual(value, { ok: true, rows: [], shapeOk: false })
  })

  const live = { dispatchId: "ctx", taskId: "task", dispatchStatus: "pending", workerState: "starting", agentTerminalHandle: null, resource: { worktreeId: null, ownershipState: null } }

  test("막 띄워 터미널과 워크트리 값이 아직 빈 worker 는 형식 실패로 보지 않는다", () => {
    assert.deepEqual(read([{ workers: [live] }], { requireShape: true }).value, { ok: true, rows: [live] })
  })

  test("살아 있는 worker 의 작업, 터미널, 소유 상태 칸이 통째로 빠지면 목록을 믿지 않는다", () => {
    const { taskId: _task, ...noTask } = live
    const { agentTerminalHandle: _handle, ...noHandle } = live
    const noOwner = { ...live, resource: { worktreeId: null } }
    // 완료를 보고했지만 아직 일하는 worker 도 살아 있는 것으로 본다
    const stillWorking = { ...noHandle, dispatchStatus: "completed", workerState: "working" }
    for (const [name, broken] of Object.entries({ noTask, noHandle, noOwner, stillWorking })) assert.equal(read([{ workers: [broken] }], { requireShape: true }).value.ok, false, name)
  })
})

describe("브랜치를 연 워크트리 찾기", () => {
  const HEAD = "a".repeat(40)
  type Block = { path: string; branch?: string }
  const porcelain = (blocks: Block[]) => blocks.map(({ path, branch }) => `worktree ${path}\nHEAD ${HEAD}\n${branch ? `branch refs/heads/${branch}` : "detached"}\n`).join("\n") + "\n"
  const find = (blocks: Block[], branch: string) =>
    withRun(
      () => result(0, porcelain(blocks)),
      () => branchWorktree("/repo", branch),
    )

  test("이름의 앞부분이 같은 다른 브랜치의 워크트리를 고르지 않는다", (t) => {
    const dir = tempFolder(t)
    const rebasing = join(dir, "rebasing")
    put(join(rebasing, ".git/rebase-merge/head-name"), "refs/heads/feat-3\n")
    const others = [{ path: join(dir, "long"), branch: "feat-2" }, { path: rebasing }]
    assert.deepEqual(find(others, "feat"), { ok: true, found: null })
    const mine = { path: join(dir, "mine"), branch: "feat" }
    assert.deepEqual(find([...others, mine], "feat"), { ok: true, found: { path: mine.path, head: HEAD, rebasing: false } })
  })

  test("브랜치에서 떨어진 주 checkout 이 앞에 있어도 읽기 실패로 멈추지 않고 뒤의 워크트리를 찾는다", (t) => {
    const main = join(tempFolder(t), "main")
    mkdirSync(join(main, ".git"), { recursive: true })
    assert.deepEqual(find([{ path: main }, { path: "/w/feat", branch: "feat" }], "feat"), { ok: true, found: { path: "/w/feat", head: HEAD, rebasing: false } })
  })

  test("patch 를 적용하는 방식(rebase-apply)으로 rebase 하는 중인 워크트리도 그 브랜치를 연 것으로 찾는다", (t) => {
    const path = join(tempFolder(t), "wt")
    put(join(path, ".git/rebase-apply/head-name"), "refs/heads/feat\n")
    assert.deepEqual(find([{ path }], "feat"), { ok: true, found: { path, head: HEAD, rebasing: true } })
  })

  test("git 폴더를 상대 경로로 가리키는 워크트리에서도 rebase 중인 브랜치를 찾는다", (t) => {
    const dir = tempFolder(t)
    const path = join(dir, "wt")
    put(join(path, ".git"), "gitdir: ../repo/.git/worktrees/wt\n")
    put(join(dir, "repo/.git/worktrees/wt/rebase-merge/head-name"), "refs/heads/feat\n")
    assert.deepEqual(find([{ path }], "feat"), { ok: true, found: { path, head: HEAD, rebasing: true } })
  })

  test("rebase 상태를 읽지 못하면 그 브랜치를 연 워크트리가 없다고 답하지 않고 실패로 낸다", (t) => {
    const path = join(tempFolder(t), "wt")
    const file = join(path, ".git/rebase-merge/head-name")
    mkdirSync(dirname(file), { recursive: true })
    // 자기를 가리키는 링크라 읽으면 ELOOP 다. 권한을 빼는 방식은 root 로 돌면 막히지 않는다
    symlinkSync("head-name", file)
    const got = find([{ path }], "feat")
    assert.equal(got.ok, false)
    assert.ok(!got.ok && got.error.includes(path), "어느 워크트리인지 알 수 없다")
  })
})

describe("worker 멈추기", () => {
  type Worker = { dispatchId: string; dispatchStatus: string; agentTerminalHandle: string | null }
  const worker = (dispatchId: string, dispatchStatus: string, agentTerminalHandle: string | null): Worker => ({ dispatchId, dispatchStatus, agentTerminalHandle })

  // 한 항목에 worker 줄이 둘이다. gone 에 든 터미널은 이미 없어 닫지 못한다
  function world(t: TestContext, workers: Worker[] | null, gone: string[] = []) {
    const board = join(tempFolder(t), "board.json")
    const line = (dispatch: string) => ({ role: "impl", worktree: `wt-${dispatch}`, branch: dispatch, status: "working", dispatch })
    writeFileSync(board, JSON.stringify({ items: [{ id: "x", title: "기능", status: "doing", workers: [line("ctx_other"), line("ctx_mine")] }] }))
    const closed: string[] = []
    const stop = () =>
      withRun(
        (argv) => {
          if (argv.includes("worker-list")) return workers === null ? orcaFail("runtime_unavailable") : orcaOk({ workers })
          if (argv[1] === "terminal" && argv[2] === "close") {
            const handle = argv[argv.indexOf("--terminal") + 1]
            if (gone.includes(handle)) return orcaFail("terminal_not_found")
            closed.push(handle)
            return orcaOk({ closed: true })
          }
          return result(1, "", `모르는 명령: ${argv.join(" ")}`)
        },
        () => stopWorker({ board, item: "x", row: { dispatch: "ctx_mine", worktree: "wt-ctx_mine" }, run: "run_1" }),
      )
    const lines = () => (JSON.parse(readFileSync(board, "utf8")) as { items: { workers: { dispatch: string; status: string }[] }[] }).items[0].workers.map((one) => [one.dispatch, one.status])
    return { board, closed, stop, lines }
  }
  const WORKING = [
    ["ctx_other", "working"],
    ["ctx_mine", "working"],
  ]
  const ENDED = [
    ["ctx_other", "working"],
    ["ctx_mine", "done"],
  ]

  test("다른 worker 가 목록 앞에 있어도 그 dispatch 의 터미널과 보드 줄만 끝낸다", (t) => {
    const w = world(t, [worker("ctx_other", "running", "term_other"), worker("ctx_mine", "running", "term_mine")])
    assert.deepEqual(w.stop(), { ok: true, closed: "term_mine" })
    assert.deepEqual([w.closed, w.lines()], [["term_mine"], ENDED])
  })

  test("worker 목록을 읽지 못하면 멈춘 것으로 보지 않고 보드를 그대로 둔다", (t) => {
    const w = world(t, null)
    const got = w.stop()
    assert.match(got.ok ? "" : got.error, /worker 목록을 읽지 못했다/)
    assert.deepEqual(w.lines(), WORKING)
  })

  for (const [name, handle] of [
    ["터미널이 이미 없어 닫지 못해도", "term_mine"],
    ["터미널 값이 비었어도", null],
  ] as const) {
    test(`끝난 dispatch 면 ${name} 되돌림을 막지 않고 보드 줄을 끝낸다`, (t) => {
      const w = world(t, [worker("ctx_mine", "completed", handle)], ["term_mine"])
      assert.deepEqual(w.stop(), { ok: true, closed: null })
      assert.deepEqual(w.lines(), ENDED)
    })
  }

  test("보드 줄을 끝내지 못하면 성공으로 내지 않는다", (t) => {
    const w = world(t, [worker("ctx_mine", "running", "term_mine")])
    writeFileSync(w.board, "{")
    const got = w.stop()
    assert.match(got.ok ? "" : got.error, /보드 worker 줄을 끝내지 못했다/)
  })
})
