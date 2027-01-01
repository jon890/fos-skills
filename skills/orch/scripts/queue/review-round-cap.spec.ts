// 믿는 봇 영수증으로 세는 재리뷰 회차와 상한. 같은 커밋은 한 회차이고, 상한에서는 요청을 막는다.

import { withReviewSource } from "../lib/pr/fallback-review.ts"
import { evidence, trust } from "../../tests/fixtures/fallback-review.ts"
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, type TestContext } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { autoMergeConfig, DEFAULT_REVIEW_MAX_ROUNDS, type TrustedReviewBot } from "../core/auto-merge.ts"
import { ConfigError } from "../lib/config.ts"
import type { BotReviewData } from "../lib/review/review-bot.ts"
import { checkReadiness } from "../lib/pr/merge-readiness.ts"
import { botRereviewAwaited, judgeTrustedBotReviews, reviewRounds } from "../lib/review/review-bot.ts"
import { requestBotReview } from "../lib/review/review-request.ts"
import { context, initialState, stepContext } from "../loop/steps/context.ts"
import { requestMissingBotReviews } from "../loop/steps/review-request.ts"
import type { OwnPr } from "../loop/steps/shared.ts"
import { main } from "./review-request.ts"
import { Usage } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"
import { BOT, BOT_SETTING, MARKER } from "../../tests/fixtures/codex-review.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { withRun } from "../lib/proc.ts"
import { ReviewGitHub } from "../../tests/fixtures/review-memory.ts"

const C1 = "a".repeat(40)
const C2 = "b".repeat(40)
const C3 = "c".repeat(40)
const C4 = "d".repeat(40)
const C5 = "e".repeat(40)
const COMMITS = [C1, C2, C3, C4, C5]
const OTHER_MARKER = "<!-- other-review-receipt:v1 -->"
const OTHER = { __typename: "Bot", login: "other-reviewer" }
const OTHER_SETTING = {
  login: "other-reviewer[bot]",
  receipt_marker: OTHER_MARKER,
  reviewed_commit: BOT_SETTING.reviewed_commit,
}

const at = (day: number) => `2026-01-0${day}T00:00:00Z`

function bots(maxRounds?: number, request = true): TrustedReviewBot[] {
  const autoReview: Record<string, unknown> = {
    trusted_bots: [{ ...BOT_SETTING, ...(request ? { request_comment: "@codex review" } : {}) }],
  }
  if (maxRounds !== undefined) autoReview.max_rounds = maxRounds
  return autoMergeConfig({ queue: { auto_review: autoReview } }).review?.trustedBots ?? []
}

function comment(commit: string, day: number, author = BOT, marker = MARKER) {
  return {
    author,
    createdAt: at(day),
    body: `${marker}\n\n**Reviewed commit:** \`${commit.slice(0, 10)}\``,
  }
}

function review(commit: string, day: number, state: string, author = BOT) {
  return {
    author,
    state,
    submittedAt: at(day),
    body: `${MARKER}\n\n**Reviewed commit:** \`${commit.slice(0, 10)}\``,
    commit: { oid: commit },
  }
}

function finding(commit: string | undefined, id: string, resolved = true) {
  return {
    id,
    isResolved: resolved,
    comments: {
      nodes: [
        {
          id: `${id}-c`,
          author: BOT,
          createdAt: at(1),
          body: "![P1 Badge] 고칠 것",
          ...(commit === undefined ? {} : { originalCommit: { oid: commit } }),
        },
      ],
    },
  }
}

// 회차는 앞 영수증에 P1 지적이 있던 재리뷰만 센다. 앞 회차마다 고친 P1 스레드를 둔다
function fixedP1(...commits: string[]) {
  return commits.map((commit) => finding(commit, `F${commit[0]}`))
}

function data(parts: Partial<BotReviewData> = {}): BotReviewData {
  return { comments: [], reviews: [], reviewThreads: [], commits: COMMITS, ...parts }
}

function page(nodes: unknown[]) {
  return { nodes, pageInfo: { hasNextPage: false } }
}

