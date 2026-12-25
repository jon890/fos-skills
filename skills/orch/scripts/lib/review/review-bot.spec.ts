import assert from "node:assert/strict"
import { test } from "node:test"
import { autoMergeConfig } from "../../core/auto-merge.ts"
import { botReviewStarted, botRereviewAwaited, declinedFindingIds, judgeTrustedBotReviews, rereviewNotNeeded } from "./review-bot.ts"
import type { BotReviewData } from "./review-bot.ts"
import { BOT, BOT_SETTING, REVIEWED_AT, receipt } from "../../../tests/fixtures/codex-review.ts"

const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)
const FOUND_AT = "2026-01-01T00:03:00Z"
const REREVIEWED_AT = "2026-01-01T00:04:00Z"
const CONFIG = { pass: "PASS", block: "BLOCK", trusted_bots: [BOT_SETTING] }
const { trustedBots } = autoMergeConfig({ queue: { auto_review: CONFIG } }).review!
// PR 커밋은 OLD 다음 HEAD 순서다
const judge = (rows: Partial<BotReviewData>) => judgeTrustedBotReviews(HEAD, { reviews: [], comments: [], reviewThreads: [], commits: [OLD, HEAD], ...rows }, trustedBots!)

test("일반 댓글 ID 는 차단 배지 하나가 든 봇 댓글에만 적용한다", () => {
  const first = { id: "IC_first", author: BOT, body: "![P2 Badge] 지적", createdAt: REVIEWED_AT }
  const multi = { ...first, id: "IC_multi", body: "![P1 Badge] 첫 지적\n![P2 Badge] 둘째 지적" }
  const data = { comments: [receipt(HEAD, REVIEWED_AT, "Reviewed the latest diff."), first], reviews: [], reviewThreads: [], commits: [OLD, HEAD] }
  assert.equal(judgeTrustedBotReviews(HEAD, data, trustedBots!).ok, false)
  const { allowed, missing } = declinedFindingIds(data, trustedBots!, [first.id])
  assert.deepEqual(missing, [])
  assert.equal(judgeTrustedBotReviews(HEAD, data, trustedBots!, allowed).ok, true)
  const extra = { ...data, comments: [...data.comments, multi] }
  assert.deepEqual(declinedFindingIds(extra, trustedBots!, [multi.id]).missing, [multi.id])
  assert.equal(judgeTrustedBotReviews(HEAD, extra, trustedBots!, allowed).ok, false)
})

test("해결된 지적과 내용 없는 부모 리뷰를 두 번 세지 않는다", () => {
  const parent = { id: "PRR_parent", author: BOT, body: "", submittedAt: REVIEWED_AT, state: "COMMENTED", commit: { oid: HEAD }, comments: { totalCount: 1 } }
  const finding = (id: string) => ({
    id,
    isResolved: true,
    comments: {
      nodes: [
        {
          author: BOT,
          createdAt: FOUND_AT,
          body: "![P1 Badge]",
          originalCommit: { oid: HEAD },
          pullRequestReview: { id: parent.id },
        },
      ],
    },
  })
  const data: BotReviewData = { comments: [receipt(HEAD)], reviews: [parent], reviewThreads: [finding("PRRT_first")], commits: [HEAD] }
  const { allowed } = declinedFindingIds(data, trustedBots!, ["PRRT_first"])
  const pass = (snapshot: BotReviewData) => judgeTrustedBotReviews(HEAD, snapshot, trustedBots!, allowed).ok
  assert.equal(pass(data), true)
  for (const review of [
    { ...parent, body: "본문에 추가 지적이 있다" },
    { ...parent, state: "CHANGES_REQUESTED" },
    { ...parent, body: "![P2 Badge] 별도 지적" },
    { ...parent, comments: { totalCount: 2 } },
    { ...parent, id: "PRR_unrelated" },
  ]) {
    assert.equal(pass({ ...data, reviews: [review] }), false)
  }
  assert.equal(pass({ ...data, reviews: [{ ...parent, comments: { totalCount: 2 } }], reviewThreads: [...data.reviewThreads, finding("PRRT_other")] }), false)
})

test("문서 PR 의 등급 없는 줄 댓글을 해결하면 빈 부모 리뷰에도 앞 영수증을 인정한다", () => {
  const parent = { id: "PRR_p2", author: BOT, body: "", submittedAt: REVIEWED_AT, state: "COMMENTED", commit: { oid: OLD }, comments: { totalCount: 1 } }
  const thread = (isResolved: boolean, body = "등급 없는 지적") => ({
    id: "PRRT_p2",
    isResolved,
    comments: {
      nodes: [
        {
          author: BOT,
          createdAt: FOUND_AT,
          body,
          originalCommit: { oid: OLD },
          pullRequestReview: { id: parent.id },
        },
      ],
    },
  })
  const rows = (threads: BotReviewData["reviewThreads"], reviews = [parent]) => ({ comments: [receipt(OLD)], reviews, reviewThreads: threads, firstReviewOnly: "docs" as const })
  assert.ok(judge(rows([thread(true)])).ok)
  assert.equal(rereviewNotNeeded({ ...rows([thread(true)]), commits: [OLD, HEAD] }, trustedBots!), true)
  // 미해결이거나 P2 이거나, 부모 리뷰에 본문 지적이 있으면 막는다
  assert.equal(judge(rows([thread(false)])).ok, false)
  assert.equal(judge(rows([thread(true, "![P2 Badge] 제목")])).ok, false)
  assert.equal(judge(rows([thread(true)], [{ ...parent, body: "본문 지적" }])).ok, false)
})

test("미해결 P2 줄 댓글은 재리뷰 대상으로 세고 머지는 스레드 해결을 기다린다", () => {
  const parent = { id: "PRR_open", author: BOT, body: "", submittedAt: REVIEWED_AT, state: "COMMENTED", commit: { oid: OLD }, comments: { totalCount: 1 } }
  const open = {
    id: "PRRT_open",
    isResolved: false,
    comments: {
      nodes: [
        {
          author: BOT,
          createdAt: FOUND_AT,
          body: "![P2 Badge] 다듬을 것",
          originalCommit: { oid: OLD },
          pullRequestReview: { id: parent.id },
        },
      ],
    },
  }
  const rows: BotReviewData = { comments: [receipt(OLD)], reviews: [parent], reviewThreads: [open], commits: [OLD, HEAD] }
  assert.equal(rereviewNotNeeded(rows, trustedBots!), false)
  const judged = judgeTrustedBotReviews(HEAD, rows, trustedBots!)
  assert.ok(!judged.ok && /미해결 줄 댓글 스레드/.test(judged.wait))
})

test("믿는 봇이 둘이면 봇마다 그 봇의 마지막 영수증으로 P1 확인 여부를 본다", () => {
  const second = { ...BOT, login: "another-review-app" }
  const { trustedBots: bots } = autoMergeConfig({ queue: { auto_review: { ...CONFIG, trusted_bots: [BOT_SETTING, { ...BOT_SETTING, login: second.login }] } } }).review!
  const MID = "c".repeat(40)
  const p1 = { isResolved: true, comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body: "![P1 Badge] 제목", originalCommit: { oid: OLD } }] } }
  const otherReceipt = { ...receipt(MID, REREVIEWED_AT), author: second }
  const rows: BotReviewData = { comments: [receipt(OLD), otherReceipt], reviews: [], reviewThreads: [p1], commits: [OLD, MID, HEAD] }
  // 고친 MID 를 다른 봇만 리뷰했다. 지적을 남긴 봇의 재리뷰가 아직 필요하다
  assert.equal(rereviewNotNeeded(rows, bots!), false)
  assert.equal(rereviewNotNeeded({ ...rows, comments: [...rows.comments, receipt(MID, REREVIEWED_AT)] }, bots!), true)
})

