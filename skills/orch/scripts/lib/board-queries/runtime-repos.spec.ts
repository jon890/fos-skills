import { workspaceMonitor, workspaceRoot } from "../../../../../extensions/orca-work-board/src/workspace.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun } from "../proc.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { readOpenMains, type OpenMainDeps } from "../../dashboard/board-repos/read.ts"
import { boardWindow } from "../../../../../modules/work-board/selection.ts"
import { runtimeRepos } from "./runtime-repos.ts"
import { runtimeSource } from "./runtime-source.ts"

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "runtime-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const a = join(dir, "a")
  const b = join(dir, "b")
  for (const root of [a, b]) {
    mkdirSync(join(root, ".git"), { recursive: true })
    mkdirSync(join(root, ".orch/state"), { recursive: true })
  }
  const rows = [a, a, b].map((root) => ({ root, label: "예제" }))
  let run = "run_original"
  const deps: OpenMainDeps = {
    checkouts: () => ({ ok: true, repos: rows }),
    coordinators: () => new Map(),
    terminals: () => new Map([["term", { handle: "term", agent: true, connected: true }]]),
    runs: (root) => ({ ok: true, entries: root === a ? [{ run, coordinator_terminal: "term", registered_at: "2026-01-01", specs_dir: null }] : [] }),
  }
  const source = async () => runtimeSource(deps)
  const api = runtimeRepos(source)
  return {
    a,
    b,
    rows,
    deps,
    source,
    api,
    replace: () => {
      run = "run_new"
    },
  }
}

async function choices(api: ReturnType<typeof runtimeRepos>) {
  const list = await api.list()
  assert.ok(list.ok)
  return list.repos
}

test("주 저장소가 같은 등록은 합치고 메인이 없는 등록은 패널에만 남긴다", async (t) => {
  const { a, b, api, deps, rows } = fixture(t)
  const list = await choices(api)
  assert.deepEqual(
    list.map((row) => [row.label, row.main, row.readable]),
    [
      ["예제 1", true, true],
      ["예제 2", false, true],
    ],
  )
  assert.deepEqual(Object.keys(list[0]).sort(), ["approvalScope", "key", "label", "main", "readable", "version"])
  assert.deepEqual(readOpenMains(deps), { ok: true, repos: [{ root: a, label: "예제", runs: ["run_original"] }] })
  const { key, version } = list[1]
  assert.deepEqual(await api.query({ key, version }, async (target) => target.root === b && !target.runs.length), { ok: true, data: true })
  rows.length = 0
  assert.deepEqual(await choices(api), [])
  deps.checkouts = () => ({ ok: false })
  assert.deepEqual(await api.list(), { ok: false, kind: "unavailable" })
})

test("입력 경로와 명령, 실행 정보를 거부하고 재시작하거나 등록이 사라진 키를 되살리지 않는다", async (t) => {
  const { api, source, rows } = fixture(t)
  const [{ key, version }] = await choices(api)
  const never = async () => assert.fail("대상을 넘기면 안 된다")
  for (const extra of [{ root: "/other" }, { command: "do" }, { run: "new" }]) assert.deepEqual(await api.query({ key, version, ...extra }, never), { ok: false, kind: "missing" })
  assert.deepEqual(await runtimeRepos(source).query({ key, version }, never), { ok: false, kind: "missing" })
  const removed = rows.splice(0, 2)
  assert.deepEqual(await api.query({ key, version }, never), { ok: false, kind: "missing" })
  rows.push(...removed)
  assert.ok((await choices(api)).every((row) => row.key !== key))
})

test("조회 중 메인이 교체되면 응답을 버리고 오래된 버전으로는 다음 조회를 시작하지 않는다", async (t) => {
  const { api, replace } = fixture(t)
  const [{ key, version }] = await choices(api)
  const changed = { ok: false, kind: "changed" }
  assert.deepEqual(
    await api.query({ key, version }, async () => {
      replace()
      return "시안"
    }),
    changed,
  )
  assert.deepEqual(await api.query({ key, version }, async () => assert.fail()), changed)
})

test("공유 보드 소유자가 바뀌거나 승인 파일이 링크로 교체되면 이전 자료를 반환하지 않는다", async (t) => {
  const { api, a, b } = fixture(t)
  const [{ key, version }] = await choices(api)
  const board = join(b, ".orch/board.json")
  writeFileSync(board, "{}")
  writeFileSync(join(a, ".orch/config.json"), JSON.stringify({ finish: { board } }))
  assert.deepEqual(await api.query({ key, version }, async () => assert.fail()), { ok: false, kind: "changed" })
  const [next] = await choices(api)
  const got = await api.query({ key, version: next.version }, async (target) => {
    assert.equal(target.owner, b)
    symlinkSync(board, join(b, ".orch/state/approvals.json"))
    return "원문"
  })
  assert.deepEqual(got, { ok: false, kind: "denied" })
  assert.equal((await choices(api))[0].readable, false)
})

