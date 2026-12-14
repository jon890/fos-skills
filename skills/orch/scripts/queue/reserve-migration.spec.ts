// reserve-migration.ts 를 임시 git 저장소와 bare origin, GitHub 포트의 메모리 모델로 본다. GitHub 에는 닿지 않는다.
// 저장소의 main 에는 db/api/V2__a.sql 이 있고 설정의 migrations.dirs 는 {"api": "db/api"} 다.
// 스크립트는 같은 프로세스 실행기(fixtures/github-memory-main.ts)로 돈다. 메모리 모델은 열린 PR 조회에 open 행을,
// 브랜치의 PR 조회(head 조건)에 heads 의 답을 낸다. 그 밖의 목록 조회는 빈 목록이다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { main } from './reserve-migration.ts'
import { localDateDigits } from '../lib/pr/reservations.ts'
import { GITHUB_PR_FILES_MAX } from '../lib/pr/pr-files.ts'
import type { ListAnswer, MemorySpec } from '../../tests/fixtures/github-memory-main.ts'

const SCRIPT = fileURLToPath(new URL('./reserve-migration.ts', import.meta.url))
const RUNNER = fileURLToPath(new URL('../../tests/fixtures/github-memory-main.ts', import.meta.url))
const OLD = '2020-01-01T00:00:00Z'
const LATER = '2099-01-01T00:00:00Z'

type Json = Record<string, unknown>
type Result = { status: number | null; stdout: string; stderr: string }

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
// 메모리 모델의 꾸밈(github 도우미가 쓴다)과 받은 호출(`<메서드> <인자>` 줄)
let memory: MemorySpec
const gh = { calls: () => (existsSync(join(tmp, 'memory-calls')) ? readFileSync(join(tmp, 'memory-calls'), 'utf8').split('\n').filter(Boolean) : []) }

function git(args: string[], cwd = repo): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`)
}

function porcelain(paths: string[], cwd = repo): string {
  const done = spawnSync('git', ['status', '--porcelain', '--', ...paths], { cwd, encoding: 'utf8', env })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function stateFile(name: string): string {
  return join(repo, '.orch', 'state', name)
}

function reservations(): Json[] {
  return (JSON.parse(readFileSync(stateFile('migration-reservations.json'), 'utf8')) as { reservations: Json[] }).reservations
}

function seed(list: Json[]): void {
  write(stateFile('migration-reservations.json'), JSON.stringify({ reservations: list }))
}

function entry(branch: string, label: string, at: string): Json {
  return { module: 'api', version: [Number(label.slice(1))], label, branch, name: 'old', path: `db/api/${label}__old.sql`, at }
}

function openPr(number: number, branch: string, ...paths: string[]): Json {
  return { number, headRefName: branch, baseRefName: 'main', files: paths.map((path) => ({ path, changeType: 'ADDED' })) }
}

type Answer = Omit<ListAnswer, 'query'>
// 바뀐 파일을 다시 읽는 사례의 꾸밈. url 은 저장소 주소, files 는 PR 7 의 REST 파일 목록(실패면 failure), view 는 PR 7 의 브랜치 사실이다
type Extra = { url?: string; files?: Json[]; filesFailure?: MemorySpec['failures']; view?: Json }

// open 은 열린 PR 조회의 답(openRule 은 그 실패), heads 는 브랜치마다 head 조회의 답이다. extra 는 바뀐 파일을 다시 읽는 사례의 꾸밈이다
function github(opts: { open?: Json[]; openRule?: Answer; heads?: Record<string, Answer>; extra?: Extra } = {}): void {
  const extra = opts.extra ?? {}
  memory = {
    state: {
      repo: extra.url ? { url: extra.url } : {},
      prs: extra.view ? { 7: extra.view } : {},
      files: extra.files ? { 7: extra.files } : {},
    },
    lists: [
      { query: { state: 'open', fields: 'number,headRefName,baseRefName,files' }, rows: opts.open ?? [], ...opts.openRule },
      ...Object.entries(opts.heads ?? {}).map(([head, answer]) => ({ query: { head }, ...answer })),
      { query: {}, rows: [] },
    ],
    failures: extra.filesFailure ?? {},
  }
}

function prs(...rows: Json[]): Answer {
  return { rows }
}

function fails(stderr: string): Answer {
  return { failure: { kind: 'exit', code: 1, stderr } }
}

// 3000개 fixture. cat-file -e 는 성공하고, diff --name-status -M 만 가짜 출력을 낸다. 나머지 git 은 진짜다.
function useDiffGit(diff: { stdout?: string; code?: number }): void {
  const found = spawnSync('which', ['git'], { encoding: 'utf8', env })
  assert.equal(found.status, 0, found.stderr)
  const bin = join(tmp, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'git'),
    `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
