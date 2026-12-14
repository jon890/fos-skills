// lib/pr/tell-worker.ts 를 임시 git 저장소의 워크트리와 가짜 orca 로 본다. worker 에게 보내는 일은 진짜 sendToWorker 가 하고, 그 Orca 호출은 send-orca-fake 가 받는다. Orca 에는 닿지 않는다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { tellBranchWorker } from './tell-worker.ts'
import { GIT_ISOLATION } from '../../../../../modules/testkit/git.ts'
import { bodyOf, sendOrca } from '../../../tests/helpers/send-orca-fake.ts'
import type { SendOrca } from '../../../tests/helpers/send-orca-fake.ts'

const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
process.stdout.write(JSON.stringify({ ok: true, result: { workers: JSON.parse(fs.readFileSync(process.env.FAKE_DIR + '/workers.json', 'utf8')), page: {} } }) + '\\n')
`

let tmp = ''
let repo = ''
let fake: SendOrca
const saved = { ORCA: process.env.ORCA, FAKE_DIR: process.env.FAKE_DIR, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR, ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE }
const env = { ...process.env, ...GIT_ISOLATION, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' }

function git(cwd: string, ...args: string[]): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(done.status, 0, done.stderr)
}

function workers(rows: { id: string; status: string; path: string }[]): void {
  const list = rows.map((r) => ({ dispatchId: r.id, dispatchStatus: r.status, resource: { worktreeId: `repo::${r.path}` } }))
  writeFileSync(join(tmp, 'workers.json'), JSON.stringify(list))
}


beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lib-tell-worker-')))
  repo = join(tmp, 'repo')
  git(tmp, 'init', '-q', '-b', 'main', repo)
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat', join(tmp, 'feat'))
  writeFileSync(join(tmp, 'orca'), FAKE_ORCA)
  chmodSync(join(tmp, 'orca'), 0o755)
  fake = sendOrca(tmp, join(tmp, 'orca'), { dispatches: { d1: { status: 'running', run: 'run_x', worktree: join(tmp, 'feat') } } })
  process.env.ORCA = fake.orca
  process.env.FAKE_DIR = tmp
  process.env.ORCH_MACHINE_DIR = join(tmp, 'machine')
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
  delete process.env.ORCA_TERMINAL_HANDLE
})

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tmp, { recursive: true, force: true })
})

test('브랜치 워크트리의 살아 있는 dispatch 에 --no-reply 와 Run 으로 보낸다', async () => {
  workers([{ id: 'd0', status: 'completed', path: join(tmp, 'feat') }, { id: 'd1', status: 'running', path: join(tmp, 'feat') }])
  assert.deepEqual(await tellBranchWorker(repo, 'feat', 'run_x', '본문'), { sent: 'd1' })
  const sent = fake.sent()
  assert.deepEqual(sent.map((s) => [s.kind, s.to, bodyOf(s), s.run]), [['send', 'dispatch:d1', '본문', 'run_x']])
})

test('워크트리나 살아 있는 dispatch 가 없거나 보내지 못하면 이유를 낸다', async () => {
  workers([{ id: 'd0', status: 'completed', path: join(tmp, 'feat') }])
  assert.deepEqual(await tellBranchWorker(repo, 'nope', 'run_x', 'b'), { skipped: '워크트리 없음' })
  assert.deepEqual(await tellBranchWorker(repo, 'feat', 'run_x', 'b'), { skipped: '살아 있는 dispatch 없음' })
  workers([{ id: 'd1', status: 'running', path: join(tmp, 'feat') }])
  fake.set({ dispatches: { d1: { status: 'running', run: 'run_x', worktree: join(tmp, 'feat'), sendFail: true } } })
  assert.deepEqual(await tellBranchWorker(repo, 'feat', 'run_x', 'b'), { skipped: 'd1 에 보내지 못했다(send-to-worker 종료 코드 5)' })
})
