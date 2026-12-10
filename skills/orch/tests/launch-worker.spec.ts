// launch-worker.ts 를 가짜 orca 와 가짜 make-worktree 로 본다. Orca 에는 닿지 않는다.
// before-launch 와 worker-launched 핸들러는 임시 저장소의 .orch/hooks/ 에 둔다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { linkBin } from '../../../modules/testkit/fake-bin.ts'
import { launchHistory, recordHistory } from '../scripts/lib/launch-history.ts'
import { launchWaits } from '../scripts/lib/launch-queue.ts'
import { readLaunch, recordLaunch } from '../scripts/lib/launched.ts'
import { claudeProjectName } from '../scripts/lib/session-tokens.ts'
import { selectionsOf } from '../scripts/lib/spec.ts'
import { boardFindings, grokRules, itemFinishRunning, lintLaunchLines, transitionFindings } from '../scripts/worker/launch-worker.ts'
import { claudeProfile, codexUsage, CREATOR } from './fixtures/usage-limits.ts'
import { prReadyCases } from './fixtures/pr-ready-cases.ts'
import { workerPathWithOrch } from './fixtures/worker-orch.ts'
import { scriptServer } from './fixtures/script-server.ts'
import { FAKE_CODEX_HOOKS_BODY } from './fixtures/fake-codex-hooks.ts'
import { GIT_ISOLATION } from '../../../modules/testkit/git.ts'
import { claimMarker, ME, PEER } from './claims-fake-gh.ts'
import { boardItems, creates, issueFixture, patchGh, type IssueFixture } from './issues-fixture.ts'

const SCRIPT = fileURLToPath(new URL('../scripts/worker/launch-worker.ts', import.meta.url))
const FUNCTION_RUNNER = fileURLToPath(new URL('./fixtures/launch-worker-run.ts', import.meta.url))
// FUNCTION_RUNNER 호출은 파일마다 하나 띄운 서버에서 돈다. 진입점 계약(셸, 인자 오류, 종료 코드)은 SCRIPT 를 실제로 띄우는 테스트가 본다
const server = scriptServer(FUNCTION_RUNNER)

// 상태 파일로 움직이는 가짜 orca. 받은 인자를 한 줄씩 기록한다. 확장자가 없어 타입 문법 없이 쓴다.
// macOS 에서 파이프로 가는 process.stdout 쓰기는 비동기라 process.exit 가 출력을 자를 수 있어 writeSync 로 쓴다.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const file = process.env.FAKE_STATE
const state = JSON.parse(fs.readFileSync(file, 'utf8'))
const args = process.argv.slice(2).filter((a) => a !== '--json' && a !== '--full')
fs.appendFileSync(process.env.FAKE_LOG, 'orca ' + args.join(' ') + '\\n')
// --full 없이 부른 orchestration 명령은 따로 적는다. Orca 1.4.246 의 줄인 보기는 판정에 쓰는 키를 뺀다
if (args[0] === 'orchestration' && !process.argv.includes('--full')) fs.appendFileSync(process.env.FAKE_LOG + '.concise', args.join(' ') + '\\n')
function out(result, code = 0) {
  fs.writeFileSync(file, JSON.stringify(state))
  fs.writeSync(1, JSON.stringify({ ok: code === 0, result }) + '\\n')
  process.exit(code)
}
function opt(name) {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : null
}
const is = (a, b) => args[0] === a && args[1] === b
if (state.fail) {
  fs.writeSync(1, 'boom\\n')
  process.exit(1)
}
const joined = args.filter((a) => a.startsWith('--') && a.includes(' '))
if (joined.length) {
  fs.writeSync(1, 'Unknown flag ' + joined[0] + '\\n')
  process.exit(1)
}
if (state.main_guard && is('orchestration', 'run-list')) out({ runs: [{ id: 'main', coordinator_handle: 'tm' }] })
if (is('orchestration', 'run-list')) out({ runs: state.capacity_runs || [] })
if (state.main_guard && is('orchestration', 'run-current')) out({ run: { id: 'other' } })
if (state.main_guard && is('orchestration', 'send')) out({ message: { id: 'notice' } })
if (is('account', 'list')) {
  const provider = opt('--agent')
  const scheduled = state.account_schedule?.[provider]
  if (scheduled?.length) out(scheduled.shift())
  if (state.accounts?.[provider]) out(state.accounts[provider])
  out({}, 1)
}
if (is('worktree', 'list')) {
  const lists = state.worktree_lists
  const paths = lists && lists.length ? lists.shift() : (process.env.FAKE_WT_DEFAULT || '').split(':').filter(Boolean)
  out({ worktrees: paths.map((p) => ({ path: p })) })
}
// repo_missing 은 등록되지 않은 저장소에 실제 Orca 가 주는 봉투, repo_show_fails 는 Orca 를 읽지 못한 경우다
if (is('repo', 'show') && (state.repo_missing || state.repo_show_fails)) {
  fs.writeSync(1, JSON.stringify(state.repo_missing ? { ok: false, error: { code: 'repo_not_found', message: 'repo_not_found' } } : { ok: false, error: { code: 'runtime_unavailable' } }) + '\\n')
  process.exit(1)
}
if (is('repo', 'show')) out({ repo: { externalWorktreeVisibility: state.visibility || 'hide' } })
if (is('terminal', 'list')) out({ terminals: state.terminals || [] })
if (is('terminal', 'create')) out(state.create_fails ? { error: 'remote unreachable' } : { terminal: { handle: 'term_probe' } }, state.create_fails ? 1 : 0)
if (is('terminal', 'read') && state.read_delay && args.includes('term_probe')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.read_delay * 1000)
if (is('terminal', 'read') && state.screen) out({ terminal: { tail: state.screen } })
if (is('terminal', 'close')) out({}, state.close_fails ? 1 : 0)
if (is('orchestration', 'worker-start')) {
  if (state.start_errors && state.start_errors.length) out({ error: state.start_errors.shift() }, 1)
  if (state.start_error_obj) {
    fs.writeSync(1, JSON.stringify({ ok: false, error: state.start_error_obj }) + '\\n')
    process.exit(1)
  }
  if (state.start_fails) out({ failedStage: 'agent_readiness' }, 1)
  // dispatch 와 Task 까지 만든 뒤 실패한 시작의 receipt(Orca 의 실패 receipt 꼴)
  if (state.start_fail_receipt) out(state.start_fail_receipt, 1)
  const id = state.next_ids.shift()
  if (state.remove_spec) fs.unlinkSync(state.remove_spec)
  out({ dispatch: { id, taskId: 'task_1' }, launch: { effective: state.effective || {} } })
}
if (is('orchestration', 'worker-show')) {
  const d = state.dispatches[opt('--dispatch')]
  // worker 가 워크트리에 파일을 만든 것처럼 한다(일하는 흔적)
  if (state.touch) fs.writeFileSync(state.touch, 'x')
  // 줄인 보기처럼 단계를 맨 위 stage 에 둔다
  if ('flat' in d) out({ dispatchId: opt('--dispatch'), stage: d.flat })
  const stages = d.stages || []
  const stage = stages.length > 1 ? stages.shift() : stages[0] || 'input_accepted'
  out({ dispatch: d.dispatch, worker: Object.assign({}, d.worker || {}, { stage }), terminalResource: d.terminalResource || {} })
}
if (is('orchestration', 'worker-abandon')) out({})
if (is('orchestration', 'worker-list')) out({ workers: state.workers || [], scope: { source: opt('--run') ? 'flag' : 'all' } })
if (is('orchestration', 'task-list')) out({ tasks: state.tasks || [], scope: { source: 'all' } })
process.exit(3)
`

// CI 에는 git 작성자 설정이 없고, 로컬의 전역 설정은 결과를 바꿀 수 있어 고정한다.
const GIT_ENV: Record<string, string> = {
  ...GIT_ISOLATION,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}

let binDir: string
let tmp: string
let spec: string
let worktree: string
let log: string
let stateFile: string
let env: NodeJS.ProcessEnv

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), 'launch-worker-bin-')))
  linkBin(binDir, 'orca', FAKE_ORCA.replace(/^#![^\n]*\n/, ''))
  writeFileSync(join(binDir, 'spec-lint-ok.sh'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(binDir, 'spec-lint-ok.sh'), 0o755)
})
after(() => rmSync(binDir, { recursive: true, force: true }))

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'launch-worker-')))
  stateFile = join(tmp, 'state.json')
  log = join(tmp, 'log.txt')
  spec = join(tmp, 'spec.md')
  writeFileSync(spec, '# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n')
  worktree = join(tmp, 'wt')
  mkdirSync(worktree)
  const make = join(tmp, 'make-worktree.sh')
  writeFileSync(make, `echo "make $*" >> "$FAKE_LOG"; mkdir -p ${tmp}/new; echo ${tmp}/new\n`)
  env = {
    ...process.env,
    ...GIT_ENV,
    HOME: worktree,
    // 가짜 orca 의 #! 줄과 launch-worker 가 부르는 spec-line 이 이 테스트의 node 를 쓰게 한다
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    NODE_BIN: process.execPath,
    // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
    GIT_CEILING_DIRECTORIES: tmp,
    ORCA: join(binDir, 'orca'),
    // 실제 codex 의 모델 목록에 기대지 않게 없는 실행 파일로 고정한다(검사 불능이라 경고만 나온다)
    CODEX_BIN: join(tmp, 'no-codex'),
    // Orca 계정 조회(orca account list)를 부르지 않고 셸의 codex 환경을 쓴다. 계정 홈 판정은 lib-model-generation.spec.ts 가 본다
    ORCH_WORKER_CODEX_HOME: '',
    // 직접 고른 옛 세대 판정이 이 기계의 모델 감지 기록을 읽지 않게 한다
    ORCH_MACHINE_DIR: join(tmp, 'machine'),
    ORCH_MACHINE_CONFIG: join(tmp, 'machine.json'),
    ORCH_CAPACITY_FORCE: 'open',
    FAKE_STATE: stateFile,
    FAKE_LOG: log,
    MAKE_WORKTREE: make,
    // 기본 spec-lint 는 막을 발견이 없는 가짜다. 막는 경우는 「spec-lint 검사」 에서 따로 본다
    SPEC_LINT: join(binDir, 'spec-lint-ok.sh'),
    // 실제 Orca 프로필에 기대지 않게 없는 폴더로 고정한다(Orca 없음이라 프로필 판정을 건너뛴다). 판정은 「claude 프로필 준비 판정」 에서 본다
    ORCA_CLAUDE_PROFILES: join(tmp, 'no-profiles'),
    // 실제 Grok 명령과 결제 API 를 부르지 않도록 실행 파일과 인증 경로를 격리한다
    GROK_BIN: join(tmp, 'no-grok'),
    GROK_HOME: join(tmp, 'no-grok-home'),
    // 이 기계의 셸 설정에 기대지 않게 worker 셸의 PATH 를 고정한다. 판정은 「worker 셸의 orch 판정」 에서 본다
    ORCH_WORKER_PATH: workerPathWithOrch(tmp),
    LAUNCH_POLL: '0',
    // 실제 Claude 세션 기록을 기다리지 않는다. 계열 이름으로 띄운 뒤의 모델 ID 읽기는 「모델 세대」 에서 본다
    LAUNCH_MODEL_WAIT: '0',
    LAUNCH_WT_POLL: '0',
    LAUNCH_WT_WAIT: '3',
    FAKE_WT_DEFAULT: `${worktree}:${tmp}/new:${tmp}/hookwt`,
  }
  delete env.ORCH_DIR
})

afterEach(() => {
  // 모든 테스트에서 orchestration 명령은 --full 로 불려야 한다(lib/orca.ts 의 withFull)
  const concise = `${log}.concise`
  const leaked = existsSync(concise) ? readFileSync(concise, 'utf8') : ''
  rmSync(tmp, { recursive: true, force: true })
  assert.equal(leaked, '', '--full 없이 부른 orchestration 명령')
})

function state(values: Record<string, unknown>): void {
  writeFileSync(stateFile, JSON.stringify(values))
}

function lines(prefix: string): string[] {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith(prefix))
}

function resetLog(): void {
  if (existsSync(log)) unlinkSync(log)
}

function shown(...stages: string[]): Record<string, unknown> {
  return { dispatch: { id: 'x', status: 'dispatched' }, stages }
}

type Launch = { code: number | null; stdout: string; stderr: string }

// 지시서의 worker 선택 줄과 맞춰 넘기는 WORKER_ARGS. 선택 줄 대조 밖의 테스트가 쓴다
const CLAUDE = ['--agent', 'claude', '--model', 'm']
const CODEX = ['--agent', 'codex', '--model', 'm']

// 지시서에 worker 선택 줄이 없으면 WORKER_ARGS 의 --agent, --model 로 채운다. 선택 줄을 보는 테스트는 fill 을 끈다
function fillSelection(args: string[]): void {
  if (!existsSync(spec)) return
  const text = readFileSync(spec, 'utf8')
  if (selectionsOf(text).length) return
  const passthru = args.slice(args.indexOf('--') + 1)
  const value = (name: string) => (passthru.includes(name) ? passthru[passthru.indexOf(name) + 1] : null)
  const agent = value('--agent') ?? (value('--terminal') ? 'codex' : null)
  const model = value('--model') ?? (value('--terminal') ? 'm' : null)
  if (!args.includes('--') || !agent || !model) return
  writeFileSync(spec, `${text}\nworker 선택: \`${agent}\` \`${model}\` effort \`${value('--effort') ?? '기본'}\`. 행: impl-planned. 이유: 테스트. 후보 밖: 실행 경로 테스트용 가짜 모델.\n`)
}

