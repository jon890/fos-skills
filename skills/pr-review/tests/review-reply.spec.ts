// review_reply.ts 의 replyAsReview 가 --no-fix 와 --fix-commit 에 따라 스레드를 닫는지 본다.
// 프로세스를 띄우지 않고 gh 를 메모리 가짜로 대신한다. 명령 인자 처리는 review_threads.ts 의 main 을 직접 불러 본다
import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { test, type TestContext } from "node:test"
import { replyAsReview, type Gh } from "../scripts/review_reply.ts"
import { main } from "../scripts/review_threads.ts"

const FIX = "f".repeat(40)

// 스레드 둘(T1 닫히지 않음, T2 이미 닫힘)이 있는 PR #7 을 흉내 낸다. 부른 GraphQL 변경과 REST 경로를 남긴다
// thread 는 닫기 요청의 응답이 담는 스레드다
function fakeGh(head = FIX, thread: (id?: string) => unknown = (id) => ({ id, isResolved: true })) {
  const calls: string[] = []
  const gh: Gh = (args) => {
    const query = args.find((a) => a.startsWith("query="))?.slice("query=".length) ?? ""
    const id = args.find((a) => a.startsWith("id="))?.slice("id=".length) ?? args.find((a) => a.startsWith("threadId="))?.slice("threadId=".length)
    const data = (value: unknown): [number, string, string] => [0, JSON.stringify({ data: value }), ""]
    if (args[1] !== "graphql") {
      calls.push(`rest ${args[1]}`)
      return [0, `${head}\n`, ""]
    }
    if (query.includes("resolveReviewThread")) {
      calls.push(`resolve ${id}`)
      return data({ resolveReviewThread: { thread: thread(id) } })
    }
    if (query.includes("addPullRequestReviewThreadReply")) {
      calls.push(`reply ${id}`)
      return data({ addPullRequestReviewThreadReply: { comment: { url: "u" } } })
    }
    if (query.includes("submitPullRequestReview")) {
      calls.push("submit")
      return data({ submitPullRequestReview: { pullRequestReview: { url: "r" } } })
    }
    if (query.includes("addPullRequestReview(")) {
      calls.push("review")
      return data({ addPullRequestReview: { pullRequestReview: { id: "R1" } } })
    }
    if (query.includes("states:[PENDING]")) return data({ node: { reviews: { nodes: [] } } })
    return data({
      node: {
        id,
        isResolved: id === "T2",
        pullRequest: { id: "PR7", number: 7, url: "https://github.com/o/r/pull/7" },
        comments: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
      },
    })
  }
  return { gh, calls }
}

// 스크립트는 fs.writeSync 로 fd 1, 2 에 쓴다. 그 호출을 가로채 표준 오류만 모은다
function quiet(t: TestContext) {
  const err: string[] = []
  const real = fs.writeSync
  t.mock.method(fs, "writeSync", (fd: number, buf: Buffer | string, ...rest: unknown[]) => {
    if (fd !== 1 && fd !== 2) return (real as (...a: unknown[]) => number)(fd, buf, ...rest)
    if (fd === 2) err.push(String(buf))
    return Buffer.byteLength(buf)
  })
  syncBuiltinESMExports()
  t.after(() => syncBuiltinESMExports())
  return err
}

const ENTRIES = [
  { tid: "T1", body: "이 PR 범위 밖이라 고치지 않는다. 후속 후보로 남겼다" },
  { tid: "T2", body: "이미 닫힌 스레드에도 근거를 남긴다" },
]

test("고치지 않고 닫는 회신(noFix)은 수정 커밋을 확인하지 않고 닫히지 않은 스레드만 resolve 한다", (t) => {
  quiet(t)
  const { gh, calls } = fakeGh()
  assert.equal(replyAsReview(gh, ENTRIES, { host: "github.com", noFix: true, dryRun: false }), 0)
  assert.deepEqual(calls, ["review", "reply T1", "reply T2", "submit", "resolve T1"])
})

test("수정 커밋도 noFix 도 없으면 회신만 하고 스레드는 닫지 않는다", (t) => {
  quiet(t)
  const { gh, calls } = fakeGh()
  assert.equal(replyAsReview(gh, ENTRIES, { host: "github.com", dryRun: false }), 0)
  assert.deepEqual(calls, ["review", "reply T1", "reply T2", "submit"])
})

test("수정 커밋으로 닫을 때는 그 커밋이 PR head 에 있는지 확인한 뒤 resolve 한다", (t) => {
  quiet(t)
  const { gh, calls } = fakeGh()
  assert.equal(replyAsReview(gh, ENTRIES, { host: "github.com", fixCommit: FIX, dryRun: false }), 0)
  assert.deepEqual(calls, ["rest repos/o/r/pulls/7", "review", "reply T1", "reply T2", "submit", "rest repos/o/r/pulls/7", "resolve T1"])
})

test("닫기 요청의 응답이 닫혔다고 하지 않으면 그 스레드를 실패로 세고 나머지를 닫은 뒤 1", (t) => {
  for (const closed of [{ id: "T1", isResolved: false }, null]) {
    const err = quiet(t)
    const { gh, calls } = fakeGh(FIX, (id) => (id === "T1" ? closed : { id, isResolved: true }))
    const entries = [ENTRIES[0], { tid: "T3", body: "근거" }]
    assert.equal(replyAsReview(gh, entries, { host: "github.com", noFix: true, dryRun: false }), 1)
    assert.deepEqual(calls.slice(-2), ["resolve T1", "resolve T3"])
    assert.match(err.join(""), /^\[T1\] resolve 실패/)
    t.mock.restoreAll()
  }
})

test("--no-fix 는 --resolve 없이, 또는 --fix-commit 과 함께 주면 아무것도 달지 않고 사용법 오류 2 로 끝난다", (t) => {
  const err = quiet(t)
  const cases: [string[], RegExp][] = [
    [["reply-batch", "--repo", "o/r", "--no-fix", "m.json"], /--no-fix 는 --resolve 와 함께/],
    [["reply-batch", "--repo", "o/r", "--resolve", "--no-fix", "--fix-commit", FIX, "m.json"], /함께 주지 않는다/],
    [["reply-batch", "--repo", "o/r", "--resolve", "m.json"], /--fix-commit.*--no-fix/],
    [["resolve", "--repo", "o/r", "--no-fix", "T1"], /reply 와 reply-batch 에만/],
  ]
  for (const [argv, reason] of cases) {
    err.length = 0
    assert.equal(main(argv), 2, argv.join(" "))
    assert.match(err.join(""), reason, argv.join(" "))
  }
})
