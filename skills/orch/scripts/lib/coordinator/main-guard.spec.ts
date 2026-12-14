// 임시 저장소와 가짜 Orca 로 실제 명령 경계의 거절·우회·기존 기록 호환을 본다.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inheritOverride, overrideHash, withInProcessChild } from './main-guard-context.ts'
import { callerRun, guardWrite, mainDoctorLines } from './main-guard.ts'
import { allLaunches, forgetLaunch, readLaunch, recordLaunch } from '../launch/launched.ts'
import { recordHistory } from '../launch/launch-history.ts'
import { registerRun } from './loop.ts'
import { pathOf } from '../paths.ts'
import { MemoryGitHub } from '../../../tests/fixtures/github-memory-model.ts'
import { withGitHub } from '../github/port.ts'
import type { PrFacts } from '../github/port.ts'
import { writeMemorySpec } from '../../../tests/fixtures/github-spec.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'orch-main-guard-')))
const source = fileURLToPath(new URL('../../..', import.meta.url))
const memoryMain = fileURLToPath(new URL('../../../tests/fixtures/github-memory-main.ts', import.meta.url))
const originalEnv = { ...process.env }
const orca = join(root, 'orca')
const state = join(root, 'state.json')
const log = join(root, 'calls.jsonl')
writeFileSync(
  orca,
  `#!/usr/bin/env node
const fs = require('node:fs')
const a = process.argv.slice(2)
const s = JSON.parse(fs.readFileSync(process.env.GUARD_STATE, 'utf8'))
fs.appendFileSync(process.env.GUARD_LOG, JSON.stringify(a) + '\\n')
if (a[1] === 'worker-show' && s.showFailOnce) { s.showFailOnce = false; fs.writeFileSync(process.env.GUARD_STATE, JSON.stringify(s)); fs.writeSync(1, JSON.stringify({ ok: false, error: 'transient' })); process.exit(1) }
let result = {}
if (a[1] === 'run-list') result = { runs: s.runs ?? [{ id: 'main', coordinator_handle: 'tm' }, { id: 'other', coordinator_handle: 'to' }] }
else if (a[0] === 'terminal' && a[1] === 'list') result = { terminals: s.terminals ?? [{ handle: 'tm', agentIdentity: 'codex' }, { handle: 'to', agentIdentity: 'codex' }] }
else if (a[1] === 'run-current' && s.mismatch) { console.error('TERMINAL-HANDLE-MISMATCH 현재 창: focused. export ORCA_TERMINAL_HANDLE=focused'); process.exit(1) }
else if (a[1] === 'run-current' && s.slowOnce) { s.slowOnce = false; fs.writeFileSync(process.env.GUARD_STATE, JSON.stringify(s)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); result = {} }
else if (a[1] === 'run-current') result = { run: s.caller === null ? null : { id: s.caller } }
else if (a[1] === 'send') result = { message: { id: 'notice' } }
else if (a[1] === 'worker-show') result = { dispatch: { id: 'old', runId: 'other', status: 'running' }, worker: { worktreeId: s.worktree, agentTerminalHandle: 'tw' } }
if (s.offline || s.fail === a[1]) { fs.writeSync(1, JSON.stringify({ ok: false, error: 'fake failure' })); process.exit(1) }
fs.writeSync(1, JSON.stringify({ ok: true, result }))
`,
)
chmodSync(orca, 0o755)
let repo: string
let counter = 0
const settings = (extra: Record<string, unknown> = {}) => writeFileSync(state, JSON.stringify({ caller: 'other', worktree: repo, ...extra }))
const calls = () =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    : []

beforeEach(() => {
  repo = join(root, `repo-${counter++}`)
  mkdirSync(repo)
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0)
  registerRun(repo, 'main', null, false, 'tm', '2026-11-17T00:00:00Z')
  registerRun(repo, 'other', null, false, 'to', '2026-11-17T01:00:00Z')
  settings()
  writeFileSync(log, '')
  delete process.env.ORCH_MAIN_GUARD_RECEIPT
  delete process.env.ORCH_LOOP_CALLER
  delete process.env.ORCA_AGENT_PANE
  delete process.env.ORCA_PANE_KEY
  process.env.ORCA_TERMINAL_HANDLE = 'bound-coordinator'
  process.env.ORCA = orca
  process.env.GUARD_STATE = state
  process.env.GUARD_LOG = log
})
after(() => {
  process.env = originalEnv
  rmSync(root, { recursive: true, force: true })
})

