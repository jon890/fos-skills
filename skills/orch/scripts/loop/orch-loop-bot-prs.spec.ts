// orch-loop.ts 의 봇 PR 단계(loop/steps/bot-prs.ts 머리 주석의 「봇 PR」)를 가짜 gh, orca, ps, 머지 큐로 본다. GitHub 와 Orca 에는 닿지 않는다.
// 판은 orch-loop-auto-merge.spec.ts 와 같다. 가짜 머지 큐는 받은 인자와 pid 를 적고 FAKE_QUEUE_SAY 를 끝 줄로 낸다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { fakeBin } from '../../tests/fixtures/fake-bin.ts'
import type { FakeBin } from '../../tests/fixtures/fake-bin.ts'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'
import { scriptServer } from '../../tests/fixtures/script-server.ts'
import { prsState, writeMemorySpec } from '../../tests/fixtures/github-spec.ts'
import { loopRepo } from '../../tests/fixtures/orch-loop-repo.ts'
import { queuedNotices } from '../../tests/fixtures/queued-notices.ts'

const FUNCTION_SCRIPT = fileURLToPath(new URL('../../tests/fixtures/orch-loop-run.ts', import.meta.url))
const RUN = 'run_t'
const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)
const WAIT_MS = 20_000
const BOT = 'app/release-bot'

const FAKE_ORCA = `#!/usr/bin/env node
const argv = process.argv.slice(2)
require('node:fs').appendFileSync(process.env.FAKE_DIR + '/orca-calls.jsonl', JSON.stringify(argv) + '\\n')
const reply = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
if (argv[1] === 'send') reply({ message: { id: 'notice' } })
else if (argv[1] === 'worker-list') reply({ workers: [], page: {} })
else if (argv[1] === 'check' || argv[1] === 'inbox') reply({ messages: [] })
else reply({})
`

const FAKE_QUEUE = `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.FAKE_DIR + '/queue-calls.jsonl', JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n')
setTimeout(() => {
  process.stdout.write((process.env.FAKE_QUEUE_SAY || 'QUEUE-DONE') + '\\n정리: 끝\\n')
}, Number(process.env.FAKE_QUEUE_HOLD_MS || 0))
`

const FAKE_PS = `#!/usr/bin/env node
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const dir = process.env.FAKE_DIR
if (fs.existsSync(dir + '/ps-lines.txt')) process.stdout.write(fs.readFileSync(dir + '/ps-lines.txt', 'utf8'))
const calls = fs.existsSync(dir + '/queue-calls.jsonl') ? fs.readFileSync(dir + '/queue-calls.jsonl', 'utf8').split('\\n').filter(Boolean) : []
for (const line of calls) {
  const done = spawnSync('ps', ['-o', 'pid=,command=', '-p', String(JSON.parse(line).pid)], { encoding: 'utf8' })
  if (done.status === 0) process.stdout.write(done.stdout)
}
`

const NOOP = 'process.exitCode = 0\n'

type Json = Record<string, unknown>

let binDir: string
let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let gh: FakeBin

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-bot-prs-bin-')))
  linkBin(binDir, 'orca', FAKE_ORCA.replace(/^#![^\n]*\n/, ''))
  linkBin(binDir, 'ps', FAKE_PS.replace(/^#![^\n]*\n/, ''))
  writeFileSync(join(binDir, 'fake-merge-with-finish.ts'), FAKE_QUEUE)
  writeFileSync(join(binDir, 'noop.ts'), NOOP)
})
after(() => rmSync(binDir, { recursive: true, force: true }))

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-bot-prs-')))
  repo = join(tmp, 'repo')
  gh = fakeBin(tmp, 'gh', [])
  env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    ORCA: join(binDir, 'orca'),
    GH: gh.path,
    GITHUB_MEMORY: join(tmp, 'github-memory.json'),
    GITHUB_MEMORY_CALLS: join(tmp, 'github-calls.jsonl'),
    PS: join(binDir, 'ps'),
    MERGE_WITH_FINISH: join(binDir, 'fake-merge-with-finish.ts'),
    CLEANUP_SWEEP: join(binDir, 'noop.ts'),
    BOARD_SYNC: join(binDir, 'noop.ts'),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, 'machine'),
    ORCH_PRIVATE_WORDS: join(tmp, 'no-private-words.txt'),
    GIT_CEILING_DIRECTORIES: tmp,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  }
  delete env.ORCH_DIR
  delete env.ORCH_LOOP_ALIVE_SEC
  delete env.NODE_OPTIONS
  delete env.FAKE_QUEUE_HOLD_MS
  delete env.FAKE_QUEUE_SAY
  loopRepo(repo, {})
  config()
})

