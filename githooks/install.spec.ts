// 훅 설치 명령(githooks/install.ts)의 명령 경계 테스트.
// .git/hooks 는 워크트리끼리 공유하므로, 워크트리에서 불러도 원본 체크아웃의 githooks/ 를 가리켜야 한다.

import assert from 'node:assert/strict'
import type { spawnSync } from 'node:child_process'
import { lstatSync, readlinkSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { captureOutput } from '../modules/testkit/capture.ts'
import { MemoryGit } from '../modules/testkit/git-memory.ts'
import { inProcessSpawn } from '../modules/testkit/inproc.ts'
import { tempDir } from '../modules/testkit/temp.ts'
import { copyFromRepo } from '../scripts/lib/boundary.ts'
import { main, missingHooks } from './install.ts'

const HOOKS = ['commit-msg', 'post-commit', 'pre-commit']
const FILES = [...HOOKS.map((name) => `githooks/${name}`), 'githooks/install.ts']

function repo(t: Parameters<typeof tempDir>[1]) {
  const root = join(tempDir('install-hooks-', t), 'main')
  copyFromRepo(root, FILES)
  const memory = new MemoryGit()
  function git(args: string[]) {
    const done = memory.run(args, { cwd: root })
    assert.equal(done.code, 0, done.stderr)
  }
  git(['init', '-q', '-b', 'main'])
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'init'])

  const run = inProcessSpawn({
    git(args, { cwd }) {
      const done = memory.run(args, { cwd })
      return { status: done.code, stdout: done.stdout, stderr: done.stderr }
    },
  }) as typeof spawnSync
  return {
    root,
    install: (cwd = root) => captureOutput(() => main(cwd, run)),
    missing: (cwd = root) => missingHooks(cwd, run),
    worktree() {
      const dir = join(root, '..', 'wt')
      git(['worktree', 'add', '-b', 'linked', dir])
      return dir
    },
  }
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
    const { root, install } = repo(t)
    const done = install()
    assert.equal(done.result, 0, done.stderr)
    assert.equal(done.stdout, HOOKS.map((hook) => `  걸었다: ${hook}\n`).join(''))
    assertLinked(root)
  })

  test('다시 불러도 링크를 바꿔 걸고 0 이다', (t) => {
    const { root, install } = repo(t)
    assert.equal(install().result, 0)
    const again = install()
    assert.equal(again.result, 0, again.stderr)
    assertLinked(root)
  })

  test('워크트리에서 불러도 공유 hooks 에 원본 체크아웃의 훅을 건다', (t) => {
    const { root, install, worktree } = repo(t)
    const linked = worktree()
    const done = install(linked)
    assert.equal(done.result, 0, done.stderr)
    assertLinked(root)
  })

  test('missingHooks 는 걸기 전에는 모든 훅 이름을, 건 뒤에는 빈 목록을 내고 워크트리에서도 같다', (t) => {
    const { install, worktree, missing } = repo(t)
    const linked = worktree()
    assert.deepEqual(missing(linked), HOOKS)
    assert.equal(install().result, 0)
    assert.deepEqual(missing(), [])
    assert.deepEqual(missing(linked), [])
  })

  test('missingHooks 는 githooks/ 가 없거나 git 저장소가 아니면 빈 목록이다', (t) => {
    const { root, missing } = repo(t)
    rmSync(join(root, 'githooks'), { recursive: true })
    assert.deepEqual(missing(), [])
    assert.deepEqual(missing(tempDir('install-hooks-plain-', t)), [])
  })

  test('원본 체크아웃에 githooks/ 가 없으면 2 다', (t) => {
    const { root, install, worktree } = repo(t)
    const linked = worktree()
    rmSync(join(root, 'githooks'), { recursive: true })
    const done = install(linked)
    assert.equal(done.result, 2)
    assert.match(done.stderr, /githooks\/ 가 없다: /)
  })
})
