// PR 줄의 자동 상태에 넘길 사실(core/pr-row-facts.ts)을 머지 전 검사의 이유만으로 본다
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openState, rowOpenFact, type OpenFact } from './pr-row-facts.ts'

const reason = (code: string, kind: string, text = code) => ({ code, kind, text })

test('열린 PR 은 CI 가 남으면 CI 대기, CI 는 통과했고 리뷰나 스레드가 남으면 리뷰 대기, 남은 이유가 없으면 머지 대기다', () => {
  assert.deepEqual(openState([reason('ci-pending', 'ci'), reason('threads', 'threads', '미해결 스레드 2개')], 11), { status: 'CI 대기' })
  assert.deepEqual(openState([reason('ci-failed', 'ci', 'Tests 실패')], 11), { status: 'CI 대기', wait: '#11 Tests 실패' })
  assert.deepEqual(openState([reason('threads', 'threads', '미해결 스레드 2개')], 11), { status: '리뷰 대기', wait: '#11 미해결 스레드 2개' })
  assert.deepEqual(openState([reason('review-wait', 'review')], 11), { status: '리뷰 대기' })
  assert.deepEqual(openState([], 11), { status: '머지 대기' })
})

test('draft PR 은 기다림에 이유를 적고, 조회에 실패했거나 검사 중 HEAD 가 바뀐 PR 은 상태를 내지 않는다', () => {
  assert.deepEqual(openState([reason('draft', 'draft')], 11), { status: '머지 대기', wait: '#11 draft' })
  assert.deepEqual(openState([reason('draft', 'draft'), reason('ci-failed', 'ci', 'Tests 실패')], 11), { status: 'CI 대기', wait: '#11 draft, Tests 실패' })
  assert.equal(openState([reason('lookup', 'lookup')], 11), null)
  assert.equal(openState([reason('head', 'head'), reason('ci-pending', 'ci')], 11), null)
})

test('한 줄에 실제 PR 이 여럿이면 가장 앞선 병목의 상태를 고르고 기다림에 그 PR 번호를 적는다', () => {
  const states = new Map<number, OpenFact | null>([
    [12, { status: '머지 대기' }],
    [11, { status: '리뷰 대기' }],
  ])
  assert.deepEqual(rowOpenFact(states, []), { status: '리뷰 대기', wait: '#11' })
  states.set(13, { status: 'CI 대기', wait: '#13 Tests 실패' })
  assert.deepEqual(rowOpenFact(states, []), { status: 'CI 대기', wait: '#13 Tests 실패' })
  // PR 이 하나뿐이고 이유가 없으면 기다림을 적지 않는다
  assert.deepEqual(rowOpenFact(new Map([[11, { status: '리뷰 대기' }]]), []), { status: '리뷰 대기' })
})

test('머지 없이 닫힌 PR 은 머지됨으로 세지 않고 기다림에 이유를 적으며, 조회에 실패한 PR 이 있으면 줄의 사실을 내지 않는다', () => {
  assert.deepEqual(rowOpenFact(new Map(), [11]), { status: '', wait: '#11 머지 없이 닫힘' })
  assert.deepEqual(rowOpenFact(new Map([[12, { status: 'CI 대기' }]]), [11]), { status: 'CI 대기', wait: '#12, #11 머지 없이 닫힘' })
  assert.equal(
    rowOpenFact(
      new Map<number, OpenFact | null>([
        [11, null],
        [12, { status: 'CI 대기' }],
      ]),
      [],
    ),
    undefined,
  )
  // 걸린 PR 이 없으면 열린 PR 의 상태를 지운다
  assert.equal(rowOpenFact(new Map(), []), null)
})
