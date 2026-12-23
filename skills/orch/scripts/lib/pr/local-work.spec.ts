// PR 브랜치를 연 로컬 워크트리의 변경 읽기. git 은 메모리 모델이 답하고 실제 저장소는 건드리지 않는다
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import type { LocalWork } from "../../core/merge-readiness.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { readLocalWork } from "./local-work.ts"

const result = (code = 0, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

function world(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "local-work-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const git = new MemoryGit()
  const repo = join(tmp, "repo")
  const tree = join(tmp, "wt")
  memoryLoopRepo(git, repo, { "a.txt": "a\n" })
  must(git, ["worktree", "add", "-q", "-b", "feat", tree, "main"], repo)
  let fetches = 0
  // broken 은 실패하게 할 git 하위 명령이다
  const read = (head: string, broken = "", branch = "feat") =>
    withRun(
      (argv, opts) => {
        const args = argv.slice(1)
        if (broken && args.includes(broken)) return result(128, "", `fatal: ${broken}`)
        return git.run(args, { cwd: opts?.cwd })
      },
      () =>
        readLocalWork(repo, branch, head, () => {
          fetches += 1
          return git.run(["fetch", "-q", "origin", "feat"], { cwd: repo })
        }),
    )
  const work = (head: string): LocalWork | null => {
    const got = read(head)
    assert.ok(got.ok, got.ok ? "" : got.error)
    return got.value
  }
  const commit = (dir: string, file: string, text: string): string => {
    writeFileSync(join(dir, file), text)
    must(git, ["add", "-A"], dir)
    must(git, ["commit", "-q", "-m", file], dir)
    return must(git, ["rev-parse", "HEAD"], dir).trim()
  }
  const head = must(git, ["rev-parse", "HEAD"], tree).trim()
  return { tmp, git, repo, tree, head, read, work, commit, fetches: () => fetches }
}

test("워크트리가 없거나 폴더가 사라졌거나 추적하지 않는 파일만 있으면 변경이 없는 것으로 읽는다", (t) => {
  const c = world(t)
  assert.deepEqual(c.read(c.head, "", "없는-브랜치"), { ok: true, value: null })
  writeFileSync(join(c.tree, "memo.txt"), "메모\n")
  assert.equal(c.work(c.head), null)
  rmSync(c.tree, { recursive: true })
  assert.equal(c.work(c.head), null)
})

test("큐가 base 를 합쳐 PR HEAD 가 로컬보다 앞서면 변경이 없는 것으로 읽고, 그 커밋이 로컬에 없을 때만 한 번 받는다", (t) => {
  const c = world(t)
  const other = join(c.tmp, "other")
  must(c.git, ["push", "-q", "origin", "feat"], c.tree)
  must(c.git, ["clone", "-q", join(c.tmp, "repo-origin.git"), other])
  must(c.git, ["checkout", "-q", "-b", "feat", "origin/feat"], other)
  const next = c.commit(other, "b.txt", "b\n")
  must(c.git, ["push", "-q", "origin", "feat"], other)
  assert.equal(c.work(next), null)
  assert.equal(c.work(next), null)
  assert.ok(c.fetches() <= 1)
})

test("PR 에 없는 커밋과 추적하는 파일의 변경을 세고, 서로 갈라진 브랜치도 막을 변경으로 읽는다", (t) => {
  const c = world(t)
  const local = c.commit(c.tree, "b.txt", "b\n")
  assert.deepEqual([c.work(c.head)?.ahead, c.work(c.head)?.files], [1, 0])
  writeFileSync(join(c.tree, "a.txt"), "고침\n")
  assert.deepEqual([c.work(local)?.ahead, c.work(local)?.files], [0, 1])
  // PR HEAD 는 같은 기준에서 다른 커밋으로 나아갔다
  must(c.git, ["checkout", "-q", "-b", "elsewhere", c.head], c.repo)
  const diverged = c.commit(c.repo, "c.txt", "c\n")
  assert.equal(c.work(diverged)?.ahead, 1)
})

test("상태 값은 같은 변경에서 그대로이고 커밋하거나 파일을 더 고치면 달라진다", (t) => {
  const c = world(t)
  writeFileSync(join(c.tree, "a.txt"), "하나\n")
  const first = c.work(c.head)?.state
  assert.match(String(first), /^[0-9a-f]{12}$/)
  assert.equal(c.work(c.head)?.state, first)
  writeFileSync(join(c.tree, "a.txt"), "둘\n")
  const second = c.work(c.head)?.state
  assert.notEqual(second, first)
  c.commit(c.tree, "a.txt", "둘\n")
  assert.notEqual(c.work(c.head)?.state, second)
})

test("worker 가 PR 브랜치를 rebase 하는 중이면 브랜치에서 떨어진 워크트리도 찾아, rebase 전의 push 하지 않은 커밋을 변경으로 읽는다", (t) => {
  const c = world(t)
  c.commit(c.tree, "b.txt", "b\n")
  must(c.git, ["checkout", "-q", "--detach", c.head], c.tree)
  assert.equal(c.work(c.head), null, "rebase 와 상관없이 떨어진 워크트리는 그 브랜치의 것으로 보지 않는다")
  const dotGit = join(c.tree, ".git")
  const gitDir =
    existsSync(dotGit) && statSync(dotGit).isFile()
      ? readFileSync(dotGit, "utf8")
          .replace(/^gitdir: /, "")
          .trim()
      : dotGit
  mkdirSync(join(gitDir, "rebase-merge"), { recursive: true })
  writeFileSync(join(gitDir, "rebase-merge/head-name"), "refs/heads/other\n")
  assert.equal(c.work(c.head), null, "다른 브랜치의 rebase 다")
  writeFileSync(join(gitDir, "rebase-merge/head-name"), "refs/heads/feat\n")
  assert.deepEqual([c.work(c.head)?.ahead, c.work(c.head)?.path], [1, c.tree])
})

test("워크트리 목록, 변경, 커밋 비교 가운데 하나라도 읽지 못하면 변경이 없는 것으로 보지 않는다", (t) => {
  const c = world(t)
  c.commit(c.tree, "b.txt", "b\n")
  // PR HEAD 를 받는 데는 성공해도 비교가 계속 실패하는 경우를 본다
  must(c.git, ["push", "-q", "origin", "feat"], c.tree)
  for (const broken of ["worktree", "status", "rev-list"]) {
    const got = c.read(c.head, broken)
    assert.equal(got.ok, false, broken)
    assert.match(got.ok ? "" : got.error, new RegExp(`fatal: ${broken}`))
  }
})