function cli(script: string, args: string[]) {
  return spawnSync(process.execPath, [join(source, 'scripts', script), ...args], { encoding: 'utf8', env: process.env, timeout: 20_000 })
}

test('다른 Run 의 쓰기는 메인과 요청 명령을 알리고 쓰기 없이 거절한다', () => {
  const gate = guardWrite(repo, 'worker launch', undefined)
  assert.equal(gate.code, 1)
  assert.equal(
    calls().some((a) => a[1] === 'send'),
    false,
  )
  assert.deepEqual(allLaunches(repo), [])
})

test('메인과 Run 없는 사람 셸은 통과하며 메인 조회 실패도 사람 셸은 막지 않는다', () => {
  for (const caller of ['main', null]) {
    settings({ caller })
    assert.equal(guardWrite(repo, 'board set', undefined).code, 0)
  }
  settings({ caller: null, fail: 'run-list' })
  assert.equal(guardWrite(repo, 'board set', undefined).code, 0)
})

test('등록 없는 저장소는 Orca 조회 없이 허용하고 새 기록 표지의 main 은 null 이다', () => {
  const empty = join(root, 'empty')
  mkdirSync(empty, { recursive: true })
  const gate = guardWrite(empty, 'worker launch', undefined)
  assert.equal(gate.code, 0)
  if (gate.code === 0) assert.equal(gate.stamp.main, null)
  assert.deepEqual(calls(), [])
})

test('Run 이 묶인 세션의 메인 조회 실패와 호출자 조회 실패는 쓰기를 막는다', () => {
  settings({ fail: 'run-list' })
  assert.equal(guardWrite(repo, 'board set', undefined).code, 1)
  settings({ fail: 'run-current' })
  assert.equal(guardWrite(repo, 'board set', undefined).code, 1)
})

const paneRow = (handle: string, tabId: string, leafId: string, worktreePath: string) => ({ handle, tabId, leafId, worktreePath, connected: true, agentIdentity: 'codex' })

test('핸들이 어긋나면 화면의 창 대신 이 세션의 탭과 pane 에 맞는 핸들을 안내한다', () => {
  process.env.ORCA_AGENT_PANE = 'agent-tab:agent-leaf'
  process.env.ORCA_PANE_KEY = 'screen-tab:agent-leaf'
  settings({ terminals: [paneRow('focused', 'screen-tab', 'agent-leaf', repo), paneRow('own', 'agent-tab', 'agent-leaf', repo)] })
  const caller = callerRun()
  assert.equal(caller.kind, 'unknown')
  if (caller.kind !== 'unknown') return
  assert.match(caller.error, /TERMINAL-HANDLE-MISMATCH.*pane 핸들은 own/)
  assert.doesNotMatch(caller.error, /focused|export|run-use/)
  assert.equal(
    calls().some((a) => a[1] === 'run-current'),
    false,
  )
})

test('이 세션의 pane 을 확인할 수 없으면 다른 터미널로 Run 을 옮기기 전에 사람에게 확인하도록 안내한다', () => {
  process.env.ORCA_AGENT_PANE = 'agent-tab:agent-leaf'
  process.env.ORCA_PANE_KEY = 'screen-tab:agent-leaf'
  settings({ terminals: [paneRow('focused', 'screen-tab', 'agent-leaf', repo)] })
  const caller = callerRun()
  assert.equal(caller.kind, 'unknown')
  if (caller.kind !== 'unknown') return
  assert.match(caller.error, /다른 터미널로 run-use 하지 말고 사람에게 확인/)
  assert.doesNotMatch(caller.error, /focused|export/)
  assert.equal(
    calls().some((a) => a[1] === 'run-list'),
    false,
  )
})

test('Orca 가 핸들 어긋남을 직접 반환해도 화면의 핸들을 복구 안내에 옮기지 않는다', () => {
  settings({ mismatch: true })
  const caller = callerRun()
  assert.equal(caller.kind, 'unknown')
  if (caller.kind !== 'unknown') return
  assert.match(caller.error, /사람에게 확인/)
  assert.doesNotMatch(caller.error, /focused|export/)
})

