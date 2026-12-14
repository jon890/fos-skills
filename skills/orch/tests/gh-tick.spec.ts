// 틱 안에서 gh 연결 실패가 한 번 나면 그 틱의 다음 gh() 는 실행 없이 건너뜀 표시(skipped)로 끝난다.
// GitHub 포트의 gh 구현은 이 표시를 실패 종류 skipped 로 읽는다(lib/github/gh-port.ts 의 failureOf).

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gh, GH_TICK_SKIPPED, ghBin } from '../scripts/lib/github/gh.ts'
import { withGhTick } from '../scripts/lib/github/gh-tick.ts'
import { failureOf } from '../scripts/lib/github/gh-port.ts'
import { runProcess, withRun } from '../scripts/lib/proc.ts'
import type { RunOptions } from '../scripts/lib/proc.ts'

process.env.ORCH_GH_CACHE = '0'

const OFFLINE = { code: 1, stdout: '', stderr: 'error connecting to api.github.com\n', timedOut: false }

test('틱 안에서 연결 실패 뒤 다음 gh() 는 실행 없이 skipped 로 끝나고 gh 구현은 이를 건너뜀으로 읽는다', async () => {
  const ran: string[][] = []
  const results = await withGhTick(async () => withRun((argv: string[], opts?: RunOptions) => {
    if (argv[0] !== ghBin()) return runProcess(argv, opts)
    ran.push(argv)
    return OFFLINE
  }, () => [gh(['pr', 'view', '5'], { cache: false }), gh(['pr', 'view', '6'], { cache: false })]))
  assert.equal(ran.length, 1, '연결 실패 뒤의 gh 를 실행했다')
  assert.equal(results[0].skipped, undefined)
  assert.deepEqual(results[1], { code: 1, stdout: '', stderr: GH_TICK_SKIPPED, timedOut: false, skipped: true })
  assert.equal(failureOf(['pr', 'view', '6'], results[1])?.kind, 'skipped')
  assert.equal(failureOf(['pr', 'view', '5'], results[0])?.kind, 'exit')
})

test('틱 밖에서는 연결 실패 뒤에도 다음 gh() 를 실행한다', () => {
  let ran = 0
  withRun((argv: string[], opts?: RunOptions) => {
    if (argv[0] !== ghBin()) return runProcess(argv, opts)
    ran++
    return OFFLINE
  }, () => [gh(['pr', 'view', '5'], { cache: false }), gh(['pr', 'view', '6'], { cache: false })])
  assert.equal(ran, 2)
})
