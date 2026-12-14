// 보드 저장소(modules/work-board/store.ts)의 트랜잭션을 임시 보드 파일로 본다. 프로세스를 띄우지 않는다.
// REQ1(전부 또는 전무)과 REQ2(읽은 뒤 바뀐 보드로 다시 계산)는 docs/features/board-store/spec.md 의 요구사항이다
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readBoard, readBoardOrEmpty, transact, type Board, type BoardOp } from '../../../modules/work-board/store.ts'
import { tempBoard, write } from './board-run.ts'

const withBoard = (body: (file: string) => void, ...items: Record<string, unknown>[]) => {
  const t = tempBoard()
  try {
    write(
      t.file,
      ...(items.length
        ? items
        : [
            { id: 'a', status: 'doing', next: ['1. 구현', '2. 머지'] },
            { id: 'b', status: 'wait', title: '옛 제목' },
          ]),
    )
    body(t.file)
  } finally {
    t.cleanup()
  }
}
const bytes = (file: string) => readFileSync(file, 'utf8')
const leftovers = (file: string) => readdirSync(join(file, '..')).filter((name) => name.endsWith('.lock') || name.includes('.claim.') || name.endsWith('.tmp'))
// 다른 사람이 잠금을 모른 채 b 의 제목을 고친다
const touchTitle = (file: string, title: string) => {
  const board = JSON.parse(bytes(file))
  board.items.find((one: { id: string }) => one.id === 'b').title = title
  writeFileSync(file, JSON.stringify(board))
}
const stepOp = (id: string, number: number): BoardOp => ({ kind: 'step', id, number })

test('셋째 동작이 없는 항목이면 앞 동작도 저장하지 않고 no-item 과 순번 2 로 거절한다', () =>
  withBoard((file) => {
    const before = bytes(file)
    const result = transact(file, () => [{ kind: 'set', id: 'b', fields: { owner: 'me' } }, stepOp('a', 1), stepOp('missing', 1)])
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.refusal.kind, 'no-item')
    assert.equal(!result.ok && result.refusal.at, 2)
    assert.equal(bytes(file), before)
    assert.deepEqual(leftovers(file), [])
  }))

test('계획 함수가 스스로 그만두거나 예외를 던지면 파일이 그대로이고 잠금이 남지 않는다', () =>
  withBoard((file) => {
    const before = bytes(file)
    const refused = transact(file, () => ({ refuse: { kind: 'retry-later', message: '다음에 다시 본다' } }))
    assert.deepEqual(refused, { ok: false, refusal: { kind: 'retry-later', message: '다음에 다시 본다' }, warnings: [] })
    assert.throws(
      () =>
        transact(file, () => {
          throw new Error('계획 실패')
        }),
      /계획 실패/,
    )
    assert.equal(bytes(file), before)
    assert.deepEqual(leftovers(file), [])
  }))

test('다른 쓰기가 잠금을 쥐고 있으면 기다린 뒤 busy 로 거절하고 파일이 그대로다', () =>
  withBoard((file) => {
    const before = bytes(file)
    writeFileSync(`${file}.lock`, 'other')
    const result = transact(file, () => [stepOp('a', 1)], { waitMs: 100 })
    assert.equal(!result.ok && result.refusal.kind, 'busy')
    assert.match(!result.ok ? result.refusal.message : '', /파일 잠금을/)
    assert.equal(bytes(file), before)
  }))

test('계획 함수를 부른 뒤 잠금을 모르는 쓰기가 끼면 다시 읽어 그 변경과 이번 동작을 함께 저장한다', () =>
  withBoard((file) => {
    let calls = 0
    const result = transact(file, () => {
      if (calls++ === 0) touchTitle(file, '사람이 고친 제목')
      return [stepOp('a', 1)]
    })
    assert.equal(result.ok && result.saved, true)
    assert.equal(calls, 2)
    const saved = readBoard(file)
    assert.equal(saved.items.find((one) => one.id === 'b')?.title, '사람이 고친 제목')
    assert.deepEqual(saved.items.find((one) => one.id === 'a')?.next, [
      { text: '1. 구현', done: true },
      { text: '2. 머지', done: false },
    ])
  }))

test('부를 때마다 파일이 바뀌면 두 번 다시 한 뒤 conflict 로 거절하고 마지막 변경이 남는다', () =>
  withBoard((file) => {
    let calls = 0
    const result = transact(file, () => {
      touchTitle(file, `고침 ${++calls}`)
      return [stepOp('a', 1)]
    })
    assert.equal(!result.ok && result.refusal.kind, 'conflict')
    assert.equal(calls, 3)
    assert.equal(readBoard(file).items.find((one) => one.id === 'b')?.title, '고침 3')
    assert.equal((readBoard(file).items[0].next as { done: boolean }[])[0].done, false)
    assert.deepEqual(leftovers(file), [])
  }))

