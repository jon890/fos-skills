// orch routing tasks: PR 마다 토큰, API 환산 비용, 한도 비율(smart-routing 스펙 REQ5).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'routing-tasks-')))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const opus = { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' }
function record(pr: number, extra: Record<string, unknown> = {}, dispatch: Record<string, unknown> = {}) {
  return {
    version: 1,
    recorded_at: '2026-12-10T12:00:00Z',
    repo: 'test/a',
    pr,
    branch: `feat/${pr}`,
    outcome: 'merged',
    merged_at: '2026-12-10T10:00:00Z',
    closed_at: null,
    task_row: 'impl-planned',
    tokens_reader: 2,
    tokens_source: 'session',
    tokens: { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 },
    dispatches: [
      {
        dispatch: `d${pr}`,
        at: '2026-12-10T08:00:00Z',
        agent: 'claude',
        model: null,
        effort: null,
        effective: opus,
        experiment: null,
        row: 'impl-planned',
        retry_of: null,
        opened_pr: true,
        account: 'acct-a',
        tokens: { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 },
        ...dispatch,
      },
    ],
    ...extra,
  }
}
function repo(rows: unknown[], cycles: Record<string, unknown> | null) {
  const root = join(dir, 'a')
  mkdirSync(join(root, '.orch/state'), { recursive: true })
  writeFileSync(join(root, '.orch/state/routing-log.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  if (cycles) writeFileSync(join(root, '.orch/state/limit-cycles.json'), JSON.stringify(cycles))
  return root
}
function cli(args: string[]) {
  const env = { ...process.env, ORCH_DIR: '.orch', GIT_CEILING_DIRECTORIES: dir, ORCH_SCRIPTS_DIR: resolve('skills/orch/scripts'), HOME: dir }
  delete env.ORCH_OUTPUT
  return spawnSync(process.execPath, ['skills/orch/bin/orch.ts', 'routing', 'tasks', ...args], { encoding: 'utf8', env })
}
const weekly = {
  'claude\tacct-a\t주간\t2026-12-14T08:00:00.000Z': {
    provider: 'claude',
    account: 'acct-a',
    limit: '주간',
    label: '주간',
    max_used: 30,
    first_at: '2026-12-09T00:00:00.000Z',
    last_at: '2026-12-10T00:00:00.000Z',
    resets_at: '2026-12-14T08:00:00.000Z',
  },
}

test('PR 마다 토큰과 API 환산 비용과 한도 비율을 한 줄씩 내고 코디네이터 몫 안내를 붙인다', () => {
  const root = repo(
    [record(1), record(2, { tokens: { input: 3_000_000, output: 0, cache_read: 0, cache_write: 0 } }, { tokens: { input: 3_000_000, output: 0, cache_read: 0, cache_write: 0 } })],
    weekly,
  )
  const result = cli(['--repo', root])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.match(lines[0], /^ROUTING-TASK repo=test\/a pr=1 outcome=merged .* model=claude-opus-5-5 .* cost_usd=4 limit_share_pct=7\.5$/)
  assert.match(lines[1], /pr=2 .* cost_usd=12 limit_share_pct=22\.5$/)
  assert.match(lines[2], /^ROUTING-TASKS-NOTE .*코디네이터 세션/)
  const json = JSON.parse(cli(['--repo', root, '--json']).stdout)
  assert.deepEqual(json.tasks[0].limit_share_pct, { value: 7.5 })
  assert.match(json.note, /코디네이터/)
})

test('한도 주기 기록이 없으면 한도 모름, 단가가 없으면 단가 없음, 토큰이 없으면 토큰 기록 없음으로 보인다', () => {
  const grok = record(2, {}, { agent: 'grok', effective: { agent: 'grok', model: 'grok-4.7-build', effort: 'high' } })
  const none = record(3, { tokens: null, tokens_source: 'unavailable' }, { tokens: null })
  const result = cli(['--repo', repo([record(1), grok, none], null)])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.match(lines[0], /pr=1 .* cost_usd=4 limit_share_pct="한도 모름"$/)
  assert.match(lines[1], /pr=2 .* model=grok-4\.7 .* cost_usd="단가 없음" limit_share_pct="단가 없음"$/)
  assert.match(lines[2], /pr=3 .* tokens="토큰 기록 없음" cost_usd="토큰 기록 없음" limit_share_pct="토큰 기록 없음"$/)
})

test('잘못된 날짜는 사용법 오류다', () => {
  assert.equal(cli(['--repo', repo([], null), '--since', '2026-13-01']).status, 2)
})
