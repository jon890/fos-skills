// worktree/verify-worktree.ts(orch worktree verify-add, verify-remove)의 main 을 같은 프로세스에서 부르고, git 은 메모리 가짜로 답한다.
// 스펙: docs/features/verify-worktree/spec.md 의 REQ1, REQ2.
//
// 가짜 git(memoryGit)은 이 스크립트가 부르는 명령만 안다. 워크트리를 만들면 폴더와 `.git` 파일을 실제로 만들고, 지우면 폴더를 지운다.
// 커밋은 해시 목록이고 워크트리마다 HEAD 를 기억한다. 모르는 git 호출과 다른 명령은 거절로 남아 spawned 에 쌓인다.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { main as orch } from '../../bin/orch.ts'
import { throughEntry } from '../../tests/helpers/entry-start.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import type { InProcessResult } from '../../tests/helpers/in-process.ts'
import { repoGit } from '../../tests/helpers/repo-git.ts'
import type { RunOptions, RunResult, Runner } from '../lib/proc.ts'
import { readVerifyRecord, writeVerifyRecord } from '../lib/cleanup/verify-records.ts'
import { main } from './verify-worktree.ts'

let tmp = ''
let repo = ''
let git: MemoryGit

const sha = (n: number) => n.toString(16).padStart(40, '0')
const ok = (stdout = ''): RunResult => ({ code: 0, stdout: stdout ? `${stdout}\n` : '', stderr: '', timedOut: false })
const fail = (code: number, stderr = ''): RunResult => ({ code, stdout: '', stderr, timedOut: false })

// 저장소 하나와 그 워크트리들. commits 는 만든 차례의 해시이고 마지막이 주 checkout 의 HEAD 다
class MemoryGit {
  commits = [sha(1)]
  worktrees = new Map<string, string>()
  readonly main: string

  constructor(main: string) {
    this.main = main
  }

  head(): string {
    return this.commits[this.commits.length - 1]
  }

  commit(): string {
    this.commits.push(sha(this.commits.length + 1))
    return this.head()
  }

  // git worktree add --detach <path> <커밋>. 폴더와 `.git` 파일을 만든다
  addWorktree(path: string, at: string): boolean {
    if (existsSync(path)) return false
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, '.git'), `gitdir: ${join(this.main, '.git', 'worktrees')}\n`)
    this.worktrees.set(realpathSync(path), at)
    return true
  }

  // 워크트리 안에서 커밋해 HEAD 를 옮긴다
  commitIn(path: string): void {
    this.worktrees.set(realpathSync(path), this.commit())
  }

  resolve(rev: string): string | null {
    const name = rev.replace(/\^\{commit\}$/, '')
    if (name === 'HEAD') return this.head()
    return this.commits.find((c) => c === name || (name.length >= 7 && c.startsWith(name))) ?? null
  }

  runner(refuse: Runner): Runner {
    const located = repoGit(refuse)
    return (argv: string[], opts: RunOptions = {}): RunResult => {
      if (argv[0] !== 'git') return refuse(argv, opts)
      const at = argv.indexOf('-C')
      const dir = at >= 0 ? argv[at + 1] : (opts.cwd ?? process.cwd())
      const args = at >= 0 ? argv.slice(at + 2) : argv.slice(1)
      const where = existsSync(dir) ? realpathSync(dir) : dir
      const tree = this.worktrees.has(where) ? where : null
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) return tree ? ok(join(this.main, '.git')) : located(argv, opts)
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        const found = this.resolve(args[args.length - 1])
        return found ? ok(found) : fail(1)
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok(tree ? (this.worktrees.get(tree) as string) : this.head())
      if (args[0] === 'worktree' && args[1] === 'add') {
        const [path, commit] = args.slice(-2)
        return this.addWorktree(path, commit) ? ok() : fail(128, `fatal: '${path}' already exists\n`)
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        const path = args[args.length - 1]
        const key = existsSync(path) ? realpathSync(path) : path
        if (!this.worktrees.has(key)) return fail(128, `fatal: '${path}' is not a working tree\n`)
        rmSync(path, { recursive: true, force: true })
        this.worktrees.delete(key)
        return ok()
      }
      if (args[0] === 'worktree' && args[1] === 'prune') {
        for (const path of this.worktrees.keys()) if (!existsSync(path)) this.worktrees.delete(path)
        return ok()
      }
      return located(argv, opts)
    }
  }
}

