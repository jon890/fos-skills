// orch ci log 의 순수 함수와 진입점. 진입점은 가짜 gh 와 임시 git 저장소로 돌린다.
// 계약은 docs/features/orch-ci-log/spec.md 와 design.md 다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanLog, parseTarget, pickLines, splitChecks } from '../scripts/core/ci-log.ts'

const ESC = '\x1b'
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/u

// 2026-12-06 에 받은 이 저장소의 실패 job 로그(실행 47610731812, Tests shard 2)를 줄였다. 색 코드와 시각 도장은 원래 꼴이다
export const FAILED_LOG = [
  `2026-12-06T04:58:10.1000000Z ${ESC}[36;1m##[group]Run node scripts/run-tests.ts --shard 2/2${ESC}[0m`,
  '2026-12-06T04:58:10.2000000Z 결과 폴더: /home/runner/work/_temp/run-tests (node 파일 197개, 동시 4개, shard 2/2)',
  '2026-12-06T05:02:33.1268928Z 통과 skills/orch/tests/lib-refresh.spec.ts 2.3s',
  `2026-12-06T05:02:40.0000000Z ${ESC}[31m실패 skills/orch/tests/golden.spec.ts 22.1s (테스트 실패) 로그: /home/runner/work/_temp/run-tests/node.log${ESC}[0m`,
  '2026-12-06T05:05:56.6650319Z 결과: 통과 196, 실패 1, 전체 197, 걸린 시간 445.6s',
  '2026-12-06T05:05:56.6705894Z ##[error]Process completed with exit code 1.\r',
  '2026-12-06T05:05:56.6776585Z ##[group]Run actions/upload-artifact@v4',
].join('\n')

export const PASSED_LOG = [
  '2026-12-06T04:58:10.1000000Z ##[group]Run node scripts/run-tests.ts',
  '2026-12-06T05:02:33.1268928Z 통과 skills/orch/tests/lib-refresh.spec.ts 2.3s',
  '2026-12-06T05:05:56.6650319Z 결과: 통과 197, 실패 0, 전체 197, 걸린 시간 445.6s',
  '2026-12-06T05:05:56.6776585Z ##[endgroup]',
].join('\n')

