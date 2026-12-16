// orch-loop.ts 의 CI 감시를 가짜 gh, orca, send-to-worker 로 본다. GitHub 와 Orca 에는 닿지 않는다.
// --foreground --once 를 여러 번 돌린다. 한 번이 틱 하나이고, 루프 상태(loop.json 의 ci)가 다음 실행으로 이어진다.
// 테스트 진입점(fixtures/orch-loop-run.ts)은 틱 자식을 같은 프로세스에서 돌린다. 틱 자식의 종료 코드를 보는 preload 테스트는 orch-loop.ts 를 띄운다.
// 부모 루프는 파일마다 하나 띄운 서버에서 돈다. loop.json 과 잠금에 서버 pid 가 적히고 모듈 상태가 다음 테스트로 넘어가므로, pid, 잠금, 새 프로세스 상태를 보는 테스트는 실제로 띄운다.
// 가짜 gh 는 실행마다 테스트가 정한 PR 목록(롤업 포함)과 저장소 규칙을 낸다. 가짜 send-to-worker 는 받은 인자를 파일에 적고 정한 코드로 끝난다.
// ci-passed, ci-failed 핸들러는 작업 폴더의 .orch/hooks/ 에 두고 stdin 을 파일에 적게 해서 받은 입력을 본다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fakeBin } from '../../tests/fixtures/fake-bin.ts'
import { scriptServer } from '../../tests/fixtures/script-server.ts'
import type { FakeBin } from '../../tests/fixtures/fake-bin.ts'
import { memoryCalls, writeMemorySpec } from '../../tests/fixtures/github-spec.ts'
import type { MemorySpec } from '../../tests/fixtures/github-memory-main.ts'
import type { MemoryFailure, MemoryState } from '../../tests/fixtures/github-memory-model.ts'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'
import { loopRepo } from '../../tests/fixtures/orch-loop-repo.ts'
import { writeRecord } from '../lib/distribution/handoff-records.ts'
import { REPO_CONFIG } from '../../tests/fixtures/multi-mac.ts'
import { queuedNotices } from '../../tests/fixtures/queued-notices.ts'
import { withoutFollowUpTurn } from '../core/follow-up-turn.ts'

const FUNCTION_SCRIPT = fileURLToPath(new URL('../../tests/fixtures/orch-loop-run.ts', import.meta.url))
const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)

// 질문 조회와 worker-list 에 답하는 가짜 orca. worker-list 는 orca.json 의 workers 를 낸다. workers_by_run 이 있으면 --run 의 Run 의 목록이다. 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다
// worker 에게 보내는 일은 진짜 send-to-worker 함수가 한다. worker-show 는 같은 목록의 행으로 답하고(workers_by_run 이면 그 Run 이 dispatch 의 Run 이다),
// dispatch 에 보낸 send 는 send.jsonl 에 받는 곳, 본문, Run 을 적는다. send.json 의 fail 이 켜져 있으면 거절한다
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const dir = process.env.FAKE_DIR
const argv = process.argv.slice(2)
fs.appendFileSync(dir + '/orca-calls.jsonl', JSON.stringify(argv) + '\\n')
const st = JSON.parse(fs.readFileSync(dir + '/orca.json', 'utf8'))
const reply = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
const sub = argv[1]
const run = argv.includes('--run') ? argv[argv.indexOf('--run') + 1] : null
const opt = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : null
if (sub === 'send' && (opt('--to') || '').startsWith('dispatch:')) {
  const sendState = fs.existsSync(dir + '/send.json') ? JSON.parse(fs.readFileSync(dir + '/send.json', 'utf8')) : {}
  if (sendState.fail) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'send_failed', message: 'fake send failed' } }) + '\\n'); process.exit(1) }
  fs.appendFileSync(dir + '/send.jsonl', JSON.stringify({ to: opt('--to'), body: opt('--body'), run }) + '\\n')
  reply({ message: { id: 'msg_sent' } }); process.exit(0)
}
if (sub === 'send') { reply({ message: { id: 'notice' } }); process.exit(0) }
if (sub === 'worker-show') {
  const id = opt('--dispatch')
  const rows = [...(st.workers || []).map((row) => [row, '']), ...Object.entries(st.workers_by_run || {}).flatMap(([r, list]) => list.map((row) => [row, r]))]
  const found = rows.find(([row]) => row.dispatchId === id)
  if (!found) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'dispatch_not_found', message: id } }) + '\\n'); process.exit(1) }
  reply({ dispatch: { id, status: found[0].dispatchStatus, runId: found[1] }, worker: { worktreeId: found[0].resource.worktreeId } })
  process.exit(0)
}
if (sub === 'worker-list') reply({ workers: (st.workers_by_run && run ? st.workers_by_run[run] : st.workers) || [], page: {} })
else if (sub === 'check' || sub === 'inbox') reply({ messages: [] })
else reply({})
`

// 받은 인자를 <이름>.jsonl 에 적고 <이름>.json 의 code 로 끝나는 가짜 명령
function fakeScript(name: string): string {
  return `import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const dir = process.env.FAKE_DIR
