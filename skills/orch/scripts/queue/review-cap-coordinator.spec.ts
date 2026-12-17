// queue.auto_review.on_cap. 상한과 같은 회차의 새 지적을 사람 판단(human, 기본) 대신
// 지금 HEAD 를 가리키는 코디네이터 확인 댓글(coordinator)로 넘기는지 본다.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { autoMergeConfig, judgeReview, type ReviewCapHandling, type TrustedReviewBot } from '../core/auto-merge.ts'
import { ConfigError } from '../lib/config.ts'
import { checkReadiness } from '../lib/pr/merge-readiness.ts'
import { judgeTrustedBotReviews, reviewCapConfirmMarker, type BotReviewData } from '../lib/review/review-bot.ts'
import { BOT, BOT_SETTING, MARKER } from '../../tests/fixtures/codex-review.ts'
import { repoGit } from '../../tests/helpers/repo-git.ts'
import { withRun } from '../lib/proc.ts'
import { ReviewGitHub } from '../../tests/fixtures/review-memory.ts'
import { main as reviewRequest } from './review-request.ts'

const [C1, C2, C3, C4, C5, C6] = ['a', 'b', 'c', 'd', 'e', 'f'].map((ch) => ch.repeat(40))
const COMMITS = [C1, C2, C3, C4, C5, C6]
const PERSON = { __typename: 'User', login: 'coordinator' }
const at = (day: number) => `2026-01-0${day}T00:00:00Z`

function bots(): TrustedReviewBot[] {
  return autoMergeConfig({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }).review?.trustedBots ?? []
}

function receipt(commit: string, day: number) {
  return { author: BOT, createdAt: at(day), body: `${MARKER}\n\n**Reviewed commit:** \`${commit.slice(0, 10)}\`` }
}

function confirm(head: string, author: { __typename: string; login: string } = PERSON) {
  return { author, createdAt: at(8), body: `${reviewCapConfirmMarker(head)} 재리뷰 상한 뒤 코디네이터가 diff 를 확인했다: 반영 확인` }
}

function finding(commit: string, resolved = true) {
  return {
    id: 'T4',
    isResolved: resolved,
    comments: { nodes: [{ id: 'T4-c', author: BOT, createdAt: at(4), body: '![P1 Badge] 고칠 것', originalCommit: { oid: commit } }] },
  }
}

// 4/4회차의 마지막 영수증(C4)에 P2 지적이 있고, 그 지적을 고친 커밋들이 뒤에 있다
function capped(parts: Partial<BotReviewData> = {}): BotReviewData {
  return {
    comments: [receipt(C1, 1), receipt(C2, 2), receipt(C3, 3), receipt(C4, 4), ...(parts.comments ?? [])],
    reviews: [],
    // 회차는 앞 영수증에 P1 지적이 있던 재리뷰만 센다. C1~C3 의 고친 P1 이 4회차까지 세게 한다
    reviewThreads: [...[C1, C2, C3].map((commit, index) => ({ ...finding(commit), id: `T${index}` })), ...(parts.reviewThreads ?? [finding(C4)])],
    commits: COMMITS,
  }
}

const COORDINATOR = { onCap: 'coordinator' as ReviewCapHandling, pr: 12, canConfirm: (login: string) => login === PERSON.login }

function pullRequest(head: string, rows: BotReviewData) {
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } })
  return {
    headRefOid: head,
    state: 'OPEN',
    isDraft: false,
    commits: { nodes: (rows.commits ?? []).map((oid) => ({ commit: { oid } })) },
    comments: page(rows.comments),
    reviews: page(rows.reviews),
    reviewThreads: page(rows.reviewThreads),
    timelineItems: { nodes: [], pageInfo: { hasPreviousPage: false } },
  }
}