test('이 세션의 핸들이 다른 Run 의 메인이면 그 Run 과 저장소를 알리고 쓰기를 멈춘다', () => {
  const foreignRepo = join(root, 'foreign-repo')
  assert.equal(spawnSync('git', ['init', '-q', foreignRepo]).status, 0)
  process.env.ORCA_AGENT_PANE = 'agent-tab:agent-leaf'
  settings({
    terminals: [paneRow('own', 'agent-tab', 'agent-leaf', foreignRepo)],
    runs: [{ id: 'foreign-run', coordinator_handle: 'own' }],
  })
  const caller = callerRun()
  assert.equal(caller.kind, 'unknown')
  if (caller.kind !== 'unknown') return
  assert.match(caller.error, /Run foreign-run 의 코디네이터/)
  assert.ok(caller.error.includes(foreignRepo))
  assert.equal(guardWrite(repo, 'board set', undefined).code, 1)
})

test('run-current 가 시간 초과로 한 번 느려도 다시 조회해 쓰기를 통과시킨다', () => {
  process.env.ORCH_RUN_CURRENT_TIMEOUT_SEC = '1'
  settings({ caller: 'main', slowOnce: true })
  try {
    assert.equal(guardWrite(repo, 'board set', undefined).code, 0)
    assert.equal(calls().filter((call) => call[1] === 'run-current').length, 2)
  } finally {
    delete process.env.ORCH_RUN_CURRENT_TIMEOUT_SEC
  }
})

test('Orca 가 꺼져도 터미널 handle 없는 사람 셸의 쓰기는 통과한다', () => {
  delete process.env.ORCA_TERMINAL_HANDLE
  settings({ offline: true })
  assert.equal(guardWrite(repo, 'board set', undefined).code, 0)
  assert.equal(guardWrite(repo, 'board set', '복구 작업').code, 0)
  const board = join(repo, '.omc', 'board.json')
  mkdirSync(dirname(board), { recursive: true })
  writeFileSync(board, JSON.stringify({ items: [{ id: 'item', title: '일', status: 'wait', details: [], next: [] }] }))
  const done = cli('board/board-edit.ts', ['set', 'item', 'done', '--repo', repo])
  assert.equal(done.status, 0, done.stderr)
  assert.equal(JSON.parse(readFileSync(board, 'utf8')).items[0].status, 'done')
})

test('공백 이유와 다음 옵션을 이유로 준 우회는 거절한다', () => {
  for (const reason of ['', '   ', '--repo']) assert.equal(guardWrite(repo, 'board set', reason).code, 2)
  assert.deepEqual(calls(), [])
})

test('우회는 가짜 dispatch 없이 이유를 저장하고 메인 Run 에 알린다', () => {
  const gate = guardWrite(repo, 'board set', '긴급 복구')
  assert.equal(gate.code, 0)
  const dir = join(pathOf('state', repo), 'launched-workers', 'not-main')
  const files = readdirSync(dir)
  assert.equal(files.length, 1)
  const saved = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))
  const { receipt_hash, ...event } = saved
  assert.match(receipt_hash, /^[a-f0-9]{64}$/)
  assert.deepEqual({ ...event, at: null }, { repo, caller_run: 'other', main_run: 'main', command: 'board set', reason: '긴급 복구', at: null, notified: true })
  assert.ok(Number.isFinite(Date.parse(saved.at)))
  assert.deepEqual(allLaunches(repo), [])
  const sent = calls().find((a) => a[1] === 'send')!
  assert.ok(sent.includes('run:main'))
  assert.match(sent[sent.indexOf('--body') + 1], /긴급 복구/)
})

