import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { BOT, BOT_SETTING, REVIEWED_AT, receipt } from '../../tests/fixtures/codex-review.ts'
import { FAKE_GIT } from '../../tests/fixtures/queue-fake-git.ts'
import { gateIn } from '../../tests/helpers/queue-world.ts'

// 머지 전 검사를 메모리 모델과 가짜 git 으로 테스트 프로세스 안에서 돌린다(tests/helpers/queue-world.ts)
const BEFORE = 'b'.repeat(40)
const HEAD = 'a'.repeat(40)

function gate(t: TestContext, level: number, fixed: boolean, reviewedHead = BEFORE, requested = false, files?: string[]) {
  const tmp = mkdtempSync(join(tmpdir(), 'fb-rereview-rule-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(join(tmp, '.orch'))
  const bot = { ...BOT_SETTING, request_comment: '@codex review' }
  writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify({ queue: { auto_review: { trusted_bots: [bot] } } }))
  const comments = [receipt(reviewedHead)]
  if (requested)
    comments.push({
      author: { __typename: 'User', login: 'review-requester' },
      createdAt: REVIEWED_AT,
      body: `@codex review\n\n<!-- orch-bot-review-request:${HEAD} -->`,
    })
  const stateFile = join(tmp, 'state.json')
  writeFileSync(
    stateFile,
    JSON.stringify({
      '1': {
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        headRefName: 'feat',
        baseRefName: 'main',
        headRefOid: HEAD,
        url: 'https://git.example.com/owner/repo/pull/1',
        isCrossRepository: false,
        statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
        bot_review: {
          comments,
          commits: [BEFORE, HEAD],
          ...(files ? { files } : {}),
          reviewThreads: [
            {
              isResolved: true,
              comments: {
                nodes: [
                  {
                    author: BOT,
                    createdAt: REVIEWED_AT,
                    body: `![P${level} Badge] 지적`,
                    originalCommit: { oid: fixed ? BEFORE : HEAD },
                  },
                ],
              },
            },
          ],
        },
      },
    }),
  )
  const log = join(tmp, 'log.txt')
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_STATE: stateFile, FAKE_LOG: log, FAKE_REMOTE_HEAD: HEAD, MERGE_QUEUE_FAKE_GIT: '1', MERGE_QUEUE_SLEEP_SCALE: '0' }
  delete env.ORCH_DIR
  return gateIn(['--repo', tmp, '--threads-cmd', 'echo 0', '--wait', '--review-timeout', '1', '--max-wait', '180', '1'], env, { git: FAKE_GIT })
}

for (const level of [0, 1]) {
  test(`P${level} 지적을 고친 HEAD 에 영수증이 없으면 재리뷰를 요청하고 재리뷰 대기로 알린다`, async (t) => {
    const result = await gate(t, level, true)
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.match(result.stdout, /^GATE-PENDING 1\n {2}고친 커밋의 봇 재리뷰를 1분 기다렸지만 끝나지 않았다/m)
  })
}

test('P2 지적만 고친 HEAD 는 재리뷰를 요청하지 않고 앞 HEAD 의 리뷰로 통과한다', async (t) => {
  const result = await gate(t, 2, true)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-OK 1$/m)
  assert.doesNotMatch(result.stdout, /BOT-REVIEW-REQUEST/)
})

test('문서만 바꾼 PR 도 첫 리뷰의 P1 지적을 고친 HEAD 는 재리뷰를 기다린다(사용자 결정 2026-12-15)', async (t) => {
  const result = await gate(t, 1, true, BEFORE, false, ['README.md', 'docs/guide.md'])
  assert.equal(result.code, 3, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-PENDING 1\n {2}고친 커밋의 봇 재리뷰를 1분 기다렸지만 끝나지 않았다/m)
})

test('문서만 바꾼 PR 에서 P1 을 고친 HEAD 의 재리뷰 영수증이 오면 통과한다', async (t) => {
  const result = await gate(t, 1, true, HEAD, false, ['README.md', 'docs/guide.md'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-OK 1$/m)
})

test('문서만 바꾼 PR 에서 P2 지적만 고친 HEAD 는 재리뷰 없이 앞 HEAD 의 리뷰로 통과한다', async (t) => {
  const result = await gate(t, 2, true, BEFORE, false, ['README.md', 'docs/guide.md'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-OK 1$/m)
  assert.doesNotMatch(result.stdout, /BOT-REVIEW-REQUEST/)
})

test('Markdown 이 아닌 파일이 하나라도 있으면 문서만 바꾼 PR 이 아니라 P1 을 고친 HEAD 의 재리뷰를 기다린다', async (t) => {
  const result = await gate(t, 1, true, BEFORE, false, ['README.md', 'scripts/run.ts'])
  assert.equal(result.code, 3, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-PENDING 1\n {2}고친 커밋의 봇 재리뷰를 1분 기다렸지만 끝나지 않았다/m)
})

test('같은 HEAD 에 재리뷰를 요청한 뒤에도 영수증이 올 때까지 기다린다', async (t) => {
  const result = await gate(t, 1, true, BEFORE, true)
  assert.equal(result.code, 3, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-PENDING 1\n {2}고친 커밋의 봇 재리뷰를 1분 기다렸지만 끝나지 않았다/m)
})

test('P1 을 고친 HEAD 의 재리뷰 영수증이 오면 통과한다', async (t) => {
  const result = await gate(t, 1, true, HEAD)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-OK 1$/m)
})

test('P3 만 고쳤으면 앞 HEAD 의 리뷰로 통과한다', async (t) => {
  const result = await gate(t, 3, true)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-OK 1$/m)
})

test('현재 HEAD 에 P1 지적이 남았으면 실패한다', async (t) => {
  const result = await gate(t, 1, false, HEAD)
  assert.equal(result.code, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /^GATE-FAIL 1$/m)
})
