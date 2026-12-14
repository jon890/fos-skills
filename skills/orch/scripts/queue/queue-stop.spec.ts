// 멈춘 머지 큐를 알리고 멈추는 길을 본다.
//   `orch queue stop`(queue/queue-stop.ts): 임시 git 저장소의 큐 잠금과 실제로 띄운 가짜 머지 큐 프로세스로, 끄는 경우와 거절하는 경우를 본다.
//   상주 루프의 QUEUE-STUCK 알림(loop/steps/queue-turns.ts 의 watchQueueStuck): 가짜 ps 와 차례 기록으로 한 번만 알리는지 본다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { identity } from '../lib/process.ts'
import { watchQueueStuck } from '../loop/steps/queue-turns.ts'

const STOP = fileURLToPath(new URL('./queue-stop.ts', import.meta.url))
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

let dir: string
let repo: string
const started: ChildProcess[] = []

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'queue-stop-')))
  repo = join(dir, 'repo')
  mkdirSync(repo)
  spawnSync('git', ['init', '-q', repo], { env: { ...process.env, ...GIT_ENV } })
  delete process.env.ORCH_DIR
})
afterEach(() => {
  for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  rmSync(dir, { recursive: true, force: true })
})

// 이름에 merge_queue. 가 든 가짜 큐. SIGTERM 을 받으면 143 으로 끝난다. block 이면 동기 자식(sleep)에 걸려 신호 처리기가 늦게 돈다
async function fakeQueue(repoArg: string, opts: { name?: string; block?: boolean } = {}): Promise<ChildProcess> {
  const script = join(dir, opts.name ?? 'merge_queue.fake.mjs')
  writeFileSync(
    script,
    [
      "import { spawnSync } from 'node:child_process'",
      "process.on('SIGTERM', () => process.exit(143))",
      "console.log('ready')",
      "if (process.argv.includes('--block')) spawnSync('sleep', ['30'])",
      'setInterval(() => {}, 1000)',
    ].join('\n'),
  )
  const child = spawn(process.execPath, [script, '--repo', repoArg, ...(opts.block ? ['--block'] : [])], { stdio: ['ignore', 'pipe', 'ignore'] })
  started.push(child)
  await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()))
  return child
}

function writeLock(text: string): void {
  const file = join(repo, '.orch', 'state', 'merge-queue.lock')
  mkdirSync(join(repo, '.orch', 'state'), { recursive: true })
  writeFileSync(file, text)
}

function lockFor(pid: number, who: string | null = identity(pid)): string {
  return JSON.stringify({ pid, identity: who, token: 't' })
}

// 비동기로 돌린다. 이 프로세스가 막혀 있으면 끝난 가짜 큐를 거두지 못한다
async function stop(...args: string[]): Promise<{ code: number | null; stdout: string }> {
  const env = { ...process.env, ...GIT_ENV }
  delete env.ORCH_DIR
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', STOP, '--repo', repo, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout!.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr!.on('data', (chunk) => {
    stdout += String(chunk)
  })
  const code = await new Promise<number | null>((resolve) => child.once('close', (c) => resolve(c)))
  return { code, stdout }
}

async function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode
  return await new Promise((resolve) => child.once('exit', (code) => resolve(code)))
}

