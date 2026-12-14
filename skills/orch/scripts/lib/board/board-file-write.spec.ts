// lib/board/board-file.ts 의 writeBoard 가 보드 저장소의 결과를 board.ts CLI 가 내던 글(stdout, stderr, 종료 코드)로 돌려주는지 본다. 보드는 임시 파일이다
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { boardText, boardWriteSeam, writeBoard } from './board-file.ts'

let dir = ''
let file = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'board-file-write-'))
  file = join(dir, 'board.json')
})
afterEach(() => {
  delete boardWriteSeam.before
  rmSync(dir, { recursive: true, force: true })
})

const items = () => JSON.parse(readFileSync(file, 'utf8')).items

test('쓰기가 성공하면 종료 코드 0 이고 결과 값이 있는 동작마다 stdout 에 JSON 한 줄을 낸다', () => {
  const done = writeBoard(file, [{ kind: 'set', id: 'a', status: 'wait', fields: { title: '제목' } }])
  assert.equal(done.code, 0, done.stderr)
  assert.equal(done.result.ok, true)
  assert.equal(items()[0].title, '제목')
  assert.equal(done.stdout, done.result.ok ? done.result.outcomes.flatMap((one) => (one.value ? [`${JSON.stringify(one.value)}\n`] : [])).join('') : '')
})

test('거절이면 종료 코드 1 이고 거절 글을 stderr 에 내며 보드를 고치지 않는다', () => {
  writeFileSync(file, JSON.stringify({ items: [{ id: 'a', status: 'wait' }] }))
  const before = readFileSync(file, 'utf8')
  const done = writeBoard(file, [{ kind: 'step', id: 'missing', number: '1' }])
  assert.equal(done.code, 1)
  assert.equal(done.result.ok ? '' : done.result.refusal.kind, 'no-item')
  assert.match(done.stderr, /항목이 없다: missing\n$/)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('잠금을 기다리다 시간이 지나면 board.ts 처럼 「보드 잠금을」 으로 시작하는 글을 낸다', () => {
  writeFileSync(`${file}.lock`, 'someone-else')
  const done = writeBoard(file, [{ kind: 'set', id: 'a', status: 'wait' }], { waitMs: 0 })
  assert.equal(done.code, 1)
  assert.equal(done.result.ok ? '' : done.result.refusal.kind, 'busy')
  assert.match(done.stderr, /^보드 잠금을/)
})

test('보드 파일이 깨졌으면 「board.ts: 」 로 시작하는 거절 글과 종료 코드 1 이다', () => {
  writeFileSync(file, '{broken')
  const done = writeBoard(file, [{ kind: 'set', id: 'a', status: 'wait' }])
  assert.equal(done.code, 1)
  assert.match(done.stderr, /^board\.ts: /)
})

test('경고는 줄마다 stderr 에 내고, 거절 글은 경고 뒤에 둔다', () => {
  const text = boardText({
    ok: false,
    refusal: { kind: 'condition', message: '거절' },
    warnings: [
      { kind: 'note', message: '경고 하나' },
      { kind: 'note', message: '경고 둘' },
    ],
  } as never)
  assert.deepEqual(text, { code: 1, stdout: '', stderr: '경고 하나\n경고 둘\n거절\n' })
})

test('테스트 자리(boardWriteSeam)가 결과를 돌려주면 저장소를 부르지 않고 그 결과를 글로 바꾼다', () => {
  boardWriteSeam.before = () => ({ ok: false, refusal: { kind: 'invalid', message: '일반 쓰기 실패' }, warnings: [] })
  const done = writeBoard(file, [{ kind: 'set', id: 'a', status: 'wait' }])
  assert.deepEqual([done.code, done.stderr], [1, '일반 쓰기 실패\n'])
  assert.throws(() => readFileSync(file, 'utf8'))
})