async function verifyIn(cwdRepo: string, ...args: string[]): Promise<InProcessResult> {
  const done = await inProcess(() => main([...args, '--repo', cwdRepo]), {
    env: { CLAUDE_CODE_SESSION_ID: 'sess-test', ORCA_TERMINAL_HANDLE: undefined, ORCH_DIR: undefined },
    runner: (argv, opts, refuse) => git.runner(refuse)(argv, opts),
  })
  assert.deepEqual(done.spawned, [], `가짜 git 이 모르는 명령을 불렀다: ${JSON.stringify(done.spawned)}`)
  return done
}

const verify = (...args: string[]) => verifyIn(repo, ...args)

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'verify-worktree-')))
  repo = join(tmp, 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  git = new MemoryGit(repo)
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe('orch worktree verify-add', () => {
  test('지정한 커밋에 detached 워크트리를 만들고 경로, SHA, 시각, 세션을 기록한다', async () => {
    const first = git.head()
    git.commit()
    const r = await verify('add', '--name', 'pr1', '--sha', first)
    assert.equal(r.code, 0, r.stderr)
    const path = join(repo, 'worktrees', 'repo', 'verify-pr1')
    assert.match(r.stdout, new RegExp(`^VERIFY-WORKTREE ${path} ${first}$`, 'm'))
    assert.match(r.stdout, /의존성은 이 워크트리 안에서 lockfile 로 설치한다/)
    assert.equal(git.worktrees.get(path), first)
    const record = readVerifyRecord(repo, 'pr1')
    assert.ok(record, '기록이 있어야 한다')
    assert.equal(record.path, path)
    assert.equal(record.sha, first)
    assert.equal(record.session, 'sess-test')
    assert.ok(Math.abs(Date.parse(record.at) - Date.now()) < 60_000)
  })

  test('워크트리 안에서 불러도 주 checkout 의 worktrees 폴더에 만든다', async () => {
    const other = join(tmp, 'other-wt')
    git.addWorktree(other, git.head())
    const r = await verifyIn(other, 'add', '--name', 'w', '--sha', 'HEAD')
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(join(repo, 'worktrees', 'repo', 'verify-w')))
  })

  test('이름이 이미 verify- 로 시작하면 폴더 이름에 접두사를 다시 붙이지 않고, 같은 이름으로 지울 수 있다', async () => {
    const r = await verify('add', '--name', 'verify-login', '--sha', 'HEAD')
    assert.equal(r.code, 0, r.stderr)
    const path = join(repo, 'worktrees', 'repo', 'verify-login')
    assert.ok(existsSync(path), 'verify-login 폴더가 있어야 한다')
    assert.ok(!existsSync(join(repo, 'worktrees', 'repo', 'verify-verify-login')), 'verify-verify-login 폴더가 생기면 안 된다')
    assert.equal(readVerifyRecord(repo, 'verify-login')?.path, path)
    assert.equal((await verify('remove', '--name', 'verify-login')).code, 0)
    assert.ok(!existsSync(path))
  })

  test('같은 이름이 이미 있으면 1 로 거부한다', async () => {
    assert.equal((await verify('add', '--name', 'dup', '--sha', 'HEAD')).code, 0)
    const r = await verify('add', '--name', 'dup', '--sha', 'HEAD')
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^VERIFY-WORKTREE-EXISTS /m)
  })

  test('없는 커밋은 1, 경로를 벗어나는 이름은 사용법 오류 2 로 거부한다', async () => {
    assert.equal((await verify('add', '--name', 'x', '--sha', 'deadbeef')).code, 1)
    assert.equal((await verify('add', '--name', '../x', '--sha', 'HEAD')).code, 2)
    assert.equal((await verify('add', '--name', 'x')).code, 2)
  })
})

