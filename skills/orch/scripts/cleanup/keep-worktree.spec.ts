// 남김 표시(orch cleanup keep)가 정리의 삭제보다 앞서는지 본다. 실제 Orca 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { beforeEach, describe } from "node:test"
import { fileURLToPath } from "node:url"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { branches, callIn, exists, fx, gone, has, REMOVE, runSweep, save, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../tests/fixtures/orphan-git.ts"

const KEEP = fileURLToPath(new URL("./keep-worktree.ts", import.meta.url))
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
})

const keep = (...args: string[]) => callIn(KEEP, ["--repo", fx.repo, ...args])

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

  test("머지된 워크트리도 표시하면 정리가 남기고 브랜치를 지우지 않는다", async () => {
    const path = merged("kept")
    await keep(path, "--reason", "다시 볼 것")
    const out = await runSweep(["--apply"])
    has(out, "남김 표시 (다시 볼 것)")
    exists(path, out)
    assert.ok(branches().has("kept"))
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
