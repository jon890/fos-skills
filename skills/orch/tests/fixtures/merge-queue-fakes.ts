// 실제 시간 대신 틱마다 상태를 바꾸는 가짜 gh 는 응답 캐시를 쓰지 않는다.
process.env.ORCH_GH_CACHE = '0'
// 사용자의 실제 비공개 낱말 목록이 있어도 머지 전 검사가 댓글 조회를 더하지 않게 빈 목록으로 떼어 놓는다(lib/private-words.ts 의 ORCH_PRIVATE_WORDS).
// 목록을 쓰는 테스트는 자기 env 에 이 값을 목록 파일 경로로 바꿔 둔다. 이 모듈을 불러오는 실행기 자식이 그 값을 덮지 않게 비었을 때만 둔다
process.env.ORCH_PRIVATE_WORDS ??= '/dev/null'

// merge-queue.spec.ts 와 merge-queue-overlap.spec.ts 가 함께 쓰는 가짜 gh, git 과 실행 helper 다. GitHub 에는 닿지 않는다.
//
// 가짜 gh 는 FAKE_STATE 의 JSON 상태로 움직이고 받은 인자를 FAKE_LOG 에 한 줄씩 적는다.
// 머지 큐가 넘기는 --jq 식을 그대로 확인하려고 진짜 jq 로 평가한다. 그래서 jq 가 없으면 두 테스트를 건너뛴다.
// 상태 키: <번호> 마다 PR 필드(state, statusCheckRollup, mergeable, url, headRefName, baseRefName, headRefOid,
//   isCrossRepository, mergeStateStatus)와 흉내 칸(appear, update_fails(true 나 stderr 문구), after_update, after_update_left(새 체크가 붙기까지의 조회 수. 기본 2), after_update_head, after_update_heads,
//   head_from(bare 저장소 경로. pr view 가 그 저장소의 headRefName 브랜치 끝을 headRefOid 로 읽고, 바뀌었으면 _behind 를 0 으로 둔다)),
//   그리고 _behind, _behind_after_update, _api_fails, _rules, _rules_error, _view_fails, _remote_head, _base_head, _ls_remote_fails.
//   쌓인 PR 칸: _based(`pr list --base` 가 내는 열린 PR 목록. `pr edit <n> --base` 가 그 PR 을 뺀다), _list_fails,
//   _edit_fails, _user(`api user` 의 login. 기본 me), _visibility(`repo view --json visibility` 의 값. 기본 PUBLIC, _visibility_fails 면 1).
//   _url(`repo view` 의 url. 기본 https://git.example.com/owner/repo). PR 의 files_rest 가 있으면 pulls/<n>/files 가 그 배열을 그대로 낸다.
//   비공개 낱말 검사가 읽는 PR 의 글(REST): issue_comments, reviews_rest, review_comments(각 {id, body} 목록. 없으면 빈 목록), comments_fail.
//   body_view_fails 면 머지 보류를 확인하는 본문 단독 조회가 실패한다.
//   취소된 체크 판정: _head_runs(실행 목록), _runs, _jobs(id 별 응답), _reruns(다시 돌린 run id), PR 의 after_rerun(다시 돌린 뒤 롤업).
//   리뷰 체크 한도 판정: _check_runs(체크 실행 id 별 응답), _job_logs(job id 별 로그 글).
// 가짜 git 은 rev-parse --verify 와 ls-remote 만 상태로 답하고 나머지는 0 으로 끝난다.
// diff --name-status 는 state._name_status 를 내고, _name_status_code 가 있으면 그 코드로 끝난다. -C 와 -c 는 명령 앞에서 건너뛴다.
// diff --name-only 는 _diff_sequence 를 차례로 내거나, 마지막 인자(<ref>@<_base_head> 를 먼저, 다음에 <ref>)로 _diff_files 에서 찾아 낸다.
//   _diff_fails 면 그 글을 stderr 에 쓰고 1 로 끝나고, _diff_moves_base 면 base 쪽 diff 마다 _base_head 를 base1, base2 ... 로 옮긴다.
//   merge-base <a> <b> 는 mb 를 낸다.
// 그 밖의 rev-parse 는 저장소 밖처럼
// 128 로 끝난다. 이벤트 실행기가 주 checkout 을 찾을 때 --repo 를 그대로 쓰게 하기 위해서다. merge-queue.spec.ts 만 쓰고,
// merge-queue-overlap.spec.ts 는 진짜 git 과 임시 저장소를 쓴다.
// 확장자 없는 실행 파일은 타입 제거 대상이 아니라 타입 문법을 쓰지 않는다. 출력은 파이프가 비동기인 macOS 에서도
// 끝나기 전에 다 나가도록 fs.writeSync 로 쓴다.