appendFileSync(dir + '/${name}.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n')
const st = existsSync(dir + '/${name}.json') ? JSON.parse(readFileSync(dir + '/${name}.json', 'utf8')) : {}
process.exitCode = st.code ?? 0
`
}

function handler(event: string): string {
  return `import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(process.env.RECEIVED_DIR + '/${event}.jsonl', readFileSync(0, 'utf8') + '\\n')
`
}

// 틱 자식(--tick)이 결과 줄을 다 낸 뒤 TICK_EXIT_CODE 로 끝나게 하는 preload. exit 리스너에서 바꾼 종료 코드가 프로세스의 종료 코드가 된다
const PRELOAD = `if (process.argv.some((a) => a.endsWith('orch-loop.ts') || a.endsWith('orch-loop-run.ts')) && process.argv.includes('--tick')) {
  process.on('exit', () => {
    process.exitCode = Number(process.env.TICK_EXIT_CODE)
  })
}
`

type Json = Record<string, unknown>

let binDir: string
let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let gh: FakeBin

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-ci-bin-')))
  linkBin(binDir, 'orca', FAKE_ORCA.replace(/^#![^\n]*\n/, ''))
  writeFileSync(join(binDir, 'sweep.ts'), fakeScript('sweep'))
  writeFileSync(join(binDir, 'preload.mjs'), PRELOAD)
})
after(() => rmSync(binDir, { recursive: true, force: true }))

function git(args: string[], cwd = repo): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`)
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-ci-')))
  repo = join(tmp, 'repo')
  mkdirSync(join(tmp, 'received'), { recursive: true })
  gh = fakeBin(tmp, 'gh', [])
  env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    ORCA: join(binDir, 'orca'),
    GH: gh.path,
    GITHUB_MEMORY: join(tmp, 'github-memory.json'),
    GITHUB_MEMORY_CALLS: join(tmp, 'github-calls.jsonl'),
    CLEANUP_SWEEP: join(binDir, 'sweep.ts'),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, 'machine'),
    RECEIVED_DIR: join(tmp, 'received'),
    // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
    GIT_CEILING_DIRECTORIES: tmp,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  }
  delete env.ORCH_DIR
  delete env.ORCH_LOOP_ALIVE_SEC
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
  delete env.ORCA_TERMINAL_HANDLE
  delete env.NODE_OPTIONS
  // origin 도 복사하고 충돌 확인의 fetch 는 실제 git 을 쓴다.
  loopRepo(repo)
  writeFileSync(join(tmp, 'orca.json'), JSON.stringify({}))
  hook('ci-passed')
  hook('ci-failed')
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, '.orch', ...parts)
}

function hook(event: string): void {
  write(orchFile('hooks', `${event}.ts`), handler(event))
}

function config(value: Json): void {
  write(orchFile('config.json'), JSON.stringify(value))
}

function check(name: string, conclusion: string | null, status = 'COMPLETED'): Json {
  return { __typename: 'CheckRun', name, status, conclusion, detailsUrl: `https://ci.example.com/${name}` }
}

