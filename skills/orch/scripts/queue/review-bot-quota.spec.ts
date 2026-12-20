// 믿는 리뷰 봇이 사용 한도 댓글만 남겼을 때 머지 전 검사의 리뷰 판정(lib/pr/merge-readiness.ts 의 receipts)이
// 한도로 코디네이터 확인을 기다리는지, 다른 봇의 거절은 한도로 덮지 않는지 본다.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { checkReadiness } from '../lib/pr/merge-readiness.ts'
import { BOT, BOT_SETTING } from '../../tests/fixtures/codex-review.ts'
import { repoGit } from '../../tests/helpers/repo-git.ts'
import { withRun } from '../lib/proc.ts'
import { ReviewGitHub } from '../../tests/fixtures/review-memory.ts'

const [C1, C2] = ['a', 'b'].map((ch) => ch.repeat(40))
const OTHER_SETTING = { ...BOT_SETTING, login: 'other-bot[bot]' }
const QUOTA = 'You have reached your Codex usage limits for code reviews. You can see your limits in the Codex usage dashboard.'

type Comment = { id: string; author: { __typename: string; login: string }; createdAt: string; body: string }

function pullRequest(head: string, comments: Comment[], timeline: unknown[], threads: unknown[] = []) {
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } })
  return {
    headRefOid: head,
    state: 'OPEN',
    isDraft: false,
    commits: { nodes: [C1, C2].map((oid) => ({ commit: { oid } })) },
    comments: page(comments),
    reviews: page([]),
    reviewThreads: page(threads),
    timelineItems: { nodes: timeline, pageInfo: { hasPreviousPage: false } },
  }
}

async function readiness(t: TestContext, bots: unknown[], comments: Comment[], timeline: unknown[], threads: unknown[] = []) {
  const repo = tempDir('review-bot-quota-', t)
  mkdirSync(join(repo, '.git'))
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ queue: { auto_review: { trusted_bots: bots } } }))
  const fake = new ReviewGitHub()
    .allow('coordinator', 'admin')
    .showPr(12, { headRefOid: C2, url: 'https://github.test/o/r/pull/12' })
    .showReviews(12, pullRequest(C2, comments, timeline, threads))
  const git = repoGit(() => ({ code: 1, stdout: '', stderr: 'unexpected call', timedOut: false }))
  const run = fake.run.bind(fake)
  fake.run = (action) => withRun(git, () => run(action))
  const previous = process.env.ORCH_DIR
  process.env.ORCH_DIR = join(repo, '.orch')
  t.after(() => {
    if (previous === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = previous
  })
  return fake.run(() =>
    checkReadiness(
      { repo, number: 12, head: C2, base: 'main', branch: 'fix/example', host: 'github.test', slug: 'o/r', draft: false },
      { scope: 'light', only: ['review'], requireQuotaConfirmation: true },
      { known: { reviewRollup: { ok: true, value: [], head: C2 } } },
    ),
  )
}

// 봇은 아직 어느 커밋도 리뷰하지 못했고, 지금 HEAD(C2) 뒤에 한도 댓글만 남겼다
const timeline = [
  { __typename: 'PullRequestCommit', commit: { oid: C1 } },
  { __typename: 'PullRequestCommit', commit: { oid: C2 } },
  { __typename: 'IssueComment', id: 'q' },
]
const quota = { id: 'q', author: BOT, createdAt: '2026-01-02T00:00:00Z', body: QUOTA }

describe('리뷰 봇 한도 댓글', { concurrency: 1 }, () => {
  test('믿는 봇 하나가 지금 HEAD 뒤에 한도 댓글만 남기면 영수증 없음으로 막지 않고 코디네이터 확인을 기다린다', async (t) => {
    const result = await readiness(t, [BOT_SETTING], [quota], timeline)
    assert.deepEqual(
      result.reasons.map((reason) => reason.code),
      ['review-quota-unconfirmed'],
    )
    assert.ok(result.notes.includes('자동 리뷰 한도, 코디네이터 리뷰로 대신: 봇 chatgpt-codex-connector'))
  })

  test('한도 봇 자신의 거절 이유는 지우지 않고 코디네이터가 diff 와 함께 볼 알림으로 남긴다', async (t) => {
    // 봇이 앞서 남긴 줄 댓글 스레드가 풀리지 않은 채 한도로 끝났다
    const thread = { id: 't', isResolved: false, comments: { nodes: [{ id: 'tc', author: BOT, createdAt: '2026-01-01T00:00:00Z', body: 'P2 지적' }] } }
    const result = await readiness(t, [BOT_SETTING], [quota], timeline, [thread])
    assert.ok(result.notes.some((note) => note.startsWith('리뷰 봇 한도 전 판정(코디네이터가 diff 와 함께 확인): ') && note.includes('미해결 줄 댓글 스레드')))
    assert.ok(result.notes.includes('자동 리뷰 한도, 코디네이터 리뷰로 대신: 봇 chatgpt-codex-connector'))
  })

  test('한도 댓글 뒤에 그 봇을 리뷰어로 다시 지정했으면 한도로 보지 않고 그 리뷰를 기다린다', async (t) => {
    const assigned = [...timeline, { __typename: 'ReviewRequestedEvent', requestedReviewer: { __typename: 'Bot', login: BOT.login } }]
    const result = await readiness(t, [BOT_SETTING], [quota], assigned)
    assert.deepEqual(
      result.reasons.map((reason) => reason.code),
      ['review-wait'],
    )
    assert.ok(result.reasons[0].text.includes('리뷰 결과를 기다린다'))
    assert.ok(!result.notes.some((note) => note.includes('코디네이터 리뷰로 대신')))
  })

  test('한도가 아닌 다른 믿는 봇이 지금 HEAD 를 리뷰하지 않았으면 한 봇의 한도로 덮지 않고 영수증 없음으로 막는다', async (t) => {
    // 다른 봇은 한도가 아니고 아직 리뷰를 남기지 않았다. 그 봇의 대기를 한 봇의 한도로 덮지 않는다
    const result = await readiness(t, [BOT_SETTING, OTHER_SETTING], [quota], timeline)
    assert.deepEqual(
      result.reasons.map((reason) => reason.code),
      ['review-missing'],
    )
    assert.ok(!result.notes.some((note) => note.includes('리뷰 봇 한도') || note.includes('코디네이터 리뷰로 대신')))
  })
})
