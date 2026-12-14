// orch-loop.ts 의 충돌 처리를 가짜 orca, gh, send-to-worker 와 임시 git 저장소(bare origin 과 clone)로 본다. Orca 와 GitHub 에는 닿지 않는다.
// 가짜 gh 는 테스트가 정한 PR 목록을 열린 내 PR 로 낸다. 루프의 열린 PR 조회와 충돌 찾기가 같은 목록을 받는다.
// 가짜 send-to-worker 는 받은 인자를 파일에 적고 send.json 이 정한 stdout 과 종료 코드로 끝난다.
// pr-conflict 핸들러는 작업 폴더의 .orch/hooks/ 에 두고 stdin 을 파일에 적게 해서 받은 입력을 본다.
// 필수 체크는 config.json 의 queue.required 로 주고 롤업은 비워, CI 감시가 규칙 API 를 부르거나 알리지 않게 한다.
// 테스트 진입점(fixtures/orch-loop-run.ts)은 --once 의 틱 자식을 같은 프로세스에서 돌린다. 생존 타이머 테스트는 orch-loop.ts 를 띄워 실제 틱 자식을 본다.
// 부모 루프는 파일마다 하나 띄운 서버에서 돈다. loop.json 과 잠금에 서버 pid 가 적히고 모듈 상태가 다음 테스트로 넘어가므로, pid, 잠금, 새 프로세스 상태를 보는 테스트는 실제로 띄운다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { notifiedKey } from '../lib/pr/conflicts.ts'
import { loopStatus } from '../lib/coordinator/loop.ts'
import { fakeBin } from '../../tests/fixtures/fake-bin.ts'
import { scriptServer } from '../../tests/fixtures/script-server.ts'
import { prsState, writeMemorySpec } from '../../tests/fixtures/github-spec.ts'
import type { FakeBin } from '../../tests/fixtures/fake-bin.ts'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'
import { loopRepo } from '../../tests/fixtures/orch-loop-repo.ts'
import { queuedNotices } from '../../tests/fixtures/queued-notices.ts'
import { REPO_CONFIG } from '../../tests/fixtures/multi-mac.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'
import { withoutFollowUpTurn } from '../core/follow-up-turn.ts'

const FUNCTION_SCRIPT = fileURLToPath(new URL('../../tests/fixtures/orch-loop-run.ts', import.meta.url))
const NOTIFY = fileURLToPath(new URL('../queue/notify-conflicts.ts', import.meta.url))
// 머지 큐의 충돌 알림도 같은 메모리 모델 명세로 돈다(github-memory-main.ts)
const MEMORY_MAIN = fileURLToPath(new URL('../../tests/fixtures/github-memory-main.ts', import.meta.url))

