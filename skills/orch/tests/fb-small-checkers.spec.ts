// reserve-migration.ts 의 --again 이 RESERVED 줄 끝에 same 이나 new <옛 번호> 를 붙이는지 본다.
// 임시 git 저장소와 bare origin, 가짜 gh(열린 PR 없음)로 돌린다. GitHub 에는 닿지 않는다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fakeBin } from './fixtures/fake-bin.ts'

const SCRIPT = fileURLToPath(new URL('../scripts/queue/reserve-migration.ts', import.meta.url))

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
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--repo', repo, ...args], {
    env,
    cwd: tmp,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(done.status, 0, `종료 코드 ${done.status}\n${done.stdout}${done.stderr}`)
  return done.stdout
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'fb-small-checkers-')))
  repo = join(tmp, 'repo')
  mkdirSync(repo)
  const gh = fakeBin(tmp, 'gh', [{ stdout: '[]\n' }])
  env = {
    ...process.env,
    GH: gh.path,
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

describe('--again 의 번호 표시', () => {
  test('설명만 바꿔 번호를 유지하면 same 을 붙인다', () => {
    assert.equal(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a']), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(reserve(['--module', 'api', '--name', 'add key', '--branch', 'feat-a', '--again']), 'RESERVED api V3 db/api/V3__add_key.sql same\n')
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
