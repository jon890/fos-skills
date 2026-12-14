// board-release.ts 를 임시 git 저장소, 임시 보드, GitHub 메모리 모델, 저장소의 실제 extensions/work-board/bin/board.ts 로 돌려 본다. GitHub 에는 닿지 않는다.
//
// 메모리 모델은 states[N] 을 PR N 의 사실로 둔다. 없는 번호는 조회 실패다. 스크립트는 memory-main.ts 로 띄운다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { PrFacts } from '../lib/github/types.ts'
import { memoryCalls, writeMemorySpec } from '../../tests/fixtures/github-spec.ts'

const SCRIPT = fileURLToPath(new URL('./board-release.ts', import.meta.url))
const RUNNER = fileURLToPath(new URL('../../tests/fixtures/memory-main.ts', import.meta.url))

type Json = Record<string, unknown>
type Result = { code: number | null; stdout: string; stderr: string }

let tmp: string
let board: string
let states: Record<string, PrFacts>
let commits: Record<string, string>
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'board-release-')))
  board = join(tmp, 'board.json')
  states = {}
  // feature 는 릴리스 전에 머지한 PR, release 는 릴리스 PR 의 머지, later 는 릴리스 뒤에 머지한 PR 이다
  git('init', '-q', '-b', 'main')
  commits = {}
  for (const name of ['feature', 'release', 'later']) {
    git('commit', '-q', '--allow-empty', '-m', name)
    commits[name] = git('rev-parse', 'HEAD')
  }
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function git(...args: string[]): string {
  const done = spawnSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout.trim()
}

