// 머지 큐의 동작과 그 둘레 명령(마무리, 리뷰 요청, 스펙 리뷰)의 고정 입력 사례. 같은 프로세스 갈래(golden-inproc.ts)로 돌아 gh() 호출 차례를 함께 남긴다.
// 사례마다 GitHub 포트 PR2 가 옮기는 gh 호출 경로를 하나 이상 지난다(docs/features/github-port/design.md 의 "PR2").
// 규칙은 상태를 바꾸지 않는다. 머지 뒤 상태 조회는 `--json state` 한 칸 조회에만 맞는 규칙으로 MERGED 를 준다.
import type { Input } from './golden-run.ts'
import type { GoldenRule } from './golden-inproc.ts'
import { ENV, ghRules, gitRules, HEAD } from './golden-gate-cases.ts'

const json = (value: unknown) => JSON.stringify(value) + '\n'
const envelope = (result: unknown) => JSON.stringify({ ok: true, result }) + '\n'
const URL = 'https://github.example/o/r/pull/1'
const orca: GoldenRule[] = [{ stdout: envelope({ message: { id: 'notice' } }) }]
const queueGit: GoldenRule[] = [
  { args: ['ls-remote'], stdout: `${'c'.repeat(40)}\trefs/heads/main\n` },
  ...gitRules,
]

type QueueOver = { before?: GoldenRule[]; extra?: GoldenRule[]; args?: string[] }

// 머지 큐 하나. 머지 결과와 머지 뒤 조회를 before 로 바꾼다
function queue(over: QueueOver = {}): Input {
  const merged: GoldenRule[] = [
    { args: ['pr', 'merge'], stdout: 'merged\n' },
    { args: ['--json', 'state', '--jq', '.state'], stdout: 'OPEN\n', times: 1 },
    { args: ['--json', 'state', '--jq', '.state'], stdout: 'MERGED\n' },
    { args: ['--json', 'headRefOid', '--jq', '.headRefOid'], stdout: `${HEAD}\n` },
    { args: ['--json', 'headRefName', '--jq', '.headRefName'], stdout: 'feat\n' },
    { args: ['--json', 'baseRefName', '--jq', '.baseRefName'], stdout: 'main\n' },
    { args: ['--json', 'mergeCommit', '--jq', '.mergeCommit.oid // ""'], stdout: `${'d'.repeat(40)}\n` },
  ]
  return {
    script: 'queue/merge_queue.ts', args: ['--repo', '<TMP>/repo', '--threads-cmd', 'echo 0', ...(over.args ?? []), '1'],
    files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n' },
    rules: { gh: ghRules({ before: [...(over.before ?? []), ...merged], extra: over.extra }), git: queueGit, orca }, inproc: true, env: ENV,
  }
}

const BOT = { login: 'bot[bot]', request_comment: '@bot review', receipt_marker: '<!-- r -->', reviewed_commit: '^commit ([0-9a-f]{7,40})$' }
const viewRule = (fields: string, stdout: string): GoldenRule => ({ args: ['pr', 'view', '--json', fields], stdout })

export function queueCases(): Record<string, Input> {
  return {
    'queue-port/merge': queue({ args: ['--keep-branch'] }),
    // gh 가 HEAD 불일치로 머지를 거절한다. 상태는 OPEN 그대로라 머지 실패로 멈춘다
    'queue-port/head-mismatch': queue({
      args: ['--keep-branch'],
      before: [
        { args: ['pr', 'merge'], code: 1, stderr: 'GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n' },
        { args: ['--json', 'state', '--jq', '.state'], stdout: 'OPEN\n' },
      ],
    }),
    // 머지한 브랜치를 base 로 둔 내 PR 이 있고 그 base 를 옮기지 못해 원격 브랜치를 남긴다
    'queue-port/retarget-fails': queue({
      before: [
        { args: ['pr', 'list', '--base', 'feat'], stdout: json([{ number: 2, author: { login: 'me' }, url: 'https://github.example/o/r/pull/2' }]) },
        { args: ['pr', 'edit', '2'], code: 1, stderr: 'HTTP 422: Validation Failed\n' },
        { args: ['api', 'user'], stdout: 'me\n' },
      ],
    }),
    // base 최신을 요구하면 base 와 HEAD 를 비교한다. 뒤처지지 않아 그대로 머지한다
    'queue-port/behind': queue({
      args: ['--keep-branch', '--require-up-to-date'],
      before: [{ args: [`repos/o/r/compare/main...${HEAD}`], stdout: '0\n' }],
    }),
    // 체크가 실패해 머지하지 않고 멈춘다(옛 실행 파일 갈래의 queue/ci-failure 를 옮겼다)
    'queue-port/ci-failure': queue({
      args: ['--keep-branch'],
      before: [{ args: ['--json', 'statusCheckRollup,headRefOid'], stdout: json({ statusCheckRollup: [{ name: 'Tests', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-01-01T00:00:00Z' }], headRefOid: HEAD }) }],
    }),
    // base 와 충돌해 머지하지 않고 멈춘다(옛 queue/conflict 를 옮겼다)
    'queue-port/conflict': queue({
      args: ['--keep-branch'],
      before: [
        { args: ['--json', 'state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit'], stdout: json({ state: 'OPEN', headRefOid: HEAD, headRefName: 'feat', baseRefName: 'main', mergeable: 'CONFLICTING', mergeCommit: null }) },
        { args: ['--json', 'mergeable'], stdout: 'CONFLICTING\n' },
      ],
    }),
    // 머지된 PR 을 읽어 마무리한다
    'finish/merged': {
      script: 'queue/finish-pr.ts', args: ['1', '--repo', '<TMP>/repo', '--worker-done-timeout', '0', '--merge-timeout', '1', '--poll-interval', '1'],
      files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n' },
      rules: {
        gh: [
          viewRule('state,mergeCommit,headRefName,title,number,headRefOid,author,isDraft,url,baseRefName,body', json({ state: 'MERGED', mergeCommit: { oid: 'd'.repeat(40) }, headRefName: 'feat', title: 'example', number: 1, headRefOid: HEAD, author: { login: 'me' }, isDraft: false, url: URL, baseRefName: 'main', body: '' })),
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
