// orch routing tasks: PR 마다 토큰, API 환산 비용, 한도 비율(smart-routing 스펙 REQ5).
// 프로세스를 띄우지 않는다. routing-tasks.ts 의 main 을 in-process.ts 의 inProcess 로 부른다. git 은 거절되어 임시 폴더가 저장소 밖으로 읽힌다.
// 진입점(bin/orch.ts)이 `orch routing tasks` 를 이 스크립트로 푸는지 함수로 본다.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { main as orch } from '../../bin/orch.ts'
import { throughEntry } from '../../tests/helpers/entry-start.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { main } from './routing-tasks.ts'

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
async function cli(args: string[]) {
  const done = await inProcess(() => main(args), { cwd: dir, env: { ORCH_DIR: '.orch', HOME: dir, ORCH_OUTPUT: undefined } })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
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

test('PR 마다 토큰과 API 환산 비용과 한도 비율을 한 줄씩 내고 코디네이터 몫 안내를 붙인다', async () => {
  const root = repo(
    [record(1), record(2, { tokens: { input: 3_000_000, output: 0, cache_read: 0, cache_write: 0 } }, { tokens: { input: 3_000_000, output: 0, cache_read: 0, cache_write: 0 } })],
    weekly,
  )
  const result = await cli(['--repo', root])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.match(lines[0], /^ROUTING-TASK repo=test\/a pr=1 outcome=merged .* model=claude-opus-5-5 .* cost_usd=4 limit_share_pct=7\.5$/)
  assert.match(lines[1], /pr=2 .* cost_usd=12 limit_share_pct=22\.5$/)
  assert.match(lines[2], /^ROUTING-TASKS-NOTE .*코디네이터 세션/)
  const json = JSON.parse((await cli(['--repo', root, '--json'])).stdout)
  assert.deepEqual(json.tasks[0].limit_share_pct, { value: 7.5 })
  assert.match(json.note, /코디네이터/)
})

test('한도 주기 기록이 없으면 한도 모름, 단가표에 없는 모델은 단가 없음, 토큰이 없으면 토큰 기록 없음으로 보인다', async () => {
  const unpriced = record(2, {}, { agent: 'grok', effective: { agent: 'grok', model: 'grok-9-build', effort: 'high' } })
  const none = record(3, { tokens: null, tokens_source: 'unavailable' }, { tokens: null })
  const result = await cli(['--repo', repo([record(1), unpriced, none], null)])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.match(lines[0], /pr=1 .* cost_usd=4 limit_share_pct="한도 모름"$/)
  assert.match(lines[1], /pr=2 .* model=grok-9 .* cost_usd="단가 없음" limit_share_pct="단가 없음"$/)
  assert.match(lines[2], /pr=3 .* tokens="토큰 기록 없음" cost_usd="토큰 기록 없음" limit_share_pct="토큰 기록 없음"$/)
})

test('잘못된 날짜는 사용법 오류다', async () => {
  assert.equal((await cli(['--repo', repo([], null), '--since', '2026-13-01'])).status, 2)
})

test('진입점이 orch routing tasks 를 이 스크립트에 같은 인자로 넘긴다', async () => {
  const r = await throughEntry((start) => orch(['routing', 'tasks', '--repo', dir, '--json'], start), dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [['routing/routing-tasks.ts', ['--repo', dir, '--json']]],
  )
})