function release(items: Json[], args: string[]): { code: number | null; board: Record<string, Json>; result: Result } {
  writeMemorySpec(join(tmp, 'github.json'), { state: { prs: states } })
  writeFileSync(board, JSON.stringify({ items }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
    GIT_CEILING_DIRECTORIES: dirname(tmp),
    GITHUB_MEMORY: join(tmp, 'github.json'),
    GITHUB_MEMORY_CALLS: join(tmp, 'github-calls.jsonl'),
    FAKE_GH_CALLS: join(tmp, 'gh-calls.log'),
  }
  delete env.ORCH_DIR
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', RUNNER, SCRIPT, '--board', board, '--repo', tmp, ...args], { env, cwd: tmp, encoding: 'utf8' })
  assert.equal(existsSync(join(tmp, 'gh-calls.log')), false, '포트를 거치지 않은 gh 호출이 없다')
  const result = { code: done.status, stdout: done.stdout, stderr: done.stderr }
  const loaded = (JSON.parse(readFileSync(board, 'utf8')) as { items: Json[] }).items
  return { code: result.code, board: Object.fromEntries(loaded.map((item) => [String(item.id), item])), result }
}

const step = (text: string, done: boolean): Json => ({ text, done })
const four = (doneUpTo: number) => ['1. PR', '2. 머지', '3. 배포', '4. 릴리스'].map((text, i) => step(text, i < doneUpTo))
const STAGES = 'pr=1,merge=2,deploy=3,release=4'

describe('board-release', () => {
  test('같은 PR 이 여러 항목에 있어도 한 번만 조회한다', () => {
    states['100'] = { state: 'MERGED', mergeCommit: { oid: commits.release } }
    states['7'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    const r = release(
      [
        { id: 'a', status: 'doing', pr: 7, stages: STAGES, details: four(3) },
        { id: 'b', status: 'doing', details: [step('1. 릴리스 (#7 release)', false)] },
      ],
      ['--release', '100', '--dry-run'],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stdout, /step a 4/)
    assert.match(r.result.stdout, /step b 1/)
    assert.deepEqual(
      memoryCalls(join(tmp, 'github-calls.jsonl')).map((call) => [call.method, call.args[0]]),
      [
        ['pulls.viewJson', '100'],
        ['pulls.viewJson', '7'],
      ],
    )
  })
  test('릴리스 PR 의 커밋이 품은 PR 의 항목만 [release] 단계까지 끝내고 done 으로 바꾼다', () => {
    states['100'] = { state: 'MERGED', mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states['7'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    states['8'] = { state: 'MERGED', mergeCommit: { oid: commits.later } }
    states['9'] = { state: 'OPEN', mergeCommit: null }
    const r = release(
      [
        { id: 'in', status: 'doing', pr: 7, 'merged-pr': 7, stages: STAGES, details: [...four(2), step('남은 일: PR #6', false)] },
        { id: 'after', status: 'doing', pr: 8, stages: STAGES, details: four(2) },
        { id: 'open', status: 'doing', pr: 9, stages: STAGES, details: four(1) },
        { id: 'legacy', status: 'doing', pr: 7, details: [step('1. 구현', false)] },
      ],
      ['--release', '#100'],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.in.status, 'done')
    assert.deepEqual(r.board.in.details, four(4))
    assert.equal(r.board.after.status, 'doing')
    assert.deepEqual(r.board.after.details, four(2))
    assert.deepEqual(r.board.open.details, four(1))
    assert.deepEqual(r.board.legacy.details, [step('1. 구현', false)])
    assert.match(r.result.stdout, /board-release: in$/m)
  })

  test('끝나지 않은 후속 묶음 단계가 있어도 수동 단계로 세지 않고 릴리스 반영이 done 으로 바꾼다', () => {
    states['100'] = { state: 'MERGED', mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states['7'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    const details = [...four(3), step('5. PR (wb)', false), step('6. 머지 (wb)', false)]
    const workers = [{ role: 'follow', worktree: 'wb', branch: 'feat/b', dispatch: 'd', pr: 9, stages: 'pr=5,merge=6', status: 'working', at: '2026-01-03', endedAt: null }]
    const r = release([{ id: 'a', status: 'doing', pr: 7, 'merged-pr': '9, 7', stages: STAGES, details, workers }], ['--release', '100'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, true, true, true, true, true],
    )
  })

  test('열린 후속 PR 이 pr 칸에 남았으면 앞 PR 의 릴리스로 항목 전체를 끝내지 않는다', () => {
    states['100'] = { state: 'MERGED', mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states['7'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    states['9'] = { state: 'OPEN', mergeCommit: null }
    const details = [...four(3), step('5. PR (wb)', true), step('6. 머지 (wb)', false)]
    const workers = [{ role: 'follow', worktree: 'wb', branch: 'feat/b', dispatch: 'd', pr: 9, stages: 'pr=5,merge=6', status: 'working', at: '2026-01-03', endedAt: null }]
    const item = { id: 'a', status: 'doing', pr: '7, 9', 'merged-pr': 7, stages: STAGES, details, workers }
    for (const args of [
      ['--release', '100'],
      ['--pr', '7'],
    ]) {
      const r = release([item], args)
      assert.equal(r.code, 0, r.result.stderr)
      assert.equal(r.board.a.status, 'doing', args.join(' '))
      assert.deepEqual(r.board.a.details, details, args.join(' '))
    }
  })

  test('남은 PR 도 모두 릴리스에 들었으면 항목을 끝낸다', () => {
    states['100'] = { state: 'MERGED', mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states['7'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    states['9'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    const details = [...four(3), step('5. PR (wb)', true), step('6. 머지 (wb)', false)]
    const workers = [{ role: 'follow', worktree: 'wb', branch: 'feat/b', dispatch: 'd', pr: 9, stages: 'pr=5,merge=6', status: 'done', at: '2026-01-03', endedAt: '2026-01-04' }]
    const r = release([{ id: 'a', status: 'doing', pr: '7, 9', stages: STAGES, details, workers }], ['--release', '100'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(
      (r.board.a.details as Json[]).map((d) => d.done),
      [true, true, true, true, true, true],
    )
  })

  test('짧은 출력은 BOARD <id> release 와 BOARD-RELEASE 판정 줄이다', () => {
    states['100'] = { state: 'MERGED', mergeCommit: { oid: commits.release }, headRefOid: commits.release }
    states['7'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    process.env.ORCH_OUTPUT = 'short'
    try {
      const r = release([{ id: 'in', status: 'doing', pr: 7, 'merged-pr': 7, stages: STAGES, details: four(2) }], ['--release', '#100'])
      assert.equal(r.code, 0, r.result.stderr)
      assert.deepEqual(r.result.stdout.trim().split('\n'), ['BOARD in release PR 7 done', 'BOARD-RELEASE 1'])
    } finally {
      delete process.env.ORCH_OUTPUT
    }
  })

  test('--pr 은 pr 칸이나 merged-pr 칸에 그 번호가 든 항목을 끝낸다', () => {
    const r = release(
      [
        { id: 'a', status: 'doing', 'merged-pr': '5, 7', stages: STAGES, details: four(3) },
        { id: 'b', status: 'doing', pr: 8, stages: STAGES, details: four(3) },
      ],
      ['--pr', '7'],
    )
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.equal(r.board.b.status, 'doing')
  })

  test('--dry-run 은 보드를 고치지 않고 부를 명령을 낸다', () => {
    const r = release([{ id: 'a', status: 'doing', pr: 7, stages: STAGES, details: four(3) }], ['--pr', '7', '--dry-run'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, four(3))
    assert.match(r.result.stdout, /^a -> done \(PR #7\)\n {2}step a 4\n/)
  })

  test('--release 와 --pr 을 함께 주거나 둘 다 주지 않으면 사용법 오류다', () => {
    for (const args of [[], ['--release', '1', '--pr', '2'], ['--pr', 'x']]) {
      const r = release([], args)
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.result.stderr}`)
    }
  })

  test('릴리스 PR 을 읽지 못하면 1 로 끝나고 보드를 고치지 않는다', () => {
    const r = release([{ id: 'a', status: 'doing', pr: 7, stages: STAGES, details: four(3) }], ['--release', '100'])
    assert.equal(r.code, 1)
    assert.deepEqual(r.board.a.details, four(3))
  })

  test('설정 파일의 board 절이 틀리면 사용법 오류다', () => {
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify({ board: { done_after: 'later' } }))
    const r = release([], ['--pr', '7'])
    assert.equal(r.code, 2, r.result.stderr)
  })
})

describe('손으로 쓴 release 단계', () => {
  const details = [step('1. 반영 (#7 release)', false), step('2. 다른 반영 (#8 release)', false), step('3. 사람이 확인', false)]
  test('--pr 은 수동 항목과 next 의 지정 PR 단계만 끝낸다', () => {
    const r = release(
      [
        { id: 'g', status: 'doing', next: details },
        { id: 'a', status: 'doing', pr: 9, details },
      ],
      ['--pr', '7'],
    )
    assert.equal(r.code, 0, r.result.stderr)
    const want = details.map((d, i) => ({ ...d, done: i === 0 }))
    assert.deepEqual(r.board.g.next, want)
    assert.deepEqual(r.board.a.details, want)
    assert.equal(r.board.g.status, 'doing')
    assert.equal(r.board.a.status, 'doing')
  })
  test('--release 는 릴리스 커밋이 포함한 PR 의 단계만 끝낸다', () => {
    states['100'] = { state: 'MERGED', mergeCommit: { oid: commits.release } }
    states['7'] = { state: 'MERGED', mergeCommit: { oid: commits.feature } }
    states['8'] = { state: 'MERGED', mergeCommit: { oid: commits.later } }
    const r = release([{ id: 'g', status: 'doing', details }], ['--release', '100'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(
      r.board.g.details,
      details.map((d, i) => ({ ...d, done: i === 0 })),
    )
  })
  test('dry-run 은 보드를 바꾸지 않는다', () => {
    const r = release([{ id: 'g', status: 'doing', details }], ['--pr', '7', '--dry-run'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.g.details, details)
    assert.match(r.result.stdout, /step g 1/)
  })
})

test('옛 목표 항목도 진행 중처럼 릴리스 단계를 끝낸다', () => {
  const r = release([{ id: 'old', status: 'goal', pr: 7, stages: 'release=1', details: ['1. 릴리스'] }], ['--pr', '7'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.old.status, 'done')
  assert.equal(r.board.old.details[0].done, true)
})