// 함수 가짜(statefulRun)는 process 의 argv, env, exit 만 제공한다.
// 가짜 호출의 cwd, input, timeoutMs 는 쓰지 않는다. 실제 명령으로 넘긴 호출은 proc 의 옵션을 따른다.
// env 는 얕게 합치므로 undefined 키도 남는다. undefined 키를 지우는 proc 의 childEnv 와 다르다.
// 함수 가짜의 본문 예외는 종료 코드 1 과 stderr 로 반환한다.

import { spawn, spawnSync } from 'node:child_process'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'

export const FAKE_GH = `const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const file = process.env.FAKE_STATE
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
const save = () => fs.writeFileSync(file, JSON.stringify(state))
const say = (text) => fs.writeSync(1, text + '\\n')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, args.join(' ') + '\\n')
const jq = (filter, data) => {
  const done = spawnSync('jq', ['-r', filter], { input: JSON.stringify(data), encoding: 'utf8' })
  if (done.stdout) fs.writeSync(1, done.stdout)
  if (done.stderr) fs.writeSync(2, done.stderr)
  process.exit(done.status ?? 1)
}
if (args[0] === 'pr' && args[1] === 'merge') {
  const pr = state[args[2]]
  const at = args.indexOf('--match-head-commit')
  if (at >= 0 && args[at + 1] === pr.headRefOid) {
    pr.state = 'MERGED'
    if (pr.merge_delay) pr.merge_pending = pr.merge_delay
    save()
    say('merged')
    process.exit(0)
  }
  say('head mismatch')
  process.exit(1)
}
if (args[0] === 'pr' && args[1] === 'list') {
  if (state._list_fails) process.exit(1)
  say(JSON.stringify(state._based ?? []))
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'edit') {
  if (state._edit_fails) process.exit(1)
  state._based = (state._based ?? []).filter((pr) => String(pr.number) !== args[2])
  save()
  process.exit(0)
}
if (args[0] === 'api' && args[1] === 'user') {
  const at = args.indexOf('--jq')
  jq(at >= 0 ? args[at + 1] : '.', { login: state._user ?? 'me' })
}
if (args[0] === 'api' && args[1] === 'graphql' && args.some((a) => a.startsWith('readThreads='))) {
  const param = (name) => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1)
  const pr = state[param('number')]
  if (!pr?.bot_review) process.exit(1)
  // bot_review.appear 는 봇 리뷰가 시간이 지나 끝나는 것을 흉내 낸다. left 번째 조회부터 set 의 칸으로 bot_review 를 덮는다
  if (pr.bot_review.appear) {
    pr.bot_review.appear.left -= 1
    if (pr.bot_review.appear.left <= 0) {
      const set = pr.bot_review.appear.set
      delete pr.bot_review.appear
      Object.assign(pr.bot_review, set)
    }
    save()
  }
  const result = { state: pr.state, isDraft: pr.isDraft ?? false, headRefOid: pr.bot_review.headRefOid ?? pr.headRefOid, ...(pr.bot_review.commits ? { commits: { nodes: pr.bot_review.commits.map((oid) => ({ commit: { oid } })) } } : {}),
    ...(pr.bot_review.reactionGroups ? { reactionGroups: pr.bot_review.reactionGroups } : {}),
    ...(pr.bot_review.author ? { author: pr.bot_review.author } : {}),
    ...(pr.bot_review.files ? { files: { totalCount: pr.bot_review.files.length, nodes: pr.bot_review.files.map((path) => ({ path })) } } : {}) }
  if (param('readTimeline') === 'true') {
    const pages = pr.bot_review.timelinePages ?? [pr.bot_review.timelineItems ?? []]
    const index = Number(param('timelineBefore') ?? 0)
    result.timelineItems = { nodes: pages[index], pageInfo: { hasPreviousPage: index + 1 < pages.length, startCursor: String(index + 1) } }
  }
  for (const [key, flag, after] of [['comments', 'readComments', 'commentsAfter'], ['reviews', 'readReviews', 'reviewsAfter'], ['reviewThreads', 'readThreads', 'threadsAfter']]) {
    const nodes = pr.bot_review[key] ?? []
    const split = pr.bot_review.split === key
    if (param(flag) === 'true') {
      const next = split && !param(after)
      result[key] = {
        nodes: next ? [] : nodes,
        pageInfo: pr.bot_review.pageInfo ?? { hasNextPage: next, endCursor: next ? 'next' : null },
      }
    }
  }
  say(JSON.stringify({data:{repository:{pullRequest:result}}}))
  process.exit(0)
}
if (args[0] === 'api') {
  const path = args.slice(1).find((a) => a.startsWith('repos/'))
  if (path.includes('update-branch')) {
    const parts = path.split('/')
    const pr = state[parts[parts.length - 2]]
    if (pr.update_fails) {
      // 문자열이면 gh 가 stderr 에 내는 이유다(충돌 같은 것)
      if (typeof pr.update_fails === 'string') fs.writeSync(2, pr.update_fails + '\\n')
      process.exit(1)
    }
    if (pr.after_update_delay) pr.pending_head = { old: pr.headRefOid, left: pr.after_update_delay }
    // after_update_heads 를 주면 update-branch 마다 그 목록의 다음 HEAD 를 쓰고 원격 브랜치 끝도 그 값으로 둔다
    const heads = Array.isArray(pr.after_update_heads) && pr.after_update_heads.length > 0
    pr.headRefOid = heads ? pr.after_update_heads.shift() : pr.after_update_head ?? 'new'
    pr.statusCheckRollup = []
    pr.appear = { left: pr.after_update_left ?? 2, checks: pr.after_update ?? [] }
    state._behind = state._behind_after_update ?? 0
    state._remote_head = heads ? pr.headRefOid : 'new'
    save()
    process.exit(0)
  }
  // 리뷰 워크플로 실행 목록(REST actions/workflows/<파일>/runs). _workflow_runs 가운데 status= 에 맞는 것을 _workflow_runs_left 번 조회하는 동안 내고 그 뒤로는 빈 목록이다.
  // _workflow_runs_left 가 없으면 늘 낸다. _workflow_runs_fail 이면 1 로 끝난다
  if (path.includes('/actions/workflows/')) {
    if (state._workflow_runs_fail) process.exit(1)
    // status= 로 거른다. 조회 한 번(queued 부터 상태마다 부른다)마다 _workflow_runs_left 를 하나 줄인다
    const status = new URLSearchParams(path.split('?')[1] ?? '').get('status')
    const left = state._workflow_runs_left
    const active = left === undefined || left > 0
    if (typeof left === 'number' && left > 0 && status === 'queued') { state._workflow_runs_left = left - 1; save() }
    const rows = (active ? state._workflow_runs ?? [] : []).filter((run) => !status || run.status === status)
    say(JSON.stringify({ workflow_runs: rows }))
    process.exit(0)
  }
  // 같은 HEAD 의 실행 목록(_head_runs), 실행 하나(_runs[<id>]), job 하나(_jobs[<id>]). 없으면 1 로 끝난다.
  // rerun-failed-jobs 는 _reruns 에 run id 를 적고, after_rerun 칸이 있는 PR 의 롤업을 그 값으로 바꾼다
  if (path.includes('/actions/runs?head_sha=')) {
    if (!state._head_runs) process.exit(1)
    say(JSON.stringify({ workflow_runs: state._head_runs }))
    process.exit(0)
  }
  const rerun = new RegExp('/actions/runs/([0-9]+)/rerun-failed-jobs$').exec(path)
  if (rerun) {
    state._reruns = [...(state._reruns ?? []), Number(rerun[1])]
    for (const pr of Object.values(state)) {
      if (pr && typeof pr === 'object' && pr.after_rerun) { pr.statusCheckRollup = pr.after_rerun; delete pr.after_rerun }
    }
    save()
    process.exit(0)
  }
  // 리뷰 체크의 한도 판정이 읽는 체크 실행(_check_runs[<id>])과 job 로그(_job_logs[<id>], 글). 없으면 1 로 끝난다
  const checkRun = new RegExp('/check-runs/([0-9]+)$').exec(path)
  if (checkRun) {
    const found = (state._check_runs ?? {})[checkRun[1]]
    if (!found) process.exit(1)
    say(JSON.stringify(found))
    process.exit(0)
  }
  const jobLog = new RegExp('/actions/jobs/([0-9]+)/logs$').exec(path)
  if (jobLog) {
    if (state._reject_escape_flag && args.includes('--allow-escape-sequences')) {
      fs.writeSync(2, 'unknown flag: --allow-escape-sequences\\n')
      process.exit(1)
    }
    const text = (state._job_logs ?? {})[jobLog[1]]
    if (typeof text !== 'string' || (text.includes(String.fromCharCode(27)) && !args.includes('--allow-escape-sequences'))) process.exit(1)
    say(text)
    process.exit(0)
  }
  const one = new RegExp('/actions/(runs|jobs)/([0-9]+)$').exec(path)
  if (one) {
    const found = (state[one[1] === 'runs' ? '_runs' : '_jobs'] ?? {})[one[2]]
    if (!found) process.exit(1)
    say(JSON.stringify(found))
    process.exit(0)
  }
  if (state._api_fails) process.exit(1)
  // 비공개 낱말 검사가 읽는 일반 댓글, 리뷰, 코드 줄 댓글
  const talk = new RegExp('/(issues|pulls)/([0-9]+)/(comments|reviews)').exec(path)
  if (talk) {
    const pr = state[talk[2]] ?? {}
    if (pr.comments_fail) process.exit(1)
    if (args.includes('POST')) {
      const body = args.find((arg) => arg.startsWith('body=')).slice(5)
      pr.bot_review.comments = [...(pr.bot_review.comments ?? []), { author: null, body }]
      save()
      process.exit(0)
    }
    const key = talk[1] === 'issues' ? 'issue_comments' : talk[3] === 'reviews' ? 'reviews_rest' : 'review_comments'
    const at = args.indexOf('--jq')
    jq(at >= 0 ? args[at + 1] : '.', pr[key] ?? [])
  }
  // 바뀐 파일 목록(REST pulls/<n>/files). files_rest 가 있으면 그 배열을 그대로 낸다. 없으면 pr.files 의 path 를 filename 으로 바꾼다
  const files = new RegExp('/pulls/([0-9]+)/files').exec(path)
  if (files) {
    const pr = state[files[1]]
    if (pr.files_fail) process.exit(1)
    const at = args.indexOf('--jq')
    const rows = pr.files_rest ?? (pr.files ?? []).map((f) => ({ filename: f.path, status: f.status, ...(f.previous ? { previous_filename: f.previous } : {}) }))
    jq(at >= 0 ? args[at + 1] : '.', rows)
  }
  const rules = path.includes('/rules/branches/')
  if (rules && state._rules_error) {
    fs.writeSync(2, state._rules_error)
    process.exit(1)
  }
  const at = args.indexOf('--jq')
  jq(at >= 0 ? args[at + 1] : '.', rules ? state._rules ?? [] : { behind_by: state._behind ?? 0 })
}
if (args[0] === 'repo' && args[1] === 'view') {
  if (state._visibility_fails) process.exit(1)
  say(JSON.stringify({ visibility: state._visibility ?? 'PUBLIC', url: state._url ?? 'https://git.example.com/owner/repo' }))
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'view') {
  // 앞의 몇 번은 일시 실패를 흉내 낸다
  if (state._view_fails) {
    state._view_fails -= 1
    save()
    process.exit(1)
  }
  const pr = state[args[2]]
  if (pr.body_view_fails && args[args.indexOf('--json') + 1] === 'body') process.exit(1)
  // orch 가 직접 push 한 브랜치 끝을 GitHub 이 보여 주는 것을 흉내 낸다
  if (pr.head_from) {
    const real = spawnSync('git', ['--git-dir', pr.head_from, 'rev-parse', 'refs/heads/' + pr.headRefName], { encoding: 'utf8' }).stdout.trim()
    if (real && real !== pr.headRefOid) {
      pr.headRefOid = real
      state._behind = 0
      save()
    }
  }
  // 쓰기 성공 뒤 조회 API 에 상태가 늦게 반영되는 경우다.
  if (args[args.indexOf('--json') + 1] === 'state' && pr.merge_pending) {
    pr.merge_pending -= 1
    save()
    jq(args[args.indexOf('--jq') + 1], { ...pr, state: 'OPEN' })
  }
  if (args[args.indexOf('--json') + 1] === 'headRefOid' && pr.pending_head?.left) {
    pr.pending_head.left -= 1
    save()
    jq(args[args.indexOf('--jq') + 1], { ...pr, headRefOid: pr.pending_head.old })
  }
  // 체크가 나중에 나타나는 PR 을 흉내 낸다. 조회할 때마다 left 가 줄고 0 이 되면 체크가 붙는다
  if (pr.appear) {
    pr.appear.left -= 1
    if (pr.appear.left <= 0) {
      pr.statusCheckRollup.push(...pr.appear.checks)
      delete pr.appear
    }
    save()
  }
  jq(args[args.indexOf('--jq') + 1], pr)
}
process.exit(3)
`