describe('orch worktree verify-remove', () => {
  test('산출물이 있어도 워크트리를 디스크에서 지우고 기록도 지운다', async () => {
    assert.equal((await verify('add', '--name', 'done', '--sha', 'HEAD')).code, 0)
    const path = join(repo, 'worktrees', 'repo', 'verify-done')
    writeFileSync(join(path, 'build.log'), 'x')
    const r = await verify('remove', '--name', 'done')
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^VERIFY-WORKTREE-REMOVED /m)
    assert.ok(!existsSync(path))
    assert.equal(readVerifyRecord(repo, 'done'), null)
    assert.ok(!git.worktrees.has(path), 'git 의 워크트리 목록에서도 빠져야 한다')
  })

  test('HEAD 가 만든 커밋에서 움직였으면 커밋을 잃지 않게 1 로 거부한다', async () => {
    assert.equal((await verify('add', '--name', 'moved', '--sha', 'HEAD')).code, 0)
    const path = join(repo, 'worktrees', 'repo', 'verify-moved')
    git.commitIn(path)
    const r = await verify('remove', '--name', 'moved')
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^VERIFY-WORKTREE-MOVED /m)
    assert.ok(existsSync(path))
  })

  test('verify-add 기록이 없는 verify- 워크트리는 worker 것일 수 있어 1 로 거부하고 남긴다', async () => {
    const path = join(repo, 'worktrees', 'repo', 'verify-live')
    git.addWorktree(path, git.head())
    writeFileSync(join(path, 'work.txt'), 'x')
    const r = await verify('remove', '--name', 'live')
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^VERIFY-WORKTREE-UNRECORDED /m)
    assert.ok(existsSync(join(path, 'work.txt')))
  })

  test('접두사 규칙을 바꾸기 전에 verify-verify-<이름> 으로 만든 워크트리도 기록의 경로로 찾아 지운다', async () => {
    const path = join(repo, 'worktrees', 'repo', 'verify-verify-old')
    git.addWorktree(path, git.head())
    writeVerifyRecord(repo, { name: 'verify-old', path, sha: git.head(), at: new Date().toISOString(), session: 'sess-test' })
    const r = await verify('remove', '--name', 'verify-old')
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^VERIFY-WORKTREE-REMOVED /m)
    assert.ok(!existsSync(path), '옛 경로의 워크트리가 지워져야 한다')
    assert.equal(readVerifyRecord(repo, 'verify-old'), null)
  })

  test('워크트리가 이미 없으면 기록만 지우고 0 이다', async () => {
    assert.equal((await verify('add', '--name', 'gone', '--sha', 'HEAD')).code, 0)
    const path = join(repo, 'worktrees', 'repo', 'verify-gone')
    rmSync(path, { recursive: true, force: true })
    const r = await verify('remove', '--name', 'gone')
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^VERIFY-WORKTREE-ABSENT /m)
    assert.equal(readVerifyRecord(repo, 'gone'), null)
    assert.ok(!git.worktrees.has(path), 'prune 으로 git 의 워크트리 목록에서 빠져야 한다')
  })
})

describe('진입점', () => {
  test('진입점은 orch worktree verify-add 와 verify-remove 를 verify-worktree.ts 의 add, remove 로 넘긴다', async () => {
    const added = await throughEntry((start) => orch(['worktree', 'verify-add', '--name', 'x', '--sha', 'HEAD', '--repo', repo], start), tmp)
    assert.equal(added.code, 0, added.stderr)
    const removed = await throughEntry((start) => orch(['worktree', 'verify-remove', '--name', 'x', '--repo', repo], start), tmp)
    assert.equal(removed.code, 0, removed.stderr)
    assert.deepEqual(
      [...added.started, ...removed.started].map((s) => [s.script, s.args]),
      [
        ['worktree/verify-worktree.ts', ['add', '--name', 'x', '--sha', 'HEAD', '--repo', repo]],
        ['worktree/verify-worktree.ts', ['remove', '--name', 'x', '--repo', repo]],
      ],
    )
  })
})