if (args.includes('diff') && args.includes('--name-status') && args.includes('-M')) {
  const code = ${diff.code ?? 0}
  if (code !== 0) process.exit(code)
  process.stdout.write(${JSON.stringify(diff.stdout ?? '')})
  process.exit(0)
}
if (args.includes('cat-file') && args.includes('-e')) process.exit(0)
const done = spawnSync(${JSON.stringify(found.stdout.trim())}, args, { encoding: 'utf8' })
if (done.stdout) process.stdout.write(done.stdout)
if (done.stderr) process.stderr.write(done.stderr)
process.exit(done.status === null ? 1 : done.status)
`,
    { mode: 0o755 },
  )
  chmodSync(join(bin, 'git'), 0o755)
  env.PATH = `${bin}${delimiter}${env.PATH ?? ''}`
}

function cappedRest(count: number): Json[] {
  return Array.from({ length: count }, (_, i) => ({ filename: `notes/${i}.md`, status: 'added' }))
}

function cappedDiff(count: number, extra: string): string {
  return [...Array.from({ length: count }, (_, i) => `M\tnotes/${i}.md`), extra].join('\n') + '\n'
}

const REF_VIEW = { baseRefName: 'main', headRefOid: 'a'.repeat(40), headRefName: 'feat-b', isCrossRepository: false }
const ACME = 'https://github.example/acme/repo'

// 지금의 메모리 모델 꾸밈을 파일로 쓴다. 실행마다 받은 호출 기록을 새로 쓴다
function writeMemory(): void {
  writeFileSync(join(tmp, 'memory.json'), JSON.stringify(memory))
  rmSync(join(tmp, 'memory-calls'), { force: true })
}

// 포트를 거치지 않은 gh 호출은 없어야 한다
function noDirectGh(): void {
  assert.equal(existsSync(join(tmp, 'gh-argv')) ? readFileSync(join(tmp, 'gh-argv'), 'utf8') : '', '')
}

function reserve(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Result {
  writeMemory()
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', RUNNER, SCRIPT, '--repo', repo, ...args], {
    env: { ...env, ...opts.env },
    cwd: opts.cwd ?? tmp,
    encoding: 'utf8',
    timeout: 60_000,
  })
  noDirectGh()
  return { status: done.status, stdout: done.stdout, stderr: done.stderr }
}

function reserveAsync(args: string[], extra: NodeJS.ProcessEnv = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    writeMemory()
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', RUNNER, SCRIPT, '--repo', repo, ...args], { env: { ...env, ...extra }, cwd: tmp })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.once('error', reject)
    child.once('close', (status) => resolve({ status, stdout, stderr }))
  })
}

function ok(done: Result): string {
  assert.equal(done.status, 0, `종료 코드 ${done.status}\n${done.stdout}${done.stderr}`)
  return done.stdout
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'reserve-migration-')))
  repo = join(tmp, 'repo')
  mkdirSync(repo)
  memory = { state: {}, lists: [{ query: {}, rows: [] }] }
  env = {
    ...process.env,
    GITHUB_MEMORY: join(tmp, 'memory.json'),
    GITHUB_MEMORY_CALLS: join(tmp, 'memory-calls'),
    FAKE_GH_CALLS: join(tmp, 'gh-argv'),
    // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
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
  github({ open: [openPr(7, 'feat-b', 'db/api/V3__b.sql')] })
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

for (const { scenario, kind, modules } of [
  { scenario: 'SQL 예약에서 알 수 없는 모듈을 주면 모듈 이름과 폴더를 보여준다', kind: 'sql', modules: 'api=db/api, common=db/common' },
  { scenario: 'Java 예약에서 알 수 없는 모듈을 주면 모듈에 연결된 폴더를 모두 보여준다', kind: 'java', modules: 'api=java/api, api=java/legacy' },
  { scenario: 'ADR 예약에서 알 수 없는 모듈을 주면 모듈 이름과 폴더를 보여준다', kind: 'adr', modules: 'common=common/docs/adr, root=docs/adr' },
]) {
  test(scenario, async (t) => {
    const orchDir = process.env.ORCH_DIR
    delete process.env.ORCH_DIR
    t.after(() => {
      if (orchDir !== undefined) process.env.ORCH_DIR = orchDir
    })
    write(
      join(repo, '.orch', 'config.json'),
      JSON.stringify({
        migrations: { dirs: { common: 'db/common', api: 'db/api' }, watch: { api: ['java/api', 'java/legacy'] } },
        adr: { dirs: { root: 'docs/adr', common: 'common/docs/adr' } },
      }),
    )
    const error = t.mock.method(process.stderr, 'write', () => true)
    assert.equal(await main(['--repo', repo, '--kind', kind, '--module', 'missing', '--name', 'a']), 2)
    assert.ok(error.mock.calls.some((call) => String(call.arguments[0]).endsWith(`있는 모듈: ${modules}\n`)))
  })
}

describe('예약', () => {
  test('watch 전용 Java 폴더의 번호도 피하지만 예약 파일 경로는 dirs 에 둔다', () => {
    write(join(repo, 'src', 'main', 'java', 'db', 'migration', 'V10__old.java'), 'class Old {}\n')
    git(['add', '.'])
    git(['commit', '-q', '-m', 'java migration'])
    git(['push', '-q', 'origin', 'main'])
    write(
      join(repo, '.orch', 'config.json'),
      JSON.stringify({
        migrations: {
          dirs: { api: 'db/api' },
          watch: { api: ['src/main/java/db/migration'] },
        },
      }),
    )
    github({ open: [] })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V11 db/api/V11__add_index.sql\n')
  })

  test('--kind java 는 watch 폴더에 대소문자를 지킨 .java 경로를 내고 SQL 과 같은 번호 공간을 쓴다', () => {
    write(
      join(repo, '.orch', 'config.json'),
      JSON.stringify({
        migrations: {
          dirs: { api: 'db/api' },
          watch: { api: ['src/main/java/db/migration'] },
        },
      }),
    )
    const java = ['--module', 'api', '--name', 'GroupSettingBackfill', '--kind', 'java', '--branch', 'feat-a']
    assert.equal(ok(reserve(java)), 'RESERVED api V4 src/main/java/db/migration/V4__GroupSettingBackfill.java\n')
    assert.equal(ok(reserve(java)), 'RESERVED api V4 src/main/java/db/migration/V4__GroupSettingBackfill.java reused\n')
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-c'])), 'RESERVED api V5 db/api/V5__add_index.sql\n')
    assert.deepEqual(
      reservations().map((r) => r.name),
      ['GroupSettingBackfill', 'add_index'],
    )
  })

  test('--kind java 는 watch 폴더가 여럿이면 --dir 로 고르고 dirs 에 없는 모듈도 받는다', () => {
    write(
      join(repo, '.orch', 'config.json'),
      JSON.stringify({
        migrations: {
          dirs: { api: 'db/api' },
          watch: { batch: ['batch/java/db/migration', 'batch/legacy/db/migration'] },
        },
      }),
    )
    const args = ['--module', 'batch', '--name', 'Backfill', '--kind', 'java', '--branch', 'feat-a']
    const missing = reserve(args)
    assert.equal(missing.status, 2, missing.stdout + missing.stderr)
    assert.match(missing.stderr, /여럿이라 --dir 로 고른다/)
    const wrong = reserve([...args, '--dir', 'db/api'])
    assert.equal(wrong.status, 2, wrong.stdout + wrong.stderr)
    assert.match(wrong.stderr, /migrations\.watch 에 없다/)
    assert.equal(ok(reserve([...args, '--dir', 'batch/legacy/db/migration/'])), 'RESERVED batch V1 batch/legacy/db/migration/V1__Backfill.java\n')
  })

  test('--kind java 의 설명만 바꾼 --again --rename 은 번호를 유지하고 클래스 이름을 고친다', () => {
    git(['checkout', '-q', '-B', 'feat-a'])
    write(
      join(repo, '.orch', 'config.json'),
      JSON.stringify({
        migrations: {
          dirs: { api: 'db/api' },
          watch: { api: ['src/main/java/db/migration'] },
        },
      }),
    )
    const args = ['--module', 'api', '--name', 'OldTitle', '--kind', 'java', '--branch', 'feat-a']
    const oldPath = 'src/main/java/db/migration/V4__OldTitle.java'
    const newPath = 'src/main/java/db/migration/V4__NewTitle.java'
    assert.equal(ok(reserve(args, { cwd: repo })), `RESERVED api V4 ${oldPath}\n`)
    write(join(repo, oldPath), 'public class V4__OldTitle {}\n// V4__OldTitleExtra\n')
    assert.equal(
      ok(reserve(['--module', 'api', '--name', 'NewTitle', '--kind', 'java', '--branch', 'feat-a', '--again', '--rename'], { cwd: repo })),
      `RESERVED api V4 ${newPath} same\nRENAMED ${oldPath} ${newPath}\n`,
    )
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), 'utf8'), 'public class V4__NewTitle {}\n// V4__OldTitleExtra\n')
    assert.deepEqual(
      reservations().map((r) => [r.label, r.name, r.path]),
      [['V4', 'NewTitle', newPath]],
    )
  })

  test('base 최고와 다른 브랜치의 열린 PR 을 넘는 번호를 작업 디렉터리의 브랜치로 예약한다', () => {
    git(['checkout', '-q', '-B', 'feat-a'])
    const out = ok(reserve(['--module', 'api', '--name', 'Add index'], { cwd: repo }))
    assert.equal(out, 'RESERVED api V4 db/api/V4__add_index.sql\n')
    const [saved, ...rest] = reservations()
    assert.deepEqual(rest, [])
    assert.deepEqual(
      { ...saved, at: typeof saved.at },
      {
        module: 'api',
        version: [4],
        label: 'V4',
        branch: 'feat-a',
        name: 'add_index',
        path: 'db/api/V4__add_index.sql',
        at: 'string',
      },
    )
    assert.ok(!Number.isNaN(Date.parse(saved.at as string)), `at 이 시각이 아니다: ${saved.at}`)
    assert.equal(existsSync(stateFile('migration-reservations.lock')), false, '잠금이 남았다')
  })

  test('같은 인자로 다시 부르면 같은 예약을 reused 로 준다. --again 이면 새 번호다', () => {
    const args = ['--module', 'api', '--name', 'add index', '--branch', 'feat-a']
    assert.equal(ok(reserve(args)), 'RESERVED api V4 db/api/V4__add_index.sql\n')
    const first = reservations()
    assert.equal(ok(reserve(args)), 'RESERVED api V4 db/api/V4__add_index.sql reused\n')
    assert.deepEqual(reservations(), first)
    // 다른 브랜치가 V5 를 예약한 뒤 --again 이면 자기 V4 를 버리고 V6 을 받는다
    assert.equal(ok(reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c'])), 'RESERVED api V5 db/api/V5__other.sql\n')
    assert.equal(ok(reserve([...args, '--again'])), 'RESERVED api V6 db/api/V6__add_index.sql new V4\n')
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [
        ['feat-c', 'V5'],
        ['feat-a', 'V6'],
      ],
    )
  })

  test('두 프로세스가 동시에 다른 브랜치로 예약하면 서로 다른 번호를 받는다', async () => {
    git(['branch', 'feat-x'])
    git(['branch', 'feat-y'])
    const done = await Promise.all([reserveAsync(['--module', 'api', '--name', 'add index', '--branch', 'feat-x']), reserveAsync(['--module', 'api', '--name', 'add index', '--branch', 'feat-y'])])
    const labels = done.map((d) => ok(d).trim().split(' ')[2]).sort()
    assert.deepEqual(labels, ['V4', 'V5'])
    assert.deepEqual(
      reservations()
        .map((r) => r.label)
        .sort(),
      ['V4', 'V5'],
    )
  })

  test('살아 있는 다른 pid 가 잠금을 쥐고 있으면 기다린 뒤 LOCK-TIMEOUT 과 4 다', () => {
    const lock = stateFile('migration-reservations.lock')
    write(lock, String(process.pid))
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'], { env: { RESERVE_LOCK_WAIT_MS: '300' } })
    assert.equal(done.status, 4, done.stdout + done.stderr)
    assert.equal(done.stdout, `LOCK-TIMEOUT ${lock}\n`)
    assert.equal(readFileSync(lock, 'utf8'), String(process.pid), '남의 잠금을 지웠다')
    assert.equal(existsSync(stateFile('migration-reservations.json')), false)
  })

  test('다시 줄 예약의 번호가 base 최고 이하가 되면 새 번호와 renewed 다', () => {
    const args = ['--module', 'api', '--name', 'add index', '--branch', 'feat-a']
    assert.equal(ok(reserve(args)), 'RESERVED api V4 db/api/V4__add_index.sql\n')
    // 다른 PC 에서 같은 번호가 머지됐다
    write(join(repo, 'db', 'api', 'V4__elsewhere.sql'), 'select 4;\n')
    git(['add', '.'])
    git(['commit', '-q', '-m', 'V4'])
    git(['push', '-q', 'origin', 'main'])
    assert.equal(ok(reserve(args)), 'RESERVED api V5 db/api/V5__add_index.sql renewed\n')
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [['feat-a', 'V5']],
    )
  })
})

describe('정리', () => {
  test('예약 뒤에 머지된 PR 이 있으면 원격 브랜치가 남아도 다음 호출이 PRUNED 로 지우고 그 번호를 다시 쓴다', () => {
    git(['push', '-q', 'origin', 'main:refs/heads/feat-old'])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    github({ open: [openPr(7, 'feat-b', 'db/api/V3__b.sql')], heads: { 'feat-old': prs({ state: 'MERGED', mergedAt: LATER, closedAt: LATER }) } })
    const out = ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a']))
    assert.equal(out, 'PRUNED api V4 feat-old\nRESERVED api V4 db/api/V4__add_index.sql\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-a'],
    )
  })

  test('예약 뒤에 머지된 PR 이 있으면 로컬 브랜치가 남아도 지운다', () => {
    git(['branch', 'feat-old'])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    github({ open: [openPr(7, 'feat-b', 'db/api/V3__b.sql')], heads: { 'feat-old': prs({ state: 'MERGED', mergedAt: LATER, closedAt: LATER }) } })
    assert.equal(ok(reserve(['--prune'])), 'PRUNED api V4 feat-old\nPRUNE-DONE 1\n')
    assert.deepEqual(reservations(), [])
  })

  test('브랜치 없음으로 판정한 뒤 잠금을 기다리는 사이 로컬 브랜치가 생기면 남긴다', async () => {
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    // 명령의 git 호출을 진짜 git 으로 넘기고, 끝난 뒤에 인자를 기록하는 래퍼다. 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env }).stdout.trim()
    assert.ok(realGit, 'git 을 찾지 못했다')
    const binDir = join(tmp, 'git-bin')
    const log = join(tmp, 'git-calls.jsonl')
    write(
      join(binDir, 'git'),
      `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const argv = process.argv.slice(2)
