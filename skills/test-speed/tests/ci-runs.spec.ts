// test-speed 의 CI 실행 지표 스크립트(scripts/ci-runs.ts) 테스트.
// 인자, 시간 계산, 표를 gh api 꼴의 메모리 값으로 본다. 프로세스를 띄우지 않는다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parseArgs, render, summarize, type JobJson, type RunJson } from '../scripts/ci-runs.ts'

const RUN: RunJson = { id: 7, name: 'CI', conclusion: 'success', run_started_at: '2026-12-14T00:00:00Z', run_attempt: 2 }
const t = (s: number) => new Date(Date.parse(RUN.run_started_at) + s * 1000).toISOString()
const JOBS: JobJson[] = [
  { name: 'unit', conclusion: 'success', created_at: t(0), started_at: t(5), completed_at: t(105) },
  { name: 'e2e', conclusion: 'success', created_at: t(0), started_at: t(60), completed_at: t(300) },
  { name: 'lint', conclusion: 'skipped', created_at: t(0), started_at: t(0), completed_at: t(310) },
]

describe('인자', () => {
  test('run id 여러 개와 --repo, --no-jobs 를 읽고, id 가 없거나 꼴이 틀리면 오류 문장을 낸다', () => {
    assert.deepEqual(parseArgs(['--repo', 'o/r', '--no-jobs', '1', '2']), { repo: 'o/r', jobs: false, ids: ['1', '2'] })
    assert.match(parseArgs([]) as string, /run id/)
    assert.match(parseArgs(['--repo', 'git@host:o/r', '1']) as string, /OWNER\/REPO/)
    assert.match(parseArgs(['abc']) as string, /모르는 인자/)
  })
})

describe('시간 계산', () => {
  test('전체는 실행 시작부터 건너뛴 job 을 포함한 마지막 job 끝, 대기는 가장 긴 값, runner 합은 건너뛴 job 을 뺀 실행 시간 합이다', () => {
    const s = summarize(RUN, JOBS)
    assert.equal(s.total, 310)
    assert.equal(s.maxWait, 60)
    assert.equal(s.runner, 340)
    assert.deepEqual(
      s.jobs.map((j) => [j.name, j.wait, j.seconds]),
      [
        ['unit', 5, 100],
        ['e2e', 60, 240],
        ['lint', 0, 0],
      ],
    )
  })

  test('끝나지 않은 job 은 실행 시간 0 이고 결과는 진행 중으로 낸다', () => {
    const s = summarize({ ...RUN, conclusion: null }, [{ name: 'x', conclusion: null, created_at: t(0), started_at: t(3), completed_at: null }])
    assert.equal(s.conclusion, '진행 중')
    assert.equal(s.total, 0)
    assert.deepEqual(s.jobs[0], { name: 'x', conclusion: '진행 중', wait: 3, seconds: 0 })
  })
})

describe('표', () => {
  test('실행 요약 줄에 재시도 회차를 붙이고, job 표는 실행 시간이 긴 순서로 낸다', () => {
    const table = render([summarize(RUN, JOBS)], true)
    assert.match(table, /\| 7 \(재시도 2\) \| CI \| success \| 310s \| 60s \| 340s \| 3 \|/)
    assert.ok(table.indexOf('| e2e |') < table.indexOf('| unit |'))
    assert.ok(!render([summarize(RUN, JOBS)], false).includes('의 job'))
  })
})
