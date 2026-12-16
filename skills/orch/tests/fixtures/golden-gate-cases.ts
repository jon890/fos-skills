// 머지 전 검사(queue/gate.ts)의 고정 입력 사례. 같은 프로세스 갈래(golden-inproc.ts)로 돌아 gh() 호출 차례를 함께 남긴다.
// 사례마다 이 PR 이 포트로 옮기는 gh 호출 경로를 하나 이상 지난다(docs/features/github-port/design.md 의 "PR1").
import type { Input } from './golden-run.ts'
import type { GoldenRule } from './golden-inproc.ts'

const json = (value: unknown) => JSON.stringify(value) + '\n'
export const HEAD = 'a'.repeat(40)
const URL = 'https://github.example/o/r/pull/1'
const SUCCESS = [{ __typename: 'CheckRun', name: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:00:00Z', detailsUrl: 'https://github.example/o/r/actions/runs/10/job/20' }]
const BODY = '## 검증\n- 통과\n'

type Over = { rollup?: unknown[]; body?: string; files?: string[]; extra?: GoldenRule[]; before?: GoldenRule[] }

// 기본 PR 하나의 gh 응답. 규칙은 위에서부터 고르므로 사례별 규칙(before)을 앞에 둔다
export function ghRules(over: Over = {}): GoldenRule[] {
  const rollup = over.rollup ?? SUCCESS
  const files = over.files ?? ['src/a.ts']
  return [
    ...(over.before ?? []),
    { args: ['--json', 'state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit'], stdout: json({ state: 'OPEN', headRefOid: HEAD, headRefName: 'feat', baseRefName: 'main', mergeable: 'MERGEABLE', mergeCommit: null }) },
    { args: ['--json', 'isCrossRepository'], stdout: 'false\n' },
    { args: ['--json', 'url'], stdout: `${URL}\n` },
    { args: ['--json', 'title,author,isDraft'], stdout: json({ title: 'example', author: 'me', isDraft: false }) },
    { args: ['--json', 'statusCheckRollup,headRefOid'], stdout: json({ statusCheckRollup: rollup, headRefOid: HEAD }) },
    { args: ['--json', 'mergeable'], stdout: 'MERGEABLE\n' },
    { args: ['--json', 'body,headRefOid'], stdout: json({ body: over.body ?? BODY, headRefOid: HEAD }) },
    { args: ['--json', 'body'], stdout: `${over.body ?? BODY}\n` },
    { args: ['--json', 'createdAt'], stdout: '2026-01-01T00:00:00Z\n' },
    { args: ['--json', 'files,headRefOid'], stdout: json({ files: files.map((path) => ({ path, additions: 1, deletions: 0 })), headRefOid: HEAD }) },
    { args: ['repos/o/r/pulls/1/files?per_page=100'], stdout: files.map((filename) => JSON.stringify({ filename, previous_filename: null, status: 'modified' })).join('\n') + '\n' },
    { args: ['repos/o/r/rules/branches/main'], stdout: '["Tests"]\n' },
    ...(over.extra ?? []),
    { code: 1, stderr: 'golden: 규칙에 없는 gh 호출\n' },
  ]
}

export const gitRules: GoldenRule[] = [
  { args: ['--is-inside-work-tree'], stdout: 'true\n' },
  { args: ['--git-common-dir'], code: 128 },
  { args: ['remote', 'get-url', 'origin'], stdout: 'https://github.example/o/r.git\n' },
  { args: ['worktree', 'list'], stdout: 'worktree <TMP>/repo\nHEAD abc\nbranch refs/heads/main\n\n' },
  { args: ['rev-parse', '--verify'], stdout: `${HEAD}\n` },
  { code: 0 },
]

export const ENV = { MERGE_QUEUE_SLEEP_SCALE: '0', MERGE_QUEUE_GH_RETRIES: '2', MERGE_QUEUE_GH_RETRY_SECONDS: '0' }

function gate(over: Over = {}, extraArgs: string[] = [], files: Record<string, string> = {}): Input {
  return {
    script: 'queue/gate.ts', args: ['1', '--repo', '<TMP>/repo', '--threads-cmd', 'echo 0', ...extraArgs],
    files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n', ...files },
    rules: { gh: ghRules(over), git: gitRules }, inproc: true, env: ENV,
  }
}

const OLD = 'b'.repeat(40)
const page = (over: Record<string, unknown>) => json({ data: { repository: { pullRequest: {
  state: 'OPEN', isDraft: false, headRefOid: HEAD, headRefName: 'feat', author: { __typename: 'User', login: 'me' },
  commits: { nodes: [{ commit: { oid: HEAD } }] },
  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  timelineItems: { nodes: [{ __typename: 'PullRequestCommit', commit: { oid: HEAD } }], pageInfo: { hasPreviousPage: false, startCursor: null } },
  ...over,
} } } })
const MARKER = '<!-- codex-review-receipt:v1 -->'
const BOT_SETTING = { login: 'chatgpt-codex-connector[bot]', receipt_marker: MARKER, reviewed_commit: '^\\*\\*Reviewed commit:\\*\\* `([0-9a-fA-F]{7,40})`[ \\t]*\\r?$' }
const receipt = { author: { __typename: 'Bot', login: 'chatgpt-codex-connector' }, createdAt: '2026-01-01T00:02:00Z', body: `${MARKER}\n\nCodex Review: 좋다\n\n**Reviewed commit:** \`${HEAD.slice(0, 10)}\`` }
const REVIEW_FAILED = { __typename: 'CheckRun', name: 'claude-review', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.example/o/r/actions/runs/30/job/40' }
const REVIEW_STATUS = { __typename: 'StatusContext', context: 'claude-review', state: 'FAILURE', targetUrl: 'https://github.example/o/r/actions/runs/31' }
const QUOTA = 'Error: You have hit your usage limit reached. resets Jan 1, 5pm (UTC)'
const reviewConfig = (review: Record<string, unknown>) => ({ 'repo/.orch/config.json': json({ queue: { auto_review: review } }) })

export function gateCases(): Record<string, Input> {
  const many = Array.from({ length: 100 }, (_, i) => i === 0 ? 'db/migration/V2__add.sql' : `src/f${i}.ts`)
  return {
    'gate/ok': gate(),
    // Draft 에 현재 HEAD 의 봇 영수증이 없으면 게이트는 보류를 알리고 통과한다
    'gate/draft-review-hold': gate({
      before: [
        { args: ['--json', 'title,author,isDraft'], stdout: json({ title: 'example', author: 'me', isDraft: true }) },
        { args: ['graphql'], stdout: page({ isDraft: true }) },
      ],
    }, ['--wait'], reviewConfig({ trusted_bots: [BOT_SETTING] })),
    // 상태 조회가 서버 오류로 실패해 재시도 끝에 조회 실패로 끝난다
    'gate/view-fails': gate({ before: [{ args: ['--json', 'state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit'], code: 1, stderr: 'HTTP 502: Bad Gateway\n' }] }),
    // 상태 조회가 시간 초과로 끝난다. 머지 전 검사는 연결 실패로 보고 GATE-PENDING 이다
    'gate/timeout': gate({ before: [{ args: ['--json', 'state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit'], code: 124, timedOut: true }] }),
    // 본문 단독 조회만 시간 초과로 끝난다. 머지 보류 확인 실패 이유가 나온다
    'gate/hold-timeout': gate({ before: [{ args: ['--json', 'body'], code: 124, timedOut: true, stderr: 'HTTP 504\n' }] }),
    'gate/rules-fail': gate({ before: [{ args: ['repos/o/r/rules/branches/main'], code: 1, stderr: 'HTTP 500: boom\n' }] }),
    'gate/rules-plan-limited': gate({ before: [{ args: ['repos/o/r/rules/branches/main'], code: 1, stderr: 'HTTP 403: Upgrade to GitHub Pro or make this repository public to enable this feature.\n' }] }),
    // 취소된 체크가 같은 워크플로의 새 실행에 밀렸는지 실행 목록으로 본다
    'gate/cancelled': gate({
      rollup: [{ ...SUCCESS[0], conclusion: 'CANCELLED', detailsUrl: 'https://github.example/o/r/actions/runs/10/job/20' }, { ...SUCCESS[0], detailsUrl: 'https://github.example/o/r/actions/runs/11/job/21' }],
      extra: [{ args: [`repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100`], stdout: json({ workflow_runs: [{ id: 10, workflow_id: 5, status: 'completed', conclusion: 'cancelled' }, { id: 11, workflow_id: 5, status: 'completed', conclusion: 'success' }] }) }],
    }),
    // --wait 로 취소된 필수 체크를 한 번 다시 돌린다(run, job 조회와 rerun-failed-jobs)
    'gate/cancelled-rerun': gate({
      rollup: [{ ...SUCCESS[0], conclusion: 'CANCELLED', detailsUrl: 'https://github.example/o/r/actions/runs/10/job/20' }],
      extra: [
        { args: [`repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100`], stdout: json({ workflow_runs: [{ id: 10, workflow_id: 5, status: 'completed', conclusion: 'cancelled' }] }) },
        { args: ['repos/o/r/actions/runs/10/rerun-failed-jobs'], stdout: '' },
        { args: ['repos/o/r/actions/runs/10'], stdout: json({ status: 'completed', run_attempt: 1, workflow_id: 5 }) },
        { args: ['repos/o/r/actions/jobs/20'], stdout: json({ steps: [] }) },
      ],
    }, ['--wait', '--max-wait', '30']),
    // 믿는 봇 영수증을 GraphQL 두 쪽에 걸쳐 읽고, --wait 는 리뷰 워크플로 실행 목록부터 본다
    'gate/review-bot': gate({
      before: [
        { args: ['commentsAfter=c1'], stdout: page({ comments: { nodes: [receipt], pageInfo: { hasNextPage: false, endCursor: null } } }) },
        { args: ['graphql'], stdout: page({ comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'c1' } } }) },
        { args: ['repos/o/r/actions/workflows/review.yml/runs?status=queued&per_page=100&page=1'], stdout: json({ workflow_runs: [{ id: 50, status: 'queued', event: 'pull_request', head_sha: 'c'.repeat(40) }] }) },
        ...['in_progress', 'waiting', 'requested', 'pending'].map((status) => ({ args: [`repos/o/r/actions/workflows/review.yml/runs?status=${status}&per_page=100&page=1`], stdout: json({ workflow_runs: [] }) })),
      ],
    }, ['--wait', '--max-wait', '30'], reviewConfig({ trusted_bots: [BOT_SETTING], review_checks: ['claude-review'], review_workflows: { 'claude-review': 'review.yml' } })),
    // P1 지적을 고친 HEAD 에 영수증이 없어 재리뷰 요청 댓글을 단다(lib/review/review-request.ts 의 댓글 POST)
    'gate/rereview-comment': gate({
      before: [
        { args: ['graphql'], stdout: page({
          commits: { nodes: [{ commit: { oid: OLD } }, { commit: { oid: HEAD } }] },
          comments: { nodes: [{ ...receipt, body: receipt.body.replace(HEAD.slice(0, 10), OLD.slice(0, 10)) }], pageInfo: { hasNextPage: false, endCursor: null } },
          reviewThreads: { nodes: [{ id: 't1', isResolved: true, comments: { nodes: [{ id: 'c1', author: { __typename: 'Bot', login: 'chatgpt-codex-connector' }, createdAt: '2026-01-01T00:03:00Z', body: '![P1 Badge] 지적', originalCommit: { oid: OLD } }] }, replies: { nodes: [] } }], pageInfo: { hasNextPage: false, endCursor: null } },
        }) },
        { args: ['-X', 'POST', 'repos/o/r/issues/1/comments'], stdout: json({ id: 9 }) },
      ],
    }, ['--wait', '--review-timeout', '1', '--max-wait', '180'], reviewConfig({ trusted_bots: [{ ...BOT_SETTING, request_comment: '@codex review' }] })),
    // 실패한 리뷰 체크가 사용 한도로 실패했는지 체크 실행 요약, job 로그, 실행의 job 목록으로 본다
    'gate/quota': gate({
      rollup: [...SUCCESS, REVIEW_FAILED, REVIEW_STATUS],
      extra: [
        { args: [`repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100`], stdout: json({ workflow_runs: [{ id: 30, workflow_id: 6, status: 'completed', conclusion: 'failure' }] }) },
        { args: ['repos/o/r/check-runs/40'], stdout: json({ output: { title: '실패', summary: '', text: null } }) },
        { args: ['--allow-escape-sequences'], code: 1, stderr: 'unknown flag: --allow-escape-sequences\n' },
        { args: ['repos/o/r/actions/jobs/40/logs'], stdout: `2026-01-01T00:00:00Z ${QUOTA}\n` },
        { args: ['repos/o/r/actions/runs/31/jobs?per_page=100'], stdout: json({ total_count: 1, jobs: [{ name: 'claude-review', conclusion: 'failure', html_url: 'https://github.example/o/r/actions/runs/31/job/41' }] }) },
        { args: ['repos/o/r/check-runs/41'], stdout: json({ output: { title: '한도', summary: QUOTA, text: '' } }) },
      ],
    }, [], reviewConfig({ review_checks: ['claude-review'] })),
    // 지금 HEAD 에 리뷰 상태가 없어 앞 커밋의 상태에서 아직 유효한 한도를 찾는다
    'gate/quota-inherited': gate({
      extra: [
        { args: ['--json', 'commits,headRefOid'], stdout: json({ headRefOid: HEAD, commits: [{ oid: OLD }, { oid: HEAD }] }) },
        { args: [`repos/o/r/commits/${OLD}/status`], stdout: json({ statuses: [{ context: 'claude-review', state: 'failure', created_at: '2025-12-31T23:00:00Z', target_url: 'https://github.example/o/r/actions/runs/32' }] }) },
        { args: ['repos/o/r/actions/runs/32/jobs?per_page=100'], stdout: json({ total_count: 1, jobs: [{ name: 'claude-review', conclusion: 'failure', html_url: 'https://github.example/o/r/actions/runs/32/job/42' }] }) },
        { args: ['repos/o/r/check-runs/42'], stdout: json({ output: { title: '한도', summary: QUOTA, text: '' } }) },
      ],
    }, [], reviewConfig({ review_checks: ['claude-review'] })),
    // 공개 저장소의 PR 본문과 댓글 세 가지에서 비공개 낱말을 찾는다
    'gate/private-words': { ...gate({
      body: '본문에 secretword 가 있다',
      extra: [
        { args: ['repo', 'view', '--json', 'visibility'], stdout: json({ visibility: 'PUBLIC' }) },
        { args: ['repos/o/r/issues/1/comments?per_page=100'], stdout: '[7,"secretword 댓글"]\n' },
        { args: ['repos/o/r/pulls/1/reviews?per_page=100'], stdout: '' },
        { args: ['repos/o/r/pulls/1/comments?per_page=100'], code: 1, stderr: 'HTTP 500\n' },
      ],
    }, [], { 'private-words.txt': 'secretword\n' }), env: { ...ENV, ORCH_PRIVATE_WORDS: '<TMP>/private-words.txt' } },
    // 파일이 100개인 PR 은 REST 로 전체 파일 목록을 다시 읽고 base 의 마이그레이션과 비교한다
    'gate/migrations': gate({
      files: many,
      extra: [
        { args: ['repo', 'view', '--json', 'url'], stdout: json({ url: 'https://github.example/o/r' }) },
        { args: ['repos/o/r/pulls/1/files'], stdout: json(many.map((filename) => ({ filename, status: 'added' }))) },
      ],
    }, [], { 'repo/.orch/config.json': json({ migrations: { dirs: { api: 'db/migration' } } }) }),
  }
}