test('메인에게 알림을 보내지 못하면 기록을 남기고 쓰기는 거절한다', () => {
  settings({ fail: 'send' })
  assert.equal(guardWrite(repo, 'queue merge', '복구').code, 1)
  const dir = join(pathOf('state', repo), 'launched-workers', 'not-main')
  assert.equal(JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8')).notified, false)
})

function launch(dispatch: string, run = 'other', main?: string | null) {
  recordLaunch(repo, {
    dispatch,
    terminal: 'tw',
    worktree: repo,
    branch: dispatch,
    run,
    spec: join(repo, 'spec.md'),
    ...(main === undefined ? {} : { main_guard: { version: 1, main, caller_repo: root, target_repo: repo } }),
  })
}

test('옛 worker 와 메인 없을 때 띄운 worker 의 원래 Run 만 지시·정리할 수 있다', () => {
  launch('old')
  assert.equal(guardWrite(repo, 'worker send', undefined, { dispatch: 'old' }).code, 0)
  assert.equal(guardWrite(repo, 'cleanup worktree', undefined, { worktree: repo }).code, 0)
  launch('bootstrap', 'other', null)
  assert.equal(guardWrite(repo, 'worker send', undefined, { dispatch: 'bootstrap' }).code, 0)
  launch('someone', 'someone')
  assert.equal(guardWrite(repo, 'worker send', undefined, { dispatch: 'someone' }).code, 1)
  launch('new', 'other', 'main')
  assert.equal(guardWrite(repo, 'worker send', undefined, { dispatch: 'new' }).code, 1)
})

test('worker 예외는 보드 쓰기와 새 worker 생성 권한이 되지 않는다', () => {
  launch('old')
  assert.equal(guardWrite(repo, 'board set', undefined).code, 1)
  assert.equal(guardWrite(repo, 'worker launch', undefined).code, 1)
  const gate = guardWrite(repo, 'cleanup sweep', undefined, { sweepRun: 'other' })
  assert.equal(gate.code, 0)
  if (gate.code === 0) assert.deepEqual([...gate.worktrees!], [repo])
  assert.equal(guardWrite(repo, 'cleanup sweep', undefined, { sweepRun: 'main' }).code, 1)
  const implicit = guardWrite(repo, 'cleanup sweep', undefined, { sweepRun: undefined })
  assert.equal(implicit.code, 0)
  if (implicit.code === 0) assert.equal(implicit.ownerRun, 'other')
})

test('PR 예외는 지정한 모든 PR 의 브랜치가 원래 Run worker 여야 한다', () => {
  launch('owned')
  // PR 1 은 원래 Run worker 의 브랜치, PR 2 는 남의 브랜치다
  const memory = new MemoryGitHub({ prs: { 1: { headRefName: 'owned' }, 2: { headRefName: 'foreign' } } })
  withGitHub(memory, () => {
    assert.equal(guardWrite(repo, 'queue merge', undefined, { prs: [1] }).code, 0)
    assert.equal(guardWrite(repo, 'queue merge', undefined, { prs: [1, 2] }).code, 1)
  })
  assert.deepEqual(
    memory.calls.map((c) => [c.method, c.args[0], c.args[1]]),
    [
      ['pulls.viewJson', '1', 'headRefName'],
      ['pulls.viewJson', '1', 'headRefName'],
      ['pulls.viewJson', '2', 'headRefName'],
    ],
  )
})

test('실제 보드 명령은 --run 사칭 대신 실제 호출 Run 을 보고 읽기는 통과한다', () => {
  const denied = cli('board/board-edit.ts', ['set', 'item', 'doing', '--repo', repo])
  assert.equal(denied.status, 1, denied.stderr)
  assert.match(denied.stderr, /NOT-MAIN main=main caller=other/)
  assert.match(denied.stderr, /orch request send --to/)
  const request = cli('request/orch-request.ts', ['accept', '--id', 'R1', '--run', 'main', '--repo', repo])
  assert.equal(request.status, 1, request.stderr)
  assert.match(request.stderr, /caller=other/)
  const read = cli('board/board-edit.ts', ['list', '--repo', repo])
  assert.doesNotMatch(read.stderr, /NOT-MAIN/)
  assert.equal(
    calls().some((a) => a[1] === 'send'),
    false,
  )
})

test('직접 스크립트의 빈 우회·이유 없는 우회와 help 는 사용법 경계를 지킨다', () => {
  for (const args of [['--not-main'], ['--not-main='], ['--not-main', '   ']]) {
    assert.equal(cli('board/board-edit.ts', ['set', 'item', 'doing', '--repo', repo, ...args]).status, 2)
  }
  const help = cli('board/board-edit.ts', ['--help'])
  assert.equal(help.status, 0)
  assert.doesNotMatch(help.stderr, /NOT-MAIN/)
})

test('worker·큐·정리·보드 쓰기의 실제 진입점은 부수 효과 전에 거절한다', () => {
  const spec = join(repo, 'spec.md')
  writeFileSync(spec, '# 테스트\n브랜치: `feat/test`\n허락: 고치기\n')
  const cases: [string, string[]][] = [
    ['worker/launch-worker.ts', ['--repo', repo, '--name', 'test', '--spec', spec]],
    ['worker/make-worktree.ts', ['--repo', repo, '--name', 'test', '--spec', spec]],
    ['worker/send-to-worker.ts', ['--dispatch', 'old', '--body', '지시']],
    ['worker/continue-worker.ts', ['--repo', repo, '--dispatch', 'old']],
    ['worker/resume-worker.ts', ['--repo', repo, '--dispatch', 'old']],
    ['worker/adopt-sessions.ts', ['--repo', repo, '--apply', 'tw', '--run', 'other']],
    ['queue/merge-with-finish.ts', ['--repo', repo, '123']],
    ['queue/merge_queue.ts', ['--repo', repo, '123']],
    ['queue/queue-stop.ts', ['--repo', repo]],
    ['queue/finish-pr.ts', ['--repo', repo, '123']],
    ['queue/notify-conflicts.ts', ['--repo', repo]],
    ['queue/reserve-migration.ts', ['--repo', repo, '--prune']],
    ['cleanup/cleanup-sweep.ts', ['--repo', repo, '--apply']],
    ['cleanup/remove-worktree.ts', [repo]],
    ['cleanup/handoff-cleanup.ts', ['--repo', repo, '--apply']],
    ['board/board-sync.ts', ['--repo', repo]],
    ['board/board-follow.ts', ['--repo', repo]],
    ['board/board-edit.ts', ['ignore', 'item', '5', '--repo', repo]],
    ['board/board-release.ts', ['--repo', repo, '--pr', '123']],
    ['board/board-approval.ts', ['add', 'id', '--repo', repo]],
  ]
  for (const [script, args] of cases) {
    const done = cli(script, args)
    assert.equal(done.status, 1, `${script}\n${done.stderr}\n${done.stdout}`)
    assert.match(done.stderr, /NOT-MAIN main=main caller=other/, script)
  }
  assert.equal(
    calls().some((a) => ['send', 'worker-start', 'reply', 'close', 'release'].includes(a[1])),
    false,
  )
  assert.deepEqual(allLaunches(repo), [])
})

test('새 CLI 와 옛 CLI 이름도 같은 스크립트에서 거절한다', () => {
  const entry = join(source, 'bin', 'orch.ts')
  for (const args of [
    ['board', 'set'],
    ['board-edit', 'set'],
  ]) {
    const done = spawnSync(process.execPath, [entry, ...args, 'id', 'doing', '--repo', repo], {
      encoding: 'utf8',
      env: { ...process.env, ORCH_SCRIPTS_DIR: join(source, 'scripts') },
      timeout: 20_000,
    })
    assert.equal(done.status, 1, done.stderr)
    assert.match(done.stderr, /NOT-MAIN main=main caller=other/)
  }
})

test('doctor 는 Run 옵션 없이 비메인 등록과 옛·다른 저장소 worker 의 경로를 알린다', () => {
  launch('old')
  launch('cross', 'main', null)
  const lines = mainDoctorLines(repo).join('\n')
  assert.match(lines, /NON-MAIN-RUN other main=main/)
  assert.match(lines, /FOREIGN-WORKER old run=other/)
  assert.match(lines, /FOREIGN-WORKER cross run=main/)
  assert.ok(lines.includes(`worktree=${repo} spec=${join(repo, 'spec.md')}`))
  forgetLaunch(repo, 'old')
  assert.doesNotMatch(mainDoctorLines(repo).join('\n'), /FOREIGN-WORKER old /)
  settings({ fail: 'run-list' })
  assert.match(mainDoctorLines(repo).join('\n'), /SKIP-MAIN/)
})

test('명시한 repo 보다 실제 dispatch 대상과 명시·설정 보드의 소유 저장소를 검사한다', () => {
  const other = join(root, 'other-repo')
  mkdirSync(other, { recursive: true })
  assert.equal(spawnSync('git', ['init', '-q', other]).status, 0)
  launch('old', 'main', 'main')
  for (const script of ['worker/resume-worker.ts', 'worker/continue-worker.ts']) {
    const done = cli(script, ['--repo', other, '--dispatch', 'old'])
    assert.equal(done.status, 1, done.stderr + done.stdout)
    assert.match(done.stderr, /NOT-MAIN main=main caller=other/)
  }
  const board = join(repo, '.omc', 'board.json')
  const explicit = cli('board/board-edit.ts', ['set', 'id', 'doing', '--repo', other, '--board', board])
  assert.equal(explicit.status, 1)
  assert.match(explicit.stderr, /NOT-MAIN main=main/)
  mkdirSync(join(other, '.orch'), { recursive: true })
  writeFileSync(join(other, '.orch', 'config.json'), JSON.stringify({ finish: { board } }))
  const configured = cli('board/board-edit.ts', ['set', 'id', 'doing', '--repo', other])
  assert.equal(configured.status, 1)
  assert.match(configured.stderr, /NOT-MAIN main=main/)
})

test('worker-show 의 첫 조회가 실패하면 repo 로 대신하지 않고 재개를 거절한다', () => {
  settings({ showFailOnce: true })
  const done = cli('worker/resume-worker.ts', ['--repo', root, '--dispatch', 'old'])
  assert.equal(done.status, 1)
  assert.match(done.stderr, /MAIN-TARGET-UNKNOWN/)
  assert.equal(calls().filter((a) => a[1] === 'worker-show').length, 1)
  assert.equal(
    calls().some((a) => ['worker-start', 'create', 'close'].includes(a[1])),
    false,
  )
})

test('깨진 최신 main_guard 표지가 같은 워크트리의 옛 소유 예외를 되살리지 않는다', () => {
  launch('old')
  const file = join(pathOf('state', repo), 'launched-workers', 'newer.json')
  writeFileSync(file, JSON.stringify({ dispatch: 'newer', worktree: repo, run: 'other', main_guard: { version: 1 } }))
  assert.equal(readLaunch(repo, 'newer')?.invalid_main_guard, true)
  assert.equal(guardWrite(repo, 'cleanup worktree', undefined, { worktree: repo }).code, 1)
  assert.equal(guardWrite(repo, 'worker send', undefined, { dispatch: 'newer' }).code, 1)
})

test('띄우기 기록의 표지와 우회 이유는 다시 읽어도 보존된다', () => {
  const stamp = { version: 1 as const, main: 'main', caller_repo: root, target_repo: repo }
  recordLaunch(repo, { dispatch: 'd', run: 'other', terminal: null, worktree: repo, main_guard: stamp, not_main: '승인받은 복구' })
  assert.deepEqual(readLaunch(repo, 'd')?.main_guard, stamp)
  assert.equal(readLaunch(repo, 'd')?.not_main, '승인받은 복구')
})

test('루프 밖에서 만든 표시는 등록된 메인이나 다른 Run 도 신뢰하지 않는다', () => {
  settings({ offline: true })
  for (const marker of [
    { repo: root, run: 'main' },
    { repo, run: 'missing' },
    { repo, run: 'other' },
    { repo, run: 'main', pid: process.pid, identity: 'forged orch-loop' },
  ]) {
    process.env.ORCH_LOOP_CALLER = JSON.stringify(marker)
    assert.equal(guardWrite(repo, 'board set', undefined).code, 1)
  }
})

test('머지 명령의 자식 체인은 바깥 우회 기록과 알림을 한 번만 남긴다', () => {
  const script = join(root, 'override-chain.ts')
  const module = new URL('./main-guard.ts', import.meta.url).href
  writeFileSync(
    script,
    `import { appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { guardWrite } from ${JSON.stringify(module)}
const n = Number(process.argv[2] ?? '0')
const commands = ['queue merge', 'queue finish', 'cleanup sweep', 'cleanup worktree']
const result = guardWrite(${JSON.stringify(repo)}, commands[n], n === 0 ? '긴급 복구' : undefined)
appendFileSync(${JSON.stringify(join(root, 'override-chain-results.jsonl'))}, JSON.stringify({ command: commands[n], code: result.code }) + '\\n')
if (result.code) process.exitCode = result.code
else if (n + 1 < commands.length) process.exitCode = spawnSync(process.execPath, [process.argv[1], String(n + 1)], { stdio: 'inherit', env: process.env }).status ?? 1
`,
  )
  const done = spawnSync(process.execPath, [script], { env: process.env, encoding: 'utf8', timeout: 20_000 })
  assert.equal(done.status, 0, done.stdout + done.stderr)
  const dir = join(pathOf('state', repo), 'launched-workers', 'not-main')
  assert.equal(readdirSync(dir).length, 1)
  assert.equal(calls().filter((args) => args[1] === 'send').length, 1)
  const results = readFileSync(join(root, 'override-chain-results.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    results.map((row) => row.code),
    [0, 0, 0, 0],
  )
})

test('자식 우회는 비밀값과 같은 저장소·이유·명령 체인이 맞아야 한다', () => {
  const dir = join(pathOf('state', repo), 'launched-workers', 'not-main')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'receipt.json')
  const token = 'a'.repeat(64)
  const marker = { file, token, command: 'queue finish', pid: process.pid + 1 }
  const row = { repo, main_run: 'main', caller_run: 'other', reason: '복구', notified: true, receipt_hash: overrideHash(token), at: new Date().toISOString() }
  const read = (target = repo, command = 'cleanup sweep', reason: unknown = undefined) => {
    process.env.ORCH_MAIN_GUARD_RECEIPT = JSON.stringify(marker)
    return inheritOverride(target, command, reason)
  }
  writeFileSync(file, JSON.stringify(row))
  assert.deepEqual(read(), { main: 'main', reason: '복구' })
  assert.equal(read(root), null)
  assert.equal(read(repo, 'board set'), null)
  assert.equal(read(repo, 'cleanup sweep', '다른 이유'), null)
  for (const changed of [{ notified: false }, { receipt_hash: overrideHash('b'.repeat(64)) }]) {
    writeFileSync(file, JSON.stringify({ ...row, ...changed }))
    assert.equal(read(), null)
  }
  writeFileSync(file, JSON.stringify({ ...row, at: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() }))
  assert.deepEqual(read(), { main: 'main', reason: '복구' }) // 긴 CI·배포 대기 뒤에도 같은 체인은 이어진다.
  for (const forged of [
    { file, pid: process.pid + 1 },
    { ...marker, token: 'b'.repeat(64) },
    { ...marker, pid: process.pid },
  ]) {
    process.env.ORCH_MAIN_GUARD_RECEIPT = JSON.stringify(forged)
    assert.equal(inheritOverride(repo, 'cleanup sweep', undefined), null)
  }
})

test('자식 프로세스 대신 함수로 부르는 경계 안에서는 같은 프로세스가 남긴 영수증도 승계한다', () => {
  const dir = join(pathOf('state', repo), 'launched-workers', 'not-main')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'receipt-inproc.json')
  const token = 'c'.repeat(64)
  writeFileSync(file, JSON.stringify({ repo, main_run: 'main', caller_run: 'other', reason: '이어 보내기', notified: true, receipt_hash: overrideHash(token), at: new Date().toISOString() }))
  const marker = (command: string, value = token) => JSON.stringify({ file, token: value, command, pid: process.pid })
  // worker continue 가 같은 프로세스에서 sendToWorker 를 부르면 worker send 가 그 우회를 다시 기록하고 알리지 않는다
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker('worker continue')
  assert.equal(inheritOverride(repo, 'worker send', undefined), null)
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker('worker continue')
  assert.deepEqual(
    withInProcessChild(() => inheritOverride(repo, 'worker send', undefined)),
    { main: 'main', reason: '이어 보내기' },
  )
  // 경계 안이어도 토큰과 명령 전이는 그대로 확인한다
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker('worker continue', 'd'.repeat(64))
  assert.equal(
    withInProcessChild(() => inheritOverride(repo, 'worker send', undefined)),
    null,
  )
  process.env.ORCH_MAIN_GUARD_RECEIPT = marker('queue run')
  assert.equal(
    withInProcessChild(() => inheritOverride(repo, 'worker send', undefined)),
    null,
  )
})

