import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callerName, GH_CALLER_ENV, ghCaller, withGhCaller } from './gh-caller.ts'

test('caller 이름은 단계 이름, 환경 변수, 스크립트 파일 이름 차례로 고른다', () => {
  assert.equal(callerName('loop readOpenPrs', 'queue merge', '/x/merge_queue.ts'), 'loop readOpenPrs')
  assert.equal(callerName(undefined, 'queue merge', '/x/merge_queue.ts'), 'queue merge')
  assert.equal(callerName(undefined, undefined, '/x/merge_queue.ts'), 'merge_queue')
  assert.equal(callerName(undefined, undefined, undefined), 'unknown')
})

test('단계 안의 호출은 그 단계 이름이고, 단계가 끝나면 자식에게 넘길 환경 변수도 되돌린다', async () => {
  const saved = process.env[GH_CALLER_ENV]
  process.env[GH_CALLER_ENV] = 'loop'
  try {
    assert.equal(
      withGhCaller('loop prs', () => [ghCaller(), process.env[GH_CALLER_ENV]].join('|')),
      'loop prs|loop prs',
    )
    assert.equal(ghCaller(), 'loop')
    const inner = await withGhCaller('loop board', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      return ghCaller()
    })
    assert.equal(inner, 'loop board')
    assert.equal(process.env[GH_CALLER_ENV], 'loop')
    assert.throws(
      () =>
        withGhCaller('loop broken', () => {
          throw new Error('boom')
        }),
      /boom/,
    )
    assert.equal(process.env[GH_CALLER_ENV], 'loop')
  } finally {
    if (saved === undefined) delete process.env[GH_CALLER_ENV]
    else process.env[GH_CALLER_ENV] = saved
  }
})