function launch(args: string[], shell = 'bash', fill = true, script = FUNCTION_RUNNER): Launch {
  if (fill) fillSelection(args)
  // 이 테스트의 호출은 각각 별도 띄우기다. 연속 시작의 제한은 머신 부하 테스트에서 본다
  rmSync(join(env.ORCH_MACHINE_DIR!, 'worker-launch'), { recursive: true, force: true })
  if (script === FUNCTION_RUNNER && shell === 'bash') {
    const r = server.call(['--spec', spec, ...args], { env, cwd: process.cwd() })
    return { code: r.code, stdout: r.stdout, stderr: r.stderr }
  }
  const done = spawnSync(shell, ['-c', 'exec "$NODE_BIN" --disable-warning=ExperimentalWarning "$@"', 'launch', script, '--spec', spec, ...args], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { code: done.status, stdout: done.stdout, stderr: done.stderr }
}

function hasShell(shell: string): boolean {
  return spawnSync(shell, ['-c', 'true']).status === 0
}

function both(r: Launch): string {
  return r.stdout + r.stderr
}

describe('거부와 사용법', () => {
  test('허락 줄이 없는 지시서는 worker-start 전에 거부한다', () => {
    writeFileSync(spec, '# 일\n')
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /허락:/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('기존 워크트리에 남은 터미널이 있으면 목록과 함께 거부한다', () => {
    state({
      next_ids: ['ctx_1'],
      terminals: [
        { handle: 'term_old', title: 'claude 앞 세션', worktreePath: worktree },
        { handle: 'term_other', worktreePath: '/elsewhere' },
      ],
    })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /터미널이 남아 있다/)
    assert.match(r.stdout, /term_old claude 앞 세션/)
    assert.doesNotMatch(r.stdout, /term_other/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('기존 워크트리에 커밋 안 된 변경이 있으면 목록과 함께 거부하고 --dirty-ack 이면 이유를 남기고 띄운다', () => {
    spawnSync('git', ['init', '-q', worktree], { env })
    writeFileSync(join(worktree, 'kept.txt'), 'a\n')
    spawnSync('git', ['-C', worktree, 'add', 'kept.txt'], { env })
    spawnSync('git', ['-C', worktree, 'commit', '-q', '-m', 'init'], { env })
    writeFileSync(join(worktree, 'kept.txt'), 'b\n')
    mkdirSync(join(worktree, 'other'))
    writeFileSync(join(worktree, 'other', 'revert.ts'), 'x\n')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /거부: 이 워크트리에 커밋 안 된 변경이 2개 있다/)
    assert.match(r.stdout, /^ M kept\.txt$/m)
    assert.match(r.stdout, /^\?\? other\/revert\.ts$/m)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    const acked = launch(['--worktree', worktree, '--dirty-ack', '끊긴 worker 의 변경을 이어받는다', '--', ...CLAUDE])
    assert.equal(acked.code, 0, both(acked))
    assert.match(acked.stdout, /^dirty-ack: 끊긴 worker 의 변경을 이어받는다$/m)
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('커밋 안 된 변경 검사는 launch 가 복사한 설정 파일과 --terminal 이어 쓰기를 보지 않는다', () => {
    spawnSync('git', ['init', '-q', worktree], { env })
    spawnSync('git', ['-C', worktree, 'commit', '-q', '--allow-empty', '-m', 'init'], { env })
    mkdirSync(join(worktree, '.claude'))
    writeFileSync(join(worktree, '.claude', 'settings.local.json'), '{}\n')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    writeFileSync(join(worktree, 'wip.txt'), 'x\n')
    state({ next_ids: ['ctx_2'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_2: shown('input_accepted') } })
    const reused = launch(['--worktree', worktree, '--', '--terminal', 'term_old'])
    assert.equal(reused.code, 0, both(reused))
    assert.doesNotMatch(both(reused), /커밋 안 된 변경/)
  })

  test('--dirty-ack 에 빈 이유를 주면 사용법 오류다', () => {
    const r = launch(['--worktree', worktree, '--dirty-ack', ' ', '--', ...CLAUDE])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /--dirty-ack 에는 그대로 띄우는 이유를 적는다/)
  })

  test('--terminal 로 이어 쓰는 터미널은 남은 터미널로 세지 않는다', () => {
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines('orca orchestration worker-start')[0].includes(`--worktree path:${worktree} --terminal term_old`))
  })

  test('--terminal 과 --agent, --model, --effort 는 orca 를 부르기 전에 거부한다', () => {
    state({ next_ids: ['ctx_1'] })
    for (const opt of ['--agent', '--model', '--effort']) {
      const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old', opt, 'x'])
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /함께 쓰지 못한다/)
      assert.ok(r.stderr.includes(opt), r.stderr)
    }
    assert.equal(existsSync(log), false)
  })

  test('이어 쓰는 터미널의 agent_unconfigured 는 터미널을 닫지 않고 3 이다', () => {
    state({
      next_ids: ['ctx_1'],
      terminals: [{ handle: 'term_old', worktreePath: worktree }],
      start_errors: ['agent_unconfigured: Terminal term_old is not running a recognized agent'],
    })
    const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'])
    assert.equal(r.code, 3, both(r))
    assert.match(r.stderr, /agent_unconfigured/)
    assert.match(r.stderr, /orca terminal close/)
    assert.deepEqual(lines('orca terminal close'), [])
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('지시서 파일이 없으면 `허락:` 줄 오류 대신 파일 없음과 휴지통 경로로 거부한다', () => {
    const trashed = join(tmp, 'trash', 'orch-cleanup-20261202', 'orch', 'specs', basename(spec))
    mkdirSync(dirname(trashed), { recursive: true })
    writeFileSync(trashed, readFileSync(spec))
    unlinkSync(spec)
    env.ORCH_TRASH_ROOT = join(tmp, 'trash')
    const r = launch(['--worktree', worktree, '--', ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: 지시서 파일이 없다: /m)
    assert.ok(r.stderr.includes(`휴지통에 같은 이름이 있다: ${trashed}. `), both(r))
    assert.doesNotMatch(r.stderr, /허락:/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('hooks review prompt 는 계정 홈에서 hook 신뢰를 고르라고 알린다', () => {
    state({ next_ids: ['ctx_1'], start_errors: ['Agent startup blocked: agent-hooks-review-prompt'] })
    const r = launch(['--worktree', worktree, '--', ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^Codex 가 hook 신뢰 확인 화면에서 멈췄다\..*신뢰를 고르기 전까지는 같은 등급 claude 로 띄운다/m)
    assert.doesNotMatch(r.stderr, /marketplace upgrade/)
  })

  test('--terminal 없이 난 agent_unconfigured 는 보통 실패다', () => {
    state({ next_ids: ['ctx_1'], start_errors: ['agent_unconfigured: x'] })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
  })

  test('옮기기 전의 orch 폴더가 있으면 orca 전에 2 로 멈춘다', () => {
    const legacy = join(worktree, '.omc/orch')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'old.json'), '{}')
    const r = launch(['--worktree', `path:${worktree}`, '--', ...CODEX])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /옮기기 전/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('사용법 오류는 2 다', () => {
    for (const args of [[], ['--worktree', 'x', '--name', 'y'], ['--repo', 'x'], ['--worktree', 'x', '--agent', 'c'], ['--worktree', 'x', '--watch', '1.5']]) {
      assert.equal(launch(args).code, 2, JSON.stringify(args))
    }
  })

  test('옵션의 고유 접두는 펼치고 여러 옵션에 맞는 접두는 2 다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--work', worktree, '--wat=0', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines('orca orchestration worker-start')[0].includes(`--worktree path:${worktree} --agent claude`), lines('').join('\n'))
    // --re 는 --repo 와 --resume-remote 에 맞는다
    const ambiguous = launch(['--re', tmp, '--name', 'x', '--', ...CLAUDE])
    assert.equal(ambiguous.code, 2, both(ambiguous))
    assert.match(ambiguous.stderr, /--re 이 여러 옵션의 접두다: --retry-of, --repo, --resume-remote/)
  })
})

describe('worker 선택 줄 대조', () => {
  const SELECTED = '# 일\n허락: push\n- **worker 선택:** `codex` `gpt-6.1-sol` effort `low`. 행: impl-planned. 이유: CI 리뷰가 Claude 다.\n'

  test('선택 줄이 없으면 orca 를 부르기 전에 형식과 함께 거부한다', () => {
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /`worker 선택:` 줄이 없다/)
    assert.match(r.stderr, /형식: worker 선택: `<에이전트>` `<모델>` effort/)
    assert.equal(existsSync(log), false)
  })

  test('행이나 이유가 빠진 선택 줄은 거부하고 --lint-ack 으로도 넘기지 못한다', () => {
    writeFileSync(spec, '# 일\n허락: push\nworker 선택: `codex` `gpt-6.1-sol` effort `low`\n')
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--worktree', worktree, '--lint-ack', '의도', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /행 가 빠졌거나 형식이 틀렸다; 이유 가 빠졌거나 형식이 틀렸다/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('--agent 나 --model 이 선택 줄과 다르면 둘 다 알리고 거부한다', () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'claude-fable-5-2'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /--agent claude, 지시서 codex; --model claude-fable-5-2, 지시서 gpt-6\.1-sol/)
    assert.equal(existsSync(log), false)
  })

  test('선택 줄과 effort 가 같으면 띄운다', () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  for (const [row, effort, reason, allowed] of [
    ['impl-planned', 'low', '', true],
    ['impl-planned', 'medium', '', false],
    ['impl-explore', 'medium', '', true],
    ['impl-explore', 'high', '', false],
    ['impl-explore', 'high', '후보 밖: 재현에 깊은 추론이 필요하다.', true],
    ['hard-design', 'high', '', false],
  ] as const) {
    test(`행의 worker 를 실제 띄우기 전에 검사한다: ${row} ${effort} ${reason}`, () => {
      writeFileSync(spec, SELECTED.replace('impl-planned', row).replace('effort `low`', `effort \`${effort}\``).trimEnd() + ` ${reason}\n`)
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--worktree', worktree, '--lint-ack', '의도', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', ...(effort === '기본' ? [] : ['--effort', effort])], 'bash', false)
      assert.equal(r.code, allowed ? 0 : 1, both(r))
      if (!allowed) {
        assert.match(r.stderr, /의 worker:/)
        assert.match(r.stderr, /후보 밖: <이유>/)
        assert.deepEqual(lines('orca orchestration worker-start'), [])
      } else if (reason) {
        const line = r.stdout.split('\n').find(line => line.startsWith('LAUNCH-EFFECTIVE '))!
        assert.deepEqual(JSON.parse(line.slice('LAUNCH-EFFECTIVE '.length)).candidateOverride, { row, agent: 'codex', model: 'gpt-6.1-sol', reason: '재현에 깊은 추론이 필요하다', effort: 'high', effortLimit: 'medium' })
      } else assert.match(r.stdout, /LAUNCHED ctx_1/)
    })
  }

  test('--agent, --model, --effort 를 모두 빼면 선택 줄의 값으로 띄우고 기록한다', () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /지시서 3번 줄의 `worker 선택:` 값으로 띄운다: --agent codex --model gpt-6\.1-sol --effort low/)
    assert.match(lines('orca orchestration worker-start')[0], /--agent codex --model gpt-6\.1-sol --effort low/)
    assert.deepEqual(['agent', 'model', 'effort'].map(k => readLaunch(worktree, 'ctx_1')?.[k as 'agent']), ['codex', 'gpt-6.1-sol', 'low'])
  })

  test('선택 줄의 effort 가 기본이면 값을 채울 때 --effort 를 넣지 않는다', () => {
    writeFileSync(spec, SELECTED.replace('impl-planned', 'impl-hard').replace('`codex` `gpt-6.1-sol` effort `low`', '`claude` `claude-fable-5-2` effort `기본`'))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    // 채운 값은 알림 줄로 본다
    assert.match(r.stderr, /값으로 띄운다: --agent claude --model claude-fable-5-2$/m)
  })

  test('선택 인자를 하나라도 주면 채우지 않고 빠진 값을 거부한다', () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /--model \(없음\), 지시서 gpt-6\.1-sol; --effort \(없음\), 지시서 low/)
    assert.doesNotMatch(r.stderr, /`worker 선택:` 값으로 띄운다/)
    assert.equal(existsSync(log), false)
  })

  test('선택 줄이 없으면 채우지 않고 지금처럼 거부한다', () => {
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /`worker 선택:` 줄이 없다/)
    assert.doesNotMatch(r.stderr, /`worker 선택:` 값으로 띄운다/)
  })

  test('Fable 기본 effort 는 옵션을 생략하고 띄운다', () => {
    writeFileSync(spec, SELECTED.replace('impl-planned', 'impl-hard').replace('`codex` `gpt-6.1-sol` effort `low`', '`claude` `claude-fable-5-2` effort `기본`'))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'claude-fable-5-2'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  for (const reason of ['', ' 후보 밖:', ' 후보 밖:   .']) {
    test(`후보 밖 모델은 유효한 이유 없이 시작하지 않는다: ${reason || '표시 없음'}`, () => {
      writeFileSync(spec, SELECTED.replace('gpt-6.1-sol', 'gpt-6-astra').trimEnd() + reason + '\n')
      state({ next_ids: ['ctx_1'] })
      const r = launch(['--worktree', worktree, '--lint-ack', '의도', '--', '--agent', 'codex', '--model', 'gpt-6-astra', '--effort', 'low'], 'bash', false)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /worker: codex gpt-6\.2-sol effort low/)
      assert.match(r.stderr, /후보 밖: <이유>/)
      assert.deepEqual(lines('orca orchestration worker-start'), [])
    })
  }

  for (const short of [false, true]) {
    test(`후보 밖 이유가 있으면 띄우고 LAUNCH-EFFECTIVE 에 이유를 남긴다: short=${short}`, () => {
      writeFileSync(spec, SELECTED.replace('gpt-6.1-sol', 'gpt-6-astra').trimEnd() + ' 후보 밖: 사용자 지정 비교 작업.\n')
      if (short) env.ORCH_OUTPUT = 'short'
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6-astra', '--effort', 'low'], 'bash', false)
      assert.equal(r.code, 0, both(r))
      const line = r.stdout.split('\n').find(line => line.startsWith('LAUNCH-EFFECTIVE '))!
      assert.deepEqual(JSON.parse(line.slice('LAUNCH-EFFECTIVE '.length)).candidateOverride, { row: 'impl-planned', agent: 'codex', effort: 'low', model: 'gpt-6-astra', reason: '사용자 지정 비교 작업' })
      const history = readFileSync(join(worktree, '.orch/state/launch-history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(history.at(-1).effective.candidateOverride, JSON.parse(line.slice('LAUNCH-EFFECTIVE '.length)).candidateOverride)
    })
  }

  for (const [model, row, marker, effort] of [
    ['gpt-6.1-sol', 'review', '', 'medium'],
    ['gpt-6.2-sol', 'visual', '', 'low'],
    ['claude-fable-5-2', 'impl-hard', '', '기본'],
  ]) {
    test(`리뷰와 후보 모델을 띄운다: ${model}`, () => {
      const agent = model.startsWith('claude-') ? 'claude' : 'codex'
      writeFileSync(spec, `# 일\n허락: push\nworker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${row}. 이유: 실험. ${marker}\n`)
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--worktree', worktree, '--', '--agent', agent, '--model', model, ...(effort === '기본' ? [] : ['--effort', effort])], 'bash', false)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      if (row === 'review') {
        assert.match(lines('orca orchestration worker-start')[0], /--agent codex/)
        assert.equal(existsSync(join(env.ORCH_MACHINE_DIR!, 'model-turns.json')), false)
      }
    })
  }

  for (const row of ['impl-planned']) {
    test(`후보 밖 이유가 있어도 실제 예외가 아니면 기록하지 않는다: ${row}`, () => {
      writeFileSync(spec, SELECTED.replace('impl-planned', row).trimEnd() + ' 후보 밖: 선택 줄에서 복사한 이유.\n')
      env.ORCH_OUTPUT = 'short'
      const effective = { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' }
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, effective })
      const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
      assert.equal(r.code, 0, both(r))
      const line = r.stdout.split('\n').find(line => line.startsWith('LAUNCH-EFFECTIVE '))!
      assert.deepEqual(JSON.parse(line.slice('LAUNCH-EFFECTIVE '.length)), effective)
    })
  }

  test('--terminal 로 이어 쓸 때도 선택 줄을 검사한다', () => {
    writeFileSync(spec, '# 일\n허락: push\n')
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'], 'bash', false)
    assert.equal(r.code, 1, both(r))
  })

  for (const extra of [' 비교: Sonnet.', '\nexperiment: old']) {
    test(`새 지시서의 금지 형식은 ack 으로도 넘기지 못한다: ${extra}`, () => {
      writeFileSync(spec, extra.startsWith(' 비교:') ? SELECTED.replace('이유:', `${extra.trim()} 이유:`) : SELECTED.trimEnd() + extra + '\n')
      const r = launch(['--worktree', worktree, '--lint-ack', '의도', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /쓰지 않는다/)
      assert.deepEqual(lines('orca orchestration worker-start'), [])
    })
  }
})

describe('시작 전 모델 한도', () => {
  const SOL = ['--agent', 'codex', '--model', 'gpt-6.2-sol', '--effort', 'medium']
  const PLANNED = '# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-explore. 이유: 테스트.'
  const started = () => lines('orca orchestration worker-start')[0] ?? ''
  const once = { next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } }
  function codex(used: number) {
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, 'codex-home')
    const reset = codexUsage(env.ORCH_SYSTEM_CODEX_HOME, used)
    return { reset, account: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } } }
  }
  function override(r: Launch) {
    const line = r.stdout.split('\n').find(line => line.startsWith('LAUNCH-EFFECTIVE '))
    return line ? JSON.parse(line.slice('LAUNCH-EFFECTIVE '.length)).candidateOverride : undefined
  }

  test('REQ1: 같은 지시서를 두 번 띄워도 지시서의 조합으로 뜨고 같은 행의 다른 후보를 인자로 주면 거부한다', () => {
    const claude = ['--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'medium']
    const selected = PLANNED.replace('`codex` `gpt-6.2-sol`', '`claude` `claude-opus-5-5`')
    const next_ids = ['ctx_1', 'ctx_2', 'ctx_3']
    state({ next_ids, dispatches: Object.fromEntries(next_ids.map(id => [id, shown('input_accepted')])) })
    writeFileSync(spec, selected)
    for (const _ of [1, 2]) {
      const r = launch(['--worktree', worktree, '--', ...claude], 'bash', false)
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stderr + r.stdout, /교대|alternation/)
    }
    // 같은 행의 후보(codex sol medium)라도 지시서와 다르면 거부한다
    const other = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(other.code, 1, both(other))
    assert.match(other.stderr, /`worker 선택:` 과 띄우는 값이 다르다: --agent codex, 지시서 claude/)
    const history = launchHistory(worktree)
    assert.deepEqual(history.map(h => [h.agent, h.effective?.alternation]), [['claude', undefined], ['claude', undefined]])
    assert.equal(existsSync(join(env.ORCH_MACHINE_DIR!, 'model-turns.json')), false)
  })

  for (const value of ['codex', 'grok']) {
    test(`REQ6: 옛 설정 worker.prefer_provider(${value}) 가 남아 있으면 지우라는 경고 한 줄만 내고 지시서의 제공자로 띄운다`, () => {
      const claude = ['--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'medium']
      mkdirSync(join(worktree, '.orch'), { recursive: true })
      writeFileSync(join(worktree, '.orch', 'config.json'), JSON.stringify({ worker: { prefer_provider: value } }))
      writeFileSync(spec, PLANNED.replace('`codex` `gpt-6.2-sol`', '`claude` `claude-opus-5-5`'))
      state(once)
      const r = launch(['--worktree', worktree, '--', ...claude], 'bash', false)
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(r.stderr.match(/^경고: .*prefer_provider.*$/gm), ['경고: worker.prefer_provider 는 없어졌다. 지시서의 worker 선택으로 띄운다. 저장소 설정에서 이 키를 지운다'])
      assert.match(started(), /--agent claude --model opus --effort medium/)
    })
  }

  test('REQ1: 선택 인자를 빼고 띄워도 지시서의 조합으로 뜨고 기록에 교대 이유가 남지 않는다', () => {
    const selected = PLANNED.replace('`codex` `gpt-6.2-sol`', '`claude` `claude-opus-5-5`')
    const next_ids = ['ctx_1', 'ctx_2']
    state({ next_ids, dispatches: Object.fromEntries(next_ids.map(id => [id, shown('input_accepted')])) })
    writeFileSync(spec, selected)
    for (const _ of next_ids) {
      const r = launch(['--worktree', worktree], 'bash', false)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /값으로 띄운다: --agent claude --model claude-opus-5-5 --effort medium/)
    }
    assert.deepEqual(launchHistory(worktree).map(h => [h.agent, h.effective?.alternation]), [['claude', undefined], ['claude', undefined]])
  })

  test('REQ1: 지시서 모델이 소진되면 한도 표의 같은 등급으로 시작하고 사전 검사에 교대 기록이 없다', () => {
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model opus/)
    assert.match(override(r)?.reason, /^한도: gpt-6\.2-sol /)
    const next = launch(['--repo', worktree, '--task', 'task_1', '--preflight', '--', ...SOL], 'bash', false)
    assert.equal(next.code, 0, both(next))
    assert.doesNotMatch(next.stdout, /alternation/)
    assert.match(next.stdout, /^PREFLIGHT-OK$/m)
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('REQ3, REQ8: small-fix 행의 Grok 은 후보 밖 이유 없이 Grok 으로 뜨고 한도를 읽지 못하면 이유 한 줄을 낸다', () => {
    writeFileSync(spec, GROK_SMALL)
    state(once)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.deepEqual(r.stdout.match(/^USAGE-UNKNOWN grok .*$/gm), ['USAGE-UNKNOWN grok grok 실행 파일을 찾지 못했다. Grok 결제 인증 파일을 읽지 못했다'])
    assert.equal(override(r), undefined)
  })

  // 가짜 `grok usage --json`. used 가 null 이면 Grok Build 1.0 처럼 요금제 한도를 내지 않고 1 로 끝난다
  const GROK_SMALL = '# 일\n허락: push\nworker 선택: `grok` `grok-4.7` effort `high`. 행: small-fix. 이유: 정해진 작은 수정.'
  const CODEX_SMALL = '# 일\n허락: push\n결제 승인 화면의 문구를 고친다.\nworker 선택: `codex` `gpt-6.2-sol` effort `low`. 행: small-fix. 이유: 정해진 작은 수정.'
  function grok(used: number | null) {
    const reset = new Date(Date.now() + 3_600_000).toISOString()
    const body = used === null ? 'echo "Run /usage inside grok instead" >&2; exit 1'
      : `echo '${JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: used, resetsAt: reset })}'`
    env.GROK_BIN = join(tmp, 'fake-grok')
    writeFileSync(env.GROK_BIN, `#!/bin/sh\necho "grok $*" >> "$FAKE_LOG"\n${body}\n`)
    chmodSync(env.GROK_BIN, 0o755)
    return reset
  }

  test('REQ8: Grok 한도가 남아 있으면 요금제 한도를 한 번 읽고 Grok 으로 띄운다', () => {
    grok(99.9)
    writeFileSync(spec, GROK_SMALL)
    state(once)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.doesNotMatch(r.stdout, /USAGE-UNKNOWN grok/)
    assert.equal(lines('grok usage --json').length, 1)
    assert.equal(override(r), undefined)
  })

  test('REQ8: Grok 이 요금제 한도를 내지 않으면(Grok Build 1.0) 종료 코드를 이유로 USAGE-UNKNOWN 을 내고 Grok 으로 띄운다', () => {
    grok(null)
    writeFileSync(spec, GROK_SMALL)
    state(once)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok/)
    assert.deepEqual(r.stdout.match(/^USAGE-UNKNOWN grok .*$/gm), ['USAGE-UNKNOWN grok grok usage 가 요금제 한도를 내지 않았다(종료 코드 1). Grok 결제 인증 파일을 읽지 못했다'])
    assert.doesNotMatch(r.stdout, /Run \/usage/)
  })

  test('REQ8, REQ9: Grok 이 소진되면 small-fix 행의 첫 비Grok 후보를 그 칸의 effort 로 띄우고 한도 이유를 기록한다', () => {
    const reset = grok(100)
    writeFileSync(spec, GROK_SMALL)
    state(once)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort low/)
    assert.deepEqual(override(r), {
      row: 'small-fix', agent: 'codex', model: 'gpt-6.2-sol', effort: 'low',
      from: { agent: 'grok', model: 'grok-4.7', effort: 'high' }, reason: `한도: grok-4.7 주간 100%, ${reset}`,
    })
    assert.deepEqual(launchHistory(worktree).at(-1)?.effective?.candidateOverride?.from?.agent, 'grok')
  })

  test('REQ9: Grok 과 행의 Codex 가 소진되면 표 순서의 다음 후보인 Claude 를 그 칸의 effort 로 띄운다', () => {
    grok(100)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, GROK_SMALL)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model opus --effort medium/)
    assert.match(override(r)?.reason, /^한도: grok-4\.7 주간 100%/)
  })

  test('REQ9: simple-apply 의 Grok 이 소진되면 행의 첫 후보 Claude Haiku 를 그 칸의 effort 기본(--effort 없음)으로 띄운다', () => {
    grok(100)
    writeFileSync(spec, GROK_SMALL.replace('small-fix', 'simple-apply'))
    state(once)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model (?:haiku|claude-haiku-5-5)(?! --effort)/)
    assert.doesNotMatch(started(), /--effort/)
    assert.equal(override(r)?.effort, null)
  })

  test('REQ9: Grok 과 행의 다른 후보가 모두 소진되면 Task 를 만들기 전에 풀리는 시각을 알리고 멈춘다', () => {
    grok(100)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    env.ORCH_OUTPUT = 'short'
    writeFileSync(spec, GROK_SMALL)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^REFUSED Grok 과 행 small-fix 의 다른 후보 모두 사용 한도가 남지 않았다/m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: grok-4\.7 주간/m)
    assert.match(r.stdout, /^USAGE-RESET /m)
    assert.equal(started(), '')
  })

  test('REQ9: Codex 와 같은 등급 Claude 가 소진되면 행의 Grok 으로 대체하고 결제 낱말 경고와 기록을 남긴다', () => {
    grok(10)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    writeFileSync(spec, CODEX_SMALL)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.deepEqual(r.stderr.match(/^경고: 한도 때문에 Grok .*$/gm), ['경고: 한도 때문에 Grok 으로 대체했다. 지시서 3번 줄에 결제나 잠금 낱말(결제)이 있다. 다른 제공자의 리뷰로 결과를 확인한다'])
    const recorded = override(r)
    assert.equal(recorded?.agent, 'grok')
    assert.deepEqual(recorded?.from, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' })
    assert.match(recorded?.reason, /^한도: gpt-6\.2-sol /)
  })

  test('REQ9: Grok 으로 대체하지 않으면 결제 낱말이 있어도 한도 경고를 내지 않는다', () => {
    grok(10)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, CODEX_SMALL)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude/)
    assert.doesNotMatch(r.stderr, /한도 때문에 Grok/)
    assert.deepEqual(lines('grok usage --json'), [])
  })

  test('다른 제공자에 여유가 더 많아도 지시서의 모델을 유지한다', () => {
    const { account } = codex(99.9)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort medium/)
    assert.equal(override(r), undefined)
    assert.ok(!lines('orca account list --agent claude').length)
  })

  // `codex app-server` 의 hooks/list 와 `codex debug models` 를 흉내 낸다. trust 는 플러그인 hook 하나의 trustStatus 다
  function codexWithHook(trust: string): void {
    const models = [{ slug: 'gpt-6.2-sol', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] }]
    const hook = { eventName: 'preToolUse', command: '/plugins/x/bin/hook', source: 'plugin', pluginId: 'x@market', enabled: true, trustStatus: trust }
    // 실제 Codex 홈을 고치지 않게 빈 홈을 준다. key 와 currentHash 가 없는 응답이라 자동 신뢰하지 않는다
    env.CODEX_HOME = join(tmp, 'codex-home')
    env.CODEX_BIN = linkBin(tmp, 'codex', `
      if (process.argv[2] !== 'app-server') { console.log(${JSON.stringify(JSON.stringify({ models }))}); process.exit(0) }
      let buf = ''
      process.stdin.on('data', (chunk) => {
        buf += chunk
        for (const line of buf.split('\\n')) {
          let id
          try { id = JSON.parse(line).id } catch { continue }
          if (id === 2) { console.log(JSON.stringify({ id: 2, result: { data: [{ cwd: '/', hooks: [${JSON.stringify(hook)}], warnings: [], errors: [] }] } })); process.exit(0) }
        }
      })`)
  }

  test('Codex 계정 홈의 hook 이 신뢰를 기다리면 같은 등급 claude 로 띄우고 신뢰를 고르는 방법을 알린다', () => {
    codexWithHook('modified')
    state(once)
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model opus --effort medium/)
    assert.match(r.stderr, /^경고: Codex 계정 홈의 hook 이 신뢰를 기다려\(x@market 1개\(modified\)\) 같은 등급 claude opus 로 바꿨다\. .*CODEX_HOME=.* codex 를 한 번 열어/m)
    assert.equal(override(r)?.reason, 'Codex hook 신뢰 대기: x@market 1개(modified)')
    assert.equal(launchHistory(worktree)[0].effective?.candidateOverride?.reason, 'Codex hook 신뢰 대기: x@market 1개(modified)')
  })

  test('설치된 플러그인의 hook 이 신뢰를 기다리면 신뢰로 기록하고 codex 로 띄운다', () => {
    const home = join(tmp, 'codex-home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'config.toml'), '[plugins."x@market"]\nenabled = true\n')
    const hooks = join(tmp, 'fake-hooks.json')
    const key = 'x@market:hooks/hooks.json:pre_tool_use:0:0'
    writeFileSync(hooks, JSON.stringify([{ key, eventName: 'preToolUse', command: '/plugins/x/bin/hook', source: 'plugin', pluginId: 'x@market', enabled: true, trustStatus: 'modified', currentHash: 'sha256:c1/sha256:d2e3f4a5b6c7d8e9' }]))
    Object.assign(env, {
      CODEX_BIN: linkBin(tmp, 'codex', FAKE_CODEX_HOOKS_BODY), CODEX_HOME: home, FAKE_CODEX_HOOKS: hooks,
      FAKE_CODEX_MODELS: JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] }] }),
    })
    state(once)
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort medium/)
    assert.ok(r.stdout.includes(`HOOK-TRUSTED ${home} ${key} d2e3f4a5b6c7`), both(r))
    assert.doesNotMatch(r.stderr, /신뢰를 기다려/)
    assert.equal(override(r), undefined)
    assert.match(readFileSync(join(home, 'config.toml'), 'utf8'), /trusted_content_hash = "sha256:d2e3f4a5b6c7d8e9"/)
  })

  test('Codex hook 이 모두 신뢰됐으면 codex 로 띄운다', () => {
    codexWithHook('trusted')
    state(once)
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort medium/)
    assert.doesNotMatch(r.stderr, /신뢰를 기다려/)
    assert.equal(override(r), undefined)
  })

  test('hook 신뢰를 기다리는데 같은 등급에 다른 제공자가 없으면 워크트리를 만들기 전에 멈춘다', () => {
    codexWithHook('untrusted')
    state(once)
    // 선택 표의 어느 행에도 없는 모델이라 한도 표에서 같은 등급 후보를 찾지 못한다
    writeFileSync(spec, PLANNED.replace('gpt-6.2-sol', 'gpt-9-test') + ' 후보 밖: 사용자 지정.')
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-9-test', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: Codex 계정 홈의 hook 이 신뢰를 기다려\(x@market 1개\(untrusted\)\).*같은 등급에 다른 제공자가 없다/m)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  for (const short of [false, true]) {
    test(`소진이면 같은 등급을 실행하고 처음 요청을 출력과 이력에 남긴다: short=${short}`, () => {
      const { account, reset } = codex(100)
      state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
      writeFileSync(spec, PLANNED + ' 후보 밖: 사용자 지정.')
      if (short) env.ORCH_OUTPUT = 'short'
      const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
      assert.equal(r.code, 0, both(r))
      assert.match(started(), /--agent claude --model opus --effort medium/)
      const expected = {
        row: 'impl-explore', agent: 'claude', model: 'opus', effort: 'medium',
        from: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', outsideReason: '사용자 지정' },
        reason: `한도: gpt-6.2-sol 주간 100%, ${reset}`,
      }
      assert.deepEqual(override(r), expected)
      assert.deepEqual(launchHistory(worktree).at(-1)?.effective?.candidateOverride, expected)
      assert.deepEqual(readLaunch(worktree, 'ctx_1')?.effective?.candidateOverride, expected)
    })
  }

  test('같은 등급이 모두 소진되고 행에 Grok 후보가 없으면 Task 와 워크트리를 만들기 전에 멈춘다', () => {
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    env.ORCH_OUTPUT = 'short'
    writeFileSync(spec, PLANNED.replace('행: impl-explore', '행: design') + '\n브랜치: feat/limit\n')
    const r = launch(['--repo', worktree, '--name', 'limit', '--', ...SOL], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^REFUSED 같은 등급/m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: gpt-6\.2-sol 주간/m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: opus 주간/m)
    assert.match(r.stdout, /^USAGE-RESET /m)
    assert.equal(started(), '')
    assert.deepEqual(lines('make '), [])
  })

  test('탐색 구현 행은 Codex 와 Claude 가 소진되면 후보 끝의 Grok grok-4.7 high 로 띄운다', () => {
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.equal(override(r)?.agent, 'grok')
    assert.equal(override(r)?.effort, 'high')
    assert.deepEqual(override(r)?.from, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium' })
    assert.match(override(r)?.reason ?? '', /^한도: gpt-6\.2-sol /)
    assert.match(r.stdout, /^USAGE-UNKNOWN grok /m)
  })

  test('한도 미확인과 옛 설정을 한 번씩 알리고 원래 모델로 띄운다', () => {
    writeFileSync(spec, PLANNED)
    mkdirSync(join(worktree, '.orch'))
    writeFileSync(join(worktree, '.orch', 'config.json'), JSON.stringify({ routing: { usage_boost: 'old' } }))
    state(once)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.equal([...r.stdout.matchAll(/^USAGE-UNKNOWN codex /gm)].length, 1)
    assert.equal([...r.stderr.matchAll(/routing\.usage_boost/g)].length, 1)
    assert.match(started(), /--agent codex/)
  })

  test('계정이 바뀌면 예약 전에 새 계정의 한도를 다시 읽는다', () => {
    const { account } = codex(100)
    const other = { activeAccountId: null, systemDefault: { providerAccountId: 'new-creator' } }
    state({ ...once, accounts: { codex: other }, account_schedule: { codex: [account, other] } })
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex/)
  })

  test('워크트리가 준비된 뒤 계정이 바뀌면 시작하지 않는다', () => {
    const { account } = codex(0)
    const other = { activeAccountId: null, systemDefault: { providerAccountId: 'new-creator' } }
    state({ ...once, accounts: { codex: other }, account_schedule: { codex: [account, account] } })
    writeFileSync(spec, PLANNED)
    const r = launch(['--worktree', worktree, '--', ...SOL], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /선택 계정이 준비 중 바뀌었다/)
    assert.equal(started(), '')
  })

  test('--task 재시도는 한도를 읽고 터미널 이어 쓰기는 읽지 않는다', () => {
    const { account } = codex(100)
    writeFileSync(spec, PLANNED)
    recordHistory(worktree, {
      dispatch: 'ctx_old', task: 'task_1', run: null, terminal: 'term_old', at: '2026-11-20T00:00:00.000Z',
      branch: null, worktree, spec, title: '일', agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium',
      row: 'impl-explore', retry_of: null,
    })
    state({ ...once, accounts: { codex: account } })
    const r = launch(['--repo', worktree, '--task', 'task_1', '--', ...SOL], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--task task_1 .*--agent claude --model opus --effort medium/)
    assert.match(readLaunch(worktree, 'ctx_1')?.effective?.candidateOverride?.reason ?? '', /^한도:/)
    resetLog()
    state(once)
    const reused = launch(['--worktree', worktree, '--', '--terminal', 'term_old'], 'bash', false)
    assert.equal(reused.code, 0, both(reused))
    assert.deepEqual(lines('orca account list'), [])
    assert.equal(existsSync(join(env.ORCH_MACHINE_DIR!, 'model-turns.json')), false)
  })
})

