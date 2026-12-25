// 원격을 받지 못해 새 커밋을 확인하지 못한 PR 을 어떻게 적고 지우는지 본다(read-head.ts 의 unconfirmedCommits, confirmed).
// 큐 전체의 흐름은 queue/merge-queue-overlap.spec.ts 가 본다. git 은 메모리 가짜가 답하고 프로세스를 띄우지 않는다
import assert from "node:assert/strict"
import { mkdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { readUnreadHolds, recordUnreadHold, unreadHoldsFile } from "../../lib/queue/unread-hold.ts"
import type { StepState } from "./model.ts"
import { HeadChanged } from "./model.ts"
import { checkReadHead, noteHandedUnread, recordUnread, refuseUnread } from "./read-head.ts"
import type { GatePr } from "./pr.ts"

// PR 1(feat)을 읽은 뒤 기준 브랜치만 합친 커밋이 올라왔다. net.down 이면 기준 브랜치를 받는 fetch 가 실패한다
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
  const net = { down: true }
  const state = {
    repoDir: repo,
    p: { n: "1", ph: head, branch: "feat", base: "main", cross: false },
    o: { continueOnHold: true },
    expectHead: null,
    joinReturns: false,
    rechecking: false,
    readHeads: new Map<string, string>(),
    unreadableHeads: new Map<string, string>(),
    followHead: () => {},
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
          if (net.down && argv.at(-1) === "+refs/heads/main:refs/remotes/origin/main") return { code: 128, stdout: "", stderr: "fatal: unable to access", timedOut: false }
          return { ...memory.run(argv.slice(1), { cwd: opts.cwd ?? repo, env: opts.env }), timedOut: false }
        },
      },
    )
    assert.equal(done.code, 0, done.stderr)
    return done
  }
  const holds = async () => {
    let found: string[][] = []
    await inside(() => {
      found = Object.entries(readUnreadHolds(repo)).map(([n, hold]) => [n, hold.checked, hold.head])
    })
    return found
  }
  return { state, net, pr, read, head, inside, holds }
}

for (const [who, joinReturns] of [
  ["상주 루프가 넘긴 PR", false],
  ["직접 건 큐가 넘긴 PR", true],
] as const) {
  test(`원격을 받지 못해 확인하지 못한 ${who}은 새 HEAD 가 아니라 읽은 HEAD 로 바로 적는다`, async (t) => {
    const w = world(t)
    Object.assign(w.state, { expectHead: w.read, joinReturns })
    await w.inside(() => assert.equal(noteHandedUnread(w.state, w.read), false))
    assert.deepEqual(await w.holds(), [["1", w.read, w.read]])
  })
}

test("다시 판정해 기준 브랜치만 합친 것으로 확인되면 제가 적은 기록을 지운다", async (t) => {
  const w = world(t)
  await w.inside(() => assert.throws(() => refuseUnread(w.state, "검사 중", w.read, w.pr), HeadChanged))
  assert.deepEqual(await w.holds(), [["1", w.read, w.read]])
  w.net.down = false
  await w.inside(() => assert.equal(refuseUnread(w.state, "검사 중", w.read, w.pr), "base"))
  assert.deepEqual(await w.holds(), [])
})

test("PR 이 읽은 HEAD 로 돌아왔으면 제가 적은 기록을 지운다", async (t) => {
  const w = world(t)
  w.state.readHeads.set("1", w.read)
  await w.inside(() => assert.throws(() => checkReadHead(w.state), HeadChanged))
  assert.equal((await w.holds()).length, 1)
  w.state.p.ph = w.read
  await w.inside(() => checkReadHead(w.state))
  assert.deepEqual(await w.holds(), [])
})

test("앞서 적힌 다른 보류는 덮지도 지우지도 않는다", async (t) => {
  const w = world(t)
  const before = "b".repeat(40)
  await w.inside(() => {
    recordUnreadHold(w.state.repoDir, 1, { checked: "a".repeat(40), head: before, at: "2026-01-01T00:00:00Z" })
    assert.throws(() => refuseUnread(w.state, "검사 중", w.read, w.pr), HeadChanged)
  })
  assert.deepEqual(await w.holds(), [["1", "a".repeat(40), before]])
  w.net.down = false
  await w.inside(() => assert.equal(refuseUnread(w.state, "검사 중", w.read, w.pr), "base"))
  assert.deepEqual(await w.holds(), [["1", "a".repeat(40), before]])
})

test("제가 적은 뒤 읽지 않은 커밋으로 새로 적은 보류는 지우지 않는다", async (t) => {
  const w = world(t)
  await w.inside(() => {
    assert.throws(() => refuseUnread(w.state, "검사 중", w.read, w.pr), HeadChanged)
    recordUnread(w.state, "1", { checked: w.read, head: w.head })
  })
  w.net.down = false
  await w.inside(() => assert.equal(refuseUnread(w.state, "검사 중", w.read, w.pr), "base"))
  assert.deepEqual(await w.holds(), [["1", w.read, w.head]])
})

test("파일에 적지 못해도 보류는 그대로 하고 경고를 낸다", async (t) => {
  const w = world(t)
  // 파일 자리에 폴더가 있어 쓰지 못한다
  await w.inside(() => {
    recordUnreadHold(w.state.repoDir, 2, { checked: w.read, head: w.read, at: "2026-01-01T00:00:00Z" })
    unreadHoldsFile(w.state.repoDir).write((file) => {
      unlinkSync(file)
      mkdirSync(file)
    })
  })
  const done = await w.inside(() => assert.throws(() => refuseUnread(w.state, "검사 중", w.read, w.pr), HeadChanged))
  assert.match(done.stdout, /경고: 1 읽지 않은 커밋의 보류를 적지 못했다/)
})
