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
