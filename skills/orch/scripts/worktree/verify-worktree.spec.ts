// worktree/verify-worktree.ts(orch worktree verify-add, verify-remove)를 임시 git 저장소에서 실제로 돌려 본다.
// 스펙: docs/features/verify-worktree/spec.md 의 REQ1, REQ2.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { readVerifyRecord, writeVerifyRecord } from '../scripts/lib/cleanup/verify-records.ts'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'worktree', 'verify-worktree.ts')
let tmp = ''
let repo = ''

const env = (): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', CLAUDE_CODE_SESSION_ID: 'sess-test' }
  delete e.ORCH_DIR
  return e
}

function git(...args: string[]): string {
  const done = spawnSync('git', args, { env: env(), encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout.trim()
}

function verify(...args: string[]): { code: number | null; out: string; err: string } {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args, '--repo', repo], { env: env(), encoding: 'utf8' })
  return { code: done.status, out: done.stdout, err: done.stderr }
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'verify-worktree-')))
  repo = join(tmp, 'repo')
  mkdirSync(repo)
  git('-C', repo, 'init', '-q', '-b', 'main')
  git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'first')
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe('orch worktree verify-add', () => {
  test('지정한 커밋에 detached 워크트리를 만들고 경로, SHA, 시각, 세션을 기록한다', () => {
    const first = git('-C', repo, 'rev-parse', 'HEAD')
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'second')
    const r = verify('add', '--name', 'pr1', '--sha', first)
    assert.equal(r.code, 0, r.err)
    const path = join(repo, 'worktrees', 'repo', 'verify-pr1')
    assert.match(r.out, new RegExp(`^VERIFY-WORKTREE ${path} ${first}$`, 'm'))
    assert.match(r.out, /의존성은 이 워크트리 안에서 lockfile 로 설치한다/)
    assert.equal(git('-C', path, 'rev-parse', 'HEAD'), first)
    const record = readVerifyRecord(repo, 'pr1')
    assert.ok(record, '기록이 있어야 한다')
    assert.equal(record.path, path)
    assert.equal(record.sha, first)
    assert.equal(record.session, 'sess-test')
    assert.ok(Math.abs(Date.parse(record.at) - Date.now()) < 60_000)
  })

  test('워크트리 안에서 불러도 주 checkout 의 worktrees 폴더에 만든다', () => {
    const other = join(tmp, 'other-wt')
    git('-C', repo, 'worktree', 'add', '-q', '--detach', other, 'HEAD')
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'add', '--name', 'w', '--sha', 'HEAD', '--repo', other], { env: env(), encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    assert.ok(existsSync(join(repo, 'worktrees', 'repo', 'verify-w')))
  })

  test('이름이 이미 verify- 로 시작하면 폴더 이름에 접두사를 다시 붙이지 않고, 같은 이름으로 지울 수 있다', () => {
    const r = verify('add', '--name', 'verify-login', '--sha', 'HEAD')
    assert.equal(r.code, 0, r.err)
    const path = join(repo, 'worktrees', 'repo', 'verify-login')
    assert.ok(existsSync(path), 'verify-login 폴더가 있어야 한다')
    assert.ok(!existsSync(join(repo, 'worktrees', 'repo', 'verify-verify-login')), 'verify-verify-login 폴더가 생기면 안 된다')
    assert.equal(readVerifyRecord(repo, 'verify-login')?.path, path)
    assert.equal(verify('remove', '--name', 'verify-login').code, 0)
    assert.ok(!existsSync(path))
  })

  test('같은 이름이 이미 있으면 1 로 거부한다', () => {
    assert.equal(verify('add', '--name', 'dup', '--sha', 'HEAD').code, 0)
    const r = verify('add', '--name', 'dup', '--sha', 'HEAD')
    assert.equal(r.code, 1)
    assert.match(r.out, /^VERIFY-WORKTREE-EXISTS /m)
  })

  test('없는 커밋은 1, 경로를 벗어나는 이름은 사용법 오류 2 로 거부한다', () => {
    assert.equal(verify('add', '--name', 'x', '--sha', 'deadbeef').code, 1)
    assert.equal(verify('add', '--name', '../x', '--sha', 'HEAD').code, 2)
    assert.equal(verify('add', '--name', 'x').code, 2)
  })
})

describe('orch worktree verify-remove', () => {
  test('산출물이 있어도 워크트리를 디스크에서 지우고 기록도 지운다', () => {
    assert.equal(verify('add', '--name', 'done', '--sha', 'HEAD').code, 0)
    const path = join(repo, 'worktrees', 'repo', 'verify-done')
    writeFileSync(join(path, 'build.log'), 'x')
    const r = verify('remove', '--name', 'done')
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^VERIFY-WORKTREE-REMOVED /m)
    assert.ok(!existsSync(path))
    assert.equal(readVerifyRecord(repo, 'done'), null)
    assert.ok(!git('-C', repo, 'worktree', 'list').includes(path))
  })

  test('HEAD 가 만든 커밋에서 움직였으면 커밋을 잃지 않게 1 로 거부한다', () => {
    assert.equal(verify('add', '--name', 'moved', '--sha', 'HEAD').code, 0)
    const path = join(repo, 'worktrees', 'repo', 'verify-moved')
    git('-C', path, 'commit', '-q', '--allow-empty', '-m', 'local')
    const r = verify('remove', '--name', 'moved')
    assert.equal(r.code, 1)
    assert.match(r.out, /^VERIFY-WORKTREE-MOVED /m)
    assert.ok(existsSync(path))
  })

  test('verify-add 기록이 없는 verify- 워크트리는 worker 것일 수 있어 1 로 거부하고 남긴다', () => {
    const path = join(repo, 'worktrees', 'repo', 'verify-live')
    git('-C', repo, 'worktree', 'add', '-q', '--detach', path, 'HEAD')
    writeFileSync(join(path, 'work.txt'), 'x')
    const r = verify('remove', '--name', 'live')
    assert.equal(r.code, 1)
    assert.match(r.out, /^VERIFY-WORKTREE-UNRECORDED /m)
    assert.ok(existsSync(join(path, 'work.txt')))
  })

  test('접두사 규칙을 바꾸기 전에 verify-verify-<이름> 으로 만든 워크트리도 기록의 경로로 찾아 지운다', () => {
    const path = join(repo, 'worktrees', 'repo', 'verify-verify-old')
    git('-C', repo, 'worktree', 'add', '-q', '--detach', path, 'HEAD')
    const sha = git('-C', path, 'rev-parse', 'HEAD')
    writeVerifyRecord(repo, { name: 'verify-old', path, sha, at: new Date().toISOString(), session: 'sess-test' })
    const r = verify('remove', '--name', 'verify-old')
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^VERIFY-WORKTREE-REMOVED /m)
    assert.ok(!existsSync(path), '옛 경로의 워크트리가 지워져야 한다')
    assert.equal(readVerifyRecord(repo, 'verify-old'), null)
  })

  test('워크트리가 이미 없으면 기록만 지우고 0 이다', () => {
    assert.equal(verify('add', '--name', 'gone', '--sha', 'HEAD').code, 0)
    rmSync(join(repo, 'worktrees', 'repo', 'verify-gone'), { recursive: true, force: true })
    const r = verify('remove', '--name', 'gone')
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^VERIFY-WORKTREE-ABSENT /m)
    assert.equal(readVerifyRecord(repo, 'gone'), null)
  })
})