// 질문 조회와 worker-list 에 답하는 가짜 orca. orca.json 의 workers 를 내고, workers_fail 이면 worker-list 만 실패한다.
// worker 에게 보내는 일은 진짜 send-to-worker 함수가 한다. 그 함수가 부르는 명령은 send.json 으로 움직인다.
//   worker-show       workers 의 행으로 답한다. show 가 있으면 상태를 그 값으로 낸다(worker-list 를 읽은 뒤 dispatch 가 끝난 경우)
//   send(dispatch)    받는 곳, 제목, 본문, Run 을 send.jsonl 에 적는다. sleep(초)만큼 자는 동안 send-start 파일을 두고 끝나면 send-end 를 둔다.
//                     reject 면 거절하고(send-to-worker 가 launch-worker 로 다시 띄운다), 아니면 receipt(없으면 메시지 id)를 낸다
// 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const dir = process.env.FAKE_DIR
const argv = process.argv.slice(2)
fs.appendFileSync(dir + '/orca-calls.jsonl', JSON.stringify(argv) + '\\n')
const st = JSON.parse(fs.readFileSync(dir + '/orca.json', 'utf8'))
const reply = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
const sub = argv[1]
if (sub === 'run-current') { reply({ run: null }); process.exit(0) }
const opt = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : null
const sendState = fs.existsSync(dir + '/send.json') ? JSON.parse(fs.readFileSync(dir + '/send.json', 'utf8')) : {}
if (sub === 'send' && (opt('--to') || '').startsWith('dispatch:')) {
  fs.appendFileSync(dir + '/send.jsonl', JSON.stringify({ to: opt('--to'), subject: opt('--subject'), body: opt('--body'), run: opt('--run') }) + '\\n')
  fs.writeFileSync(dir + '/send-start', '')
  if (sendState.sleep) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sendState.sleep * 1000)
  fs.writeFileSync(dir + '/send-end', '')
  if (sendState.reject) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'fake refuses follow-up' } }) + '\\n'); process.exit(1) }
  reply(sendState.receipt || { message: { id: 'msg_sent' } }); process.exit(0)
}
if (sub === 'send') { reply({ message: { id: 'notice' } }); process.exit(0) }
if (sub === 'worker-show') {
  const row = (st.workers || []).find((w) => w.dispatchId === opt('--dispatch'))
  if (!row) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'dispatch_not_found', message: opt('--dispatch') } }) + '\\n'); process.exit(1) }
  reply({ dispatch: { id: row.dispatchId, status: sendState.show || row.dispatchStatus }, worker: { worktreeId: row.resource.worktreeId, agentTerminalHandle: row.agentTerminalHandle } })
  process.exit(0)
}
if (sub === 'worker-list' && st.workers_fail) {
  process.stderr.write('worker-list offline\\n')
  process.exit(1)
}
if (sub === 'worker-list') reply({ workers: st.workers || [], page: {} })
else if (sub === 'check' || sub === 'inbox') reply({ messages: [] })
else reply({})
`

// launch-worker 대역. 보내기가 거절된 끝난 dispatch 를 다시 띄우는 자리다. launch.json 의 stdout 을 내고 code 로 끝난다
const FAKE_LAUNCH = `import { existsSync, readFileSync } from 'node:fs'
const dir = process.env.FAKE_DIR
const st = existsSync(dir + '/launch.json') ? JSON.parse(readFileSync(dir + '/launch.json', 'utf8')) : {}
if (st.stdout) console.log(st.stdout)
process.exitCode = st.code ?? 1
`

const FAKE_SWEEP = 'process.exitCode = 0\n'

const HOOK = `import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(process.env.FAKE_DIR + '/pr-conflict.jsonl', JSON.stringify(JSON.parse(readFileSync(0, 'utf8'))) + '\\n')
`

type Json = Record<string, unknown>

let binDir: string
let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let gh: FakeBin
const spawned: ChildProcess[] = []

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-conflict-bin-')))
  linkBin(binDir, 'orca', FAKE_ORCA.replace(/^#![^\n]*\n/, ''))
  writeFileSync(join(binDir, 'launch.ts'), FAKE_LAUNCH)
  writeFileSync(join(binDir, 'sweep.ts'), FAKE_SWEEP)
})
after(() => rmSync(binDir, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`)
  return done.stdout.trim()
}

function commit(cwd: string, files: Record<string, string>, message: string): void {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd, name), body)
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', message)
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, '.orch', ...parts)
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'orch-loop-conflict-')))
  gh = fakeBin(tmp, 'gh', [])
  env = {
    ...process.env,
    // 가짜 orca 의 #! 줄과 핸들러가 이 테스트의 node 를 쓰게 한다
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    ORCA: join(binDir, 'orca'),
    GH: gh.path,
    GITHUB_MEMORY: join(tmp, 'github-memory.json'),
    GITHUB_MEMORY_CALLS: join(tmp, 'github-calls.jsonl'),
    // 루프 부모의 모델 감지가 실제 codex 를 부르지 않게 한다
    CODEX_BIN: join(tmp, 'no-codex'),
    CLEANUP_SWEEP: join(binDir, 'sweep.ts'),
    LAUNCH_WORKER: join(binDir, 'launch.ts'),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, 'machine'),
    ORCH_PLUGIN_UPDATE_HOME: join(tmp, 'claude'),
    ORCA_CLAUDE_PROFILES: join(tmp, 'profiles'),
    ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, 'plugin-update-state'),
    // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다. 로컬의 전역 설정이 결과를 바꾸지 않게 고정한다
    GIT_CEILING_DIRECTORIES: tmp,
    ...GIT_ISOLATION,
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
  delete env.GH_HOST
  writeFileSync(join(tmp, 'orca.json'), '{}')
  repo = join(tmp, 'repo')
  loopRepo(repo, { 'a.txt': '1\n2\n3\n', 'b.txt': 'b\n' })
  write(orchFile('config.json'), JSON.stringify({ queue: { required: ['test'] } }))
  write(orchFile('hooks', 'pr-conflict.ts'), HOOK)
})

