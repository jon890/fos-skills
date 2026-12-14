// 훅 설치 명령(githooks/install.ts)의 명령 경계 테스트.
// .git/hooks 는 워크트리끼리 공유하므로, 워크트리에서 불러도 원본 체크아웃의 githooks/ 를 가리켜야 한다.

import assert from 'node:assert/strict'
import { lstatSync, readlinkSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { runCommand } from '../modules/testkit/command.ts'
import { git, gitEnv } from '../modules/testkit/git.ts'
import { tempDir } from '../modules/testkit/temp.ts'
import { copyFromRepo } from '../scripts/lib/boundary.ts'
import { missingHooks } from './install.ts'

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = ['node', 'githooks/install.ts']
const FILES = [
  'githooks/install.ts',
  'scripts/lib/is-main.ts',
  'scripts/lib/skill_paths.ts',
  'modules/kit/py.ts',
  'githooks/commit-msg',
  'githooks/commit-msg.ts',
  'githooks/pre-commit',
  'githooks/pre-commit.ts',
  'githooks/post-commit',
  'githooks/post-commit.ts',
]
// git 이 부르는 훅 이름
const HOOKS = ['commit-msg', 'post-commit', 'pre-commit']
// ──

function repo(t: { after(fn: () => void): void }): string {
  const root = join(tempDir('install-hooks-', t), 'main')
  copyFromRepo(root, FILES)
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'init'])
  return root
}

function install(cwd: string, root = cwd) {
  return runCommand([COMMAND[0], join(root, COMMAND[1])], { cwd, env: gitEnv() })
}

function assertLinked(main: string): void {
  for (const hook of HOOKS) {
    const link = join(main, '.git/hooks', hook)
    assert.ok(lstatSync(link).isSymbolicLink(), link)
    assert.equal(realpathSync(readlinkSync(link)), realpathSync(join(main, 'githooks', hook)))
  }
}

describe('githooks/install.ts 명령', () => {
  test('githooks/ 의 훅마다 .git/hooks 에 링크를 걸고 이름을 낸다', (t) => {
    const main = repo(t)
    const done = install(main)
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, HOOKS.map((hook) => `  걸었다: ${hook}\n`).join(''))
    assertLinked(main)
  })

  test('다시 불러도 링크를 바꿔 걸고 0 이다', (t) => {
    const main = repo(t)
    assert.equal(install(main).code, 0)
    const again = install(main)
    assert.equal(again.code, 0, again.stderr)
    assertLinked(main)
  })

  test('워크트리에서 불러도 공유 hooks 에 원본 체크아웃의 훅을 건다', (t) => {
    const main = repo(t)
    const worktree = join(main, '..', 'wt')
    git(main, ['worktree', 'add', '-q', worktree])
    const done = install(worktree)
    assert.equal(done.code, 0, done.stderr)
    assertLinked(main)
  })

  test('missingHooks 는 걸기 전에는 모든 훅 이름을, 건 뒤에는 빈 목록을 내고 워크트리에서도 같다', (t) => {
    const main = repo(t)
    const worktree = join(main, '..', 'wt')
    git(main, ['worktree', 'add', '-q', worktree])
    assert.deepEqual(missingHooks(worktree), HOOKS)
    assert.equal(install(main).code, 0)
    assert.deepEqual(missingHooks(main), [])
    assert.deepEqual(missingHooks(worktree), [])
  })

  test('missingHooks 는 githooks/ 가 없거나 git 저장소가 아니면 빈 목록이다', (t) => {
    const main = repo(t)
    rmSync(join(main, 'githooks'), { recursive: true })
    assert.deepEqual(missingHooks(main), [])
    assert.deepEqual(missingHooks(tempDir('install-hooks-plain-', t)), [])
  })

  test('원본 체크아웃에 githooks/ 가 없으면 2 다', (t) => {
    // 설치기도 githooks/ 안에 있으므로 워크트리의 설치기로 githooks/ 를 지운 원본 체크아웃을 본다
    const main = repo(t)
    const worktree = join(main, '..', 'wt')
    git(main, ['worktree', 'add', '-q', worktree])
    rmSync(join(main, 'githooks'), { recursive: true })
    const done = install(worktree)
    assert.equal(done.code, 2)
    assert.match(done.stderr, /githooks\/ 가 없다: /)
  })
})
