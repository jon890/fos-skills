// orch dashboard 서버(smart-routing 스펙 REQ6, REQ7, DECISION16). 임의 포트로 띄워 응답과 접속 제한, 포트 충돌을 본다.
// 서버가 GitHub 를 부르면 알 수 있게 PATH 앞에 부르면 표지 파일을 남기고 실패하는 가짜 gh 를 둔다.
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { claudeProjectName } from '../lib/usage/tokens-claude.ts'

const SCRIPT = resolve('skills/orch/scripts/dashboard/orch-dashboard.ts')
let dir: string
const children: ChildProcess[] = []
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-dashboard-')))
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'repo', '.orch', 'state'), { recursive: true })
  writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/sh\ntouch ${JSON.stringify(join(dir, 'gh-called'))}\nexit 1\n`)
  chmodSync(join(dir, 'bin', 'gh'), 0o755)
})
afterEach(() => {
  for (const c of children) c.kill('SIGKILL')
  rmSync(dir, { recursive: true, force: true })
})

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => res(p))
    })
  })
}
function start(port: number, clock?: string): { child: ChildProcess; line: Promise<string>; exit: Promise<{ code: number | null; stderr: string }> } {
  const env = {
    ...process.env,
    PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
    HOME: join(dir, 'home'),
    ORCH_DASHBOARD_REPOS: join(dir, 'repo'),
    GIT_CEILING_DIRECTORIES: dir,
    ORCA_CLAUDE_PROFILES: join(dir, 'p'),
    ORCA_CODEX_ACCOUNTS: join(dir, 'c'),
    GROK_HOME: join(dir, 'g'),
  }
  delete env.ORCH_DIR
  delete env.CLAUDE_CONFIG_DIR
  delete env.CODEX_HOME
  const child = spawn(process.execPath, [...(clock ? ['--import', clock] : []), SCRIPT, '--port', String(port)], { cwd: join(dir, 'repo'), env })
  children.push(child)
  let out = '',
    err = ''
  const line = new Promise<string>((res) =>
    child.stdout!.on('data', (d) => {
      out += d
      if (out.includes('\n')) res(out.trim())
    }),
  )
  child.stderr!.on('data', (d) => {
    err += d
  })
  const exit = new Promise<{ code: number | null; stderr: string }>((res) => child.on('exit', (code) => res({ code, stderr: err })))
  return { child, line, exit }
}
function call(port: number, path: string, opts: { method?: string; host?: string; address?: string } = {}): Promise<{ status: number; body: string; readAt?: string; reading: boolean }> {
  return new Promise((res, rej) => {
    const req = request({ host: opts.address ?? '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { host: opts.host ?? `127.0.0.1:${port}` } }, (r) => {
      let body = ''
      r.on('data', (d) => {
        body += d
      })
      r.on('end', () => res({ status: r.statusCode!, body, readAt: r.headers['x-orch-read-at'] as string | undefined, reading: r.headers['x-orch-tasks-reading'] === '1' }))
    })
    req.on('error', rej)
    req.end()
  })
}

async function waitForTasks(port: number, url: string) {
  for (let i = 0; i < 100; i++) {
    const response = await call(port, url)
    assert.equal(response.status, 200, response.body)
    if (!response.reading) return response
    await delay(50)
  }
  assert.fail('작업 목록의 백그라운드 판독이 끝나지 않았다')
}

test('127.0.0.1 에 주소 한 줄을 내고 GET 과 HEAD 를 받으며 잘못된 Host 는 403, POST 는 405 이고 GitHub 를 부르지 않는다', async () => {
  const port = await freePort()
  const s = start(port)
  assert.equal(await s.line, `DASHBOARD http://127.0.0.1:${port}/`)
  const page = await call(port, '/')
  assert.equal(page.status, 200)
  assert.match(page.body, /토큰 절약 진단/)
  assert.equal((await call(port, '/?tab=tasks&repo=all&period=this-week')).body, page.body)
  for (const path of ['/api/repos', '/api/overview?repo=all&period=this-week', '/api/candidates', '/api/tasks?repo=all&period=4-weeks', '/api/diagnosis?repo=all&period=all']) {
    const got = await call(port, path)
    assert.equal(got.status, 200, `${path} ${got.body}`)
    JSON.parse(got.body)
  }
  assert.equal((await call(port, '/api/overview?period=yesterday')).status, 400)
  assert.equal((await call(port, '/api/repos', { method: 'HEAD' })).status, 200)
  assert.equal((await call(port, '/api/repos', { method: 'POST' })).status, 405)
  assert.equal((await call(port, '/api/repos', { host: `evil.example:${port}` })).status, 403)
  assert.equal(existsSync(join(dir, 'gh-called')), false)
  s.child.kill('SIGINT')
  assert.equal((await s.exit).code, 0)
})

function record(pr: number, title?: string) {
  const ended = new Date(Date.now() - 60_000).toISOString()
  return {
    pr,
    repo: 'example/repo',
    branch: `topic/${pr}`,
    pr_title: title,
    outcome: 'merged',
    merged_at: ended,
    dispatches: [{ dispatch: `done-${pr}`, at: ended, agent: 'claude', model: 'claude-opus-5-5', opened_pr: true }],
  }
}