test("문서 PR 과 기능 루프를 생략한 PR 도 P0, P1, P2 를 고치면 재리뷰를 받는다", () => {
  for (const once of ["docs", "loop-none"] as const) {
    const base: BotReviewData = { comments: [receipt(OLD)], reviews: [], reviewThreads: [], commits: [OLD, HEAD], firstReviewOnly: once }
    const resolved = (body: string) => ({ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body, originalCommit: { oid: OLD } }] } })
    for (const level of [0, 1, 2]) {
      const rows = { ...base, reviewThreads: [resolved(`![P${level} Badge] 제목`)] }
      assert.equal(rereviewNotNeeded(rows, trustedBots!), false, `${once} P${level}`)
      // 머지 전 검사도 고친 커밋의 영수증을 요구한다
      assert.equal(judgeTrustedBotReviews(HEAD, rows, trustedBots!).ok, false, `${once} P${level}`)
    }
    const unbadged = { ...base, reviewThreads: [resolved("등급 배지가 없는 지적")] }
    assert.equal(rereviewNotNeeded(unbadged, trustedBots!), true, once)
    assert.equal(judgeTrustedBotReviews(HEAD, unbadged, trustedBots!).ok, true, once)
    const changes = { author: BOT, state: "CHANGES_REQUESTED", submittedAt: REVIEWED_AT, body: "고칠 것", commit: { oid: OLD } }
    assert.equal(rereviewNotNeeded({ ...base, reviews: [changes] }, trustedBots!), false)
    assert.equal(judgeTrustedBotReviews(HEAD, { ...base, reviews: [changes] }, trustedBots!).ok, false)
  }
})

test("믿는 봇 설정에서 잘못된 항목을 거절한다", () => {
  for (const trusted_bots of [
    [],
    [null],
    [{ ...BOT_SETTING, login: "" }],
    [{ ...BOT_SETTING, receipt_marker: "" }],
    [{ ...BOT_SETTING, reviewed_commit: "(" }],
    [{ ...BOT_SETTING, reviewed_commit: "no-group" }],
    [BOT_SETTING, { ...BOT_SETTING, login: BOT.login.toUpperCase() }],
  ]) {
    assert.throws(() => autoMergeConfig({ queue: { auto_review: { ...CONFIG, trusted_bots } } }), /queue\.auto_review\.trusted_bots/)
  }
})

test("봇 종류와 계정, 영수증 표지, 현재 HEAD 앞자리가 모두 맞아야 pass 를 얻는다", () => {
  const current = receipt(HEAD, REVIEWED_AT, "검토를 마쳤습니다.")
  assert.deepEqual(judge({ comments: [current] }), {
    ok: true,
    receipts: [{ body: "", at: REVIEWED_AT, commit: HEAD, receiptBot: BOT.login }],
  })
  const noMarker = { ...current, body: current.body.split("\n").slice(1).join("\n") }
  const stale = receipt(OLD, REVIEWED_AT, "Didn't find any major issues. Keep them coming!")
  const humanCopy = { ...current, author: { __typename: "User", login: BOT.login } }
  const otherBot = { ...current, author: { ...BOT, login: "another-app" } }
  const ambiguous = { ...current, body: current.body + "\n" + stale.body }
  for (const comment of [noMarker, humanCopy, otherBot, ambiguous]) {
    assert.deepEqual(judge({ comments: [comment] }), { ok: true, receipts: [] })
  }
  // 앞 커밋의 영수증은 지적이 없으면 인정하고 그 커밋을 근거에 남긴다(스펙 DECISION15)
  assert.deepEqual(judge({ comments: [stale] }), {
    ok: true,
    receipts: [{ body: "", at: REVIEWED_AT, commit: OLD.slice(0, 10), receiptBot: BOT.login, earlier: true }],
  })
})

test("리뷰 영수증은 GitHub 가 기록한 커밋과도 맞아야 한다", () => {
  const returned = { author: BOT, state: "APPROVED", submittedAt: REVIEWED_AT, body: receipt(HEAD).body }
  assert.deepEqual(judge({ reviews: [{ ...returned, commit: { oid: OLD } }] }), { ok: true, receipts: [] })
  // 영수증 앞자리가 맞는 다른 커밋의 리뷰는 지금 HEAD 의 것이 아니라 앞 커밋의 리뷰다
  const other = HEAD.slice(0, 10) + OLD.slice(10)
  const earlier = judge({ reviews: [{ ...returned, commit: { oid: other } }], commits: [other, HEAD] })
  assert.ok(earlier.ok && earlier.receipts[0].earlier === true && earlier.receipts[0].commit === other)
  // 리뷰한 커밋이 지금 PR 커밋 목록에 없으면(force-push 로 지웠다) 인정하지 않는다
  assert.equal(judge({ reviews: [{ ...returned, commit: { oid: other } }] }).ok, false)
  const result = judge({ reviews: [{ ...returned, commit: { oid: HEAD } }] })
  assert.ok(result.ok && result.receipts.length === 1)
})

test("커밋 앞자리는 7자리부터 허용하며 영수증에 적힌 자리를 모두 비교한다", () => {
  const { body, ...comment } = receipt(HEAD)
  const withCommit = (commit: string) => ({ ...comment, body: body.replace(HEAD.slice(0, 10), commit) })
  assert.deepEqual(judge({ comments: [withCommit(HEAD.slice(0, 6))] }), { ok: true, receipts: [] })
  for (const commit of [HEAD.slice(0, 7) + "bbb", HEAD.slice(0, 39) + "b"]) {
    const result = judge({ comments: [withCommit(commit)], commits: [commit, HEAD] })
    assert.ok(result.ok && result.receipts[0].earlier === true, commit)
    assert.equal(judge({ comments: [withCommit(commit)] }).ok, false, commit)
  }
  for (const commit of [HEAD.slice(0, 7), HEAD]) {
    const result = judge({ comments: [withCommit(commit)] })
    assert.ok(result.ok && result.receipts.length === 1 && result.receipts[0].earlier === undefined)
  }
})

test("제출되지 않았거나 취소된 리뷰는 지적이나 영수증으로 세지 않는다", () => {
  for (const state of ["PENDING", "DISMISSED"]) {
    const review = { author: BOT, state, submittedAt: FOUND_AT, body: receipt(HEAD).body, commit: { oid: HEAD } }
    assert.deepEqual(judge({ reviews: [review] }), { ok: true, receipts: [] })
    const result = judge({ reviews: [{ ...review, body: "" }], comments: [receipt(HEAD)] })
    assert.ok(result.ok && result.receipts.length === 1)
  }
})

test("의견 리뷰가 다른 커밋의 영수증을 포함하면 그 리뷰의 커밋에 묶인 지적으로 처리한다", () => {
  const review = { author: BOT, state: "COMMENTED", submittedAt: FOUND_AT, body: receipt(HEAD).body, commit: { oid: OLD } }
  assert.equal(judge({ reviews: [review], comments: [receipt(OLD)] }).ok, false)
  // 지적은 OLD 에 묶여, 뒤 커밋 HEAD 의 영수증은 시각과 관계없이 인정한다
  assert.ok(judge({ reviews: [review], comments: [receipt(HEAD)] }).ok)
})

test("지적 시각을 읽을 수 없으면 영수증이 있어도 재리뷰를 기다린다", () => {
  const review = { author: BOT, state: "CHANGES_REQUESTED", submittedAt: null, body: "", commit: { oid: HEAD } }
  assert.equal(judge({ reviews: [review], comments: [receipt(HEAD, REREVIEWED_AT)] }).ok, false)
})

test("등록한 봇 하나의 영수증을 pass 로 센다. 지적을 남긴 봇의 새 영수증은 그 봇에서 받아야 한다", () => {
  const second = { ...BOT, login: "another-review-app" }
  const auto_review = { ...CONFIG, trusted_bots: [BOT_SETTING, { ...BOT_SETTING, login: second.login }] }
  const { trustedBots: bots } = autoMergeConfig({ queue: { auto_review } }).review!
  const comment = receipt(HEAD, REREVIEWED_AT)
  const rows = { comments: [comment], reviews: [], reviewThreads: [] }
  const pass = judgeTrustedBotReviews(HEAD, rows, bots!)
  assert.ok(pass.ok && pass.receipts.length === 1 && pass.receipts[0].receiptBot === BOT.login)

  // 지적은 앞 커밋(OLD)에 남겼고 그 봇이 고친 커밋(HEAD)을 다시 확인해야 풀린다
  const reviews = [{ author: second, state: "CHANGES_REQUESTED", submittedAt: FOUND_AT, body: "", commit: { oid: OLD } }]
  assert.equal(judgeTrustedBotReviews(HEAD, { ...rows, reviews }, bots!).ok, false)
  const comments = [comment, { ...comment, author: second }]
  assert.equal(judgeTrustedBotReviews(HEAD, { ...rows, reviews, comments, commits: [OLD, HEAD] }, bots!).ok, true)
})

