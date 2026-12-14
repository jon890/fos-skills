// 상주 루프와 정리, 보드 동기화, 진단의 고정 입력 사례. 같은 프로세스 갈래(golden-inproc.ts)로 돌아 gh() 호출 차례를 함께 남긴다.
// 사례마다 GitHub 포트 PR3 가 옮기는 gh 호출 경로를 하나 이상 지난다(docs/features/github-port/design.md 의 "PR3").
// 루프 사례는 golden-run.ts 의 loop/* 사례(실행 파일 갈래)와 같은 입력에 inproc 를 붙이고 경로를 더 지나게 규칙을 넓혔다.
import type { Input } from './golden-run.ts'
import type { GoldenRule } from './golden-inproc.ts'

const json = (value: unknown) => JSON.stringify(value) + '\n'
const envelope = (result: unknown) => JSON.stringify({ ok: true, result }) + '\n'
const HEAD = 'a'.repeat(40)
const MERGE = 'd'.repeat(40)
const URL = 'https://github.example/o/r/pull/1'
const registration = json({ run: 'r', specs_dir: null, registered_at: '2026-01-01T00:00:00Z' })
const pr = { number: 1, state: 'OPEN', title: 'example', headRefName: 'feat', baseRefName: 'main', headRefOid: HEAD, isCrossRepository: false, isDraft: false, author: { login: 'me' }, url: URL, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', updatedAt: '2026-01-01T00:00:00Z', statusCheckRollup: [{ name: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:00:00Z' }] }
const worker = { taskId: 't', dispatchId: 'd', dispatchStatus: 'running', workerState: 'running', terminalState: 'active', agentTerminalHandle: 'term_worker', resource: { worktreeId: 'repo::<TMP>/worktree', ownershipState: 'owned' }, projection: { liveness: { verdict: 'exited' } } }

const loopOrca: GoldenRule[] = [
  { args: ['worker-list'], stdout: envelope({ workers: [worker], page: {}, scope: { source: 'all' } }) },
  { args: ['task-list'], stdout: envelope({ tasks: [] }) },
  { args: ['check'], stdout: envelope({ messages: [] }) },
  { args: ['terminal', 'read'], stdout: envelope({ lines: [] }) },
  { stdout: envelope({ messages: [], workers: [], runs: [], message: { id: 'notice' }, page: {}, scope: { source: 'all' } }) },
]
const loopGit: GoldenRule[] = [
  { args: ['--git-common-dir'], code: 128 },
  { args: ['worktree', 'list'], stdout: 'worktree <TMP>/repo\nHEAD abc\nbranch refs/heads/main\n\nworktree <TMP>/worktree\nHEAD abc\nbranch refs/heads/feat\n\n' },
  { args: ['remote', 'get-url', 'origin'], stdout: 'https://github.example/o/r.git\n' },
  { args: ['fetch'], code: 0 },
  { args: ['rev-parse', '--verify'], stdout: `${HEAD}\n` },
  { args: ['cat-file'], code: 0 },
  { args: ['merge-tree'], code: 1, stdout: `${'a'.repeat(40)}\nsrc/conflict.ts\n` },
  { code: 1 },
]

export function loop(gh: GoldenRule[], files: Record<string, string> = {}): Input {
  return {
    script: 'loop/orch-loop.ts', args: ['--repo', '<TMP>/repo', '--run', 'r', '--tick', '--tick-number', '1'],
    files: { 'repo/.orch/config.json': json({ pipeline: { authors: ['me'] } }), 'repo/.orch/state/loop-runs/r.json': registration, ...files },
    rules: { orca: loopOrca, gh, git: loopGit }, inproc: true,
  }
}

const cleanupGit: GoldenRule[] = [
  { args: ['--git-common-dir'], stdout: '<TMP>/repo/.git\n' },
  { args: ['worktree', 'list'], stdout: 'worktree <TMP>/repo\nHEAD abc\nbranch refs/heads/main\n\nworktree <TMP>/worktree\nHEAD abc\nbranch refs/heads/feat\n\n' },
  { args: ['rev-parse'], stdout: 'abc\n' }, { args: ['show-ref'], stdout: 'abc refs/remotes/origin/main\n' }, { stdout: '' },
]
const cleanupOrca: GoldenRule[] = [
  { args: ['run-list'], stdout: envelope({ runs: [{ id: 'r' }], nextCursor: null }) },
  { args: ['worker-list', '--run'], stdout: envelope({ workers: [], scope: { source: 'flag' }, page: {} }) },
  { args: ['worker-list'], stdout: envelope({ workers: [], scope: { source: 'all' }, page: {} }) },
  { stdout: envelope({ terminals: [], messages: [], runs: [], tasks: [], page: {} }) },
]

function cleanup(gh: GoldenRule[], apply = false): Input {
  return {
    script: 'cleanup/cleanup-sweep.ts', args: ['--repo', '<TMP>/repo', '--run', 'r', '--base', 'main', '--trash', '<TMP>/trash', ...(apply ? ['--apply'] : [])],
    files: { 'repo/.git/HEAD': 'ref: refs/heads/main\n' },
    rules: { git: cleanupGit, orca: cleanupOrca, gh, lsof: [{ code: 1 }], ps: [{ stdout: '' }], docker: [{ code: 1 }] }, inproc: true,
  }
}