test('서로 다른 API가 읽은 시각과 기록을 공유하고 30초가 지나면 새 기록을 읽는다', async () => {
  const port = await freePort()
  const offset = join(dir, 'offset')
  writeFileSync(offset, '0')
  const clock = join(dir, 'clock.mjs')
  writeFileSync(
    clock,
    `import { readFileSync } from 'node:fs'
const now = Date.now
Date.now = () => now() + Number(readFileSync(${JSON.stringify(offset)}, 'utf8'))`,
  )
  const s = start(port, clock)
  await s.line
  const first = await call(port, '/api/repos')
  const at = Date.parse(first.readAt!)
  assert.ok(Number.isFinite(at))
  writeFileSync(join(dir, 'repo', '.orch', 'state', 'routing-log.jsonl'), JSON.stringify(record(1, '새 작업')) + '\n')
  const shared = await call(port, '/api/overview?period=all')
  assert.equal(shared.readAt, first.readAt)
  assert.equal(JSON.parse(shared.body).merged_prs, 0)
  writeFileSync(offset, '31000')
  const refreshed = await call(port, '/api/overview?period=all')
  assert.ok(Date.parse(refreshed.readAt!) >= at + 30_000)
  assert.equal(JSON.parse(refreshed.body).merged_prs, 1)
})

test('기록과 지시서의 제목을 먼저 보이고 GitHub 제목은 한 번 조회해 다음 응답에 채운다', async () => {
  const state = join(dir, 'repo', '.orch', 'state')
  writeFileSync(join(state, 'routing-log.jsonl'), [record(1, '기록에 남은 제목'), record(2), record(3)].map((row) => JSON.stringify(row)).join('\n'))
  mkdirSync(join(state, 'launched-workers'))
  const spec = join(dir, 'spec.md')
  writeFileSync(spec, '# 지시서 제목\n')
  const active = ['topic/open', 'topic/with-spec', 'topic/only-branch'].map((branch, i) => {
    const launch = { dispatch: `active-${i}`, branch, worktree: join(dir, `work-${i}`), terminal: null, run: null, spec: i === 1 ? spec : null }
    writeFileSync(join(state, 'launched-workers', `${launch.dispatch}.json`), JSON.stringify(launch))
    return { ...launch, at: new Date().toISOString() }
  })
  writeFileSync(join(state, 'launch-history.jsonl'), active.map((row) => JSON.stringify(row)).join('\n'))
  const calls = join(dir, 'queries')
  const repoLookups = join(dir, 'repo-lookups')
  const gh = join(dir, 'bin', 'gh')
  writeFileSync(
    gh,
    `#!${process.execPath}
const { appendFileSync } = require('node:fs')
if (process.argv[2] === 'repo' && process.argv[3] === 'view') {
  appendFileSync(${JSON.stringify(repoLookups)}, 'repo\\n')
  console.log(JSON.stringify({ url: 'https://git.example.test/example/repo' }))
  process.exit(0)
}
if (process.argv[process.argv.indexOf('--hostname') + 1] !== 'git.example.test'
  || !process.argv.includes('owner=example') || !process.argv.includes('name=repo')) process.exit(1)
const query = process.argv.find(arg => arg.startsWith('query='))
appendFileSync(${JSON.stringify(calls)}, query + '\\n')
const entries = [...query.matchAll(/(p\\d+):pullRequest\\(number:2\\)|(p\\d+):pullRequests\\(headRefName:"topic\\/open"/g)]
const repository = Object.fromEntries(entries.map(([, done, active]) => done
  ? [done, { number: 2, title: '조회한 옛 PR' }]
  : [active, { nodes: [{ number: 9, title: '열린 PR' }] }]))
console.log(JSON.stringify({ data: { repository } }))
`,
  )
  const port = await freePort()
  const s = start(port)
  await s.line
  const url = '/api/tasks?period=all'
  const first = await call(port, url)
  assert.equal(first.status, 200)
  assert.equal(first.reading, true)
  assert.equal(JSON.parse(first.body)[0].done.find((t: any) => t.pr === 2).title, 'topic/2')
  const [final, concurrent] = await Promise.all([waitForTasks(port, url), waitForTasks(port, url)])
  assert.equal(final.body, concurrent.body)
  const [group] = JSON.parse(final.body)
  assert.deepEqual(Object.fromEntries(group.done.map((t: any) => [t.pr, t.title])), {
    1: '기록에 남은 제목',
    2: '조회한 옛 PR',
    3: 'topic/3',
  })
  assert.deepEqual(Object.fromEntries(group.active.map((t: any) => [t.key, [t.title, t.branch, t.pr]])), {
    'active-0': ['열린 PR', 'topic/open', 9],
    'active-1': ['지시서 제목', 'topic/with-spec', null],
    'active-2': ['topic/only-branch', 'topic/only-branch', null],
  })
  const queries = readFileSync(calls, 'utf8').trim().split('\n')
  assert.equal(queries.length, 1)
  assert.equal(readFileSync(repoLookups, 'utf8'), 'repo\n')
  assert.doesNotMatch(queries[0], /number:1\)/)
  const log = await call(port, `/api/tasks/log?repo=${encodeURIComponent(group.repo)}&key=active-0`)
  assert.equal(JSON.parse(log.body).steps[0].kind, 'launch')
})