test("미해결 봇 스레드는 영수증보다 우선하고, 해결 뒤에는 지적 이후의 영수증을 요구한다", () => {
  const thread = { isResolved: false, comments: { nodes: [{ author: BOT, createdAt: FOUND_AT }] } }
  const fresh = receipt(HEAD, REREVIEWED_AT)
  assert.deepEqual(judge({ reviewThreads: [thread], comments: [fresh] }), {
    ok: false,
    wait: `${BOT.login} 봇의 미해결 줄 댓글 스레드가 있다`,
  })
  // 해결한 지적은 그 줄 댓글을 단 커밋의 리뷰에 묶는다
  const onOld = { isResolved: true, comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, originalCommit: { oid: OLD } }] } }
  assert.equal(judge({ reviewThreads: [onOld], comments: [receipt(OLD)] }).ok, false)
  const passed = judge({ reviewThreads: [onOld], comments: [receipt(OLD), fresh] })
  assert.ok(passed.ok && passed.receipts[0].at === REREVIEWED_AT && passed.receipts[0].earlier === undefined)
  // 어느 리뷰에도 묶지 못한 지적은 P1·P2 로 본다
  assert.equal(judge({ reviewThreads: [{ ...thread, isResolved: true }], comments: [receipt(OLD), fresh] }).ok, false)
})

test("의견 리뷰와 변경 요청은 그 리뷰의 커밋보다 뒤 커밋의 영수증으로만 풀린다", () => {
  for (const state of ["COMMENTED", "CHANGES_REQUESTED"]) {
    // 시각은 보지 않는다. 앞 커밋(OLD)의 지적은 뒤 커밋(HEAD)의 영수증이면 풀린다
    const reviews = [{ state, author: BOT, body: "", submittedAt: FOUND_AT, commit: { oid: OLD } }]
    assert.equal(judge({ reviews, comments: [receipt(OLD, REREVIEWED_AT)] }).ok, false)
    for (const at of [REVIEWED_AT, FOUND_AT, REREVIEWED_AT]) assert.equal(judge({ reviews, comments: [receipt(HEAD, at)] }).ok, true, at)
    // PR 651 리뷰: 같은 커밋을 본 본문 지적은 뒤에 같은 커밋의 영수증이 와도 풀리지 않는다
    const sameCommit = [{ ...reviews[0], commit: { oid: HEAD } }]
    assert.equal(judge({ reviews: sameCommit, comments: [receipt(HEAD, REREVIEWED_AT)] }).ok, false)
    assert.equal(judge({ reviews: [{ ...reviews[0], commit: null }], comments: [receipt(HEAD, REREVIEWED_AT)] }).ok, false)
  }
})

// 스펙 DECISION15: 마지막 리뷰에 P1·P2 지적이 없으면 뒤 커밋에도 인정한다. 배지를 읽지 못한 줄 댓글은 막는 지적으로 본다
test("마지막 봇 리뷰의 줄 댓글이 P0, P1, P2 면 새 영수증을 요구하고 P3 이하면 앞 영수증을 인정한다", () => {
  const badge = (body: string) => ({ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body, originalCommit: { oid: OLD } }] } })
  const level = (n: number) => badge(`**<sub><sub>![P${n} Badge](https://img.shields.io/badge/P${n}-yellow?style=flat)</sub></sub>  제목**`)
  const old = receipt(OLD)
  for (const n of [0, 1, 2]) {
    assert.deepEqual(judge({ comments: [old], reviewThreads: [level(n)] }), {
      ok: false,
      wait: `${BOT.login} 봇이 재리뷰가 필요한 지적(P0·P1·P2)을 남겼다. 고친 커밋에서 현재 HEAD 의 영수증을 다시 받아야 한다`,
    })
  }
  for (const n of [3, 4, 5]) {
    const got = judge({ comments: [old], reviewThreads: [level(n)] })
    assert.ok(got.ok && got.receipts[0].earlier === true, String(n))
  }
  assert.equal(judge({ comments: [old], reviewThreads: [level(3), badge("배지 없는 지적")] }).ok, false)
  // 사람이 단 배지 글은 읽지 않는다. 봇이 연 스레드만 본다
  const human = { isResolved: true, comments: { nodes: [{ author: { __typename: "User", login: "me" }, createdAt: REVIEWED_AT, body: "![P1 Badge]" }] } }
  assert.ok(judge({ comments: [old], reviewThreads: [human] }).ok)
  // P1·P2 를 고친 새 커밋에서 다시 받은 리뷰는 앞 지적과 상관없이 인정한다
  const fixed = judge({ comments: [old, receipt(HEAD, REREVIEWED_AT)], reviewThreads: [level(2)] })
  assert.ok(fixed.ok && fixed.receipts[0].earlier === undefined)
  // 지금 커밋의 리뷰에 P3 만 있으면 다시 리뷰받지 않아도 된다
  const p3OnHead = { isResolved: true, comments: { nodes: [{ ...level(3).comments.nodes[0], originalCommit: { oid: HEAD } }] } }
  assert.ok(judge({ comments: [receipt(HEAD)], reviewThreads: [p3OnHead] }).ok)
})

// 다른 저장소의 PR: P1 지적 뒤 기준 브랜치를 합친 커밋을 봇이 리뷰했고, 그 뒤에 고친 커밋을 push 하고 스레드를 답글과 함께 닫았다.
// PR 커밋은 지적(FOUND) → 기준 브랜치 병합(MERGE) → 고친 커밋(FIX) → P3 만 고친 커밋(LATER) 순서다
const FOUND = "c".repeat(40)
const MERGE = "d".repeat(40)
const FIX = "e".repeat(40)
const LATER = "f".repeat(40)
const ME = { __typename: "User", login: "me" }
const fixedThread = (replyCommit: string | null) => ({
  isResolved: true,
  comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body: "![P1 Badge] 지적", originalCommit: { oid: FOUND } }] },
  replies: {
    nodes: [
      { author: BOT, pullRequestReview: { commit: { oid: FOUND } } },
      { author: ME, pullRequestReview: { commit: replyCommit === null ? null : { oid: replyCommit } } },
    ],
  },
})
const judgeAt = (head: string, rows: Partial<BotReviewData>) =>
  judgeTrustedBotReviews(head, { reviews: [], comments: [], reviewThreads: [], commits: [FOUND, MERGE, FIX, LATER], ...rows }, trustedBots!)

test("P1 을 고친 커밋보다 앞 커밋(기준 브랜치 병합)의 영수증은 인정하지 않고 재리뷰를 기다린다", () => {
  const data = { reviews: [], comments: [receipt(MERGE)], reviewThreads: [fixedThread(FIX)], commits: [FOUND, MERGE, FIX, LATER] }
  assert.deepEqual(judgeAt(FIX, data), {
    ok: false,
    wait: `${BOT.login} 봇의 재리뷰가 필요한 지적(P0·P1·P2)을 고친 커밋을 아직 리뷰받지 않았다. 고친 커밋에서 현재 HEAD 의 영수증을 다시 받아야 한다`,
  })
  // 머지 전 검사 --wait 는 고친 커밋의 재리뷰를 요청하고 기다린다
  assert.equal(botRereviewAwaited(FIX, data, trustedBots!), true)
})

test("P1 을 고친 커밋의 영수증은 그 뒤 P3 만 고친 커밋에도 인정한다", () => {
  const got = judgeAt(LATER, { comments: [receipt(MERGE), receipt(FIX, REREVIEWED_AT)], reviewThreads: [fixedThread(FIX)] })
  assert.ok(got.ok && got.receipts[0].earlier === true && FIX.startsWith(got.receipts[0].commit ?? "-"))
})

