import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryGitHub } from '../../../tests/fixtures/github-memory-model.ts'
import { withGitHub } from '../github/port.ts'
import { FOLLOW_UP_MS, followsUp, observeFollowUps } from './routing-follow-up.ts'

const merged = Date.parse('2026-12-01T00:00:00Z')
const cutoff = merged + FOLLOW_UP_MS
const target = { host: 'github.com', slug: 'o/r' }
const oid = 'a'.repeat(40)
const original = { repo: 'o/r', pr: 7, merged_at: new Date(merged).toISOString(), merge_sha: oid }
const list = 'repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1'

test('원 머지 직후부터 14일 경계까지 명시한 수정과 되돌림만 연결한다', () => {
  const candidate = { pr: 8, merged: cutoff, title: 'Fix regression from #7', body: '' }
  assert.equal(followsUp(original, target, candidate), true)
  assert.equal(followsUp(original, target, { ...candidate, merged }), false)
  assert.equal(followsUp(original, target, { ...candidate, merged: cutoff + 1 }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: '관련 PR #7' }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: 'Fix regression from other/repo#7' }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: 'Fix regression from https://github.com/other/repo/pull/7' }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: 'Revert #7' }, [`This reverts commit ${oid}.`]), true)
  assert.equal(followsUp({ ...original, repo: 'o/other' }, target, candidate), false)
})

test('빈 목록을 다 읽고 관찰 기간이 지나야 수정 없음으로 확정한다', () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = 'https://github.com/o/r'
  gh.state.rest[list] = []
  withGitHub(gh, () => {
    assert.equal(observeFollowUps('/tmp', [original], cutoff - 1)[0]?.follow_up.state, 'observing')
    assert.deepEqual(observeFollowUps('/tmp', [original], cutoff)[0]?.follow_up, {
      state: 'complete',
      checked_at: new Date(cutoff).toISOString(),
      prs: [],
    })
  })
})

test('커밋 조회 실패는 빈 결과로 확정하지 않고 다음 조회에서 두 후속 PR을 복구한다', () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = 'https://github.com/o/r'
  const at = new Date(cutoff).toISOString()
  gh.state.rest[list] = [
    { number: 9, merged_at: at, updated_at: at, title: '되돌림', body: null },
    { number: 8, merged_at: at, updated_at: at, title: 'Fix regression from #7', body: null },
  ]
  withGitHub(gh, () => {
    assert.equal(observeFollowUps('/tmp', [original], cutoff)[0]?.follow_up.state, 'unavailable')
    gh.state.rest['repos/o/r/pulls/9/commits?per_page=100'] = [[{ commit: { message: `This reverts commit ${oid}.` } }]]
    assert.deepEqual(observeFollowUps('/tmp', [original], cutoff)[0]?.follow_up.prs, [8, 9])
  })
})

test('페이지 한도에서 원 PR의 관찰 기간까지 닿지 못하면 재수정 없음으로 세지 않는다', () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = 'https://github.com/o/r'
  const at = new Date(cutoff).toISOString()
  for (let page = 1; page <= 10; page++) {
    gh.state.rest[list.replace(/page=1$/, `page=${page}`)] = Array.from({ length: 100 }, (_, i) => ({
      number: page * 100 + i,
      merged_at: null,
      updated_at: at,
    }))
  }
  withGitHub(gh, () => {
    assert.equal(observeFollowUps('/tmp', [original], cutoff)[0]?.follow_up.state, 'unavailable')
  })
})
