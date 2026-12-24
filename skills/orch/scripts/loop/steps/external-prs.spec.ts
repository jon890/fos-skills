// 외부 PR 감시(loop/steps/external-prs.ts 머리 주석)의 대상 고르기, 기록과 알림 판정, 답글 읽기, 설정 읽기를 본다.
// 답글 읽기는 프로세스를 띄우지 않는 가짜 gh(modules/testkit/fake-run.ts)로 본다. GitHub 와 Orca 에는 닿지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fakeRun } from "../../../../../modules/testkit/fake-run.ts"
import type { FakeRule } from "../../../../../modules/testkit/fake-bin.ts"
import { withRun } from "../../lib/proc.ts"
import { ConfigError } from "../../lib/config.ts"
import { watchAuthors } from "../../lib/github/gh.ts"
import { authorReplies, readWatchState, watchedPrs, watchExternalPrs, watchStep } from "./external-prs.ts"
import type { WatchState } from "./external-prs.schema.ts"
import type { Reply, WatchDeps } from "./external-prs.ts"
import type { OtherPr } from "./shared.ts"
import { fakeOrca } from "../../../tests/helpers/loop-inproc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import type { StepContext, StepState } from "./context.ts"

const HEAD_A = "a".repeat(40)
const HEAD_B = "b".repeat(40)

function pr(number: number, more: Partial<OtherPr> = {}): OtherPr {
  return {
    number,
    author: "alice",
    branch: `feat/${number}`,
    head: HEAD_A,
    draft: false,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    url: `https://github.com/o/r/pull/${number}`,
    ...more,
  }
}

type Sent = { kind: string; pr: number; text: string }

function deps(replies: Record<number, Reply[] | string>, sent: Sent[], ok = true): WatchDeps & { reads: number[] } {
  const reads: number[] = []
  return {
    reads,
    replies: (p) => {
      reads.push(p.number)
      return replies[p.number] ?? []
    },
    notify: (kind, number, text) => {
      sent.push({ kind, pr: number, text })
      return ok
    },
  }
}

describe("감시할 외부 PR 고르기", () => {
  const others = [pr(1, { author: "Alice" }), pr(2, { author: "bob" }), pr(3, { author: "app/release-bot" }), pr(4, { author: "renovate[bot]" })]

  test("목록이 비었으면 아무 PR 도 보지 않는다", () => {
    assert.deepEqual(watchedPrs(others, []), [])
  })

  test("목록에 있는 작성자의 PR 만 대소문자를 가리지 않고 고른다", () => {
    assert.deepEqual(
      watchedPrs(others, ["alice"]).map((p) => p.number),
      [1],
    )
  })

  test("별표는 봇을 뺀 모든 외부 작성자를 고른다", () => {
    assert.deepEqual(
      watchedPrs(others, ["*"]).map((p) => p.number),
      [1, 2],
    )
  })

  test("봇 로그인을 목록에 적어도 고르지 않는다", () => {
    assert.deepEqual(watchedPrs(others, ["app/release-bot", "renovate[bot]"]), [])
  })
})

