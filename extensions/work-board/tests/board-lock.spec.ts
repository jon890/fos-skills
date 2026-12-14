// 보드 쓰기 잠금을 프로세스 안에서 본다. 잠금 다툼은 운영체제가 맡는 동작이라 띄워 보지 않고,
// 잠금을 기다리는 함수(pause)를 주입해 기다리는 사이에 다른 쓰기가 끼어드는 순서를 한 프로세스 안에서 만든다.
// 잠금 파일 규칙(만들기, 넘겨받기, 표지)은 file-lock.spec.ts 가 본다
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { saveBoard } from '../../../modules/work-board/store.ts'
import { item, run, tempBoard, write } from './board-run.ts'
import { kindOf, tx, txWith } from './board-tx.ts'

// 처음 기다릴 때 한 번만 between 을 부르는 기다림 함수
const onFirstPause = (between: () => void) => {
  let done = false
  return () => {
    if (!done) {
      done = true
      between()
    }
  }
}

test('기다림 뒤 읽고 쓰므로 잠금 중 생긴 항목도 보존한다', () => {
  const t = tempBoard()
  try {
    write(t.file)
    writeFileSync(`${t.file}.lock`, 'other')
    const pause = onFirstPause(() => {
      write(t.file, { id: 'a', status: 'wait' })
      unlinkSync(`${t.file}.lock`)
    })
    const result = txWith(t.file, { waitMs: 3000, pause }, { kind: 'set', id: 'b', status: 'wait' })
    assert.equal(kindOf(result), 'ok')
    assert.ok(item(t.file, 'a'))
    assert.ok(item(t.file, 'b'))
  } finally {
    t.cleanup()
  }
})
test('잠금을 잃으면 쓰지 않고 임시 파일을 정리한다', () => {
  const t = tempBoard()
  try {
    write(t.file)
    const before = readFileSync(t.file, 'utf8')
    assert.equal(saveBoard(t.file, { items: [1] }, { held: () => false }), false)
    assert.equal(readFileSync(t.file, 'utf8'), before)
    assert.ok(!readdirSync(t.dir).some((name) => name.endsWith('.tmp')))
    assert.ok(saveBoard(t.file, { items: [1] }, { held: () => true }))
    assert.equal(readFileSync(t.file, 'utf8'), JSON.stringify({ items: [1] }, null, 1))
  } finally {
    t.cleanup()
  }
})
test('잠금을 기다리는 동안 다른 쓰기가 먼저 끝나도 함께 쓴 항목을 모두 보존한다', () => {
  const t = tempBoard(),
    count = 12
  try {
    write(t.file)
    writeFileSync(`${t.file}.lock`, 'other')
    // 첫 쓰기가 기다리는 사이에 잠금이 풀리고 나머지 쓰기가 차례로 끝난다
    const pause = onFirstPause(() => {
      unlinkSync(`${t.file}.lock`)
      for (let n = 1; n < count; n++) assert.equal(kindOf(tx(t.file, { kind: 'set', id: `a${n}`, status: 'wait' })), 'ok')
    })
    assert.equal(kindOf(txWith(t.file, { waitMs: 3000, pause }, { kind: 'set', id: 'a0', status: 'wait' })), 'ok')
    assert.equal(JSON.parse(readFileSync(t.file, 'utf8')).items.length, count)
    assert.ok(!readdirSync(t.dir).some((name) => name.endsWith('.lock') || name.includes('.claim.')))
  } finally {
    t.cleanup()
  }
})
test('낡은 잠금을 넘겨받은 뒤의 쓰기도 모두 보존하고 잠금과 권리 파일을 남기지 않는다', () => {
  const t = tempBoard(),
    count = 8
  try {
    write(t.file)
    writeFileSync(`${t.file}.lock`, 'old')
    const old = new Date(Date.now() - 40000)
    utimesSync(`${t.file}.lock`, old, old)
    for (let n = 0; n < count; n++) assert.equal(kindOf(tx(t.file, { kind: 'set', id: `a${n}`, status: 'wait' })), 'ok')
    assert.equal(JSON.parse(readFileSync(t.file, 'utf8')).items.length, count)
    assert.ok(!readdirSync(t.dir).some((name) => name.endsWith('.lock') || name.includes('.claim.')))
  } finally {
    t.cleanup()
  }
})
test('잠금 실패는 바이트 보존, 읽기는 잠금 없이, 거절은 새 폴더까지 정리한다', () => {
  const t = tempBoard()
  try {
    write(t.file, { id: 'a', details: ['1. 구현'] })
    const before = readFileSync(t.file, 'utf8')
    writeFileSync(`${t.file}.lock`, 'other')
    const result = run(t.file, ['set', 'a', 'wait'], { BOARD_LOCK_WAIT_MS: '20' })
    assert.equal(result.code, 1)
    assert.ok(result.stderr.includes(`${t.file}.lock`))
    assert.equal(readFileSync(t.file, 'utf8'), before)
    for (const args of [['list'], ['steps', 'a']]) assert.equal(run(t.file, args).code, 0)
    unlinkSync(`${t.file}.lock`)
    assert.equal(run(t.file, ['step', 'a', '9']).code, 1)
    assert.ok(!existsSync(`${t.file}.lock`))
    for (const folder of ['none', 'x/y']) {
      assert.equal(run(join(t.dir, folder, 'board.json'), ['step', 'a', '1']).code, 1)
      assert.ok(!existsSync(join(t.dir, folder.split('/')[0])))
    }
    assert.equal(run(t.file, ['set', 'a', 'wait'], { BOARD_LOCK_WAIT_MS: '0' }).code, 0)
    writeFileSync(`${t.file}.lock`, 'old')
    const old = new Date(Date.now() - 40000)
    utimesSync(`${t.file}.lock`, old, old)
    assert.equal(run(t.file, ['set', 'a', 'wait']).code, 0)
    assert.ok(!readdirSync(t.dir).some((name) => name.includes('.claim.') || name.endsWith('.lock')))
  } finally {
    t.cleanup()
  }
})

test('삭제를 기다리는 동안 상태가 바뀌면 잠금 뒤 새 상태로 거절한다', () => {
  const t = tempBoard()
  try {
    write(t.file, { id: 'a', status: 'done' })
    writeFileSync(`${t.file}.lock`, 'other')
    const pause = onFirstPause(() => {
      write(t.file, { id: 'a', status: 'doing' })
      unlinkSync(`${t.file}.lock`)
    })
    const result = txWith(t.file, { waitMs: 3000, pause }, { kind: 'del-done', id: 'a' })
    assert.equal(result.ok, false)
    assert.match(result.ok ? '' : result.refusal.message, /지금 doing/)
    assert.equal(item(t.file, 'a').status, 'doing')
  } finally {
    t.cleanup()
  }
})
