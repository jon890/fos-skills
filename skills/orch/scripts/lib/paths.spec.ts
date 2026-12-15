// lib/paths.ts 의 orch 루트 위치와 git 무시 줄을 본다. 프로세스를 띄우지 않는다.
// git 은 메모리 가짜(modules/testkit/git-memory.ts)가 lib/proc 의 withRun 과 git-exec 의 withGitExec 로 답한다. 무시 줄은 가짜가 디스크에 둔 .git/info/exclude 에 쓰인다.
import { boardPath } from './board/board-file.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test as nodeTest } from 'node:test'
import { ensure, FILES, legacyPaths, makeParent, NAMES, orchDir, pathOf, requireMigrated } from './paths.ts'
import { MemoryGit } from '../../../../modules/testkit/git-memory.ts'
import { withGitExec } from '../../../../modules/kit/git-exec.ts'
import { withRun } from './proc.ts'
import type { RunOptions, RunResult } from './proc.ts'

const saved: Record<string, string | undefined> = {}

let tmp: string
let repo: string
let mem: MemoryGit
// 가짜가 git 이 아닌 명령을 받은 기록이다
let refused: string[][] = []

function sh(cwd: string, ...args: string[]): string {
  const done = mem.run(args, { cwd })
  assert.equal(done.code, 0, `git ${args.join(' ')} 실패: ${done.stderr}`)
  return done.stdout.trim()
}

