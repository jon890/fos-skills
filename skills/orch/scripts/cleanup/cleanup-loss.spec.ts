// 자동 정리가 아직 저장되지 않은 작업과 열린 PR 의 브랜치를 지우지 않는지 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe } from "node:test"
import { calls, exists, fx, git, gone, has, lacks, runSweep, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"

describe("안에 다른 워크트리가 있는 머지된 워크트리", () => {
  // 머지된 워크트리의 무시된 폴더 안에 커밋 안 된 파일이 있는 detached 워크트리를 둔다
  function outerWithInner(name: string): { outer: string; note: string } {
    const outer = worktree(name, { push: false })
    writeFileSync(join(outer, ".gitignore"), ".claude/worktrees/\n")
    git("-C", outer, "add", "-A")
    git("-C", outer, "commit", "-q", "-m", "ignore agent worktrees")
    git("-C", outer, "push", "-q", "-u", "origin", name)
    squashMerge(name, outer)
    const inner = join(outer, ".claude/worktrees/agent-1")
    mkdirSync(dirname(inner), { recursive: true })
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", inner, "origin/main")
    const note = join(inner, "note.txt")
    writeFileSync(note, "아직 커밋하지 않았다\n")
    return { outer, note }
  }

  test("터미널을 닫지 않고 바깥과 안쪽을 모두 남긴다", async () => {
    const { outer, note } = outerWithInner("feat-outer")
    fx.terminals = [{ handle: "term_outer", worktreePath: outer }]
    fx.workers = [{ dispatchId: "ctx_outer", workerState: "succeeded", agentTerminalHandle: "term_outer", resource: { worktreeId: `x::${outer}` } }]
    has(await runSweep(["--run", "run_x"]), `건너뜀 ${outer}: 안에 다른 워크트리가 있다`)
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    has(out, `건너뜀 ${outer}: 안에 다른 워크트리가 있다`)
    exists(note, out)
    lacks(calls(), "terminal close")
  })

  test("--kill-holders 로 바깥의 프로세스를 끈 뒤에도 남긴다", async () => {
    const { outer, note } = outerWithInner("feat-outer")
    fx.workers = [{ dispatchId: "ctx_outer", workerState: "succeeded", agentTerminalHandle: "term_gone", resource: { worktreeId: `x::${outer}`, releaseState: "released" } }]
    fx.processes = [{ pid: 852, ppid: 1, cwd: outer, command: "node plugin.js" }]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    has(calls(), "kill -TERM 852")
    has(out, `건너뜀 ${outer}: 안에 다른 워크트리가 있다`)
    exists(note, out)
  })

  test("이름이 앞부분만 같은 옆 워크트리는 막지 않는다", async () => {
    const path = worktree("feat-a")
    squashMerge("feat-a", path)
    worktree("feat-a-next")
    gone(path, await runSweep(["--apply"]))
  })
})

describe("리뷰 워크트리의 커밋", () => {
  // PR head 를 detached 로 꺼낸 리뷰 워크트리
  function reviewWorktree(n: number): { path: string; head: string } {
    const other = join(fx.tmp, `pr-${n}-clone`)
    git("clone", "-q", join(fx.tmp, "repo-origin.git"), other)
    git("-C", other, "commit", "-q", "--allow-empty", "-m", `pr ${n}`)
    git("-C", other, "push", "-q", "origin", `HEAD:refs/pull/${n}/head`)
    const path = join(fx.wts, `review-pr-${n}`)
    git("-C", fx.repo, "worktree", "add", "-q", "-b", `review/pr-${n}`, path, "origin/main")
    git("-C", path, "fetch", "-q", "origin", `refs/pull/${n}/head`)
    git("-C", path, "checkout", "-q", "--detach", "FETCH_HEAD")
    return { path, head: git("-C", other, "rev-parse", "HEAD") }
  }

  test("원격 브랜치에도 PR head 에도 없는 커밋이 있으면 남긴다", async () => {
    const { path, head } = reviewWorktree(71)
    fx.prViews["71"] = { state: "MERGED", headRefOid: head }
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "리뷰하며 만든 커밋")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 리뷰 워크트리 ${path} (#71): HEAD 가 원격 브랜치나 PR head 에 있는지 확인하지 못했다`)
  })

  test("그 커밋을 원격 브랜치에 올렸으면 지운다", async () => {
    const { path, head } = reviewWorktree(72)
    fx.prViews["72"] = { state: "MERGED", headRefOid: head }
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "리뷰하며 만든 커밋")
    git("-C", path, "push", "-q", "origin", "HEAD:refs/heads/review-fix")
    gone(path, await runSweep(["--apply"]))
  })

  test("PR 을 읽지 못하면 남긴다", async () => {
    const { path } = reviewWorktree(73)
    exists(path, await runSweep(["--apply"]))
  })
})