export const FAKE_GIT = `const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, 'git ' + args.join(' ') + '\\n')
if (args[0] === 'ls-tree') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._tree_fails) process.exit(1)
  if (state._tree_paths?.length) fs.writeSync(1, state._tree_paths.join('\\n') + '\\n')
  process.exit(0)
}
if (args[0] === '-C' && args[2] === '--literal-pathspecs' && args[3] === 'ls-tree') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._tree_fails) process.exit(1)
  for (const dir of state._plan_base_dirs ?? []) fs.writeSync(1, dir + '\\0')
  process.exit(0)
}
// 리뷰 범위 체인(git log --first-parent). state._log_rows 의 줄을 그대로 낸다
if ((args[0] === '-C' ? args[2] : args[0]) === 'log') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._log_rows?.length) fs.writeSync(1, state._log_rows.join('\\n') + '\\n')
  process.exit(0)
}
// 겹침 판정(overlap_units.ts 의 overlapVerdict)은 git -C <저장소> 로 부르므로 -C 를 건너뛰고 본다
const gitArgs = (() => { let i = 0; while (args[i] === '-C') i += 2; return args.slice(i) })()
if (gitArgs[0] === 'merge-base' && gitArgs.length === 3) {
  fs.writeSync(1, 'mb\\n')
  process.exit(0)
}
if (gitArgs[0] === 'diff' && gitArgs[1] === '--name-only') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (state._diff_fails) {
    fs.writeSync(2, state._diff_fails + '\\n')
    process.exit(1)
  }
  const to = gitArgs.at(-1)
  const index = state._diff_index ?? 0
  const files = state._diff_sequence ? state._diff_sequence[index] ?? [] : state._diff_files?.[to + '@' + state._base_head] ?? state._diff_files?.[to] ?? []
  if (state._diff_sequence) state._diff_index = index + 1
  if (state._diff_moves_base && to.endsWith('origin/main')) {
    state._base_moves = (state._base_moves ?? 0) + 1
    state._base_head = 'base' + state._base_moves
  }
  fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(state))
  if (files.length) fs.writeSync(1, files.join('\\n') + '\\n')
  process.exit(0)
}
// --repo 검사(lib/git.ts 의 repoArgProblem)에는 작업 트리라고 답한다
if (args.includes('--is-inside-work-tree')) {
  fs.writeSync(1, 'true\\n')
  process.exit(0)
}
if (args[0] === 'rev-parse' && !args.includes('--verify')) process.exit(128)
if (args[0] === 'rev-parse' || args[0] === 'ls-remote') {
  const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (args[0] === 'ls-remote' && state._ls_remote_fails) process.exit(2)
  const head = state._remote_head ?? process.env.FAKE_REMOTE_HEAD ?? ''
  const base = state._base_head ?? head
  const baseRef = args[0] === 'ls-remote' || args.some((a) => a.endsWith('origin/main'))
  fs.writeSync(1, (args[0] === 'ls-remote' ? base + '\\trefs/heads/main' : baseRef ? base : head) + '\\n')
}
const cmdAt = (() => { let i = 0; while (i < args.length && (args[i] === '-C' || args[i] === '-c')) i += 2; return i })()
const cmd = args.slice(cmdAt)
if (cmd[0] === 'diff' && cmd.includes('--name-status')) {
  const named = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
  if (named._name_status_code) {
    if (named._name_status_error) fs.writeSync(2, named._name_status_error + '\\n')
    process.exit(named._name_status_code)
  }
  if (typeof named._name_status === 'string') fs.writeSync(1, named._name_status)
  process.exit(0)
}
process.exit(0)
`

export const HAS_TOOLS = ['jq', 'bash'].every((tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0)

// 이 테스트를 도는 node 를 shebang 에 박는다. PATH 의 node 가 버전 관리 도구의 shim 이면 호출마다 느려진다
export function writeNodeBin(dir: string, name: string, body: string): string {
  return linkBin(dir, name, body)
}

export type Done = { code: number | null; stdout: string; stderr: string }

// 자식을 띄워 끝날 때까지 기다린다. 비동기라 한 파일 안의 테스트를 함께 돌릴 수 있다
export function spawnDone(argv: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Done> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }))
  })
}
