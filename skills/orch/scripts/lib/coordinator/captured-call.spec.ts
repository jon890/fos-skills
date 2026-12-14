// 짧은 스크립트를 함수로 부르는 경계(lib/coordinator/captured-call.ts)와, 그 경계로 부르는 orch-request, board-approval 이
// 자식 프로세스로 띄웠을 때와 같은 결과를 내는지 본다.

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { boardApproval } from '../../board/board-approval.ts'
import { orchRequest } from '../../request/orch-request.ts'
import { callCaptured, callCapturedAsync } from './captured-call.ts'
import { RECEIPT_ENV } from './main-guard-context.ts'
import { run } from '../proc.ts'

const REQUEST = fileURLToPath(new URL('../../request/orch-request.ts', import.meta.url))
const APPROVAL = fileURLToPath(new URL('../../board/board-approval.ts', import.meta.url))
const saved = { ORCH_DIR: process.env.ORCH_DIR, ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE }
let sandbox: string
let repo: string

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'captured-call-')))
  repo = join(sandbox, 'repo')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q', repo])
  mkdirSync(join(repo, '.orch'))
  process.env.ORCH_DIR = join(repo, '.orch')
  delete process.env.ORCA_TERMINAL_HANDLE
})
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(sandbox, { recursive: true, force: true })
})

function child(script: string, args: string[]) {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], { encoding: 'utf8', env: process.env, timeout: 60_000 })
  return { code: done.status, stdout: done.stdout, stderr: done.stderr, timedOut: false }
}

describe('함수로 부른 결과가 자식 프로세스와 같다', () => {
  test('orch-request: 사용법 오류, 받는 저장소 없음, 본문 파일 없음에서 종료 코드와 stdout, stderr 가 CLI 와 같다', () => {
    const missing = join(sandbox, 'missing-docs')
    const cases = [
      ['get', '--json'],
      ['get', '--to', missing, '--repo', repo, '--run', 'r1', '--delivery-id', 'd1', '--json'],
      ['send', '--to', missing, '--repo', repo, '--run', 'r1', '--title', '제목', '--body-file', join(sandbox, 'none.md'), '--delivery-id', 'd1', '--json'],
    ]
    for (const args of cases) assert.deepEqual(orchRequest(args, { timeoutMs: 60_000 }), child(REQUEST, args), args.join(' '))
  })

  test('board-approval: 기록 없는 카드 확인과 사용법 오류에서 종료 코드와 stdout, stderr 가 CLI 와 같다', async () => {
    for (const args of [['check', 'knowledge-2026-12-12', '--version', '1', '--repo', repo], ['check']]) {
      assert.deepEqual(await boardApproval(args, { timeoutMs: 60_000 }), child(APPROVAL, args), args.join(' '))
    }
  })
})

describe('경계', () => {
  test('호출 안에서 쓴 stdout, stderr 는 결과로만 모이고, 예외는 그대로 던진다', () => {
    const got = callCaptured(
      () => {
        process.stdout.write('나감\n')
        process.stderr.write('오류\n')
        return 3
      },
      { timeoutMs: 10_000 },
    )
    assert.deepEqual(got, { code: 3, stdout: '나감\n', stderr: '오류\n', timedOut: false })
    assert.throws(
      () =>
        callCaptured(
          () => {
            throw new Error('깨짐')
          },
          { timeoutMs: 10_000 },
        ),
      /깨짐/,
    )
  })

  test('시간 한도를 넘긴 명령 실행은 자식을 끊었을 때처럼 124 와 timedOut 이다. 스크립트가 한도 오류를 잡아 1 로 끝나도 같다', async () => {
    assert.deepEqual(
      callCaptured(() => run(['sleep', '5']).code, { timeoutMs: 200 }),
      { code: 124, stdout: '', stderr: '', timedOut: true },
    )
    const caught = await callCapturedAsync(
      async () => {
        try {
          run(['sleep', '5'])
          return 0
        } catch {
          process.stderr.write('잡음\n')
          return 1
        }
      },
      { timeoutMs: 200 },
    )
    assert.equal(caught.code, 124)
    assert.equal(caught.timedOut, true)
  })

  test('호출이 남긴 메인 가드 우회 영수증 환경 변수는 끝나면 원래 값으로 돌아간다', () => {
    const before = process.env[RECEIPT_ENV]
    try {
      delete process.env[RECEIPT_ENV]
      callCaptured(
        () => {
          process.env[RECEIPT_ENV] = '{"남김":1}'
          return 0
        },
        { timeoutMs: 10_000 },
      )
      assert.equal(process.env[RECEIPT_ENV], undefined)
      process.env[RECEIPT_ENV] = '원래'
      callCaptured(
        () => {
          process.env[RECEIPT_ENV] = '{"남김":1}'
          return 0
        },
        { timeoutMs: 10_000 },
      )
      assert.equal(process.env[RECEIPT_ENV], '원래')
    } finally {
      if (before === undefined) delete process.env[RECEIPT_ENV]
      else process.env[RECEIPT_ENV] = before
    }
  })
})
