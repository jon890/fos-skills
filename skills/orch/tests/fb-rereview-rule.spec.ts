import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BOT, BOT_SETTING, REVIEWED_AT, receipt } from './fixtures/codex-review.ts'
import { HAS_TOOLS, spawnDone } from './fixtures/merge-queue-fakes.ts'

const RUNNER = fileURLToPath(new URL('./fixtures/queue-gate-run.ts', import.meta.url))
const BEFORE = 'b'.repeat(40)
const HEAD = 'a'.repeat(40)

function gate(t: TestContext, level: number, fixed: boolean, reviewedHead = BEFORE, requested = false) {
  const tmp = mkdtempSync(join(tmpdir(), 'fb-rereview-rule-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(join(tmp, '.orch'))
  const bot = { ...BOT_SETTING, request_comment: '@codex review' }
  writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify({ queue: { auto_review: { trusted_bots: [bot] } } }))
  const comments = [receipt(reviewedHead)]
  if (requested) comments.push({
    author: { __typename: 'User', login: 'review-requester' }, createdAt: REVIEWED_AT,
    body: `@codex review\n\n<!-- orch-bot-review-request:${HEAD} -->`,
  })
  const stateFile = join(tmp, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ '1': {
    state: 'OPEN', mergeable: 'MERGEABLE', headRefName: 'feat', baseRefName: 'main', headRefOid: HEAD,
    url: 'https://git.example.com/owner/repo/pull/1', isCrossRepository: false,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    bot_review: {
      comments, commits: [BEFORE, HEAD],
      reviewThreads: [{ isResolved: true, comments: { nodes: [{
        author: BOT, createdAt: REVIEWED_AT, body: `![P${level} Badge] 지적`, originalCommit: { oid: fixed ? BEFORE : HEAD },
      }] } }],
    },
  } }))
  const env = { ...process.env, ORCH_DIR: undefined, FAKE_STATE: stateFile, FAKE_LOG: join(tmp, 'log.txt'),
    FAKE_REMOTE_HEAD: HEAD, MERGE_QUEUE_FAKE_GIT: '1', MERGE_QUEUE_SLEEP_SCALE: '0' }
  return spawnDone([process.execPath, RUNNER, '--repo', tmp, '--threads-cmd', 'echo 0',
    '--wait', '--review-timeout', '1', '--max-wait', '180', '1'], { env })
}

for (const level of [1, 2]) {
  test(`P${level} 지적을 고친 HEAD 에 영수증이 없으면 재리뷰 대기로 알린다`, { skip: !HAS_TOOLS }, async (t) => {
    const result = await gate(t, level, true)
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.match(result.stdout, /^GATE-PENDING 1\n {2}고친 커밋의 봇 재리뷰를 1분 기다렸지만 끝나지 않았다/m)
  })
}

test('같은 HEAD 에 재리뷰를 요청한 뒤에도 영수증이 올 때까지 기다린다', { skip: !HAS_TOOLS }, async (t) => {
  const result = await gate(t, 2, true, BEFORE, true)
  assert.equal(result.code, 3, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-PENDING 1\n {2}고친 커밋의 봇 재리뷰를 1분 기다렸지만 끝나지 않았다/m)
})

test('P2 를 고친 HEAD 의 재리뷰 영수증이 오면 통과한다', { skip: !HAS_TOOLS }, async (t) => {
  const result = await gate(t, 2, true, HEAD)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-OK 1$/m)
})

test('P3 만 고쳤으면 앞 HEAD 의 리뷰로 통과한다', { skip: !HAS_TOOLS }, async (t) => {
  const result = await gate(t, 3, true)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-OK 1$/m)
})

test('현재 HEAD 에 P2 지적이 남았으면 실패한다', { skip: !HAS_TOOLS }, async (t) => {
  const result = await gate(t, 2, false, HEAD)
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-FAIL 1$/m)
})