test("답글 커밋을 모르면 지금 HEAD 의 영수증만 인정한다", () => {
  for (const reply of [null, "9".repeat(40)]) {
    assert.equal(judgeAt(LATER, { comments: [receipt(FIX)], reviewThreads: [fixedThread(reply)] }).ok, false, String(reply))
    assert.ok(judgeAt(LATER, { comments: [receipt(FIX), receipt(LATER, REREVIEWED_AT)], reviewThreads: [fixedThread(reply)] }).ok, String(reply))
  }
})

test("답글 없이 닫은 스레드와 봇 답글만 있는 스레드는 지적 커밋 뒤의 영수증이면 인정한다", () => {
  const thread = fixedThread(FIX)
  const silent = { ...thread, replies: { nodes: [thread.replies.nodes[0]] } }
  const { replies: _replies, ...noReplies } = thread
  for (const one of [silent, noReplies]) {
    const got = judgeAt(FIX, { comments: [receipt(MERGE)], reviewThreads: [one] })
    assert.ok(got.ok && got.receipts[0].earlier === true)
  }
})

test("지금 HEAD 에서 봇 리뷰가 도는 중이면 앞 커밋의 리뷰를 인정하지 않고 기다린다", () => {
  const running = { author: BOT, state: "PENDING", submittedAt: null, body: "", commit: { oid: HEAD } }
  assert.deepEqual(judge({ comments: [receipt(OLD)], reviews: [running] }), { ok: false, pending: true, wait: `${BOT.login} 봇이 현재 HEAD 를 리뷰하는 중이다` })
})

// PR 651 리뷰: 봇이 줄 댓글을 리뷰 제출보다 먼저 만들어도 그 리뷰의 지적으로 본다. 시각이 아니라 소속 리뷰로 묶는다
test("리뷰보다 먼저 만든 줄 댓글도 커밋으로 묶어 P1·P2 를 본다", () => {
  const review = { id: "R1", author: BOT, state: "COMMENTED", submittedAt: REVIEWED_AT, body: receipt(OLD).body, commit: { oid: OLD } }
  const early = (n: number) => ({ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: "2026-01-01T00:01:59Z", body: `![P${n} Badge] 제목`, originalCommit: { oid: OLD } }] } })
  assert.equal(judge({ reviews: [review], reviewThreads: [early(1)] }).ok, false)
  const p3 = judge({ reviews: [review], reviewThreads: [early(3)] })
  assert.ok(p3.ok && p3.receipts[0].earlier === true && p3.receipts[0].commit === OLD)
  // 같은 리뷰에 묶인 P1 은 뒤의 다른 커밋 리뷰가 다시 봤으면 막지 않는다
  assert.ok(judge({ reviews: [review], reviewThreads: [early(1)], comments: [receipt(HEAD, REREVIEWED_AT)] }).ok)
})

// PR 651 리뷰: 영수증 없는 지적 리뷰 뒤에 같은 커밋의 영수증 댓글이 오면 그 지적은 그 영수증의 것이다
test("영수증 없는 지적 리뷰와 그 줄 댓글은 같은 커밋의 뒤 영수증 댓글로 풀리지 않는다", () => {
  const findingReview = { id: "F1", author: BOT, state: "COMMENTED", submittedAt: REVIEWED_AT, body: "지적", commit: { oid: OLD } }
  const thread = (n: number) => ({ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body: `![P${n} Badge] 제목`, originalCommit: { oid: OLD } }] } })
  const lateReceipt = receipt(OLD, FOUND_AT)
  assert.equal(judge({ reviews: [findingReview], reviewThreads: [thread(1)], comments: [lateReceipt] }).ok, false)
  // 같은 커밋을 본 영수증 없는 지적 리뷰는 줄 댓글이 P3 뿐이어도 본문 지적이라 막는다. 고친 새 커밋의 영수증이면 통과한다
  assert.equal(judge({ reviews: [findingReview], reviewThreads: [thread(3)], comments: [lateReceipt] }).ok, false)
  assert.ok(judge({ reviews: [findingReview], reviewThreads: [thread(1)], comments: [lateReceipt, receipt(HEAD, REREVIEWED_AT)] }).ok)
})

// 코디네이터 2026-11-26: 인정하려는 영수증의 커밋과 같거나 뒤 커밋의 P1·P2 는 해결 여부와 관계없이 막는다. 커밋이나 순서를 모르면 막는다
test("앞 영수증의 커밋과 같거나 뒤 커밋의 P1·P2 줄 댓글은 막고, 커밋이나 순서를 모르면 막는다", () => {
  const MID = "c".repeat(40)
  const at = (commit: string | null, n = 1) => ({
    isResolved: true,
    comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body: `![P${n} Badge] 제목`, ...(commit ? { originalCommit: { oid: commit } } : {}) }] },
  })
  const commits = [OLD, MID, HEAD]
  assert.equal(judge({ comments: [receipt(OLD)], reviewThreads: [at(MID)], commits }).ok, false)
  assert.equal(judge({ comments: [receipt(MID)], reviewThreads: [at(MID)], commits }).ok, false)
  assert.ok(judge({ comments: [receipt(MID)], reviewThreads: [at(OLD)], commits }).ok)
  assert.ok(judge({ comments: [receipt(OLD)], reviewThreads: [at(MID, 3)], commits }).ok)
  assert.equal(judge({ comments: [receipt(MID)], reviewThreads: [at(null)], commits }).ok, false)
  assert.equal(judge({ comments: [receipt(MID)], reviewThreads: [at(OLD)], commits: [] }).ok, false)
})

// PR 651 리뷰: force-push 로 지워진 커밋의 영수증은 지적이 없어도 인정하지 않고, 재리뷰 요청도 막지 않는다
test("리뷰한 커밋이 지금 PR 커밋 목록에 없으면 앞 리뷰를 인정하지 않는다", () => {
  assert.deepEqual(judge({ comments: [receipt(OLD)], commits: [HEAD] }), {
    ok: false,
    wait: `${BOT.login} 봇이 리뷰한 커밋이 지금 PR 커밋 목록에 없다. 현재 HEAD 의 영수증을 다시 받아야 한다`,
    unlisted: true,
  })
  assert.equal(judgeTrustedBotReviews(HEAD, { reviews: [], comments: [receipt(OLD)], reviewThreads: [] }, trustedBots!).ok, false)
  assert.ok(judge({ comments: [receipt(HEAD)], commits: [HEAD] }).ok)
})

// PR 651 리뷰: 믿는 봇이 여럿이면 다른 봇이 지금 HEAD 를 리뷰하는 중일 때도 앞 리뷰를 인정하지 않는다
test("다른 믿는 봇이 지금 HEAD 를 리뷰하는 중이면 앞 리뷰를 인정하지 않는다", () => {
  const second = { ...BOT, login: "another-review-app" }
  const { trustedBots: bots } = autoMergeConfig({ queue: { auto_review: { ...CONFIG, trusted_bots: [BOT_SETTING, { ...BOT_SETTING, login: second.login }] } } }).review!
  const running = { author: second, state: "PENDING", submittedAt: null, body: "", commit: { oid: HEAD } }
  const rows = { reviews: [running], comments: [receipt(OLD)], reviewThreads: [], commits: [OLD, HEAD] }
  assert.deepEqual(judgeTrustedBotReviews(HEAD, rows, bots!), { ok: false, pending: true, wait: `${second.login} 봇이 현재 HEAD 를 리뷰하는 중이다` })
  assert.ok(judgeTrustedBotReviews(HEAD, { ...rows, reviews: [] }, bots!).ok)
})