describe('모델 세대', () => {
  const SOL = '# 일\n허락: push\n- **worker 선택:** `codex` `gpt-6.1-sol` effort `medium`. 행: impl-explore. 이유: 탐색이 필요하다.\n'
  const NEW_SOL = SOL.replace('gpt-6.1-sol', 'gpt-6.2-sol')
  const FABLE = '# 일\n허락: push\n- **worker 선택:** `claude` `claude-fable-5-2` effort `기본`. 행: impl-hard. 이유: 어렵다.\n'
  const sol = (slug: string, description: string) => ({ slug, visibility: 'list', description, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] })

  // 실제 codex 를 부르지 않고 `codex debug models` 출력을 흉내 낸다
  function codexList(models: unknown[]): void {
    env.CODEX_BIN = linkBin(tmp, 'codex', `console.log(${JSON.stringify(JSON.stringify({ models }))})`)
  }
  function started(): string {
    return lines('orca orchestration worker-start')[0] ?? ''
  }
  function effective(r: Launch): Record<string, unknown> | undefined {
    const line = r.stdout.split('\n').find(line => line.startsWith('LAUNCH-EFFECTIVE '))
    return line ? JSON.parse(line.slice('LAUNCH-EFFECTIVE '.length)) : undefined
  }
  function history(): Record<string, any> {
    return JSON.parse(readFileSync(join(worktree, '.orch/state/launch-history.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  }

  test('지시서에 옛 세대가 적혀도 거절하지 않고 같은 계열의 새 세대로 띄운다. effort 는 그대로다', () => {
    writeFileSync(spec, SOL)
    codexList([sol('gpt-6.2-sol', 'Fast, go-to model for coding.'), sol('gpt-6.1-sol', 'Previous generation model for coding.'), sol('gpt-6.2-astra', 'Our most capable model.')])
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --agent codex --model gpt-6\.2-sol --effort medium(?: |$)/)
    const generation = { from: 'gpt-6.1-sol', to: 'gpt-6.2-sol', reason: '같은 계열 새 세대' }
    assert.deepEqual(effective(r)?.generation, generation)
    assert.equal(history().model, 'gpt-6.2-sol')
    assert.deepEqual(history().effective.generation, generation)
  })

  test('새 세대를 이 계정이 받지 못하면 그 띄우기만 받을 수 있는 옛 세대로 띄우고 이유를 남긴다', () => {
    writeFileSync(spec, NEW_SOL)
    codexList([sol('gpt-6.1-sol', 'Fast, go-to model for coding.'), sol('gpt-6-sol', 'Legacy model.')])
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.2-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.1-sol --effort medium(?: |$)/)
    assert.deepEqual(effective(r)?.generation, { from: 'gpt-6.2-sol', to: 'gpt-6.1-sol', reason: 'gpt-6.2-sol 를 이 계정이 받지 못해 이 띄우기만 옛 세대로 띄웠다' })
  })

  test('표의 세대가 목록의 최신이면 바꾸지 않고 기록에 남기지 않는다', () => {
    writeFileSync(spec, NEW_SOL)
    codexList([sol('gpt-6.2-sol', 'Fast, go-to model for coding.'), sol('gpt-6.1-sol', 'Previous generation model.')])
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.2-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.2-sol --effort medium(?: |$)/)
    assert.equal(effective(r)?.generation, undefined)
    assert.equal(history().effective?.generation, undefined)
  })

  test('`후보 밖:` 으로 직접 고른 옛 세대는 MODEL-OUTDATED 로 거절하고 worker 를 띄우지 않는다', () => {
    writeFileSync(spec, SOL.replace('이유: 탐색이 필요하다.', '이유: 탐색이 필요하다. 후보 밖: 6.1 세대로 재현한다.').replace('effort `medium`', 'effort `low`'))
    codexList([sol('gpt-6.2-sol', 'Fast, go-to model for coding.'), sol('gpt-6.1-sol', 'Previous generation model for coding.')])
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /MODEL-OUTDATED gpt-6\.1-sol → gpt-6\.2-sol/)
    assert.match(r.stderr, /지시서를 새 세대로 고친다/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('worker 계정이 새 세대를 받지 못하면 직접 고른 옛 세대를 그대로 띄운다', () => {
    writeFileSync(spec, SOL.replace('이유: 탐색이 필요하다.', '이유: 탐색이 필요하다. 후보 밖: 계정에 6.2 가 없다.').replace('effort `medium`', 'effort `low`'))
    codexList([sol('gpt-6.1-sol', 'Fast, go-to model for coding.')])
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.1-sol --effort low(?: |$)/)
    assert.equal(effective(r)?.generation, undefined)
  })

  test('새 세대가 그 effort 를 지원하지 않으면 직접 고른 옛 세대를 거절하지 않는다', () => {
    writeFileSync(spec, SOL.replace('이유: 탐색이 필요하다.', '이유: 탐색이 필요하다. 후보 밖: ultra 가 필요하다.').replace('effort `medium`', 'effort `ultra`'))
    codexList([sol('gpt-6.2-sol', 'Fast, go-to model for coding.'), { ...sol('gpt-6.1-sol', 'Previous generation.'), supported_reasoning_levels: [{ effort: 'ultra' }] }])
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'ultra'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /MODEL-OUTDATED/)
  })

  test('모델 목록을 읽지 못해도 감지 기록이 새 세대를 알면 직접 고른 옛 세대를 거절한다', () => {
    writeFileSync(spec, SOL.replace('이유: 탐색이 필요하다.', '이유: 탐색이 필요하다. 후보 밖: 옛 세대.').replace('effort `medium`', 'effort `low`'))
    env.CODEX_BIN = linkBin(tmp, 'codex', 'process.exit(7)')
    mkdirSync(join(tmp, 'machine'), { recursive: true })
    writeFileSync(join(tmp, 'machine', 'model-watch.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list', description: 'Fast.', efforts: ['low'] }] }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /MODEL-OUTDATED gpt-6\.1-sol → gpt-6\.2-sol \(모델 목록을 읽지 못했지만 감지 기록에 gpt-6\.2-sol 가 있다\)/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('새 세대를 아는데 계정이 받지 못해 직접 고른 옛 세대로 띄우면 이유를 기록에 남긴다', () => {
    writeFileSync(spec, SOL.replace('이유: 탐색이 필요하다.', '이유: 탐색이 필요하다. 후보 밖: 계정에 6.2 가 없다.').replace('effort `medium`', 'effort `low`'))
    codexList([sol('gpt-6.1-sol', 'Fast, go-to model for coding.')])
    mkdirSync(join(tmp, 'machine'), { recursive: true })
    writeFileSync(join(tmp, 'machine', 'model-watch.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list', description: 'Fast.', efforts: ['low'] }] }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.1-sol --effort low(?: |$)/)
    assert.deepEqual(history().effective.generation, { from: 'gpt-6.1-sol', to: 'gpt-6.1-sol', reason: 'worker 계정 목록에 gpt-6.2-sol 가 없어 직접 고른 세대 그대로 띄웠다' })
  })

  test('원격 worker 는 이 머신의 모델 목록으로 세대를 바꾸거나 직접 고른 옛 세대를 거절하지 않는다', () => {
    const screen = ["% printf ...", '__ORCH_PROBE__ orch=/r/orch node=/r/node']
    codexList([sol('gpt-6.2-sol', 'Fast, go-to model for coding.'), sol('gpt-6.1-sol', 'Previous generation model for coding.')])
    writeFileSync(spec, SOL)
    state({ next_ids: ['ctx_1'], screen, dispatches: { ctx_1: shown('input_accepted') } })
    const plain = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium', '--on', 'macbook'], 'bash', false)
    assert.equal(plain.code, 0, both(plain))
    assert.match(started(), / --model gpt-6\.1-sol --effort medium /)
    assert.match(plain.stderr, /원격 worker 라 이 머신의 Codex 모델 목록으로 세대를 바꾸지 않는다/)
  })

  test('`후보 밖:` 으로 정한 Claude 모델 ID 는 계열 이름으로 바꾸지 않는다', () => {
    writeFileSync(spec, '# 일\n허락: push\n- **worker 선택:** `claude` `claude-opus-5-5` effort `medium`. 행: impl-explore. 이유: 탐색. 후보 밖: codex 사용 한도.\n')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model claude-opus-5-5 --effort medium(?: |$)/)
    assert.equal(effective(r)?.generation, undefined)
  })

  test('Claude 는 계열 이름으로 띄우고 worker 세션 기록의 실제 모델 ID 를 기록에 남긴다', () => {
    writeFileSync(spec, FABLE)
    const home = join(tmp, 'claude-home')
    env.CLAUDE_CONFIG_DIR = home
    env.LAUNCH_MODEL_WAIT = '1'
    const project = join(home, 'projects', claudeProjectName(worktree))
    mkdirSync(project, { recursive: true })
    // Orca 가 띄운 worker 가 첫 응답을 쓴 것처럼 세션 기록을 미리 둔다. 띄우기 시작 뒤에 고친 파일만 읽는다
    const session = join(project, 'session.jsonl')
    // 띄우기 뒤에 시작한 세션처럼 시각을 앞으로 둔다. 같은 워크트리의 옛 세션은 띄우기 뒤에 갱신돼도 읽지 않는다
    const at = (ms: number) => new Date(Date.now() + ms).toISOString()
    writeFileSync(session, [JSON.stringify({ type: 'user', timestamp: at(30_000), message: { content: 'hi' } }), JSON.stringify({ type: 'assistant', timestamp: at(31_000), message: { model: 'claude-fable-5-3' } })].join('\n') + '\n')
    const old = join(project, 'old.jsonl')
    writeFileSync(old, [JSON.stringify({ type: 'user', timestamp: at(-3_600_000), message: { content: 'old' } }), JSON.stringify({ type: 'assistant', timestamp: at(40_000), message: { model: 'claude-fable-5-2' } })].join('\n') + '\n')
    utimesSync(old, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    const later = new Date(Date.now() + 60_000)
    utimesSync(session, later, later)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'claude-fable-5-2'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --agent claude --model fable(?: |$)/)
    const generation = { from: 'claude-fable-5-2', to: 'fable', reason: '계열 이름으로 최신' }
    assert.deepEqual(effective(r)?.generation, generation)
    assert.equal(history().model, 'claude-fable-5-3')
    assert.equal(history().effective.modelId, 'claude-fable-5-3')
  })

  test('Claude 세션 기록을 읽지 못하면 modelId 는 null 이고 기록의 model 은 표의 모델 ID 다', () => {
    writeFileSync(spec, FABLE)
    env.CLAUDE_CONFIG_DIR = join(tmp, 'empty-home')
    env.LAUNCH_MODEL_WAIT = '0.5'
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'claude-fable-5-2'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history().model, 'claude-fable-5-2')
    assert.equal(history().effective.modelId, null)
  })

  test('지시서가 처음부터 계열 이름이어도 실제 모델 ID 와 지시서의 할 일·파일 수를 이력에 남긴다', () => {
    writeFileSync(spec, '# 일\n허락: push\n- **worker 선택:** `claude` `fable` effort `기본`. 행: impl-hard. 이유: 어렵다.\n\n## 할 일\n\n1. `lib/a.ts` 를 고친다\n2. `docs/b.md` 와 `lib/a.ts:3` 을 맞춘다\n')
    const home = join(tmp, 'claude-home-family')
    env.CLAUDE_CONFIG_DIR = home
    env.LAUNCH_MODEL_WAIT = '1'
    const project = join(home, 'projects', claudeProjectName(worktree))
    mkdirSync(project, { recursive: true })
    const at = (ms: number) => new Date(Date.now() + ms).toISOString()
    const session = join(project, 'session.jsonl')
    writeFileSync(session, [JSON.stringify({ type: 'user', timestamp: at(30_000), message: { content: 'hi' } }), JSON.stringify({ type: 'assistant', timestamp: at(31_000), message: { model: 'claude-fable-5-2' } })].join('\n') + '\n')
    const later = new Date(Date.now() + 60_000)
    utimesSync(session, later, later)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'fable'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --agent claude --model fable(?: |$)/)
    assert.equal(history().model, 'claude-fable-5-2')
    assert.equal(history().effective.modelId, 'claude-fable-5-2')
    assert.equal(history().spec_todos, 2)
    assert.equal(history().spec_files, 2)
  })

  test('다시 띄운 이어 맡기기는 까닭과 앞 dispatch 를 이력에 남기고 한쪽만 주면 사용법 오류다', () => {
    writeFileSync(spec, FABLE)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--origin', 'returned', '--continued-from', 'ctx_prev', '--', '--agent', 'claude', '--model', 'claude-fable-5-2'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history().origin, 'returned')
    assert.equal(history().retry_of, 'ctx_prev')
    assert.equal(launch(['--worktree', worktree, '--origin', 'returned', '--', '--agent', 'claude'], 'bash', false).code, 2)
    assert.equal(launch(['--worktree', worktree, '--origin', 'other', '--continued-from', 'x', '--', '--agent', 'claude'], 'bash', false).code, 2)
  })
})