function prRepo(t: TestContext, head: string, rows: BotReviewData, onCap?: string) {
  const repo = tempDir('review-cap-coordinator-', t)
  // git init 대신 .git 폴더로 저장소를 표시한다. 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다
  mkdirSync(join(repo, '.git'))
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING], max_rounds: 4, ...(onCap ? { on_cap: onCap } : {}) } } }))
  // GitHub 은 메모리 모델이 답한다. 그 밖의 명령(포트를 거치지 않은 gh 포함)은 띄우지 않고 실패로 답한 뒤, 테스트 끝에 없었는지 본다
  const fake = new ReviewGitHub()
    .allow('coordinator', 'admin')
    .allow('reader', 'read')
    .showPr(12, { headRefOid: head, url: 'https://github.test/o/r/pull/12' })
    .showReviews(12, pullRequest(head, rows))
  const strays: string[][] = []
  const git = repoGit((argv) => {
    strays.push(argv)
    return { code: 1, stdout: '', stderr: 'unexpected call', timedOut: false }
  })
  const run = fake.run.bind(fake)
  fake.run = (action) => withRun(git, () => run(action))
  const previous = { ORCH_DIR: process.env.ORCH_DIR }
  Object.assign(process.env, { ORCH_DIR: join(repo, '.orch') })
  t.after(() => {
    assert.deepEqual(strays, [], '포트를 거치지 않은 명령 호출이 있다')
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  return { repo, fake }
}

async function readiness(t: TestContext, head: string, rows: BotReviewData, onCap?: string) {
  const { repo, fake } = prRepo(t, head, rows, onCap)
  return fake.run(() =>
    checkReadiness(
      { repo, number: 12, head, base: 'main', branch: 'fix/example', host: 'github.test', slug: 'o/r', draft: false },
      { scope: 'light', only: ['review'] },
      { known: { reviewRollup: { ok: true, value: [], head } } },
    ),
  )
}

describe('재리뷰 상한 도달 처리(on_cap)', { concurrency: 1 }, () => {
  test('on_cap 을 적지 않으면 human 이라 확인 댓글이 있어도 상한 회차의 새 지적은 사람 판단 필요로 막는다', async (t) => {
    assert.equal(autoMergeConfig({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }).review?.onCap, undefined)
    const rows = capped({ comments: [confirm(C5)] })
    const judged = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.equal(judged.wait, '사람 판단 필요: 리뷰 4/4회차의 마지막 영수증에 새 지적이 있다')
    const human = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4, false, { onCap: 'human', pr: 12 })
    assert.equal(human.ok, false)
    const result = await readiness(t, C5, rows)
    assert.ok(result.reasons.some((reason) => reason.text === '사람 판단 필요: 리뷰 4/4회차의 마지막 영수증에 새 지적이 있다'))
  })

  test('coordinator 에서 확인이 필요할 때 worker 에게 준비됨을 보내고 확인 댓글은 달지 말라고 안내한다', () => {
    const judged = judgeTrustedBotReviews(C5, capped(), bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) {
      assert.match(judged.wait, /준비됨을 보내고 확인 댓글은 달지 않는다/)
      assert.match(judged.wait, /gh pr comment 12 --body '/)
    }
  })

  test('coordinator 에서 지적을 고치고 스레드를 해결했지만 확인 댓글이 없으면 막고 댓글 다는 명령을 안내한다', async (t) => {
    const rows = capped()
    const judged = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) {
      assert.match(judged.wait, /^코디네이터 확인 필요: 리뷰 4\/4회차\(상한\)/)
      assert.ok(judged.wait.includes(`gh pr comment 12 --body '${reviewCapConfirmMarker(C5)}`))
    }
    const result = await readiness(t, C5, rows, 'coordinator')
    assert.ok(
      result.reasons.some((reason) => reason.text.startsWith('코디네이터 확인 필요:')),
      JSON.stringify(result.reasons),
    )
  })

  test('coordinator 에서 지금 HEAD 를 가리키는 사람의 확인 댓글이 있으면 통과하고 머지 기록 줄을 남긴다', async (t) => {
    const rows = capped({ comments: [confirm(C5)] })
    const judged = judgeTrustedBotReviews(C5, rows, bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, true)
    if (judged.ok) {
      assert.deepEqual(
        judged.receipts.map((note) => ({ commit: note.commit, capAck: note.capAck, capConfirmed: note.capConfirmed })),
        [{ commit: C5, capAck: true, capConfirmed: true }],
      )
      const basis = judgeReview({ receipts: judged.receipts, passedChecks: [] }, { checks: [] })
      assert.ok(basis.ok && basis.basis[0].startsWith('코디네이터 확인 댓글로 재리뷰 상한 넘김'))
    }
    const result = await readiness(t, C5, rows, 'coordinator')
    assert.equal(result.reasons.length, 0, JSON.stringify(result.reasons))
    assert.ok(result.notes.includes('REVIEW-CAP-ACK #12 코디네이터 확인 댓글(eeeeeeee)'))
  })

  test('coordinator 에서 확인 댓글이 옛 HEAD 를 가리키면 새 push 뒤라 막는다', async (t) => {
    const rows = capped({ comments: [confirm(C5)] })
    const judged = judgeTrustedBotReviews(C6, rows, bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.ok(judged.wait.includes(reviewCapConfirmMarker(C6)))
    const result = await readiness(t, C6, rows, 'coordinator')
    assert.ok(result.reasons.some((reason) => reason.text.startsWith('코디네이터 확인 필요:')))
  })

  test('coordinator 에서 봇 계정이 단 확인 표지는 인정하지 않는다', () => {
    const judged = judgeTrustedBotReviews(C5, capped({ comments: [confirm(C5, BOT)] }), bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.match(judged.wait, /^코디네이터 확인 필요:/)
  })

  test('coordinator 에서 저장소 쓰기 권한이 없는 계정(읽기 전용 조직 구성원, 외부 사용자)이 단 확인 표지는 인정하지 않는다', async (t) => {
    const reader = { __typename: 'User', login: 'reader' }
    const judged = judgeTrustedBotReviews(C5, capped({ comments: [confirm(C5, reader)] }), bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.match(judged.wait, /^코디네이터 확인 필요:/)
    const noCheck = judgeTrustedBotReviews(C5, capped({ comments: [confirm(C5)] }), bots(), undefined, 4, false, { onCap: 'coordinator', pr: 12 })
    assert.equal(noCheck.ok, false)
    const result = await readiness(t, C5, capped({ comments: [confirm(C5, reader)] }), 'coordinator')
    assert.ok(
      result.reasons.some((reason) => reason.text.startsWith('코디네이터 확인 필요:')),
      JSON.stringify(result.reasons),
    )
    const unknown = await readiness(t, C5, capped({ comments: [confirm(C5, { __typename: 'User', login: 'stranger' })] }), 'coordinator')
    assert.ok(unknown.reasons.some((reason) => reason.text.startsWith('코디네이터 확인 필요:')))
  })

  test('coordinator 에서 상한 회차 지적 스레드가 미해결이면 확인 댓글이 있어도 고치고 해결하라고 막는다', () => {
    const judged = judgeTrustedBotReviews(C5, capped({ comments: [confirm(C5)], reviewThreads: [finding(C4, false)] }), bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.match(judged.wait, /스레드가 남았다/)
  })

  test('coordinator 에서 지금 HEAD 가 마지막 영수증 커밋이면 고친 커밋이 없다고 막는다', () => {
    const judged = judgeTrustedBotReviews(C4, capped({ comments: [confirm(C4)] }), bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.match(judged.wait, /고친 커밋이 없다/)
  })

  test('coordinator 여도 회차가 상한을 넘으면 확인 댓글로 넘기지 않고 사람 판단 필요다', () => {
    // C4 의 P1 을 고친 C5 를 다시 리뷰받아 5회차다
    const rows = capped({ comments: [receipt(C5, 5), confirm(C6)], reviewThreads: [finding(C4)] })
    const judged = judgeTrustedBotReviews(C6, rows, bots(), undefined, 4, false, COORDINATOR)
    assert.equal(judged.ok, false)
    if (!judged.ok) assert.equal(judged.wait, '사람 판단 필요: 리뷰 5/4회차가 상한을 넘었다')
  })

  test('coordinator 에서 orch queue review-request 는 상한 회차에 사람 판단 대신 확인 댓글 명령을 안내하고, 댓글이 있으면 0 으로 끝낸다', (t) => {
    const out: string[] = []
    t.mock.method(console, 'log', (...args: unknown[]) => {
      out.push(args.map(String).join(' '))
    })
    const missing = prRepo(t, C5, capped(), 'coordinator')
    assert.equal(
      missing.fake.run(() => reviewRequest(['12', '--repo', missing.repo])),
      1,
    )
    assert.equal(out[0], 'REVIEW-CAP #12 4/4')
    assert.match(out[1], /^코디네이터 확인 필요:.*gh pr comment 12/)
    out.length = 0
    const confirmed = prRepo(t, C5, capped({ comments: [confirm(C5)] }), 'coordinator')
    assert.equal(
      confirmed.fake.run(() => reviewRequest(['12', '--repo', confirmed.repo])),
      0,
    )
    assert.deepEqual(out, ['REVIEW-CAP #12 4/4'])
    assert.equal(confirmed.fake.posts().length, 0)
  })

  test('on_cap 은 human 이나 coordinator 만 받고 human 은 기본값과 같다', () => {
    const read = (onCap: unknown) => autoMergeConfig({ queue: { auto_review: { trusted_bots: [BOT_SETTING], on_cap: onCap } } }).review?.onCap
    assert.equal(read('coordinator'), 'coordinator')
    assert.equal(read('human'), undefined)
    for (const bad of ['', 'auto', 1, true]) assert.throws(() => read(bad), ConfigError)
  })
})