test('완료 작업과 진행 중 작업을 먼저 돌려주고 다음 요청에서 작업과 코디네이터 토큰을 채운다', async () => {
  const repo = join(dir, 'repo')
  const state = join(repo, '.orch', 'state')
  const at = new Date(Date.now() - 60_000).toISOString()
  const launch = { dispatch: 'live', worktree: join(dir, 'work'), branch: 'topic/live', agent: 'claude', model: 'claude-opus-5-5', at }
  mkdirSync(join(state, 'launched-workers'))
  writeFileSync(join(state, 'launched-workers', 'live.json'), JSON.stringify(launch))
  writeFileSync(join(state, 'launch-history.jsonl'), JSON.stringify(launch) + '\n')
  writeFileSync(join(state, 'routing-log.jsonl'), JSON.stringify(record(1, '완료 작업')) + '\n')
  for (const [checkout, input] of [
    [repo, 200],
    [launch.worktree, 300],
  ] as const) {
    const project = join(dir, 'home', '.claude', 'projects', claudeProjectName(checkout))
    mkdirSync(project, { recursive: true })
    writeFileSync(
      join(project, 'session.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: at,
        message: { id: 'turn', model: launch.model, usage: { input_tokens: input }, content: [{ type: 'tool_use', input: { command: 'orca orchestration check' } }] },
      }) + '\n',
    )
  }
  const port = await freePort()
  const s = start(port)
  await s.line
  const url = '/api/tasks?period=all'
  const first = await call(port, url)
  const [initial] = JSON.parse(first.body)
  assert.equal(first.reading, true)
  assert.equal(initial.done[0].title, '완료 작업')
  assert.equal(initial.active[0].status, '진행 중')
  assert.equal(typeof initial.active[0].minutes.value, 'number')
  for (const field of ['tokens', 'cost', 'limit_share']) assert.equal(initial.active[0][field].reason, '읽는 중')
  assert.equal(initial.coordinator.tokens.reason, '읽는 중')
  const final = await waitForTasks(port, url)
  const [group] = JSON.parse(final.body)
  assert.equal(final.readAt, first.readAt)
  assert.equal(group.active[0].tokens.input, 300)
  assert.equal(group.coordinator.tokens.input, 200)
  assert.notEqual(group.active[0].limit_share.reason, '읽는 중')
})

test('이 맥의 다른 인터페이스 주소로는 접속되지 않는다', async (t) => {
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)
  if (!lan) {
    t.skip('이 맥에 루프백 밖 IPv4 주소가 없다')
    return
  }
  const port = await freePort()
  const s = start(port)
  await s.line
  await assert.rejects(call(port, '/api/repos', { address: lan.address, host: `127.0.0.1:${port}` }), /ECONNREFUSED/)
  s.child.kill('SIGINT')
  await s.exit
})

test('포트가 이미 쓰이면 다른 포트를 고르지 않고 DASHBOARD-PORT-BUSY 와 --port 안내를 내고 1 로 끝난다', async () => {
  const busy = createServer()
  await new Promise<void>((res) => busy.listen(0, '127.0.0.1', () => res()))
  const port = (busy.address() as { port: number }).port
  try {
    const got = await start(port).exit
    assert.equal(got.code, 1)
    assert.match(got.stderr, new RegExp(`DASHBOARD-PORT-BUSY ${port}`))
    assert.match(got.stderr, /--port/)
  } finally {
    busy.close()
  }
})

test('제목 조회가 2초를 넘겨도 작업 목록의 재조회가 이어지고 조회가 끝나면 멈춘다', async () => {
  writeFileSync(join(dir, 'repo', '.orch', 'state', 'routing-log.jsonl'), JSON.stringify(record(2)))
  const release = join(dir, 'release')
  const gh = join(dir, 'bin', 'gh')
  writeFileSync(
    gh,
    `#!${process.execPath}
const { existsSync } = require('node:fs')
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(release)})) return
  clearInterval(timer)
  console.log(JSON.stringify(process.argv[2] === 'repo'
    ? { url: 'https://git.example.test/example/repo' }
    : { data: { repository: { p0: { number: 2, title: '늦게 도착한 제목' } } } }))
}, 10)
`,
  )
  const port = await freePort()
  const s = start(port)
  await s.line
  const url = '/api/tasks?period=all'
  const first = await call(port, url)
  assert.equal(JSON.parse(first.body)[0].done[0].title, 'topic/2')
  await delay(2100)
  const pending = await call(port, url)
  assert.notEqual(JSON.parse(pending.body)[0].coordinator.status, '읽는 중')
  assert.equal(pending.reading, true)
  assert.equal(JSON.parse(pending.body)[0].done[0].title, 'topic/2')
  writeFileSync(release, '')
  const second = await waitForTasks(port, url)
  assert.equal(JSON.parse(second.body)[0].done[0].title, '늦게 도착한 제목')
})