describe('선택 정책과 영구 이력', () => {
  const select = (agent = 'codex', model = 'gpt-6.1-sol', effort = 'medium', extra = '') =>
    writeFileSync(spec, `# 선택 검사\n허락: push\nworker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${model.startsWith('claude-opus-') ? 'hard-design' : model.startsWith('claude-haiku-') ? 'simple-apply' : 'impl-explore'}. ${extra} 이유: 테스트.\n`)
  const history = () => readFileSync(join(worktree, '.orch/state/launch-history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const prior = (extra = {}) => ({ dispatch: 'ctx_old', task: 'task_1', terminal: 'term_old', worktree, branch: 'feat/a', run: null, at: '2026-11-05T00:00:00Z', title: '이전 작업', row: 'impl-explore', agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium', retry_of: null, ...extra })

  test('행 누락, 후보 밖 이유 누락과 effort 불일치는 ack 으로도 새 워크트리를 만들기 전에 거부한다', () => {
    for (const kind of ['row', 'high', 'effort']) {
      select(kind === 'high' ? 'claude' : 'codex', kind === 'high' ? 'claude-opus-5-5' : 'gpt-6.1-sol', kind === 'high' ? 'high' : 'medium')
      if (kind === 'row') writeFileSync(spec, readFileSync(spec, 'utf8').replace('행: impl-explore.', ''))
      state({ next_ids: ['ctx_1'] })
      const r = launch(['--repo', tmp, '--name', 'new', '--lint-ack', '의도', '--', '--agent', kind === 'high' ? 'claude' : 'codex', '--model', kind === 'high' ? 'claude-opus-5-5' : 'gpt-6.1-sol', '--effort', 'low'], 'bash', false)
      assert.equal(r.code, 1, both(r))
      assert.deepEqual(lines('make'), [])
      assert.deepEqual(lines('orca orchestration worker-start'), [])
    }
  })

  test('요청 값, effective 와 행이 정리용 기록과 영구 이력에 남는다', () => {
    select()
    const effective = { agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, effective })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    const record = JSON.parse(readFileSync(join(worktree, '.orch/state/launched-workers/ctx_1.json'), 'utf8'))
    assert.deepEqual([record.agent, record.model, record.effort, record.effective, record.experiment], ['codex', 'gpt-6.1-sol', 'medium', effective, null])
    assert.deepEqual(history()[0].effective, record.effective)
    assert.equal(history()[0].row, 'impl-explore')
    assert.equal(history()[0].title, '선택 검사')
    assert.equal(history()[0].retry_of, null)
  })

  test('띄운 뒤 지시서가 사라져도 이력을 남기고 성공을 유지한다', () => {
    select()
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, remove_spec: spec, effective: 'unknown' })
    const r = launch(['--worktree', worktree, '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history()[0].row, 'impl-explore')
    // receipt 에 실행 설정이 없으면 effective 는 비우고 요청한 값만 남긴다
    assert.equal(history()[0].agent, 'codex')
    assert.equal(history()[0].effective, null)
  })

  test('옛 experiment 지시서는 같은 터미널에서 이어 쓰고 이전 이력을 보존한다', () => {
    select()
    writeFileSync(spec, readFileSync(spec, 'utf8') + 'experiment: continue-trial. 후보: `codex` `gpt-6.1-sol` effort `medium` / `claude` `claude-sonnet-5-5` effort `medium`.\n')
    recordHistory(worktree, prior({ spec, experiment: 'continue-trial' }))
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history()[1].retry_of, 'ctx_old')
    assert.equal(history().filter(row => row.experiment === 'continue-trial' && !row.retry_of).length, 1)
  })

  test('새 형식으로 옮긴 experiment 지시서도 이어 띄우면 줄 형식과 같은 실험 이름을 이력에 남긴다', () => {
    writeFileSync(join(tmp, 'spec-common.md'), '# 공통\n')
    writeFileSync(spec, [
      '---', 'version: 1', 'kind: work', 'branch: feat/a', `common: "${join(tmp, 'spec-common.md')}"`, 'paths: [src/fixture.ts]',
      'worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-explore, reason: 테스트}',
      'experiment:', '  name: continue-trial', '  candidates:',
      '    - { agent: codex, model: gpt-6.1-sol, effort: medium }', '    - { agent: claude, model: claude-sonnet-5-5, effort: medium }',
      'board: {none: 테스트}', 'loop: {none: 테스트}', 'permissions: [push]', '---', '# 선택 검사', '## 할 일', '1. 이어 한다.',
    ].join('\n'))
    recordHistory(worktree, prior({ spec, experiment: 'continue-trial' }))
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history()[1].retry_of, 'ctx_old')
    assert.equal(history()[1].experiment, 'continue-trial')
  })

  test('terminal 이어 쓰기는 마지막 이력의 요청값을 물려받는다', () => {
    select()
    recordHistory(worktree, prior())
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.deepEqual([history()[1].agent, history()[1].model, history()[1].effort], ['codex', 'gpt-6.1-sol', 'medium'])
  })

  for (const noPr of [false, true]) test(`터미널을 다시 쓰는 구현은 이전 리뷰의 제외 표시 대신 이번 요청을 기록한다(no-pr=${noPr})`, () => {
    select()
    recordHistory(worktree, prior({ completion: 'none', row: 'review' }))
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, ...(noPr ? ['--no-pr'] : []), '--', '--terminal', 'term_old'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history()[1].completion, noPr ? 'none' : undefined)
    const entry = JSON.parse(readFileSync(join(worktree, '.orch/state/launched-workers/ctx_1.json'), 'utf8'))
    assert.equal(entry.completion, noPr ? 'none' : undefined)
  })

  test('같은 Task 재시도는 이력의 워크트리를 쓰고 새 Task 나 배정을 만들지 않는다', () => {
    select()
    recordHistory(tmp, prior({ completion: 'none' }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    const call = lines('orca orchestration worker-start')[0]
    assert.match(call, /--task task_1 --retry-of ctx_old/)
    assert.doesNotMatch(call, /--spec/)
    assert.equal(JSON.parse(readFileSync(join(tmp, '.orch/state/launch-history.jsonl'), 'utf8').trim().split('\n')[1]).retry_of, 'ctx_old')
    assert.equal(JSON.parse(readFileSync(join(tmp, '.orch/state/launch-history.jsonl'), 'utf8').trim().split('\n')[1]).completion, undefined)
    assert.deepEqual(lines('make'), [])
  })

  test('같은 Task 재시도에서도 사용할 수 없는 Codex 모델은 시작 전에 거부한다', () => {
    select()
    recordHistory(tmp, prior({ completion: 'none' }))
    env.CODEX_BIN = linkBin(tmp, 'codex', `console.log(JSON.stringify({ models: [{ slug: 'gpt-6-luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] }] }))`)
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 4, both(r))
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    assert.deepEqual(lines('make '), [])
  })

  test('같은 Task 의 지시서를 워크트리에서 찾지 못하면 이력에 남은 원래 경로를 안내한다', () => {
    select()
    recordHistory(tmp, prior({ spec }))
    const r = launch(['--spec', join(worktree, '.orch', 'spec.md'), '--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: 지시서 파일이 없다: /m)
    assert.ok(r.stderr.includes('이력에 있는 지시서로 다시 띄운다: --spec ') && r.stderr.includes(spec), both(r))
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('ready Task 는 retry-of 없이도 이력에서 이어 띄운다', () => {
    select()
    recordHistory(tmp, prior())
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--task', 'task_1', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(lines('orca orchestration worker-start')[0], /--task task_1/)
    assert.doesNotMatch(lines('orca orchestration worker-start')[0], /--retry-of/)
  })

  test('같은 Task 를 열린 터미널에 다시 이을 때 선택 검사와 이력을 모두 거친다', () => {
    select()
    recordLaunch(tmp, prior())
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_new', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const args = ['--repo', tmp, '--task', 'task_1', '--', '--terminal', 'term_new']
    writeFileSync(spec, readFileSync(spec, 'utf8').replace('행: impl-explore.', '행: unknown-row.'))
    const rejected = launch(args, 'bash', false)
    assert.equal(rejected.code, 1, both(rejected))
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    select()
    const r = launch(args, 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(lines('orca orchestration worker-start')[0], /--task task_1 .*--terminal term_new/)
    const recorded = JSON.parse(readFileSync(join(tmp, '.orch/state/launch-history.jsonl'), 'utf8'))
    assert.equal(recorded.retry_of, 'ctx_old')
    assert.equal(recorded.row, 'impl-explore')
    assert.equal(recorded.terminal, 'term_new')
  })

  test('effort 기본은 --effort 를 생략한 경우에만 허용한다', () => {
    select('claude', 'claude-haiku-5-5', '기본')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const args = ['--worktree', worktree, '--', '--agent', 'claude', '--model', 'claude-haiku-5-5']
    const rejected = launch([...args, '--effort', 'medium'], 'bash', false)
    assert.equal(rejected.code, 1, both(rejected))
    const explicitDefault = launch([...args, '--effort', '기본'], 'bash', false)
    assert.equal(explicitDefault.code, 1, both(explicitDefault))
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    assert.equal(launch(args, 'bash', false).code, 0)
  })

  test('resume NEXT 새 터미널은 이전 모델을 물려받고 새 모델은 후보 밖 이유가 필요하다', () => {
    select('claude', 'claude-sonnet-5-5', 'medium')
    recordLaunch(tmp, prior({ agent: 'claude', model: 'claude-sonnet-5-5' }))
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_new', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--task', 'task_1', '--', '--terminal', 'term_new'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    const recorded = JSON.parse(readFileSync(join(tmp, '.orch/state/launch-history.jsonl'), 'utf8'))
    assert.deepEqual([recorded.agent, recorded.model, recorded.effort], ['claude', 'claude-sonnet-5-5', 'medium'])
    select('claude', 'claude-opus-5-5', 'high')
    const raised = launch(['--repo', tmp, '--name', 'raised', '--', '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'high'], 'bash', false)
    assert.equal(raised.code, 1, both(raised))
    assert.match(raised.stderr, /후보 밖/)
  })

  for (const mode of ['task-retry', 'resume-terminal', 'terminal'] as const) {
    test(`옛 선택 줄의 행 누락은 이미 띄운 지시서의 ${mode} 경로에서 호환한다`, () => {
      select()
      writeFileSync(spec, readFileSync(spec, 'utf8').replace('행: impl-explore.', ''))
      env.GIT_CEILING_DIRECTORIES = dirname(tmp)
      spawnSync('git', ['init', '-q', '-b', 'main', tmp], { env })
      writeFileSync(join(tmp, '.gitignore'), '*\n')
      spawnSync('git', ['-C', tmp, 'add', '-f', '.gitignore'], { env })
      spawnSync('git', ['-C', tmp, 'commit', '-qm', 'initial'], { env })
      spawnSync('git', ['-C', tmp, 'update-ref', 'refs/remotes/origin/main', 'HEAD'], { env })
      recordHistory(tmp, prior({ spec }))
      env.SPEC_LINT = fileURLToPath(new URL('../scripts/spec/spec-lint.ts', import.meta.url))
      const terminal = mode === 'resume-terminal' ? 'term_new' : 'term_old'
      state({ next_ids: ['ctx_1'], terminals: mode === 'task-retry' ? [] : [{ handle: terminal, worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
      const args = mode === 'terminal' ? ['--worktree', worktree, '--', '--terminal', terminal]
        : mode === 'resume-terminal' ? ['--repo', tmp, '--task', 'task_1', '--', '--terminal', terminal]
        : ['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium']
      const r = launch(args, 'bash', false)
      assert.equal(r.code, 0, both(r))
      const recorded = readFileSync(join(tmp, '.orch/state/launch-history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1)
      assert.equal(recorded.row, null)
      assert.equal(recorded.retry_of, 'ctx_old')
    })
  }

  for (const mode of ['task-retry', 'resume-terminal', 'terminal'] as const) {
    test(`이전 effort 그대로 ${mode} 하면 새 규칙으로 기존 작업을 막지 않는다`, () => {
      select()
      writeFileSync(spec, readFileSync(spec, 'utf8').replace('행: impl-explore.', '행: impl-planned.'))
      recordHistory(mode === 'terminal' ? worktree : tmp, prior({ spec }))
      state({ next_ids: ['ctx_1'], terminals: mode === 'task-retry' ? [] : [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
      const args = mode === 'terminal' ? ['--worktree', worktree, '--', '--terminal', 'term_old']
        : mode === 'resume-terminal' ? ['--repo', tmp, '--task', 'task_1', '--', '--terminal', 'term_old']
        : ['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium']
      const r = launch(args, 'bash', false)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
    })
  }

  test('재시도에서 effort 를 바꾸면 행의 worker 와 다시 대조한다', () => {
    select('codex', 'gpt-6.1-sol', 'high')
    recordHistory(tmp, prior({ spec }))
    const r = launch(['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'high'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /의 worker: codex gpt-6\.2-sol effort medium/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('옛 지시서라도 모델을 바꿔 재시도하면 행이 필요하다', () => {
    select('claude', 'claude-sonnet-5-5', 'medium')
    writeFileSync(spec, readFileSync(spec, 'utf8').replace('행: impl-explore.', ''))
    recordHistory(tmp, prior({ spec }))
    const r = launch(['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'claude', '--model', 'claude-sonnet-5-5', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /행/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  for (const change of ['effort', 'spec'] as const) {
    test(`옛 선택 줄도 ${change}를 바꿔 재시도하면 행이 필요하다`, () => {
      select('codex', 'gpt-6.1-sol', change === 'effort' ? 'high' : 'medium')
      writeFileSync(spec, readFileSync(spec, 'utf8').replace('행: impl-explore.', ''))
      recordHistory(tmp, prior({ spec: change === 'spec' ? join(tmp, 'previous-spec.md') : spec }))
      const r = launch(['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', change === 'effort' ? 'high' : 'medium'], 'bash', false)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /행/)
      assert.deepEqual(lines('orca orchestration worker-start'), [])
    })
  }

  test('이력의 마지막 손상 줄은 경고하고 정상 dispatch 로 다시 띄운다', () => {
    select('claude', 'claude-opus-5-5', 'high', '후보 밖: 사용자가 지정한 모델.')
    recordHistory(tmp, prior({ agent: 'claude', model: 'claude-opus-5-5' }))
    const file = join(tmp, '.orch/state/launch-history.jsonl')
    writeFileSync(file, readFileSync(file, 'utf8') + '{"dispatch":')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'high'], 'bash', false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /LAUNCH-HISTORY-SKIP/)
    assert.match(readFileSync(file, 'utf8'), /"dispatch":"ctx_1"/)
    assert.equal(launchHistory(tmp).at(-1)?.dispatch, 'ctx_1')
  })

  test('이전 dispatch 의 터미널이 열려 있으면 다른 에이전트를 같은 워크트리에 띄우지 않는다', () => {
    select()
    recordHistory(tmp, prior())
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--task', 'task_1', '--retry-of', 'ctx_old', '--', '--agent', 'codex', '--model', 'gpt-6.1-sol', '--effort', 'medium'], 'bash', false)
    assert.equal(r.code, 1, both(r))
    assert.match(both(r), /터미널이 남아 있다/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('모델 없는 옛 Launch 가 있어도 새 Opus 선택은 후보 밖 이유로 띄운다', () => {
    select('claude', 'claude-opus-5-5', 'high', '후보 밖: 사용자가 지정한 모델.')
    recordLaunch(worktree, { dispatch: 'ctx_old', terminal: null, worktree, run: null })
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'high'], 'bash', false)
    assert.equal(r.code, 0, both(r))
  })
})

describe('띄우기', () => {
  function yamlLaunchSpec(task: string): string {
    return [
      '---', 'version: 1', 'kind: work', 'branch: feat/fake', `common: "${join(tmp, 'spec-common.md')}"`,
      'paths: [src/fixture.ts]', 'worker: {agent: codex, model: m, effort: 기본, row: impl-planned, outside: 테스트 조합, reason: 테스트}',
      'board: {id: work-board-id}', 'loop: {none: 테스트}', 'permissions: [pr-create]', 'pr_base: main',
      '---', '# 시작 경로 확인', '## 할 일', task,
    ].join('\n')
  }

  test('새 워크트리를 만들고 첫 지시 줄에 허락을 싣는다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--name', 'feat', '--base', 'develop', '--run', 'run_x', '--', '--agent', 'codex', '--model', 'm'])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines('make'), [`make --repo ${tmp} --spec ${spec} --name feat --base develop`])
    const start = lines('orca orchestration worker-start')[0]
    assert.ok(start.includes('--run run_x --spec 지시서 '), start)
    assert.ok(start.includes('push 와 draft PR 생성은 사용자가 허락했다.'), start)
    assert.ok(start.includes(`--worktree path:${tmp}/new --agent codex --model m`), start)
    assert.ok(r.stdout.trimEnd().endsWith(`LAUNCHED ctx_1 ${tmp}/new`), r.stdout)
  })

  test('새 형식 지시서의 시작 메시지에 허락과 배정한 PR 본문 위치를 함께 싣는다', () => {
    writeFileSync(spec, yamlLaunchSpec('검증한다.'))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--name', 'feat', '--run', 'run_x', '--', '--agent', 'codex', '--model', 'm'])
    assert.equal(r.code, 0, both(r))
    const start = lines('orca orchestration worker-start')[0]
    assert.match(start, /사용자가 다음 동작을 허락했다\. 이 작업의 PR 생성\(base main\)/)
    assert.match(start, /orch paths tmp.*pr-body-new\.md.*data\/work-board-id\//)
  })

  test('올바르지 않은 YAML이나 직접 지정한 출력 경로는 워크트리를 만들기 전에 거절한다', () => {
    for (const [body, message] of [
      ['---\nversion: 1\n', /1: 프론트매터:.*닫는/],
      [yamlLaunchSpec('PR 본문을 `pr-body-manual.md`에 쓴다.'), /\d+: 작업 경로:/],
    ] as const) {
      writeFileSync(spec, body)
      const result = launch(['--repo', tmp, '--name', 'feat', '--lint-ack', '테스트', '--', ...CODEX])
      assert.equal(result.code, 5, both(result))
      assert.match(both(result), message)
      assert.deepEqual(lines('make'), [])
      assert.deepEqual(lines('orca orchestration worker-start'), [])
    }
  })

  test('--resume-remote 를 워크트리 만들기에 넘긴다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--name', 'feat', '--resume-remote', '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines('make')[0].includes('--resume-remote'))
  })

  test('bash 와 zsh 에서 선택 옵션이 따로인 낱말로 간다', () => {
    // zsh 는 ${run:+--run "$run"} 를 나누지 않아 worker-start 가 Unknown flag --run run_x 로 실패한 일이 있다
    for (const shell of ['bash', 'zsh']) {
      if (!hasShell(shell)) continue
      resetLog()
      rmSync(join(tmp, 'new'), { recursive: true, force: true })
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--repo', tmp, '--name', 'feat', '--base', 'develop', '--run', 'run_x', '--watch', '1', '--', ...CODEX], shell, true, SCRIPT)
      assert.equal(r.code, 0, `${shell}: ${both(r)}`)
      assert.deepEqual(lines('make'), [`make --repo ${tmp} --spec ${spec} --name feat --base develop`])
      const [first] = lines('orca orchestration worker-start')
      assert.ok(first.startsWith('orca orchestration worker-start --run run_x --spec '), first)
      assert.equal(lines('orca orchestration worker-start').length, 1)
    }
  })

  test('--run 과 --base 가 없으면 빈 낱말을 넘기지 않는다', () => {
    for (const shell of ['bash', 'zsh']) {
      if (!hasShell(shell)) continue
      resetLog()
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--repo', tmp, '--name', 'feat', '--', ...CODEX], shell, true, SCRIPT)
      assert.equal(r.code, 0, `${shell}: ${both(r)}`)
      assert.deepEqual(lines('make'), [`make --repo ${tmp} --spec ${spec} --name feat`])
      assert.ok(lines('orca orchestration worker-start')[0].startsWith('orca orchestration worker-start --spec '))
    }
  })

  test('--worktree 는 path: 접두를 받는다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', `path:${worktree}`, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines('orca orchestration worker-start')[0].includes(`--worktree path:${worktree} --agent claude`))
    assert.match(lines('orca orchestration worker-start')[0], /지시서 .*\/\.orch\/worker-specs\/[^ ]+\.md 를 끝까지 읽고/)
    assert.doesNotMatch(lines('orca orchestration worker-start')[0], new RegExp(`지시서 ${spec} 를`))
    assert.ok(lines('orca orchestration worker-start')[0].includes(`원본 지시서 경로(정리용): ${spec}`))
    assert.ok(r.stdout.trimEnd().endsWith(`LAUNCHED ctx_1 ${worktree}`), r.stdout)
  })

  test('워크트리를 만든 뒤 실패하면 이어 띄우는 명령을 알린다', () => {
    for (const shell of ['bash', 'zsh']) {
      if (!hasShell(shell)) continue
      state({ start_fails: true, terminals: [{ handle: 'term_left', title: 'codex hooks review', worktreePath: `${tmp}/new` }] })
      const r = launch(['--repo', tmp, '--name', 'feat', '--run', 'run_x', '--', '--agent', 'codex', '--model', 'gpt 6'], shell, true, SCRIPT)
      assert.equal(r.code, 1, both(r))
      assert.ok(r.stderr.includes(`워크트리는 남아 있다: ${tmp}/new`), r.stderr)
      // 사람이 그대로 붙여 넣는 명령이라 실행 규칙의 꼴(node 와 경고 끄기, 이 파일의 절대경로)이다
      const hint = `  node --disable-warning=ExperimentalWarning ${SCRIPT} --spec ${spec} --worktree ${tmp}/new --run run_x -- --agent codex --model 'gpt 6'`
      assert.ok(r.stderr.split('\n').includes(hint), r.stderr)
      assert.match(r.stderr, /term_left codex hooks review/)
    }
  })

  test('worker-start 가 성공한 뒤의 실패는 이어 띄우는 명령을 알리지 않는다', () => {
    // dispatch 가 이미 떠 있으면 --worktree 로 다시 띄우라고 하지 않는다. 같은 일의 task 가 하나 더 생긴다
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('worktree_creating') } })
    const r = launch(['--repo', tmp, '--name', 'feat', '--watch', '1', '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
  })

  test('기존 워크트리의 실패와 성공은 이어 띄우는 명령을 알리지 않는다', () => {
    state({ start_fails: true })
    let r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    r = launch(['--repo', tmp, '--name', 'feat', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
  })

  test('worktree_creating 에서 시간이 넘으면 멈춤만 알리고 abandon 과 재시도를 하지 않는다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('worktree_creating') } })
    const r = launch(['--worktree', worktree, '--watch', '3', '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(lines('orca orchestration worker-abandon'), [])
    assert.equal(lines('orca orchestration worker-start').length, 1)
    assert.match(r.stdout, /^STALLED-START ctx_1 worktree_creating watch=3s,no-signs-of-life terminal=- screen=unavailable$/m)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
  })

  test('worktree_creating 이어도 heartbeat 가 있으면 abandon 하지 않고 LAUNCHED 다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: { ...shown('worktree_creating'), dispatch: { lastHeartbeatAt: '2026-11-02T08:00:00Z' } } } })
    const r = launch(['--worktree', worktree, '--watch', '1', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines('orca orchestration worker-abandon'), [])
    assert.equal(lines('orca orchestration worker-start').length, 1)
    assert.match(r.stdout, /ctx_1 단계는 worktree_creating 지만 일하는 흔적이 있어\(heartbeat 2026-11-02T08:00:00Z\) 다시 띄우지 않는다/)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  test('worktree_creating 이어도 워크트리가 바뀌었으면 abandon 하지 않는다', () => {
    spawnSync('git', ['init', '-q', worktree], { env })
    spawnSync('git', ['-C', worktree, 'commit', '-q', '--allow-empty', '-m', 'init'], { env })
    // 가짜 worker-show 가 불릴 때 워크트리에 파일이 생긴 것처럼, 첫 worker-show 앞에 미리 바꿔 둘 수 없어 단계 목록을 길게 둔다
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('worktree_creating') }, touch: join(worktree, 'made-by-worker.txt') })
    const r = launch(['--worktree', worktree, '--watch', '1', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines('orca orchestration worker-abandon'), [])
    assert.match(r.stdout, /일하는 흔적이 있어\(워크트리 변경\)/)
  })

  for (const sample of [
    { screen: ['›'], state: 'idle', stalled: true },
    { screen: undefined, state: 'unknown', stalled: true },
    { screen: ['• Working (1s • esc to interrupt)'], state: 'working', stalled: false },
    { screen: ['Do you want to proceed?'], state: 'permission', stalled: false },
  ]) test(`시작 확인 화면 ${sample.state} 의 관측을 남기고 자동 포기하지 않는다`, () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: { ...shown('worktree_creating'), worker: { agentTerminalHandle: 'term_wait' } } }, screen: sample.screen })
    const r = launch(['--worktree', worktree, '--watch', '1', '--', ...CLAUDE])
    assert.equal(r.code, sample.stalled ? 1 : 0, both(r))
    if (sample.stalled) {
      assert.match(r.stdout, new RegExp(`^STALLED-START ctx_1 worktree_creating .*terminal=term_wait screen=${sample.state}$`, 'm'))
      assert.doesNotMatch(r.stdout, /LAUNCHED/)
    } else {
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      assert.match(r.stdout, new RegExp(`터미널 화면 ${sample.state}`))
    }
    assert.deepEqual(lines('orca orchestration worker-abandon'), [])
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('줄인 보기의 stage 키도 단계로 읽는다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: { flat: 'input_accepted' } } })
    const r = launch(['--worktree', worktree, '--watch', '3', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /ctx_1 단계: input_accepted/)
  })

  test('지켜보는 동안 단계가 넘어가면 그대로 둔다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('worktree_creating', 'agent_starting') } })
    const r = launch(['--worktree', worktree, '--watch', '5', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines('orca orchestration worker-abandon'), [])
    assert.match(r.stdout, /ctx_1 단계: agent_starting/)
  })

  describe('띄운 worker 의 기록', () => {
    const recordOf = (dispatch: string) => join(worktree, '.orch/state/launched-workers', `${dispatch}.json`)

    for (const sample of prReadyCases) test(`${sample.name}의 PR 준비 필요 여부를 기록한다`, () => {
      writeFileSync(spec, readFileSync(spec, 'utf8') + '\n' + sample.text)
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--spec', spec, '--worktree', worktree, '--watch', '0', '--', ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      const entry = JSON.parse(readFileSync(recordOf('ctx_1'), 'utf8'))
      assert.equal(entry.completion, sample.skip ? 'none' : undefined)
      assert.equal(launchHistory(worktree).at(-1)?.completion, entry.completion)
    })

    test('--no-pr 는 정리 기록과 영구 이력에 PR 없는 작업을 남긴다', () => {
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: { ...shown('input_accepted'), worker: { agentTerminalHandle: 'term_w' } } } })
      const r = launch(['--spec', spec, '--worktree', worktree, '--run', 'run_a', '--no-pr', '--watch', '0', '--', ...CLAUDE])
      assert.equal(r.code, 0, r.stderr + r.stdout)
      const entry = JSON.parse(readFileSync(join(worktree, '.orch', 'state', 'launched-workers', 'ctx_1.json'), 'utf8'))
      assert.equal(entry.completion, 'none')
      const history = readFileSync(join(worktree, '.orch', 'state', 'launch-history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.equal(history.at(-1).completion, 'none')
    })

    test('LAUNCHED 뒤 dispatch, Task, 터미널, 워크트리, 브랜치, 지시서를 상태 폴더에 남긴다', () => {
      const init = spawnSync('git', ['init', '-q', '-b', 'feature/record', worktree], { env, encoding: 'utf8' })
      assert.equal(init.status, 0, init.stderr)
      state({
        next_ids: ['ctx_1'],
        dispatches: { ctx_1: { ...shown('input_accepted'), worker: { agentTerminalHandle: 'term_w' } } },
      })
      const r = launch(['--worktree', worktree, '--run', 'run_a', '--', ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      const { main_guard, ...saved } = JSON.parse(readFileSync(recordOf('ctx_1'), 'utf8'))
      assert.equal(main_guard.main, null)
      assert.equal(main_guard.target_repo, worktree)
      assert.deepEqual(saved, {
        dispatch: 'ctx_1',
        task: 'task_1',
        terminal: 'term_w',
        branch: 'feature/record',
        worktree,
        run: 'run_a',
        spec: resolve(spec),
        agent: 'claude', model: 'm', effort: null, effective: { candidateOverride: { row: 'impl-planned', agent: 'claude', model: 'm', effort: '기본', reason: '실행 경로 테스트용 가짜 모델' } }, experiment: null,
      })
    })

    test('시간 초과도 재개용 기록을 남기고 같은 Task 의 워크트리를 다시 찾는다', () => {
      const board = join(worktree, '.omc/board.json')
      mkdirSync(dirname(board), { recursive: true })
      writeFileSync(board, JSON.stringify({ items: [] }))
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('worktree_creating') } })
      const r = launch(['--worktree', worktree, '--watch', '3', '--', ...CLAUDE])
      assert.equal(r.code, 1, both(r))
      assert.ok(existsSync(recordOf('ctx_1')))
      assert.ok(!existsSync(recordOf('ctx_2')))
      assert.ok(!existsSync(join(worktree, '.orch/state/launch-history.jsonl')))
      assert.equal(JSON.parse(readFileSync(board, 'utf8')).items[0].status, 'doing')
      resetLog()
      // 사용자가 포기를 결정해 기존 dispatch 를 정리한 뒤 ready Task 를 다시 띄우는 상황이다.
      state({ next_ids: ['ctx_2'], dispatches: { ctx_2: shown('input_accepted') } })
      const resumed = launch(['--repo', worktree, '--task', 'task_1', '--', ...CLAUDE])
      assert.equal(resumed.code, 0, both(resumed))
      assert.match(lines('orca orchestration worker-start')[0], /--task task_1 --worktree path:/)
      assert.doesNotMatch(lines('orca orchestration worker-start')[0], /--retry-of/)
      assert.ok(existsSync(recordOf('ctx_2')))
    })

    test('--terminal 이어 쓰기는 그 터미널을 기록한다', () => {
      state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'])
      assert.equal(r.code, 0, both(r))
      assert.equal(JSON.parse(readFileSync(recordOf('ctx_1'), 'utf8')).terminal, 'term_old')
    })

    test('기존 활성 터미널은 맥 상태가 닫히고 상한에 차도 이어 쓴다', () => {
      env.ORCH_CAPACITY_FORCE = 'memory'
      writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 1 } }))
      state({
        capacity_runs: [{ id: 'other_run' }],
        workers: [{ dispatchId: 'ctx_old', workerState: 'ready', agentTerminalHandle: 'term_old' }],
        next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }],
        dispatches: { ctx_1: shown('input_accepted') },
      })
      const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
      assert.match(lines('orca orchestration worker-start')[0], /--terminal term_old/)
    })

    test('기록하지 못해도 LAUNCHED 와 종료 코드는 그대로다', () => {
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      writeFileSync(join(worktree, '.orch'), '폴더가 아니라 파일이다')
      const r = launch(['--worktree', worktree, '--', ...CODEX])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      assert.match(r.stderr, /띄운 worker 를 기록하지 못했다/)
    })

    test('Claude 지시서 복사에 실패하면 원본 경로로 띄우고 경고한다', () => {
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      writeFileSync(join(worktree, '.orch'), '폴더가 아니라 파일이다')
      const r = launch(['--worktree', worktree, '--', ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /지시서 복사에 실패해 원본 경로로 띄운다/)
      assert.ok(lines('orca orchestration worker-start')[0].includes(`지시서 ${spec} 를 끝까지 읽고`))
    })
  })

  test('worker-start 의 오류 code 와 message 를 한 줄로 낸다', () => {
    state({ start_error_obj: { code: 'invalid_argument', message: 'Agent claude model haiku does not support effort low.' } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'haiku', '--effort', 'low'])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^worker-start 오류: invalid_argument: Agent claude model haiku does not support effort low\.$/m)
  })

  test('실패한 worker-start 는 다시 띄우지 않는다', () => {
    state({ start_fails: true })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })
})

describe('Orca 의 워크트리 인식', () => {
  test('Orca 에 등록되지 않은 저장소면 번호 예약과 워크트리를 만들기 전에 등록 명령을 안내하고 멈춘다', () => {
    writeFileSync(spec, '# 일\n\n브랜치: `feat/x`\n허락: push 는 허락했다.\n번호 예약: sql analysis-api x\n')
    const reserve = join(tmp, 'reserve.sh')
    writeFileSync(reserve, 'echo "reserve $*" >> "$FAKE_LOG"\n')
    env.RESERVE_MIGRATION = reserve
    state({ next_ids: ['ctx_1'], repo_missing: true })
    const r = launch(['--repo', worktree, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /저장소가 Orca 에 등록되지 않았다/)
    assert.ok(r.stderr.includes(`orca repo add --path ${worktree}`), r.stderr)
    assert.deepEqual(lines('make '), [])
    assert.deepEqual(lines('reserve '), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    assert.ok(!readFileSync(spec, 'utf8').includes('orch-reserved'))
  })

  test('등록 여부를 읽지 못하면 경고하고 띄운다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, repo_show_fails: true })
    const r = launch(['--repo', worktree, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /등록됐는지 확인하지 못해 그대로 진행한다/)
    assert.equal(lines('make ').length, 1)
  })

  test('orca worktree list 에 보일 때까지 기다린다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, worktree_lists: [[], [], [worktree]] })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(lines('orca worktree list').length, 3)
    assert.match(r.stderr, /알아보기까지 2초 기다렸다/)
  })

  test('기다린 초는 옛 명령의 :g 꼴로 낸다', () => {
    // 0.1 을 세 번 더하면 0.30000000000000004 다. 옛 명령은 0.3 으로 냈다
    env.LAUNCH_WT_POLL = '0.1'
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, worktree_lists: [[], [], [], [worktree]] })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /^Orca 가 워크트리를 알아보기까지 0\.3초 기다렸다$/m)
  })

  test('끝까지 보이지 않으면 띄우지 않고 멈춘다', () => {
    state({ next_ids: ['ctx_1'], worktree_lists: Array.from({ length: 20 }, () => []) })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /Orca 가 워크트리를 알아보지 못했다/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('알아보지 못하면 표시 설정과 사용자 조치를 알린다', () => {
    const repo = join(tmp, 'proj')
    const git = (...args: string[]) => assert.equal(spawnSync('git', args, { env }).status, 0, args.join(' '))
    git('init', '-q', repo)
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'i')
    const wt = join(tmp, 'elsewhere', 'x')
    git('-C', repo, 'worktree', 'add', '-q', '-b', 'b', wt)
    state({ next_ids: ['ctx_1'], worktree_lists: Array.from({ length: 20 }, () => []), visibility: 'hide' })
    const r = launch(['--worktree', wt, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`만든 경로: ${wt}`), r.stderr)
    assert.match(r.stderr, /externalWorktreeVisibility: hide/)
    assert.ok(r.stderr.includes(`orca repo set --repo path:${repo} --external-worktree-visibility show`), r.stderr)
    assert.deepEqual(lines('orca repo set'), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('selector_not_found 는 한 번 다시 부른다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, start_errors: ['selector_not_found'] })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(lines('orca orchestration worker-start').length, 2)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  test('selector_not_found 가 두 번이면 실패하고 다른 오류는 다시 부르지 않는다', () => {
    state({ next_ids: ['ctx_1'], start_errors: ['selector_not_found', 'selector_not_found'] })
    let r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.equal(lines('orca orchestration worker-start').length, 2)
    resetLog()
    state({ next_ids: ['ctx_1'], start_errors: ['agent_not_found'] })
    r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })
})

describe('before-launch 와 worker-launched', () => {
  let proj: string
  let hookWt: string

  // 핸들러를 둘 임시 저장소와, 그 저장소의 워크트리를 만드는 가짜 make-worktree. origin 이 없어 origin/HEAD 도 없다.
  beforeEach(() => {
    proj = join(tmp, 'proj')
    hookWt = join(tmp, 'hookwt')
    const git = (...args: string[]) => assert.equal(spawnSync('git', args, { env }).status, 0, args.join(' '))
    git('init', '-q', '-b', 'main', proj)
    git('-C', proj, 'commit', '-q', '--allow-empty', '-m', 'init')
    const make = join(tmp, 'make-hook-worktree.sh')
    writeFileSync(make, `echo "make $*" >> "$FAKE_LOG"\ngit -C ${proj} worktree add -q -b feature/hook ${hookWt} >/dev/null 2>&1 || exit 1\necho ${hookWt}\n`)
    env.MAKE_WORKTREE = make
  })

  function handler(event: string, body: string): void {
    const dir = join(proj, '.orch/hooks')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${event}.ts`), body)
  }

  // 받은 stdin 을 capture 에 쓰고 code 로 끝나는 핸들러
  function capture(event: string, code: number): string {
    const file = join(tmp, `${event}.json`)
    handler(event, `import { readFileSync, writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(file)}, readFileSync(0, 'utf8'))\nprocess.exitCode = ${code}\n`)
    return file
  }

  function launchNew(extra: string[] = [], passthru = ['--agent', 'claude', '--model', 'claude-sonnet', '--effort', 'medium']): Launch {
    return launch(['--repo', proj, '--name', 'hook', ...extra, '--', ...passthru])
  }

  // 로그 줄에서 명령 이름만 남긴다. 호출 순서를 본다.
  function order(): string[] {
    return lines('')
      .filter((line) => line)
      .map((line) => line.split(' ').slice(0, line.startsWith('orca ') ? 3 : 2).join(' '))
  }

  test('핸들러가 없으면 호출 순서가 그대로이고 0 이다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(order(), [
      'orca account list', 'orca orchestration worker-list', 'orca orchestration task-list', 'orca account list',
      // 워크트리를 만들기 전에 저장소가 Orca 에 등록됐는지 본다
      'orca repo show', 'orca orchestration run-list', 'orca terminal list',
      'make --repo', 'orca worktree list', 'orca account list', 'orca orchestration worker-start', 'orca orchestration worker-show',
    ])
    assert.doesNotMatch(r.stdout, /HOOK-/)
  })

  test('before-launch 가 10 으로 거부하면 띄우지 않고 워크트리는 남긴다', () => {
    handler('before-launch', "console.log('동시 worker 상한을 넘었다')\nprocess.exitCode = 10\n")
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^HOOK-REJECT before-launch 동시 worker 상한을 넘었다$/m)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    assert.deepEqual(lines('orca worktree list'), [])
    assert.ok(existsSync(hookWt))
    assert.ok(r.stderr.includes(`워크트리는 남아 있다: ${hookWt}`), r.stderr)
  })

  test('before-launch 가 1 로 끝나면 거부처럼 멈춘다', () => {
    handler('before-launch', 'process.exitCode = 1\n')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^HOOK-FAIL before-launch 1$/m)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('before-launch 가 잡지 않은 예외로 죽어도 거부처럼 멈춘다', () => {
    handler('before-launch', "throw new Error('핸들러가 죽었다')\n")
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^HOOK-FAIL before-launch 1$/m)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('before-launch 입력에 워크트리, 지시서, 브랜치, 에이전트, --base 가 든다', () => {
    const file = capture('before-launch', 0)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew(['--base', 'develop', '--run', 'run_x'])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(input.worker, { task: null, dispatch: null, terminal: null, worktree: hookWt, spec })
    assert.equal(input.branch, 'feature/hook')
    assert.deepEqual([input.agent, input.model, input.effort], ['claude', 'claude-sonnet', 'medium'])
    assert.equal(input.base, 'develop')
    assert.equal(input.run, 'run_x')
    assert.equal(input.repo, proj)
    assert.equal(input.event, 'before-launch')
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('--worktree 로 부르면 그 워크트리의 주 checkout 핸들러가 받고 --terminal 이 입력에 든다', () => {
    spawnSync('git', ['-C', proj, 'worktree', 'add', '-q', '-b', 'feature/old', hookWt], { env })
    const file = capture('before-launch', 0)
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: hookWt }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', hookWt, '--', '--terminal', 'term_old'])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(input.repo, proj)
    assert.deepEqual(input.worker, { task: null, dispatch: null, terminal: 'term_old', worktree: hookWt, spec })
    assert.equal(input.branch, 'feature/old')
    assert.deepEqual([input.agent, input.model, input.effort], [null, null, null])
  })

  test('worker-launched 가 실패해도 0 이고 입력의 dispatch 는 LAUNCHED 의 id 다', () => {
    const file = capture('worker-launched', 1)
    state({
      next_ids: ['ctx_1'],
      dispatches: { ctx_1: { ...shown('input_accepted'), worker: { agentTerminalHandle: 'term_w' } } },
    })
    const r = launchNew()
    assert.equal(r.code, 0, both(r))
    const launched = r.stdout.indexOf(`LAUNCHED ctx_1 ${hookWt}`)
    const failed = r.stdout.search(/^HOOK-FAIL worker-launched 1$/m)
    assert.ok(launched >= 0 && failed > launched, r.stdout)
    const input = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(input.worker, { task: 'task_1', dispatch: 'ctx_1', terminal: 'term_w', worktree: hookWt, spec })
    assert.equal(input.event, 'worker-launched')
    assert.equal(input.branch, 'feature/hook')
  })

  test('시작 확인 시간이 넘어도 worker-launched 를 내고 종료 코드 1 을 유지한다', () => {
    const file = capture('worker-launched', 1)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: { ...shown('worktree_creating'), worker: { agentTerminalHandle: 'term_w' } } } })
    const r = launchNew(['--watch', '1'])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STALLED-START ctx_1 /m)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).worker.terminal, 'term_w')
    assert.ok(existsSync(join(proj, '.orch/state/launched-workers/ctx_1.json')))
  })

  // Orca 실패 receipt 의 꼴. 사람 대기면 blockedReason 이 붙는다
  const failedReceipt = (blockedReason: string | null) => ({
    runId: 'run_1', taskId: 'task_9', dispatchId: 'ctx_9', state: 'failed', stage: 'awaiting_agent', failedStage: 'awaiting_agent',
    ...(blockedReason ? { blockedReason } : {}), launch: { terminalHandle: 'term_9' }, effects: [], residualResources: [],
  })

  test('첫 화면의 신뢰 대기로 끝난 시작은 사람 대기로 알리고 기록과 worker-launched 를 남긴다', () => {
    const file = capture('worker-launched', 0)
    state({ start_fail_receipt: failedReceipt('agent-trust-workspace') })
    env.ORCH_OUTPUT = 'short'
    const r = launchNew([], ['--agent', 'grok', '--model', 'grok-5'])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, new RegExp(`^LAUNCH-WAITING-PERSON ctx_9 term_9 ${hookWt} agent-trust-workspace$`, 'm'))
    assert.match(r.stdout, /^START-FAIL /m)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
    assert.match(r.stderr, /사람의 선택을 기다린다/)
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).worker.dispatch, 'ctx_9')
    assert.equal(readLaunch(proj, 'ctx_9')?.task, 'task_9')
  })

  test('사람 대기가 아닌 시작 실패도 dispatch 를 기록해 --retry-of 로 같은 Task 를 다시 띄운다', () => {
    const file = capture('worker-launched', 0)
    state({ start_fail_receipt: failedReceipt(null) })
    const r = launchNew()
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stdout, /LAUNCH-WAITING-PERSON/)
    assert.match(r.stderr, /다시 띄우려면 --task task_9 --retry-of ctx_9 를 준다/)
    assert.equal(existsSync(file), false)
    assert.equal(readLaunch(proj, 'ctx_9')?.worktree, hookWt)
    assert.equal(readLaunch(proj, 'ctx_9')?.run, 'run_1')
    state({ next_ids: ['ctx_10'], dispatches: { ctx_10: shown('input_accepted') } })
    const retry = launch(['--repo', proj, '--task', 'task_9', '--retry-of', 'ctx_9', '--', '--agent', 'claude', '--model', 'claude-sonnet', '--effort', 'medium'])
    assert.equal(retry.code, 0, both(retry))
    assert.match(lines('orca orchestration worker-start').at(-1)!, /--task task_9 --retry-of ctx_9 --worktree path:/)
  })

  test('grok worker 는 첫 지시에 저장소 AGENTS.md 를 읽으라는 문장을 받고, 개인 지침 폴더 설정이 없으면 경고한다', () => {
    writeFileSync(join(proj, 'AGENTS.md'), '# 규칙\n')
    spawnSync('git', ['-C', proj, 'add', 'AGENTS.md'], { env })
    spawnSync('git', ['-C', proj, 'commit', '-q', '-m', 'agents'], { env })
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    env.GROK_HOME = join(tmp, 'grok-home')
    const r = launchNew([], ['--agent', 'grok', '--model', 'grok-5'])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines('orca orchestration worker-start')[0].includes(`일을 시작하기 전에 ${join(hookWt, 'AGENTS.md')} 를 읽고 따른다.`))
    assert.match(r.stderr, /^경고: Grok 이 개인 지침 폴더를 읽지 않는다/m)
  })

  test('dispatch 가 없는 시작 실패는 기록을 남기지 않는다', () => {
    state({ start_fails: true })
    const r = launchNew()
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /--retry-of/)
    assert.equal(existsSync(join(proj, '.orch/state/launched-workers')), false)
  })

  test('--base 의 origin/ 은 떼고 핸들러에 넘긴다', () => {
    const file = capture('before-launch', 0)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew(['--base', 'origin/develop'])
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).base, 'develop')
  })

  test('worker-launched 를 내다 예외가 나도 LAUNCHED 뒤라 0 이고 이유를 stderr 에 남긴다', () => {
    // state 자리에 파일이 있어 이벤트 실행기가 기록과 잠금을 쓰지 못한다. 설정 오류가 아닌 예외다
    handler('worker-launched', 'process.exitCode = 0\n')
    writeFileSync(join(proj, '.orch/state'), '')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
    assert.match(r.stderr, /^launch-worker: worker-launched 를 내지 못했다: .+/m)
  })

  test('--base 가 없고 origin/HEAD 도 없으면 base 는 빈 문자열이다', () => {
    const file = capture('before-launch', 0)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 0, both(r))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).base, '')
  })

  test('before-launch 의 설정 파일 오류는 띄우기 전에 2 다', () => {
    handler('before-launch', 'process.exitCode = 0\n')
    writeFileSync(join(proj, '.orch/config.json'), JSON.stringify({ hooks: { timeouts: { 'before-launch': -1 } } }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /hooks\.timeouts/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('worker-launched 의 설정 파일 오류는 LAUNCHED 뒤라 종료 코드를 바꾸지 않는다', () => {
    // 띄운 뒤 2 로 끝나면 코디네이터가 띄우기 실패로 읽고 같은 일을 다시 띄운다
    handler('worker-launched', 'process.exitCode = 0\n')
    writeFileSync(join(proj, '.orch/config.json'), JSON.stringify({ hooks: { timeouts: { 'worker-launched': 'x' } } }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launchNew()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
    assert.match(r.stderr, /worker-launched 를 내지 못했다: .*hooks\.timeouts/)
  })
})


test('LAUNCHED 뒤 지시서의 id, 제목과 마일스톤 단계로 항목을 만들고 할 일 줄은 올리지 않으며 기존 단계는 보존한다', () => {
  const file = join(worktree, '.omc', 'board.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [] }))
  writeFileSync(spec, '# 자동 갱신\n허락: PR 생성\n보드 항목 id: `board-id`\n\n## 할 일\n1. 구현\n   설명\n2. 검증\n\n## 완료\n1. 다른 절\n')
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  let item = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.equal(item.id, 'board-id')
  assert.equal(item.title, '자동 갱신')
  assert.equal(item.worktree, 'wt')
  assert.equal(item.status, 'doing')
  assert.deepEqual(item.details, [{ text: '1. PR 머지', done: false }])
  assert.equal(item.stages, 'merge=1')
  item.details[0].done = true
  writeFileSync(file, JSON.stringify({ items: [item] }))
  state({ next_ids: ['ctx_2'] })
  assert.equal(launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX]).code, 0)
  item = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.equal(item.details[0].done, true)
})


for (const mode of ['auto', 'ask', 'none', 'no-id', 'no-board', 'board-fails', 'record-fails', 'stalled', 'unrelated', 'other-step']) {
  test(`단계 띄운 기록은 보드 갱신과 별개로 남긴다: ${mode}`, () => {
    const init = spawnSync('git', ['init', '-b', 'feat/next', worktree], { env, encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    writeFileSync(join(worktree, '.git/info/exclude'), '/.omc/\n/.orch/\n')
    const file = join(worktree, '.omc/board.json')
    const step = `2. ${mode === 'ask' ? '[ask] ' : mode === 'none' ? '' : '[auto] '}PR2 (계획: docs/p)`
    if (mode !== 'no-board') {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ items: [{ id: 'board-id', status: 'doing', details: [{ text: '1. PR1', done: true }, { text: step, done: false }] }] }))
    }
    writeFileSync(spec, `# 다음 일\n허락: push\n브랜치: feat/next\n${mode === 'no-id' ? '' : '보드 항목 id: board-id\n'}${mode === 'unrelated' ? '' : `자동 진행 단계: ${mode === 'other-step' ? 3 : 2}\n`}\n## 할 일\n1. 구현\n`)
    const record = join(worktree, '.orch/state/step-launches.jsonl')
    if (mode === 'record-fails') mkdirSync(record, { recursive: true })
    if (mode === 'board-fails') {
      const bin = join(tmp, 'board-fails.ts')
      const real = fileURLToPath(new URL('../../../extensions/work-board/bin/board.ts', import.meta.url))
      writeFileSync(bin, `import {spawnSync} from 'node:child_process'; if(process.argv[2]!=='steps') process.exit(1); const r=spawnSync(process.execPath,[${JSON.stringify(real)},...process.argv.slice(2)],{stdio:'inherit'}); process.exit(r.status);`)
      env.BOARD_BIN = bin
    }
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown(mode === 'stalled' ? 'worktree_creating' : 'input_accepted') } })
    const r = launch(['--worktree', worktree, '--watch', mode === 'stalled' ? '1' : '0', '--', ...CODEX])
    assert.equal(r.code, ['stalled', 'no-id'].includes(mode) ? 1 : 0, both(r))
    if (mode === 'no-id') { assert.match(r.stderr, /보드 항목 id/); assert.deepEqual(lines('orca orchestration worker-start'), []) }
    if (['auto', 'board-fails', 'stalled'].includes(mode)) {
      const rows = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.equal(rows.length, 1)
      assert.deepEqual({ ...rows[0], at: undefined }, { at: undefined, item: 'board-id', number: 2, step, dispatch: 'ctx_1', branch: 'feat/next' })
    } else if (mode === 'record-fails') {
      assert.match(r.stdout, /^LAUNCHED /m)
      assert.match(r.stderr, /띄운 단계 기록을 남기지 못했다/)
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].status, 'doing')
    } else assert.equal(existsSync(record), false)
  })
}