afterEach(() => {
  for (const child of spawned.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  rmSync(tmp, { recursive: true, force: true })
})

// origin/main 위에 브랜치를 만들어 워크트리에 커밋하고 push 한다
function branch(name: string, files: Record<string, string>): { path: string; head: string } {
  const path = join(tmp, name)
  git(repo, 'worktree', 'add', '-q', '-b', name, path, 'origin/main')
  commit(path, files, name)
  git(path, 'push', '-q', 'origin', name)
  return { path, head: git(path, 'rev-parse', 'HEAD') }
}

function advanceMain(files: Record<string, string>): void {
  git(repo, 'checkout', '-q', 'main')
  git(repo, 'pull', '-q', 'origin', 'main')
  commit(repo, files, 'main')
  git(repo, 'push', '-q', 'origin', 'main')
}

// 열린 내 PR 목록. 루프의 열린 PR 조회(CI 감시 필드)와 충돌 찾기의 필드를 함께 둔다
function prs(...rows: [number, string, string][]): void {
  const list = rows.map(([number, name, head]) => ({
    number,
    title: `PR ${number}`,
    headRefName: name,
    headRefOid: head,
    isCrossRepository: false,
    isDraft: false,
    author: { login: 'me' },
    url: `https://github.com/o/r/pull/${number}`,
    baseRefName: 'main',
    statusCheckRollup: [],
  }))
  writeMemorySpec(env.GITHUB_MEMORY!, { state: { user: 'me', prs: prsState(list) }, lists: [{ query: {}, rows: list }] })
}

function workers(rows: { id: string; status: string; path: string }[], extra: Json = {}): void {
  const list = rows.map((row) => ({
    dispatchId: row.id,
    dispatchStatus: row.status,
    taskId: `task_${row.id}`,
    agentTerminalHandle: `term_${row.id}`,
    resource: { worktreeId: `repo::${row.path}` },
  }))
  writeFileSync(join(tmp, 'orca.json'), JSON.stringify({ workers: list, ...extra }))
}

// send-to-worker 가 낼 결과를 가짜 Orca 와 launch-worker 로 만든다.
//   relaunch  끝난 dispatch 의 후속 지시가 거절돼 다시 띄운 launch-worker 의 stdout 과 종료 코드(send-to-worker 는 0 이 아니면 1)
//   ended     worker-list 를 읽은 뒤 dispatch 가 끝나 터미널도 없다(send-to-worker 3)
//   sleep     보내는 데 걸리는 초
function send(value: { relaunch?: { stdout: string; code: number }; ended?: boolean; sleep?: number; receipt?: Json }): void {
  const current = existsSync(join(tmp, 'send.json')) ? (JSON.parse(readFileSync(join(tmp, 'send.json'), 'utf8')) as Json) : {}
  writeFileSync(
    join(tmp, 'send.json'),
    JSON.stringify({
      ...current,
      ...(value.relaunch ? { reject: true } : {}),
      ...(value.ended ? { show: 'completed' } : {}),
      ...(value.sleep ? { sleep: value.sleep } : {}),
      ...(value.receipt ? { receipt: value.receipt } : {}),
    }),
  )
  if (value.relaunch) writeFileSync(join(tmp, 'launch.json'), JSON.stringify(value.relaunch))
}

// feat(PR 7)이 base 와 a.txt 에서 충돌한다. 그 워크트리의 dispatch d1 의 상태는 status 다
function setupConflict(status: string): string {
  const feat = branch('feat', { 'a.txt': '1\nfeat\n3\n' })
  advanceMain({ 'a.txt': '1\nmain\n3\n' })
  prs([7, 'feat', feat.head])
  workers([{ id: 'd1', status, path: feat.path }])
  // 충돌 지시서의 worker 값은 띄우기 기록에서 온다(lib/pr/conflicts.ts 머리 주석의 「후속 지시서 이름」)
  write(orchFile('state', 'launched-workers', 'd1.json'), JSON.stringify({ dispatch: 'd1', worktree: feat.path, agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' }))
  // 끝난 dispatch 의 후속 지시는 새 dispatch 와 Task 영수증을 받는다
  if (status === 'completed') send({ receipt: { delivery: 'follow_up', dispatchId: 'd2', taskId: 'task_d2' } })
  return feat.path
}

// --foreground --once 는 파일마다 하나 띄운 서버에서 돈다. 호출마다 node 를 띄우고 루프 모듈을 읽는 시간을 줄인다.
// --tick 은 틱 자식 하나의 진입점 계약(마지막 줄의 결과 JSON)을 보므로 fixture 진입점을 새 프로세스로 띄운다
const server = scriptServer(FUNCTION_SCRIPT)

function loop(args: string[], extra: NodeJS.ProcessEnv = {}) {
  if (args.includes('--foreground') && args.includes('--once')) {
    const r = server.call(['--repo', repo, '--run', 'r', ...args], { env: { ...env, ...extra }, cwd: tmp })
    return { code: r.code, stdout: r.stdout, stderr: r.stderr }
  }
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', FUNCTION_SCRIPT, '--repo', repo, '--run', 'r', ...args], {
    env: { ...env, ...extra },
    cwd: tmp,
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { code: done.status, stdout: done.stdout, stderr: done.stderr }
}

function once(): void {
  const r = loop(['--foreground', '--once'])
  assert.equal(r.code, 0, r.stdout + r.stderr)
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

// dispatch 에 보낸 것. 거절된 시도도 든다. 본문 끝에 send-to-worker 가 붙인 후속 턴 줄은 뗀다
function sends(): { to: string; subject: string; body: string; run: string }[] {
  return (jsonl(join(tmp, 'send.jsonl')) as { to: string; subject: string; body: string; run: string }[]).map((row) => ({ ...row, body: withoutFollowUpTurn(row.body) }))
}

function hookInputs(): Json[] {
  return jsonl(join(tmp, 'pr-conflict.jsonl'))
}

function record(): Record<string, string> {
  const file = orchFile('state', 'notify-conflicts.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {}
}

function baseSha(): string {
  return git(repo, 'rev-parse', 'origin/main')
}

// 알린 기록에서 PR 7 의 지금 HEAD 와 a.txt 충돌의 키
function featKey(): string {
  return notifiedKey(7, git(repo, 'rev-parse', 'origin/feat'), ['a.txt'])
}

function loopState(): Json | null {
  try {
    return JSON.parse(readFileSync(orchFile('state', 'loop.json'), 'utf8')) as Json
  } catch {
    return null
  }
}

function conflictErrors(): Json[] {
  return events().filter((line) => line.kind === 'WATCH-ERROR' && String(line.text).startsWith('conflicts: '))
}

describe('살아 있는 dispatch', () => {
  test('충돌한 PR 의 살아 있는 dispatch 에 본문을 보내고 notified 로 기록한다', () => {
    setupConflict('running')
    once()
    const calls = sends()
    assert.equal(calls.length, 1, JSON.stringify(calls))
    const [sent] = calls
    assert.deepEqual([sent.to, sent.run], ['dispatch:d1', 'r'])
    assert.ok(sent.body.startsWith(`PR #7 이 base main(${baseSha().slice(0, 8)}) 와 충돌한다. 충돌 파일: a.txt.`), sent.body)
    const [input] = hookInputs()
    assert.equal(input.action, 'notified')
    assert.equal(input.base_head, baseSha())
    assert.deepEqual(input.files, ['a.txt'])
    assert.equal((input.worker as Json).dispatch, 'd1')
    assert.deepEqual(record(), { [featKey()]: 'd1' })
    assert.deepEqual(events(), [])
  })

  test('같은 (PR, PR HEAD, 충돌 파일) 은 다음 틱도 notify-conflicts 도 다시 보내지 않는다', () => {
    setupConflict('running')
    once()
    once()
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', MEMORY_MAIN, NOTIFY, '--repo', repo, '--base', 'main', '--run', 'r'], { env, encoding: 'utf8' })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^ {2}이미 알렸다\(d1\)$/m)
    assert.equal(sends().length, 1, JSON.stringify(sends()))
    assert.equal(hookInputs().length, 1)
  })
})

describe('끝난 dispatch', () => {
  test('후속 지시서를 써서 --spec 으로 보내고 resumed 로 기록한다', () => {
    const path = setupConflict('completed')
    once()
    const spec = orchFile('specs', 'spec-conflict-7.md')
    assert.deepEqual(
      readdirSync(orchFile('specs')).filter((file) => file.startsWith('spec-conflict-')),
      ['spec-conflict-7.md'],
    )
    const text = readFileSync(spec, 'utf8')
    assert.match(text, /^중간 과정: PR #7$/m)
    assert.match(text, /^- a\.txt$/m)
    // 끝난 dispatch 에는 후속 지시서를 가리키는 한 줄을 보낸다
    assert.deepEqual(
      sends().map((sent) => [sent.to, sent.run, sent.body.includes(spec)]),
      [['dispatch:d1', 'r', true]],
    )
    const [input] = hookInputs()
    assert.equal(input.action, 'resumed')
    assert.deepEqual(input.worker, { task: 'task_d1', dispatch: 'd1', terminal: 'term_d1', worktree: path, spec })
    assert.deepEqual(record(), { [featKey()]: 'd1' })
  })

  test('send-to-worker 가 1 이어도 stdout 에 LAUNCHED 가 있으면 resumed 로 기록한다', () => {
    setupConflict('completed')
    send({ relaunch: { code: 1, stdout: 'LAUNCHED d2' } })
    once()
    assert.equal(hookInputs()[0]?.action, 'resumed', JSON.stringify(hookInputs()))
    assert.deepEqual(record(), { [featKey()]: 'd1' })
    once()
    assert.equal(sends().length, 1)
  })

  test('시작 확인 시간 초과는 기록해 다음 틱에 다시 보내지 않는다', () => {
    setupConflict('completed')
    send({ relaunch: { code: 1, stdout: 'STALLED-START d2 worktree_creating watch=90s,no-signs-of-life' } })
    once()
    assert.equal(hookInputs()[0]?.action, 'stalled')
    assert.deepEqual(
      events()
        .filter((e) => e.kind === 'CONFLICT-STALLED')
        .map((e) => ({ pr: e.pr, text: e.text })),
      [{ pr: 7, text: 'd2 worktree_creating watch=90s,no-signs-of-life 사용자 판단 필요' }],
    )
    assert.deepEqual(record(), { [featKey()]: 'd1' })
    once()
    assert.equal(sends().length, 1)
    assert.equal(events().filter((e) => e.kind === 'CONFLICT-STALLED').length, 1)
  })

  test('send-to-worker 가 1 이고 LAUNCHED 줄이 없으면 기록하지 않아 다음 틱이 다시 보낸다', () => {
    setupConflict('completed')
    send({ relaunch: { code: 1, stdout: '' } })
    once()
    assert.deepEqual(record(), {})
    assert.deepEqual(hookInputs(), [])
    once()
    assert.equal(sends().length, 2)
  })
})

describe('이어 쓰지 못함', () => {
  test('상대 맥 설정이 있으면 띄운 기록이 없는 PR 의 충돌은 로그에만 남긴다', () => {
    const worktree = setupConflict('running')
    git(repo, 'worktree', 'remove', '--force', worktree)
    write(orchFile('peer-boundary.json'), JSON.stringify(REPO_CONFIG))
    const r = loop(['--foreground', '--once'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /PEER-PR-SKIP #7 feat /)
    assert.deepEqual(events(), [])
    assert.deepEqual(hookInputs(), [])
    assert.deepEqual(record(), {})
  })

  test('이 맥에서 띄웠던 PR 은 워크트리가 없어도 충돌을 알린다', () => {
    const worktree = setupConflict('running')
    git(repo, 'worktree', 'remove', '--force', worktree)
    write(orchFile('peer-boundary.json'), JSON.stringify(REPO_CONFIG))
    write(
      orchFile('state', 'launch-history.jsonl'),
      JSON.stringify({
        dispatch: 'd1',
        at: new Date().toISOString(),
        branch: 'feat',
        worktree,
      }) + '\n',
    )
    once()
    assert.deepEqual(
      events().map((row) => [row.kind, row.pr]),
      [['CONFLICT-ORPHAN', 7]],
    )
    assert.deepEqual(record(), { [featKey()]: 'orphan' })
  })

  test('send-to-worker 가 3 이면 CONFLICT-ORPHAN 한 줄을 쓰고 orphan 으로 기록한다', () => {
    setupConflict('running')
    send({ ended: true })
    once()
    const lines = events()
    assert.equal(lines.length, 1, JSON.stringify(lines))
    assert.equal(lines[0].kind, 'CONFLICT-ORPHAN')
    assert.equal(lines[0].pr, 7)
    assert.match(String(lines[0].text), /^d1 에 보낼 수 없다\(send-to-worker 종료 코드 3\)/)
    assert.equal(hookInputs()[0]?.action, 'orphan')
    assert.deepEqual(record(), { [featKey()]: 'orphan' })
  })

  test('워크트리가 없으면 보내지 않고 CONFLICT-ORPHAN 이다', () => {
    const path = setupConflict('running')
    git(repo, 'worktree', 'remove', '--force', path)
    once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().map((line) => [line.kind, line.pr, line.text]),
      [['CONFLICT-ORPHAN', 7, '워크트리 없음. 새 worker 는 띄우지 않는다']],
    )
    const [input] = hookInputs()
    assert.equal(input.action, 'orphan')
    assert.equal(input.worker, null)
    assert.deepEqual(record(), { [featKey()]: 'orphan' })
  })

  test('worker-list 가 실패하면 기록도 pr-conflict 도 없고 WATCH-ERROR conflicts 한 줄이다', () => {
    const path = setupConflict('running')
    workers([{ id: 'd1', status: 'running', path }], { workers_fail: true })
    once()
    assert.deepEqual(record(), {})
    assert.deepEqual(hookInputs(), [])
    assert.deepEqual(sends(), [])
    // 멈춤 확인도 같은 worker 목록을 읽지 못해 stalls 를 따로 알린다. 여기서는 충돌 처리만 본다
    const lines = events().filter((line) => String(line.text).startsWith('conflicts: '))
    assert.equal(lines.length, 1, JSON.stringify(lines))
    assert.equal(lines[0].kind, 'WATCH-ERROR')
    assert.match(String(lines[0].text), /^conflicts: worker 목록을 읽지 못했다: .*worker-list offline/)
  })
})

describe('send-to-worker 의 사용법 오류', () => {
  test('그 틱의 다음 충돌 PR 을 보내지 않고 WATCH-ERROR conflicts 한 줄이며, 틱 자식은 결과 줄과 0 이고 루프는 다음 틱을 돈다', async () => {
    const one = branch('feat', { 'a.txt': '1\nfeat\n3\n' })
    const two = branch('feat2', { 'a.txt': '1\nfeat2\n3\n' })
    advanceMain({ 'a.txt': '1\nmain\n3\n' })
    prs([7, 'feat', one.head], [9, 'feat2', two.head])
    // 끝난 dispatch 의 후속 지시서에 모델 표에 없는 행이 들어가 send-to-worker 가 지시서 오류(2)로 끝난다
    workers([
      { id: 'd7', status: 'completed', path: one.path },
      { id: 'd9', status: 'completed', path: two.path },
    ])
    for (const [id, path] of [
      ['d7', one.path],
      ['d9', two.path],
    ]) {
      write(
        orchFile('state', 'launched-workers', `${id}.json`),
        JSON.stringify({
          dispatch: id,
          worktree: path,
          agent: 'claude',
          model: 'claude-opus-5-5',
          effort: 'medium',
          effective: { candidateOverride: { row: 'no-such-row', reason: '테스트용으로 없는 행' } },
        }),
      )
    }
    write(orchFile('config.json'), JSON.stringify({ queue: { required: ['test'] }, pipeline: { tick_sec: 0.2 } }))
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', FUNCTION_SCRIPT, '--repo', repo, '--run', 'r', '--foreground'], { env, cwd: tmp })
    spawned.push(child)
    const closed = new Promise((resolve) => child.on('close', resolve))
    const deadline = Date.now() + 40_000
    while (Number(loopState()?.ticks ?? 0) < 2) {
      assert.ok(Date.now() < deadline, `틱이 두 번 돌지 않았다: ${JSON.stringify(loopState())}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    child.kill('SIGTERM')
    await closed
    // 지시서 오류는 보내기 전에 나므로 보낸 기록이 없다. 충돌 지시서는 보내기 직전에 만들므로 PR 7 의 것만 있고 PR 9 의 것은 없다
    assert.deepEqual(sends(), [])
    assert.ok(Number(loopState()?.ticks ?? 0) >= 2)
    assert.deepEqual(
      readdirSync(orchFile('specs')).filter((file) => file.startsWith('spec-conflict-')),
      ['spec-conflict-7.md'],
    )
    assert.equal((loopState()?.errors as Json | undefined)?.['conflicts@r'], 'send-to-worker 사용법 오류')
    assert.deepEqual(
      conflictErrors().map((line) => line.text),
      ['conflicts: send-to-worker 사용법 오류'],
    )
    assert.deepEqual(record(), {})
    // 틱 자식 하나만 돌려도 결과 줄을 내고 0 으로 끝난다
    const r = loop(['--tick', '--tick-number', '3'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const last = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as Json
    assert.equal((last.errors as Json)['conflicts@r'], 'send-to-worker 사용법 오류')
    assert.equal(conflictErrors().length, 2, '세 번째 실패 틱은 모음 알림 외에 바로 알림을 하나 보낸다')
    const fourth = loop(['--tick', '--tick-number', '4'])
    assert.equal(fourth.code, 0, fourth.stdout + fourth.stderr)
    assert.equal(conflictErrors().length, 2, '네 번째 실패 틱은 다시 알리지 않는다')
  })
})

describe('생존 타이머', () => {
  test('send-to-worker 를 기다리는 동안 alive_at 이 바뀌고 loopStatus 가 살아 있다고 낸다', async () => {
    setupConflict('running')
    send({ sleep: 0.6 })
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', FUNCTION_SCRIPT, '--repo', repo, '--run', 'r', '--foreground', '--once'], {
      // 틱은 운영처럼 자식으로 돈다. send-to-worker 가 같은 프로세스에서 동기로 기다려도 루프의 생존 타이머는 돈다
      env: { ...env, ORCH_LOOP_ALIVE_SEC: '0.05', LOOP_CHILD_TICK: '1' },
      cwd: tmp,
    })
    spawned.push(child)
    const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    let done = false
    void closed.then(() => (done = true))
    const during: { aliveAt: unknown; alive: boolean }[] = []
    // loopStatus 는 이 프로세스의 ORCH_DIR 로 orch 루트를 찾는다. 루프와 같은 폴더를 보게 둔다
    const saved = process.env.ORCH_DIR
    process.env.ORCH_DIR = orchFile()
    try {
      while (!done) {
        if (existsSync(join(tmp, 'send-start')) && !existsSync(join(tmp, 'send-end'))) {
          const state = loopState()
          if (state) during.push({ aliveAt: state.alive_at, alive: loopStatus(repo, Date.now()).alive })
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    } finally {
      if (saved === undefined) delete process.env.ORCH_DIR
      else process.env.ORCH_DIR = saved
    }
    assert.equal(await closed, 0)
    assert.ok(new Set(during.map((sample) => sample.aliveAt)).size >= 2, JSON.stringify(during))
    assert.ok(
      during.every((sample) => sample.alive),
      JSON.stringify(during),
    )
    assert.equal(hookInputs()[0]?.action, 'notified')
  })
})
