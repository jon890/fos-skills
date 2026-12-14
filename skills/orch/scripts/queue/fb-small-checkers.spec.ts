// reserve-migration.ts 의 --again 이 RESERVED 줄 끝에 same 이나 new <옛 번호> 를 붙이는지 본다.
// git 메모리 가짜의 임시 저장소와 bare origin 으로 돌린다. GitHub 는 PR 이 하나도 없는 메모리 모델이다(fixtures/github-spec.ts).
// main 은 테스트 프로세스 안에서 부른다(tests/helpers/queue-world.ts).

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { MemoryGit } from '../../../../modules/testkit/git-memory.ts'
import { memoryCalls, withMemorySpec, writeMemorySpec } from '../../tests/fixtures/github-spec.ts'
import type { MemoryCall } from '../../tests/fixtures/github-spec.ts'
import { callIn } from '../../tests/helpers/queue-world.ts'
import { main as orch } from '../../bin/orch.ts'
import { freshReference, throughEntry } from '../../tests/helpers/entry-start.ts'
import { main } from './reserve-migration.ts'

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let memory: MemoryGit

function git(args: string[], cwd = repo): void {
  const done = memory.run(args, { cwd })
  assert.equal(done.code, 0, `git ${args.join(' ')}: ${done.stderr}`)
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

async function reserve(args: string[]): Promise<string> {
  const call = { ...env, GITHUB_MEMORY: join(tmp, 'github.json'), GITHUB_MEMORY_CALLS: join(tmp, 'github-calls.log') }
  // gh 는 bins 에 없어 포트를 거치지 않은 gh 호출이 있으면 callIn 이 실패시킨다
  const done = await callIn(() => withMemorySpec(call, () => main(['--repo', repo, ...args])), call, { git: (argv, opts) => memory.run(argv.slice(1), opts) }, { cwd: tmp })
  assert.equal(done.code, 0, `종료 코드 ${done.code}\n${done.stdout}${done.stderr}`)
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
  memory = new MemoryGit()
  git(['init', '-q', '-b', 'main'])
  write(join(repo, 'db', 'api', 'V2__a.sql'), 'select 1;\n')
  git(['add', '-A'])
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

// 실행들의 포트 호출(github-spec.ts 의 memoryCalls 꼴)
function portCalls(): MemoryCall[] {
  return memoryCalls(join(tmp, 'github-calls.log'))
}

test('진입점은 orch queue reserve 를 reserve-migration.ts 에 같은 인자로 넘긴다', async () => {
  freshReference(join(repo, '.orch'))
  const r = await throughEntry((start) => orch(['queue', 'reserve', '--module', 'api', '--name', 'x', '--repo', repo], start), repo)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [['queue/reserve-migration.ts', ['--module', 'api', '--name', 'x', '--repo', repo]]],
  )
})

describe('--again 의 번호 표시', () => {
  test('설명만 바꿔 번호를 유지하면 same 을 붙인다', async () => {
    assert.equal(await reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a']), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(await reserve(['--module', 'api', '--name', 'add key', '--branch', 'feat-a', '--again']), 'RESERVED api V3 db/api/V3__add_key.sql same\n')
    assert.ok(
      portCalls().some((call) => call.method === 'pulls.list' && (call.args[0] as { state?: string }).state === 'open'),
      `열린 PR 을 포트로 읽는다:\n${JSON.stringify(portCalls())}`,
    )
  })

  test('새 번호를 받으면 new 와 옛 번호를 붙인다', async () => {
    const args = ['--module', 'api', '--name', 'add index', '--branch', 'feat-a']
    assert.equal(await reserve(args), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(await reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c']), 'RESERVED api V4 db/api/V4__other.sql\n')
    assert.equal(await reserve([...args, '--again']), 'RESERVED api V5 db/api/V5__add_index.sql new V3\n')
  })

  test('옛 예약이 없으면 --again 이어도 아무것도 붙이지 않고, --again 이 없으면 reused 만 붙인다', async () => {
    const args = ['--module', 'api', '--name', 'add index', '--branch', 'feat-a']
    assert.equal(await reserve([...args, '--again']), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(await reserve(args), 'RESERVED api V3 db/api/V3__add_index.sql reused\n')
  })
})