// 30초 넘게 멈춘 사이 다른 프로세스가 잠금을 넘겨받은 것처럼 표지를 바꾸고 수정 시각을 40초 전으로 돌린다
const stealLock = (file: string) => {
  writeFileSync(`${file}.lock`, 'someone else')
  const old = new Date(Date.now() - 40000)
  utimesSync(`${file}.lock`, old, old)
}

test('잠금을 넘겨받히면 다시 계산이 켜진 쪽은 잠금을 다시 잡아 저장하고, 꺼진 쪽은 lost 로 거절한다', () => {
  withBoard((file) => {
    let calls = 0
    const result = transact(file, () => {
      if (calls++ === 0) stealLock(file)
      return [stepOp('a', 1)]
    })
    assert.equal(result.ok && result.saved, true)
    assert.equal(calls, 2)
    assert.equal((readBoard(file).items[0].next as { done: boolean }[])[0].done, true)
    assert.deepEqual(leftovers(file), [])
  })
  withBoard((file) => {
    const before = bytes(file)
    const result = transact(
      file,
      () => {
        stealLock(file)
        return [stepOp('a', 1)]
      },
      { recompute: false },
    )
    assert.equal(!result.ok && result.refusal.kind, 'lost')
    assert.match(!result.ok ? result.refusal.message : '', /보드 잠금을 다른 프로세스가 넘겨받아 쓰지 않았다/)
    assert.equal(bytes(file), before)
  })
})

test('now 를 고정하면 updatedAt 과 바뀐 항목의 stepAt 이 그 시각이다', () =>
  withBoard((file) => {
    const at = new Date(2026, 11, 13, 9, 30, 0)
    transact(file, () => [stepOp('a', 1)], { now: () => at })
    const board = JSON.parse(bytes(file))
    assert.match(board.updatedAt, /^2026-12-13T09:30:00[+-]\d\d:\d\d$/)
    assert.equal(board.items[0].stepAt, board.updatedAt)
    assert.equal(board.items[1].stepAt, undefined)
  }))

test('계획 함수가 받은 보드를 고쳐도 다음 시도에 남지 않는다', () =>
  withBoard((file) => {
    const seen: string[] = []
    transact(file, (board: Board) => {
      seen.push(String(board.items[1].title))
      board.items[1].title = '사본만 고침'
      // 제목은 그대로 두고 꼴만 바꿔 바이트가 달라지게 한다
      if (seen.length === 1) writeFileSync(file, JSON.stringify(JSON.parse(bytes(file)), null, 2))
      return [stepOp('a', 1)]
    })
    assert.deepEqual(seen, ['옛 제목', '옛 제목'])
    assert.equal(readBoard(file).items[1].title, '옛 제목')
  }))

test('모든 동작이 바뀐 것 없음이면 저장하지 않아 파일 바이트와 수정 시각이 같다', () =>
  withBoard((file) => {
    const before = bytes(file)
    const old = new Date(Date.now() - 60000)
    utimesSync(file, old, old)
    const mtime = statSync(file).mtimeMs
    const result = transact(file, () => [{ kind: 'worker-set', id: 'a', worktree: 'nobody', pr: '3' }])
    assert.deepEqual(result, { ok: true, saved: false, outcomes: [{ op: { kind: 'worker-set', id: 'a', worktree: 'nobody', pr: '3' }, changed: false }], warnings: [] })
    assert.equal(bytes(file), before)
    assert.equal(statSync(file).mtimeMs, mtime)
  }))

test('줄을 통째로 바꾸는 set 은 쓰기 전 파일을 .bak 로 남긴다', () =>
  withBoard((file) => {
    const before = bytes(file)
    const result = transact(file, () => [{ kind: 'set', id: 'a', detail: ['1. 새 단계'] }])
    assert.equal(result.ok && result.saved, true)
    assert.equal(readFileSync(`${file}.bak`, 'utf8'), before)
  }))

test('읽기는 옛 items 객체, goal 상태, 문자열 줄을 목록, doing, {text, done} 으로 바꾸고 없는 파일을 나눠 다룬다', () => {
  const t = tempBoard()
  try {
    writeFileSync(t.file, JSON.stringify({ items: { x: { id: 'x', status: 'goal', details: '✓ 1. 구현\n2. 머지' } } }))
    assert.deepEqual(readBoard(t.file).items, [
      {
        id: 'x',
        status: 'doing',
        details: [
          { text: '1. 구현', done: true },
          { text: '2. 머지', done: false },
        ],
      },
    ])
    const missing = join(t.dir, 'none.json')
    assert.throws(() => readBoard(missing), /ENOENT/)
    assert.deepEqual(readBoardOrEmpty(missing), { items: [] })
    assert.equal(existsSync(missing), false)
  } finally {
    t.cleanup()
  }
})
