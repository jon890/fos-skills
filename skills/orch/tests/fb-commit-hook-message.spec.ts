import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, gitEnv } from '../../../modules/testkit/git.ts'
import { tempDir } from '../../../modules/testkit/temp.ts'
import { installCommitCheck } from '../scripts/lib/launch/commit-check.ts'

test('가독성 문제의 줄을 안내하고 고쳐서 스테이징하면 커밋한다', () => {
  const root = tempDir('fb-commit-hook-')
  const env = gitEnv({ ...process.env, ORCH_PRIVATE_WORDS: '/dev/null' })
  delete env.NODE_TEST_CONTEXT
  const worktree = join(root, 'work')
  git(root, ['init', '-q', '-b', 'main'], env)
  git(root, ['commit', '-q', '--allow-empty', '-m', 'init'], env)
  git(root, ['worktree', 'add', '-q', '-b', 'work', worktree], env)
  assert.equal(installCommitCheck(worktree).status, 'set')

  const commit = (content: string) => {
    writeFileSync(join(worktree, 'doc.md'), content)
    git(worktree, ['add', 'doc.md'], env)
    return spawnSync('git', ['commit', '-qm', 'work'], { cwd: worktree, env, encoding: 'utf8' })
  }

  const refused = commit('범위 1~2 와 3~4 다.\n새 문장이다 — 부연 설명이다.\n「설정」을 읽는다.\n서버·클라이언트를 설정한다.\n')
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /doc\.md:1  실패 \[TILDE\]/)
  assert.match(refused.stderr, /doc\.md:2  실패 \[DASH\]/)
  assert.match(refused.stderr, /doc\.md:3  실패 \[QUOTE\]/)
  assert.match(refused.stderr, /doc\.md:4  실패 \[DOT\]/)
  assert.match(refused.stderr, /고쳐 다시 스테이징/)
  assert.doesNotMatch(refused.stderr, /돌지 못했다|korean-check-allow/)
  assert.equal(git(worktree, ['log', '-1', '--format=%s'], env), 'init')

  const accepted = commit('범위 1-2 와 3-4 다.\n새 문장이다.\n"설정"을 읽는다.\n서버와 클라이언트를 설정한다.\n')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(git(worktree, ['log', '-1', '--format=%s'], env), 'work')
})
