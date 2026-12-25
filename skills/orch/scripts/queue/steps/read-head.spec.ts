// 원격을 받지 못해 새 커밋을 확인하지 못한 PR 을 언제 읽지 않은 커밋으로 적는지 본다(read-head.ts 의 settleUnconfirmed).
// 큐 전체의 흐름은 queue/merge-queue-overlap.spec.ts 가 본다. git 은 메모리 가짜가 답하고 프로세스를 띄우지 않는다
import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { ConfigError } from "../../lib/config.ts"
import { readUnreadHolds } from "../../lib/queue/unread-hold.ts"
import type { StepState } from "./model.ts"
import { HeadChanged } from "./model.ts"
import { noteHandedUnread, refuseUnread, settleUnconfirmed } from "./read-head.ts"
import type { GatePr } from "./pr.ts"

// PR 1(feat)을 읽은 뒤 기준 브랜치만 합친 커밋이 올라왔다. 기준 브랜치를 받는 fetch 는 실패한다
function world(t: TestContext) {
  const repo = join(tempDir("read-head-", t), "repo")
  const memory = new MemoryGit()
  memoryLoopRepo(memory, repo, { "a.txt": "a\n" })
  const git = (...args: string[]) => must(memory, args, repo).trim()
  git("checkout", "-q", "-b", "feat")
  git("commit", "-q", "--allow-empty", "-m", "feat")
  const read = git("rev-parse", "HEAD")
  git("checkout", "-q", "main")
  git("commit", "-q", "--allow-empty", "-m", "main")
  git("push", "-q", "origin", "main")
  const head = git("commit-tree", git("rev-parse", "main^{tree}"), "-p", read, "-p", "main", "-m", "Merge")
  git("push", "-q", "origin", `${head}:refs/heads/feat`)
  const state = {
    repoDir: repo,
    p: { n: "1", ph: head, branch: "feat", base: "main", cross: false },
    o: { continueOnHold: true },
    expectHead: null,
    joinReturns: false,
    rechecking: false,
    stopped: null,
  } as unknown as StepState
  const pr: GatePr = { state: "OPEN", mergeable: "", headRefOid: head, headRefName: "feat", baseRefName: "main" }
  const inside = async (action: () => void) => {
    const done = await inProcess(
      () => {
        action()
        return 0
      },
      {
        cwd: repo,
        runner: (argv, opts, refuse) => {
          if (argv[0] !== "git") return refuse(argv, opts)
          if (argv.at(-1) === "+refs/heads/main:refs/remotes/origin/main") return { code: 128, stdout: "", stderr: "fatal: unable to access", timedOut: false }
          return { ...memory.run(argv.slice(1), { cwd: opts.cwd ?? repo, env: opts.env }), timedOut: false }
        },
      },
    )
    assert.equal(done.code, 0, done.stderr)
  }
  const holds = async () => {
    let found: string[][] = []
    await inside(() => {
      found = Object.entries(readUnreadHolds(repo)).map(([n, hold]) => [n, hold.checked, hold.head])
    })
    return found
  }
  return { state, pr, read, head, inside, holds }
}

for (const [who, joinReturns] of [
  ["상주 루프가 넘긴 PR 은 이 큐가 다시 보지 않으므로 적는다", false],
  ["직접 건 큐가 넘긴 PR 은 그 큐가 제 차례에 다시 보므로 적지 않는다", true],
] as const) {
  test(`원격을 받지 못해 확인하지 못했을 때, ${who}`, async (t) => {
    const w = world(t)
    Object.assign(w.state, { expectHead: w.read, joinReturns })
    await w.inside(() => {
      assert.equal(noteHandedUnread(w.state, w.read), false)
      settleUnconfirmed(w.state, "1", new Error("HEAD 가 다르다"))
    })
    assert.deepEqual(await w.holds(), joinReturns ? [] : [["1", w.read, w.head]])
  })
}

test("정리 전 재판정이 남았으면 적지 않고, 다른 PR 의 설정 오류로 큐가 끝나면 적는다", async (t) => {
  const w = world(t)
  await w.inside(() => {
    assert.throws(() => refuseUnread(w.state, "검사 중", w.read, w.pr), HeadChanged)
    settleUnconfirmed(w.state, "1", new Error("보류"))
    settleUnconfirmed(w.state, "2", new Error("보류"))
  })
  assert.deepEqual(await w.holds(), [])
  await w.inside(() => settleUnconfirmed(w.state, "2", new ConfigError("설정 오류")))
  assert.deepEqual(await w.holds(), [["1", w.read, w.head]])
})