// PR 651 리뷰: 막는 지적이 오는 곳마다 그 지적이 본 커밋에 묶는다. 시각은 보지 않는다(review-bot.ts 의 「막는 지적이 오는 곳」 표)
test("막는 지적이 오는 곳마다 같은 커밋의 뒤 영수증으로는 풀리지 않고, 뒤 커밋의 영수증으로 풀린다", () => {
  const later = receipt(OLD, REREVIEWED_AT)
  const fixed = receipt(HEAD, REREVIEWED_AT)
  const sources: Record<string, Partial<BotReviewData>> = {
    "줄 댓글 스레드": { reviewThreads: [{ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body: "![P1 Badge] 제목", originalCommit: { oid: OLD } }] } }] },
    "리뷰 state CHANGES_REQUESTED(본문만)": { reviews: [{ author: BOT, state: "CHANGES_REQUESTED", submittedAt: REVIEWED_AT, body: "고칠 것", commit: { oid: OLD } }] },
    "리뷰 본문 배지": { reviews: [{ author: BOT, state: "COMMENTED", submittedAt: REVIEWED_AT, body: `${receipt(OLD).body}\n![P1 Badge] 제목`, commit: { oid: OLD } }] },
    "이슈 댓글 본문 배지": { comments: [{ author: BOT, createdAt: REVIEWED_AT, body: `${receipt(OLD).body}\n![P1 Badge] 제목` }] },
  }
  for (const [name, rows] of Object.entries(sources)) {
    assert.equal(judge({ ...rows, comments: [...(rows.comments ?? []), later] }).ok, false, name)
    assert.ok(judge({ ...rows, comments: [...(rows.comments ?? []), later, fixed] }).ok, name)
  }
  // 커밋을 모르는 막는 지적: 영수증 없는 이슈 댓글 배지, 커밋 없는 줄 댓글, 커밋 없는 변경 요청
  const unknown: Record<string, Partial<BotReviewData>> = {
    "이슈 댓글 배지": { comments: [{ author: BOT, createdAt: REVIEWED_AT, body: "![P2 Badge] 제목" }] },
    "줄 댓글": { reviewThreads: [{ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body: "![P1 Badge] 제목" }] } }] },
    "변경 요청": { reviews: [{ author: BOT, state: "CHANGES_REQUESTED", submittedAt: REVIEWED_AT, body: "", commit: null }] },
  }
  for (const [name, rows] of Object.entries(unknown)) {
    const judged = judge({ ...rows, comments: [...(rows.comments ?? []), fixed] })
    assert.equal(judged.ok, name === "이슈 댓글 배지", name)
  }
  // P3 이하 배지는 막지 않는다
  assert.ok(judge({ comments: [{ author: BOT, createdAt: REVIEWED_AT, body: `${receipt(OLD).body}\n![P3 Badge] 제목` }] }).ok)
})

// 배지를 달지 못하는 리뷰어의 등급 표시(docs/code-review.md)를 두 방향으로 모은 표다.
// 본문에는 새 지적이 있다는 지금 HEAD 영수증을 붙여, 등급 표시만으로 막히는지 본다
const FOUND_TEXT = "Here are some automated review suggestions."
const BLOCKING_MARKS = [
  "🔴 **P0** 제목",
  "🔴 **P1** 제목",
  "🟠 **P2** 제목",
  "🔴 **P1 치명**\n설명",
  "- 🟠 **P2 높음** 목록 안 지적",
  "1. 🔴 **P1** 저장 실패를 성공으로 알린다",
  "2) 🟠 **P2** 제목",
  "- [ ] 🔴 **P1** 제목",
  "- [x] 🔴 **P1** 제목",
  "**🔴 P1 치명** 제목",
  "🔴 P1 제목",
  "### 🟠 P2 높음",
  "<sub>🔴 **P1**</sub> 제목",
  "**<sub><sub>🔴 P1</sub></sub> 제목**",
  "🔴\uFE0F **P1** 제목",
  "| 🔴 P1 치명 | 1 |",
  "```ts\n예시\n```\n🔴 **P1** 코드 블록 뒤의 지적",
  "> 인용\n\n🔴 **P1** 인용 뒤의 지적",
  "🟡 **P3** 첫 지적\n🔴 **P1** 둘째 지적",
  // 지적인지 요약이나 설명인지 가를 수 없어 막는 쪽으로 둔 꼴
  "- 🔴 **P1** 제목: 반영됨",
  "🔴 **P0**, 🔴 **P1**, 🟠 **P2** 지적은 없습니다",
  "- 🔴 **P1**: 주요 흐름이 실패하는 결함",
  "```\n닫지 않은 코드 블록\n🔴 **P1** 제목",
  "🔴 **P1** 읽은 결과가 0",
  "🔴 **P1** 10건",
  "````\n🔴 **P1** 짧은 줄로는 닫히지 않는 코드 블록\n```",
]
const PASSING_MARKS = [
  "🟡 **P3** 제목",
  "🟡 **P3 보통**\n설명",
  "1. 🟡 **P3** 제목",
  "🔴 **P10** 은 등급이 아니다",
  "표시는 `🔴 **P1**` 이다",
  "`🔴 **P1**` 은 막는 등급이다",
  "지난 🔴 **P1** 은 고쳤다",
  "- 🔴 **P1** 0건",
  "🔴 **P1** (0건)",
  "🔴 **P1** - 0건",
  "🔴 **P1** 0 건",
  "🔴 **P1**: 없음",
  "| 🔴 P1 치명 | 0 |",
  "> 🔴 **P1** 앞 지적",
  "- > 🔴 **P1** 앞 지적",
  "```md\n🔴 **P1** 예시\n```",
  "~~~\n🔴 **P1** 예시\n~~~",
  "````md\n```\n🔴 **P1** 예시\n```\n````",
  "- ```md\n  🔴 **P1** 예시\n  ```",
  "> ```\n> 🔴 **P1** 앞 지적의 예시\n> ```",
]
// 새 지적이 없다는 영수증이 지난 지적을 요약하거나 등급을 설명한 글
const CLEAN_SUMMARIES = [
  "- 🔴 **P1** 제목: 반영됨",
  "🔴 **P0**, 🔴 **P1**, 🟠 **P2** 지적은 없습니다",
  "- 🔴 **P1** 0건",
  "- 🔴 **P0**: 서비스 중단\n- 🔴 **P1**: 주요 흐름 실패\n- 🟠 **P2**: 특정 조건의 오류",
  "```md\n🔴 **P1** 예시\n```",
  "> 🔴 **P1** 앞 지적",
]
const markedComment = (body: string): Partial<BotReviewData> => ({ comments: [{ author: BOT, createdAt: REVIEWED_AT, body }] })
const markedReview = (body: string, oid = HEAD): Partial<BotReviewData> => ({ reviews: [{ author: BOT, state: "COMMENTED", submittedAt: REVIEWED_AT, body, commit: { oid } }] })

test("이슈 댓글과 리뷰 본문에서 막는 등급 표시와 지적이 아닌 표시를 가른다", () => {
  for (const [marks, passes] of [
    [BLOCKING_MARKS, false],
    [PASSING_MARKS, true],
  ] as const) {
    for (const mark of marks) {
      for (const eol of ["\n", "\r\n"]) {
        const body = `${receipt(HEAD, REVIEWED_AT, FOUND_TEXT).body}\n\n${mark}`.replaceAll("\n", eol)
        assert.equal(judge(markedComment(body)).ok, passes, `이슈 댓글 ${JSON.stringify(mark + eol)}`)
        assert.equal(judge(markedReview(body)).ok, passes, `리뷰 본문 ${JSON.stringify(mark + eol)}`)
      }
    }
  }
})

