import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordHistory } from '../../scripts/lib/launch/launch-history.ts'
import type { LaunchHistory } from '../../scripts/lib/launch/launch-history.schema.ts'
import { routingRecords } from '../../scripts/lib/usage/routing-log.ts'
import { fakeCommand, fakeNodeCommand } from '../helpers/command-test.ts'
import { MemoryGitHub } from './github-memory-model.ts'

export const PR = { number: 7, url: 'https://github.com/test/repo/pull/7', headRefName: 'feat/a', headRefOid: 'head2',
  createdAt: '2026-11-06T01:10:00Z', mergedAt: '2026-11-06T02:00:00Z', closedAt: null, state: 'MERGED', mergeCommit: { oid: 'a'.repeat(40) }, additions: 100, deletions: 30, changedFiles: 3 }
export const launch = (extra: Partial<LaunchHistory> = {}): LaunchHistory => ({ dispatch: 'ctx_a', task: 'task_a', terminal: 'term_a', run: 'run_a',
  worktree: '/temp/worktree', branch: 'feat/a', at: '2026-11-06T01:00:00Z', title: '작업', agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium',
  effective: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }, row: 'impl-explore', retry_of: null, ...extra })
export const msg = (id: string, extra: Record<string, unknown> = {}) => ({ id, run_id: 'run_a', from_handle: 'term_a', to_handle: 'run:run_a',
  dispatch_id: 'ctx_a', type: 'status', created_at: '2026-11-06T01:30:00Z', ...extra })