function pr(number: number, rollup: Json[], extra: Json = {}): Json {
  return {
    number,
    author: { login: 'me' },
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR ${number}`,
    headRefName: `feat-${number}`,
    headRefOid: HEAD_A,
    isDraft: false,
    baseRefName: 'main',
    statusCheckRollup: rollup,
    ...extra,
  }
}

// 이번 실행의 GitHub 메모리 모델 명세. rules 는 main 의 필수 체크(기본은 test 하나)나 규칙 조회의 실패다.
// 같은 base 의 열린 PR 조회는 빈 목록, 나머지 pr list 는 rows 로 답한다. extra 는 PR 사실과 check run 같은 상태와 메서드 실패를 더한다
type Extra = { state?: Partial<MemoryState>; failures?: MemorySpec['failures'] }
function github(rows: Json[], rules: string[] | 'plan-limited' | MemoryFailure = ['test'], listCode = 0, extra: Extra = {}): void {
  const failed = !Array.isArray(rules) && rules !== 'plan-limited'
  writeMemorySpec(env.GITHUB_MEMORY!, {
    state: { user: 'me', requiredChecks: failed ? {} : { main: rules }, ...extra.state },
    failures: { ...(failed ? { 'repos.requiredChecks': [rules] } : {}), ...extra.failures },
    lists: [{ query: { base: 'main' }, rows: [] }, listCode ? { query: {}, failure: { kind: 'exit', code: listCode, stderr: 'gh offline\n' } } : { query: {}, rows: rows as never }],
  })
}

// 지금까지 부른 포트 호출 가운데 그 메서드의 호출
function portCalls(method: string): { method: string; args: unknown[] }[] {
  return memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === method)
}

// 파일마다 하나 띄운 서버에서 --foreground --once 를 돈다. 호출마다 node 를 띄우고 루프 모듈을 읽는 시간을 줄인다
const server = scriptServer(FUNCTION_SCRIPT)

// preload(NODE_OPTIONS)를 쓰면 진입점(orch-loop-run.ts)을 실제로 띄워 틱 자식도 새 프로세스로 돈다. GitHub 는 그 자식도 메모리 모델이 답한다
function once(extra: NodeJS.ProcessEnv = {}): void {
  const args = ['--repo', repo, '--run', 'r', '--foreground', '--once']
  if (!extra.NODE_OPTIONS) {
    const r = server.call(args, { env: { ...env, ...extra }, cwd: tmp })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    return
  }
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', FUNCTION_SCRIPT, ...args], {
    env: { ...env, LOOP_CHILD_TICK: '1', ...extra },
    cwd: tmp,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(done.status, 0, done.stdout + done.stderr)
}

function jsonl(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Json)
    : []
}

// 알림 파일 전부. Run 이 없는 루프의 파일과 Run 마다의 파일(state/loop-events/<Run>.jsonl)을 합친다
function events(): Json[] {
  const sent = jsonl(join(tmp, 'orca-calls.jsonl')).flatMap((args: any) => {
    if (args[1] !== 'send' || !args.includes('--payload')) return []
    return [{ ...JSON.parse(args[args.indexOf('--payload') + 1]), text: args[args.indexOf('--body') + 1] }]
  })
  return [...sent, ...queuedNotices(orchFile())]
}

function received(event: string): Json[] {
  return jsonl(join(tmp, 'received', `${event}.jsonl`))
}

// worker 에게 보낸 것. 본문 끝에 send-to-worker 가 붙인 후속 턴 줄은 뗀다
function sends(): { dispatch: string; body: string; run: string }[] {
  return (jsonl(join(tmp, 'send.jsonl')) as { to: string; body: string; run: string }[]).map((row) => ({
    dispatch: row.to.replace(/^dispatch:/, ''),
    body: withoutFollowUpTurn(row.body),
    run: row.run,
  }))
}

function loopCi(): Json {
  const state = JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')) as Json
  return (state.ci ?? {}) as Json
}

function ruleCalls(): number {
  return portCalls('repos.requiredChecks').length
}

// 브랜치 feat-<n> 의 워크트리를 만들고 그 워크트리의 worker-list 행을 가짜 orca 에 둔다
function worker(number: number, status: string): string {
  const path = join(tmp, `wt-${number}`)
  git(['worktree', 'add', '-q', '-b', `feat-${number}`, path])
  writeFileSync(join(tmp, 'orca.json'), JSON.stringify({ workers: [{ resource: { worktreeId: `wt::${path}` }, dispatchId: 'd1', dispatchStatus: status, taskId: 't1' }] }))
  return path
}

describe('여러 Run', () => {
  test('실패한 PR 의 worker 를 띄운 Run 이 주 Run 이 아니면 그 Run 으로 보내고 CI-FAILED 는 그 Run 의 알림 파일에만 쓴다', () => {
    const path = worker(1, 'running')
    const row = { resource: { worktreeId: `wt::${path}` }, dispatchId: 'd1', dispatchStatus: 'running', taskId: 't1' }
    writeFileSync(join(tmp, 'orca.json'), JSON.stringify({ workers_by_run: { r: [], B: [row] } }))
    mkdirSync(orchFile('state', 'loop-runs'), { recursive: true })
    writeFileSync(orchFile('state', 'loop-runs', 'r.json'), JSON.stringify({ run: 'r', specs_dir: null, registered_at: '2026-01-01T00:00:00Z' }))
    writeFileSync(orchFile('state', 'loop-runs', 'B.json'), JSON.stringify({ run: 'B', specs_dir: null, registered_at: '2026-01-02T00:00:00Z' }))
    github([pr(1, [check('test', 'FAILURE')])])
    // 새로 뜬 루프는 앞 루프의 등록을 지우므로 등록된 Run 을 맡는 틱 자식을 바로 돌린다
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', FUNCTION_SCRIPT, '--repo', repo, '--tick', '--tick-number', '1'], {
      env,
      cwd: tmp,
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(done.status, 0, done.stdout + done.stderr)
    const [sent] = sends()
    assert.deepEqual([sent.dispatch, sent.run], ['d1', 'B'])
    assert.deepEqual(
      events().map((line) => line.text),
      ['test: 보냈다 d1'],
    )
    assert.equal(existsSync(orchFile('state', 'loop-events', 'r.jsonl')), false)
    assert.equal(received('ci-failed')[0].run, 'B')
  })
})

describe('알림 한 번', () => {
  test('상대 맥 PR 의 CI 실패 상태는 남기고 worker 메시지와 알림과 이벤트는 보내지 않는다', () => {
    worker(1, 'running')
    write(orchFile('peer-boundary.json'), JSON.stringify(REPO_CONFIG))
    github([pr(1, [check('test', 'FAILURE')])])
    once()

    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'failed', peerSkipped: true } })
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().filter((event) => event.kind === 'CI-FAILED'),
      [],
    )
    assert.deepEqual(received('ci-failed'), [])
  })

  test('실패한 상대 맥 PR을 인계받으면 같은 HEAD의 실패를 한 번 알린다', () => {
    worker(1, 'running')
    write(orchFile('peer-boundary.json'), JSON.stringify(REPO_CONFIG))
    github([pr(1, [check('test', 'FAILURE')])])
    once()

    writeRecord(repo, {
      version: 1,
      id: 'ho-20261208000000-in',
      role: 'receive',
      state: 'claimed',
      issue: 'https://github.com/o/r/issues/10',
      item: 'item',
      peer: REPO_CONFIG.peers[0],
      branch: 'feat-1',
      commit: HEAD_A,
      summary: '',
      messages: [],
      updatedAt: '',
    })
    once()
    once()

    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'failed' } })
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events()
        .filter((event) => event.kind === 'CI-FAILED')
        .map((event) => event.pr),
      [1],
    )
    assert.equal(received('ci-failed').length, 1)
  })

  test('같은 HEAD 의 실패를 두 틱 연속 보면 ci-failed 와 CI-FAILED 는 한 번이다', () => {
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    once()
    assert.equal(received('ci-failed').length, 1)
    assert.deepEqual(
      events().map((line) => [line.kind, line.pr]),
      [['CI-FAILED', 1]],
    )
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'failed' } })
  })

  test('틱 자식이 결과 줄을 낸 뒤 3 으로 끝나도 ci 가 남고 다음 틱이 같은 실패를 다시 알리지 않는다', () => {
    github([pr(1, [check('test', 'FAILURE')])])
    once({ NODE_OPTIONS: `--import=${join(binDir, 'preload.mjs')}`, TICK_EXIT_CODE: '3' })
    const first = JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')) as Json
    assert.deepEqual(first.ci, { 1: { head: HEAD_A, state: 'failed' } })
    assert.equal((first.errors as Json)['tick@r'], '종료 코드 3')
    assert.ok(!Number.isNaN(Date.parse(String(first.last_tick))), String(first.last_tick))
    once()
    assert.equal(received('ci-failed').length, 1)
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [
        ['CI-FAILED', 'test: 살아 있는 dispatch 없음'],
        ['WATCH-ERROR', 'tick: 종료 코드 3'],
      ],
    )
    assert.equal(((JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')) as Json).errors as Json)['tick@r'], null)
  })

  test('실패한 PR 에 새 HEAD 가 와서 다시 실패하면 한 번 더 알린다', () => {
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    github([pr(1, [check('test', 'FAILURE')], { headRefOid: HEAD_B })])
    once()
    assert.equal(received('ci-failed').length, 2)
    assert.equal(events().filter((line) => line.kind === 'CI-FAILED').length, 2)
    assert.deepEqual(loopCi(), { 1: { head: HEAD_B, state: 'failed' } })
  })

  test('필수 체크가 모두 통과하면 ci-passed 한 번이고 알림 파일에 줄이 없다. 입력은 pr, checks, required 다', () => {
    github([pr(1, [check('test', 'SUCCESS')])])
    once()
    once()
    const inputs = received('ci-passed')
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].pr, { number: 1, title: 'PR 1', branch: 'feat-1', head: HEAD_A, author: 'me', draft: false, url: 'https://github.com/o/r/pull/1' })
    assert.deepEqual(inputs[0].required, ['test'])
    assert.deepEqual(inputs[0].checks, [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://ci.example.com/test' }])
    assert.equal(inputs[0].base, 'main')
    assert.deepEqual(received('ci-failed'), [])
    assert.deepEqual(events(), [])
  })

  test('같은 HEAD 에서 실패한 체크를 다시 돌려 통과하면 ci-passed 를 낸다', () => {
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    github([pr(1, [check('test', 'SUCCESS')])])
    once()
    assert.equal(received('ci-failed').length, 1)
    assert.equal(received('ci-passed').length, 1)
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'passed' } })
  })

  test('체크가 하나도 없는 PR 은 저장소 설정을 켰을 때 ci-passed 를 낸다', () => {
    github([pr(1, [])], [])
    once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'pending' } })
    assert.deepEqual(received('ci-passed'), [])

    config({ queue: { allow_no_checks: true } })
    once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'passed' } })
    assert.deepEqual(
      received('ci-passed').map(({ checks, required }) => [checks, required]),
      [[[], []]],
    )
  })

  test('필수가 아닌 체크가 실패하면 ci-failed 이고 CI-FAILED 에 그 체크 이름이 있다', () => {
    github([pr(1, [check('test', 'SUCCESS'), check('extra', 'FAILURE')])])
    once()
    assert.deepEqual(received('ci-passed'), [])
    const inputs = received('ci-failed')
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].required, ['test'])
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [['CI-FAILED', 'extra: 살아 있는 dispatch 없음']],
    )
  })

  test('필수 체크 하나가 아직 나타나지 않았으면 이벤트가 없다', () => {
    github([pr(1, [check('test', 'SUCCESS')])], ['lint', 'test'])
    once()
    assert.deepEqual(received('ci-passed'), [])
    assert.deepEqual(received('ci-failed'), [])
    assert.deepEqual(events(), [])
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'pending' } })
  })

  test('닫힌 PR 의 항목은 빠진다', () => {
    github([pr(1, [check('test', 'FAILURE')]), pr(2, [check('test', 'SUCCESS')])])
    once()
    github([pr(2, [check('test', 'SUCCESS')])])
    once()
    assert.deepEqual(loopCi(), { 2: { head: HEAD_A, state: 'passed' } })
  })
})

describe('리뷰 계정 한도', () => {
  // 같은 서버 프로세스가 끝난 job 의 한도 판정을 기억하므로 테스트마다 다른 job 번호를 쓴다
  function reviewCheck(job: number, name = 'claude-review'): Json {
    return { __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/o/r/actions/runs/9/job/${job}` }
  }
  const summary = (job: number, text: string): Json => ({ [job]: { output: { title: 'Review', summary: text } } })
  // check run 요약들을 메모리 모델 상태로 묶는다
  const runs = (...found: Json[]): Extra => ({ state: { checkRuns: Object.assign({}, ...found) } })
  const QUOTA = "You've hit your weekly limit · resets 6am"

  test('리뷰 체크가 한도로만 실패하면 worker 에게 고치라고 보내지 않고 한도와 초기화 시각을 알린다', () => {
    worker(1, 'running')
    github([pr(1, [check('test', 'SUCCESS'), reviewCheck(101)])], undefined, 0, runs(summary(101, QUOTA)))
    once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [['CI-FAILED', 'claude-review: 리뷰 계정 한도로 실패했다(초기화 6am). 고칠 실패가 아니다']],
    )
    assert.equal(received('ci-failed').length, 1)
  })

  test('알려진 리뷰 장애로 다른 PR 과 새 HEAD 가 또 한도로 실패하면 다시 알리지 않는다', () => {
    github([pr(1, [reviewCheck(111)])], undefined, 0, runs(summary(111, QUOTA)))
    once()
    github([pr(1, [reviewCheck(112)], { headRefOid: HEAD_B }), pr(2, [reviewCheck(113)])], undefined, 0, runs(summary(112, QUOTA), summary(113, QUOTA)))
    once()
    assert.deepEqual(
      events().map((line) => [line.kind, line.pr]),
      [['CI-FAILED', 1]],
    )
    assert.equal(received('ci-failed').length, 3)
    assert.equal((JSON.parse(readFileSync(orchFile('state', 'review-outage.json'), 'utf8')) as Json).key, '6am')
  })

  test('초기화 시각이 다르거나 기록이 오래되면 새 리뷰 장애로 다시 알린다', () => {
    github([pr(1, [reviewCheck(121)])], undefined, 0, runs(summary(121, QUOTA)))
    once()
    github([pr(1, [reviewCheck(122)], { headRefOid: HEAD_B })], undefined, 0, runs(summary(122, "You've hit your weekly limit · resets 9am")))
    once()
    const file = orchFile('state', 'review-outage.json')
    writeFileSync(file, JSON.stringify({ key: '9am', at: new Date(Date.now() - 13 * 3600 * 1000).toISOString() }))
    github([pr(1, [reviewCheck(123)])], undefined, 0, runs(summary(123, "You've hit your weekly limit · resets 9am")))
    once()
    assert.deepEqual(
      events().map((line) => line.text),
      [
        'claude-review: 리뷰 계정 한도로 실패했다(초기화 6am). 고칠 실패가 아니다',
        'claude-review: 리뷰 계정 한도로 실패했다(초기화 9am). 고칠 실패가 아니다',
        'claude-review: 리뷰 계정 한도로 실패했다(초기화 9am). 고칠 실패가 아니다',
      ],
    )
  })

  test('한도 실패만 있던 HEAD 에서 뒤에 다른 체크가 실패하면 그 실패를 worker 에게 보낸다', () => {
    worker(1, 'running')
    const rules = runs(summary(131, QUOTA))
    github([pr(1, [check('test', null, 'IN_PROGRESS'), reviewCheck(131)])], undefined, 0, rules)
    once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'failed', required: 'pending', quotaOnly: true } })
    assert.deepEqual(sends(), [])
    // 한도 실패만 그대로인 틱은 다시 알리지 않는다
    once()
    assert.equal(events().length, 1)
    github([pr(1, [check('test', 'FAILURE'), reviewCheck(131)])], undefined, 0, rules)
    once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ['claude-review: 리뷰 계정 한도로 실패했다(초기화 6am). 고칠 실패가 아니다', 'test, claude-review: 보냈다 d1; 리뷰 계정 한도: claude-review(초기화 6am)'],
    )
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'failed' } })
    // 고칠 실패를 알린 뒤 같은 HEAD 는 다시 알리지 않는다
    once()
    assert.equal(sends().length, 1)
  })

  test('한도 실패와 다른 실패가 섞이면 다른 실패만 worker 에게 보내고 알림 끝에 한도를 붙인다', () => {
    worker(1, 'running')
    github([pr(1, [check('test', 'FAILURE'), reviewCheck(102)])], undefined, 0, runs(summary(102, QUOTA)))
    once()
    const [{ body }] = sends()
    assert.match(body, /체크가 실패했다: test https:\/\/ci\.example\.com\/test\. 실패를 고치고/)
    assert.match(body, /리뷰 계정 한도로 실패한 체크\(claude-review\)는 고치지 않는다\(초기화 6am\)\.$/)
    assert.deepEqual(
      events().map((line) => line.text),
      ['test, claude-review: 보냈다 d1; 리뷰 계정 한도: claude-review(초기화 6am)'],
    )
  })

  test('한도 문구가 없는 리뷰 체크 실패는 지금처럼 worker 에게 고치라고 보낸다', () => {
    worker(1, 'running')
    github([pr(1, [check('test', 'SUCCESS'), reviewCheck(103)])], undefined, 0, runs(summary(103, 'Review found blocking issues')))
    once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ['claude-review: 보냈다 d1'],
    )
  })

  test('리뷰 체크 설정이 있으면 이름에 review 가 들어도 설정 밖 체크는 한도로 보지 않는다', () => {
    config({ queue: { auto_review: { review_checks: ['ai-check'] } } })
    worker(1, 'running')
    github([pr(1, [check('test', 'SUCCESS'), reviewCheck(104)])], undefined, 0, runs(summary(104, QUOTA)))
    once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ['claude-review: 보냈다 d1'],
    )
  })
})

