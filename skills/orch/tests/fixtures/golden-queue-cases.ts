// 머지 큐 둘레 명령(마무리, 리뷰 요청, 스펙 리뷰)의 고정 입력 사례. 같은 프로세스 갈래(golden-inproc.ts)로 돌아 gh() 호출 차례를 함께 남긴다.
// 머지 큐 자체의 동작은 merge-queue.spec.ts 와 queue-gate.spec.ts 가 함수 호출로 본다.
import type { Input } from './golden-run.ts'
import type { GoldenRule } from './golden-inproc.ts'
import { ENV, gitRules, HEAD } from './golden-gate-cases.ts'

const json = (value: unknown) => JSON.stringify(value) + '\n'
const envelope = (result: unknown) => JSON.stringify({ ok: true, result }) + '\n'
const URL = 'https://github.example/o/r/pull/1'
const orca: GoldenRule[] = [{ stdout: envelope({ message: { id: 'notice' } }) }]
const BOT = { login: 'bot[bot]', request_comment: '@bot review', receipt_marker: '<!-- r -->', reviewed_commit: '^commit ([0-9a-f]{7,40})$' }
const viewRule = (fields: string, stdout: string): GoldenRule => ({ args: ['pr', 'view', '--json', fields], stdout })

export function queueCases(): Record<string, Input> {
  return {
    // 머지된 PR 을 읽어 마무리한다
    'finish/merged': {
      script: 'queue/finish-pr.ts', args: ['1', '--repo', '<TMP>/repo', '--worker-done-timeout', '0', '--merge-timeout', '1', '--poll-interval', '0'],
      files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n' },
      rules: {
        gh: [
          viewRule('state,mergeCommit,headRefName,title,number,headRefOid,author,isDraft,url,baseRefName,body,isCrossRepository', json({ state: 'MERGED', mergeCommit: { oid: 'd'.repeat(40) }, headRefName: 'feat', title: 'example', number: 1, headRefOid: HEAD, author: { login: 'me' }, isDraft: false, url: URL, baseRefName: 'main', body: '' })),
          { args: ['--json', 'state', '--jq', '.state'], stdout: 'MERGED\n' },
          { stdout: '[]\n' },
        ],
        git: gitRules, orca,
      },
      inproc: true, env: ENV,
    },
    // 리뷰 요청 명령의 PR 조회가 실패한다. ghJson 의 실패 글이 그대로 나온다
    'review-request/view-fails': {
      script: 'queue/review-request.ts', args: ['1', '--repo', '<TMP>/repo'],
      files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n', 'repo/.orch/config.json': json({ queue: { auto_review: { trusted_bots: [BOT] } } }) },
      rules: { gh: [{ args: ['pr', 'view'], code: 1, stderr: 'HTTP 502: Bad Gateway\n' }], git: gitRules }, inproc: true, env: ENV,
    },
    'review-request/view-timeout': {
      script: 'queue/review-request.ts', args: ['1', '--repo', '<TMP>/repo'],
      files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n', 'repo/.orch/config.json': json({ queue: { auto_review: { trusted_bots: [BOT] } } }) },
      rules: { gh: [{ args: ['pr', 'view'], code: 124, timedOut: true }], git: gitRules }, inproc: true, env: ENV,
    },
    // 스펙 리뷰 명령의 PR 조회가 실패한다
    'review-spec/view-fails': {
      script: 'spec/review-spec.ts', args: ['1', '--repo', '<TMP>/repo'],
      files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n' },
      rules: { gh: [{ args: ['pr', 'view'], code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest\n' }], git: gitRules }, inproc: true, env: ENV,
    },
  }
}