export function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'routing-')))
  const saved = Object.fromEntries(['GH', 'ORCA', 'ORCH_DIR', 'ORCA_USAGE_DIR', 'HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ORCA_CODEX_ACCOUNTS', 'ORCA_CLAUDE_PROFILES', 'GIT_CEILING_DIRECTORIES', 'ROUTING_FAKE'].map(key => [key, process.env[key]]))
  const state = {
    runCount: null as number | null, followUps: [] as Record<string, unknown>[],
    pr: { ...PR }, siblings: [] as Record<string, unknown>[], history: [] as unknown[], inbox: {} as Record<string, unknown[]>,
    comments: [{ user: { login: 'review-bot' }, body: '| P1 | P2 | P3 | P4 | P5 |\n| --- | --- | --- | --- | --- |\n| 0 | 1 | 2 | 0 | 0 |\nPR 크기 등급: **B', created_at: '2026-11-06T01:20:00Z' }],
    reviews: [] as Record<string, unknown>[], inline: [] as Record<string, unknown>[],
    files: [{ filename: 'skills/orch/scripts/lib/a.ts' }, { filename: 'skills/orch/scripts/lib/b.ts' }, { filename: 'docs/x/y.md' }],
    commits: [{ sha: 'head1', commit: { committer: { date: '2026-11-06T01:10:00Z' } } }, { sha: 'head2', commit: { committer: { date: '2026-11-06T01:40:00Z' } } }],
    attempts: {} as Record<string, unknown>,
    runs: { head1: [{ id: 1, conclusion: 'failure' }], head2: [{ id: 2, conclusion: 'success' }] }, fail: '', limit: '', paged: [] as string[],
  }
  const file = join(dir, 'fake.json'), log = join(dir, 'calls.jsonl')
  process.env.ROUTING_FAKE = file
  process.env.ORCH_DIR = join(dir, '.orch')
  process.env.ORCA_USAGE_DIR = join(dir, 'usage')
  process.env.GIT_CEILING_DIRECTORIES = dir
  // 실제 세션 기록이 테스트에 섞이지 않도록 홈을 임시 폴더로 바꾼다.
  process.env.HOME = join(dir, 'home')
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ORCA_CODEX_ACCOUNTS', 'ORCA_CLAUDE_PROFILES']) delete process.env[key]
  mkdirSync(process.env.HOME)
  mkdirSync(process.env.ORCH_DIR)
  mkdirSync(process.env.ORCA_USAGE_DIR)
  process.env.GH = fakeNodeCommand(join(dir, 'gh'), `const fs = require('node:fs'); const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.ROUTING_FAKE, 'utf8'));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n');
const value = name => args[args.indexOf(name)+1];
// -i 는 조건부 조회다. 실제 gh 처럼 머리말을 붙이고, 이어 읽는 목록이면 첫 쪽만 답한다
const out = data => { fs.writeSync(1, args.includes('-i') ? 'HTTP/2.0 200 OK\\r\\n\\r\\n' + JSON.stringify(Array.isArray(data[0]) ? data[0] : data) : JSON.stringify(data)); process.exit(0) };
if (state.fail && args.join(' ').includes(state.fail)) process.exit(1);
if (state.limit && args.join(' ').includes(state.limit)) { fs.writeSync(2, 'GraphQL: API rate limit already exceeded for user ID 1.'); process.exit(1) }
if (args[0] === 'repo' && args[1] === 'view') out({ url: 'https://github.com/test/repo' });
if (args[0] === 'api' && args[1] === 'graphql') {
 // lib/usage/closed-prs.ts 의 묶음 조회. 브랜치마다 --head --state closed 조회와 같은 답을 별칭에 담는다. paged 에 든 브랜치는 다음 쪽이 있다고 답한다
 const q = value('-f').slice('query='.length); const repo = {};
 for (const m of q.matchAll(/(h\\d+): pullRequests\\(headRefName: ("(?:[^"\\\\]|\\\\.)*")/g)) {
  const b = JSON.parse(m[2]);
  const nodes = (state.siblings.length ? state.siblings : [state.pr]).filter(p => p.headRefName === b && (p.state === 'CLOSED' || p.state === 'MERGED'));
  repo[m[1]] = { pageInfo: { hasNextPage: state.paged.includes(b) }, nodes };
 }
 out({ data: { repository: repo } });
}
if (args[0] === 'pr' && args[1] === 'view') out(state.pr);
if (args[0] === 'pr' && args[1] === 'list') out(state.siblings.length ? state.siblings : [state.pr]);
if (args[0] === 'api') {
 const endpoint = args[3];
 if (endpoint.includes('/pulls?state=closed')) out(state.followUps);
 if (endpoint.includes('/pulls/') && endpoint.includes('/comments')) out([state.inline]);
 if (endpoint.includes('/comments')) out([state.comments]);
 if (endpoint.includes('/files')) out([state.files]);
 if (endpoint.includes('/reviews')) out([state.reviews]);
 if (endpoint.includes('/commits')) out([state.commits]);
 if (endpoint.includes('/attempts/')) out(state.attempts[endpoint.split('/').slice(-3).join('/')]);
 if (endpoint.includes('/actions/runs')) out([{total_count:state.runCount ?? Object.values(state.runs).flat().length,workflow_runs:Object.values(state.runs).flat()}]);
}
process.exit(3);
`)
  process.env.ORCA = fakeCommand(join(dir, 'orca'), (args) => {
    appendFileSync(log, JSON.stringify(args) + '\n')
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as typeof state
    const command = args.join(' ')
    if (snapshot.fail && command.includes(snapshot.fail)) return { code: 1 }
    if (snapshot.limit && command.includes(snapshot.limit)) return { code: 1, stderr: 'GraphQL: API rate limit already exceeded for user ID 1.' }
    const reply = (result: unknown) => ({ stdout: JSON.stringify({ ok: true, result }) })
    if (args[0] === 'worktree') return reply({ worktrees: [{ id: 'wt_a', path: '/temp/worktree' }], truncated: false })
    if (args[0] !== 'orchestration') return { code: 3 }
    if (!args.includes('--full')) return { code: 5 }
    const value = (name: string) => args[args.indexOf(name) + 1]
    const rows = (snapshot.inbox[value('--terminal')] ?? []) as Array<{ created_at: string }>
    rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    return reply({ messages: rows.slice(0, Number(value('--limit'))) })
  })
  const save = () => writeFileSync(file, JSON.stringify(state))
  const github = new MemoryGitHub()
  github.state.repo.url = 'https://github.com/test/repo'
  github.onEveryCall((method, args) => {
    github.state.prs = Object.fromEntries([state.pr, ...state.siblings].map((pr) => [String(pr.number), pr]))
    if (method !== 'repos.rest') {
      appendFileSync(log, JSON.stringify([method]) + '\n')
      return
    }
    const endpoint = String(args[1])
    appendFileSync(log, JSON.stringify([method, endpoint]) + '\n')
    if (state.fail && endpoint.includes(state.fail)) github.failNext(method, { kind: 'exit' })
    const resource = endpoint.split('?')[0]
    if (/\/pulls\/\d+\/comments$/.test(resource)) github.state.rest[endpoint] = [state.inline]
    else if (resource.endsWith('/comments')) github.state.rest[endpoint] = [state.comments]
    else if (resource.endsWith('/files')) github.state.rest[endpoint] = [state.files]
    else if (resource.endsWith('/reviews')) github.state.rest[endpoint] = [state.reviews]
    else if (resource.endsWith('/commits')) github.state.rest[endpoint] = [state.commits]
    else if (resource.includes('/attempts/')) github.state.rest[endpoint] = state.attempts[resource.split('/').slice(-3).join('/')]
    else if (resource.endsWith('/actions/runs')) github.state.rest[endpoint] = [{ total_count: state.runCount ?? Object.values(state.runs).flat().length, workflow_runs: Object.values(state.runs).flat() }]
    else if (resource.endsWith('/pulls')) github.state.rest[endpoint] = state.followUps
  })
  save()
  return {
    dir, state, log, save, github,
    config: () => writeFileSync(join(dir, '.orch/config.json'), JSON.stringify({ routing: { review_author: 'review-bot', size_pattern: 'PR 크기 등급: \\**([A-D])' } })),
    history: (...rows: LaunchHistory[]) => rows.forEach(row => recordHistory(dir, row)),
    rows: () => routingRecords(dir),
    home: () => join(dir, 'home'),
    claudeSession: (worktree: string, lines: unknown[]) => {
      const folder = join(dir, 'home', '.claude', 'projects', worktree.replace(/[^A-Za-z0-9]/g, '-'))
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 's1.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    },
    codexSession: (day: string, rows: unknown[]) => {
      const folder = join(dir, 'home', '.codex', 'sessions', day)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'rollout-x.jsonl'), rows.map(l => JSON.stringify(l)).join('\n') + '\n')
    },
    usage: (agent: string, sessions: unknown[]) => writeFileSync(join(dir, 'usage', `orca-${agent}-usage.json`), JSON.stringify({ schemaVersion: 7, sessions })),
    calls: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]),
    close: () => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } rmSync(dir, { recursive: true, force: true }) },
  }
}
