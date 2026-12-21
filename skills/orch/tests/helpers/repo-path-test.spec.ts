import assert from 'node:assert/strict'
import { after } from 'node:test'
import { test } from './repo-path-test.ts'

const inheritedHome = process.env.HOME

test('본문의 정리 훅이 임시 홈을 다시 넣어도 테스트가 끝나면 원래 홈으로 돌아온다', (t) => {
  const home = process.env.HOME
  assert.notEqual(home, inheritedHome)
  t.after(() => {
    process.env.HOME = home
  })
})

after(() => assert.equal(process.env.HOME, inheritedHome))
