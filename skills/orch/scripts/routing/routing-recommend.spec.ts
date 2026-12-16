// orch routing recommend: 모델 표 행의 후보를 점수순으로 한 줄씩(smart-routing 스펙 REQ16, REQ18).
// 프로세스를 띄우지 않는다. routing-recommend.ts 의 main 을 in-process.ts 의 inProcess 로 부른다.
// 한도 판독이 부르는 orca 와 grok 은 inProcess 가 거절해 모든 후보가 한도 모름이다(옛 테스트가 없는 실행 파일 경로로 두던 것과 같다).
// 진입점(bin/orch.ts)이 `orch routing recommend` 를 이 스크립트로 푸는지 함수로 본다.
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
const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()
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
    first_review: { P1: 0, P2: 0, P3: 0, P4: 0, P5: 0 },
    dispatches: [{ dispatch: `d${pr}`, at: ago(pr + hours), agent: worker.agent, model: null, effort: null, effective: worker, row, opened_pr: true, tokens }],
  }
}
async function cli(args: string[], rows: unknown[]) {
  const root = join(dir, 'a')
  mkdirSync(join(root, '.orch/state'), { recursive: true })
  writeFileSync(join(root, '.orch/state/routing-log.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  // 한도 판독이 실제 계정을 읽지 않게 계정 폴더를 빈 임시 경로로 둔다. orca 와 grok 은 inProcess 가 거절한다. 그러면 모든 후보가 한도 모름이다
  const env = {
    ORCH_DIR: '.orch',
    HOME: dir,
    ORCH_DASHBOARD_REPOS: root,
    ORCA: join(dir, 'no-orca'),
    GROK_BIN: join(dir, 'no-grok'),
    ORCA_CLAUDE_PROFILES: join(dir, 'profiles'),
    ORCA_CODEX_ACCOUNTS: join(dir, 'codex'),
    ORCH_OUTPUT: undefined,
  }
  const done = await inProcess(() => main(args), { cwd: dir, env })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

test('후보마다 PR 수, 비용, 시간, 품질 값과 판정을 내고 1등을 알린다', async () => {
  const result = await cli(['--row', 'impl-planned'], [...[1, 2, 3, 4, 5, 6].map((pr) => record(pr, sol)), record(7)])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.match(
    lines[0],
    /^ROUTING-RECOMMEND row=impl-planned rank=1 candidate="codex gpt-6\.2-sol medium" verdict=- score=1 prs=6 merged=6 cost_per_pr_usd=\d+(?:\.\d+)? merge_minutes_median=60 ci_failures_per_pr=0 severe_per_pr=0 redispatch_ratio=0 limit=unknown top=yes$/,
  )
  assert.match(lines[1], /candidate="claude claude-opus-5-5 medium" verdict="후보 밖" .* top=no$/)
  assert.equal(lines.at(-1), 'ROUTING-RECOMMEND-TOP row=impl-planned candidate="codex gpt-6.2-sol medium"')
})

test('순위를 받은 후보가 없으면 1등 줄이 none 이다', async () => {
  const result = await cli(['--row', 'impl-planned'], [record(1)])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim().split('\n').at(-1), 'ROUTING-RECOMMEND-TOP row=impl-planned none')
})

test('기록이 더 좋은 후보 밖 모델과 이전 세대는 순위 없이 보이고 띄우기가 읽는 행 후보가 추천된다', async () => {
  const row = 'small-fix'
  const current = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }
  const outside = { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }
  const previous = { ...current, model: 'gpt-6.1-sol' }
  const records = [1, 2, 3, 4, 5, 6].flatMap((pr) => [record(pr, current, row, 2), record(pr + 6, outside, row), record(pr + 12, previous, row)])
  const result = await cli(['--row', row, '--json'], records)
  assert.equal(result.status, 0, result.stderr)
  const { candidates, top } = JSON.parse(result.stdout)
  assert.equal(top.model, current.model)
  assert.equal(top.score, 1)
  assert.ok(candidates.every((candidate: object) => !Object.hasOwn(candidate, 'limit_share_per_pr')))
  assert.equal(top.prs, 6)
  for (const worker of [outside, previous]) {
    const found = candidates.find((c: typeof top) => c.model === worker.model)
    assert.equal(found.verdict, '후보 밖')
    assert.equal(found.prs, 6)
    assert.equal(found.rank, null)
    assert.equal(found.score, null)
    assert.equal(found.top, false)
  }

  const specFile = join(dir, 'spec.md')
  const launchReject = ({ agent, model, effort }: typeof current) => {
    writeFileSync(specFile, `worker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${row}. 이유: 작은 수정이다.\n`)
    return selectionReject(specFile, ['--agent', agent, '--model', model, '--effort', effort], dir, false, false)
  }
  for (const worker of candidates.filter((c: { in_table: boolean }) => c.in_table)) {
    assert.equal(launchReject(worker), null)
  }
  assert.match(launchReject(outside) ?? '', /후보 밖/)
})

test('--row 가 없거나 모델 표에 없는 행이면 사용법 오류 2 로 끝난다', async () => {
  assert.equal((await cli([], [])).status, 2)
  const result = await cli(['--row', 'no-such-row'], [])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /모델 표에 없는 행이다: no-such-row/)
})

test('단가를 모르는 모델은 빠진 건수를 표시하고 같은 계열의 다른 모델 비용에 영향을 주지 않는다', async () => {
  const known = record(1, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' })
  const missing = record(2, known.dispatches[0].effective)
  missing.dispatches[0].effective = { ...missing.dispatches[0].effective, model: 'gpt-6-sol' }
  const result = await cli(['--row', 'impl-planned'], [known, missing])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /candidate="codex gpt-6-sol low" verdict="후보 밖".*cost_per_pr_usd="단가 없음".*cost_missing=1/)
  assert.match(result.stdout, /candidate="codex gpt-6\.2-sol low".*cost_per_pr_usd=[\d.]+ .*top=no$/m)
})

test('토큰이 없는 PR 건수는 단가가 없는 조각 수와 별도로 일반 출력과 JSON에 나타난다', async () => {
  const worker = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }
  const known = record(1, worker)
  const absent = record(2, worker)
  const rows = [known, { ...absent, tokens: null, dispatches: absent.dispatches.map((d) => ({ ...d, tokens: null })) }]
  const plain = await cli(['--row', 'impl-planned'], rows)
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /candidate="codex gpt-6\.2-sol medium".*cost_per_pr_usd=2.*cost_token_missing_prs=1/)
  assert.doesNotMatch(plain.stdout, /cost_missing=/)
  const json = await cli(['--row', 'impl-planned', '--json'], rows)
  assert.equal(json.status, 0, json.stderr)
  const candidate = JSON.parse(json.stdout).candidates.find((c: { model: string }) => c.model === worker.model)
  assert.equal(candidate.cost_token_missing_prs, 1)
  assert.deepEqual(candidate.cost_per_pr, { value: 2 })
})

test('진입점이 orch routing recommend 를 이 스크립트에 같은 인자로 넘긴다', async () => {
  const r = await throughEntry((start) => orch(['routing', 'recommend', '--row', 'impl-planned', '--json'], start), dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [['routing/routing-recommend.ts', ['--row', 'impl-planned', '--json']]],
  )
})