describe('필수 체크 이름', () => {
  test('queue.required 와 다른 queue 키가 있으면 규칙 API 를 부르지 않고 그 이름으로 판정한다', () => {
    config({ queue: { required: ['lint'], method: 'squash', docs_glob: 'docs/**' } })
    // 규칙 API 는 test 를 필수로 내지만 부르지 않으므로, 나타나지 않은 test 를 기다리지 않는다
    github([pr(1, [check('lint', 'SUCCESS')])])
    once()
    assert.equal(ruleCalls(), 0)
    assert.equal(received('ci-passed').length, 1)
    assert.deepEqual(received('ci-passed')[0].required, ['lint'])
    assert.deepEqual(received('ci-failed'), [])
  })

  test('규칙이 플랜 제한(403)이면 나타난 체크 전부로 판정한다', () => {
    github([pr(1, [check('test', 'SUCCESS'), check('lint', 'FAILURE')])], 'plan-limited')
    once()
    const inputs = received('ci-failed')
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].required, [])
    assert.deepEqual(
      (inputs[0].checks as Json[]).map((c) => c.name),
      ['test', 'lint'],
    )
    assert.ok(!events().some((line) => line.kind === 'WATCH-ERROR'), JSON.stringify(events()))
  })

  test('옛 queue.skipped_is_missing 설정이 있어도 SKIPPED 필수 체크는 ci-passed 를 낸다', () => {
    config({ queue: { skipped_is_missing: true } })
    github([pr(1, [check('test', 'SKIPPED')])])
    once()
    const inputs = received('ci-passed')
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].required, ['test'])
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'passed' } })
  })

  test('규칙을 읽지 못한 base 의 PR 은 이전 값을 그대로 옮겨, 다시 읽은 틱에 같은 HEAD 의 실패를 다시 알리지 않는다', () => {
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    github([pr(1, [check('test', 'FAILURE')])], { kind: 'exit', code: 1, stderr: 'HTTP 502: Bad Gateway\n' })
    once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'failed' } })
    const errors = events().filter((line) => line.kind === 'WATCH-ERROR')
    assert.equal(errors.length, 1, JSON.stringify(events()))
    assert.match(String(errors[0].text), /^ci: main 의 필수 체크 규칙을 읽지 못했다: .*HTTP 502/)
    // 열린 PR 을 읽지 못한 틱도 이전 값을 둔다
    github([], ['test'], 1)
    once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'failed' } })
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    assert.equal(received('ci-failed').length, 1)
    assert.equal(events().filter((line) => line.kind === 'CI-FAILED').length, 1)
  })
})

