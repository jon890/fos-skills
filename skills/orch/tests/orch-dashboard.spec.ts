// orch dashboard 서버(smart-routing 스펙 REQ6, REQ7, DECISION16). 임의 포트로 띄워 응답과 접속 제한, 포트 충돌을 본다.
// 서버가 GitHub 를 부르면 알 수 있게 PATH 앞에 부르면 표지 파일을 남기고 실패하는 가짜 gh 를 둔다.
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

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
afterEach(() => { for (const c of children) c.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) })

function freePort(): Promise<number> {
  return new Promise(res => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)) }) })
}
function start(port: number): { child: ChildProcess; line: Promise<string>; exit: Promise<{ code: number | null; stderr: string }> } {
  const env = { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, HOME: join(dir, 'home'), ORCH_DASHBOARD_REPOS: join(dir, 'repo'), GIT_CEILING_DIRECTORIES: dir,
    ORCA_CLAUDE_PROFILES: join(dir, 'p'), ORCA_CODEX_ACCOUNTS: join(dir, 'c'), GROK_HOME: join(dir, 'g') }
  delete env.ORCH_DIR; delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME
  const child = spawn(process.execPath, [SCRIPT, '--port', String(port)], { cwd: join(dir, 'repo'), env })
  children.push(child)
  let out = '', err = ''
  const line = new Promise<string>(res => child.stdout!.on('data', d => { out += d; if (out.includes('\n')) res(out.trim()) }))
  child.stderr!.on('data', d => { err += d })
  const exit = new Promise<{ code: number | null; stderr: string }>(res => child.on('exit', code => res({ code, stderr: err })))
  return { child, line, exit }
}
function call(port: number, path: string, opts: { method?: string; host?: string; address?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((res, rej) => {
    const req = request({ host: opts.address ?? '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { host: opts.host ?? `127.0.0.1:${port}` } }, r => {
      let body = ''; r.on('data', d => { body += d }); r.on('end', () => res({ status: r.statusCode!, body }))
    })
    req.on('error', rej); req.end()
  })
}

test('127.0.0.1 에 주소 한 줄을 내고 GET 만 받으며 잘못된 Host 는 403, GET 밖은 405 이고 GitHub 를 부르지 않는다', async () => {
  const port = await freePort()
  const s = start(port)
  assert.equal(await s.line, `DASHBOARD http://127.0.0.1:${port}/`)
  const page = await call(port, '/')
  assert.equal(page.status, 200)
  assert.match(page.body, /토큰 절약 진단/)
  for (const path of ['/api/repos', '/api/overview?repo=all&period=this-week', '/api/candidates', '/api/tasks?repo=all&period=4-weeks', '/api/diagnosis?repo=all&period=all']) {
    const got = await call(port, path)
    assert.equal(got.status, 200, `${path} ${got.body}`)
    JSON.parse(got.body)
  }
  assert.equal((await call(port, '/api/overview?period=yesterday')).status, 400)
  assert.equal((await call(port, '/api/repos', { method: 'POST' })).status, 405)
  assert.equal((await call(port, '/api/repos', { host: `evil.example:${port}` })).status, 403)
  assert.equal(existsSync(join(dir, 'gh-called')), false)
  s.child.kill('SIGINT')
  assert.equal((await s.exit).code, 0)
})

test('이 맥의 다른 인터페이스 주소로는 접속되지 않는다', async (t) => {
  const lan = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)
  if (!lan) { t.skip('이 맥에 루프백 밖 IPv4 주소가 없다'); return }
  const port = await freePort()
  const s = start(port)
  await s.line
  await assert.rejects(call(port, '/api/repos', { address: lan.address, host: `127.0.0.1:${port}` }), /ECONNREFUSED/)
  s.child.kill('SIGINT')
  await s.exit
})

test('포트가 이미 쓰이면 다른 포트를 고르지 않고 DASHBOARD-PORT-BUSY 와 --port 안내를 내고 1 로 끝난다', async () => {
  const busy = createServer()
  await new Promise<void>(res => busy.listen(0, '127.0.0.1', () => res()))
  const port = (busy.address() as { port: number }).port
  try {
    const got = await start(port).exit
    assert.equal(got.code, 1)
    assert.match(got.stderr, new RegExp(`DASHBOARD-PORT-BUSY ${port}`))
    assert.match(got.stderr, /--port/)
  } finally { busy.close() }
})