test("새 지적이 없다는 영수증의 등급 표시는 지적으로 세지 않고 배지는 센다", () => {
  for (const text of CLEAN_SUMMARIES) {
    const body = `${receipt(HEAD).body}\n\n${text}`
    assert.ok(judge(markedComment(body)).ok, `이슈 댓글 ${text}`)
    assert.ok(judge(markedReview(body)).ok, `리뷰 본문 ${text}`)
  }
  // 회차 상한에 닿아도 요약을 마지막 회차의 새 지적으로 세지 않는다
  const summary = markedComment(`${receipt(HEAD).body}\n\n- 🔴 **P1** 제목: 반영됨`)
  assert.ok(judgeTrustedBotReviews(HEAD, { reviews: [], comments: [], reviewThreads: [], commits: [OLD, HEAD], ...summary }, trustedBots!, undefined, 1).ok)
  assert.equal(judge(markedComment(`${receipt(HEAD).body}\n\n![P1 Badge] 제목`)).ok, false)
  // 인용한 문장만 있으면 새 지적이 없다는 영수증이 아니다
  assert.equal(judge(markedComment(`${receipt(HEAD, REVIEWED_AT, FOUND_TEXT).body}\n> Didn't find any major issues\n\n🔴 **P1** 제목`)).ok, false)
  // 영수증 뒤에 커밋이 더해져도 요약을 지적으로 세지 않는다
  for (const text of CLEAN_SUMMARIES) {
    const body = `${receipt(OLD).body}\n\n${text}`
    assert.ok(judge(markedComment(body)).ok, `앞 커밋의 이슈 댓글 ${text}`)
    assert.ok(judge(markedReview(body, OLD)).ok, `앞 커밋의 리뷰 본문 ${text}`)
  }
  assert.equal(judge(markedComment(`${receipt(OLD).body}\n\n![P1 Badge] 제목`)).ok, false)
})

const SUMMARY = "Didn't find any major issues.\n\n- 🔴 **P1** 제목: 반영됨"

test("P1 을 고친 커밋의 깨끗한 영수증이 지난 지적을 요약해도 기준 브랜치를 합친 뒤 그 영수증을 인정한다", () => {
  const commits = ["1", "2", "3"].map((digit) => digit.repeat(40))
  const data: BotReviewData = {
    reviews: markedReview(`${receipt(commits[0], FOUND_AT, FOUND_TEXT).body}\n\n🔴 **P1** 제목`, commits[0]).reviews!,
    comments: [receipt(commits[1], REREVIEWED_AT, SUMMARY)],
    reviewThreads: [],
    commits,
  }
  const got = judgeTrustedBotReviews(commits[2], data, trustedBots!)
  assert.ok(got.ok && got.receipts[0].earlier === true, JSON.stringify(got))
  assert.equal(rereviewNotNeeded(data, trustedBots!), true)
})

test("깨끗한 영수증이 지난 지적을 거듭 요약해도 리뷰 회차 상한에 막히지 않는다", () => {
  const commits = ["1", "2", "3", "4", "5", "6"].map((digit) => digit.repeat(40))
  const at = (index: number) => `2026-01-01T00:0${index}:00Z`
  const first = receipt(commits[0], at(0), FOUND_TEXT)
  const data: BotReviewData = {
    reviews: [],
    comments: [{ ...first, body: `${first.body}\n\n🔴 **P1** 제목` }, ...commits.slice(1).map((commit, index) => receipt(commit, at(index + 1), SUMMARY))],
    reviewThreads: [],
    commits,
  }
  const got = judgeTrustedBotReviews(commits[5], data, trustedBots!)
  assert.ok(got.ok, JSON.stringify(got))
})

test("긴 본문의 등급도 되짚지 않고 읽는다", () => {
  const head = receipt(HEAD, REVIEWED_AT, FOUND_TEXT).body
  // 되짚는 정규식은 이 크기에서 4초에서 14초가 걸렸다. 느린 기계에서도 넘지 않게 넉넉히 잡는다
  for (const [name, text] of Object.entries({
    "등급 뒤 공백": `🔴 **P1**${" ".repeat(60_000)}제목`,
    "닫지 않은 코드 블록": `${"```ts\n".repeat(10_000)}🔴 **P1** 제목`,
    "길이가 줄어드는 코드 블록": `${Array.from({ length: 300 }, (_, index) => `${"`".repeat(303 - index)}ts`).join("\n")}\n🔴 **P1** 제목`,
    "닫지 않은 태그": `🔴 **P1** ${"<a".repeat(30_000)}`,
    "줄 머리의 공백": `${" ".repeat(60_000)}제목\n🔴 **P1** 제목`,
  })) {
    const started = performance.now()
    assert.equal(judge(markedComment(`${head}\n${text}`)).ok, false, name)
    assert.ok(performance.now() - started < 1500, `${name} ${Math.round(performance.now() - started)}ms`)
  }
})

test("해결한 줄 댓글은 가장 높은 등급으로 보고, 등급을 읽지 못하면 막는다", () => {
  const rows = (body: string, once?: "docs"): Partial<BotReviewData> => ({
    comments: [receipt(OLD)],
    reviewThreads: [{ isResolved: true, comments: { nodes: [{ author: BOT, createdAt: REVIEWED_AT, body, originalCommit: { oid: OLD } }] } }],
    ...(once ? { firstReviewOnly: once } : {}),
  })
  for (const body of [
    ...BLOCKING_MARKS,
    "> 🟡 **P3** 앞 지적\n\n![P1 Badge] 저장이 깨진다",
    "🟡 **P3** 앞 지적\n\n![P1 Badge] 저장이 깨진다",
    "![P3 Badge] 첫 지적\n![P1 Badge] 둘째 지적",
    "> 🟡 **P3** 앞 지적",
    "저장이 깨진다\n\n- 🟡 **P3** 이름도 아쉽다",
  ]) {
    assert.equal(judge(rows(body)).ok, false, body)
  }
  for (const body of ["🟡 **P3** 제목", "🟡 **P3 보통**\n설명", "<!-- 표식 -->\n1. 🟡 P3 제목", "![P3 Badge] 제목", "> 🔴 **P1** 앞 지적\n\n🟡 **P3** 제목"]) assert.ok(judge(rows(body)).ok, body)
  // 문서 PR 도 P1 표시는 등급을 읽은 지적이라 재리뷰를 받는다
  assert.equal(judge(rows("🔴 **P1** 제목", "docs")).ok, false)
})

test("등급 표시 하나가 든 봇 댓글도 반영하지 않기로 한 지적으로 고를 수 있다", () => {
  const data = (body: string) => ({ reviews: [], reviewThreads: [], comments: [{ id: "IC_mark", author: BOT, createdAt: REVIEWED_AT, body }] })
  assert.deepEqual(declinedFindingIds(data("🟠 **P2** 제목"), trustedBots!, ["IC_mark"]).missing, [])
  assert.deepEqual(declinedFindingIds(data("🔴 **P1** ![P1 Badge] 제목"), trustedBots!, ["IC_mark"]).missing, [])
  assert.deepEqual(declinedFindingIds(data("🟠 **P2** 첫 지적\n🔴 **P1** 둘째 지적"), trustedBots!, ["IC_mark"]).missing, ["IC_mark"])
})

// PR 1314, 1312: Codex 지적 일반 댓글은 영수증 줄이 없고 blob URL 에만 커밋이 있다
const FINDING_1314 = "7cce8aa4411afa57ec621b373fd6485b293e9eb8"
const HEAD_1314 = "61ccbd586f127df32198c44b50d7b5e2f7f44c41"
const FINDING_1312 = "7bb4fe7ffd19e574d903b2efd277bf16c7af7586"
const HEAD_1312 = "dcef52b1eee42588a9330d73d15ea382afa57269"

function findingComment(sha: string, file: string, kind: "blob" | "commit" | "commits" = "blob") {
  return {
    author: BOT,
    createdAt: REVIEWED_AT,
    body: [`<!-- codex-code-review-finding:v1 -->`, `https://github.com/jon890/fos-skills/${kind}/${sha}/${file}#L1638`, "![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)"].join("\n"),
  }
}