test('설정이 보드를 가리키는데 파일이 없으면 LAUNCHED 는 두고 알린다', () => {
  mkdirSync(join(worktree, '.orch'), { recursive: true })
  writeFileSync(join(worktree, '.orch', 'config.json'), JSON.stringify({ finish: { board: '.omc/board.json' } }))
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
  assert.match(r.stderr, /보드를 갱신하지 못했다: 설정 파일에 finish\.board 이 있지만 보드 파일이 없다/)
  assert.equal(existsSync(join(worktree, '.omc', 'board.json')), false)
})

test('설정에 보드가 없고 파일도 없으면 알리지 않는다', () => {
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드/)
})

test('항목 id 가 없으면 --name 을 쓰고 단계가 없으면 기본 단계를 둔다', () => {
  env.HOME = tmp
  const file = join(tmp, '.omc', 'board.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [] }))
  state({ next_ids: ['ctx_1'] })
  const r = launch(['--repo', tmp, '--name', 'example', '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  const item = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.equal(item.id, 'example')
  assert.equal(item.details.length, 1)
  assert.equal(item.worktree, 'new')
})

test('지시서에 항목 id 가 없으면 같은 워크트리의 끝나지 않은 항목을 이어 쓰고 새 항목을 만들지 않는다', () => {
  const file = join(worktree, '.omc', 'board.json')
  mkdirSync(dirname(file), { recursive: true })
  const first = { id: 'first', title: '처음 일', status: 'doing', worktree: 'wt', details: [{ text: '1. 구현', done: true }, { text: '2. 머지', done: false }] }
  writeFileSync(file, JSON.stringify({ items: [{ id: 'old', status: 'done', worktree: 'wt' }, first] }))
  writeFileSync(spec, '# 충돌 풀기\n허락: push\n\n## 할 일\n1. base 합치기\n')
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  const items = JSON.parse(readFileSync(file, 'utf8')).items
  assert.deepEqual(items.map((i: { id: string }) => i.id), ['old', 'first'])
  assert.deepEqual(items[1].details, first.details)
  assert.equal(items[1].worktree, 'wt')
  assert.equal(items[1].title, '처음 일')
})

test('보드 항목 id 가 가리키는 끝나지 않은 항목은 제목과 단계를 그대로 두고 워크트리와 브랜치만 바꾼다', () => {
  const file = join(worktree, '.omc', 'board.json')
  mkdirSync(dirname(file), { recursive: true })
  const milestone = { id: 'chart', title: '차트 코드별 분리', status: 'doing', worktree: 'old-wt', details: [{ text: '1. 구현', done: true }, { text: '2. 머지', done: false }] }
  writeFileSync(file, JSON.stringify({ items: [milestone] }))
  writeFileSync(spec, '# PR #9 를 develop 과 합친다\n허락: push\n보드 항목 id: chart\n\n## 할 일\n1. develop 합치기\n2. push\n')
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
  const items = JSON.parse(readFileSync(file, 'utf8')).items
  assert.equal(items.length, 1)
  assert.equal(items[0].title, '차트 코드별 분리')
  assert.equal(items[0].status, 'doing')
  assert.equal(items[0].worktree, 'wt')
  assert.deepEqual(items[0].details, milestone.details)
})

test('보드 항목 id 뒤에 설명이 붙어도 공백 앞 첫 토큰의 항목을 이어 쓰고 가짜 항목을 만들지 않는다', () => {
  const file = join(worktree, '.omc', 'board.json')
  mkdirSync(dirname(file), { recursive: true })
  const milestone = { id: '326-eval-resume', title: '평가 이어하기', status: 'doing', worktree: 'old-wt', details: [{ text: '1. 구현', done: true }, { text: '2. 머지', done: false }] }
  writeFileSync(file, JSON.stringify({ items: [milestone] }))
  writeFileSync(spec, '# 5단계\n허락: push\n보드 항목 id: 326-eval-resume (이 PR 은 5단계)\n\n## 할 일\n1. 구현\n')
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
  const items = JSON.parse(readFileSync(file, 'utf8')).items
  assert.deepEqual(items.map((i: { id: string }) => i.id), ['326-eval-resume'])
  assert.equal(items[0].worktree, 'wt')
  assert.deepEqual(items[0].details, milestone.details)
})

test('보드 항목 id 뒤에 설명이 붙었는데 그 id 가 보드에 없으면 항목을 만들지 않고 알린다', () => {
  const file = join(worktree, '.omc', 'board.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [] }))
  writeFileSync(spec, '# 5단계\n허락: push\n보드 항목 id: 327-trace (이 PR 은 5단계)\n\n## 할 일\n1. 구현\n')
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.match(r.stderr, /보드를 갱신하지 못했다: .*327-trace.*보드에 없고 뒤에 설명이 붙어/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items, [])
})

test('단계도 진행률도 없는 기존 항목은 단계를 더하지 않고 status 도 그대로 둔다', () => {
  const file = join(worktree, '.omc', 'board.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ items: [{ id: 'later', title: '나중 일', status: 'wait' }] }))
  writeFileSync(spec, '# 다른 제목\n허락: push\n보드 항목 id: later\n\n## 할 일\n1. 구현\n')
  state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
  const [item] = JSON.parse(readFileSync(file, 'utf8')).items
  assert.equal(item.title, '나중 일')
  assert.equal(item.status, 'wait')
  assert.equal(item.worktree, 'wt')
  assert.equal('details' in item, false, JSON.stringify(item))
})

describe('리뷰 worker 준비', () => {
  let proj: string
  let reviewWt: string
  let prHead: string
  const git = (...args: string[]): string => {
    const done = spawnSync('git', args, { env, encoding: 'utf8' })
    assert.equal(done.status, 0, `${args.join(' ')}: ${done.stderr}`)
    return done.stdout.trim()
  }

  // origin 에 main 과 PR head(refs/pull/5/head)를 두고, 지시서의 브랜치로 origin/main 위에 워크트리를 만드는 가짜 make-worktree
  beforeEach(() => {
    const origin = join(tmp, 'origin.git')
    proj = join(tmp, 'proj')
    reviewWt = join(tmp, 'hookwt')
    git('init', '-q', '--bare', '-b', 'main', origin)
    git('clone', '-q', origin, proj)
    git('-C', proj, 'commit', '-q', '--allow-empty', '-m', 'init')
    git('-C', proj, 'push', '-q', 'origin', 'main')
    git('-C', proj, 'commit', '-q', '--allow-empty', '-m', 'pr 5')
    prHead = git('-C', proj, 'rev-parse', 'HEAD')
    git('-C', proj, 'push', '-q', 'origin', 'HEAD:refs/pull/5/head')
    git('-C', proj, 'reset', '-q', '--hard', 'origin/main')
    const make = join(tmp, 'make-review-worktree.sh')
    writeFileSync(make, `echo "make $*" >> "$FAKE_LOG"\ngit -C ${proj} worktree add -q -b review/pr-5 ${reviewWt} origin/main >/dev/null 2>&1 || exit 1\necho ${reviewWt}\n`)
    env.MAKE_WORKTREE = make
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  })

  function reviewSpec(pr: number): void {
    writeFileSync(spec, `# PR #${pr} 리뷰\n\n리뷰 PR: #${pr}\n브랜치: \`review/pr-${pr}\`\n허락: 리뷰 회신까지 허락했다.\n`)
  }

  function config(value: Record<string, unknown>): void {
    mkdirSync(join(proj, '.orch'), { recursive: true })
    writeFileSync(join(proj, '.orch', 'config.json'), JSON.stringify(value))
  }

  function launchReview(): Launch {
    return launch(['--repo', proj, '--name', 'review-pr-5', '--', ...CLAUDE])
  }

  test('리뷰 PR 줄이 있으면 워크트리를 PR head 에 detached 로 두고 공유 저장소에 pr-N 브랜치를 만들지 않는다', () => {
    reviewSpec(5)
    const r = launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^REVIEW-CHECKOUT #5 ${prHead}$`, 'm'))
    assert.equal(git('-C', reviewWt, 'rev-parse', 'HEAD'), prHead)
    assert.equal(git('-C', reviewWt, 'branch', '--show-current'), '')
    assert.equal(spawnSync('git', ['-C', proj, 'rev-parse', '--verify', '-q', 'refs/heads/pr-5'], { env }).status, 1)
    assert.doesNotMatch(r.stdout, /REVIEW-PREPARE/)
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('한도로 같아진 리뷰 제공자를 표시하고 같은 Task 의 다음 선택으로 갱신한다', () => {
    reviewSpec(5)
    const args = ['--agent', 'codex', '--model', 'gpt-6.2-sol', '--effort', 'medium']
    writeFileSync(spec, readFileSync(spec, 'utf8') + 'worker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: review. 이유: 다른 제공자.\n')
    env.GH = linkBin(tmp, 'gh', 'console.log(JSON.stringify({ headRefName: "feat/impl", url: "https://github.com/o/r/pull/5" }))')
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, 'codex-home')
    const accounts = { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } } }
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    recordHistory(proj, {
      dispatch: 'ctx_impl', task: 'task_impl', run: null, terminal: null, at: '2026-11-20T00:00:00.000Z',
      branch: 'feat/impl', worktree, spec, title: '구현', agent: 'claude', model: 'opus', effort: 'medium',
      row: 'impl-explore', retry_of: null,
    })
    state({ accounts, next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const result = launch(['--repo', proj, '--name', 'review-pr-5', '--', ...args], 'bash', false)
    assert.equal(result.code, 0, both(result))
    const file = git('-C', reviewWt, 'rev-parse', '--git-path', 'orch-review-launch.json')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { repo: 'o/r', pr: 5, sameProviderDueToLimit: true })
    assert.equal(existsSync(git('-C', proj, 'rev-parse', '--path-format=absolute', '--git-path', 'orch-review-launch.json')), false)
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 0)
    state({ accounts, next_ids: ['ctx_2'], dispatches: { ctx_2: shown('input_accepted') } })
    const retried = launch(['--repo', proj, '--task', 'task_1', '--', ...args], 'bash', false)
    assert.equal(retried.code, 0, both(retried))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).sameProviderDueToLimit, false)
  })

  // PR 전 검증 지시서(lib/review.ts 의 「PR 전 검증」)의 검증 대상 줄. 구현 브랜치 feat/impl 의 끝은 prHead 다
  function verifySpec(target: string): void {
    git('-C', proj, 'push', '-q', 'origin', `${prHead}:refs/heads/feat/impl`)
    writeFileSync(spec, `# 인수 검증\n\nworker 역할: 검증\n검증 대상: ${target}\n브랜치: \`verify/impl\`\n허락: 검증만 한다.\n`)
  }

  test('PR 전 검증 지시서의 검증 대상 줄이 있으면 워크트리를 그 브랜치 끝이나 적은 커밋에 detached 로 둔다', () => {
    verifySpec('`feat/impl`')
    const r = launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^VERIFY-CHECKOUT feat/impl ${prHead}$`, 'm'))
    assert.equal(git('-C', reviewWt, 'rev-parse', 'HEAD'), prHead)
    assert.equal(git('-C', reviewWt, 'branch', '--show-current'), '')
    assert.equal(git('-C', proj, 'for-each-ref', 'refs/orch/'), '')
  })

  test('검증 대상 커밋이 그 브랜치에 없거나 줄 꼴이 틀리면 띄우지 않는다', () => {
    const base = git('-C', proj, 'rev-parse', 'origin/main')
    verifySpec(`\`feat/impl\` ${base}`)
    const ok = launchReview()
    assert.equal(ok.code, 0, both(ok))
    // 워크트리가 origin/main 위에 만들어져 이미 그 커밋이어도 브랜치에서 떼어 detached 로 둔다
    assert.match(ok.stdout, new RegExp(`^VERIFY-CHECKOUT feat/impl ${base}$`, 'm'))
    assert.equal(git('-C', reviewWt, 'branch', '--show-current'), '')
    git('-C', proj, 'worktree', 'remove', '--force', reviewWt)
    git('-C', proj, 'branch', '-D', 'review/pr-5')
    state({ next_ids: ['ctx_2'], dispatches: { ctx_2: shown('input_accepted') } })
    verifySpec(`\`main\` ${prHead}`)
    const off = launchReview()
    assert.equal(off.code, 1, both(off))
    assert.match(off.stderr, new RegExp(`검증 대상 커밋 ${prHead} 이 main 에 없다`))
    verifySpec('feat/impl 그리고 더')
    const bad = launch(['--repo', proj, '--name', 'verify-bad', '--', ...CLAUDE])
    assert.equal(bad.code, 2, both(bad))
    assert.match(bad.stdout + bad.stderr, /거부: 검증 대상 줄은/)
  })

  test('review.prepare 를 PR head 의 워크트리에서 한 번 돌리고 결과 코드를 낸다', () => {
    reviewSpec(5)
    const seen = join(tmp, 'prepare.txt')
    config({ review: { prepare: `echo "$ORCH_REVIEW_PR $(pwd -P) $(git rev-parse HEAD)" >> ${seen}` } })
    const r = launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^REVIEW-PREPARE 0$/m)
    assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n'), [`5 ${realpathSync(reviewWt)} ${prHead}`])
  })

  test('review.prepare 가 실패해도 경고하고 띄운다', () => {
    reviewSpec(5)
    config({ review: { prepare: 'echo 생성기 실패; exit 3' } })
    const r = launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^REVIEW-PREPARE 3$/m)
    assert.match(r.stderr, /생성기 실패/)
    assert.match(r.stderr, /경고: 리뷰 생성물 준비가 종료 코드 3 로 끝났다/)
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('PR head 를 받지 못하면 띄우지 않고 1 이며 임시 ref 를 남기지 않는다', () => {
    reviewSpec(9)
    const r = launchReview()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /리뷰 PR head 를 받지 못했다\(#9\)/)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    assert.equal(git('-C', proj, 'for-each-ref', 'refs/orch/'), '')
  })

  test('PR head 를 받지 못해 멈춘 워크트리를 --worktree 로 다시 띄우면 PR head 로 옮긴 뒤 띄운다', () => {
    reviewSpec(9)
    assert.equal(launchReview().code, 1)
    // 그사이 PR head 가 생겼다(일시 장애가 풀린 것과 같다)
    git('-C', proj, 'push', '-q', 'origin', `${prHead}:refs/pull/9/head`)
    const r = launch(['--worktree', reviewWt, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^REVIEW-CHECKOUT #9 ${prHead}$`, 'm'))
    assert.equal(git('-C', reviewWt, 'rev-parse', 'HEAD'), prHead)
  })

  test('이미 PR head 에 놓인 워크트리를 다시 띄우면 준비 명령을 다시 돌리지 않는다', () => {
    reviewSpec(5)
    const seen = join(tmp, 'prepare.txt')
    config({ review: { prepare: `echo run >> ${seen}` } })
    assert.equal(launchReview().code, 0)
    state({ next_ids: ['ctx_2'], dispatches: { ctx_2: shown('input_accepted') } })
    const r = launch(['--worktree', reviewWt, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^REVIEW-CHECKOUT #5 ${prHead} 이미 준비됨$`, 'm'))
    assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n'), ['run'])
  })

  test('워크트리에 커밋 안 된 변경이 있으면 PR head 로 옮기지 않고 1 이다', () => {
    reviewSpec(9)
    assert.equal(launchReview().code, 1)
    git('-C', proj, 'push', '-q', 'origin', `${prHead}:refs/pull/9/head`)
    writeFileSync(join(reviewWt, 'local.txt'), 'x')
    const r = launch(['--worktree', reviewWt, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /커밋 안 된 변경이 있어 PR head 로 옮기지 않는다/)
  })

  test('review.prepare 가 문자열이 아니면 설정 오류 2 다', () => {
    reviewSpec(5)
    config({ review: { prepare: ['pnpm', 'gen'] } })
    const r = launchReview()
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /review\.prepare 는 bash 명령 문자열이어야 한다/)
  })

  test('리뷰 PR 줄이 없으면 PR head 를 꺼내지 않는다', () => {
    config({ review: { prepare: 'exit 1' } })
    const r = launchReview()
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /REVIEW-/)
    assert.equal(git('-C', reviewWt, 'branch', '--show-current'), 'review/pr-5')
  })
})

describe('중간 과정과 다시 열기', () => {
  type Item = Record<string, unknown> & { id: string }
  let file: string

  beforeEach(() => {
    file = join(worktree, '.omc', 'board.json')
    mkdirSync(dirname(file), { recursive: true })
    state({ next_ids: ['ctx_1', 'ctx_2'], dispatches: { ctx_1: shown('input_accepted'), ctx_2: shown('input_accepted') } })
  })

  const items = (): Item[] => JSON.parse(readFileSync(file, 'utf8')).items
  const run = () => launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])

  test('중간 과정 지시서는 그 PR 의 항목에 줄 하나만 남기고 항목, 제목, status, 단계 완료 값은 그대로다', () => {
    const target = {
      id: 'feat',
      title: '기능',
      status: 'doing',
      pr: 7,
      worktree: 'old-wt',
      branch: 'feat/x',
      details: [{ text: '1. 구현', done: true }, { text: '2. 머지', done: false }],
    }
    const other = { id: 'other', title: '다른 일', status: 'doing', worktree: 'wt', details: [{ text: '1. 구현', done: false }] }
    writeFileSync(file, JSON.stringify({ items: [target, other] }))
    writeFileSync(spec, '# PR #7 CI 고치기\n허락: push\n중간 과정: PR #7\n\n## 할 일\n1. CI 고치기\n')
    for (let i = 0; i < 2; i++) {
      const r = run()
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    }
    const after = items()
    assert.deepEqual(after.map((i) => i.id), ['feat', 'other'])
    const item = after[0]
    assert.equal(item.title, '기능')
    assert.equal(item.status, 'doing')
    assert.equal(item.pr, 7)
    assert.equal(item.worktree, 'wt')
    // 새 대표의 브랜치를 읽지 못하면 앞 worker 의 브랜치를 남기지 않는다
    assert.equal(item.branch, undefined)
    assert.deepEqual(item.details, [...target.details, { text: '중간 과정: PR #7 CI 고치기', done: false }])
    assert.deepEqual(after[1], other)
  })

  test('중간 과정 지시서에 맞는 항목이 없으면 항목을 만들지 않고 알린다', () => {
    const done = { id: 'feat', title: '기능', status: 'done', pr: 7, worktree: 'wt', details: [{ text: '1. 구현', done: true }] }
    writeFileSync(file, JSON.stringify({ items: [done] }))
    writeFileSync(spec, '# PR #7 충돌 풀기\n허락: push\n중간 과정: PR #7\n')
    const r = run()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /보드를 갱신하지 못했다: 중간 과정 지시서의 보드 항목을 찾지 못해 만들지 않는다/)
    assert.deepEqual(items(), [done])
  })

  test('PR 번호가 없는 중간 과정 지시서는 결정과 목표 항목을 빼고 같은 브랜치의 항목을 찾는다', () => {
    // 워크트리가 git 저장소여야 launch-worker 가 브랜치를 읽는다
    const git = (...args: string[]) => assert.equal(spawnSync('git', args, { env }).status, 0, args.join(' '))
    rmSync(worktree, { recursive: true, force: true })
    git('init', '-q', '-b', 'feat/x', worktree)
    // 실제 저장소처럼 보드와 orch 설정 폴더는 git 이 무시한다. 무시하지 않으면 커밋 안 된 변경으로 거부된다
    writeFileSync(join(worktree, '.git', 'info', 'exclude'), '.orch/\n.omc/\n')
    mkdirSync(dirname(file), { recursive: true })
    const target = { id: 'feat', title: '기능', status: 'doing', branch: 'feat/x', worktree: 'old-wt', details: [{ text: '1. 구현', done: false }] }
    const decide = { id: 'ask', title: '정할 것', status: 'decide', branch: 'feat/x', details: [{ text: '이름', done: false }] }
    const other = { id: 'other', title: '다른 항목', status: 'doing', branch: 'feat/other', details: [{ text: '1. 구현', done: false }] }
    writeFileSync(file, JSON.stringify({ items: [decide, other, target] }))
    writeFileSync(spec, '# 리뷰 반영하기\n허락: push\n중간 과정: 리뷰 반영\n')
    const r = run()
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    const after = items()
    assert.deepEqual(after.slice(0, 2), [decide, other])
    assert.deepEqual(after[2].details, [...target.details, { text: '중간 과정: 리뷰 반영하기', done: false }])
    assert.equal(after[2].status, 'doing')
  })

  test('중간 과정 지시서에 맞는 항목이 둘 이상이면 보드를 쓰지 않고 알린다', () => {
    const one = { id: 'one', title: '하나', status: 'doing', pr: 7, details: [{ text: '1. 구현', done: false }] }
    const two = { id: 'two', title: '둘', status: 'wait', pr: '7, 8', details: [{ text: '1. 구현', done: false }] }
    writeFileSync(file, JSON.stringify({ items: [one, two] }))
    writeFileSync(spec, '# PR #7 CI 고치기\n허락: push\n중간 과정: PR #7\n')
    const r = run()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /보드를 갱신하지 못했다: 중간 과정 지시서의 보드 항목을 찾지 못해 만들지 않는다: 항목이 둘 이상이다: one, two/)
    assert.deepEqual(items(), [one, two])
  })

  test('보드 항목 id 가 가리키는 done 항목은 다시 열고 남은 일과 중간 과정 줄을 빼고 details 와 next 의 마지막 번호 다음부터 마일스톤 단계를 붙인다', () => {
    const done = {
      id: 'a',
      title: '옛 제목',
      status: 'done',
      pr: 12,
      'merged-pr': 9,
      progress: '2/2',
      worktree: 'old-wt',
      branch: 'feat/a',
      details: [
        { text: '1. 구현', done: true },
        { text: '2. 머지', done: true },
        { text: '남은 일: PR #13', done: false },
        // 옛 문자열 줄은 앞에 완료 표시가 붙어 있다
        '✓ 중간 과정: PR #12 CI 고치기',
      ],
      next: ['5. 배포 확인'],
    }
    writeFileSync(file, JSON.stringify({ items: [done] }))
    writeFileSync(spec, '# 후속 기능\n허락: push\n보드 항목 id: a\n\n## 할 일\n1. 후속 구현\n\n## 보드 단계\n1. [pr] 후속 PR\n2. [merge] 후속 머지\n')
    const r = run()
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    const [item] = items()
    assert.equal(item.status, 'doing')
    // 제목은 마일스톤이라 다시 연 지시서의 머리줄로 바꾸지 않는다
    assert.equal(item.title, '옛 제목')
    assert.equal(item.worktree, 'wt')
    assert.equal(item.branch, undefined)
    assert.deepEqual(item.details, [
      { text: '1. 구현', done: true },
      { text: '2. 머지', done: true },
      { text: '6. 후속 PR', done: false },
      { text: '7. 후속 머지', done: false },
    ])
    assert.equal(item.stages, 'pr=6,merge=7')
    assert.equal('pr' in item, false, JSON.stringify(item))
    assert.equal(item['merged-pr'], '12, 9')
    assert.equal('progress' in item, false, JSON.stringify(item))
  })
})

describe('마일스톤 단계', () => {
  let file: string
  beforeEach(() => {
    file = join(worktree, '.omc', 'board.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ items: [] }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  })
  const config = (body: unknown) => {
    mkdirSync(join(worktree, '.orch'), { recursive: true })
    writeFileSync(join(worktree, '.orch', 'config.json'), JSON.stringify(body))
  }
  const made = () => {
    const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    return { r, item: JSON.parse(readFileSync(file, 'utf8')).items[0] }
  }
  const texts = (item: { details: { text: string }[] }) => item.details.map((d) => d.text)

  test('배포 워크플로가 있어도 기본 단계에 배포 단계를 만들지 않는다', () => {
    config({ finish: { deploy_workflow: 'deploy.yml', deploy_branch: 'stage' } })
    const { item } = made()
    assert.deepEqual(texts(item), ['1. PR 머지'])
    assert.equal(item.stages, 'merge=1')
  })

  test('board.steps 가 기본 단계를 바꾸고 꼬리표 없는 줄은 stages 에 넣지 않는다', () => {
    config({ board: { steps: ['[pr] 구현', 'QA 확인', '[merge] 기준 브랜치 머지'] } })
    const { item } = made()
    assert.deepEqual(texts(item), ['1. 구현', '2. QA 확인', '3. 기준 브랜치 머지'])
    assert.equal(item.stages, 'pr=1,merge=3')
  })

  test('지시서의 보드 단계 절이 설정보다 앞선다', () => {
    config({ board: { steps: ['[pr] 설정 단계'] } })
    writeFileSync(spec, '# 일\n허락: push\n보드 항목 id: s\n\n## 보드 단계\n1. [pr] 지시서 단계\n2. [release] 출시\n\n## 할 일\n1. 구현 세부\n')
    const { item } = made()
    assert.deepEqual(texts(item), ['1. 지시서 단계', '2. 출시'])
    assert.equal(item.stages, 'pr=1,release=2')
  })

  test('꼬리표가 틀리면 보드를 쓰지 않고 알린다', () => {
    config({ board: { steps: ['[qa] 확인'] } })
    const { r, item } = made()
    assert.equal(item, undefined)
    assert.match(r.stderr, /보드를 갱신하지 못했다: .*board\.steps/)
  })
})

test('보드가 없으면 LAUNCHED 뒤에도 파일을 만들지 않는다', () => {
  state({ next_ids: ['ctx_1'] })
  const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.equal(existsSync(join(worktree, '.omc', 'board.json')), false)
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
})

describe('보드 항목 제목과 같은 업무', () => {
  type Item = Record<string, unknown> & { id: string; title: string }
  let file: string
  beforeEach(() => {
    file = join(worktree, '.omc', 'board.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ items: [] }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  })
  const items = (): Item[] => JSON.parse(readFileSync(file, 'utf8')).items
  const run = () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    return r
  }

  test('제목 줄이 없으면 목표 절의 첫 문장을 제목으로 쓴다', () => {
    writeFileSync(spec, '공통 지시서를 먼저 읽는다.\n허락: push\n\n## 목표\n\n- **보드가** 업무 목적을 보인다. 나머지 설명.\n\n## 할 일\n- 고친다\n')
    run()
    assert.equal(items()[0].title, '보드가 업무 목적을 보인다.')
  })

  test('업무 연결 줄의 제목을 쓰고 번호는 번호 칸에 둔다', () => {
    writeFileSync(spec, '공통 지시서를 먼저 읽는다.\n허락: push\n두레이 업무: EXAMPLE-PROJECT/271 「일별 집계 끝내기」\n')
    run()
    assert.equal(items()[0].title, '일별 집계 끝내기')
    assert.equal(items()[0]['task-ref'], 'EXAMPLE-PROJECT/271')
  })

  test('board.task_line 정규식이 업무 연결 줄의 꼴을 바꾼다', () => {
    mkdirSync(join(worktree, '.orch'), { recursive: true })
    writeFileSync(join(worktree, '.orch', 'config.json'), JSON.stringify({ board: { task_line: '^이슈: (?<number>#\\d+) (?<title>.+)$' } }))
    writeFileSync(spec, '# 이슈 고치기\n허락: push\n이슈: #12 로그인 실패\n')
    run()
    assert.equal(items()[0].title, '이슈 고치기')
    assert.equal(items()[0]['task-ref'], '#12')
  })

  test('같은 업무 번호의 끝나지 않은 항목은 다른 워크트리여도 이어 쓰고 단계는 그대로 둔다', () => {
    const first = {
      id: 'attention',
      title: 'EXAMPLE-PROJECT/282 주의 확인 화면',
      status: 'doing',
      worktree: 'pr1-wt',
      branch: 'feat/pr1',
      stages: 'pr=1,merge=2',
      details: [{ text: '1. PR', done: true }, { text: '2. 머지', done: false }],
    }
    const other = { id: 'other', title: 'EXAMPLE-PROJECT/2821 다른 일', status: 'doing', worktree: 'x', details: [{ text: '1. PR', done: false }] }
    writeFileSync(file, JSON.stringify({ items: [other, first] }))
    writeFileSync(spec, '# 두 번째 PR\n허락: push\n두레이 업무: EXAMPLE-PROJECT/282\n')
    const attached = run()
    assert.match(attached.stdout, /BOARD-ATTACH attention follow/)
    const after = items()
    assert.equal(after[1].workers.length, 2)
    assert.deepEqual(after.map((i) => i.id), ['other', 'attention'])
    assert.equal(after[1].worktree, 'wt')
    assert.equal(after[1].title, first.title)
    assert.deepEqual(after[1].details, first.details)
    assert.equal(after[0].worktree, 'x')
  })

  test('업무 연결 줄의 주소만 네 등록 길의 빈 칸에 넣고 도구를 부르지 않는다', () => {
    mkdirSync(join(worktree, '.orch'), { recursive: true })
    writeFileSync(join(worktree, '.orch/config.json'), JSON.stringify({ board: { task: { adapter: 'dooray', web_url: 'https://x.dooray.com', project: 'P' } } }))
    const called = join(tmp, 'dooray-called')
    env.DOORAY_BIN = join(tmp, 'fake-dooray')
    writeFileSync(env.DOORAY_BIN, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(called)}, 'called')`); chmodSync(env.DOORAY_BIN, 0o755)
    const line = '두레이 업무: P/458 https://x.dooray.com/project/tasks/9 「제목」'
    for (const variant of ['fresh', 'existing', 'reopen', 'interim', 'list']) {
      const old = variant === 'fresh' || variant === 'list' ? [] : [{ id: 'a', title: '기존 제목', status: variant === 'reopen' ? 'done' : 'doing', worktree: 'wt', pr: 77, details: ['1. PR'] }]
      writeFileSync(file, JSON.stringify({ items: old }))
      writeFileSync(spec, '# 제목\n허락: push\n\n' + (variant === 'list' ? '- ' : '') + line + '\nhttps://x.dooray.com/wiki/1\n' + (variant === 'reopen' ? '보드 항목 id: a\n' : variant === 'interim' ? '중간 과정: PR #77\n' : ''))
      run()
      assert.equal(items()[0]['task-ref'], 'P/458', variant)
      assert.equal(items()[0].task, 'https://x.dooray.com/project/tasks/9', variant)
    }
    assert.equal(existsSync(called), false)
    delete env.DOORAY_BIN
  })

  test('번호 칸을 먼저 찾고 이미 있는 업무 칸과 제목을 지킨다', () => {
    const rows = [{ id: 'wrong', title: 'P/458 옛 제목', 'task-ref': 'P/1', status: 'wait' }, { id: 'right', title: '번호 없는 제목', 'task-ref': 'P/458', task: 'https://x/old', status: 'wait' }]
    writeFileSync(file, JSON.stringify({ items: rows }))
    writeFileSync(spec, '# 다음 작업\n허락: push\n두레이 업무: P/458\n')
    run()
    assert.equal(items().length, 2); assert.equal(items()[1].worktree, 'wt'); assert.equal(items()[1].title, rows[1].title); assert.equal(items()[1].task, 'https://x/old')
    writeFileSync(file, JSON.stringify({ items: [{ ...rows[0], worktree: 'wt', task: 'https://x/1' }] }))
    run(); assert.equal(items()[0]['task-ref'], 'P/1'); assert.equal(items()[0].task, 'https://x/1')
    writeFileSync(file, JSON.stringify({ items: [{ id: 'url-only', title: '주소만', status: 'wait', worktree: 'wt', task: 'https://x/1' }] }))
    run(); assert.equal(items()[0]['task-ref'], undefined)
  })

  test('틀린 어댑터여도 번호를 그대로 저장한다', () => {
    mkdirSync(join(worktree, '.orch'), { recursive: true })
    writeFileSync(join(worktree, '.orch/config.json'), JSON.stringify({ board: { task: { adapter: 'unknown' } } }))
    writeFileSync(spec, '# 제목\n허락: push\n두레이 업무: P/458\n')
    const r = launch(['--worktree', worktree, '--watch', '0', '--', ...CODEX])
    assert.equal(r.code, 0, both(r)); assert.match(r.stderr, /설정 board.task/); assert.equal(items()[0]['task-ref'], 'P/458')
  })

  test('업무 번호도 제목 줄도 목표 절도 없으면 id 를 제목으로 쓰고 번호가 든 항목에 붙지 않는다', () => {
    writeFileSync(file, JSON.stringify({ items: [{ id: 'task', title: 'EXAMPLE-PROJECT/282 업무', status: 'doing', worktree: 'x', details: [{ text: '1. PR', done: false }] }] }))
    writeFileSync(spec, '공통 지시서를 먼저 읽는다.\n허락: push\n\n## 할 일\n- 고친다\n')
    run()
    const after = items()
    assert.equal(after.length, 2)
    assert.equal(after[1].id, 'wt')
    assert.equal(after[1].title, 'wt')
  })
})

describe('모델과 effort 검사', () => {
  const MODELS = {
    models: [
      { slug: 'gpt-6.1-sol', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }] },
      { slug: 'gpt-6-luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'gpt-6-sol', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] },
      { slug: 'gpt-hidden', visibility: 'hide', supported_reasoning_levels: [{ effort: 'low' }] },
    ],
  }

  function fakeCodex(output: string, code = 0): void {
    const bin = join(tmp, 'codex')
    writeFileSync(bin, `#!/bin/sh\nprintf '%s' '${output.replace(/'/g, `'\\''`)}'\nexit ${code}\n`)
    chmodSync(bin, 0o755)
    env.CODEX_BIN = bin
  }

  function launchCodex(...extra: string[]): Launch {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    return launch(['--worktree', worktree, '--', '--agent', 'codex', ...extra])
  }

  test('목록에 없는 모델은 4 로 거부하고 쓸 수 있는 목록을 내며 worker 를 띄우지 않는다', () => {
    fakeCodex(JSON.stringify(MODELS))
    const r = launchCodex('--model', 'gpt-5.5')
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /MODEL-UNAVAILABLE gpt-5.5 기본/)
    // 한도 표에 같은 계열의 줄이 없는 모델은 대체 후보를 붙이지 않는다
    assert.doesNotMatch(r.stderr, /같은 등급 대체 모델/)
    assert.match(r.stderr, /gpt-6\.1-sol: low, high, ultra/)
    assert.doesNotMatch(r.stderr, /gpt-hidden/)
    assert.deepEqual(lines('orca orchestration'), [])
  })

  test('새 워크트리도 만들기 전에 멈춘다', () => {
    fakeCodex(JSON.stringify(MODELS))
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', tmp, '--name', 'x', '--', '--agent', 'codex', '--model', 'gpt-5.5'])
    assert.equal(r.code, 4, both(r))
    assert.deepEqual(lines('make '), [])
  })

  test('모델이 지원하지 않는 effort 는 4 로 거부한다', () => {
    fakeCodex(JSON.stringify(MODELS))
    const r = launchCodex('--model', 'gpt-6-luna', '--effort', 'ultra')
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /EFFORT-UNAVAILABLE gpt-6-luna ultra/)
    assert.match(r.stderr, /gpt-6-luna 의 effort: low, high/)
  })

  test('목록에 있는 모델과 숨긴 모델의 effort 가 맞으면 통과한다', () => {
    fakeCodex(JSON.stringify(MODELS))
    writeFileSync(spec, '# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n')
    const r = launchCodex('--model', 'gpt-6.1-sol', '--effort', 'low')
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /경고/)
    // 같은 계열의 새 세대가 그 effort 를 지원하는데 직접 고른 옛 세대는 거절한다(MODEL-OUTDATED)
    writeFileSync(spec, '# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n')
    const old = launchCodex('--model', 'gpt-6-sol', '--effort', 'low')
    assert.equal(old.code, 4, both(old))
    assert.match(old.stderr, /MODEL-OUTDATED gpt-6-sol → gpt-6\.1-sol/)
    writeFileSync(spec, '# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n')
    const hidden = launchCodex('--model', 'gpt-hidden', '--effort', 'low')
    assert.equal(hidden.code, 0, both(hidden))
  })

  test('조회 명령이 실패하면 경고만 내고 띄운다', () => {
    fakeCodex('', 1)
    const r = launchCodex('--model', 'gpt-5.5')
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: .*종료 코드 1/)
  })

  test('조회 출력이 JSON 이 아니거나 목록이 없어도 경고만 내고 띄운다', () => {
    for (const output of ['not json', '{}']) {
      fakeCodex(output)
      const r = launchCodex('--model', 'gpt-5.5')
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /경고: /)
    }
  })

  test('claude 는 목록을 조회할 수 없어 경고만 내고 띄운다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--agent', 'claude', '--model', 'nonexistent'])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: claude 는 모델 목록을 조회하는 명령이 없어/)
  })

  test('--model 이 없으면 모델 검사 전에 선택 줄 대조가 거부한다', () => {
    env.CODEX_BIN = join(tmp, 'missing-codex')
    writeFileSync(spec, '# 일\n허락: push\nworker 선택: `codex` `gpt-6.1-sol` effort `low`. 행: impl-planned. 이유: 테스트.\n')
    const r = launchCodex()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /--model \(없음\), 지시서 gpt-6\.1-sol/)
    assert.doesNotMatch(r.stderr, /경고/)
  })
})

