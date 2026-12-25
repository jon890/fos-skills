// 설정 migrations.out_of_order 가 true 인 저장소에서 머지 큐와 머지 전 검사를 본다. 꺼진 저장소의 순서와 번호 검사는 queue/queue-migrations.spec.ts 가 본다
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { FAKE_GIT } from "../../../tests/fixtures/queue-fake-git.ts"
import { gateIn, queueIn, shell } from "../../../tests/helpers/queue-world.ts"
import type { Bins } from "../../../tests/helpers/queue-world.ts"

function setup(t: TestContext) {
  const dir = tempDir("queue-out-of-order-", t)
  mkdirSync(join(dir, ".orch"))
  writeFileSync(join(dir, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { app: "app" }, watch: { app: ["java"] }, out_of_order: true } }))
  const stateFile = join(dir, "state.json")
  const calls = join(dir, "calls.txt")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_STATE: stateFile,
    FAKE_LOG: calls,
    FAKE_REMOTE_HEAD: "abc",
    MERGE_QUEUE_FAKE_GIT: "1",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    ORCH_GH_CACHE: "0",
  }
  delete env.ORCH_DIR
  delete env.GH
  const pr = (file: string, row: object = { status: "added" }) => ({
    state: "OPEN",
    headRefOid: "abc",
    headRefName: "feat",
    baseRefName: "main",
    url: "https://git.example.com/owner/repo/pull/1",
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }],
    files: [{ path: file, changeType: "ADDED", ...row }],
  })
  const args = ["--repo", dir, "--threads-cmd", "echo 0"]
  const bins: Bins = { git: FAKE_GIT, bash: shell() }
  return {
    bins,
    pr,
    write: (state: object) => writeFileSync(stateFile, JSON.stringify(state)),
    merged: () => (existsSync(calls) ? readFileSync(calls, "utf8") : "").match(/^pulls\.merge \d+/gm) ?? [],
    queue: (...items: string[]) => queueIn([...args, "--no-sweep", "--keep-branch", ...items], env, bins),
    gate: (item: string) => gateIn([...args, item], env, bins),
  }
}

test("base 최고보다 낮은 번호의 PR 도 받은 순서대로 머지한다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr("app/V8__x.sql"), 2: c.pr("java/V7__X.java"), _tree_paths: ["app/V6__a.sql", "app/V9__b.sql"] })
  const gate = await c.gate("2")
  assert.equal(gate.code, 0, gate.stdout + gate.stderr)
  const result = await c.queue("1", "2")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.doesNotMatch(result.stdout, /QUEUE-ORDER/)
  assert.deepEqual(c.merged(), ["pulls.merge 1", "pulls.merge 2"])
})

test("낮은 번호 PR 이 보류돼도 높은 번호 PR 을 머지한다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr("app/V8__x.sql"), 2: { ...c.pr("app/V7__x.sql"), mergeable: "CONFLICTING" } })
  const result = await c.queue("2", "1")
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.deepEqual(c.merged(), ["pulls.merge 1"])
})

test("번호 순서와 반대인 --chain 도 그대로 지킨다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr("app/V8__x.sql"), 2: c.pr("app/V7__x.sql") })
  const result = await c.queue("--chain", "1,2", "1", "2")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.deepEqual(c.merged(), ["pulls.merge 1", "pulls.merge 2"])
})

test("base 최고가 아닌 파일과 같은 번호는 머지 전 검사와 큐가 함께 막는다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr("app/V7.0__x.sql"), _tree_paths: ["java/V7__A.java", "app/V9__b.sql"] })
  for (const result of [await c.gate("1"), await c.queue("1")]) {
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /app V7\.0: base 의 V7 과 같은 번호.*orch queue reserve .*--again/)
  }
  assert.deepEqual(c.merged(), [])
})

test("이미 머지된 마이그레이션의 폴더나 이름만 바꾼 PR 은 자기 옛 파일과 겹친다고 막지 않는다", async (t) => {
  for (const [file, row] of [
    ["app/sub/V5__a.sql", { changeType: "RENAMED", status: "renamed", previous: "app/V5__a.sql" }],
    ["app/V5__b.sql", { changeType: "RENAMED", status: "renamed", previous: "app/V5__a.sql" }],
    ["app/V5__a.sql", { status: "added" }],
  ] as const) {
    const c = setup(t)
    c.write({ 1: c.pr(file, row), _tree_paths: ["app/V5__a.sql", "app/V9__b.sql"] })
    const gate = await c.gate("1")
    assert.equal(gate.code, 0, gate.stdout + gate.stderr)
    const queue = await c.queue("1")
    assert.equal(queue.code, 0, queue.stdout + queue.stderr)
    assert.deepEqual(c.merged(), ["pulls.merge 1"])
  }
})