function runningState(head: string) {
  return {
    author: BOT,
    createdAt: REREVIEWED_AT,
    body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: head, status: "running" } })} -->`,
  }
}

test("일반 댓글 blob 링크의 이전 커밋 지적(PR 1314, 1312)은 뒤 커밋의 깨끗한 영수증으로 닫힌다", () => {
  const cases = [
    [FINDING_1314, HEAD_1314, "skills/orch/scripts/worker/launch-worker.ts"],
    [FINDING_1312, HEAD_1312, "skills/orch/scripts/queue/gate.ts"],
  ] as const
  for (const [sha, head, file] of cases) {
    for (const kind of ["blob", "commit", "commits"] as const) {
      const closed = judgeTrustedBotReviews(head, { reviews: [], reviewThreads: [], comments: [findingComment(sha, file, kind), receipt(head, REREVIEWED_AT)], commits: [sha, head] }, trustedBots!)
      assert.equal(closed.ok, true, `${kind} ${sha}`)
    }
    const same = judgeTrustedBotReviews(sha, { reviews: [], reviewThreads: [], comments: [findingComment(sha, file), receipt(sha)], commits: [sha, head] }, trustedBots!)
    assert.equal(same.ok, false, sha)
  }
  const sameSha = `![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)\nhttps://github.com/jon890/fos-skills/blob/${FINDING_1314}/a.ts\nhttps://github.com/jon890/fos-skills/commit/${FINDING_1314}`
  const linked = judgeTrustedBotReviews(
    HEAD_1314,
    { reviews: [], reviewThreads: [], comments: [{ author: BOT, createdAt: REVIEWED_AT, body: sameSha }, receipt(HEAD_1314, REREVIEWED_AT)], commits: [FINDING_1314, HEAD_1314] },
    trustedBots!,
  )
  assert.equal(linked.ok, true)
  const two = `![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)\nhttps://github.com/jon890/fos-skills/blob/${FINDING_1314}/a.ts\nhttps://github.com/jon890/fos-skills/commit/${HEAD_1314}`
  const unknown = judgeTrustedBotReviews(
    HEAD_1314,
    { reviews: [], reviewThreads: [], comments: [{ author: BOT, createdAt: REVIEWED_AT, body: two }, receipt(HEAD_1314, REREVIEWED_AT)], commits: [FINDING_1314, HEAD_1314] },
    trustedBots!,
  )
  // SHA 가 둘이면 커밋을 모른다. 새 지적이 없다는 지금 HEAD 영수증이면 그 일반 댓글은 막지 않는다
  assert.equal(unknown.ok, true)
})

test("커밋 표식 없는 이전 일반 댓글은 새 지적이 없다는 현재 HEAD 영수증으로만 닫힌다", () => {
  const finding = {
    author: BOT,
    createdAt: REVIEWED_AT,
    body: "**<sub><sub>![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  자동 복구할 Run을 현재 저장소의 등록으로 제한하세요**",
  }
  const head = HEAD_1312
  const rows = { reviews: [], reviewThreads: [], commits: [FINDING_1312, head] }
  const closed = judgeTrustedBotReviews(head, { ...rows, comments: [finding, receipt(head, REREVIEWED_AT, "Didn't find any major issues. You're on a roll.")] }, trustedBots!)
  assert.equal(closed.ok, true)
  const quiet = judgeTrustedBotReviews(head, { ...rows, comments: [finding, receipt(head, REREVIEWED_AT, "Reviewed the latest diff.")] }, trustedBots!)
  assert.equal(quiet.ok, false)
  const earlier = judgeTrustedBotReviews(head, { ...rows, comments: [finding, receipt(FINDING_1312, REREVIEWED_AT)] }, trustedBots!)
  assert.equal(earlier.ok, false)
})

test("깨끗한 영수증보다 나중에 달린 커밋 표식 없는 일반 댓글은 막는다", () => {
  const head = HEAD_1312
  const clean = receipt(head, "2026-01-01T00:02:00Z", "Didn't find any major issues. You're on a roll.")
  const rows = { reviews: [], reviewThreads: [], commits: [FINDING_1312, head] }
  const later = { author: BOT, createdAt: "2026-01-01T00:05:00Z", body: "![P1 Badge] 제목" }
  const judged = judgeTrustedBotReviews(head, { ...rows, comments: [clean, later] }, trustedBots!)
  assert.equal(judged.ok, false)
  const edited = { author: BOT, createdAt: "2026-01-01T00:01:00Z", updatedAt: "2026-01-01T00:05:00Z", body: "![P1 Badge] 제목" }
  const revised = judgeTrustedBotReviews(head, { ...rows, comments: [clean, edited] }, trustedBots!)
  assert.equal(revised.ok, false)
})

test("한 봇의 진행 중 리뷰가 다른 봇의 현재 HEAD 지적을 가리지 않는다", () => {
  const second = { ...BOT, login: "another-review-app" }
  const head = HEAD_1314
  const unmarked = { author: BOT, createdAt: REVIEWED_AT, body: "![P2 Badge] 제목" }
  const onHead = { ...findingComment(head, "skills/orch/scripts/lib/review/review-bot.ts"), author: second }
  const rows = { reviews: [], reviewThreads: [], comments: [unmarked, runningState(head), onHead], commits: [FINDING_1314, head] }
  for (const trusted_bots of [
    [BOT_SETTING, { ...BOT_SETTING, login: second.login }],
    [{ ...BOT_SETTING, login: second.login }, BOT_SETTING],
  ]) {
    const bots = autoMergeConfig({ queue: { auto_review: { ...CONFIG, trusted_bots } } }).review!.trustedBots!
    const judged = judgeTrustedBotReviews(head, rows, bots)
    assert.equal(judged.ok, false, trusted_bots.map((bot) => bot.login).join(","))
    assert.equal(judged.ok === false && judged.pending, undefined)
    assert.match(judged.ok ? "" : judged.wait, /another-review-app/)
  }
})

test("커밋을 모르는 지적과 blob 로 묶인 이전 지적은 미해결 스레드 없이 현재 HEAD 리뷰가 진행 중이면 그 결과를 기다린다", () => {
  const head = HEAD_1314
  const unknown = judgeTrustedBotReviews(
    head,
    { reviews: [], reviewThreads: [], comments: [{ author: BOT, createdAt: REVIEWED_AT, body: "![P2 Badge] 제목" }, runningState(head)], commits: [FINDING_1314, head] },
    trustedBots!,
  )
  assert.deepEqual(unknown, { ok: false, pending: true, wait: `${BOT.login} 봇이 현재 HEAD 를 리뷰하는 중이다` })
  const linked = judgeTrustedBotReviews(
    head,
    { reviews: [], reviewThreads: [], comments: [findingComment(FINDING_1314, "skills/orch/scripts/worker/launch-worker.ts"), runningState(head)], commits: [FINDING_1314, head] },
    trustedBots!,
  )
  assert.equal(linked.ok, false)
  assert.equal(linked.ok === false && linked.pending, true)
  const finished = judgeTrustedBotReviews(
    head,
    { reviews: [], reviewThreads: [], comments: [{ author: BOT, createdAt: REVIEWED_AT, body: "![P2 Badge] 제목" }, receipt(head, REREVIEWED_AT)], commits: [FINDING_1314, head] },
    trustedBots!,
  )
  assert.equal(finished.ok, true)
  const onHead = judgeTrustedBotReviews(
    head,
    { reviews: [], reviewThreads: [], comments: [findingComment(head, "skills/orch/scripts/worker/launch-worker.ts"), runningState(head)], commits: [FINDING_1314, head] },
    trustedBots!,
  )
  assert.equal(onHead.ok, false)
  assert.equal(onHead.ok === false && onHead.pending, undefined)
})

// 머지 전 검사 --wait 의 재리뷰 대기. 막는 지적이 모두 HEAD 앞 커밋에 묶이고 HEAD 영수증이 없을 때만 기다린다
test("막는 지적을 고친 새 커밋은 HEAD 영수증이 없을 때만 재리뷰를 기다리고, 커밋 순서를 모르면 기다리지 않는다", () => {
  const thread = (commit: string | null) => ({
    isResolved: true,
    comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body: "![P1 Badge] 제목", originalCommit: commit ? { oid: commit } : null }] },
  })
  const awaited = (rows: Partial<BotReviewData>) => botRereviewAwaited(HEAD, { reviews: [], comments: [], reviewThreads: [], commits: [OLD, HEAD], ...rows }, trustedBots!)
  assert.equal(awaited({ comments: [receipt(OLD)], reviewThreads: [thread(OLD)] }), true)
  assert.equal(awaited({ comments: [receipt(OLD), receipt(HEAD, REREVIEWED_AT)], reviewThreads: [thread(OLD)] }), false, "HEAD 영수증이 있다")
  assert.equal(awaited({ reviewThreads: [thread(OLD), thread(HEAD)] }), false, "HEAD 에 묶인 지적")
  assert.equal(awaited({ reviewThreads: [thread(null)] }), false, "커밋을 모르는 지적")
  assert.equal(awaited({ reviewThreads: [thread(OLD)], commits: undefined }), false, "커밋 순서를 모른다")
  assert.equal(awaited({ comments: [receipt(OLD)] }), false, "막는 지적이 없다")
})

