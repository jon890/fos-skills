// reserve-migration.ts 의 --again 이 RESERVED 줄 끝에 same 이나 new <옛 번호> 를 붙이는지 본다.
// 임시 git 저장소와 bare origin 으로 돌린다. GitHub 는 PR 이 하나도 없는 메모리 모델이다(fixtures/github-memory-main.ts).

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeMemorySpec } from '../../tests/fixtures/github-spec.ts'

const SCRIPT = fileURLToPath(new URL('./reserve-migration.ts', import.meta.url))
const RUNNER = fileURLToPath(new URL('../../tests/fixtures/github-memory-main.ts', import.meta.url))

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv

function git(args: string[], cwd = repo): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`)
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function reserve(args: string[]): string {
  const ghCalls = join(tmp, 'gh-calls.log')
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', RUNNER, SCRIPT, '--repo', repo, ...args], {
    env: { ...env, GITHUB_MEMORY: join(tmp, 'github.json'), GITHUB_MEMORY_CALLS: join(tmp, 'github-calls.log'), FAKE_GH_CALLS: ghCalls },
    cwd: tmp,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(done.status, 0, `종료 코드 ${done.status}\n${done.stdout}${done.stderr}`)
  assert.equal(existsSync(ghCalls), false, `포트를 거치지 않은 gh 호출: ${existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8') : ''}`)
  return done.stdout
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'fb-small-checkers-')))
  repo = join(tmp, 'repo')
  mkdirSync(repo)
  writeMemorySpec(join(tmp, 'github.json'), { state: {} })
  env = {
    ...process.env,
    GH: join(tmp, 'gh'),
    GIT_CEILING_DIRECTORIES: tmp,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  }
  delete env.ORCH_DIR
  delete env.RESERVE_LOCK_WAIT_MS
  delete env.NODE_OPTIONS
  git(['init', '-q', '-b', 'main'])
  write(join(repo, 'db', 'api', 'V2__a.sql'), 'select 1;\n')
  git(['add', '.'])
  git(['commit', '-q', '-m', 'init'])
  git(['init', '-q', '--bare', '-b', 'main', join(tmp, 'origin.git')], tmp)
  git(['remote', 'add', 'origin', join(tmp, 'origin.git')])
  git(['push', '-q', 'origin', 'main'])
  // 예약한 브랜치가 로컬에 있어야 다음 호출의 정리가 그 예약을 남긴다
  git(['branch', 'feat-a'])
  git(['branch', 'feat-c'])
  write(join(repo, '.orch', 'config.json'), JSON.stringify({ migrations: { dirs: { api: 'db/api' } } }))
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// 마지막 실행의 포트 호출(`<메서드> <인자>` 줄)
function portCalls(): string[] {
  const file = join(tmp, 'github-calls.log')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
}

describe('--again 의 번호 표시', () => {
  test('설명만 바꿔 번호를 유지하면 same 을 붙인다', () => {
    assert.equal(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a']), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(reserve(['--module', 'api', '--name', 'add key', '--branch', 'feat-a', '--again']), 'RESERVED api V3 db/api/V3__add_key.sql same\n')
    assert.ok(
      portCalls().some((line) => line.startsWith('pulls.list {"state":"open"')),
      `열린 PR 을 포트로 읽는다:\n${portCalls().join('\n')}`,
    )
  })

  test('새 번호를 받으면 new 와 옛 번호를 붙인다', () => {
    const args = ['--module', 'api', '--name', 'add index', '--branch', 'feat-a']
    assert.equal(reserve(args), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c']), 'RESERVED api V4 db/api/V4__other.sql\n')
    assert.equal(reserve([...args, '--again']), 'RESERVED api V5 db/api/V5__add_index.sql new V3\n')
  })

  test('옛 예약이 없으면 --again 이어도 아무것도 붙이지 않고, --again 이 없으면 reused 만 붙인다', () => {
    const args = ['--module', 'api', '--name', 'add index', '--branch', 'feat-a']
    assert.equal(reserve([...args, '--again']), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(reserve(args), 'RESERVED api V3 db/api/V3__add_index.sql reused\n')
  })
})