describe('orch queue stop', () => {
  test('이 저장소의 머지 큐가 쥔 잠금이면 SIGTERM 으로 끈다', async () => {
    const queue = await fakeQueue(repo)
    writeLock(lockFor(queue.pid!))
    const r = await stop('--pid', String(queue.pid))
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, new RegExp(`^QUEUE-STOPPED pid ${queue.pid}$`, 'm'))
    assert.equal(await exited(queue), 143)
  })

  test('동기 자식에 걸린 큐는 바로 아래 자식을 끊어 신호 처리기가 돌게 한다', async () => {
    const queue = await fakeQueue(repo, { block: true })
    writeLock(lockFor(queue.pid!))
    const r = await stop('--wait', '6')
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /^QUEUE-STOP-CHILD \d+ sleep 30$/m)
    assert.match(r.stdout, /^QUEUE-STOPPED /m)
    assert.equal(await exited(queue), 143)
  })

  test('잠금이 없거나 쥔 pid 가 끝났으면 끌 큐가 없다', async () => {
    assert.match((await stop()).stdout, /^QUEUE-STOP-NONE 큐 잠금이 없다/m)
    const ended = spawnSync(process.execPath, ['-e', ''])
    writeLock(lockFor(ended.pid!, '끝난 프로세스'))
    const r = await stop()
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /^QUEUE-STOP-NONE 잠금의 pid \d+ 가 이미 끝났다/m)
  })

  test('--pid 가 잠금의 pid 와 다르면 끄지 않는다', async () => {
    const queue = await fakeQueue(repo)
    writeLock(lockFor(queue.pid!))
    const r = await stop('--pid', String(queue.pid! + 100000))
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^QUEUE-STOP-REFUSED 잠금을 쥔 pid 는/m)
    assert.equal(queue.exitCode, null)
  })

  test('시작 시각이나 명령줄이 잠금과 다르면 pid 재사용으로 보고 끄지 않는다', async () => {
    const queue = await fakeQueue(repo)
    writeLock(lockFor(queue.pid!, 'Mon Jan  1 00:00:00 2026 node merge_queue.ts'))
    const r = await stop()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /다른 프로세스가 같은 pid 를 받았다/)
    assert.equal(queue.exitCode, null)
  })

  test('머지 큐가 아닌 프로세스나 다른 저장소의 큐는 끄지 않는다', async () => {
    const other = await fakeQueue(repo, { name: 'not-a-queue.mjs' })
    writeLock(lockFor(other.pid!))
    const notQueue = await stop()
    assert.equal(notQueue.code, 1, notQueue.stdout)
    assert.match(notQueue.stdout, /는 머지 큐가 아니다/)

    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(elsewhere)
    spawnSync('git', ['init', '-q', elsewhere], { env: { ...process.env, ...GIT_ENV } })
    const foreign = await fakeQueue(elsewhere)
    writeLock(lockFor(foreign.pid!))
    const r = await stop()
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /이 저장소\(.*\)의 머지 큐가 아니다/)
    assert.equal(other.exitCode, null)
    assert.equal(foreign.exitCode, null)
  })

  test('--pid 와 --wait 형식이 틀리면 사용법 오류다', async () => {
    assert.equal((await stop('--pid', 'abc')).code, 2)
    assert.equal((await stop('--wait', '-1')).code, 2)
  })
})

describe('상주 루프의 QUEUE-STUCK 알림', () => {
  test('멈춘 큐를 기록 하나마다 한 번만 알리고, 끝난 큐의 기억은 지운다', (t) => {
    const fake = join(dir, 'fake-ps')
    const listing = join(dir, 'ps.txt')
    writeFileSync(fake, `#!/bin/sh\ncat '${listing}'\n`)
    chmodSync(fake, 0o755)
    writeFileSync(listing, '4242 1 21:00:00 node /x/merge_queue.ts --repo /x\n4300 4242 20:00:00 git fetch origin\n')
    const before = process.env.PS
    process.env.PS = fake
    const printed: string[] = []
    t.mock.method(console, 'log', (...args: unknown[]) => {
      printed.push(args.join(' '))
    })
    t.mock.method(process.stdout, 'write', (chunk: unknown) => {
      printed.push(String(chunk))
      return true
    })
    t.after(() => {
      if (before === undefined) delete process.env.PS
      else process.env.PS = before
    })

    const now = Date.parse('2026-12-01T21:00:00Z')
    const since = new Date(now - 1260 * 60_000).toISOString()
    mkdirSync(join(repo, '.orch', 'state', 'queue-turn'), { recursive: true })
    writeFileSync(join(repo, '.orch', 'state', 'queue-turn', '4242.json'), JSON.stringify({ pid: 4242, prs: [961], pr: 961, phase: '머지', since, held: [] }))
    const asked: number[] = []
    const merged = (pr: number) => {
      asked.push(pr)
      return true
    }

    assert.equal(watchQueueStuck(repo, null, now, merged), null)
    const notice = printed.join('\n')
    assert.match(notice, /QUEUE-STUCK pid 4242 #961 머지 1260분째 그대로다\(PR 은 이미 MERGED\)/)
    assert.match(notice, /멈추기: \S*orch\S* queue stop --repo \S+ --pid 4242/)
    assert.match(notice, /4300 4242 20:00:00 git fetch origin/)
    const file = join(repo, '.orch', 'state', 'queue-stuck.json')
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), [`4242:961:${since}`])

    printed.length = 0
    assert.equal(watchQueueStuck(repo, null, now + 60_000, merged), null)
    assert.equal(printed.join(''), '')
    assert.deepEqual(asked, [961])

    // 큐가 끝나면 그 pid 의 기억을 지운다
    writeFileSync(listing, '1 0 99:00 launchd\n')
    assert.equal(watchQueueStuck(repo, null, now + 120_000, merged), null)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {})
    assert.ok(existsSync(file))
  })
})