test('이미 허용된 호출의 이유는 우회 기록과 알림을 만들지 않는다', () => {
  for (const caller of ['main', null]) {
    settings({ caller })
    const result = guardWrite(repo, 'board set', '복구')
    assert.equal(result.code, 0)
    if (result.code === 0) assert.equal(result.reason, undefined)
  }
  settings({ offline: true })
  const empty = join(root, 'allowed-empty')
  mkdirSync(empty, { recursive: true })
  assert.equal(guardWrite(empty, 'board set', '복구').code, 0)
  assert.equal(existsSync(join(pathOf('state', repo), 'launched-workers', 'not-main')), false)
  assert.equal(existsSync(join(pathOf('state', empty), 'launched-workers', 'not-main')), false)
  assert.equal(
    calls().some((args) => args[1] === 'send'),
    false,
  )
})

// 보드를 다른 저장소(shared)에 두고, 루프 밖과 루프 한 틱 안에서 board-sync 를 한 번씩 부른다.
// board-sync 자식은 github-memory-main.ts 로 띄워 GitHub 를 prs 의 메모리 모델이 답한다. 포트 호출은 루프 안 호출의 것이 남는다
function sharedBoardSync(items: unknown[], prs: Record<string, PrFacts> = {}) {
  const shared = join(root, `shared-board-${counter++}`)
  mkdirSync(join(shared, '.omc'), { recursive: true })
  assert.equal(spawnSync('git', ['init', '-q', shared]).status, 0)
  registerRun(shared, 'other', null, false, 'to', '2026-11-17T00:00:00Z')
  const board = join(shared, '.omc', 'board.json')
  writeFileSync(board, JSON.stringify({ items }))
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ finish: { board } }))
  settings({ caller: 'main' })
  const loopModule = new URL('./loop.ts', import.meta.url).href
  const contextModule = new URL('./main-guard-context.ts', import.meta.url).href
  const script = join(root, `fake-orch-loop-${counter++}.ts`)
  writeFileSync(
    script,
    `import { spawnSync } from 'node:child_process'
import { writeLoop } from ${JSON.stringify(loopModule)}
import { withLoopCaller } from ${JSON.stringify(contextModule)}
const repo = ${JSON.stringify(repo)}
const now = new Date().toISOString()
writeLoop(repo, { pid: process.pid, run: 'main', repo, tick_sec: 60, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} })
const child = () => spawnSync(process.execPath, [${JSON.stringify(memoryMain)}, ${JSON.stringify(join(source, 'scripts', 'board', 'board-sync.ts'))}, '--repo', repo], { encoding: 'utf8', env: process.env, timeout: 20_000 })
const outside = child()
const inside = await withLoopCaller(repo, 'main', async () => child())
process.stdout.write(JSON.stringify({ outside: [outside.status, outside.stderr], inside: [inside.status, inside.stderr] }))
`,
  )
  const spec = join(root, `memory-${counter++}.json`)
  const portCalls = join(root, `memory-calls-${counter++}`)
  const ghCalls = join(root, `gh-calls-${counter++}`)
  writeMemorySpec(spec, { state: { prs } })
  const done = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, GITHUB_MEMORY: spec, GITHUB_MEMORY_CALLS: portCalls, FAKE_GH_CALLS: ghCalls }, timeout: 60_000 })
  assert.equal(done.status, 0, done.stderr)
  // 포트를 거치지 않은 gh 호출이 없어야 한다
  assert.equal(existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8') : '', '')
  const portLines = existsSync(portCalls) ? readFileSync(portCalls, 'utf8').split('\n').filter(Boolean) : []
  return { ...(JSON.parse(done.stdout) as { outside: [number, string]; inside: [number, string] }), portLines }
}