describe('worker 셸의 orch 판정', () => {
  // 임시 HOME 으로 ~/.local/bin 사본의 유무를 정한다
  function withoutOrchOnPath(copy: boolean): void {
    const home = join(tmp, 'home')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    if (copy) writeFileSync(join(home, '.local', 'bin', 'orch'), '#!/usr/bin/env node\n// fos-skills orch launcher\n')
    env.HOME = home
    env.ORCH_WORKER_PATH = '/usr/bin:/bin'
    // 안내 문구가 셸 종류로 갈리므로 이 기계의 SHELL 에 기대지 않는다
    env.ORCH_WORKER_SHELL = '/bin/zsh'
  }

  test('worker 셸의 PATH 에 orch 가 없으면 codex 는 워크트리를 만들거나 띄우기 전에 install-cli 를 안내하고 멈춘다', () => {
    withoutOrchOnPath(false)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: worker 터미널에서 orch 를 부를 수 없다\. .*PATH=\/usr\/bin:\/bin/m)
    assert.match(r.stderr, /^orch doctor install-cli$/m)
    assert.match(r.stderr, /^~\/\.zshenv에 export PATH=".*\/\.local\/bin:\$PATH" 를 더한다/m)
    assert.match(r.stderr, /^~\/\.zshrc 에만 있는 PATH 설정은 읽지 않는다/m)
    assert.equal(lines('orca orchestration').length, 0)
  })

  test('claude worker 는 플러그인 bin/ 이 PATH 에 들어가 보지 않는다', () => {
    withoutOrchOnPath(false)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(both(r), /worker 터미널에서 orch 를 부를 수 없다/)
  })

  test('사본이 이미 깔려 있으면 PATH 설정만 안내한다', () => {
    withoutOrchOnPath(true)
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--worktree', worktree, '--', ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /install-cli/)
    assert.match(r.stderr, /export PATH=/)
  })

  test('새 워크트리를 만드는 호출도 make-worktree 전에 멈춘다', () => {
    withoutOrchOnPath(false)
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', tmp, '--name', 'x', '--', ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /worker 터미널에서 orch 를 부를 수 없다/)
    assert.doesNotMatch(both(r), /워크트리를 만들었다/)
  })

  // 원격 확인 터미널의 화면. 명령을 친 줄과 결과 줄이 함께 보인다
  const probeScreen = (orch: string, node: string) => ["% printf '__ORCH_%s__ orch=%s node=%s\\n' PROBE \"$(command -v orch)\" \"$(command -v node)\"", `__ORCH_PROBE__ orch=${orch} node=${node}`]

  for (const option of [['--on', 'macbook'], ['--environment', 'macbook'], ['--on=macbook']]) {
    test(`원격 환경(${option.join(' ')})은 이 머신의 PATH 가 아니라 원격 터미널에서 orch 와 node 를 찾고 확인 터미널을 닫는다`, () => {
      withoutOrchOnPath(false)
      state({ next_ids: ['ctx_1'], screen: probeScreen('/r/.local/bin/orch', '/r/bin/node'), dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--worktree', worktree, '--', ...CODEX, ...option])
      assert.equal(r.code, 0, both(r))
      const create = lines('orca terminal create')[0]
      assert.ok(create.includes(`--worktree path:${worktree}`) && create.includes('--environment macbook') && create.includes('command -v orch'), create)
      assert.ok(lines('orca terminal close')[0].includes('--terminal term_probe --environment macbook'))
      assert.ok(lines('orca terminal create').length === 1 && lines('orca orchestration worker-start').length === 1)
      // 원격 worker 는 이 머신의 경로를 박은 훅 폴더를 쓰지 못해 한국어 커밋 검사를 걸지 않고 알린다
      assert.match(r.stdout, /^COMMIT-CHECK-SKIP 원격 환경의 worker 라 걸지 않는다$/m)
    })
  }

  test('--pairing-code 는 페어링 코드를 그대로 넘겨 확인한다', () => {
    withoutOrchOnPath(false)
    state({ next_ids: ['ctx_1'], screen: probeScreen('/r/orch', '/r/node'), dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CODEX, '--pairing-code', 'orca://pair?x'])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines('orca terminal create')[0].includes('--pairing-code orca://pair?x'))
  })

  for (const [name, orch, node, missing] of [['orch', '', '/r/node', 'orch'], ['node', '/r/orch', '', 'node'], ['둘', '', '', 'orch, node']]) {
    test(`원격 PATH 에 ${name} 가 없으면 원격 install-cli 를 안내하고 worker-start 없이 멈추며 확인 터미널을 닫는다`, () => {
      withoutOrchOnPath(false)
      state({ next_ids: ['ctx_1'], screen: probeScreen(orch, node), dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--worktree', worktree, '--', ...CODEX, '--on', 'macbook'])
      assert.equal(r.code, 1, both(r))
      assert.ok(r.stderr.includes(`거부: 원격 환경(--on macbook)의 worker 터미널 PATH 에서 ${missing} 를 찾지 못했다`), r.stderr)
      assert.match(r.stderr, /그 머신에서 `orch doctor install-cli` 를 돌리고/)
      assert.match(r.stderr, new RegExp(`워크트리는 남아 있다: ${worktree}`))
      assert.equal(lines('orca orchestration worker-start').length, 0)
      assert.equal(lines('orca terminal close').length, 1)
    })
  }

  test('원격 확인 터미널을 열지 못하면 막지 않고 경고 한 줄만 낸다', () => {
    withoutOrchOnPath(false)
    state({ next_ids: ['ctx_1'], create_fails: true, dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CODEX, '--on', 'macbook'])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /^경고: 원격 PATH 에서 orch 를 찾는지 확인하지 못해 그대로 띄운다\. 확인 터미널을 열지 못했다/m)
    assert.equal(lines('orca terminal close').length, 0)
  })

  test('원격 확인 터미널의 결과를 시간 안에 읽지 못하면 경고만 내고 띄우며 터미널을 닫는다', () => {
    withoutOrchOnPath(false)
    env.LAUNCH_PROBE_WAIT = '0'
    state({ next_ids: ['ctx_1'], screen: ['% '], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CODEX, '--on', 'macbook'])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /0초 안에 확인 터미널의 결과를 읽지 못했다/)
    assert.equal(lines('orca terminal close').length, 1)
  })

  test('원격 터미널 읽기가 멎어도 대기 한도 안에서 끝내고 경고만 내며 터미널을 닫는다', () => {
    withoutOrchOnPath(false)
    env.LAUNCH_PROBE_WAIT = '1'
    state({ next_ids: ['ctx_1'], screen: probeScreen('/r/orch', '/r/node'), read_delay: 6, dispatches: { ctx_1: shown('input_accepted') } })
    const started = Date.now()
    // 함수 평가 fixture 는 timeoutMs 를 적용하지 않으므로 실제 CLI 로 돌린다
    const r = launch(['--worktree', worktree, '--', ...CODEX, '--on', 'macbook'], 'bash', true, SCRIPT)
    assert.equal(r.code, 0, both(r))
    assert.ok(Date.now() - started < 5000, `읽기 시간이 한도에 들지 않았다: ${Date.now() - started}ms`)
    assert.match(r.stderr, /1초 안에 확인 터미널의 결과를 읽지 못했다/)
    assert.equal(lines('orca terminal close').length, 1)
  })

  test('원격 환경이어도 claude worker 는 확인하지 않는다', () => {
    withoutOrchOnPath(false)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE, '--on', 'macbook'])
    assert.equal(r.code, 0, both(r))
    assert.equal(lines('orca terminal create').length, 0)
  })

  test('--terminal 로 이어 쓰는 터미널은 이미 떠 있어 보지 않는다', () => {
    withoutOrchOnPath(false)
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', worktreePath: worktree }], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', '--terminal', 'term_old'])
    assert.equal(r.code, 0, both(r))
  })

  test('worker 셸의 PATH 에 orch 가 있으면 띄운다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })
})