test("동시에 온 요청은 한 번에 하나만 읽고 대기 중 취소한 요청은 실행하지 않는다", async () => {
  let calls = 0
  let active = 0
  const api = runtimeRepos(async () => {
    calls++
    assert.equal(++active, 1)
    await Promise.resolve()
    active--
    return { ok: true, repos: [] }
  })
  const controller = new AbortController()
  const pending = [api.list(), api.list(controller.signal), api.list()]
  controller.abort()
  const results = await Promise.all(pending)
  assert.deepEqual(
    results.map((result) => result.ok),
    [true, false, true],
  )
  assert.equal(calls, 2)
})

test("같은 경로에 다른 저장소가 들어오면 이전 키를 폐기한다", async (t) => {
  const { source } = fixture(t)
  const first = await source()
  assert.ok(first.ok && first.repos[0].access)
  const changed = runtimeRepos(async () => first)
  const [{ key, version }] = await choices(changed)
  first.repos[0].access.identity = ["다른 장치", "새 폴더"]
  assert.deepEqual(await changed.query({ key, version }, async () => assert.fail()), { ok: false, kind: "missing" })
  assert.notEqual((await choices(changed))[0].key, key)
})

test("메인이 바뀌면 승인 초안을 유지하고 공유 보드를 바꾸면 같은 번호와 버전의 글을 분리한다", async (t) => {
  const { api, a, b, replace } = fixture(t)
  const w = boardWindow<string>()
  const card = { kind: "approval" as const, id: "a1", version: 1 }
  const refresh = async () => {
    await w.refresh(api.list)
    if (!w.state().selected) w.select(w.state().choices[0].key)
    await w.read(
      async () => ({ ok: true, rows: [], version: "1", next: null }),
      async () => ({ ok: true }),
    )
  }
  await refresh()
  w.state().edit("새 작업")
  w.state().edit("원래 승인", card)
  replace()
  await refresh()
  assert.equal(w.draft(card), "원래 승인")
  const board = join(b, ".orch/board.json")
  writeFileSync(board, "{}")
  const config = join(a, ".orch/config.json")
  writeFileSync(config, JSON.stringify({ finish: { board } }))
  await refresh()
  assert.equal(w.draft(card), undefined)
  assert.equal(w.draft(), "새 작업")
  w.state().edit("공유 승인", card)
  writeFileSync(config, "{}")
  await refresh()
  assert.equal(w.draft(card), "원래 승인")
})

test("함께 대기하는 보드와 이력은 앞뒤 검사를 각각 공유하고 한쪽 취소로 다른 응답을 잃지 않는다", async (t) => {
  const { source } = fixture(t)
  let calls = 0
  const cancel = new AbortController()
  const api = runtimeRepos(async () => {
    calls++
    if (calls === 4) cancel.abort()
    return source()
  })
  const [{ key, version }] = await choices(api)
  const request = { key, version }
  assert.deepEqual(await Promise.all([api.query(request, async () => "보드"), api.query(request, async () => "이력")]), [
    { ok: true, data: "보드" },
    { ok: true, data: "이력" },
  ])
  assert.equal(calls, 3)
  assert.deepEqual(await Promise.all([api.query(request, async () => assert.fail(), cancel.signal), api.query(request, async () => "이력")]), [
    { ok: false, kind: "unavailable" },
    { ok: true, data: "이력" },
  ])
  assert.equal(calls, 5)
})

test("검사가 시작된 뒤 끝난 조회는 앞선 검사로 응답을 허용하지 않는다", async (t) => {
  const { source, replace } = fixture(t)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let checking = false
  const api = runtimeRepos(async () => {
    const snapshot = await source()
    if (checking) {
      started.resolve()
      await release.promise
    }
    return snapshot
  })
  const [{ key, version }] = await choices(api)
  const request = { key, version }
  const slow = api.query(request, async () => {
    await started.promise
    replace()
    release.resolve()
    return "이전 보드"
  })
  const fast = api.query(request, async () => {
    checking = true
    return "이력"
  })
  assert.deepEqual(await fast, { ok: true, data: "이력" })
  assert.deepEqual(await slow, { ok: false, kind: "changed" })
})

test("다른 저장소와 검사를 공유해도 각자 고른 자료와 부분 실패를 유지하고 마지막 검사 실패는 모두 거부한다", async (t) => {
  const { a, b, source } = fixture(t)
  let available = true
  const api = runtimeRepos(async () => (available ? source() : { ok: false }))
  const [first, second] = (await choices(api)).map(({ key, version }) => ({ key, version }))
  const partial = { history: ["작업"], sources: { PR: "일부 PR을 확인하지 못했습니다." } }
  const read = () => Promise.all([api.query(first, async (target) => (target.root === a ? partial : "다른 저장소")), api.query(second, async (target) => (target.root === b ? "이력" : "다른 저장소"))])
  assert.deepEqual(await read(), [
    { ok: true, data: partial },
    { ok: true, data: "이력" },
  ])
  const fail = async () => {
    available = false
    return "이전 자료"
  }
  const failure = { ok: false, kind: "unavailable" }
  assert.deepEqual(await Promise.all([api.query(first, fail), api.query(second, fail)]), [failure, failure])
})