test("현재 HEAD 의 요청 댓글과 리뷰 요청에 결과가 올 때까지 앞 영수증을 보류한다", () => {
  const bots = autoMergeConfig({ queue: { auto_review: { trusted_bots: [{ ...BOT_SETTING, request_comment: "@codex review" }] } } }).review!.trustedBots!
  const command = { id: "request", author: null, body: "@codex review", createdAt: REVIEWED_AT }
  const head = { __typename: "PullRequestCommit", commit: { oid: HEAD } }
  const mention = { __typename: "IssueComment", id: command.id }
  const request = { __typename: "ReviewRequestedEvent", requestedReviewer: BOT }
  const removed = { __typename: "ReviewRequestRemovedEvent", requestedReviewer: BOT }
  const rows: BotReviewData = { comments: [receipt(OLD), command], reviews: [], reviewThreads: [], commits: [OLD, HEAD] }
  const inspect = (timelineItems: BotReviewData["timelineItems"]) => judgeTrustedBotReviews(HEAD, { ...rows, timelineItems }, bots)
  assert.equal(inspect([head, mention]).ok, false)
  assert.equal(inspect([head, request]).ok, false)
  assert.equal(inspect([head, request, removed]).ok, true)
  assert.equal(inspect([request, mention, head]).ok, true)

  const marked = (oid: string) => ({ ...rows, comments: [receipt(OLD), { ...command, body: `@codex review\n\n<!-- orch-bot-review-request:${oid} -->` }] })
  assert.equal(judgeTrustedBotReviews(HEAD, marked(HEAD), bots).ok, false)
  assert.equal(judgeTrustedBotReviews(HEAD, { ...marked(OLD), timelineItems: [head, mention] }, bots).ok, true)
  assert.equal(judgeTrustedBotReviews(HEAD, { ...rows, timelineItems: [head, request], comments: [receipt(HEAD)] }, bots).ok, true)
})

test("PR에서 사라진 커밋의 영수증은 현재 리뷰가 진행 중일 때 기다린다", () => {
  const running = { author: BOT, state: "PENDING", body: "", submittedAt: null, commit: { oid: HEAD } }
  const rows = { comments: [receipt(OLD)], reviews: [running], commits: [HEAD] }
  const waiting = judge(rows)
  assert.ok(!waiting.ok && waiting.pending)
  const blocking = { ...running, state: "CHANGES_REQUESTED", submittedAt: REVIEWED_AT }
  const blocked = judge({ ...rows, reviews: [running, blocking] })
  assert.ok(!blocked.ok && !blocked.pending)
})

// #1504: 지적을 고쳤다고 회신하고 재리뷰를 요청했지만 고친 커밋의 push 가 거절됐다. 큐가 합친 커밋(HEAD)의 영수증이 요청보다 먼저 있어 머지됐다
test("지금 HEAD 영수증 뒤에 단 재리뷰 요청은 결과가 올 때까지 머지하지 않고, 새 영수증이 오면 지금처럼 통과한다", () => {
  const bots = autoMergeConfig({ queue: { auto_review: { trusted_bots: [{ ...BOT_SETTING, request_comment: "@codex review" }] } } }).review!.trustedBots!
  const thread = {
    isResolved: true,
    comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body: "![P2 Badge] 지적", originalCommit: { oid: OLD } }] },
    replies: { nodes: [{ author: ME, pullRequestReview: { commit: { oid: HEAD } } }] },
  }
  const headReceipt = { ...receipt(HEAD), id: "IC_receipt" }
  const rerequest = { id: "IC_rerequest", author: ME, body: "@codex review", createdAt: REREVIEWED_AT }
  const marked = { ...rerequest, body: `@codex review\n\n<!-- orch-bot-review-request:${HEAD} -->` }
  const stale = { ...rerequest, body: `@codex review\n\n<!-- orch-bot-review-request:${OLD} -->` }
  const newReceipt = { ...receipt(HEAD, "2026-01-01T00:05:00Z"), id: "IC_receipt2" }
  const newReview = { id: "PRR_new", author: BOT, body: receipt(HEAD).body, submittedAt: "2026-01-01T00:05:00Z", state: "COMMENTED", commit: { oid: HEAD } }
  const at = (item: { id: string }, type = "IssueComment") => ({ __typename: type, id: item.id })
  const pushed = (oid: string) => ({ __typename: "PullRequestCommit", commit: { oid } })
  const inspect = (comments: BotReviewData["comments"], timelineItems: BotReviewData["timelineItems"], reviews: BotReviewData["reviews"] = []) =>
    judgeTrustedBotReviews(HEAD, { comments, reviews, reviewThreads: [thread], commits: [OLD, HEAD], timelineItems }, bots)

  for (const request of [rerequest, marked]) {
    assert.deepEqual(
      inspect([headReceipt, request], [pushed(OLD), pushed(HEAD), at(headReceipt), at(request)]),
      { ok: false, pending: true, wait: `${BOT.login} 봇에 요청한 현재 HEAD 의 리뷰 결과를 기다린다` },
      request.body,
    )
  }
  // 재요청 뒤 새 영수증이나 새 봇 리뷰가 오면 지금처럼 통과한다
  assert.equal(inspect([headReceipt, rerequest, newReceipt], [pushed(HEAD), at(headReceipt), at(rerequest), at(newReceipt)]).ok, true)
  assert.equal(inspect([headReceipt, rerequest], [pushed(HEAD), at(headReceipt), at(rerequest), at(newReview, "PullRequestReview")], [newReview]).ok, true)
  // 영수증보다 앞에 단 요청과, 다른 커밋을 적은 요청은 기다리지 않는다
  assert.equal(inspect([rerequest, headReceipt], [pushed(HEAD), at(rerequest), at(headReceipt)]).ok, true)
  assert.equal(inspect([headReceipt, stale], [pushed(HEAD), at(headReceipt), at(stale)]).ok, true)
})

test("취소된 봇 리뷰만 있는 HEAD 는 리뷰를 시작한 것으로 보지 않는다", () => {
  const review = { id: "PRR_1", author: BOT, body: "", submittedAt: REVIEWED_AT, state: "COMMENTED", commit: { oid: HEAD } }
  const started = (state: string) => botReviewStarted(HEAD, { reviews: [{ ...review, state }], comments: [], reviewThreads: [], commits: [OLD, HEAD] }, trustedBots![0])
  assert.equal(started("COMMENTED"), true)
  assert.equal(started("PENDING"), true)
  assert.equal(started("DISMISSED"), false)
})

test("지워진 계정이 단 수정 회신의 커밋도 고친 커밋으로 보고 그 뒤 영수증을 요구한다", () => {
  const MID = "c".repeat(40)
  const LAST = "d".repeat(40)
  const thread = (author: { __typename: string; login: string } | null) => ({
    isResolved: true,
    comments: { nodes: [{ author: BOT, createdAt: FOUND_AT, body: "![P1 Badge] 제목", originalCommit: { oid: OLD } }] },
    replies: { nodes: [{ author, pullRequestReview: { commit: { oid: LAST } } }] },
  })
  // OLD 의 지적을 LAST 에서 고쳤고 봇은 그 앞 MID 까지만 리뷰했다
  const ok = (author: { __typename: string; login: string } | null) =>
    judgeTrustedBotReviews(HEAD, { reviews: [], comments: [receipt(MID, REREVIEWED_AT)], reviewThreads: [thread(author)], commits: [OLD, MID, LAST, HEAD] }, trustedBots!).ok
  assert.equal(ok(BOT), true)
  assert.equal(ok({ __typename: "User", login: "dev" }), false)
  assert.equal(ok(null), false)
})