afterEach(() => {
  for (const call of queueCalls()) {
    try {
      process.kill(call.pid, 'SIGKILL')
    } catch {
      // 이미 끝났다
    }
  }
  rmSync(tmp, { recursive: true, force: true })
})

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, '.orch', ...parts)
}

const BOT_RULES = [{ author: 'release-bot', head: 'release-please--*', after_min: 60 }]

function config(queue: Json = { bot_prs: BOT_RULES, auto_review: { review_checks: ['test'] } }): void {
  write(orchFile('config.json'), JSON.stringify({ finish: { run: RUN, specs_dir: 'specs' }, queue }))
}

function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60_000).toISOString()
}

function pr(number: number, extra: Json = {}): Json {
  return {
    number,
    author: { login: BOT },
    url: `https://github.com/o/r/pull/${number}`,
    title: `chore: release ${number}`,
    headRefName: 'release-please--main',
    headRefOid: HEAD_A,
    isDraft: false,
    baseRefName: 'main',
    statusCheckRollup: [],
    createdAt: minutesAgo(120),
    ...extra,
  }
}

function github(rows: Json[]): void {
  // pr view 는 빈 리뷰와 댓글, 파일을 낸다. 필수 체크 규칙은 비었다
  const views = rows.map((row) => ({ ...row, reviews: [], comments: [], files: [] }))
  writeMemorySpec(env.GITHUB_MEMORY!, { state: { user: 'me', prs: prsState(views), requiredChecks: { main: [] } }, lists: [{ query: {}, rows }] })
}

const server = scriptServer(FUNCTION_SCRIPT)

function once(extra: NodeJS.ProcessEnv = {}): string {
  const r = server.call(['--repo', repo, '--foreground', '--once'], { env: { ...env, ...extra }, cwd: tmp })
  assert.equal(r.code, 0, r.stdout + r.stderr)
  return r.stdout + r.stderr
}

function jsonl(file: string): Json[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as Json) : []
}

function events(kind: string): Json[] {
  const rows = jsonl(join(tmp, 'orca-calls.jsonl')).flatMap((args: any) =>
    args[1] === 'send' && args.includes('--payload') ? [{ ...JSON.parse(args[args.indexOf('--payload') + 1]), text: args[args.indexOf('--body') + 1] }] : [],
  )
  return [...rows, ...queuedNotices(orchFile())].filter((row) => row.kind === kind)
}