test('색 코드와 시각 도장, 제어 문자를 지운다', () => {
  const clean = cleanLog(`${FAILED_LOG}\n${ESC}]0;title\x07bell\x07 ${ESC}(B끝\x00`)
  assert.doesNotMatch(clean, CONTROL)
  assert.ok(!clean.includes(ESC))
  assert.match(clean, /^##\[group\]Run node/mu)
  assert.ok(!/^\d{4}-\d{2}-\d{2}T/mu.test(clean))
  assert.ok(clean.includes('bell 끝'))
})

test('실패 로그에서 실패 줄만 고른다', () => {
  const picked = pickLines(cleanLog(FAILED_LOG))
  assert.equal(picked.tail, false)
  assert.deepEqual(picked.lines, [
    '실패 skills/orch/tests/golden.spec.ts 22.1s (테스트 실패) 로그: /home/runner/work/_temp/run-tests/node.log',
    '결과: 통과 196, 실패 1, 전체 197, 걸린 시간 445.6s',
    '##[error]Process completed with exit code 1.',
  ])
})

test('node:test, TypeScript, jest 의 실패 꼴을 고른다', () => {
  const log = ['ok 1 - 통과', 'not ok 2 - 취소는 소유자만', '  ✖ 반복 취소 (3ms)', 'AssertionError [ERR_ASSERTION]: Expected values', 'src/a.ts(3,1): error TS2345: Argument', 'FAIL src/b.test.ts', '  ● 묶음 › 이름', 'Error: boom', '# fail 2', '# pass 1'].join('\n')
  assert.deepEqual(pickLines(log).lines, ['not ok 2 - 취소는 소유자만', '  ✖ 반복 취소 (3ms)', 'AssertionError [ERR_ASSERTION]: Expected values', 'src/a.ts(3,1): error TS2345: Argument', 'FAIL src/b.test.ts', '  ● 묶음 › 이름', 'Error: boom', '# fail 2'])
})

test('통과 로그에서는 고를 줄이 없어 끝 줄만 낸다', () => {
  const picked = pickLines(cleanLog(PASSED_LOG))
  assert.equal(picked.tail, true)
  assert.ok(!picked.lines.some((line) => /^실패 |##\[error\]/u.test(line)))
})

test('알려진 꼴이 없는 실패 로그는 끝 줄을 낸다', () => {
  const log = Array.from({ length: 100 }, (_, i) => `줄 ${i}`).join('\n') + '\n\n'
  const picked = pickLines(log, { tail: 40 })
  assert.equal(picked.tail, true)
  assert.equal(picked.lines.length, 40)
  assert.equal(picked.lines[0], '줄 60')
  assert.equal(picked.lines.at(-1), '줄 99')
})

test('고른 줄이 상한을 넘으면 남은 수 한 줄로 줄인다', () => {
  const log = Array.from({ length: 70 }, (_, i) => `not ok ${i + 1} - t${i}`).join('\n')
  const picked = pickLines(log)
  assert.equal(picked.lines.length, 61)
  assert.equal(picked.lines.at(-1), '… 10줄 더(LOG 파일)')
})

test('인자는 PR 번호, job 주소, --job 번호로 푼다', () => {
  assert.deepEqual(parseTarget(undefined, undefined), { kind: 'branch' })
  assert.deepEqual(parseTarget('812', undefined), { kind: 'pr', number: '812' })
  assert.deepEqual(parseTarget('#812', undefined), { kind: 'pr', number: '812' })
  assert.deepEqual(parseTarget('https://github.com/o/r/actions/runs/11/job/22', undefined), { kind: 'job', host: 'github.com', slug: 'o/r', run: '11', job: '22' })
  assert.deepEqual(parseTarget(undefined, '22'), { kind: 'job-id', job: '22' })
  assert.deepEqual(parseTarget(undefined, 'https://ghe.example.com/o/r/actions/runs/11/job/22'), { kind: 'job', host: 'ghe.example.com', slug: 'o/r', run: '11', job: '22' })
  assert.equal(typeof parseTarget('812', '22'), 'string')
  assert.equal(typeof parseTarget('https://github.com/o/r/pull/3', undefined), 'string')
  assert.equal(typeof parseTarget(undefined, 'abc'), 'string')
})

test('롤업을 실패 job, 외부 실패, 진행 중으로 나눈다', () => {
  const run = (id: number, job: number) => `https://github.com/o/r/actions/runs/${id}/job/${job}`
  const rollup = [
    { __typename: 'CheckRun', name: 'Tests shard 1', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: run(1, 10), workflowName: 'CI', startedAt: '2026-12-06T00:00:00Z' },
    { __typename: 'CheckRun', name: 'Tests shard 2', status: 'IN_PROGRESS', conclusion: null, detailsUrl: run(1, 11), workflowName: 'CI', startedAt: '2026-12-06T00:00:00Z' },
    { __typename: 'CheckRun', name: 'Lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: run(1, 12), workflowName: 'CI', startedAt: '2026-12-06T00:00:00Z' },
    { __typename: 'StatusContext', context: 'jenkins', state: 'FAILURE', targetUrl: 'https://ci.example.com/7' },
    { __typename: 'StatusContext', context: 'deploy-preview', state: 'PENDING', targetUrl: 'https://ci.example.com/8' },
    { __typename: 'CheckRun', name: 'other-app', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://other.example.com/x', startedAt: '2026-12-06T00:00:00Z' },
    { __typename: 'CheckRun', name: 'fork', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/x/y/actions/runs/5/job/6', startedAt: '2026-12-06T00:00:00Z' },
  ]
  assert.deepEqual(splitChecks(rollup, undefined, 'github.com', 'o/r'), {
    failedJobs: [{ name: 'Tests shard 1', conclusion: 'FAILURE', url: run(1, 10), run: '1', job: '10' }],
    external: [{ name: 'jenkins', url: 'https://ci.example.com/7' }, { name: 'other-app', url: 'https://other.example.com/x' }, { name: 'fork', url: 'https://github.com/x/y/actions/runs/5/job/6' }],
    pending: ['Tests shard 2', 'deploy-preview'],
  })
})