const done = spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' })
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n')
process.exitCode = done.status ?? 1
`,
    )
    chmodSync(join(binDir, 'git'), 0o755)
    const checkedLocal = () =>
      existsSync(log) &&
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line)
        .some((line) => {
          const argv = JSON.parse(line) as string[]
          return argv.includes('show-ref') && argv.includes('refs/heads/feat-old')
        })
    // 테스트 프로세스가 잠금을 쥔 동안 명령은 잠금 밖의 판정(PR 없음, 원격과 로컬 모두 없음)을 마치고 잠금을 기다린다
    const lock = stateFile('migration-reservations.lock')
    write(lock, String(process.pid))
    const running = reserveAsync(['--prune'], { RESERVE_LOCK_WAIT_MS: '30000', PATH: `${binDir}${delimiter}${env.PATH ?? ''}` })
    // 잠금 밖 판정의 show-ref 가 끝난 것을 본 뒤에 브랜치를 만든다. 그 호출은 잠금을 잡기 전의 것뿐이다
    const deadline = Date.now() + 20_000
    while (!checkedLocal() && Date.now() < deadline) await sleep(50)
    assert.ok(checkedLocal(), '20초 안에 잠금 밖 판정의 show-ref 호출이 기록되지 않았다')
    git(['branch', 'feat-old'])
    rmSync(lock)
    const done = await running
    assert.equal(ok(done), 'PRUNE-DONE 0\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-old'],
    )
  })

  test('예약 뒤에 머지 없이 닫힌 PR 만 있고 로컬 브랜치가 있으면 남긴다', () => {
    git(['branch', 'feat-old'])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    github({ heads: { 'feat-old': prs({ state: 'CLOSED', mergedAt: null, closedAt: LATER }) } })
    assert.equal(ok(reserve(['--prune'])), 'PRUNE-DONE 0\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-old'],
    )
  })

  test('예약 뒤에 머지 없이 닫힌 PR 은 세지 않고 원격 브랜치가 있으면 남긴다', () => {
    git(['push', '-q', 'origin', 'main:refs/heads/feat-old'])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    github({ heads: { 'feat-old': prs({ state: 'CLOSED', mergedAt: null, closedAt: LATER }) } })
    assert.equal(ok(reserve(['--prune'])), 'PRUNE-DONE 0\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-old'],
    )
  })

  test('예약 전에 머지된 옛 PR 만 있고 로컬 브랜치가 있으면 남긴다', () => {
    git(['branch', 'feat-old'])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    github({ open: [openPr(7, 'feat-b', 'db/api/V3__b.sql')], heads: { 'feat-old': prs({ state: 'MERGED', mergedAt: OLD, closedAt: OLD }) } })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V5 db/api/V5__add_index.sql\n')
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [
        ['feat-old', 'V4'],
        ['feat-a', 'V5'],
      ],
    )
  })

  test('그 브랜치의 PR 조회가 실패하면 브랜치가 없어도 남긴다', () => {
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    github({ open: [openPr(7, 'feat-b', 'db/api/V3__b.sql')], heads: { 'feat-old': fails('HTTP 502\n') } })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V5 db/api/V5__add_index.sql\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-old', 'feat-a'],
    )
  })

  test('PR 이 없고 로컬 브랜치만 있으면 남긴다', () => {
    git(['branch', 'feat-old'])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    assert.equal(ok(reserve(['--prune'])), 'PRUNE-DONE 0\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-old'],
    )
  })

  test('PR 이 없고 원격과 로컬에 모두 없으면 PRUNED 다', () => {
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    const out = ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a']))
    assert.equal(out, 'PRUNED api V4 feat-old\nRESERVED api V4 db/api/V4__add_index.sql\n')
  })

  test('예약 뒤 유예 안이면 아직 만들지 않은 브랜치의 예약을 지우지 않고 같은 번호를 또 주지 않는다', () => {
    // 코디네이터가 worker 를 띄우기 전에 --branch 로 아직 없는 브랜치의 번호를 받아 둔다
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-new'])), 'RESERVED api V4 db/api/V4__add_index.sql\n')
    const out = ok(reserve(['--module', 'api', '--name', 'add col', '--branch', 'feat-a']))
    assert.equal(out, 'RESERVED api V5 db/api/V5__add_col.sql\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-new', 'feat-a'],
    )
  })

  test('유예가 지난 뒤에도 브랜치가 없으면 지운다', () => {
    seed([entry('feat-old', 'V4', new Date(Date.now() - 60_000).toISOString())])
    assert.equal(ok(reserve(['--prune'])), 'PRUNE-DONE 0\n')
    assert.equal(ok(reserve(['--prune'], { env: { RESERVE_GONE_GRACE_MS: '1000' } })), 'PRUNED api V4 feat-old\nPRUNE-DONE 1\n')
    assert.deepEqual(reservations(), [])
  })

  test('원격에만 브랜치가 있으면 남긴다', () => {
    git(['push', '-q', 'origin', 'main:refs/heads/feat-old'])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    assert.equal(ok(reserve(['--prune'])), 'PRUNE-DONE 0\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-old'],
    )
  })

  test('PR 이 없고 ls-remote 가 실패하면 남긴다', () => {
    git(['remote', 'set-url', 'origin', join(tmp, 'missing.git')])
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z')])
    assert.equal(ok(reserve(['--prune'])), 'PRUNE-DONE 0\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-old'],
    )
  })

  test('--prune 은 지운 것을 파일에 쓰고 PRUNE-DONE 1 과 0 이다', () => {
    seed([entry('feat-old', 'V4', '2026-10-27T00:00:00Z'), entry('feat-a', 'V5', '2026-10-27T00:00:00Z')])
    assert.equal(ok(reserve(['--prune'])), 'PRUNED api V4 feat-old\nPRUNE-DONE 1\n')
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-a'],
    )
  })

  test('--prune 은 지울 항목이 없어도 형식이 틀린 예약을 빼고 PRUNED-INVALID 를 낸다', () => {
    const valid = entry('feat-a', 'V5', '2026-10-27T00:00:00Z')
    seed([valid, { module: 'api' }])
    const done = reserve(['--prune'])
    assert.equal(ok(done), 'PRUNED-INVALID 1\nPRUNE-DONE 0\n')
    assert.deepEqual(reservations(), [valid])
  })

  test('형식이 틀린 예약은 stderr 로 알리고 다음 쓰기에서 뺀다', () => {
    seed([entry('feat-a', 'V5', '2026-10-27T00:00:00Z'), { module: 'api' }])
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-c'])
    assert.equal(ok(done), 'RESERVED api V6 db/api/V6__add_index.sql\n')
    assert.match(done.stderr, /경고: 형식이 틀린 예약 1 개를 건너뛴다/)
    assert.deepEqual(
      reservations().map((r) => r.label),
      ['V5', 'V6'],
    )
  })
})

describe('실패', () => {
  test('--name 이 한글뿐이면 사용법 오류 2 다', () => {
    const done = reserve(['--module', 'api', '--name', '인덱스 추가', '--branch', 'feat-a'])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.equal(done.stdout, '')
  })

  test('--kind java 의 이름이 Java 식별자가 아니면 사용법 오류 2 다', () => {
    write(join(repo, '.orch', 'config.json'), JSON.stringify({ migrations: { dirs: { api: 'db/api' }, watch: { api: ['src/main/java/db/migration'] } } }))
    const done = reserve(['--module', 'api', '--name', 'group setting', '--kind', 'java', '--branch', 'feat-a'])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /Java 식별자/)
    assert.equal(existsSync(stateFile('migration-reservations.json')), false)
  })

  test('--kind java 인데 그 모듈의 watch 폴더가 없거나, --kind 가 틀리거나, sql 에 --dir 를 주면 사용법 오류 2 다', () => {
    for (const extra of [
      ['--kind', 'java'],
      ['--kind', 'kotlin'],
      ['--dir', 'db/api'],
    ]) {
      const done = reserve(['--module', 'api', '--name', 'Backfill', '--branch', 'feat-a', ...extra])
      assert.equal(done.status, 2, `${extra.join(' ')}: ${done.stdout}${done.stderr}`)
      assert.equal(done.stdout, '')
    }
  })

  test('설정에 없는 모듈은 사용법 오류 2 다', () => {
    const done = reserve(['--module', 'web', '--name', 'add index', '--branch', 'feat-a'])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /모듈 web 이 없다/)
  })

  test('설정 파일이 틀리면 2 다', () => {
    write(join(repo, '.orch', 'config.json'), JSON.stringify({ migrations: { dirs: { api: '' } } }))
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])
    assert.equal(done.status, 2, done.stdout + done.stderr)
  })

  test('열린 PR 조회가 실패하면 LOOKUP-FAIL 과 1 이고 예약 파일이 바뀌지 않는다', () => {
    ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a']))
    const before = readFileSync(stateFile('migration-reservations.json'), 'utf8')
    github({ openRule: fails('HTTP 502\n') })
    const done = reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.equal(readFileSync(stateFile('migration-reservations.json'), 'utf8'), before)
  })

  test('열린 PR 조회가 GitHub 한도 초과면 다시 시도할 시각을 RATE-LIMITED 줄로 LOOKUP-FAIL 앞에 낸다', () => {
    github({ openRule: fails('RATE-LIMITED 2026-12-14T02:30:49.000Z graphql: API rate limit already exceeded\n') })
    const done = reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^RATE-LIMITED 2026-12-14T02:30:49\.000Z\nLOOKUP-FAIL /)
  })

  test('열린 PR 이 200 개면 잘렸을 수 있어 LOOKUP-FAIL 과 1 이다', () => {
    const open = Array.from({ length: 200 }, (_, i) => openPr(100 + i, `feat-${i}`))
    github({ open })
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.equal(done.stdout, 'LOOKUP-FAIL 열린 PR 이 200 개 이상이라 목록이 잘렸을 수 있다\n')
    assert.equal(existsSync(stateFile('migration-reservations.json')), false)
  })

  test('시각형 base 다음은 1초 뒤이고 같은 예약 파일을 본 다음 예약은 그 시각을 넘긴다', () => {
    write(join(repo, 'db', 'api', 'V20261201234859__a.sql'), 'select 1;\n')
    git(['add', '.'])
    git(['commit', '-q', '-m', 'timestamp'])
    git(['push', '-q', 'origin', 'main'])
    github({ open: [] })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V20261201234900 db/api/V20261201234900__add_index.sql\n')
    assert.equal(ok(reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c'])), 'RESERVED api V20261201234901 db/api/V20261201234901__other.sql\n')
  })

  test('열린 PR 파일이 100개면 다시 읽어 그 뒤의 마이그레이션 번호를 피한다', () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    const rest = [...filler.map((filename) => ({ filename, status: 'added' })), { filename: 'db/api/V9__hidden.sql', status: 'added' }]
    github({
      open: [openPr(7, 'feat-b', ...filler)],
      extra: { url: ACME, files: rest },
    })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V10 db/api/V10__add_index.sql\n')
    const apiCall = gh.calls().find((call) => call.startsWith('pulls.files '))
    assert.ok(apiCall)
    assert.match(apiCall, /"host":"github\.example"/)
  })

  test('잘린 파일 목록을 다시 읽지 못하면 LOOKUP-FAIL 과 1 이다', () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    github({
      open: [openPr(7, 'feat-b', ...filler)],
      extra: { url: ACME, filesFailure: { 'pulls.files': [{ kind: 'exit', code: 1, stderr: 'HTTP 502\n' }] } },
    })
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.match(done.stdout, /HTTP 502/)
    assert.equal(existsSync(stateFile('migration-reservations.json')), false)
  })

  test('저장소 주소에서 호스트를 읽지 못하면 예약하지 않는다', () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    github({
      open: [openPr(7, 'feat-b', ...filler)],
      extra: { url: 'not-a-url' },
    })
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.match(done.stdout, /저장소 주소/)
    assert.equal(
      gh.calls().some((call) => call.startsWith('pulls.files ')),
      false,
    )
    assert.equal(existsSync(stateFile('migration-reservations.json')), false)
  })

  test('열린 PR 파일이 99개면 파일 목록을 다시 읽지 않는다', () => {
    const filler = Array.from({ length: 99 }, (_, i) => `notes/${i}.md`)
    github({ open: [openPr(7, 'feat-b', ...filler)] })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(
      gh.calls().some((call) => call.startsWith('pulls.files ') || call.startsWith('repos.info ')),
      false,
    )
  })

  test('열린 PR 파일이 3000개에서 잘리면 git diff 의 마이그레이션 번호를 피한다', () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    useDiffGit({ stdout: cappedDiff(GITHUB_PR_FILES_MAX, 'A\tdb/api/V9__hidden.sql') })
    github({
      open: [openPr(7, 'feat-b', ...filler)],
      extra: { url: ACME, files: cappedRest(GITHUB_PR_FILES_MAX), view: REF_VIEW },
    })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V10 db/api/V10__add_index.sql\n')
  })

  test('3000개에서 git diff 를 구하지 못하면 예약하지 않는다', () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    useDiffGit({ code: 1 })
    github({
      open: [openPr(7, 'feat-b', ...filler)],
      extra: { url: ACME, files: cappedRest(GITHUB_PR_FILES_MAX), view: REF_VIEW },
    })
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.match(done.stdout, /3000개에서 잘려/)
    assert.equal(existsSync(stateFile('migration-reservations.json')), false)
  })

  test('열린 PR 이 199 개면 예약한다', () => {
    const open = Array.from({ length: 199 }, (_, i) => openPr(100 + i, `feat-${i}`))
    github({ open })
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V3 db/api/V3__add_index.sql\n')
  })

  test('잡지 않은 예외도 LOOKUP-FAIL 한 줄과 1 이다', () => {
    // 잠금 자리에 폴더가 있으면 잠금 내용을 읽다 EISDIR 로 던진다
    mkdirSync(stateFile('migration-reservations.lock'), { recursive: true })
    const done = reserve(['--prune'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL [^\n]*EISDIR[^\n]*\n$/)
  })

  test('예약 파일이 JSON 이 아니면 LOOKUP-FAIL 과 1 이다', () => {
    write(stateFile('migration-reservations.json'), '{')
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL 예약 파일을 읽지 못했다/)
    assert.equal(readFileSync(stateFile('migration-reservations.json'), 'utf8'), '{')
  })

  test('--base 에 origin/ 을 붙여 줘도 브랜치 이름으로 받는다', () => {
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a', '--base', 'origin/main'])), 'RESERVED api V4 db/api/V4__add_index.sql\n')
  })

  test('base 를 받지 못하면 LOOKUP-FAIL 과 1 이다', () => {
    const done = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a', '--base', 'nope'])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL origin nope 를 받지 못했다/)
    assert.equal(existsSync(stateFile('migration-reservations.json')), false)
  })
})

// main 에 docs/adr/017-a.md, docs/adr/INDEX.md, modules/api/docs/adr/003-b.md 를 더하고 adr.dirs 를 둔다.
// 열린 PR 은 feat-b 가 docs/adr/018-x.md 와 db/api/V3__b.sql 을 더한 것이다
describe('ADR 예약', () => {
  function adrReservations(): Json[] {
    return (JSON.parse(readFileSync(stateFile('adr-reservations.json'), 'utf8')) as { reservations: Json[] }).reservations
  }

  function adrEntry(branch: string, label: string, at: string): Json {
    return { module: 'root', version: [Number(label.slice(4))], label, branch, name: 'old', path: `docs/adr/${label.slice(4)}-old.md`, at }
  }

  beforeEach(() => {
    write(join(repo, 'docs', 'adr', '017-a.md'), '# a\n')
    write(join(repo, 'docs', 'adr', 'INDEX.md'), '# 목록\n')
    write(join(repo, 'modules', 'api', 'docs', 'adr', '003-b.md'), '# b\n')
    git(['add', '.'])
    git(['commit', '-q', '-m', 'adr'])
    git(['push', '-q', 'origin', 'main'])
    write(
      join(repo, '.orch', 'config.json'),
      JSON.stringify({
        migrations: { dirs: { api: 'db/api' } },
        adr: { dirs: { root: 'docs/adr', api: 'modules/api/docs/adr/', empty: 'empty/docs/adr' } },
      }),
    )
    github({ open: [openPr(7, 'feat-b', 'docs/adr/018-x.md', 'db/api/V3__b.sql')] })
  })

  test('그 폴더의 base 최고와 열린 PR 을 넘는 번호를 ADR 예약 파일에만 둔다', () => {
    const args = ['--kind', 'adr', '--module', 'root', '--name', 'Reserve ADR number', '--branch', 'feat-a']
    assert.equal(ok(reserve(args)), 'RESERVED root ADR-019 docs/adr/019-reserve-adr-number.md\n')
    assert.equal(ok(reserve(args)), 'RESERVED root ADR-019 docs/adr/019-reserve-adr-number.md reused\n')
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'other', '--branch', 'feat-c'])), 'RESERVED root ADR-020 docs/adr/020-other.md\n')
    assert.deepEqual(
      adrReservations().map((r) => [r.branch, r.label, r.name]),
      [
        ['feat-a', 'ADR-019', 'reserve-adr-number'],
        ['feat-c', 'ADR-020', 'other'],
      ],
    )
    assert.equal(existsSync(stateFile('migration-reservations.json')), false, 'ADR 예약이 마이그레이션 예약 파일에 들어갔다')
  })

  test('폴더마다 번호가 따로다', () => {
    ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a']))
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'api', '--name', 'b', '--branch', 'feat-a'])), 'RESERVED api ADR-004 modules/api/docs/adr/004-b.md\n')
  })

  test('기준 브랜치와 열린 PR 에서 접두사를 읽고 재예약 시 파일과 본문 번호를 바꾼다', () => {
    write(join(repo, 'docs/adr/ADR-B29-base.md'), '# ADR-B29\n')
    git(['add', 'docs/adr'])
    git(['commit', '-q', '-m', 'prefixed adr'])
    git(['push', '-q', 'origin', 'main'])
    git(['checkout', '-q', '-B', 'feat-a'])
    github({ open: [openPr(7, 'feat-b', 'docs/adr/ADR-B30-other.md')] })

    const args = ['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a']
    const oldPath = 'docs/adr/ADR-B31-a.md'
    const newPath = 'docs/adr/ADR-B33-a.md'
    assert.equal(ok(reserve(args, { cwd: repo })), `RESERVED root ADR-B31 ${oldPath}\n`)
    assert.equal(ok(reserve(args, { cwd: repo })), `RESERVED root ADR-B31 ${oldPath} reused\n`)
    write(join(repo, oldPath), '# ADR-B31\n\nADR-B31-a.md, ADR-B310, ADR-B29, ADR\n')
    github({ open: [openPr(7, 'feat-b', 'docs/adr/ADR-B32-other.md'), openPr(8, 'feat-a', oldPath)] })

    assert.equal(ok(reserve([...args, '--again', '--rename'], { cwd: repo })), `RESERVED root ADR-B33 ${newPath} new ADR-B31\nRENAMED ${oldPath} ${newPath}\n`)
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), 'utf8'), '# ADR-B33\n\nADR-B33-a.md, ADR-B310, ADR-B29, ADR\n')
    assert.deepEqual(
      adrReservations().map(({ version, label, path }) => [version, label, path]),
      [[[33], 'ADR-B33', newPath]],
    )
  })

  test('빈 ADR 폴더는 001 부터 예약한다', () => {
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'empty', '--name', 'a', '--branch', 'feat-a'])), 'RESERVED empty ADR-001 empty/docs/adr/001-a.md\n')
  })

  test('마이그레이션 예약과 ADR 예약은 서로의 번호를 세지 않는다', () => {
    seed([entry('feat-c', 'V20', '2026-10-27T00:00:00Z')])
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'api', '--name', 'b', '--branch', 'feat-a'])), 'RESERVED api ADR-004 modules/api/docs/adr/004-b.md\n')
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a'])), 'RESERVED api V21 db/api/V21__add_index.sql\n')
    assert.deepEqual(
      reservations().map((r) => r.label),
      ['V20', 'V21'],
    )
    assert.deepEqual(
      adrReservations().map((r) => r.label),
      ['ADR-004'],
    )
  })

  test('ADR 예약은 마이그레이션 예약 파일이 깨져도 받는다', () => {
    write(stateFile('migration-reservations.json'), '{')
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a'])), 'RESERVED root ADR-019 docs/adr/019-a.md\n')
  })

  test('ADR 예약도 브랜치가 사라지면 다음 ADR 예약이 지운다', () => {
    write(stateFile('adr-reservations.json'), JSON.stringify({ reservations: [adrEntry('feat-old', 'ADR-019', OLD)] }))
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a'])), 'PRUNED root ADR-019 feat-old\nRESERVED root ADR-019 docs/adr/019-a.md\n')
  })

  test('--prune 은 두 예약 파일을 모두 정리하고 수를 합친다', () => {
    seed([entry('feat-old', 'V4', OLD), entry('feat-a', 'V5', OLD)])
    write(stateFile('adr-reservations.json'), JSON.stringify({ reservations: [adrEntry('feat-old', 'ADR-019', OLD), { module: 'root' }] }))
    const done = reserve(['--prune'])
    assert.equal(ok(done), 'PRUNED api V4 feat-old\nPRUNED root ADR-019 feat-old\nPRUNED-INVALID 1\nPRUNE-DONE 2\n')
    assert.match(done.stderr, /경고: 형식이 틀린 ADR 예약 1 개를 건너뛴다/)
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ['feat-a'],
    )
    assert.deepEqual(adrReservations(), [])
  })

  test('ADR 예약에 --dir 을 주거나 설정에 adr 절이 없으면 사용법 오류 2 다', () => {
    const dir = reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a', '--dir', 'docs/adr'])
    assert.equal(dir.status, 2, dir.stdout + dir.stderr)
    write(join(repo, '.orch', 'config.json'), JSON.stringify({ migrations: { dirs: { api: 'db/api' } } }))
    const none = reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a'])
    assert.equal(none.status, 2, none.stdout + none.stderr)
    assert.match(none.stderr, /adr\.dirs 가 비었다/)
    assert.equal(existsSync(stateFile('adr-reservations.json')), false)
  })

  test('--again --rename 으로 ADR 설명만 바꾸면 번호를 유지하고 파일 이름만 바꾼다', () => {
    git(['checkout', '-q', '-B', 'feat-a'])
    const args = ['--kind', 'adr', '--module', 'root', '--name', 'old title', '--branch', 'feat-a']
    const oldPath = 'docs/adr/019-old-title.md'
    const newPath = 'docs/adr/019-new-title.md'
    assert.equal(ok(reserve(args, { cwd: repo })), `RESERVED root ADR-019 ${oldPath}\n`)
    write(join(repo, oldPath), '# ADR-019 old\n')
    assert.equal(
      ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'new title', '--branch', 'feat-a', '--again', '--rename'], { cwd: repo })),
      `RESERVED root ADR-019 ${newPath} same\nRENAMED ${oldPath} ${newPath}\n`,
    )
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), 'utf8'), '# ADR-019 old\n')
    assert.deepEqual(
      adrReservations().map((r) => [r.label, r.name, r.path]),
      [['ADR-019', 'new-title', newPath]],
    )
  })

  function commitDated(): void {
    write(join(repo, 'docs/adr/ADR-20261208-cache-key.md'), '# a\n')
    write(join(repo, 'docs/adr/ADR-20261209-other.md'), '# b\n')
    git(['add', 'docs/adr'])
    git(['commit', '-q', '-m', 'dated adr'])
    git(['push', '-q', 'origin', 'main'])
  }

  test('날짜 꼴은 --date 의 결정한 날을 유지하고 같은 설명은 거부한다', () => {
    commitDated()
    const first = reserve(['--kind', 'adr', '--module', 'root', '--name', 'new decision', '--branch', 'feat-a', '--date', '2026-12-08'])
    assert.equal(ok(first), 'RESERVED root ADR-20261208 docs/adr/ADR-20261208-new-decision.md\n')
    const second = reserve(['--kind', 'adr', '--module', 'root', '--name', 'another one', '--branch', 'feat-c', '--date', '2026-12-08'])
    assert.equal(ok(second), 'RESERVED root ADR-20261208 docs/adr/ADR-20261208-another-one.md\n')
    const clash = reserve(['--kind', 'adr', '--module', 'root', '--name', 'cache key', '--branch', 'feat-d', '--date', '2026-12-08'])
    assert.equal(clash.status, 2, clash.stdout + clash.stderr)
    assert.match(clash.stderr, /ADR-20261208 \/ cache-key/)
    assert.equal(clash.stdout, '')
    assert.deepEqual(
      adrReservations().map((r) => r.name),
      ['new-decision', 'another-one'],
    )
    assert.equal(
      ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'after reject', '--branch', 'feat-e', '--date', '2026-12-08'])),
      'RESERVED root ADR-20261208 docs/adr/ADR-20261208-after-reject.md\n',
    )
  })

  test('날짜 꼴에서 결정한 날을 생략하면 두 설명이 같은 로컬 날짜다', () => {
    write(join(repo, 'docs/adr/ADR-20261201-old.md'), '# old\n')
    git(['add', 'docs/adr'])
    git(['commit', '-q', '-m', 'old dated adr'])
    git(['push', '-q', 'origin', 'main'])
    const label = `ADR-${localDateDigits(new Date().toISOString())}`
    const alpha = ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'alpha', '--branch', 'feat-a']))
    const beta = ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'beta', '--branch', 'feat-c']))
    assert.equal(alpha, `RESERVED root ${label} docs/adr/${label}-alpha.md\n`)
    assert.equal(beta, `RESERVED root ${label} docs/adr/${label}-beta.md\n`)
  })

  test('번호 꼴 폴더에 --date 를 주면 사용법 오류 2 다', () => {
    const done = reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a', '--date', '2026-12-08'])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /번호로 이름을 짓는다/)
    assert.equal(existsSync(stateFile('adr-reservations.json')), false)
    const empty = reserve(['--kind', 'adr', '--module', 'empty', '--name', 'a', '--branch', 'feat-a', '--date', '2026-12-08'])
    assert.equal(empty.status, 2, empty.stdout + empty.stderr)
    assert.match(empty.stderr, /번호로 이름을 짓는다/)
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'api', '--name', 'b', '--branch', 'feat-a'])), 'RESERVED api ADR-004 modules/api/docs/adr/004-b.md\n')
    const api = reserve(['--kind', 'adr', '--module', 'api', '--name', 'c', '--branch', 'feat-c', '--date', '2026-12-08'])
    assert.equal(api.status, 2, api.stdout + api.stderr)
    assert.match(api.stderr, /번호로 이름을 짓는다/)
  })

  test('--date 는 adr 이 아니거나 없는 날이면 사용법 오류 2 다', () => {
    const sql = reserve(['--module', 'api', '--name', 'add index', '--branch', 'feat-a', '--date', '2026-12-08'])
    assert.equal(sql.status, 2, sql.stdout + sql.stderr)
    assert.match(sql.stderr, /--date 는 --kind adr/)
    for (const value of ['2026/12/08', '20261208', '2026-02-29', '2026-13-01', '2026-00-10']) {
      const done = reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a', '--date', value])
      assert.equal(done.status, 2, `${value}\n${done.stderr}`)
      assert.match(done.stderr, value === '2026-02-29' || value === '2026-13-01' || value === '2026-00-10' ? /없는 날/ : /YYYY-MM-DD/)
    }
    const leap = reserve(['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a', '--date', '2024-02-29'])
    assert.equal(leap.status, 2, leap.stdout + leap.stderr)
    assert.match(leap.stderr, /번호로 이름을 짓는다/)
    const prune = reserve(['--prune', '--date', '2026-12-08'])
    assert.equal(prune.status, 2, prune.stdout + prune.stderr)
    assert.match(prune.stderr, /--prune 은 --repo 와만/)
  })

  test('날짜 꼴 예약을 다시 부르면 저장된 날짜를 유지한다', () => {
    commitDated()
    const args = ['--kind', 'adr', '--module', 'root', '--name', 'new decision', '--branch', 'feat-a', '--date', '2026-12-08']
    assert.equal(ok(reserve(args)), 'RESERVED root ADR-20261208 docs/adr/ADR-20261208-new-decision.md\n')
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'new decision', '--branch', 'feat-a'])), 'RESERVED root ADR-20261208 docs/adr/ADR-20261208-new-decision.md reused\n')
  })

  test('날짜 꼴에서 설명만 바꾼 --again 은 날짜를 유지한다', () => {
    commitDated()
    git(['checkout', '-q', '-B', 'feat-a'])
    const oldPath = 'docs/adr/ADR-20261208-old-title.md'
    const newPath = 'docs/adr/ADR-20261208-new-title.md'
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'old title', '--branch', 'feat-a', '--date', '2026-12-08'], { cwd: repo })), `RESERVED root ADR-20261208 ${oldPath}\n`)
    write(join(repo, oldPath), '# ADR-20261208 old\n')
    assert.equal(
      ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'new title', '--branch', 'feat-a', '--again', '--rename'], { cwd: repo })),
      `RESERVED root ADR-20261208 ${newPath} same\nRENAMED ${oldPath} ${newPath}\n`,
    )
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), 'utf8'), '# ADR-20261208 old\n')
  })

  test('날짜 꼴에서 그 날의 설명으로 --again 하면 예약을 밀지 않는다', () => {
    commitDated()
    assert.equal(
      ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'old title', '--branch', 'feat-a', '--date', '2026-12-08'])),
      'RESERVED root ADR-20261208 docs/adr/ADR-20261208-old-title.md\n',
    )
    const done = reserve(['--kind', 'adr', '--module', 'root', '--name', 'cache key', '--branch', 'feat-a', '--again'])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /cache-key/)
    assert.deepEqual(
      adrReservations().map((r) => [r.label, r.name]),
      [['ADR-20261208', 'old-title']],
    )
  })

  test('열린 PR 의 같은 날 다른 설명은 받고 같은 설명은 거부한다', () => {
    commitDated()
    github({ open: [openPr(7, 'feat-b', 'docs/adr/ADR-20261208-from-pr.md')] })
    assert.equal(ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'another', '--branch', 'feat-a', '--date', '2026-12-08'])), 'RESERVED root ADR-20261208 docs/adr/ADR-20261208-another.md\n')
    const clash = reserve(['--kind', 'adr', '--module', 'root', '--name', 'from pr', '--branch', 'feat-c', '--date', '2026-12-08'])
    assert.equal(clash.status, 2, clash.stdout + clash.stderr)
    assert.match(clash.stderr, /from-pr/)
  })

  test('ADR 예약이 여럿이면 옛 번호 없는 --again 은 새 번호를 잡지 않고 2 로 후보를 보인다', () => {
    git(['checkout', '-q', '-B', 'feat-a'])
    ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'old title', '--branch', 'feat-a'], { cwd: repo }))
    ok(reserve(['--kind', 'adr', '--module', 'root', '--name', 'other', '--branch', 'feat-a'], { cwd: repo }))
    const before = adrReservations()
    const done = reserve(['--kind', 'adr', '--module', 'root', '--name', 'new title', '--branch', 'feat-a', '--again', '--rename'], { cwd: repo })
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.equal(done.stdout, '')
    assert.match(done.stderr, /--again <옛 번호> 로 고른다\. 후보: ADR-019 docs\/adr\/019-old-title\.md, ADR-020 docs\/adr\/020-other\.md/)
    assert.deepEqual(adrReservations(), before)
  })

  test('예약이 여럿이어도 --again <옛 번호> --rename 은 그 예약만 바꾸고 파일 이름을 고친다', () => {
    github()
    git(['checkout', '-q', '-B', 'feat-a'])
    assert.equal(ok(reserve(['--module', 'api', '--name', 'add_index', '--branch', 'feat-a'], { cwd: repo })), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    assert.equal(ok(reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-a'], { cwd: repo })), 'RESERVED api V4 db/api/V4__other.sql\n')
    write(join(repo, 'db', 'api', 'V3__add_index.sql'), 'create index i on t(c);\n')
    const done = reserve(['--module', 'api', '--name', 'add_unique_index', '--branch', 'feat-a', '--again', 'V3', '--rename'], { cwd: repo })
    assert.equal(ok(done), 'RESERVED api V3 db/api/V3__add_unique_index.sql same\nRENAMED db/api/V3__add_index.sql db/api/V3__add_unique_index.sql\n')
    assert.deepEqual(
      reservations()
        .map((r) => `${r.label} ${r.name}`)
        .sort(),
      ['V3 add_unique_index', 'V4 other'],
    )
    // 없는 번호는 2 이고 예약을 바꾸지 않는다
    const missing = reserve(['--module', 'api', '--name', 'x', '--branch', 'feat-a', '--again=V9'], { cwd: repo })
    assert.equal(missing.status, 2, missing.stdout + missing.stderr)
    assert.match(missing.stderr, /V9 이 없다\. 후보: V3 db\/api\/V3__add_unique_index\.sql, V4 db\/api\/V4__other\.sql/)
    assert.equal(reservations().length, 2)
  })

  test('--again --rename 은 이 브랜치가 만든 옛 예약 파일만 새 번호 이름으로 바꾼다', () => {
    github()
    git(['checkout', '-q', '-B', 'feat-a'])
    const args = ['--module', 'api', '--name', 'add_index', '--branch', 'feat-a']
    assert.equal(ok(reserve(args, { cwd: repo })), 'RESERVED api V3 db/api/V3__add_index.sql\n')
    write(join(repo, 'db', 'api', 'V3__add_index.sql'), 'create index i on t(c);\n')
    assert.equal(ok(reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c'], { cwd: repo })), 'RESERVED api V4 db/api/V4__other.sql\n')
    const done = reserve([...args, '--again', '--rename'], { cwd: repo })
    assert.equal(ok(done), 'RESERVED api V5 db/api/V5__add_index.sql new V3\nRENAMED db/api/V3__add_index.sql db/api/V5__add_index.sql\n')
    assert.equal(existsSync(join(repo, 'db', 'api', 'V3__add_index.sql')), false)
    assert.equal(readFileSync(join(repo, 'db', 'api', 'V5__add_index.sql'), 'utf8'), 'create index i on t(c);\n')
    assert.equal(porcelain(['db/api/V3__add_index.sql', 'db/api/V5__add_index.sql'], repo), '?? db/api/V5__add_index.sql\n')
    // 같은 번호를 다시 받으면 바꿀 것이 없다
    assert.match(ok(reserve([...args, '--again', '--rename'], { cwd: repo })), /^RESERVED api V5 db\/api\/V5__add_index\.sql same\nRENAME-NONE /)
    const bad = reserve([...args, '--rename'], { cwd: repo })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /--rename 은 --again 과 함께/)
  })

  test('--again --rename 은 추적 중인 파일을 git mv 로 스테이징한다', () => {
    github()
    git(['checkout', '-q', '-B', 'feat-a'])
    const args = ['--module', 'api', '--name', 'add_index', '--branch', 'feat-a']
    const oldPath = 'db/api/V3__add_index.sql'
    const newPath = 'db/api/V5__add_index.sql'
    assert.equal(ok(reserve(args, { cwd: repo })), `RESERVED api V3 ${oldPath}\n`)
    write(join(repo, oldPath), 'create index i on t(c);\n')
    git(['add', oldPath])
    git(['commit', '-q', '-m', 'migration'])
    assert.equal(ok(reserve(['--module', 'api', '--name', 'other', '--branch', 'feat-c'], { cwd: repo })), 'RESERVED api V4 db/api/V4__other.sql\n')
    assert.equal(ok(reserve([...args, '--again', '--rename'], { cwd: repo })), `RESERVED api V5 ${newPath} new V3\nRENAMED ${oldPath} ${newPath}\n`)
    assert.equal(porcelain([oldPath, newPath], repo), `R  ${oldPath} -> ${newPath}\n`)
  })

  test('--kind java 의 번호를 바꾼 --again --rename 은 옛 번호를 이름에 가진 리소스 폴더도 옮기고 파일 안에 남은 옛 번호를 경고한다', () => {
    git(['checkout', '-q', '-B', 'feat-a'])
    write(
      join(repo, '.orch', 'config.json'),
      JSON.stringify({
        migrations: {
          dirs: { api: 'db/api' },
          watch: { api: ['src/main/java/db/migration'] },
        },
      }),
    )
    github({ open: [openPr(7, 'feat-b', 'db/api/V20261206142822__b.sql')] })
    const args = ['--module', 'api', '--name', 'PaymentPlaybook', '--kind', 'java', '--branch', 'feat-a']
    const oldPath = 'src/main/java/db/migration/V20261206142823__PaymentPlaybook.java'
    const newPath = 'src/main/java/db/migration/V20261206142824__PaymentPlaybook.java'
    const oldDir = 'src/main/resources/playbooks/payment-20261206142823'
    const newDir = 'src/main/resources/playbooks/payment-20261206142824'
    const unrelated = 'src/main/resources/playbooks/payment-202612061428239/PLAYBOOK.md'
    const otherModule = 'db/billing/V20261206142823__billing.sql'
    assert.equal(ok(reserve(args, { cwd: repo })), `RESERVED api V20261206142823 ${oldPath}\n`)
    write(join(repo, oldPath), 'public class V20261206142823__PaymentPlaybook {\n  static final String SUFFIX = "-20261206142823";\n}\n')
    write(join(repo, oldDir, 'PLAYBOOK.md'), '# playbook\n')
    write(join(repo, unrelated), '# other\n')
    write(join(repo, otherModule), 'select 1;\n')
    git(['add', '.'])
    git(['commit', '-q', '-m', 'java migration with resources'])
    // 다른 브랜치의 열린 PR 이 같은 번호를 써서 --again 이 새 번호를 받는다
    github({ open: [openPr(7, 'feat-b', 'db/api/V20261206142823__b.sql'), openPr(8, 'feat-a', oldPath)] })

    const done = reserve([...args, '--again', '--rename'], { cwd: repo })
    assert.equal(ok(done), `RESERVED api V20261206142824 ${newPath} new V20261206142823\nRENAMED ${oldPath} ${newPath}\nRENAMED ${oldDir} ${newDir}\n`)
    assert.equal(existsSync(join(repo, newDir, 'PLAYBOOK.md')), true)
    assert.equal(existsSync(join(repo, oldDir)), false)
    assert.equal(existsSync(join(repo, unrelated)), true, '번호 뒤에 숫자가 더 붙은 경로는 같은 번호가 아니라 옮기지 않는다')
    assert.equal(existsSync(join(repo, otherModule)), true, '같은 번호를 쓰는 다른 모듈의 마이그레이션은 그 모듈의 예약이라 옮기지 않는다')
    assert.equal(porcelain([`${oldDir}/PLAYBOOK.md`, `${newDir}/PLAYBOOK.md`], repo), `R  ${oldDir}/PLAYBOOK.md -> ${newDir}/PLAYBOOK.md\n`)
    assert.equal(readFileSync(join(repo, newPath), 'utf8'), 'public class V20261206142824__PaymentPlaybook {\n  static final String SUFFIX = "-20261206142823";\n}\n')
    assert.match(done.stderr, /옛 번호 20261206142823 가 파일 안에 남았다/)
    assert.match(done.stderr, new RegExp(`^  ${newPath.replace(/\./g, '\\.')}:2$`, 'm'))
  })

  test('--again --rename 은 추적 중인 ADR 의 본문 수정까지 인덱스에 둔다', () => {
    write(join(repo, 'docs/adr/ADR-B29-base.md'), '# ADR-B29\n')
    git(['add', 'docs/adr'])
    git(['commit', '-q', '-m', 'prefixed adr'])
    git(['push', '-q', 'origin', 'main'])
    git(['checkout', '-q', '-B', 'feat-a'])
    github({ open: [openPr(7, 'feat-b', 'docs/adr/ADR-B30-other.md')] })

    const args = ['--kind', 'adr', '--module', 'root', '--name', 'a', '--branch', 'feat-a']
    const oldPath = 'docs/adr/ADR-B31-a.md'
    const newPath = 'docs/adr/ADR-B33-a.md'
    assert.equal(ok(reserve(args, { cwd: repo })), `RESERVED root ADR-B31 ${oldPath}\n`)
    write(join(repo, oldPath), '# ADR-B31\n')
    git(['add', oldPath])
    git(['commit', '-q', '-m', 'adr file'])
    github({ open: [openPr(7, 'feat-b', 'docs/adr/ADR-B32-other.md'), openPr(8, 'feat-a', oldPath)] })

    assert.equal(ok(reserve([...args, '--again', '--rename'], { cwd: repo })), `RESERVED root ADR-B33 ${newPath} new ADR-B31\nRENAMED ${oldPath} ${newPath}\n`)
    const staged = spawnSync('git', ['show', `:${newPath}`], { cwd: repo, encoding: 'utf8', env })
    assert.equal(staged.status, 0, staged.stderr)
    assert.equal(staged.stdout, '# ADR-B33\n')
    const listed = spawnSync('git', ['ls-files', '--', oldPath, newPath], { cwd: repo, encoding: 'utf8', env })
    assert.equal(listed.stdout, `${newPath}\n`)
    const status = porcelain([oldPath, newPath], repo)
    assert.doesNotMatch(status, /^\?\?/m)
    assert.doesNotMatch(status, /^ /m)
    assert.doesNotMatch(status, /^.M/m)
  })

  test('--rename 은 기준 브랜치에 있는 파일, 다른 브랜치, 다른 저장소의 파일을 바꾸지 않는다', () => {
    github()
    git(['checkout', '-q', '-B', 'feat-b'])
    // 기준 브랜치(origin/main)에 이미 있는 V2__a.sql 을 이 브랜치의 옛 예약으로 심는다
    seed([{ module: 'api', version: [2], label: 'V2', branch: 'feat-b', name: 'a', path: 'db/api/V2__a.sql', at: LATER }])
    const args = ['--module', 'api', '--name', 'a', '--branch', 'feat-b', '--again', '--rename']
    const merged = ok(reserve(args, { cwd: repo }))
    assert.match(merged, /RENAME-NONE db\/api\/V2__a\.sql 는 origin\/main 에 이미 있어/)
    assert.equal(existsSync(join(repo, 'db', 'api', 'V2__a.sql')), true)
    // 부른 브랜치가 예약 브랜치와 다르다
    git(['checkout', '-q', 'main'])
    write(join(repo, 'db', 'api', 'V9__a.sql'), 'select 9;\n')
    seed([{ module: 'api', version: [9], label: 'V9', branch: 'feat-b', name: 'a', path: 'db/api/V9__a.sql', at: LATER }])
    assert.match(ok(reserve(args, { cwd: repo })), /RENAME-NONE 부른 디렉터리의 브랜치\(main\)/)
    assert.equal(existsSync(join(repo, 'db', 'api', 'V9__a.sql')), true)
    // --repo 와 다른 저장소에서 부른다
    const other = join(tmp, 'other')
    write(join(other, 'db', 'api', 'V9__a.sql'), 'select 9;\n')
    git(['init', '-q', '-b', 'feat-b'], other)
    assert.match(ok(reserve(args, { cwd: other })), /RENAME-NONE 부른 디렉터리가 --repo 와 다른 저장소다/)
    assert.equal(existsSync(join(other, 'db', 'api', 'V9__a.sql')), true)
  })
})