function queueCalls(): { pid: number; args: string[] }[] {
  return jsonl(join(tmp, 'queue-calls.jsonl')) as unknown as { pid: number; args: string[] }[]
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function until(what: string, ok: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS
  while (!ok()) {
    if (Date.now() > deadline) assert.fail(`${WAIT_MS}ms 안에 ${what} 이 되지 않았다`)
    await sleep(50)
  }
}

// n 번째 큐가 불리고 끝나기를 기다린다
async function finished(n = 1): Promise<string[]> {
  await until(`가짜 큐 호출 ${n} 번`, () => queueCalls().length >= n)
  const call = queueCalls()[n - 1]
  await until(`가짜 큐 ${call.pid} 종료`, () => !alive(call.pid))
  return call.args
}

describe('봇 PR 을 머지 큐에 넣기', () => {
  test('after_min 을 넘긴 봇 PR 만 머지 큐에 넣고 코디네이터에게 한 번 알린다. 덜 오래된 PR, draft, 다른 작성자, 다른 브랜치는 넣지 않는다', async () => {
    github([
      pr(7),
      pr(8, { createdAt: minutesAgo(10) }),
      pr(9, { isDraft: true }),
      pr(10, { author: { login: 'someone' } }),
      pr(11, { headRefName: 'feat-x' }),
    ])
    const output = once()
    const args = await finished()
    assert.deepEqual(args, ['--repo', repo, '--run', RUN, '--continue-on-hold', '7~'], output)
    const queued = events('BOT-PR-QUEUED')
    assert.equal(queued.length, 1)
    assert.match(String(queued[0].text), /^#7\(app\/release-bot, 열린 지 1[12]\d분\) 를 머지 큐에 넣었다\. log=.*bot-prs\/\d{8}T\d{6}Z\.log$/)

    // 큐가 머지하고 끝났으면 같은 HEAD 를 다시 넣지 않고 보류 알림도 없다
    once()
    assert.equal(queueCalls().length, 1)
    assert.equal(events('BOT-PR-QUEUED').length, 1)
    assert.deepEqual(events('BOT-PR-HELD'), [])
  })

  test('머지 전 검사가 막으면 이유와 함께 한 번만 알리고 같은 HEAD 는 다시 넣지 않는다. 봇이 새 HEAD 를 push 하면 다시 넣는다', async () => {
    github([pr(7)])
    once({ FAKE_QUEUE_SAY: 'STOP 7 리뷰 봇 영수증이 없다\nQUEUE-HELD 7' })
    await finished()

    once()
    const held = events('BOT-PR-HELD')
    assert.equal(held.length, 1)
    assert.equal(held[0].pr, 7)
    assert.match(String(held[0].text), /^STOP 7 리뷰 봇 영수증이 없다 log=/)

    once()
    assert.equal(queueCalls().length, 1, '같은 HEAD 를 다시 넣었다')
    assert.equal(events('BOT-PR-HELD').length, 1, '같은 보류를 다시 알렸다')

    github([pr(7, { headRefOid: HEAD_B })])
    once()
    assert.deepEqual(await finished(2), ['--repo', repo, '--run', RUN, '--continue-on-hold', '7~'])
  })

  test('이 저장소의 다른 머지 큐가 돌면 이번 틱에는 넣지 않고 기다린다', () => {
    writeFileSync(join(tmp, 'ps-lines.txt'), `99999 node merge_queue.ts --repo ${repo} 9\n`)
    github([pr(7)])
    assert.match(once(), /BOT-PR-WAIT #7 도는 머지 큐가 끝나기를 기다린다/)
    assert.deepEqual(queueCalls(), [])
    assert.deepEqual(events('BOT-PR-QUEUED'), [])
  })

  test('queue.auto_review 가 없으면 리뷰 없이 머지되지 않게 봇 PR 을 넣지 않고 설정 오류를 알린다', () => {
    config({ bot_prs: BOT_RULES })
    github([pr(7)])
    assert.match(once(), /BOT-PR-WAIT #7 queue\.auto_review 가 없어 넣지 않는다/)
    assert.deepEqual(queueCalls(), [])
    const errors = events('WATCH-ERROR').map((row) => String(row.text))
    assert.ok(errors.some((text) => text.includes('queue.bot_prs 를 쓰려면 queue.auto_review 가 있어야 한다')), JSON.stringify(errors))
  })

  test('queue.bot_prs 가 없으면 오래 열린 봇 PR 도 넣지 않는다', () => {
    config({})
    github([pr(7)])
    once()
    assert.deepEqual(queueCalls(), [])
    assert.equal(existsSync(orchFile('state', 'bot-prs.json')), false)
  })
})
