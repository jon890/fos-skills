// orch 가 만든 board.ts 명령 인자를 보드 동작으로 옮기는 변환(lib/board-file.ts 의 boardOp)과 프로세스 없는 단계 조회(lib/board.ts 의 itemSteps),
// 저장소가 직접 하는 칸 꼴 검사를 본다. 보드는 임시 파일이고 외부 서비스에 닿지 않는다
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { transact } from '../../../modules/work-board/store.ts'
import { boardOp, boardOps } from '../scripts/lib/board-file.ts'
import { itemSteps, taggedItemSteps } from '../scripts/lib/board.ts'

const BOARD_TS = fileURLToPath(new URL('../../../extensions/work-board/bin/board.ts', import.meta.url))

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'board-file-ops-'))
  file = join(dir, 'board.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const write = (items: unknown[]) => writeFileSync(file, JSON.stringify({ items }))

describe('boardOp: orch 의 명령 인자를 보드 동작으로', () => {
  test('set 의 상태, 칸, 통째 저장, 업무 번호 두 꼴, 자동 반영 표시를 옮기고 지문 옵션은 버린다', () => {
    assert.deepEqual(boardOp(['set', 'a', 'done', '--worktree', '', '--auto', 'merge:7']),
      { kind: 'set', id: 'a', auto: { kind: 'merge', pr: '7', extend: false }, status: 'done', fields: { worktree: '' }, detail: undefined, fill: undefined })
    assert.deepEqual(boardOp(['set', 'a', '--detail', '1. PR', '--detail', '✓ 2. 머지', '--if-rev', 'abc']),
      { kind: 'set', id: 'a', auto: undefined, status: undefined, fields: {}, detail: ['1. PR', '✓ 2. 머지'], fill: undefined })
    assert.deepEqual(boardOp(['set', 'a', '--pr', '7, 9', '--branch', 'feat/x', '--fill', '--task-ref=T-1']).fields, { pr: '7, 9', branch: 'feat/x', 'task-ref': 'T-1' })
    assert.equal(boardOp(['set', 'a', '--fill', '--task-ref', 'T-1']).fill, true)
    assert.deepEqual(boardOp(['set', 'a', 'doing', '--auto-extend', 'link:5']).auto, { kind: 'link', pr: '5', extend: true })
  })

  test('board-sync 와 board-follow 가 만드는 나머지 명령 꼴을 옮긴다', () => {
    assert.deepEqual(boardOp(['step', 'a', '3']), { kind: 'step', id: 'a', auto: undefined, number: '3' })
    assert.deepEqual(boardOp(['step-edit', 'a', '2', '2. PR #7 머지']), { kind: 'step-edit', id: 'a', auto: undefined, number: '2', text: '2. PR #7 머지' })
    assert.deepEqual(boardOp(['worker-add', 'a', 'impl', '--worktree', 'wt', '--dispatch', 'd1']), { kind: 'worker-add', id: 'a', auto: undefined, role: 'impl', fields: { worktree: 'wt' }, dispatch: 'd1' })
    assert.deepEqual(boardOp(['worker-end', 'a', 'lost', '--worktree', 'wt', '--clear']), { kind: 'worker-end', id: 'a', auto: undefined, result: 'lost', dispatch: undefined, worktree: 'wt', clear: true })
    assert.deepEqual(boardOp(['worker-link', 'a', '--worktree', 'wt', '--pr', '7']), { kind: 'worker-link', id: 'a', auto: undefined, worktree: 'wt', pr: '7' })
    assert.deepEqual(boardOp(['feature-advance', 'a', '--pr', '7', '--done', '1,2', '--status', 'doing', '--add', '[ask] 기능 verify', '--final', '--feature', 'docs/features/x', '--feature-repo', '/r', '--if-rev', 'r', '--if-pr-rev', 'p', '--auto', 'link:7']),
      { kind: 'feature-advance', id: 'a', auto: { kind: 'link', pr: '7', extend: false }, status: 'doing', done: '1,2', pr: '7', report: undefined, add: '[ask] 기능 verify', final: true, feature: 'docs/features/x', featureRepo: '/r', prRows: undefined, design: undefined, prRow: undefined, repo: undefined, guard: {} })
    assert.deepEqual(boardOp(['pr-row-merge', 'a', '--pr', '7', '--repo', '/r', '--if-pr-rev', 'p']), { kind: 'pr-row-merge', id: 'a', auto: undefined, pr: '7', repo: '/r' })
    assert.deepEqual(boardOp(['pr-rows-apply', 'a', '--pr-rows', '[]', '--design', 'c1', '--pr', '7', '--if-design', '', '--auto', 'link:7']),
      { kind: 'pr-rows-apply', id: 'a', auto: { kind: 'link', pr: '7', extend: false }, prRows: '[]', design: 'c1', pr: '7' })
  })

  test('모르는 명령, 모르는 옵션, 쓰지 않는 옵션, 값 없는 옵션은 예외로 알린다', () => {
    for (const argv of [['del', 'a'], ['set', 'a', '--nope', 'x'], ['step', 'a', '1', '--dispatch', 'd'], ['set', 'a', '--pr'], ['set', 'a', 'gone'], ['step', 'a', '1', '2']]) {
      assert.throws(() => boardOp(argv), /board 동작으로 옮기지 못했다/, argv.join(' '))
    }
  })
})

describe('transact 와 함께: 한 항목의 동작 묶음', () => {
  test('둘째 동작이 거절되면 첫째도 남지 않고 파일 바이트가 그대로다(REQ1)', () => {
    write([{ id: 'a', status: 'doing', worktree: 'wt', details: ['1. 구현'] }])
    const before = readFileSync(file, 'utf8')
    const result = transact(file, () => boardOps([['set', 'a', '--worktree', ''], ['step', 'a', '9']]))
    assert.equal(result.ok, false)
    assert.equal(readFileSync(file, 'utf8'), before)
    const done = transact(file, () => boardOps([['set', 'a', '--worktree', ''], ['step', 'a', '1']]))
    assert.equal(done.ok, true)
    const item = JSON.parse(readFileSync(file, 'utf8')).items[0]
    // 빈 값은 칸을 지운다(board.ts set 과 같다)
    assert.equal('worktree' in item, false)
    assert.deepEqual(item.details, [{ text: '1. 구현', done: true }])
  })

  test('지문 없이 넘긴 feature-advance 와 머지 반영 표시가 붙은 단계 끝냄이 거절되지 않고 반영된다', () => {
    write([{ id: 'a', status: 'doing', feature: 'docs/features/a', pr: 77,
      workers: [{ worktree: 'w', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
      details: [{ text: '1. 기능 technical-design', done: false }, { text: '2. 정리', done: false }] }])
    const result = transact(file, () => boardOps([
      ['feature-advance', 'a', '--pr', '77', '--done', '1', '--status', 'doing', '--auto', 'merge:77'],
      ['step', 'a', '2', '--auto', 'merge:77'],
    ]))
    assert.equal(result.ok, true, JSON.stringify(result))
    const item = JSON.parse(readFileSync(file, 'utf8')).items[0]
    assert.deepEqual(item.details.slice(0, 2).map((line: { done: boolean }) => line.done), [true, true])
  })

  test('저장소가 set 과 worker-add 의 진행률과 사건 단계 꼴을 board.ts 와 같은 글로 거절한다', () => {
    write([{ id: 'a', status: 'decide', details: ['1. 구현'] }])
    const before = readFileSync(file, 'utf8')
    const progress = transact(file, () => boardOps([['set', 'a', '--progress', '2-5']]))
    assert.deepEqual(progress.ok ? null : progress.refusal, { kind: 'invalid', message: '--progress 는 끝낸단계/전체단계 (예: 2/5) 나 auto 다: 2-5', at: 0 })
    const stages = transact(file, () => boardOps([['set', 'a', '--stages', 'merge']]))
    assert.equal(stages.ok ? null : stages.refusal.message, '--stages 는 사건=단계번호를 쉼표로 이은 값이다(예: pr=1,merge=2). 사건은 pr, merge, deploy, release 다: merge')
    const row = transact(file, () => [{ kind: 'worker-add', id: 'a', role: 'impl', fields: { worktree: 'wt', progress: 'x' } }])
    assert.equal(row.ok ? null : row.refusal.kind, 'invalid')
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.equal(transact(file, () => boardOps([['set', 'a', '--progress', '1/2', '--stages', 'pr=1,merge=2']])).ok, true)
    assert.equal(transact(file, () => boardOps([['set', 'a', '--progress', 'auto']])).ok, true)
  })
})

describe('itemSteps: 프로세스 없는 단계 조회', () => {
  test('문자열 줄과 끝남 값이 섞인 항목에서 board.ts steps 와 같은 목록을 내고 항목은 바꾸지 않는다', () => {
    const item = { id: 'a', status: 'doing', details: ['1. 구현', { text: '2. 리뷰 (#7 merge)', done: true }, '남은 일: PR 9'], next: ['3. 배포'] }
    write([item])
    const cli = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', BOARD_TS, 'steps', 'a', '--file', file], { encoding: 'utf8' })
    assert.equal(cli.status, 0, cli.stderr)
    const snapshot = JSON.stringify(item)
    assert.deepEqual(itemSteps(item), JSON.parse(cli.stdout))
    assert.equal(JSON.stringify(item), snapshot)
    assert.deepEqual(taggedItemSteps(item).map((step) => step.number), [2])
    assert.deepEqual(taggedItemSteps({ id: 'b', details: ['1. 구현'] }), [])
  })
})