// 보드 동기화 한 번. 항목의 PR 상태와 초안 여부, 배포 대상이면 머지 커밋과 배포 실행 목록, 마지막 PR 판정 조회를 지난다
function boardSync(gh: GoldenRule[], items: unknown[], config: unknown = {}): Input {
  return {
    script: 'board/board-sync.ts', args: ['--board', '<TMP>/repo/.omc/board.json', '--repo', '<TMP>/repo'],
    files: { 'repo/.omc/board.json': json({ items }), 'repo/.orch/config.json': json(config) },
    rules: { gh, orca: [{ stdout: envelope({ workers: [], messages: [], page: {}, scope: { source: 'all' } }) }], git: [{ args: ['--git-common-dir'], code: 128 }, { code: 0 }] }, inproc: true,
  }
}

export function loopCases(): Record<string, Input> {
  return {
    // 내 PR 이 체크 실패와 충돌이다. 열린 PR 목록, 규칙, 머지 보류 본문, base 의 workflow 실패 조회를 지난다
    'loop-port/ci-conflict': loop([
      { args: ['pr', 'list', '--base'], stdout: '[]\n' },
      { args: ['pr', 'list'], stdout: json([{ ...pr, mergeable: 'CONFLICTING', statusCheckRollup: [{ name: 'Tests', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.example/o/r/actions/runs/5/job/6' }] }]) },
      { args: ['api', 'user'], stdout: 'me\n' },
      { args: ['repos/o/r/rules/branches/main'], stdout: '["Tests"]\n' },
      { args: ['repos/o/r/actions/runs/5'], stdout: json({ workflow_id: 9 }) },
      { args: ['repos/o/r/actions/workflows/9/runs?branch=main&event=push&status=completed&per_page=1'], stdout: json({ workflow_runs: [{ status: 'completed', conclusion: 'success', updated_at: '2026-11-09T23:00:00Z' }] }) },
      { args: ['--json', 'body,headRefOid'], stdout: json({ body: '', headRefOid: HEAD }) },
      { args: ['api'], stdout: '[]\n' },
      { stdout: json({ ...pr, commits: [], files: [] }) },
    ]),
    // 첫 gh 호출이 연결 실패다. 같은 틱의 남은 gh 호출은 실행 없이 건너뛴다
    'loop-port/offline': loop([{ code: 1, stderr: 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n' }]),
    // 머지된 내 PR 의 워크트리. 저장소 주소, 묶음 head 조회, 열린 PR 목록을 지난다
    'cleanup-port/merged-worktree': cleanup([
      { args: ['repo', 'view'], stdout: json({ url: 'https://github.example/o/r' }) },
      { args: ['api', 'graphql'], stdout: json({ data: { repository: { h0: { nodes: [{ ...pr, state: 'MERGED' }] } } } }) },
      { args: ['--head'], stdout: json([{ ...pr, state: 'MERGED' }]) },
      { args: ['--json', 'commits'], stdout: json({ commits: [{ oid: 'abc' }] }) },
      { stdout: '[]\n' },
    ]),
    // 묶음 조회가 실패하고 이름별 조회가 시간 초과다. 그 워크트리는 남는다
    'cleanup-port/view-timeout': cleanup([
      { args: ['repo', 'view'], stdout: json({ url: 'https://github.example/o/r' }) },
      { args: ['api', 'graphql'], code: 1, stderr: 'HTTP 502\n' },
      { args: ['--head'], code: 124, timedOut: true },
      { stdout: '[]\n' },
    ]),
    // 항목의 PR 이 머지됐다. 상태 조회 뒤 그 항목을 끝낸다
    'board-sync/merged': boardSync([
      { args: ['--json', 'state,isDraft'], stdout: json({ state: 'MERGED', isDraft: false }) },
      { args: ['--json', 'title,headRefName,headRefOid'], stdout: json({ title: 'example', headRefName: 'feat', headRefOid: HEAD }) },
      { args: ['--json', 'mergeCommit', '--jq', '.mergeCommit.oid'], stdout: `${MERGE}\n` },
      { args: ['run', 'list'], stdout: json([]) },
      { stdout: '[]\n' },
    ], [{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현 #7'] }]),
    // PR 상태 조회가 실패하면 고치지 않는다
    'board-sync/view-fails': boardSync([{ code: 1, stderr: 'HTTP 502\n' }], [{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현 #7'] }]),
    // 마지막 PR 판정 규칙이 있다. 머지한 PR 의 제목과 브랜치, 같은 업무의 열린 PR 과 머지된 PR 을 읽는다
    'board-sync/last-pr': boardSync([
      { args: ['--json', 'state,isDraft'], stdout: json({ state: 'MERGED', isDraft: false }) },
      { args: ['--json', 'title,headRefName,headRefOid'], stdout: json({ title: 'TASK-1 example', headRefName: 'feat', headRefOid: HEAD }) },
      { args: ['--state', 'open'], stdout: json([{ number: 8, title: 'TASK-1 next', headRefName: 'feat-2' }]) },
      { stdout: '[]\n' },
    ], [{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현 #7'] }], { finish: { task_pattern: '(TASK-\\d+)' } }),
  }
}