describe("외부 PR 의 변화 알림", () => {
  test("처음 본 PR 은 기준만 적고 알리지 않는다", () => {
    const state: WatchState = { prs: {} }
    const sent: Sent[] = []
    const errors = watchStep([pr(7)], state, deps({ 7: [{ at: "2026-12-01T01:00:00Z", url: "u1" }] }, sent))
    assert.deepEqual(errors, [])
    assert.deepEqual(sent, [])
    assert.deepEqual(state.prs["7"], { head: HEAD_A, updated_at: "2026-12-01T00:00:00Z", reply_at: "2026-12-01T01:00:00Z" })
  })

  test("head 가 바뀌면 새 커밋을 한 번 알린다", () => {
    const state: WatchState = { prs: { 7: { head: HEAD_A, updated_at: "u", reply_at: null } } }
    const sent: Sent[] = []
    watchStep([pr(7, { head: HEAD_B, updatedAt: "u" })], state, deps({}, sent))
    assert.deepEqual(sent, [{ kind: "EXTERNAL-PR-PUSHED", pr: 7, text: `#7(alice) 외부 PR 에 새 커밋 bbbbbbb 이 올라왔다. https://github.com/o/r/pull/7` }])
    assert.equal(state.prs["7"].head, HEAD_B)
    watchStep([pr(7, { head: HEAD_B, updatedAt: "u" })], state, deps({}, sent))
    assert.equal(sent.length, 1)
  })

  test("updatedAt 이 그대로면 답글을 읽지 않는다", () => {
    const state: WatchState = { prs: { 7: { head: HEAD_A, updated_at: "u", reply_at: null } } }
    const d = deps({}, [])
    watchStep([pr(7, { updatedAt: "u" })], state, d)
    assert.deepEqual(d.reads, [])
  })

  test("기준보다 늦은 작성자 답글만 세어 마지막 답글 주소로 알린다", () => {
    const state: WatchState = { prs: { 7: { head: HEAD_A, updated_at: "u1", reply_at: "2026-12-01T01:00:00Z" } } }
    const sent: Sent[] = []
    const replies = [
      { at: "2026-12-01T01:00:00Z", url: "old" },
      { at: "2026-12-01T03:00:00Z", url: "last" },
      { at: "2026-12-01T02:00:00Z", url: "mid" },
    ]
    watchStep([pr(7, { updatedAt: "u2" })], state, deps({ 7: replies }, sent))
    assert.deepEqual(sent, [{ kind: "EXTERNAL-PR-REPLY", pr: 7, text: "#7(alice) 외부 PR 에 작성자 답글 2개가 달렸다. last" }])
    assert.deepEqual(state.prs["7"], { head: HEAD_A, updated_at: "u2", reply_at: "2026-12-01T03:00:00Z" })
  })

  test("새 답글 없이 updatedAt 만 바뀌면 알리지 않고 시각만 옮긴다", () => {
    const state: WatchState = { prs: { 7: { head: HEAD_A, updated_at: "u1", reply_at: null } } }
    const sent: Sent[] = []
    watchStep([pr(7, { updatedAt: "u2" })], state, deps({ 7: [] }, sent))
    assert.deepEqual(sent, [])
    assert.equal(state.prs["7"].updated_at, "u2")
  })

  test("알리지 못한 변화는 기록에 반영하지 않아 다음 틱이 다시 알린다", () => {
    const state: WatchState = { prs: { 7: { head: HEAD_A, updated_at: "u1", reply_at: null } } }
    const sent: Sent[] = []
    const row = pr(7, { head: HEAD_B, updatedAt: "u2" })
    watchStep([row], state, deps({ 7: [{ at: "t", url: "x" }] }, sent, false))
    assert.deepEqual(state.prs["7"], { head: HEAD_A, updated_at: "u1", reply_at: null })
    watchStep([row], state, deps({ 7: [{ at: "t", url: "x" }] }, sent))
    assert.deepEqual(
      sent.map((s) => s.kind),
      ["EXTERNAL-PR-PUSHED", "EXTERNAL-PR-REPLY", "EXTERNAL-PR-PUSHED", "EXTERNAL-PR-REPLY"],
    )
    assert.deepEqual(state.prs["7"], { head: HEAD_B, updated_at: "u2", reply_at: "t" })
  })

  test("답글을 읽지 못하면 오류를 내고 기준을 그대로 둔다", () => {
    const state: WatchState = { prs: { 7: { head: HEAD_A, updated_at: "u1", reply_at: null } } }
    const errors = watchStep([pr(7, { updatedAt: "u2" }), pr(8)], state, deps({ 7: "읽기 실패", 8: "읽기 실패" }, []))
    assert.deepEqual(errors, ["#7: 읽기 실패", "#8: 읽기 실패"])
    assert.equal(state.prs["7"].updated_at, "u1")
    assert.equal(state.prs["8"], undefined)
  })

  test("더 이상 감시하지 않는 PR 의 기록은 지운다", () => {
    const state: WatchState = { prs: { 7: { head: HEAD_A, updated_at: "u", reply_at: null }, 9: { head: HEAD_A, updated_at: "u", reply_at: null } } }
    watchStep([pr(7, { updatedAt: "u" })], state, deps({}, []))
    assert.deepEqual(Object.keys(state.prs), ["7"])
  })
})