describe('Draft PR 감시', () => {
  test('내 Draft PR 의 CI 실패와 같은 HEAD 의 재실행 성공을 알린다', () => {
    worker(1, 'running')
    const other = pr(2, [check('test', 'FAILURE')], { author: { login: 'other' } })
    github([pr(1, [check('test', 'FAILURE')], { isDraft: true }), other])
    once()
    assert.deepEqual(
      received('ci-failed').map(({ pr }) => [(pr as Json).number, (pr as Json).draft]),
      [[1, true]],
    )
    assert.deepEqual(
      events().map(({ kind }) => kind),
      ['CI-FAILED'],
    )
    assert.equal(sends().length, 1)

    github([pr(1, [check('test', 'SUCCESS')], { isDraft: true }), other])
    once()
    assert.deepEqual(
      received('ci-passed').map(({ pr }) => [(pr as Json).number, (pr as Json).draft]),
      [[1, true]],
    )
    assert.equal(received('ci-failed').length, 1)
  })
})

describe('worker 에게 보내기', () => {
  test('실패한 PR 의 브랜치 워크트리에 살아 있는 dispatch 가 있으면 실패한 체크 이름과 URL 을 본문으로 보낸다', () => {
    worker(1, 'running')
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    const calls = sends()
    assert.equal(calls.length, 1, JSON.stringify(calls))
    const [sent] = calls
    assert.equal(sent.dispatch, 'd1')
    assert.match(sent.body, /^PR #1 의 체크가 실패했다: test https:\/\/ci\.example\.com\/test\./)
    assert.equal(sent.run, 'r')
    assert.deepEqual(
      events().map((line) => line.text),
      ['test: 보냈다 d1'],
    )
    assert.equal(received('ci-failed').length, 1)
  })

  test('Orca 가 보내기를 거절해 send-to-worker 가 5 로 끝나면 CI-FAILED 에 보내지 못했다고 적는다', () => {
    worker(1, 'running')
    writeFileSync(join(tmp, 'send.json'), JSON.stringify({ fail: true }))
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    assert.deepEqual(
      events().map((line) => line.text),
      ['test: 보내지 못했다(종료 코드 5)'],
    )
  })

  test('그 dispatch 가 끝났으면 보내지 않고 CI-FAILED 에 살아 있는 dispatch 없음이다', () => {
    worker(1, 'completed')
    github([pr(1, [check('test', 'FAILURE')])])
    once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [['CI-FAILED', 'test: 살아 있는 dispatch 없음']],
    )
    assert.equal(received('ci-failed').length, 1)
  })

  // 사용자 결정 2026-11-24: 리뷰 체크의 실패는 리뷰가 반영할 곳을 찾은 것이라 다른 체크처럼 worker 에게 보낸다
  test('리뷰 체크(review_checks)만 실패해도 worker 에게 보낸다', () => {
    config({ queue: { required: ['test'], auto_review: { review_checks: ['claude-review'] } } })
    worker(1, 'running')
    github([pr(1, [check('test', 'SUCCESS'), check('claude-review', 'FAILURE')])])
    once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ['claude-review: 보냈다 d1'],
    )
  })

  describe('머지 보류 검사', () => {
    const holdBody = '## 확인\n- **머지 보류:** 독립 검증 대기'
    const rollup = [check('test', 'SUCCESS'), check('merge-hold', 'FAILURE')]
    const bodyView = (body: string, headRefOid = HEAD_A): Extra => ({ state: { prs: { 1: { body, headRefOid } } } })
    const bodyCalls = () => portCalls('pulls.viewJson').filter((call) => call.args[1] === 'body,headRefOid').length

    beforeEach(() => {
      config({ queue: { hold_check: 'merge-hold' } })
      worker(1, 'running')
    })

    test('본문에 보류 줄이 있고 보류 검사만 실패하면 CI 상태와 훅은 실패를 기록하고 알림은 보내지 않는다', () => {
      github([pr(1, rollup)], undefined, 0, bodyView(holdBody))
      once()
      assert.equal(bodyCalls(), 1)
      assert.deepEqual(loopCi()['1'], { head: HEAD_A, state: 'failed', required: 'passed', holdOnly: true })
      assert.equal(received('ci-failed').length, 1)
      assert.deepEqual(sends(), [])
      assert.deepEqual(events(), [])
    })

    test('같은 HEAD 에서 보류 줄이 없어지면 검사 실패를 한 번 보낸다', () => {
      github([pr(1, rollup)], undefined, 0, bodyView(holdBody))
      once()
      github([pr(1, rollup)], undefined, 0, bodyView('## 확인\n독립 검증 완료'))
      once()
      once()
      assert.equal(sends().length, 1)
      assert.match(sends()[0].body, /merge-hold/)
      assert.deepEqual(
        events().map((line) => line.text),
        ['merge-hold: 보냈다 d1'],
      )
      assert.equal(received('ci-failed').length, 1)
    })

    test('같은 HEAD 에서 다른 검사도 실패하면 그 실패만 보낸다', () => {
      github([pr(1, rollup)], undefined, 0, bodyView(holdBody))
      once()
      github([pr(1, [check('test', 'FAILURE'), rollup[1]])], undefined, 0, bodyView(holdBody))
      once()
      assert.equal(sends().length, 1)
      assert.match(sends()[0].body, /test https:\/\/ci\.example\.com\/test/)
      assert.doesNotMatch(sends()[0].body, /merge-hold/)
      assert.deepEqual(
        events().map((line) => line.text),
        ['test: 보냈다 d1'],
      )
    })

    test('본문 조회가 실패하거나 조회한 HEAD 가 다르면 기존대로 실패를 보낸다', () => {
      github([pr(1, rollup)], undefined, 0, { failures: { 'pulls.viewJson': [{ kind: 'exit', code: 1 }] } })
      once()
      github([pr(1, rollup, { headRefOid: HEAD_B })], undefined, 0, bodyView(holdBody))
      once()
      assert.equal(sends().length, 2)
      for (const sent of sends()) assert.match(sent.body, /merge-hold/)
    })

    test('키가 없거나 설정한 이름의 검사가 실패하지 않으면 본문을 읽지 않는다', () => {
      config({})
      github([pr(1, rollup)], undefined, 0, bodyView(holdBody))
      once()
      config({ queue: { hold_check: 'merge-hold' } })
      github([pr(1, [check('test', 'FAILURE'), check('merge-hold', 'SUCCESS')], { headRefOid: HEAD_B })])
      once()
      assert.equal(bodyCalls(), 0)
      assert.deepEqual(
        sends().map((sent) => sent.body.match(/실패했다: (\S+)/)?.[1]),
        ['merge-hold', 'test'],
      )
    })
  })

  describe('취소된 체크', () => {
    // 같은 워크플로의 실행. startedAt 이 늦을수록 새 실행이다
    const attempt = (conclusion: string | null, startedAt: string, status = 'COMPLETED'): Json => ({
      ...check('test', conclusion, status),
      workflowName: 'CI',
      startedAt,
    })
    const OLD = '2026-10-30T01:00:00Z'
    const NEW = '2026-10-30T02:00:00Z'

    test('실패한 체크가 취소뿐이면 worker 에게 보내지 않고 CI-FAILED 에 취소만 있음을 적는다', () => {
      worker(1, 'running')
      github([pr(1, [attempt('CANCELLED', OLD)])])
      once()
      assert.deepEqual(sends(), [])
      assert.deepEqual(
        events().map((line) => [line.kind, line.text]),
        [['CI-FAILED', 'test: 취소만 있음']],
      )
      assert.equal(received('ci-failed').length, 1)
    })

    test('취소와 실제 실패가 섞이면 worker 에게 보낸다', () => {
      worker(1, 'running')
      github([pr(1, [attempt('CANCELLED', OLD), { ...check('lint', 'FAILURE') }])])
      once()
      assert.equal(sends().length, 1)
      assert.match(sends()[0].body, /lint/)
    })

    test('이전 실행이 취소이고 최신 실행이 진행 중이면 알림도 보내기도 없다', () => {
      worker(1, 'running')
      github([pr(1, [attempt('CANCELLED', OLD), attempt(null, NEW, 'IN_PROGRESS')])])
      once()
      assert.deepEqual(sends(), [])
      assert.deepEqual(events(), [])
      assert.deepEqual(received('ci-failed'), [])
      assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: 'pending' } })
    })

    test('이전 실행이 취소이고 최신 실행이 성공이면 ci-passed 이고 보내기가 없다', () => {
      worker(1, 'running')
      github([pr(1, [attempt('CANCELLED', OLD), attempt('SUCCESS', NEW)])])
      once()
      assert.deepEqual(sends(), [])
      assert.deepEqual(events(), [])
      assert.equal(received('ci-passed').length, 1)
    })
  })
})