test("옮긴 파일의 새 번호가 다른 base 파일과 같거나, 옛 파일을 남긴 복사면 막는다", async (t) => {
  for (const [file, row] of [
    ["app/V9__a.sql", { changeType: "RENAMED", status: "renamed", previous: "app/V5__a.sql" }],
    ["app/V5__b.sql", { changeType: "COPIED", status: "copied", previous: "app/V5__a.sql" }],
  ] as const) {
    const c = setup(t)
    c.write({ 1: c.pr(file, row), _tree_paths: ["app/V5__a.sql", "app/V9__b.sql"] })
    const gate = await c.gate("1")
    assert.equal(gate.code, 1, gate.stdout + gate.stderr)
    assert.match(gate.stdout, /과 같은 번호.*orch queue reserve .*--again/)
  }
})

test("옮기기 전 경로를 읽지 못하면 막되 새 번호를 받으라고 하지 않는다", async (t) => {
  const c = setup(t)
  c.write({ 1: c.pr("app/V5__b.sql", { changeType: "RENAMED", status: "renamed" }), _tree_paths: ["app/V5__a.sql", "app/V9__b.sql"] })
  for (const result of [await c.gate("1"), await c.queue("1")]) {
    assert.notEqual(result.code, 0)
    assert.match(result.stdout, /이미 머지된 마이그레이션을 옮긴 것인지 먼저 확인한다/)
    assert.doesNotMatch(result.stdout, /--again/)
  }
  assert.deepEqual(c.merged(), [])
})

test("한 PR 이 SQL 과 Java 에 같은 번호를 더하면 막는다", async (t) => {
  const c = setup(t)
  const pr = c.pr("app/V6__x.sql")
  c.write({ 1: { ...pr, files: [...pr.files, { path: "java/V6__X.java", changeType: "ADDED", status: "added" }] }, _tree_paths: ["app/V9__b.sql"] })
  const gate = await c.gate("1")
  assert.equal(gate.code, 1, gate.stdout + gate.stderr)
  assert.match(gate.stdout, /app V6: 이 PR 의 다른 파일\(app\/V6__x\.sql\)과 같은 번호/)
})

test("머지 전 명령이 도는 동안 base 에 같은 번호가 들어오면 머지 직전에 막고, 다른 번호면 머지한다", async (t) => {
  for (const [landed, code] of [
    ["app/V7__base.sql", 1],
    ["app/V8__base.sql", 0],
  ] as const) {
    const c = setup(t)
    c.write({ 1: c.pr("app/V7__x.sql") })
    c.bins.bash = shell({
      "move-base": (env) => {
        const state = JSON.parse(readFileSync(env.FAKE_STATE!, "utf8"))
        writeFileSync(env.FAKE_STATE!, JSON.stringify({ ...state, _tree_paths: [landed] }))
      },
    })
    const result = await c.queue("1:move-base")
    assert.equal(result.code, code, result.stdout + result.stderr)
    assert.equal(c.merged().length, 1 - code)
  }
})

test("SQL 과 그 스크립트 설정(.sql.conf)을 함께 더하거나, 머지된 SQL 에 설정만 더하거나, SQL 만 옮긴 PR 은 머지한다", async (t) => {
  const row = { changeType: "ADDED", status: "added" }
  for (const files of [
    [
      { path: "app/V6__x.sql", ...row },
      { path: "app/V6__x.sql.conf", ...row },
    ],
    [{ path: "app/V5__a.sql.conf", ...row }],
    [{ path: "app/sub/V5__a.sql", changeType: "RENAMED", status: "renamed", previous: "app/V5__a.sql" }],
  ]) {
    const c = setup(t)
    const tree = files[0].path.includes("sub") ? ["app/V5__a.sql", "app/V5__a.sql.conf"] : ["app/V5__a.sql"]
    c.write({ 1: { ...c.pr(""), files }, _tree_paths: [...tree, "app/V9__b.sql"] })
    const gate = await c.gate("1")
    assert.equal(gate.code, 0, gate.stdout + gate.stderr)
    const queue = await c.queue("1")
    assert.equal(queue.code, 0, queue.stdout + queue.stderr)
    assert.deepEqual(c.merged(), ["pulls.merge 1"])
  }
})