function pullRequest(head: string, rows: BotReviewData) {
  return {
    headRefOid: head,
    state: "OPEN",
    isDraft: false,
    commits: { nodes: (rows.commits ?? []).map((oid) => ({ commit: { oid } })) },
    comments: page(rows.comments),
    reviews: page(rows.reviews),
    reviewThreads: page(rows.reviewThreads),
    timelineItems: { nodes: [], pageInfo: { hasPreviousPage: false } },
    ...(rows.reactions
      ? {
          reactionGroups: rows.reactions.map((reaction) => ({ content: reaction.content, reactors: { nodes: [reaction.reactor] } })),
        }
      : {}),
  }
}

function ownPr(head: string): OwnPr {
  return {
    number: 12,
    head,
    branch: "fix/example",
    author: "worker",
    draft: false,
    body: "",
    base: "main",
    title: "example",
    url: "https://github.test/o/r/pull/12",
    host: "github.test",
    slug: "o/r",
    rollup: [],
  }
}

// 이 파일의 회차 장면은 상한 4 로 짰다. 기본값(2)은 따로 본다
function harness(t: TestContext, maxRounds: number | undefined = 4, request = true) {
  const repo = tempDir("review-round-", t)
  const fake = withFake(t, repo)
  const trusted = bots(maxRounds, request)
  const autoMerge = autoMergeConfig({
    queue: {
      auto_review: {
        trusted_bots: [{ ...BOT_SETTING, ...(request ? { request_comment: "@codex review" } : {}) }],
        ...(maxRounds === undefined ? {} : { max_rounds: maxRounds }),
      },
    },
  })
  const ctx = stepContext({ ...context(repo, undefined, undefined), autoMerge }, 1)
  const arm = (head: string, rows: BotReviewData) => {
    fake.showPr(12, { headRefOid: head, url: "https://github.test/o/r/pull/12" }).showReviews(12, pullRequest(head, rows))
  }
  const posts = () => fake.posts()
  const ask = (head: string, source: "loop" | "gate") => fake.run(() => requestBotReview(repo, ownPr(head), head, trusted, source, autoMerge.review?.maxRounds))
  const tick = (head: string, now: number) => fake.run(() => requestMissingBotReviews(ctx, { ...initialState(), prs: { ok: true, mine: [ownPr(head)] } }, now))
  return { repo, fake, arm, posts, ask, tick, trusted, autoMerge }
}

function speak(t: TestContext) {
  const out: string[] = []
  const err: string[] = []
  t.mock.method(console, "log", (...args: unknown[]) => {
    out.push(args.map(String).join(" "))
  })
  t.mock.method(console, "error", (...args: unknown[]) => {
    err.push(args.map(String).join(" "))
  })
  return { out, err }
}

// git init 대신 .git 폴더로 저장소를 표시한다. 저장소 위치를 묻는 git 은 withFake 의 가짜(repo-git.ts)가 답한다
function gitRepo(t: TestContext): string {
  const repo = tempDir("review-round-cmd-", t)
  mkdirSync(join(repo, ".git"))
  return repo
}

function writeReviewConfig(repo: string, autoReview: unknown) {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: autoReview } }))
}