// 2026-11-18 오탐: 보드를 나눠 쓰는 저장소의 루프가 보드 저장소의 메인과 Run 이 달라 board sync 가 틱마다 NOT-MAIN 이었다
test('루프 한 틱의 보드 동기화는 보드 파일이 다른 저장소에 있어도 루프 저장소의 메인으로 본다', () => {
  const { outside, inside } = sharedBoardSync([])
  assert.equal(outside[0], 1, '루프 밖 호출은 보드 저장소의 메인 기준 그대로 거절한다')
  assert.match(outside[1], /NOT-MAIN main=other caller=main/)
  assert.equal(inside[0], 0, inside[1])
})

test('나눠 쓰는 보드에서 루프는 이 저장소가 띄운 worker 의 항목만 PR 상태를 조회한다', () => {
  // 항목의 PR 번호는 루프 저장소 기준으로 조회한다. 남의 항목 번호가 이 저장소 PR 과 겹치면 done 으로 잘못 닫을 수 있다
  recordHistory(repo, { dispatch: 'dmine', terminal: 'tw', worktree: join(repo, 'wt-mine'), run: 'main', at: '2026-11-17T00:00:00Z', title: null, row: null, retry_of: null })
  const row = (dispatch: string) => ({ role: 'impl', worktree: `wt-${dispatch}`, dispatch, status: 'working' })
  const { inside, portLines } = sharedBoardSync(
    [
      { id: 'mine', title: '내 일', status: 'doing', pr: '5', workers: [row('dmine')] },
      { id: 'theirs', title: '남의 일', status: 'doing', pr: '7', workers: [row('dtheirs')] },
    ],
    { 5: { state: 'OPEN', isDraft: false }, 7: { state: 'OPEN', isDraft: false } },
  )
  assert.equal(inside[0], 0, inside[1])
  const viewed = portLines
    .map((line) => line.split(' '))
    .filter((parts) => parts[0] === 'pulls.viewJson')
    .map((parts) => parts[1])
  assert.ok(viewed.includes('5'), JSON.stringify(viewed))
  assert.ok(!viewed.includes('7'), JSON.stringify(viewed))
})
