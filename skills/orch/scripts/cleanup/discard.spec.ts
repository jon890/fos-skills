// orch cleanup discard. 사라질 것을 먼저 보이고, 미리 본 상태 그대로일 때만 지운다. 임시 저장소에서만 지운다.

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { branches, callIn, exists, calls, fx, git, gone, has, hook, idleShell, inWorld, lacks, runSweep, save, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { loadEntries } from "../lib/cleanup/orphan-record.ts"
import { stateFile } from "../lib/state-layout.ts"
import { dedicatedFolder } from "./steps/orphan-collect.ts"

const SCRIPT = join(import.meta.dirname, "discard.ts")

let world: ReturnType<typeof orphanGit>

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
})

async function discard(...argv: string[]): Promise<{ code: number; out: string }> {
  save()
  const done = await callIn(SCRIPT, [...argv, "--repo", fx.repo])
  return { code: done.status, out: `${done.stdout}${done.stderr}` }
}

const fingerprint = (out: string) => /--confirm ([0-9a-f]{16})/.exec(out)?.[1] ?? assert.fail(`지문이 없다\n${out}`)

// 머지된 뒤 커밋 안 된 파일과 남길 무시 파일이 남은 워크트리
function leftover(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  writeFileSync(join(path, "draft.txt"), "x")
  writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env*\n")
  writeFileSync(join(path, ".env.local"), "TOKEN=abc123")
  return path
}

describe("orch cleanup discard", () => {
  test("--confirm 없이는 사라질 것을 보이기만 한다. 파일 내용은 내지 않는다", async () => {
    const path = leftover("preview")
    const { code, out } = await discard(path)
    assert.equal(code, 0, out)
    for (const part of ["draft.txt", ".env.local", "기준에 없는 커밋", "stash 는 지우지 않는다", "--confirm"]) has(out, part)
    lacks(out, "abc123")
    exists(path, out)
    assert.ok(branches().has("preview"))
  })

  test("미리 본 지문을 주면 워크트리와 브랜치를 지우고 끝 커밋을 이력에 적는다", async () => {
    const path = leftover("bye")
    await runSweep(["--orphans", "--apply"])
    const tip = git("-C", path, "rev-parse", "HEAD")
    const { out } = await discard(path)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    gone(path, done.out)
    assert.ok(!branches().has("bye"))
    assert.deepEqual(
      inWorld(() => loadEntries(fx.repo)),
      {},
    )
    const history = inWorld(() => stateFile(fx.repo, "orphan-history.jsonl").read((file) => readFileSync(file, "utf8")))
    has(history, '"event":"discarded"')
    has(history, tip)
  })

  test("미리 본 뒤 파일이 바뀌면 지우지 않는다", async () => {
    const path = leftover("changed")
    const { out } = await discard(path)
    writeFileSync(join(path, "more.txt"), "y")
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "내용이 바뀌었다")
    exists(path, done.out)
  })

  test("남김 표시한 워크트리는 거부한다", async () => {
    const path = leftover("marked")
    world.locks.set(path, "보관")
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "남김 표시 (보관)")
    lacks(out, "--confirm")
  })

  test("열린 PR 이 있는 브랜치는 거부한다", async () => {
    const path = worktree("open")
    fx.prs.open = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "열린 PR")
  })

  test("기준 브랜치와 주 checkout 은 거부한다", async () => {
    for (const given of ["main", fx.repo]) {
      const { code, out } = await discard(given)
      assert.equal(code, 1, out)
      has(out, "거부:")
    }
  })

  test("저장소의 before-cleanup 핸들러가 거부하면 워크트리를 남긴다", async () => {
    const path = leftover("hooked")
    const { out } = await discard(path)
    hook("before-cleanup", 10, "저장소가 남긴다")
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 1, done.out)
    has(done.out, "저장소 핸들러 거부")
    exists(path, done.out)
    assert.ok(branches().has("hooked"))
  })

  test("워크트리가 없는 브랜치도 미리 본 뒤 지운다", async () => {
    const path = worktree("branch-only")
    git("-C", fx.repo, "worktree", "remove", path)
    const { out } = await discard("branch-only")
    has(out, "기준에 없는 커밋")
    const done = await discard("branch-only", "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    assert.ok(!branches().has("branch-only"))
  })

  // 2시간 전에 마지막 출력이 있은 빈 셸 터미널
  function shellAt(path: string, lastOutputAt: unknown): void {
    const shell = idleShell(path)
    fx.terminals = [{ handle: shell.handle, worktreePath: path, lastOutputAt }]
    fx.processes = shell.processes
  }

  test("빈 셸 터미널만 있으면 닫고 지운다", async () => {
    const path = leftover("shell")
    shellAt(path, Date.now() - 2 * 60 * 60 * 1000)
    const { out } = await discard(path)
    const done = await discard(path, "--confirm", fingerprint(out))
    assert.equal(done.code, 0, done.out)
    has(done.out, "빈 셸 터미널 닫음 term_shell")
    has(calls(), "terminal close")
    gone(path, done.out)
  })

  test("마지막 출력 시각을 알 수 없는 터미널이 있으면 거부하고 닫지 않는다", async () => {
    const path = leftover("unknown-output")
    shellAt(path, null)
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "마지막 출력 시각을 알 수 없다")
    lacks(calls(), "terminal close")
    exists(path, out)
  })
})