// lib/proc 의 run 으로 부른 git 과 보드 위치를 찾는 가벼운 git(modules/kit/git-exec.ts)은 메모리 가짜가 답한다. GIT_DIR 같은 이 맥의 git 환경은 가짜가 읽지 않는다
function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] !== 'git') {
    refused.push(argv)
    return { code: 127, stdout: '', stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(' ')}\n`, timedOut: false }
  }
  return mem.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
}

function test(name: string, body: () => void): void {
  nodeTest(name, () => {
    withGitExec(mem.exec, () => withRun(runner, body))
    assert.deepEqual(refused, [], '가짜가 답하지 않은 명령을 띄우려 했다')
  })
}

function exclude(): string[] {
  const file = join(repo, '.git/info/exclude')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []
}

function write(rel: string, body: string) {
  const file = join(repo, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body)
}

// stderr 로 낸 것을 모은다. requireMigrated 의 안내 줄을 본다.
function captureStderr<T>(fn: () => T): { value: T; text: string } {
  const original = process.stderr.write.bind(process.stderr)
  let text = ''
  process.stderr.write = ((chunk: string | Uint8Array) => {
    text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stderr.write
  try {
    return { value: fn(), text }
  } finally {
    process.stderr.write = original
  }
}

before(() => {
  for (const key of ['ORCH_DIR', 'GIT_DIR']) saved[key] = process.env[key]
  // lib/git.ts 의 gitMayFind 는 GIT_DIR 이 있으면 저장소를 찾을 수 있다고 본다
  delete process.env.GIT_DIR
})

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

beforeEach(() => {
  delete process.env.ORCH_DIR
  mem = new MemoryGit()
  refused = []
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lib-paths-')))
  repo = join(tmp, 'repo')
  sh(tmp, 'init', '-q', '-b', 'main', repo)
  sh(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('orchDir 와 pathOf', () => {
  test('하위 폴더에서 불러도 주 checkout 의 .orch 다', () => {
    const sub = join(repo, 'sub')
    mkdirSync(sub)
    assert.equal(orchDir(sub), join(repo, '.orch'))
    assert.equal(pathOf('specs', repo), join(repo, '.orch/specs'))
    assert.equal(pathOf('config', repo), join(repo, '.orch/config.json'))
    assert.equal(pathOf('heavy-slot', repo), join(repo, '.orch/state/heavy-slot'))
    assert.equal(pathOf('hooks', repo), join(repo, '.orch/hooks'))
    assert.equal(pathOf('hooks-state', repo), join(repo, '.orch/state/hooks'))
  })

  test('연결된 워크트리에서 불러도 주 checkout 의 .orch 다', () => {
    const wt = join(tmp, 'wt')
    sh(repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt)
    assert.equal(orchDir(wt), join(repo, '.orch'))
    assert.equal(pathOf('queue', wt), join(repo, '.orch/queue'))
  })

  test('ORCH_DIR 상대경로는 주 checkout 기준이고 절대경로는 그대로다', () => {
    const wt = join(tmp, 'wt')
    sh(repo, 'worktree', 'add', '-q', '-b', 'feat/y', wt)
    process.env.ORCH_DIR = 'work/orch'
    assert.equal(pathOf('queue', wt), join(repo, 'work/orch/queue'))
    process.env.ORCH_DIR = join(tmp, 'elsewhere')
    assert.equal(pathOf('queue', repo), join(tmp, 'elsewhere/queue'))
  })

  test('git 밖이면 받은 폴더가 기준이다', () => {
    const plain = join(tmp, 'plain')
    mkdirSync(plain)
    assert.equal(orchDir(plain), join(plain, '.orch'))
  })

  test('모르는 이름은 Error 다', () => {
    assert.throws(() => pathOf('board', repo), /모르는 이름: board/)
  })

  test('FILES 의 이름은 모두 NAMES 에 있다', () => {
    for (const name of FILES) assert.ok(Object.hasOwn(NAMES, name), `${name} 이 NAMES 에 없다`)
  })
})

describe('ensure 와 makeParent', () => {
  test('ensure 가 폴더를 만들고 info/exclude 에 한 줄만 더한다', () => {
    const target = ensure('queue', repo)
    ensure('state', repo)
    assert.ok(statSync(target).isDirectory())
    assert.equal(exclude().filter((line) => line === '/.orch/').length, 1)
    assert.equal(sh(repo, 'status', '--porcelain'), '')
  })

  test('파일 이름이면 부모 폴더만 만든다', () => {
    const target = ensure('config', repo)
    assert.ok(statSync(join(target, '..')).isDirectory())
    assert.equal(existsSync(target), false)
  })

  test('이미 무시되는 루트에는 줄을 더하지 않는다', () => {
    writeFileSync(join(repo, '.gitignore'), '.orch/\n')
    ensure('queue', repo)
    assert.ok(!exclude().includes('/.orch/'))
  })

  test('저장소 밖 루트에는 줄을 더하지 않는다', () => {
    process.env.ORCH_DIR = join(tmp, 'elsewhere')
    ensure('queue', repo)
    assert.ok(statSync(join(tmp, 'elsewhere/queue')).isDirectory())
    assert.ok(!exclude().some((line) => line.includes('elsewhere') || line === '/.orch/'))
  })

  test('makeParent 는 루트 안의 경로에서만 무시 줄을 더한다', () => {
    makeParent(join(tmp, 'other/state.json'), repo)
    assert.ok(statSync(join(tmp, 'other')).isDirectory())
    assert.ok(!exclude().includes('/.orch/'))
    makeParent(join(repo, '.orch/state/x.json'), repo)
    assert.ok(statSync(join(repo, '.orch/state')).isDirectory())
    assert.ok(exclude().includes('/.orch/'))
  })

  test('같은 프로세스에서 ORCH_DIR 을 바꾸면 그 루트의 줄도 더한다', () => {
    ensure('queue', repo)
    process.env.ORCH_DIR = 'work/orch'
    ensure('queue', repo)
    assert.ok(exclude().includes('/.orch/'))
    assert.ok(exclude().includes('/work/orch/'))
  })

  test('git 밖 폴더도 git init 뒤 다시 부르면 줄을 더한다', () => {
    const plain = join(tmp, 'plain')
    mkdirSync(plain)
    ensure('queue', plain)
    assert.equal(existsSync(join(plain, '.git')), false)
    sh(tmp, 'init', '-q', plain)
    ensure('queue', plain)
    const lines = readFileSync(join(plain, '.git/info/exclude'), 'utf8').split('\n')
    assert.equal(lines.filter((line) => line === '/.orch/').length, 1)
  })

  test('같은 프로세스에서 무시됨을 확인한 루트는 다시 묻지 않는다', () => {
    ensure('queue', repo)
    const file = join(repo, '.git/info/exclude')
    // 줄을 지워도 다시 더하지 않으면 git 에 다시 묻지 않은 것이다. 다음 명령이 더한다(lib/paths.ts 의 ensureIgnored 위 주석)
    writeFileSync(
      file,
      exclude()
        .filter((line) => line !== '/.orch/')
        .join('\n'),
    )
    ensure('state', repo)
    assert.ok(!exclude().includes('/.orch/'))
  })
})

describe('boardPath', () => {
  test('주지 않으면 work-board 의 기본 위치이고, 주면 주 checkout 기준이다', () => {
    assert.equal(boardPath(repo), join(repo, '.orch/board.json'))
    assert.equal(boardPath(repo, 'b/board.json'), join(repo, 'b/board.json'))
    assert.equal(boardPath(repo, '/abs/board.json'), '/abs/board.json')
  })

  test('옛 보드 파일이 있어도 새 위치이고 명령을 막지 않는다', () => {
    write('.omc/handoffs/board.json', '{}')
    assert.equal(boardPath(repo), join(repo, '.orch/board.json'))
    assert.deepEqual(legacyPaths(repo), [])
  })
})

describe('옛 구조', () => {
  test('옛 위치에 파일이 있으면 requireMigrated 가 옮길 자리를 알리고 false 다', () => {
    mkdirSync(join(repo, '.omc/orch/specs'), { recursive: true })
    assert.equal(captureStderr(() => requireMigrated(repo, 'x')).value, true, '빈 옛 폴더는 옛 위치로 세지 않는다')
    write('.omc/handoffs/specs/spec-a.md', 'x')
    write('.omc/orch/wait.json', '{}')
    const { value, text } = captureStderr(() => requireMigrated(repo, 'finish-pr'))
    assert.equal(value, false)
    assert.match(text, /^finish-pr: 옛 위치가 남아 있다: \.omc\/orch, \.omc\/handoffs\/specs$/m)
    assert.ok(text.includes(`${join(repo, '.omc/handoffs/specs')} -> ${join(repo, '.orch/specs')}`), `옮길 자리가 없다: ${text}`)
    assert.ok(text.includes(`${join(repo, '.omc/orch')} -> ${join(repo, '.orch')} (scripts 폴더는 ${join(repo, '.orch/bin')} 로)`), text)
    assert.ok(!text.includes('doctor migrate'), `지운 명령을 안내한다: ${text}`)
    assert.ok(text.includes('설정 파일을 --config 로 직접 준다'), `우회 방법 줄이 없다: ${text}`)
  })
})