test("직접 등록한 선택만 앞뒤로 검사하고 다른 선택과 별칭, 등록 변경은 새로 확인한다", async (t) => {
  const { a, b } = fixture(t)
  const alias = join(a, "alias")
  linkedWorktree(a, alias)
  let paths = [a, b]
  const checked: string[] = []
  const runner = repoGit((args) => {
    const result = args.includes("repo") ? { repos: [{ kind: "folder", path: b }, ...paths.map((path) => ({ path }))] } : args.includes("run-list") ? { runs: [] } : { terminals: [] }
    return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
  })
  const api = runtimeRepos(async (_, hint) =>
    withRun(
      (args, opts) => {
        if (args.includes("--show-toplevel")) checked.push(args[2])
        return runner(args, opts)
      },
      () => runtimeSource(undefined, hint),
    ),
  )
  const [first, second] = (await choices(api)).map(({ key, version }) => ({ key, version }))
  const read = async (target: { root: string }) => target.root
  checked.length = 0
  assert.deepEqual(await api.query(first, read), { ok: true, data: a })
  assert.deepEqual(checked, [a, a])
  assert.deepEqual(await api.query(second, read), { ok: true, data: b })
  assert.deepEqual(checked, [a, a, b, b])
  checked.length = 0
  assert.deepEqual(await Promise.all([api.query(first, read), api.query(second, read)]), [
    { ok: true, data: a },
    { ok: true, data: b },
  ])
  assert.deepEqual(checked, [a, b, a, b])
  const board = join(a, ".orch/board.json")
  writeFileSync(board, '{"items":[]}')
  assert.deepEqual(
    await api.query(first, async () => {
      symlinkSync(board, join(a, ".orch/state/approvals.json"))
      return "권한이 사라진 정보"
    }),
    { ok: false, kind: "denied" },
  )
  rmSync(join(a, ".orch/state/approvals.json"))
  assert.deepEqual(await api.query(first, async () => assert.fail()), { ok: false, kind: "changed" })
  first.version = (await choices(api))[0].version
  paths = [alias, b]
  checked.length = 0
  assert.deepEqual(await api.query(first, read), { ok: true, data: a })
  assert.deepEqual(checked, [alias, b, alias, b])
  paths = [a, b]
  assert.deepEqual(
    await api.query(first, async () => {
      paths = [b]
      return "이전 정보"
    }),
    { ok: false, kind: "missing" },
  )
  paths = [a, b]
  assert.deepEqual(await api.query(first, async () => assert.fail()), { ok: false, kind: "missing" })
})

test("연결된 작업 트리의 원본만 기본 선택하고 원격, 모호한 ID와 메인 없는 동명 저장소는 건너뛴다", async (t) => {
  const { a, b, api } = fixture(t)
  const alias = join(a, "alias")
  linkedWorktree(a, alias)
  const row = { id: "one", hostId: "local", path: alias }
  const other = { ...row, id: "two", path: b }
  const list = { workspaces: [row, other], truncated: false }
  assert.equal(workspaceRoot("one", list), a)
  assert.equal(workspaceRoot("one", { ...list, truncated: true }), null)
  assert.equal(workspaceRoot("one", { ...list, workspaces: [row, row] }), null)
  assert.equal(workspaceRoot("one", { ...list, workspaces: [{ ...row, hostId: "ssh:remote" }] }), null)
  for (const id of ["one", "two", "unknown"]) {
    const current = await api.list(undefined, workspaceRoot(id, list))
    assert.ok(current.ok)
    assert.deepEqual(
      current.repos.filter((repo) => repo.preferred).map((repo) => repo.label),
      id === "one" ? ["예제 1"] : [],
    )
    assert.ok(!JSON.stringify(current).includes(a))
  }
})

test("같은 공간의 이름 변경을 무시하고 전환 중 조회와 왕복 전 발송, 권한 철회 뒤 클릭을 막는다", async (t) => {
  const { a, b } = fixture(t)
  let id = "one"
  let denied = false
  let changes = 0
  const monitor = workspaceMonitor(
    async () => {
      if (denied) throw new Error("권한 철회")
      return { workspaceId: id }
    },
    async () => ({ workspaces: [{ id, path: id === "one" ? a : b, hostId: "local" }], truncated: false }),
    () => changes++,
  )
  const old = await monitor.inspect()
  assert.ok(old)
  monitor.focus({ workspaceId: id })
  assert.equal(await monitor.current(old), true)
  const late = monitor.current(old)
  id = "two"
  monitor.focus({ workspaceId: id })
  assert.equal(await late, false)
  assert.equal((await monitor.inspect())?.root, b)
  id = "one"
  monitor.focus({ workspaceId: id })
  const back = await monitor.inspect()
  assert.ok(back)
  assert.notEqual(old.generation, back.generation)
  assert.equal(await monitor.current(old), false)
  denied = true
  assert.equal(await monitor.current(back), false)
  assert.equal(changes, 3)
})
