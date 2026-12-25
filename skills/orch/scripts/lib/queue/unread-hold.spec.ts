// 보류한 PR 에서 어떤 커밋의 리뷰를 인정하는지 본다. git 은 메모리 가짜가 답하고 프로세스를 띄우지 않는다
import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { reviewableHeads } from "./unread-hold.ts"

// 큐가 읽은 HEAD(read) 위에 더해진 커밋들
function world(t: TestContext) {
  const repo = join(tempDir("unread-hold-", t), "repo")
  const memory = new MemoryGit()
  memoryLoopRepo(memory, repo, { "a.txt": "a\n" })
  const git = (...args: string[]) => must(memory, args, repo).trim()
  git("checkout", "-q", "-b", "feat")
  git("commit", "-q", "--allow-empty", "-m", "feat")
  const read = git("rev-parse", "HEAD")
  const first = git("rev-parse", "main")
  git("commit", "-q", "--allow-empty", "-m", "worker")
  const worker = git("rev-parse", "HEAD")
  git("checkout", "-q", "main")
  git("rm", "-q", "a.txt")
  git("commit", "-q", "-m", "main")
  git("push", "-q", "origin", "main")
  const merge = (tree: string) => git("commit-tree", git("rev-parse", `${tree}^{tree}`), "-p", read, "-p", "main", "-m", "Merge")
  const heads = async (hold: { checked: string; head: string } | null, head: string) => {
    let found: string[] | undefined
    const done = await inProcess(
      () => {
        found = reviewableHeads(repo, hold ? { "1": { ...hold, at: "2026-01-01T00:00:00Z" } } : {}, { number: 1, head, base: "main" })
        return 0
      },
      {
        cwd: repo,
        runner: (argv, opts, refuse) => (argv[0] === "git" ? { ...memory.run(argv.slice(1), { cwd: opts.cwd ?? repo, env: opts.env }), timedOut: false } : refuse(argv, opts)),
      },
    )
    assert.equal(done.code, 0, done.stderr)
    return found
  }
  // edited 는 합치면서 기준 브랜치가 지운 파일을 되살린 것이다
  return { read, worker, base: merge("main"), edited: merge(first), heads }
}

test("임시 기록의 HEAD 와 같거나 기준 브랜치만 합쳤으면 보류하지 않은 PR 처럼 보통 규칙으로 판정하게 한다", async (t) => {
  const w = world(t)
  const temporary = { checked: w.read, head: w.read }
  assert.equal(await w.heads(null, w.base), undefined)
  assert.equal(await w.heads(temporary, w.read), undefined)
  assert.equal(await w.heads(temporary, w.base), undefined)
})

test("임시 기록 위에 내용을 바꾼 합치기나 일반 커밋이 있으면 지금 HEAD 의 리뷰만 인정한다", async (t) => {
  const w = world(t)
  const temporary = { checked: w.read, head: w.read }
  assert.deepEqual(await w.heads(temporary, w.edited), [w.edited])
  assert.deepEqual(await w.heads(temporary, w.worker), [w.worker])
})

test("읽지 않은 커밋으로 적은 보류는 지금 HEAD 와 보류할 때의 HEAD 의 리뷰만 인정한다", async (t) => {
  const w = world(t)
  for (const checked of ["c".repeat(40), ""]) {
    assert.deepEqual(await w.heads({ checked, head: w.read }, w.read), [w.read])
    assert.deepEqual(await w.heads({ checked, head: w.read }, w.base), [w.base, w.read])
  }
})
