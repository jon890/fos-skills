import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { main as orch } from '../../bin/orch.ts'
import { throughEntry } from '../../tests/helpers/entry-start.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { main } from './routing-recommend.ts'
import { selectionReject } from '../worker/launch-worker.ts'

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'routing-recommend-')))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const opus = { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' }
const sol = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }
const NOW = Date.parse('2026-12-17T00:00:00Z')
const ago = (h: number) => new Date(NOW - h * 3600_000).toISOString()
function record(pr: number, worker = opus, row = 'impl-planned', hours = 1) {
  const tokens = { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 }
  return {
    version: 1,
    recorded_at: ago(pr),
    repo: 'test/a',
    pr,
    branch: `feat/${pr}`,
    outcome: 'merged',
    merged_at: ago(pr),
    closed_at: null,
    task_row: row,
    tokens_reader: 2,
    tokens_source: 'session',
    tokens,
    minutes_waiting_user_to_end: 0,
    ci_failures: 0,
    redispatched: false,
    human_questions: 0,
    input_size: { bucket: 'small' },
    follow_up: { state: 'complete', prs: [] },
    first_review: { P1: 0, P2: 0, P3: 0, P4: 0, P5: 0 },
    dispatches: [{ dispatch: `d${pr}`, at: ago(pr + hours), agent: worker.agent, model: null, effort: null, effective: worker, row, opened_pr: true, tokens }],
  }
}
async function cli(args: string[], rows: unknown[], row = 'impl-planned', assignments = true) {
  const root = join(dir, 'a')
  mkdirSync(join(root, '.orch/state'), { recursive: true })
  writeFileSync(join(root, '.orch/state/routing-log.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  if (assignments)
    writeFileSync(
      join(root, '.orch/state/work-assignments.json'),
      JSON.stringify([{ work_id: 'started', task_row: row, first_started_at: ago(10), input_size: { bucket: 'small' }, tasks: [], dispatches: [] }]),
    )
  const env = { ORCH_DIR: '.orch', HOME: dir, ORCH_DASHBOARD_REPOS: root, ORCH_OUTPUT: undefined }
  const done = await inProcess(() => main(args, NOW), { cwd: dir, env })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

test('후보마다 PR 수, 비용, 시간, 품질 값과 판정을 내고 1등을 알린다', async () => {
  const result = await cli(['--row', 'impl-planned'], [...[1, 2, 3, 4, 5, 6].map((pr) => record(pr, sol)), record(7)])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.match(lines[0], /입력 크기 비중 small 100%/)
  assert.match(lines[1], /^ROUTING-RECOMMEND row=impl-planned rank=1 candidate="codex gpt-6\.2-sol medium" verdict=- prs=6 merged=6 weighted_cost_usd=[\d.]+ weighted_minutes=60 top=yes$/)
  assert.match(result.stdout, /CI 실패 0 · 관측 6건/)
  assert.match(result.stdout, /candidate="claude claude-opus-5-5 medium" verdict="후보 밖" .* top=no/)
  assert.equal(lines.at(-1), 'ROUTING-RECOMMEND-TOP row=impl-planned candidate="codex gpt-6.2-sol medium"')
})

test('순위를 받은 후보가 없으면 1등 줄이 none 이다', async () => {
  const result = await cli(['--row', 'impl-planned'], [record(1)])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim().split('\n').at(-1), 'ROUTING-RECOMMEND-TOP row=impl-planned none')
})

test('모델 표 후보만 추천하고 옛 승인 목록은 배정이나 순위에 쓰지 않는다', async () => {
  const previous = { ...sol, model: 'gpt-6.1-sol' }
  const records = [1, 2, 3, 4, 5, 6].flatMap((pr) => [record(pr, sol), record(pr + 6, previous)])
  const result = await cli(['--row', 'impl-planned', '--json'], records)
  assert.equal(result.status, 0, result.stderr)
  const { candidates, recommendations, top } = JSON.parse(result.stdout)
  assert.equal(top.effort, 'medium')
  assert.deepEqual(recommendations, [top])
  assert.equal(top.rank, 1)
  assert.ok(candidates.every((candidate: object) => !Object.hasOwn(candidate, 'limit')))
  assert.equal(candidates.find((c: typeof top) => c.model === previous.model).verdict, '후보 밖')
  assert.ok(!candidates.some((candidate: typeof top) => candidate.effort === 'high'))

  const specFile = join(dir, 'spec.md')
  writeFileSync(specFile, 'worker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-planned. 이유: 계획 반영.\n')
  assert.equal(selectionReject(specFile, ['--agent', 'codex', '--model', 'gpt-6.2-sol', '--effort', 'medium'], dir, false, false), null)
})

test('--row 가 없거나 모델 표에 없는 행이면 사용법 오류 2 로 끝난다', async () => {
  assert.equal((await cli([], [])).status, 2)
  const result = await cli(['--row', 'no-such-row'], [])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /모델 표에 없는 행이다: no-such-row/)
})

test('단가 누락과 토큰 미기록을 분리해 출력하고 정상적으로 빈 크기 비중은 0으로 끝낸다', async () => {
  const row = 'impl-planned'
  const known = record(1, sol)
  const absent = record(2, sol)
  const unknown = record(3, { ...sol, model: 'unknown' })
  const rows = [known, { ...absent, dispatches: absent.dispatches.map((d) => ({ ...d, tokens: null })) }, unknown]
  const plain = await cli(['--row', row], rows, row, false)
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /토큰 기록 없음 1건/)
  assert.match(plain.stdout, /단가 없음 1건/)
  assert.match(plain.stdout, /판단 보류 · 크기 비중 없음/)
  const json = await cli(['--row', row, '--json'], rows, row, false)
  const { size_weights, recommendations, top } = JSON.parse(json.stdout)
  assert.deepEqual([size_weights, recommendations, top], [null, [], null])
})

test('종료 PR을 읽지 못하면 판단 보류 대신 조회 실패 사유와 종료 코드 1을 반환한다', async () => {
  const got = await cli(['--row', 'impl-planned'], ['잘못된 형식'])
  assert.equal(got.status, 1)
  assert.match(got.stderr, /ROUTING-RECOMMEND-FAIL .*routing 기록 형식 오류/)
})

test('진입점이 orch routing recommend 를 이 스크립트에 같은 인자로 넘긴다', async () => {
  const r = await throughEntry((start) => orch(['routing', 'recommend', '--row', 'impl-planned', '--json'], start), dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [['routing/routing-recommend.ts', ['--row', 'impl-planned', '--json']]],
  )
})