// GitHub 은 메모리 모델이 답하고, 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다.
// 그 밖의 명령(포트를 거치지 않은 gh 포함)은 띄우지 않고 실패로 답한 뒤, 테스트 끝에 없었는지 본다
function withFake(t: TestContext, repo: string): ReviewGitHub {
  const strays: string[][] = []
  const git = repoGit((argv) => {
    strays.push(argv)
    return { code: 1, stdout: "", stderr: "unexpected call", timedOut: false }
  })
  const previous = { ORCH_DIR: process.env.ORCH_DIR }
  Object.assign(process.env, { ORCH_DIR: join(repo, ".orch") })
  t.after(() => {
    assert.deepEqual(strays, [], "포트를 거치지 않은 명령 호출이 있다")
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const fake = new ReviewGitHub()
  const run = fake.run.bind(fake)
  fake.run = (action) => withRun(git, () => run(action))
  return fake
}

describe("리뷰 회차 상한", { concurrency: 1 }, () => {
  test("같은 커밋의 짧은 영수증과 긴 영수증, 다른 봇 영수증은 한 회차이고 긴 해시를 남긴다", () => {
    const trusted = autoMergeConfig({ queue: { auto_review: { trusted_bots: [BOT_SETTING, OTHER_SETTING] } } }).review?.trustedBots ?? []
    const rows = data({
      comments: [comment(C1, 1), { ...comment(C1, 3, OTHER, OTHER_MARKER), body: `${OTHER_MARKER}\n\n**Reviewed commit:** \`${C1.slice(0, 10)}\`` }],
      reviews: [{ ...review(C1, 2, "COMMENTED"), body: `${MARKER}\n\n**Reviewed commit:** \`${C1}\`` }],
    })
    const counted = reviewRounds(rows, trusted)
    assert.equal(counted.rounds, 1)
    assert.deepEqual(counted.commits, [C1])
  })

  test("지적 없는 댓글과 변경 요청 리뷰를 서로 다른 커밋으로 세고, 표식 없는 댓글과 대기 중 리뷰는 세지 않는다", () => {
    const rows = data({
      comments: [comment(C1, 1), { author: BOT, createdAt: at(3), body: `리뷰했습니다\n\n**Reviewed commit:** \`${C3.slice(0, 10)}\`` }],
      reviews: [review(C2, 2, "CHANGES_REQUESTED"), review(C3, 4, "PENDING")],
      reviewThreads: fixedP1(C1),
    })
    const counted = reviewRounds(rows, bots())
    assert.equal(counted.rounds, 2)
    assert.equal(
      counted.commits.some((commit) => C1.startsWith(commit)),
      true,
    )
    assert.equal(
      counted.commits.some((commit) => commit === C2),
      true,
    )
  })

  test("P2 를 고친 재리뷰는 상한 회차에 세고 P3 만 고친 뒤 자동으로 돈 리뷰는 세지 않는다", () => {
    const thread = finding(C1, "T1")
    const findingAtLevel = (level: number) => ({ ...thread, comments: { nodes: [{ ...thread.comments.nodes[0], body: `![P${level} Badge] 지적` }] } })
    const trusted = bots()
    const autoRuns = data({ comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3)], reviewThreads: [findingAtLevel(3)] })
    assert.deepEqual([reviewRounds(autoRuns, trusted).rounds, reviewRounds(autoRuns, trusted).capped], [1, false])
    assert.equal(judgeTrustedBotReviews(C4, autoRuns, trusted).ok, true)

    const fixedRun = data({ comments: [comment(C1, 1), comment(C2, 2)], reviewThreads: [findingAtLevel(2)] })
    assert.deepEqual([reviewRounds(fixedRun, trusted).rounds, reviewRounds(fixedRun, trusted).capped], [2, false])
    assert.equal(reviewRounds(fixedRun, trusted, 2).capped, true)
  })

  test("마지막 커밋의 해결한 지적을 반영하지 않기로 하면 마지막 회차의 새 지적이 아니다", () => {
    const thread = finding(C2, "T2")
    const rows = data({ comments: [comment(C1, 1), comment(C2, 2)], reviewThreads: [thread] })
    const trusted = bots()
    assert.equal(reviewRounds(rows, trusted).lastHasFindings, true)
    assert.equal(reviewRounds(rows, trusted, 4, new Set(["T2"])).lastHasFindings, false)
  })

  test("커밋을 모르는 지적과 목록 밖 영수증은 목록에 있는 마지막 회차의 새 지적이 아니다", () => {
    const listed = data({
      comments: [comment(C1, 1)],
      reviewThreads: [finding(undefined, "T0")],
    })
    assert.equal(reviewRounds(listed, bots()).lastHasFindings, false)
    const outside = data({
      commits: [C1],
      comments: [comment(C1, 1), comment(C2, 2)],
      reviewThreads: [finding(C2, "T2")],
    })
    const counted = reviewRounds(outside, bots())
    assert.equal(counted.rounds, 2)
    assert.equal(counted.lastCommit?.startsWith("a"), true)
    assert.equal(counted.lastHasFindings, false)
  })

  test("상한 전에는 새 HEAD 의 재리뷰를 요청하고 REVIEW-CAP 을 내지 않는다", (t) => {
    const { arm, posts, tick } = harness(t)
    const rows = data({
      comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3)],
      reviewThreads: [finding(C3, "T3")],
    })
    arm(C4, rows)
    const printed: string[] = []
    t.mock.method(process.stdout, "write", (chunk: unknown) => {
      printed.push(String(chunk))
      return true
    })
    tick(C4, 0)
    tick(C4, 180_000)
    assert.equal(posts().length, 1)
    assert.match(posts()[0].argv.at(-1) ?? "", new RegExp(`orch-bot-review-request:${C4}`))
    assert.match(printed.join(""), /BOT-REVIEW-REQUEST #12 dddddddd/)
    assert.doesNotMatch(printed.join(""), /REVIEW-CAP/)
  })

  test("상한의 마지막 회차에 새 지적이 있으면 루프와 머지 전 검사가 요청하지 않고 REVIEW-CAP 을 낸다", (t) => {
    const { arm, posts, ask, tick, trusted } = harness(t)
    const rows = data({
      comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4)],
      reviewThreads: [...fixedP1(C1, C2, C3), finding(C4, "T4")],
    })
    arm(C5, rows)
    assert.deepEqual(ask(C5, "loop"), { kind: "capped", rounds: 4, limit: 4, judgment: true })
    assert.deepEqual(ask(C5, "gate"), { kind: "capped", rounds: 4, limit: 4, judgment: true })
    const judged = judgeTrustedBotReviews(C5, rows, trusted, undefined, 4)
    assert.equal(judged.ok, false)
    if (!judged.ok) {
      assert.equal(judged.wait, "사람 판단 필요: 리뷰 4/4회차의 마지막 영수증에 새 지적이 있다")
      assert.equal(judged.pending, undefined)
    }
    assert.equal(botRereviewAwaited(C5, rows, trusted, undefined, 4), false)
    const wider = bots(5)
    assert.equal(botRereviewAwaited(C5, rows, wider, undefined, 5), true)
    const again = judgeTrustedBotReviews(C5, rows, wider, undefined, 5)
    assert.equal(again.ok, false)
    if (!again.ok) assert.doesNotMatch(again.wait, /사람 판단 필요/)
    const printed: string[] = []
    t.mock.method(process.stdout, "write", (chunk: unknown) => {
      printed.push(String(chunk))
      return true
    })
    tick(C5, 0)
    tick(C5, 180_000)
    assert.equal(posts().length, 0)
    assert.match(printed.join(""), /REVIEW-CAP #12 4\/4/)
    assert.doesNotMatch(printed.join(""), /BOT-REVIEW-REQUEST/)
  })

  test("상한을 5로 늘리면 영수증 4개의 눈 표시가 남아도 고친 HEAD 의 재리뷰를 요청한다", (t) => {
    const { arm, posts, ask } = harness(t, 5)
    const rows = data({
      comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4)],
      reviewThreads: [...fixedP1(C1, C2, C3), finding(C4, "T4")],
      reactions: [{ content: "EYES", reactor: BOT }],
    })
    arm(C5, rows)
    const result = ask(C5, "gate")
    assert.equal(result.kind, "posted")
    assert.equal(posts().length, 1)
  })

  test("상한 회차의 마지막 영수증에 새 지적이 있으면 사람 판단 필요로 자동 머지를 멈춘다", () => {
    const rows = data({
      comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4)],
      reviewThreads: [...fixedP1(C1, C2, C3), finding(C4, "T4")],
    })
    const judged = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4)
    assert.equal(judged.ok, false)
    if (!judged.ok) {
      assert.match(judged.wait, /^사람 판단 필요:/)
      assert.equal(judged.pending, undefined)
    }
  })

  test("마지막 영수증이 깨끗하면 앞 영수증을 인정하고, 리뷰받지 않은 HEAD 의 지적만 있으면 사람 판단 필요로 막지 않는다", (t) => {
    const { arm, posts, ask, trusted } = harness(t)
    const clean = data({ comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4)], reviewThreads: fixedP1(C1, C2, C3) })
    arm(C5, clean)
    assert.equal(ask(C5, "loop").kind, "skip")
    const accepted = judgeTrustedBotReviews(C5, clean, trusted, undefined, 4)
    assert.equal(accepted.ok, true)
    const dirtyHead = data({ ...clean, reviewThreads: [...fixedP1(C1, C2, C3), finding(C5, "T5")] })
    arm(C5, dirtyHead)
    assert.deepEqual(ask(C5, "loop"), { kind: "capped", rounds: 4, limit: 4, judgment: false })
    assert.deepEqual(ask(C5, "gate"), { kind: "capped", rounds: 4, limit: 4, judgment: false })
    const judged = judgeTrustedBotReviews(C5, dirtyHead, trusted, undefined, 4)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.doesNotMatch(judged.wait, /사람 판단 필요/)
    assert.equal(posts().length, 0)
  })

  test("max_rounds 를 바꾸면 상한이 바뀌고, 적지 않으면 기본 상한은 첫 리뷰 포함 5회이며, 잘못된 값과 상한만 있는 설정은 거절하거나 리뷰 없음이다", () => {
    const rows = data({ comments: [comment(C1, 1), comment(C2, 2)], reviewThreads: fixedP1(C1) })
    assert.equal(reviewRounds(rows, bots(2), 2).capped, true)
    assert.equal(reviewRounds(rows, bots(), 4).capped, false)
    for (const value of [0, 1.5, -1, "4"]) {
      assert.throws(() => autoMergeConfig({ queue: { auto_review: { max_rounds: value } } }), ConfigError)
    }
    assert.equal(autoMergeConfig({ queue: { auto_review: { max_rounds: 4 } } }).review, null)
    assert.equal(autoMergeConfig({ queue: { auto_review: { review_checks: ["claude-review"] } } }).review?.maxRounds, 5)
    assert.equal(DEFAULT_REVIEW_MAX_ROUNDS, 5)
    assert.equal(reviewRounds(rows, bots()).capped, false)
  })

  test("짧은 출력은 REVIEW-CAP, REVIEW-CAP-EXCEEDED, REVIEW-CAP-ACK 를 남기고 시각 붙은 진행 줄은 버린다", async () => {
    // 진입점이 넘기는 짧은 출력 신호(ORCH_OUTPUT=short)를 이 프로세스의 환경으로 주고 머지 큐의 출력 함수를 부른다
    const { log } = await import("./steps/runtime.ts")
    const done = await inProcess(
      () => {
        log("REVIEW-CAP #12 4/4")
        log("REVIEW-CAP-EXCEEDED #12 5/4")
        log("REVIEW-CAP-ACK #12 상한을 넘었다")
        log("그냥 진행")
        return 0
      },
      { env: { ORCH_OUTPUT: "short" } },
    )
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /REVIEW-CAP #12 4\/4/)
    assert.match(done.stdout, /REVIEW-CAP-EXCEEDED #12 5\/4/)
    assert.match(done.stdout, /REVIEW-CAP-ACK #12 상한을 넘었다/)
    assert.doesNotMatch(done.stdout, /그냥 진행/)
  })

  test("회차가 상한을 넘은 PR은 지적이 없어도 검사에 실패하고 이유가 있으면 통과한다", async (t) => {
    const rows = data({ comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4), comment(C5, 5)], reviewThreads: fixedP1(C1, C2, C3, C4) })
    const blocked = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4)
    assert.equal(blocked.ok, false)
    if (!blocked.ok) assert.equal(blocked.wait, "사람 판단 필요: 리뷰 5/4회차가 상한을 넘었다")
    const allowed = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4, true)
    assert.equal(allowed.ok, true)
    const judged = async (ack?: string) => {
      const repo = gitRepo(t)
      const fake = withFake(t, repo)
      writeReviewConfig(repo, { trusted_bots: [BOT_SETTING], max_rounds: 4 })
      fake.showReviews(12, pullRequest(C5, rows))
      return fake.run(() =>
        checkReadiness(
          { repo, number: 12, head: C5, base: "main", branch: "fix/example", host: "github.test", slug: "o/r", draft: false },
          { scope: "light", only: ["review"], ...(ack === undefined ? {} : { reviewCapAck: ack }) },
          { known: { reviewRollup: { ok: true, value: [], head: C5 } } },
        ),
      )
    }
    const failed = await judged()
    assert.ok(failed.reasons.some((reason) => reason.text === "사람 판단 필요: 리뷰 5/4회차가 상한을 넘었다"))
    assert.ok(failed.notes.includes("REVIEW-CAP-EXCEEDED #12 5/4"))
    const blank = await judged("   ")
    assert.ok(blank.reasons.some((reason) => reason.text === "사람 판단 필요: 리뷰 5/4회차가 상한을 넘었다"))
    assert.ok(blank.notes.includes("REVIEW-CAP-EXCEEDED #12 5/4"))
    const passed = await judged("상한을 넘었다")
    assert.equal(passed.reasons.length, 0)
    assert.ok(passed.notes.includes("REVIEW-CAP-ACK #12 상한을 넘었다"))
    assert.equal(
      passed.notes.some((note) => note.startsWith("REVIEW-CAP-EXCEEDED ")),
      false,
    )
  })

  test("이유는 상한 회차의 새 지적과 고친 HEAD 의 영수증 요구를 넘기고 머지 기록 줄을 남긴다", async (t) => {
    // 4/4회차에 지적이 나와 C5 에서 고치고 스레드를 닫았다. 재리뷰는 받지 않아 C5 에 영수증이 없다.
    const rows = data({
      comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4)],
      reviewThreads: [...fixedP1(C1, C2, C3), finding(C4, "T4")],
    })
    const blocked = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4)
    assert.equal(blocked.ok, false)
    if (!blocked.ok) assert.equal(blocked.wait, "사람 판단 필요: 리뷰 4/4회차의 마지막 영수증에 새 지적이 있다")
    const acked = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4, true)
    assert.equal(acked.ok, true)
    if (acked.ok)
      assert.deepEqual(
        acked.receipts.map((note) => ({ bot: note.receiptBot, commit: note.commit, capAck: note.capAck })),
        [{ bot: bots()[0].login, commit: C5, capAck: true }],
      )
    const repo = gitRepo(t)
    const fake = withFake(t, repo)
    writeReviewConfig(repo, { trusted_bots: [BOT_SETTING], max_rounds: 4 })
    fake.showReviews(12, pullRequest(C5, rows))
    const readiness = await fake.run(() =>
      checkReadiness(
        { repo, number: 12, head: C5, base: "main", branch: "fix/example", host: "github.test", slug: "o/r", draft: false },
        { scope: "light", only: ["review"], reviewCapAck: "사람이 diff 를 보고 넘겼다" },
        { known: { reviewRollup: { ok: true, value: [], head: C5 } } },
      ),
    )
    assert.equal(readiness.reasons.length, 0, JSON.stringify(readiness.reasons))
    assert.ok(readiness.notes.includes("REVIEW-CAP-ACK #12 사람이 diff 를 보고 넘겼다"))
  })

  test("이유가 있어도 봇의 미해결 스레드는 막는다", () => {
    const rows = data({
      comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4), comment(C5, 5)],
      reviewThreads: [...fixedP1(C1, C2, C3, C4), finding(C5, "T5", false)],
    })
    const judged = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4, true)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.match(judged.wait, /미해결 줄 댓글 스레드가 있다/)
  })

  test("상한 전 회차(2/4)에서는 이유를 줘도 고친 HEAD 의 재리뷰 요구를 넘기지 않는다", async (t) => {
    const rows = data({ comments: [comment(C1, 1), comment(C2, 2)], reviewThreads: [finding(C2, "T2")] })
    const judged = judgeTrustedBotReviews(C3, rows, bots(), undefined, 4, true)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.doesNotMatch(judged.wait, /사람 판단/)
    const repo = gitRepo(t)
    const fake = withFake(t, repo)
    writeReviewConfig(repo, { trusted_bots: [BOT_SETTING], max_rounds: 4 })
    fake.showReviews(12, pullRequest(C3, rows))
    const readiness = await fake.run(() =>
      checkReadiness(
        { repo, number: 12, head: C3, base: "main", branch: "fix/example", host: "github.test", slug: "o/r", draft: false },
        { scope: "light", only: ["review"], reviewCapAck: "상한 전이다" },
        { known: { reviewRollup: { ok: true, value: [], head: C3 } } },
      ),
    )
    assert.ok(readiness.reasons.length > 0)
    assert.equal(
      readiness.notes.some((note) => note.startsWith("REVIEW-CAP-ACK ")),
      false,
    )
  })

  test("재리뷰 상한 이유는 비우거나 공백만 주면 거절하고 앞뒤 공백은 벗긴다", () => {
    assert.throws(
      () => parseArgs(["--review-cap-ack", "", "12"], "gate"),
      (error: unknown) => error instanceof Usage && /값이 없다/.test((error as Usage).message),
    )
    assert.throws(
      () => parseArgs(["12", "--review-cap-ack"], "gate"),
      (error: unknown) => error instanceof Usage && /값이 없다/.test((error as Usage).message),
    )
    assert.throws(
      () => parseArgs(["--review-cap-ack", "   ", "12"], "gate"),
      (error: unknown) => error instanceof Usage && /비울 수 없다/.test((error as Usage).message),
    )
    assert.equal(parseArgs(["--review-cap-ack", "  상한을 넘었다  ", "12"], "gate").reviewCapAck, "상한을 넘었다")
  })

  test("인자 없이 부르면 사용법 오류이고 도움말은 0 이다", (t) => {
    const { out, err } = speak(t)
    assert.equal(main([]), 2)
    assert.match(err.join("\n"), /사용법: orch queue review-request/)
    out.length = 0
    err.length = 0
    assert.equal(main(["--help"]), 0)
    assert.match(out.join("\n"), /사용법: orch queue review-request PR \[--repo DIR\]/)
  })

  test("상한의 새 지적은 REVIEW-CAP 과 사람 판단 필요로 끝내고 요청하지 않는다", (t) => {
    const repo = gitRepo(t)
    const fake = withFake(t, repo)
    writeReviewConfig(repo, { trusted_bots: [{ ...BOT_SETTING, request_comment: "@codex review" }], max_rounds: 4 })
    const rows = data({
      comments: [comment(C1, 1), comment(C2, 2), comment(C3, 3), comment(C4, 4)],
      reviewThreads: [...fixedP1(C1, C2, C3), finding(C4, "T4")],
    })
    fake.showPr(12, { headRefOid: C5, url: "https://github.test/o/r/pull/12" }).showReviews(12, pullRequest(C5, rows))
    const { out } = speak(t)
    assert.equal(
      fake.run(() => main(["12", "--repo", repo])),
      1,
    )
    assert.deepEqual(out, ["REVIEW-CAP #12 4/4", "사람 판단 필요: 리뷰 4/4회차의 마지막 영수증에 새 지적이 있다"])
    assert.equal(fake.posts().length, 0)
  })

  test("상한 전인데 request_comment 가 없으면 요청할 수 있다는 줄만 낸다", (t) => {
    const repo = gitRepo(t)
    const fake = withFake(t, repo)
    writeReviewConfig(repo, { trusted_bots: [BOT_SETTING], max_rounds: 4 })
    const rows = data({ comments: [comment(C1, 1)] })
    fake.showPr(12, { headRefOid: C2, url: "https://github.test/o/r/pull/12" }).showReviews(12, pullRequest(C2, rows))
    const { out } = speak(t)
    assert.equal(
      fake.run(() => main(["12", "--repo", repo])),
      0,
    )
    assert.deepEqual(out, ["리뷰 1/4회차라 요청할 수 있지만 request_comment 가 없다. 다음: 코디네이터가 queue.auto_review 의 request_comment 를 설정한다"])
  })

  test("믿는 리뷰 봇이 없으면 요청하지 않고, 이 PR 에 리뷰한 봇과 코디네이터가 넣을 설정 명령을 알리며 2 로 끝난다", (t) => {
    const repo = gitRepo(t)
    const fake = withFake(t, repo)
    writeReviewConfig(repo, { max_rounds: 4 })
    const other = { __typename: "Bot", login: "other-reviewer" }
    const rows = data({ comments: [comment(C1, 1), comment(C1, 2, other, OTHER_MARKER)] })
    fake.showPr(12, { headRefOid: C2, url: "https://github.test/o/r/pull/12" }).showReviews(12, pullRequest(C2, rows))
    const { err } = speak(t)
    assert.equal(
      fake.run(() => main(["12", "--repo", repo])),
      2,
    )
    assert.equal(err[0], "믿는 리뷰 봇이 없다: queue.auto_review.trusted_bots 가 비어 있어 요청할 봇을 모른다. 다음: 아래 안내대로 코디네이터가 설정한다")
    assert.equal(err[1], "이 PR 에 리뷰나 댓글을 남긴 봇: chatgpt-codex-connector[bot], other-reviewer[bot]")
    assert.match(err[2], /^코디네이터가 넣을 설정: orch config set queue\.auto_review '\{"trusted_bots":\[\{"login":"chatgpt-codex-connector\[bot\]"/)
    assert.match(err[3], /^other-reviewer\[bot\] 는 넣을 값을 모른다/)
    assert.equal(fake.posts().length, 0)
  })

  test("믿는 리뷰 봇이 없고 리뷰 기록도 읽지 못하면 읽지 못했다는 줄을 내고 2 로 끝난다", (t) => {
    const repo = gitRepo(t)
    const fake = withFake(t, repo)
    writeReviewConfig(repo, { max_rounds: 4 })
    fake.showPr(12, { headRefOid: C2, url: "https://github.test/o/r/pull/12" })
    const { err } = speak(t)
    assert.equal(
      fake.run(() => main(["12", "--repo", repo])),
      2,
    )
    assert.match(err.join("\n"), /이 PR 에 리뷰한 봇을 읽지 못했다/)
  })

  test("요청하지 않으면 까닭을 한 줄로 낸다: 지금 HEAD 의 영수증이 이미 있다", (t) => {
    const repo = gitRepo(t)
    const fake = withFake(t, repo)
    writeReviewConfig(repo, { trusted_bots: [{ ...BOT_SETTING, request_comment: "@codex review" }], max_rounds: 4 })
    const rows = data({ comments: [comment(C2, 1)] })
    fake.showPr(12, { headRefOid: C2, url: "https://github.test/o/r/pull/12" }).showReviews(12, pullRequest(C2, rows))
    const { out } = speak(t)
    assert.equal(
      fake.run(() => main(["12", "--repo", repo])),
      0,
    )
    assert.deepEqual(out, ["요청하지 않는다: 지금 HEAD bbbbbbbb 의 봇 영수증이 이미 있다"])
  })

  test("진입점은 orch queue review-request 를 review-request.ts 에 같은 인자로 넘긴다", async (t) => {
    const repo = gitRepo(t)
    const r = await throughEntry((start) => orch(["queue", "review-request", "12", "--repo", repo], start), repo)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["queue/review-request.ts", ["12", "--repo", repo]]],
    )
  })
})

