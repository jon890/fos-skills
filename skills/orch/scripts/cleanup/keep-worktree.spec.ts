// 남김 표시(orch cleanup keep)가 정리의 삭제보다 앞서는지 본다. 실제 Orca 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe } from "node:test"
import { fileURLToPath } from "node:url"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { branches, callIn, calls, exists, fx, gone, has, lacks, REMOVE, runSweep, save, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { KEEP_FILE } from "../lib/cleanup/keep-records.ts"
import { orphanGit, type OrphanGit } from "../../tests/fixtures/orphan-git.ts"

const KEEP = fileURLToPath(new URL("./keep-worktree.ts", import.meta.url))
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
})

const keep = (...args: string[]) => callIn(KEEP, ["--repo", fx.repo, ...args])

const recordFile = (path: string) => join(readFileSync(join(path, ".git"), "utf8").trim().replace("gitdir: ", ""), KEEP_FILE)

function merged(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  return path
}

describe("남김 표시", () => {
  test("표시하면 목록에 이유가 보이고 풀면 사라진다", async () => {
    const path = worktree("held")
    const marked = await keep(path, "--reason", "측정 결과가 들어 있다")
    assert.equal(marked.status, 0, marked.stderr)
    has((await keep()).stdout, `${realpathSync(path)}  측정 결과가 들어 있다`)
    assert.equal((await keep("--release", path)).status, 0)
    has((await keep()).stdout, "남김 표시한 워크트리가 없다")
  })

  test("조건을 주면 관리 기록을 남기고 목록에 이유와 조건을 나눠 보인다", async () => {
    const [byPr, byTime] = [worktree("by-pr"), worktree("by-time")]
    fx.prViews["12"] = { state: "OPEN" }
    save()
    assert.equal((await keep(byPr, "--reason", "다시 볼 것", "--until", "#12 merge")).status, 0)
    assert.equal((await keep(byTime, "--reason", "다시 볼 것", "--until", "2999-01-02 03:04")).status, 0)
    assert.equal(world.locks.get(realpathSync(byPr)), "다시 볼 것 [orch-until: PR #12 머지]")
    const listed = (await keep()).stdout
    has(listed, `${realpathSync(byPr)}  다시 볼 것 (풀리는 조건: PR #12 머지)`)
    has(listed, `${realpathSync(byTime)}  다시 볼 것 (풀리는 조건: 2999-01-02 03:04)`)
    const { ino, mtime_ns, ...record } = JSON.parse(readFileSync(recordFile(byPr), "utf8"))
    assert.deepEqual(record, { path: realpathSync(byPr), reason: "다시 볼 것", until: { pr: 12, host: "github.example", slug: "owner/repo" } })
    const { ino: seen, mtimeNs } = statSync(join(dirname(recordFile(byPr)), "locked"), { bigint: true })
    assert.deepEqual([ino, mtime_ns], [String(seen), String(mtimeNs)])
  })

  test("관리 기록을 쓰지 못하면 표시는 남기고 조건으로 풀리지 않는다고 알린다", async () => {
    const path = worktree("unrecorded")
    // 기록할 자리에 폴더가 있어 쓰기가 실패한다
    mkdirSync(join(recordFile(path), "x"), { recursive: true })
    const done = await keep(path, "--reason", "다시 볼 것", "--until", "2999-01-02 03:04")
    assert.equal(done.status, 1)
    has(done.stdout, "남김 표시했다")
    has(done.stderr, "조건이 차도 저절로 풀리지 않는다")
    assert.ok(world.locks.has(realpathSync(path)))
    lacks((await keep()).stdout, "풀리는 조건:")
  })

  test("읽을 수 없는 조건과 조건 자리에 섞인 이유는 사용법 오류다", async () => {
    const path = worktree("misused")
    for (const args of [
      [path, "--reason", "a", "--until", "배포 뒤"],
      [path, "--reason", "a", "--until", "2026-12-31"],
      [path, "--until", "PR #12 머지"],
      ["--release", path, "--until", "PR #12 머지"],
      [path, "--reason", "a [orch-until: PR #12 머지]"],
    ])
      assert.equal((await keep(...args)).status, 2, args.join(" "))
    assert.equal(world.locks.size, 0)
  })

  test("이미 찼거나 찰 수 없거나 확인하지 못한 조건으로는 표시하지 않는다", async () => {
    const path = worktree("refused")
    Object.assign(fx.prViews, { "1": { state: "MERGED" }, "2": { state: "CLOSED" } })
    save()
    for (const [until, why] of [
      ["2026-01-02 03:04", "이미 지난 시각이다"],
      ["PR #1 머지", "이미 머지됐다"],
      ["PR #2 머지", "이미 머지하지 않고 닫혔다"],
      ["PR #3 머지", "PR #3 의 상태를 읽지 못했다"],
    ]) {
      const done = await keep(path, "--reason", "a", "--until", until)
      assert.equal(done.status, 1, until)
      has(done.stderr, why)
    }
    assert.equal(world.locks.size, 0)
  })

  test("다른 도구가 이유 없이 건 lock 도 목록에 보인다", async () => {
    const path = worktree("locked")
    world.locks.set(realpathSync(path), "")
    has((await keep()).stdout, `${realpathSync(path)}  (이유 없음)`)
  })

  test("이유 없는 표시, 이미 한 표시, 없는 표시 풀기, 주 checkout 은 거절한다", async () => {
    const path = worktree("twice")
    assert.equal((await keep(path)).status, 2)
    assert.equal((await keep(path, "--reason", "a")).status, 0)
    assert.equal((await keep(path, "--reason", "b")).status, 1)
    assert.equal((await keep(fx.repo, "--reason", "a")).status, 1)
    assert.equal((await keep("--release", path)).status, 0)
    assert.equal((await keep("--release", path)).status, 1)
  })

  test("git 이 표시하지 못했거나 막는 명령을 이유 없이 넘으려 하면 표시했다고 알리지 않는다", async () => {
    const path = worktree("unlockable")
    const guarded = await keep(path, "--reason", "a", "--not-main", " ")
    assert.equal(guarded.status, 2, guarded.stderr)
    assert.equal(world.locks.size, 0)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("lock") ? { code: 128, stdout: "", stderr: "fatal: 표시할 수 없다\n", timedOut: false } : run(args, call))
    const failed = await keep(path, "--reason", "a")
    assert.equal(failed.status, 1, failed.stdout)
    has(failed.stderr, "fatal: 표시할 수 없다")
    assert.equal(failed.stdout, "")
  })

  test("머지된 워크트리도 표시하면 정리가 남기고 브랜치를 지우지 않는다", async () => {
    const path = merged("kept")
    await keep(path, "--reason", "다시 볼 것")
    fx.terminals = [{ handle: "term_kept", worktreePath: path }]
    const out = await runSweep(["--apply"])
    has(out, "남김 표시 (다시 볼 것)")
    exists(path, out)
    assert.ok(branches().has("kept"))
    lacks(calls(), "terminal close")
  })

  test("--remove-kept 는 남김 표시를 넘지 않는다", async () => {
    const path = merged("kept-removed")
    await keep(path, "--reason", "다시 볼 것")
    const out = await runSweep(["--apply", "--remove-kept", path])
    has(out, "남김 표시 (다시 볼 것)")
    exists(path, out)
  })

  test("cleanup worktree 는 표시한 워크트리를 거부하고 풀면 지운다", async () => {
    const path = worktree("manual", { push: true })
    await keep(path, "--reason", "손으로 지우지 말 것")
    save()
    const refused = await callIn(REMOVE, [path])
    assert.equal(refused.status, 1)
    has(refused.stdout, "남김 표시 (손으로 지우지 말 것)")
    exists(path, refused.stdout)
    await keep("--release", path)
    const removed = await callIn(REMOVE, [path])
    assert.equal(removed.status, 0, removed.stdout + removed.stderr)
    gone(path, removed.stdout)
  })
})