test("담당 범위를 읽지 못한 PR 이 있어도 다른 PR 의 변화를 알리고, 읽지 못한 PR 의 기준은 남긴다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "external-prs-step-")))
  const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCA: process.env.ORCA }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(repo, { recursive: true, force: true })
  })
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch"), ORCA: "orca" })
  const file = join(repo, ".orch", "state", "external-prs.json")
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  const base = { head: HEAD_A, updated_at: "2026-12-01T00:00:00Z", reply_at: null }
  writeFileSync(file, JSON.stringify({ prs: { 7: base, 8: base } }))
  const orca = fakeOrca()
  const skipPeerPr = (number: number) => {
    if (number === 7) throw new Error("HTTP 410: This issue was deleted")
    return false
  }
  const ctx = { repo, primary: "r", previous: {}, watchAuthors: ["alice"], skipPeerPr } as unknown as StepContext
  const state = { prs: { ok: true, mine: [], others: [pr(7, { head: HEAD_B }), pr(8, { head: HEAD_B })] } } as unknown as StepState
  const git = repoGit((argv) => assert.fail(`모르는 명령: ${argv.join(" ")}`))
  const { errors } = await withRun(orca.runner(git), () => watchExternalPrs(ctx, state))
  assert.deepEqual(
    orca
      .sent()
      .filter((one) => one.kind === "EXTERNAL-PR-PUSHED")
      .map((one) => /^#\d+/.exec(one.text)?.[0]),
    ["#8"],
  )
  assert.match(String(errors?.["external-prs@r"]), /^#7 의 담당 범위를 읽지 못했다: HTTP 410/)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).prs, { 7: base, 8: { ...base, head: HEAD_B } })
})

describe("기록 파일과 설정", () => {
  let dir: string
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "external-prs-")))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test("기록이 없거나 깨졌으면 빈 기록이고 형식이 틀린 항목은 버린다", () => {
    assert.deepEqual(readWatchState(join(dir, "none.json")), { prs: {} })
    const file = join(dir, "state.json")
    writeFileSync(file, "{")
    assert.deepEqual(readWatchState(file), { prs: {} })
    writeFileSync(file, JSON.stringify({ prs: { 1: { head: "h", updated_at: "u", reply_at: null }, 2: { head: 1 } } }))
    assert.deepEqual(readWatchState(file), { prs: { 1: { head: "h", updated_at: "u", reply_at: null } } })
  })

  test("감시 작성자 설정이 없으면 감시하지 않는다", () => {
    assert.deepEqual(watchAuthors({}), [])
    assert.deepEqual(watchAuthors({ pipeline: { watch_authors: ["alice", "*"] } }), ["alice", "*"])
  })

  test("감시 작성자 설정이 문자열 목록이 아니면 설정 오류다", () => {
    assert.throws(() => watchAuthors({ pipeline: { watch_authors: "alice" } }), ConfigError)
    assert.throws(() => watchAuthors({ pipeline: { watch_authors: ["alice", ""] } }), ConfigError)
  })
})

describe("작성자 답글 읽기", () => {
  let dir: string
  let saved: string | undefined
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "external-prs-gh-")))
    saved = process.env.GH
    process.env.GH = "gh"
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.GH
    else process.env.GH = saved
    rmSync(dir, { recursive: true, force: true })
  })

  // 가짜 gh 규칙으로 답하는 run 안에서 action 을 돌린다
  const withGh = <T>(rules: FakeRule[], action: () => T) => {
    // 저장소 위치와 origin 주소는 git 이 답한다. 임시 폴더를 github.com/o/r 의 checkout 으로 보이게 한다
    const gh = fakeRun({
      gh: rules,
      git: [
        { args: ["remote", "get-url", "origin"], stdout: "https://github.com/o/r.git\n" },
        { args: ["rev-parse"], stdout: `${dir}/.git\n` },
      ],
    })
    return { gh, got: withRun(gh.run, action) }
  }

  test("PR 댓글과 리뷰 줄 댓글에서 PR 작성자의 답글만 모은다", () => {
    const { gh, got } = withGh(
      [
        { args: ["repos/o/r/issues/7/comments?per_page=100"], stdout: "Alice\t2026-12-01T01:00:00Z\thttps://c/1\nbob\t2026-12-01T02:00:00Z\thttps://c/2\n" },
        { args: ["repos/o/r/pulls/7/comments?per_page=100"], stdout: "alice\t2026-12-01T03:00:00Z\thttps://c/3\n" },
      ],
      () => authorReplies(dir, pr(7)),
    )
    assert.deepEqual(got, [
      { at: "2026-12-01T01:00:00Z", url: "https://c/1" },
      { at: "2026-12-01T03:00:00Z", url: "https://c/3" },
    ])
    assert.ok(
      gh
        .calls()
        .filter((call) => call.argv[0] === "gh")
        .every((call) => call.argv.includes("--hostname") && call.argv.includes("github.com")),
      JSON.stringify(gh.calls()),
    )
  })

  test("gh 가 실패하면 오류 이유를 돌려준다", () => {
    const { got } = withGh([{ stderr: "HTTP 404", code: 1 }], () => authorReplies(dir, pr(7)))
    assert.equal(typeof got, "string")
    assert.match(got as string, /HTTP 404/)
  })
})