test("연동 중 대체 요청은 보내지 않고 같은 표식이 있는 다른 봇의 일반 요청은 한 번만 보낸다", (t) => {
  const h = harness(t)
  h.arm(C1, data({ comments: [{ ...comment(C1, 1), body: "@codex review\n<!-- orch-bot-review-request:" + C1 + " -->" }] }))
  withReviewSource({ trust, read: () => evidence() }, () => {
    assert.equal(h.ask(C1, "loop").kind, "skip")
    assert.equal(h.ask(C1, "gate").kind, "skip")
    const other = { ...h.trusted[0], login: OTHER.login, requestComment: "@other review" }
    const send = () => h.fake.run(() => requestBotReview(h.repo, ownPr(C1), C1, [...h.trusted, other], "loop"))
    assert.equal(send().kind, "posted")
    assert.equal(send().kind, "already")
    assert.equal(h.posts().length, 1)
  })
})

test("수동 요청은 대체 봇 영수증을 일반 봇 회차에 넣지 않는다", (t) => {
  const repo = gitRepo(t)
  const fake = withFake(t, repo)
  writeReviewConfig(repo, {
    trusted_bots: [
      { ...BOT_SETTING, request_comment: "@codex review" },
      { ...OTHER_SETTING, request_comment: "@other review" },
    ],
    max_rounds: 1,
  })
  fake.showPr(12, { headRefOid: C2, url: "https://github.test/o/r/pull/12" }).showReviews(12, pullRequest(C2, data({ comments: [comment(C1, 1)] })))
  speak(t)
  const code = withReviewSource({ trust, read: () => evidence() }, () => fake.run(() => main(["12", "--repo", repo])))
  assert.equal(code, 0)
  assert.equal(fake.posts().length, 1)
  assert.match(fake.posts()[0].argv.at(-1) ?? "", /^body=@other review/)
})