describe('claude 프로필 준비 판정', () => {
  // 임시 프로필 폴더에 선택된 프로필 하나를 만든다. ready 면 plugins 링크와 settings.json 을 둔다
  function profiles(ready: boolean): string {
    const root = join(tmp, 'profiles')
    const home = join(root, 'p1', 'home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(root, 'selected-host'), `${home}\n`)
    if (ready) {
      mkdirSync(join(tmp, 'config', 'plugins'), { recursive: true })
      symlinkSync(join(tmp, 'config', 'plugins'), join(home, 'plugins'))
      writeFileSync(join(home, 'settings.json'), '{}')
    } else {
      mkdirSync(join(home, 'plugins'))
    }
    env.ORCA_CLAUDE_PROFILES = root
    return home
  }

  test('선택된 프로필에 plugins 링크와 settings.json 이 없으면 맞추는 명령을 내고 띄우지 않는다', () => {
    profiles(false)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /프로필 p1 에 plugins 링크, settings\.json 가 없어/)
    assert.match(r.stderr, / worker link-profile p1 --apply$/m)
    assert.equal(lines('orca orchestration').length, 0)
  })

  test('갖춰진 프로필이면 띄운다', () => {
    profiles(true)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  test('선택된 프로필에서 다른 플러그인의 설치 경로도 확인하고, 못 찾으면 띄우기 전에 멈춘다', () => {
    const home = profiles(true)
    env.CLAUDE_CONFIG_DIR = join(tmp, 'coordinator')
    const file = join(home, 'plugins', 'installed_plugins.json')
    const missing = join(tmp, 'old profile', 'home', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '1')
    const name = 'oh-my-claudecode@omc'
    const record = JSON.stringify({ plugins: { [name]: [{ scope: 'user', installPath: missing }] } })
    writeFileSync(file, record)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`PLUGIN-PATH-MISSING ${name} user ${missing}`), r.stderr)
    assert.ok(r.stderr.includes(`CLAUDE_CONFIG_DIR=${home} claude plugin install --scope user -- ${name}`), r.stderr)
    assert.deepEqual(lines('make '), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    assert.equal(readFileSync(file, 'utf8'), record)
  })

  for (const location of ['현재', '기본']) {
    test(`${location} 설정 폴더에서 대체 경로를 찾으면 경고하고 띄운다`, () => {
      const home = profiles(true)
      const tail = join('cache', 'omc', 'oh-my-claudecode', '1')
      const missing = join(tmp, 'old', 'home', 'plugins', tail)
      const config = location === '현재' ? home : join(env.HOME!, '.claude')
      const moved = join(config, 'plugins', tail)
      mkdirSync(moved, { recursive: true })
      const record = JSON.stringify({ plugins: { 'oh-my-claudecode@omc': [{ scope: 'user', installPath: missing }] } })
      const file = join(home, 'plugins', 'installed_plugins.json')
      writeFileSync(file, record)
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      const r = launch(['--worktree', worktree, '--', ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /^경고: .*옛 경로/m)
      assert.ok(r.stderr.includes(`${location} 설정 폴더에 같은 경로가 있다: ${moved}`), r.stderr)
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      assert.equal(readFileSync(file, 'utf8'), record)
    })
  }

  test('다른 저장소의 project·local 설치 기록이 끊겨도 worker 를 띄운다', () => {
    const home = profiles(true)
    const projectPath = `${worktree}-other`
    const installPath = join(tmp, 'old', 'plugins', 'cache', 'gone')
    const plugins = { 'gone@test': ['project', 'local'].map((scope) => ({ scope, projectPath, installPath })) }
    writeFileSync(join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
    assert.doesNotMatch(r.stderr, /PLUGIN-PATH-MISSING/)
  })

  test('대상 워크트리의 local 설치 기록이 끊기면 복구 명령을 내고 멈춘다', () => {
    const home = profiles(true)
    const installPath = join(tmp, 'old', 'plugins', 'cache', 'gone')
    const plugins = { 'gone@test': [{ scope: 'local', projectPath: worktree, installPath }] }
    writeFileSync(join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', `path:${worktree}`, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`PLUGIN-PATH-MISSING gone@test local ${installPath}`), r.stderr)
    assert.ok(r.stderr.includes(`(cd -- ${worktree} && CLAUDE_CONFIG_DIR=${home} claude plugin`), r.stderr)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('codex 는 Claude 프로필을 보지 않는다', () => {
    profiles(false)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
  })

  test('Orca 프로필 폴더가 없으면 판정을 건너뛴다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /link-claude-profile/)
  })
})

describe('spec-lint 검사', () => {
  // 받은 인자를 기록하고 FAKE_LINT_CODE 로 끝나는 가짜 spec-lint. 1 이면 발견 줄을 낸다
  function fakeLint(code: number): string {
    const file = join(tmp, 'spec-lint-fake.sh')
    writeFileSync(file, `#!/bin/sh\necho "lint $*" >> "$FAKE_LOG"\n[ ${code} = 1 ] && echo "spec.md:3: 겹침: 담당 경로가 겹친다"\n[ ${code} = 2 ] && echo "spec-lint: 저장소를 읽지 못했다" >&2\nexit ${code}\n`)
    chmodSync(file, 0o755)
    env.SPEC_LINT = file
    return file
  }

  test('막을 발견이 있으면 워크트리를 만들기 전에 발견 줄과 5 로 멈춘다', () => {
    fakeLint(1)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /spec\.md:3: 겹침: 담당 경로가 겹친다/)
    assert.match(r.stderr, /--lint-ack/)
    assert.deepEqual(lines('make '), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('--lint-ack 은 이유를 출력하고 띄운다. 이유는 worker 기록에 남는다', () => {
    fakeLint(1)
    const proj = join(tmp, 'proj')
    spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', proj, '--name', 'x', '--lint-ack', '두 PR 이 plugin.json 버전 줄을 함께 고친다', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^lint-ack: 두 PR 이 plugin\.json 버전 줄을 함께 고친다$/m)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
    const record = JSON.parse(readFileSync(join(proj, '.orch/state/launched-workers/ctx_1.json'), 'utf8'))
    assert.equal(record.lint_ack, '두 PR 이 plugin.json 버전 줄을 함께 고친다')
  })

  test('「보드」 발견은 --lint-ack 으로도 넘기지 못하고 워크트리를 만들기 전에 5 로 멈춘다', () => {
    const file = join(tmp, 'spec-lint-board.sh')
    writeFileSync(file, `#!/bin/sh\necho "spec.md:1: 보드: 붙일 보드 항목을 찾지 못했다(브랜치 없음)"\necho "spec.md:3: 겹침: 담당 경로가 겹친다"\necho "spec-lint: 막을 발견 2건, 경로 경고 0건" >&2\nexit 1\n`)
    chmodSync(file, 0o755)
    env.SPEC_LINT = file
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--name', 'x', '--lint-ack', '겹침은 의도했다', '--', ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /--lint-ack 으로도 넘기지 못한다/)
    assert.match(r.stderr, /`보드 항목: 새로`/)
    assert.doesNotMatch(r.stdout, /^lint-ack:/m)
    assert.deepEqual(lines('make '), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('다른 발견을 넘길 이유가 있어도 원격 조회를 허락한 Codex 지시서는 띄우지 않는다', () => {
    const file = join(tmp, 'spec-lint-remote.sh')
    writeFileSync(file, `#!/bin/sh\necho "spec.md:3: 겹침: 담당 경로가 겹친다"\necho "spec.md:2: 원격: 허락 줄에 원격 조회가 있다"\necho "spec-lint: 막을 발견 2건, 경로 경고 0건" >&2\nexit 1\n`)
    chmodSync(file, 0o755)
    env.SPEC_LINT = file
    const r = launch(['--repo', tmp, '--name', 'x', '--lint-ack', '겹침은 의도했다', '--', ...CODEX])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /원격 조회를 허락한 Codex 지시서는 --lint-ack 으로도 넘기지 못한다/)
    assert.doesNotMatch(r.stdout, /^lint-ack:/m)
    assert.deepEqual(lines('make '), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('설정을 켠 저장소에서 처음 띄우는 줄 형식 지시서(「전환」 발견)는 --lint-ack 으로도 넘기지 못하고 전환 도구를 안내한다', () => {
    const file = join(tmp, 'spec-lint-transition.sh')
    writeFileSync(file, `#!/bin/sh\necho "spec.md:1: 전환: 저장소 설정 worker.require_frontmatter 가 켜져 처음 띄우는 지시서는 YAML 프론트매터를 쓴다"\necho "spec-lint: 막을 발견 1건, 경로 경고 0건" >&2\nexit 1\n`)
    chmodSync(file, 0o755)
    env.SPEC_LINT = file
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', tmp, '--name', 'x', '--lint-ack', '옛 형식으로 띄운다', '--', ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /worker\.require_frontmatter/)
    assert.match(r.stderr, /orch spec migrate/)
    assert.doesNotMatch(r.stdout, /^lint-ack:/m)
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('막을 발견 뒤의 「전환」 경고는 거부 근거로 세지 않는다', () => {
    assert.deepEqual(transitionFindings('a.md:3: 겹침: x\na.md:1: 전환: 줄 형식 지시서는 계속 읽는다\n', 'spec-lint: 막을 발견 1건\n'), [])
    assert.deepEqual(transitionFindings('a.md:1: 전환: 처음 띄우는 지시서\n', 'spec-lint: 막을 발견 1건\n'), ['a.md:1: 전환: 처음 띄우는 지시서'])
  })

  test('launch 가 보이는 spec-lint 줄은 막는 발견과 띄우는 지시서만 남기고 나머지는 한 줄로 묶는다', () => {
    const specPath = '/tmp/spec-mine.md'
    const stdout = [
      'spec-mine.md:1: 겹침: 담당이 겹친다',
      'spec-mine.md:4: 제목: 제목이 없다',
      'spec-other.md:2: 공통: 표지가 낡았다',
      'spec-common.md:1: 공통: 표지가 없다',
      'spec-other.md:2: 공통: 표지가 낡았다',
    ].join('\n')
    const shown = lintLaunchLines(stdout, 'spec-lint: 막을 발견 1건, 공통 경고 2건\n', specPath)
    assert.match(shown, /spec-mine\.md:1: 겹침/)
    assert.match(shown, /spec-mine\.md:4: 제목/)
    assert.doesNotMatch(shown, /spec-other|spec-common/)
    assert.match(shown, /spec-lint: 그 밖 경고 2건\(orch spec lint \/tmp\/spec-mine\.md 로 전부 본다\)/)
    const blocked = lintLaunchLines('other.md:1: 보드: 없다\nmine.md:2: 제목: 짧다\ncommon.md:1: 공통: 낡음\n', 'spec-lint: 막을 발견 1건\n', '/repo/mine.md')
    assert.match(blocked, /^other\.md:1: 보드: 없다/m)
    assert.match(blocked, /mine\.md:2: 제목/)
    assert.match(blocked, /그 밖 경고 1건\(orch spec lint \/repo\/mine\.md 로 전부 본다\)/)
    assert.equal(lintLaunchLines('', 'spec-lint: 막을 발견 0건\n', specPath), '')
  })

  test('막을 발견 뒤의 「보드」 경고는 --lint-ack 을 막지 않는다', () => {
    assert.deepEqual(boardFindings('a.md:3: 겹침: x\na.md:2: 보드: id 뒤 설명\n', 'spec-lint: 막을 발견 1건, 경로 경고 0건, 보드 경고 1건\n'), [])
    assert.deepEqual(boardFindings('a.md:1: 보드: 못 찾음\na.md:2: 보드: 경고\n', 'spec-lint: 막을 발견 1건\n'), ['a.md:1: 보드: 못 찾음'])
  })

  test('이유가 빈 --lint-ack 은 사용법 오류다', () => {
    fakeLint(1)
    for (const reason of ['', '  ']) {
      const r = launch(['--worktree', worktree, '--lint-ack', reason, '--', ...CLAUDE])
      assert.equal(r.code, 2, both(r))
      assert.match(r.stderr, /--lint-ack 에는 넘기는 이유/)
    }
  })

  test('발견이 없으면 그대로 띄우고 기록에 lint_ack 이 없다', () => {
    fakeLint(0)
    const proj = join(tmp, 'proj')
    spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--repo', proj, '--name', 'x', '--lint-ack', '쓰이지 않는 이유', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /lint-ack/)
    const record = JSON.parse(readFileSync(join(proj, '.orch/state/launched-workers/ctx_1.json'), 'utf8'))
    assert.equal('lint_ack' in record, false)
  })

  test('spec-lint 가 검사하지 못하면(2) 경고만 내고 띄운다', () => {
    fakeLint(2)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: spec-lint 가 종료 코드 2 로 끝나/)
  })

  test('같은 폴더에서 살아 있는 dispatch 의 지시서만 함께 넘기고 자신과 공통 지시서는 뺀다', () => {
    fakeLint(0)
    const other = join(tmp, 'spec-other.md')
    const common = join(tmp, 'spec-common.md')
    const elsewhere = join(tmp, 'sub', 'spec-far.md')
    mkdirSync(join(tmp, 'sub'))
    for (const file of [other, common, elsewhere]) writeFileSync(file, '# 다른 일\n')
    state({
      next_ids: ['ctx_1'],
      dispatches: { ctx_1: shown('input_accepted') },
      tasks: [
        { id: 't1', status: 'running', spec: `다음 지시서를 읽는다: ${other}` },
        { id: 't2', status: 'running', spec: `${spec} 와 ${common}` },
        { id: 't3', status: 'running', spec: elsewhere },
        { id: 't4', status: 'completed', spec: join(tmp, 'spec-done.md') },
      ],
    })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    const call = lines('lint ')[0]
    // 활성 지시서는 --active 로 넘겨 선택 검사를 하지 않게 한다
    assert.ok(call.endsWith(`--active ${other} ${spec}`), call)
    assert.ok(!call.includes('spec-common.md') && !call.includes('spec-far.md') && !call.includes('spec-done.md'), call)
  })

  test('다른 활성 지시서끼리만 겹치면 경고를 보이고 새 worker 를 띄운다', () => {
    env.SPEC_LINT = join(dirname(SCRIPT), '..', 'spec', 'spec-lint.ts')
    const proj = join(tmp, 'proj')
    spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
    const first = join(tmp, 'spec-first.md')
    const second = join(tmp, 'spec-second.md')
    for (const file of [first, second]) writeFileSync(file, '# 앞\n담당: `shared.txt`\n')
    writeFileSync(spec, '# 리뷰\n허락: push 는 허락했다.\n브랜치: `feat/x`\n## 할 일\n루프 없이: 테스트 지시서다\n')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') }, tasks: [
      { id: 't1', status: 'running', spec: first },
      { id: 't2', status: 'running', spec: second },
    ] })
    const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /spec-lint: 그 밖 경고 \d+건\(orch spec lint .*spec\.md 로 전부 본다\)/)
    assert.doesNotMatch(r.stderr, /spec-first\.md:\d+: 겹침 경고/)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
    assert.doesNotMatch(r.stdout, /lint-ack/)
  })

  test('살아 있는 dispatch 의 지시서와 담당이 겹치면 진짜 spec-lint 가 막는다', () => {
    env.SPEC_LINT = join(dirname(SCRIPT), '..', 'spec', 'spec-lint.ts')
    const proj = join(tmp, 'proj')
    spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
    spawnSync('git', ['-C', proj, 'commit', '-q', '--allow-empty', '-m', 'i'], { env })
    const first = join(tmp, 'spec-first.md')
    writeFileSync(first, '# 앞\n\n담당: `plugin.json`, `CHANGELOG.md`\n')
    writeFileSync(spec, '# 일\n\n허락: push 는 허락했다.\n담당: `plugin.json`\n\n## 할 일\n루프 없이: 테스트 지시서다\n')
    state({ next_ids: ['ctx_1'], tasks: [{ id: 't1', status: 'running', spec: first }] })
    const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /겹침/)
    // 앞 지시서에는 선택 줄도 할 일 절도 없지만 이미 띄운 것이라 선택, 루프 발견을 내지 않는다
    assert.doesNotMatch(r.stderr, /선택:|루프:/)
    assert.deepEqual(lines('make '), [])
  })

  test('기준 브랜치와 상대경로 스펙을 읽을 곳을 spec-lint 에 넘긴다', () => {
    fakeLint(0)
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    let r = launch(['--repo', tmp, '--name', 'x', '--base', 'origin/release', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(lines('lint ')[0], /^lint --repo \S+ --base release \S*spec\.md$/)
    // --base 가 없으면 origin/HEAD 의 브랜치다
    const proj = join(tmp, 'proj')
    spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
    spawnSync('git', ['-C', proj, 'commit', '-q', '--allow-empty', '-m', 'i'], { env })
    spawnSync('git', ['-C', proj, 'update-ref', 'refs/remotes/origin/develop', 'HEAD'], { env })
    spawnSync('git', ['-C', proj, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'], { env })
    resetLog()
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(lines('lint ')[0], /^lint --repo \S+ --base develop \S*spec\.md$/)
    // --resume-remote 면 지시서 브랜치의 원격 ref 에서 읽는다
    writeFileSync(spec, `${readFileSync(spec, 'utf8')}브랜치: \`feat/a\`\n`)
    resetLog()
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    r = launch(['--repo', proj, '--name', 'x', '--base', 'main', '--resume-remote', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(lines('lint ')[0], /--base main --spec-ref origin\/feat\/a \S*spec\.md$/)
    // --worktree 면 그 워크트리 아래 디스크에서 읽는다
    resetLog()
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines('lint ')[0].includes(`--spec-root ${worktree} `), lines('lint ')[0])
  })

  describe('할 일 첫 줄의 루프 선택(진짜 spec-lint)', () => {
    let proj: string

    beforeEach(() => {
      env.SPEC_LINT = join(dirname(SCRIPT), '..', 'spec', 'spec-lint.ts')
      proj = join(tmp, 'proj')
      spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
      mkdirSync(join(proj, 'docs/features/a'), { recursive: true })
      writeFileSync(join(proj, 'docs/features/a/spec.md'), '# 기능\n확인: 2026-11-02\n\n## 목표\n\n고친다\n')
      spawnSync('git', ['-C', proj, 'add', '-A'], { env })
      spawnSync('git', ['-C', proj, 'commit', '-q', '-m', 'i'], { env })
      spawnSync('git', ['-C', proj, 'update-ref', 'refs/remotes/origin/main', 'HEAD'], { env })
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    })

    test('확인받은 스펙이 없는 기능 지시서는 워크트리를 만들기 전에 5 로 멈춘다', () => {
      writeFileSync(spec, '# 일\n허락: push 는 허락했다.\n\n## 할 일\n1. 화면에 취소 단추를 더한다\n')
      const r = launch(['--repo', proj, '--name', 'x', '--base', 'main', '--', ...CLAUDE])
      assert.equal(r.code, 5, both(r))
      assert.match(r.stderr, /spec\.md:5: 루프: `## 할 일` 아래 첫 줄이 .* 가운데 하나가 아니다: 화면에 취소 단추를 더한다/)
      assert.match(r.stderr, /--lint-ack/)
      assert.deepEqual(lines('make '), [])
      assert.deepEqual(lines('orca orchestration worker-start'), [])
      // 작업 트리에만 있는 스펙을 상대경로로 적어도 막는다
      writeFileSync(join(proj, 'docs/features/a/draft.md'), '# 기능\n확인: 2026-11-02\n')
      writeFileSync(spec, '# 일\n허락: push 는 허락했다.\n기능 단계: implementation\n\n## 할 일\n루프를 쓴다(스펙: docs/features/a/draft.md)\n')
      const draft = launch(['--repo', proj, '--name', 'x', '--base', 'main', '--', ...CLAUDE])
      assert.equal(draft.code, 5, both(draft))
      assert.match(draft.stderr, /루프: 스펙 `docs\/features\/a\/draft\.md` 이 origin\/main 에 없다/)
      assert.deepEqual(lines('make '), [])
    })

    test('기준 브랜치의 확인받은 스펙을 가리키면 띄운다', () => {
      writeFileSync(spec, '# 일\n허락: push 는 허락했다.\n기능 단계: implementation\n브랜치: `feat/x`\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md). plan 부터 한다\n')
      const r = launch(['--repo', proj, '--name', 'x', '--base', 'main', '--', ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      assert.doesNotMatch(r.stderr, /루프:/)
    })

    test('PR 줄이 있는 기능 항목에 구현 worker 를 띄우면 붙은 PR 줄을 출력한다', () => {
      const row = (id: string, number: number, name: string, after: string[] = []) => ({ id, number, name, requirements: [], after, status: after.length ? '차례 전' : '계획 전', prs: [] })
      mkdirSync(join(proj, '.omc'), { recursive: true })
      writeFileSync(join(proj, '.omc', 'board.json'), JSON.stringify({ items: [{ id: 'feat-a', title: '기능', status: 'doing', feature: 'docs/features/a', 'feature-repo': realpathSync(proj),
        details: [{ text: '1. 기능 technical-design', done: true }], 'pr-rows': [row('r1', 1, '저장'), row('r2', 2, '화면', ['r1'])] }] }))
      // 번호를 정하지 않으면 가장 앞 미머지 줄에 붙고 그 줄이 출력에 보인다
      writeFileSync(spec, '# 일\n허락: push 는 허락했다.\n보드 항목 id: feat-a\n기능 단계: implementation 1/2\n브랜치: `feat/x`\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md). plan 부터 한다\n')
      const r = launch(['--repo', proj, '--name', 'x', '--base', 'main', '--', ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^BOARD-PR-ROW feat-a PR1 저장$/m)
      // 없는 줄 번호는 워크트리를 만들기 전에 막는다
      resetLog()
      writeFileSync(spec, '# 일\n허락: push 는 허락했다.\n보드 항목 id: feat-a\n기능 단계: implementation 2/2\nPR 줄: 9\n브랜치: `feat/y`\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md). plan 부터 한다\n')
      const none = launch(['--repo', proj, '--name', 'y', '--base', 'main', '--', ...CLAUDE])
      assert.equal(none.code, 5, both(none))
      assert.match(none.stderr, /보드: 항목 feat-a 에 PR 줄 9 가 없다\. 있는 줄: 1 저장, 2 화면/)
      assert.deepEqual(lines('orca orchestration worker-start'), [])
    })

    test('`루프 없이: <이유>` 와 `스펙: 새로 쓴다` 도 띄운다', () => {
      for (const first of ['루프 없이: 오타만 고친다', '루프를 쓴다(스펙: 새로 쓴다)']) {
        resetLog()
        state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
        writeFileSync(spec, `# 일\n허락: push 는 허락했다.\n브랜치: \`feat/x\`\n기능 단계: spec\n## 할 일\n${first}\n`)
        const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
        assert.equal(r.code, 0, `${first}\n${both(r)}`)
        assert.match(r.stdout, /LAUNCHED ctx_1/)
      }
    })

    test('보드 항목 id 도 붙일 항목도 없으면 5 로 멈추고, id 를 적은 버그 수정은 새 항목을 만든다', () => {
      const board = join(proj, '.omc/board.json')
      mkdirSync(dirname(board), { recursive: true })
      writeFileSync(board, JSON.stringify({ items: [] }))
      const head = '# 일\n허락: push 는 허락했다.\n브랜치: `fix/typo`\n'
      writeFileSync(spec, `${head}\n## 할 일\n루프 없이: 오타만 고친다\n`)
      const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
      assert.equal(r.code, 5, both(r))
      assert.match(r.stderr, /보드: 붙일 보드 항목을 찾지 못했다\(브랜치 fix\/typo, 업무 없음, 기능 폴더 없음\)/)
      assert.deepEqual(lines('make '), [])
      assert.deepEqual(lines('orca orchestration worker-start'), [])
      resetLog()
      state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
      writeFileSync(spec, `${head}보드 항목 id: fix-typo\n\n## 할 일\n루프 없이: 오타만 고친다\n`)
      const given = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
      assert.equal(given.code, 0, both(given))
      assert.deepEqual(JSON.parse(readFileSync(board, 'utf8')).items.map((item: { id: string }) => item.id), ['fix-typo'])
    })
  })
})

describe('같은 항목의 정리가 도는 동안 단계가 맞지 않으면 기다린다', () => {
  const STAGE = 'spec.md:5: 보드: 항목 feature-a 의 다음 단계는 technical-design 인데 지시서는 implementation 1/1 부터 시작한다. 같은 항목의 정리(finish)가 끝났는지 확인한다'

  function localEnv(): void {
    delete env.ORCA_ENVIRONMENT
    delete env.ORCA_PAIRING_CODE
  }

  function projWithBoard(item: Record<string, unknown>): string {
    const proj = join(tmp, 'proj')
    spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
    mkdirSync(join(proj, '.orch'), { recursive: true })
    writeFileSync(join(proj, '.orch/board.json'), JSON.stringify({ items: [item] }))
    writeFileSync(spec, '# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n보드 항목 id: feature-a\n기능 단계: implementation 1/1\n')
    return proj
  }

  function finishPid(proj: string, number: string, pid: string): void {
    const dir = join(proj, '.orch/queue')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `finish-${number}.pid`), `${pid}\n`)
  }

  function stageLint(rows: string[]): void {
    const file = join(tmp, 'spec-lint-stage.sh')
    writeFileSync(file, `#!/bin/bash\ncat <<'EOF'\n${rows.join('\n')}\nEOF\necho "spec-lint: 막을 발견 ${rows.length}건" >&2\nexit 1\n`)
    chmodSync(file, 0o755)
    env.SPEC_LINT = file
  }

  test('같은 항목의 정리가 도는 동안 단계가 맞지 않으면 대기열에 넣고 워크트리를 만들지 않는다', () => {
    localEnv()
    const proj = projWithBoard({ id: 'feature-a', status: 'doing', pr: '#289' })
    finishPid(proj, '289', String(process.pid))
    stageLint([STAGE])
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCH-QUEUED \S+ 같은 보드 항목의 정리\(finish\)가 돌아 단계가 아직 맞지 않는다/)
    assert.doesNotMatch(r.stderr, /거부:/)
    assert.doesNotMatch(both(r), /끝났는지 확인한다/)
    assert.deepEqual(lines('make '), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
    const rows = launchWaits(proj)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].item, 'feature-a')
    assert.equal(rows[0].stage, 'implementation 1/1')
    assert.equal(rows[0].lastTry?.cause, 'other')
    assert.equal(rows[0].lastTry?.retryAt, undefined)
    assert.equal(rows[0].claimedAt, undefined)
  })

  test('정리가 돌지 않으면 단계가 맞지 않아 안내와 함께 막는다', () => {
    localEnv()
    const proj = projWithBoard({ id: 'feature-a', status: 'doing', pr: '#289' })
    stageLint([STAGE])
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /같은 항목의 정리\(finish\)가 끝났는지 확인한다/)
    assert.match(r.stderr, /보드 항목을 정하지 못한/)
    assert.equal(existsSync(join(proj, '.orch/queue/launch-wait.json')), false)
    assert.deepEqual(lines('make '), [])
    assert.deepEqual(lines('orca orchestration worker-start'), [])
  })

  test('다른 보드 발견이 있으면 정리가 돌아도 막는다', () => {
    localEnv()
    const proj = projWithBoard({ id: 'feature-a', status: 'doing', pr: '#289' })
    finishPid(proj, '289', String(process.pid))
    stageLint([STAGE, 'spec.md:1: 보드: 붙일 보드 항목을 찾지 못했다'])
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /붙일 보드 항목을 찾지 못했다/)
    assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED/)
    assert.equal(existsSync(join(proj, '.orch/queue/launch-wait.json')), false)
    assert.deepEqual(lines('make '), [])
  })

  test('preflight 는 정리가 돌아도 대기열에 넣지 않고 막는다', () => {
    localEnv()
    const proj = projWithBoard({ id: 'feature-a', status: 'doing', pr: '#289' })
    finishPid(proj, '289', String(process.pid))
    stageLint([STAGE])
    recordHistory(proj, {
      dispatch: 'ctx_old', task: 'task_1', terminal: 'term_old', worktree, branch: 'feat/a', run: null,
      at: '2026-11-05T00:00:00Z', title: '이전 작업', row: 'impl-planned', agent: 'claude', model: 'm', effort: null, retry_of: null, spec,
    })
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', proj, '--task', 'task_1', '--preflight', '--', ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /끝났는지 확인한다/)
    assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED|PREFLIGHT-OK/)
    assert.equal(existsSync(join(proj, '.orch/queue/launch-wait.json')), false)
  })

  test('원격 띄우기는 정리가 돌아도 대기열에 넣지 않고 막는다', () => {
    localEnv()
    const proj = projWithBoard({ id: 'feature-a', status: 'doing', pr: '#289' })
    finishPid(proj, '289', String(process.pid))
    stageLint([STAGE])
    state({ next_ids: ['ctx_1'] })
    const r = launch(['--repo', proj, '--name', 'x', '--', ...CLAUDE, '--environment', 'other'])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /끝났는지 확인한다/)
    assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED/)
    assert.equal(existsSync(join(proj, '.orch/queue/launch-wait.json')), false)
  })

  test('정리 프로세스는 pr, merged-pr, worker 줄, PR 줄의 번호만 보고 줄 순번은 보지 않는다', () => {
    const proj = join(tmp, 'proj')
    spawnSync('git', ['init', '-q', '-b', 'main', proj], { env })
    const specPath = join(tmp, 'item-spec.md')
    writeFileSync(specPath, '보드 항목 id: feature-a\n')
    const board = join(proj, '.orch/board.json')
    mkdirSync(dirname(board), { recursive: true })
    const writeItem = (item: Record<string, unknown>) => writeFileSync(board, JSON.stringify({ items: [item] }))
    const mark = (number: string, pid: string) => {
      mkdirSync(join(proj, '.orch/queue'), { recursive: true })
      writeFileSync(join(proj, '.orch/queue', `finish-${number}.pid`), `${pid}\n`)
    }
    const clear = () => rmSync(join(proj, '.orch/queue'), { recursive: true, force: true })
    const alive = String(process.pid)
    const dead = String(spawnSync(process.execPath, ['-e', '']).pid)

    writeItem({ id: 'feature-a', pr: '#289' })
    mark('289', alive)
    assert.equal(itemFinishRunning(proj, specPath, ''), true)
    clear()
    mark('289', dead)
    assert.equal(itemFinishRunning(proj, specPath, ''), false)
    clear()
    mark('290', alive)
    assert.equal(itemFinishRunning(proj, specPath, ''), false)

    clear()
    writeItem({ id: 'feature-a', 'merged-pr': '머지 #301' })
    mark('301', alive)
    assert.equal(itemFinishRunning(proj, specPath, ''), true)

    clear()
    writeItem({ id: 'feature-a', workers: [{ worktree: 'wt', pr: 300 }, { worktree: 'other', pr: 'nope' }] })
    mark('300', alive)
    assert.equal(itemFinishRunning(proj, specPath, ''), true)

    clear()
    writeItem({ id: 'feature-a', 'pr-rows': [{ id: 'r1', name: '화면', number: 7, prs: [{ repo: '', number: 289 }] }] })
    mark('7', alive)
    assert.equal(itemFinishRunning(proj, specPath, ''), false)
    mark('289', alive)
    assert.equal(itemFinishRunning(proj, specPath, ''), true)

    clear()
    writeItem({ id: 'other', pr: '#289' })
    mark('289', alive)
    assert.equal(itemFinishRunning(proj, specPath, ''), false)
    rmSync(board)
    assert.equal(itemFinishRunning(proj, specPath, ''), false)
  })
})

describe('Codex worker 의 ssh-agent 설정', () => {
  let proj: string
  let wt: string

  const gitOut = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' })

  // lib-ssh-agent.spec.ts 가 설정 함수를 따로 본다. 여기서는 launch-worker 가 Codex 에만 부르는지 본다.
  beforeEach(() => {
    proj = join(tmp, 'sshproj')
    wt = join(tmp, 'sshwt')
    assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', proj], { env }).status, 0)
    assert.equal(gitOut(proj, 'commit', '-q', '--allow-empty', '-m', 'init').status, 0)
    assert.equal(gitOut(proj, 'worktree', 'add', '-q', '-b', 'feature/ssh', wt).status, 0)
    env.FAKE_WT_DEFAULT = `${wt}`
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  })

  test('codex 면 그 워크트리에만 core.sshCommand 를 두고 공유 설정은 그대로다', () => {
    env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    const r = launch(['--worktree', wt, '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, 'config', '--worktree', '--get', 'core.sshCommand').stdout.trim(), 'ssh -o IdentityAgent=/tmp/agent.sock')
    assert.equal(gitOut(proj, 'config', '--local', '--get', 'core.sshCommand').status, 1)
    assert.equal(gitOut(proj, 'config', '--get', 'core.sshCommand').status, 1)
    assert.match(r.stdout, /SSH-AGENT/)
  })

  test('claude 면 설정하지 않는다', () => {
    env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    const r = launch(['--worktree', wt, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, 'config', '--get', 'core.sshCommand').status, 1)
  })

  test('SSH_AUTH_SOCK 이 없으면 codex 여도 설정하지 않는다', () => {
    delete env.SSH_AUTH_SOCK
    const r = launch(['--worktree', wt, '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, 'config', '--get', 'core.sshCommand').status, 1)
  })

  test('사용자가 정한 core.sshCommand 는 덮지 않고 알린다', () => {
    env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    assert.equal(gitOut(proj, 'config', '--local', 'core.sshCommand', 'ssh -i /my/key').status, 0)
    const r = launch(['--worktree', wt, '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, 'config', '--get', 'core.sshCommand').stdout.trim(), 'ssh -i /my/key')
    assert.match(r.stderr, /SSH-AGENT 건너뜀/)
  })
})

describe('한국어 커밋 검사 걸기', () => {
  let proj: string
  let wt: string

  const gitOut = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' })
  const hooksPath = () => gitOut(wt, 'config', '--worktree', '--get', 'core.hooksPath').stdout.trim()

  // lib-commit-check.spec.ts 가 설치와 훅 동작을 따로 본다. 여기서는 launch-worker 가 에이전트와 상관없이 부르고 결과 줄을 내는지 본다.
  beforeEach(() => {
    proj = join(tmp, 'checkproj')
    wt = join(tmp, 'checkwt')
    assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', proj], { env }).status, 0)
    assert.equal(gitOut(proj, 'commit', '-q', '--allow-empty', '-m', 'init').status, 0)
    assert.equal(gitOut(proj, 'worktree', 'add', '-q', '-b', 'feature/check', wt).status, 0)
    env.FAKE_WT_DEFAULT = `${wt}`
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  })

  for (const [name, agent] of [['claude', CLAUDE], ['codex', CODEX]] as const) {
    test(`${name} 로 띄워도 그 워크트리에만 훅 폴더를 걸고 진행 줄을 낸다`, () => {
      const r = launch(['--worktree', wt, '--', ...agent])
      assert.equal(r.code, 0, both(r))
      assert.match(hooksPath(), /\/orch-hooks$/)
      assert.equal(gitOut(proj, 'config', '--get', 'core.hooksPath').status, 1)
      assert.match(r.stdout, /^한국어 커밋 검사를 걸었다: .*\/orch-hooks$/m)
      assert.doesNotMatch(r.stdout, /COMMIT-CHECK-/)
    })
  }

  test('짧은 출력에서는 걸었다는 진행 줄을 내지 않는다', () => {
    env.ORCH_OUTPUT = 'short'
    const r = launch(['--worktree', wt, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(hooksPath(), /\/orch-hooks$/)
    assert.doesNotMatch(r.stdout, /한국어 커밋 검사|COMMIT-CHECK-/)
  })

  test('워크트리에 사용자가 둔 core.hooksPath 가 있으면 덮지 않고 판정 줄로 알리며 띄운다', () => {
    assert.equal(gitOut(proj, 'config', '--local', 'extensions.worktreeConfig', 'true').status, 0)
    assert.equal(gitOut(wt, 'config', '--worktree', 'core.hooksPath', '/elsewhere').status, 0)
    env.ORCH_OUTPUT = 'short'
    const r = launch(['--worktree', wt, '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(hooksPath(), '/elsewhere')
    assert.match(r.stdout, /^COMMIT-CHECK-SKIP 워크트리에 core\.hooksPath 가 이미 있다: \/elsewhere$/m)
    assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
  })

  test('저장소 설정 worker.commit_check 가 false 면 걸지 않고 진행 줄만 낸다', () => {
    mkdirSync(join(proj, '.orch'), { recursive: true })
    writeFileSync(join(proj, '.orch', 'config.json'), JSON.stringify({ worker: { commit_check: false } }))
    const r = launch(['--worktree', wt, '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, 'config', '--get', 'core.hooksPath').status, 1)
    assert.match(r.stdout, /^한국어 커밋 검사를 걸지 않는다: 설정 worker\.commit_check 가 false 다$/m)
    assert.doesNotMatch(r.stdout, /COMMIT-CHECK-/)
  })

  test('켜진 채 띄운 워크트리를 끈 뒤 다시 띄우면 앞서 건 훅을 푼다', () => {
    assert.equal(launch(['--worktree', wt, '--', ...CLAUDE]).code, 0)
    const hooks = hooksPath()
    assert.match(hooks, /\/orch-hooks$/)
    mkdirSync(join(proj, '.orch'), { recursive: true })
    writeFileSync(join(proj, '.orch', 'config.json'), JSON.stringify({ worker: { commit_check: false } }))
    state({ next_ids: ['ctx_2'], dispatches: { ctx_2: shown('input_accepted') } })
    const r = launch(['--worktree', wt, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, 'config', '--get', 'core.hooksPath').status, 1)
    assert.equal(existsSync(hooks), false)
    assert.match(r.stdout, /앞서 건 훅을 풀었다/)
  })

  test('worker.commit_check 가 true 나 false 가 아니면 설정 오류로 멈춘다', () => {
    mkdirSync(join(proj, '.orch'), { recursive: true })
    writeFileSync(join(proj, '.orch', 'config.json'), JSON.stringify({ worker: { commit_check: 'no' } }))
    const r = launch(['--worktree', wt, '--', ...CODEX])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /worker\.commit_check 는 true 나 false 여야 한다/)
    assert.equal(lines('orca orchestration worker-start').length, 0)
  })

  test('설정 오류는 새 워크트리를 만들기 전에 멈춘다', () => {
    mkdirSync(join(proj, '.orch'), { recursive: true })
    writeFileSync(join(proj, '.orch', 'config.json'), JSON.stringify({ worker: { commit_check: 'no' } }))
    const r = launch(['--repo', proj, '--name', 'fresh', '--', ...CODEX])
    assert.equal(r.code, 2, both(r))
    assert.doesNotMatch(both(r), /워크트리를 만들었다/)
    assert.equal(lines('make ').length, 0)
  })

  test('주 checkout 에 띄우면 걸지 않고 판정 줄로 알린다', () => {
    env.FAKE_WT_DEFAULT = `${proj}`
    const r = launch(['--worktree', proj, '--', ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(proj, 'config', '--get', 'core.hooksPath').status, 1)
    assert.match(r.stdout, /^COMMIT-CHECK-SKIP 주 checkout 이라 걸지 않는다$/m)
  })
})

describe('짧은 출력', () => {
  test('LAUNCHED 에 터미널을 넣고 worker-start JSON 대신 LAUNCH-EFFECTIVE 만 남기며 단계 줄을 내지 않는다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    env.ORCH_OUTPUT = 'short'
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    const out = r.stdout.trim().split('\n').filter(line => !line.startsWith('USAGE-UNKNOWN '))
    assert.equal(out.length, 2, r.stdout)
    assert.deepEqual(JSON.parse(out[0].slice('LAUNCH-EFFECTIVE '.length)), { candidateOverride: { row: 'impl-planned', agent: 'claude', model: 'm', effort: '기본', reason: '실행 경로 테스트용 가짜 모델' } })
    assert.match(out[1], new RegExp(`^LAUNCHED ctx_1 \\S+ ${worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
  })

  test('시간 초과는 짧은 출력에도 STALLED-START 줄로 근거를 남긴다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('worktree_creating') } })
    env.ORCH_OUTPUT = 'short'
    const r = launch(['--worktree', worktree, '--watch', '2', '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STALLED-START ctx_1 worktree_creating watch=2s,no-signs-of-life terminal=- screen=unavailable$/m)
    assert.deepEqual(lines('orca orchestration worker-abandon'), [])
    assert.equal(lines('orca orchestration worker-start').length, 1)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
  })

  test('단계가 없어도 시간 초과로 abandon 하거나 재시도하지 않는다', () => {
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: { flat: '' } } })
    env.ORCH_OUTPUT = 'short'
    const r = launch(['--worktree', worktree, '--watch', '1', '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STALLED-START ctx_1 - watch=1s,no-signs-of-life terminal=- screen=unavailable$/m)
    assert.deepEqual(lines('orca orchestration worker-abandon'), [])
    assert.equal(lines('orca orchestration worker-start').length, 1)
  })

  test('worker-start 가 실패하면 receipt 전체를 START-FAIL 한 줄로 남긴다', () => {
    state({ start_fails: true })
    env.ORCH_OUTPUT = 'short'
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    const line = r.stdout.split('\n').find((l) => l.startsWith('START-FAIL ')) ?? ''
    assert.deepEqual(JSON.parse(line.slice('START-FAIL '.length)), { ok: false, result: { failedStage: 'agent_readiness' } })
  })

  test('남은 터미널 거부는 REFUSED 한 줄이다', () => {
    state({ next_ids: ['ctx_1'], terminals: [{ handle: 'term_old', title: 'claude 앞 세션', worktreePath: worktree }] })
    env.ORCH_OUTPUT = 'short'
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout.replace(/^USAGE-UNKNOWN .*\n/m, ''), /^REFUSED 이 워크트리에 터미널이 남아 있다.*\n$/)
  })
})

// 실제 진입점에서 종료 코드 종류와 출력·상태를 fixture 와 대조한다.
describe('CLI 와 함수 진입점 대응', () => {
  for (const example of [
    { name: '성공', code: 0, values: { next_ids: ['ctx_cli'] } },
    { name: '실행 실패', code: 1, values: { next_ids: ['ctx_cli'], start_fails: true } },
    { name: '사용법 오류', code: 2, values: {}, extra: ['--unknown-option'] },
    { name: '이어 쓰기 실패', code: 3, values: { next_ids: ['ctx_cli'], start_errors: ['agent_unconfigured: missing'] }, terminal: true },
    { name: '모델 거부', code: 4, values: {}, models: true },
    { name: 'lint 거부', code: 5, values: {}, lint: true },
  ]) {
    test(`${example.name} 의 출력·종료·상태가 같다`, () => {
      if (example.models) env.CODEX_BIN = linkBin(tmp, 'codex', `console.log(JSON.stringify({ models: [{ slug: 'allowed', supported_reasoning_levels: [] }] }))`)
      if (example.lint) {
        const lint = join(tmp, 'lint.sh')
        writeFileSync(lint, '#!/bin/sh\nexit 1\n')
        env.SPEC_LINT = lint
      }
      const args = ['--worktree', worktree, '--watch', '0', ...(example.extra ?? []), '--', ...(example.terminal ? ['--terminal', 'term_cli'] : CODEX)]
      state(example.values)
      const real = launch(args, 'bash', true, SCRIPT)
      const realState = readFileSync(stateFile, 'utf8')
      const realLog = existsSync(log) ? readFileSync(log, 'utf8') : ''
      state(example.values)
      resetLog()
      const fake = launch(args)
      assert.equal(real.code, example.code, both(real))
      assert.deepEqual(fake, real)
      assert.equal(readFileSync(stateFile, 'utf8'), realState)
      assert.equal(existsSync(log) ? readFileSync(log, 'utf8') : '', realLog)
    })
  }
})


describe('실제 spec-lint의 CLI와 함수 판정 대응', () => {
  for (const example of [{ name: '막음', code: 5 }, { name: '경로 경고', code: 0 }]) {
    test(`${example.name}의 launch 출력·종료·상태·호출 기록이 같다`, () => {
      assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', worktree], { env }).status, 0)
      assert.equal(spawnSync('git', ['-C', worktree, 'commit', '-q', '--allow-empty', '-m', 'init'], { env }).status, 0)
      env.SPEC_LINT = fileURLToPath(new URL('../scripts/spec/spec-lint.ts', import.meta.url))
      writeFileSync(spec, '# 일\n허락: push는 허락했다.\n브랜치: `feat/x`\n## 할 일\n' +
        (example.code === 5 ? '화면에 취소 단추를 더한다\n' : '루프 없이: 테스트 지시서다\n`src/not-found.ts`를 만든다\n'))
      const args = ['--worktree', worktree, '--watch', '0', '--', ...CLAUDE]
      const values = { next_ids: ['ctx_spec'], dispatches: { ctx_spec: shown('input_accepted') } }
      state(values)
      const real = launch(args, 'bash', true, SCRIPT)
      assert.equal(real.code, example.code, both(real))
      assert.match(real.stderr, example.code === 5 ? /루프:/ : /경로:.*src\/not-found\.ts/)
      const realState = readFileSync(stateFile, 'utf8')
      const realLog = existsSync(log) ? readFileSync(log, 'utf8') : ''
      state(values)
      resetLog()
      const fake = launch(args)
      assert.deepEqual(fake, real)
      assert.equal(readFileSync(stateFile, 'utf8'), realState)
      assert.equal(existsSync(log) ? readFileSync(log, 'utf8') : '', realLog)
    })
  }
})

// 차례 1-2. 지시서의 `번호 예약:` 줄마다 예약 명령을 부르고 받은 번호를 지시서 블록에 적는다(lib/spec-reserve.ts)
describe('번호 미리 잡기', () => {
  function reserveFake(body: string): void {
    const file = join(tmp, 'reserve.sh')
    writeFileSync(file, `echo "reserve $*" >> "$FAKE_LOG"\n${body}\n`)
    env.RESERVE_MIGRATION = file
  }
  const SPEC = '# 일\n\n브랜치: `feat/x`\n허락: push 는 허락했다.\n번호 예약: sql analysis-api care profile refresh\n번호 예약: adr analysis-api source tools\n'

  test('줄마다 브랜치와 함께 예약하고 지시서에 잡아 준 번호 블록을 적는다. 다시 띄우면 블록을 바꿔 쓴다', () => {
    writeFileSync(spec, SPEC)
    reserveFake('case "$*" in *adr*) echo "RESERVED analysis-api ADR-105 docs/adr/105-source-tools.md";; *) echo "RESERVED analysis-api V157 db/V157__care_profile_refresh.sql reused";; esac')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    const calls = lines('reserve ')
    assert.equal(calls.length, 2, calls.join('\n'))
    assert.match(calls[0], /--kind sql --module analysis-api --name care profile refresh --branch feat\/x$/)
    assert.match(calls[1], /--kind adr --module analysis-api --name source tools --branch feat\/x$/)
    assert.match(r.stdout, /^RESERVED-FOR-SPEC sql analysis-api V157 db\/V157__care_profile_refresh\.sql$/m)
    const text = readFileSync(spec, 'utf8')
    assert.ok(text.includes('번호 예약: adr analysis-api source tools\n<!-- orch-reserved:'), text)
    assert.ok(text.includes('- sql analysis-api care profile refresh: V157 `db/V157__care_profile_refresh.sql`\n'), text)
    assert.ok(text.includes('- adr analysis-api source tools: ADR-105 `docs/adr/105-source-tools.md`\n<!-- /orch-reserved -->'), text)
    // 같은 지시서로 다시 띄워도 블록은 하나다
    state({ next_ids: ['ctx_2'], dispatches: { ctx_2: shown('input_accepted') } })
    assert.equal(launch(['--worktree', worktree, '--', ...CLAUDE]).code, 0)
    assert.equal(readFileSync(spec, 'utf8').split('orch-reserved:').length, 2)
  })

  test('예약이 조회 실패로 끝나면 경고하고 그 줄은 적지 않은 채 띄운다', () => {
    writeFileSync(spec, SPEC)
    reserveFake('echo "LOOKUP-FAIL gh"; exit 1')
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
    const r = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: 번호를 잡지 못했다\(sql analysis-api care profile refresh, 종료 코드 1\)/)
    assert.ok(!readFileSync(spec, 'utf8').includes('orch-reserved'))
  })

  test('예약의 사용법 오류, 틀린 줄, 브랜치 줄 없음은 worker 를 띄우기 전에 2 다', () => {
    state({})
    writeFileSync(spec, SPEC)
    reserveFake('echo "모르는 모듈" >&2; exit 2')
    assert.equal(launch(['--worktree', worktree, '--', ...CLAUDE]).code, 2)
    writeFileSync(spec, '# 일\n\n브랜치: `feat/x`\n허락: push 는 허락했다.\n번호 예약: version analysis-api x\n')
    const bad = launch(['--worktree', worktree, '--', ...CLAUDE])
    assert.equal(bad.code, 2, both(bad))
    assert.match(bad.stderr, /번호 예약 줄은/)
    writeFileSync(spec, '# 일\n\n허락: push 는 허락했다.\n번호 예약: sql analysis-api x\n')
    assert.equal(launch(['--worktree', worktree, '--', ...CLAUDE]).code, 2)
    assert.equal(lines('orca orchestration worker-start').length, 0)
  })
})


test('메인이 아닌 Run 의 이유 있는 띄우기는 알림 뒤 dispatch 기록에도 이유를 남긴다', () => {
  const entries = join(worktree, '.orch', 'state', 'loop-runs')
  mkdirSync(entries, { recursive: true })
  writeFileSync(join(entries, 'main.json'), JSON.stringify({ run: 'main', registered_at: '2026-11-17T00:00:00Z', coordinator_terminal: 'tm' }))
  state({ main_guard: true, terminals: [{ handle: 'tm', agentIdentity: 'codex' }], next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  const done = launch(['--worktree', worktree, '--run', 'other', '--not-main', '승인받은 긴급 수정', '--', ...CODEX])
  assert.equal(done.code, 0, both(done))
  const record = JSON.parse(readFileSync(join(worktree, '.orch', 'state', 'launched-workers', 'ctx_1.json'), 'utf8'))
  assert.equal(record.not_main, '승인받은 긴급 수정')
  assert.equal(record.main_guard.main, 'main')
  assert.equal(record.main_guard.target_repo, worktree)
  const called = readFileSync(log, 'utf8')
  assert.ok(called.indexOf('orchestration send') < called.indexOf('orchestration worker-start'))
})

describe('grokRules', () => {
  test('AGENTS.md 가 있고 extra_rule_dirs 가 없으면 읽기 문장과 경고를 낸다', () => {
    writeFileSync(join(worktree, 'AGENTS.md'), 'x')
    const home = join(tmp, 'grok')
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), '[paths]\n# extra_rule_dirs = ["~/.agents"]\n')
    const rules = grokRules(worktree, home)
    assert.equal(rules.line, ` 일을 시작하기 전에 ${join(worktree, 'AGENTS.md')} 를 읽고 따른다.`)
    assert.match(rules.warning ?? '', /extra_rule_dirs/)
  })

  test('AGENTS.md 가 없고 extra_rule_dirs 가 있으면 아무것도 붙이지 않는다', () => {
    const home = join(tmp, 'grok')
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), '[paths]\nextra_rule_dirs = ["~/.agents"]\n')
    assert.deepEqual(grokRules(worktree, home), { line: '', warning: null })
  })
})

describe('기능 이슈(docs/features/issue-tracking)', () => {
  let f: IssueFixture
  let wt: string

  // 이슈 fixture 의 저장소에서 띄운다. 대역 gh, 머신 정책, 낱말 목록은 fixture 값을 쓰고 Orca 는 이 파일의 가짜다
  beforeEach(() => {
    f = issueFixture()
    const git = (...args: string[]) => assert.equal(spawnSync('git', args, { env }).status, 0, args.join(' '))
    git('-C', f.repo, 'commit', '-q', '--allow-empty', '-m', 'init')
    wt = join(tmp, 'issuewt')
    const make = join(tmp, 'make-issue-worktree.sh')
    writeFileSync(make, `echo "make $*" >> "$FAKE_LOG"\ngit -C ${f.repo} worktree add -q -b feature/issue ${wt} >/dev/null 2>&1 || exit 1\necho ${wt}\n`)
    for (const key of ['GH', 'FAKE_GH_STATE', 'ORCH_MULTI_MAC_POLICY', 'ORCH_PRIVATE_WORDS', 'ORCH_GH_CACHE']) env[key] = f.env[key]
    env.MAKE_WORKTREE = make
    env.FAKE_WT_DEFAULT = `${wt}`
    env.GIT_CEILING_DIRECTORIES = tmp + delimiter + f.root
    // 설정을 켠 뒤 올린 항목이라 기존 항목 목록은 비어 있다
    mkdirSync(join(f.repo, '.orch', 'state'), { recursive: true })
    writeFileSync(join(f.repo, '.orch', 'state', 'issues.json'), JSON.stringify({ baseline: { [realpathSync(f.repo)]: [] }, items: {} }))
    state({ next_ids: ['ctx_1'], dispatches: { ctx_1: shown('input_accepted') } })
  })
  afterEach(() => rmSync(f.root, { recursive: true, force: true }))

  function issueSpec(head = ''): void {
    writeFileSync(spec, `# 기능 A 설계\n\n보드 항목 id: feat-a\n${head}허락: push 와 draft PR 생성은 사용자가 허락했다.\n\n## 할 일\n\n루프를 쓴다(스펙: docs/features/a/spec.md)\n`)
  }
  const launchIssue = () => launch(['--repo', f.repo, '--name', 'issue', '--', ...CLAUDE])
  const startSpec = () => lines('orca orchestration worker-start').join('\n')

  test('설계부터 시작하는 첫 worker 의 지시서 줄에 이슈 안내가 있고 이슈는 worker 시작 전에 만들어져 보드에 연결된다', () => {
    issueSpec()
    const r = launchIssue()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^ISSUE-CREATED feat-a https:\/\/github\.com\/jon890\/fos-skills\/issues\/1$/m)
    assert.match(startSpec(), /이슈: https:\/\/github\.com\/jon890\/fos-skills\/issues\/1\. PR 본문에 이 줄을 그대로 두고/)
    assert.equal(boardItems(f).find((row) => row.id === 'feat-a')?.issue, 'https://github.com/jon890/fos-skills/issues/1')
  })

  test('지시서의 이슈 줄이 가리키는 이슈를 다른 쪽이 맡았으면 worker 를 시작하지 않는다', () => {
    patchGh(f, { issues: { 'jon890/fos-skills#7': { title: '있던 이슈', comments: [{ id: 1, ...claimMarker('jon890', PEER) }], assignees: [], state: 'open' } } })
    issueSpec('이슈: 7\n')
    const r = launchIssue()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^CLAIM-REFUSED feat-a 이미 맡은 쪽이 있다/m)
    assert.equal(startSpec(), '')
    assert.equal(creates(f).length, 0)
  })

  test('닫힌 이슈를 적은 이슈 줄은 띄우기를 멈춘다', () => {
    patchGh(f, { issues: { 'jon890/fos-skills#7': { title: '닫힌 이슈', comments: [], assignees: [], state: 'closed' } } })
    issueSpec('이슈: 7\n')
    const r = launchIssue()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /ISSUE-ATTACH-REFUSED feat-a: .*닫혀 있다/)
    assert.equal(startSpec(), '')
  })

  test('지시서에 항목 id 가 없어도 같은 기능의 항목을 다른 맥이 맡았으면 worker 를 시작하지 않는다', () => {
    const url = 'https://github.com/jon890/fos-skills/issues/7'
    patchGh(f, { issues: { 'jon890/fos-skills#7': { title: '이슈', comments: [{ id: 1, ...claimMarker('jon890', PEER) }], assignees: [], state: 'open' } } })
    writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: url }] }))
    writeFileSync(spec, '# 기능 A 설계\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n\n## 할 일\n\n루프를 쓴다(스펙: docs/features/a/spec.md)\n')
    const r = launchIssue()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /CLAIM-REFUSED feat-a 의 이슈/)
    assert.equal(startSpec(), '')
  })

  test('이미 이슈가 있는 항목에 뒤 단계 worker 를 띄우면 지시서 줄에 그 이슈 안내가 들어간다', () => {
    const url = 'https://github.com/jon890/fos-skills/issues/7'
    patchGh(f, { issues: { 'jon890/fos-skills#7': { title: '이슈', comments: [{ id: 1, ...claimMarker('jon890', ME) }], assignees: [], state: 'open' } } })
    writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: url }] }))
    issueSpec()
    const r = launchIssue()
    assert.equal(r.code, 0, both(r))
    assert.match(startSpec(), /이슈: https:\/\/github\.com\/jon890\/fos-skills\/issues\/7\./)
    assert.equal(creates(f).length, 0)
  })
})