describe('머지 알림', () => {
  function merged(number: number, opts: { state?: string } = {}): void {
    github([], ['test'], 0, { state: { prs: { [number]: { state: opts.state ?? 'MERGED', headRefName: `feat-${number}`, mergeCommit: { oid: 'c0ffee' } } } } })
  }

  test('앞 틱에 본 내 PR 이 MERGED 로 닫히면 그 브랜치의 살아 있는 dispatch 에 한 번 알린다', () => {
    worker(1, 'running')
    github([pr(1, [check('test', 'SUCCESS')])])
    once()
    assert.deepEqual(sends(), [])
    merged(1)
    once()
    assert.deepEqual(sends(), [
      {
        dispatch: 'd1',
        body: 'PR #1 이 MERGED 됐다(머지 커밋 c0ffee). gh pr view 로 확인한다. 지시서의 완료 기준에 머지 뒤에 할 일이 남았으면 그 일을 마친 뒤에, 없으면 바로 worker_done 을 보내고 끝낸다.',
        run: 'r',
      },
    ])
    const notified = JSON.parse(readFileSync(orchFile('state', 'merged-notified.json'), 'utf8')) as Json
    assert.match(String(notified['1']), /^MERGED d1 종료 코드 0 /)
    once()
    assert.equal(sends().length, 1)
  })

  test('마무리가 돈 PR 과 머지 없이 닫힌 PR 에는 알리지 않는다', () => {
    worker(1, 'running')
    github([pr(1, [check('test', 'SUCCESS')])])
    once()
    write(orchFile('state', 'finish-started', '1'), '2026-11-02T00:00:00Z\n')
    merged(1)
    once()
    assert.deepEqual(sends(), [])
    rmSync(orchFile('state', 'finish-started', '1'))
    github([pr(1, [check('test', 'SUCCESS')])])
    once()
    merged(1, { state: 'CLOSED' })
    once()
    assert.deepEqual(sends(), [])
  })
})

test('base 의 같은 workflow 도 실패하면 worker 에게 보내지 않고 코디네이터에게만 알린다', () => {
  worker(1, 'running')
  const failed = { ...check('ci', 'FAILURE'), detailsUrl: 'https://github.com/o/r/actions/runs/123/job/1' }
  github([pr(1, [failed])], [])
  // base workflow 조회는 포트 밖 호출(lib/github/outside.ts)이라 가짜 gh 가 답한다
  gh.setRules([
    { args: ['repos/o/r/actions/runs/123'], stdout: JSON.stringify({ workflow_id: 42 }) },
    {
      args: ['repos/o/r/actions/workflows/42/runs?branch=main&event=push&status=completed&per_page=1'],
      stdout: JSON.stringify({ workflow_runs: [{ status: 'completed', updated_at: new Date().toISOString(), conclusion: 'failure' }] }),
    },
  ])
  once()
  assert.deepEqual(sends(), [])
  assert.ok(events().some((e) => e.kind === 'CI-FAILED' && e.text === 'ci: main 도 실패'))
})

test('base CI 판정이 예외로 끝나도 기존 worker 전달을 계속한다', () => {
  worker(1, 'running')
  const failed = { ...check('ci', 'FAILURE'), detailsUrl: 'https://github.com/o/r/actions/runs/123/job/1' }
  github([pr(1, [failed])], [])
  // base workflow 조회는 포트 밖 호출(lib/github/outside.ts)이라 가짜 gh 가 답한다
  gh.setRules([
    { args: ['repos/o/r/actions/runs/123'], stdout: JSON.stringify({ workflow_id: 42 }) },
    {
      args: ['repos/o/r/actions/workflows/42/runs?branch=main&event=push&status=completed&per_page=1'],
      stdout: JSON.stringify({ workflow_runs: [{ status: 'completed', conclusion: 'failure', updated_at: { valueOf: null, toString: null } }] }),
    },
  ])
  once()
  assert.equal(sends().length, 1)
  assert.ok(events().some((e) => e.kind === 'CI-FAILED' && !String(e.text).includes('main 도 실패')))
})
