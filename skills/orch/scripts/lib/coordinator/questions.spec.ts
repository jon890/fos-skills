// lib/coordinator/questions.ts 의 미답변 판정과 poll 기록을 가짜 orca 로 본다. Orca 에는 닿지 않는다.
// 가짜 orca 는 ORCA 환경 변수로 넣는다. lib/orca.ts 는 ORCA_CLI_COMMAND 를 읽지 않는다.

import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock } from 'node:test'
import { test } from '../../../tests/helpers/repo-path-test.ts'
import { ageSeconds, dismissQuestion, poll, readDismissed, REPLY_LIMIT, snapshot, unanswered } from './questions.ts'
import { clearLimitCheck, recordWorkerLimited } from '../worker/worker-limited.ts'
import { main as closeQuestion } from '../../question/close-question.ts'
import { MemoryGitHub } from '../../../tests/fixtures/github-memory-model.ts'
import { withGitHub } from '../github/port.ts'

// state.json 을 읽어 답한다. raw 가 있으면 그것을 그대로 내고 rc 로 끝난다.
// check --all 은 부를 때마다 checkSeq 의 다음 값(ok 나 fail)을 따른다. 다 쓰면 마지막 값을 되풀이한다.
// check --types status 는 statuses 를 낸다(statusFail 이면 실패). 받은 인자는 calls.jsonl 에 한 줄씩 적는다. 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const dir = process.env.FAKE_DIR
const argv = process.argv.slice(2)
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify(argv) + '\\n')
const st = JSON.parse(fs.readFileSync(dir + '/state.json', 'utf8'))
const reply = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
if (st.raw !== undefined) {
  process.stdout.write(st.raw)
  process.exit(st.rc || 0)
}
const sub = argv[1]
if (sub === 'run-current') reply({ run: st.current ? { id: st.current } : null })
else if (sub === 'check' && argv[argv.indexOf('--types') + 1] === 'status') {
  if (st.statusFail) { process.stderr.write('status offline'); process.exit(1) }
  reply({ messages: st.statuses || [] })
} else if (sub === 'check' && argv.includes('--all')) {
  const counter = dir + '/all-count'
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0
  fs.writeFileSync(counter, String(n + 1))
  const seq = st.checkSeq || ['ok']
  if (seq[Math.min(n, seq.length - 1)] === 'fail') {
    process.stderr.write('offline\\n')
    process.exit(1)
  }
  reply(st.all === undefined ? { messages: [] } : st.all)
} else if (sub === 'check') reply(st.peek === undefined ? { messages: [] } : st.peek)
else if (sub === 'task-list') { if (st.taskFail) { process.stderr.write('tasks offline'); process.exit(1) }; reply({ tasks: st.tasks || [] }) }
else if (sub === 'inbox') reply({ messages: (st.inbox || {})[argv[argv.indexOf('--terminal') + 1]] || [] })
else if (argv[0] === 'terminal' && sub === 'list' && st.terminals) reply({ terminals: st.terminals })
`

type Json = Record<string, unknown>

let binDir: string
let tmp: string
let env: NodeJS.ProcessEnv
const savedOrca = process.env.ORCA
const savedFakeDir = process.env.FAKE_DIR
const savedPaneKey = process.env.ORCA_PANE_KEY

before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), 'questions-bin-')))
  writeFileSync(join(binDir, 'orca'), FAKE_ORCA)
  chmodSync(join(binDir, 'orca'), 0o755)
})
after(() => {
  if (savedPaneKey === undefined) delete process.env.ORCA_PANE_KEY
  else process.env.ORCA_PANE_KEY = savedPaneKey
  rmSync(binDir, { recursive: true, force: true })
  if (savedOrca === undefined) delete process.env.ORCA
  else process.env.ORCA = savedOrca
  if (savedFakeDir === undefined) delete process.env.FAKE_DIR
  else process.env.FAKE_DIR = savedFakeDir
})

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'questions-')))
  env = {
    ...process.env,
    // 가짜 orca 의 #! 줄과 이벤트 핸들러가 이 테스트의 node 를 쓰게 한다
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    ORCA: join(binDir, 'orca'),
    FAKE_DIR: tmp,
    // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
    GIT_CEILING_DIRECTORIES: dirname(tmp),
  }
  delete env.ORCA_PANE_KEY
  delete process.env.ORCA_PANE_KEY
  delete env.ORCH_DIR
  delete env.ORCA_CLI_COMMAND
  // lib 를 이 프로세스에서 부르는 테스트도 같은 가짜를 쓴다
  process.env.ORCA = env.ORCA
  process.env.FAKE_DIR = tmp
  // 닫은 질문 기록을 이 머신의 폴더에서 읽지 않는다
  env.ORCH_MACHINE_DIR = join(tmp, 'machine')
  process.env.ORCH_MACHINE_DIR = env.ORCH_MACHINE_DIR
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function fake(state: Json): void {
  writeFileSync(join(tmp, 'state.json'), JSON.stringify(state))
}

// orchestration 과 --json 을 뺀 인자
function calls(): string[][] {
  const log = join(tmp, 'calls.jsonl')
  if (!existsSync(log)) return []
  return (
    readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line)
      .map((line) => JSON.parse(line) as string[])
      // orchestration 명령은 모두 --full 로 부른다(lib/orca.ts 의 withFull). 비교에서는 --json 과 --full 을 뺀다
      .map((argv) => {
        assert.ok(argv.includes('--full'), argv.join(' '))
        return argv.slice(1).filter((a) => a !== '--json' && a !== '--full')
      })
  )
}

function message(id = 'q', kind = 'question', extra: Json = {}): Json {
  return {
    id,
    type: kind,
    run_id: 'r',
    to_handle: 'run:r',
    from_handle: 'dispatch:d',
    thread_id: id,
    body: '두 줄\n질문',
    created_at: '2026-01-01T00:00:00Z',
    ...extra,
  }
}

function answer(thread = 'q', extra: Json = {}): Json {
  return message('answer', 'status', { from_handle: 'run:r', to_handle: 'dispatch:d', thread_id: thread, ...extra })
}

test('끝난 dispatch 의 질문은 발신 터미널과 dispatch 메일함을 읽지 않는다', () => {
  const statuses = ['completed', 'failed', 'cancelled', 'canceled', 'abandoned']
  const questions = statuses.map((status) => message(status, 'question', { dispatch_id: status, from_handle: `term_${status}` }))
  const live = message('live', 'question', { dispatch_id: 'live', from_handle: 'term_live' })
  fake({ all: { messages: [...questions, live] } })
  const got = snapshot('r', { rows: { ok: true, rows: statuses.map((status) => ({ dispatchId: status, dispatchStatus: status })) } })
  assert.deepEqual(got.pending, [live])
  assert.deepEqual(
    calls()
      .filter((args) => args[0] === 'inbox')
      .map((args) => args[args.indexOf('--terminal') + 1]),
    ['term_live', 'dispatch:live'],
  )
})

test('관측 뒤 재조회한 failed dispatch·completed Task·닫힌 질문은 조회하지 않는다', () => {
  // 2026-11-12 재조회에서 읽은 상태만 보존한다. 식별자는 바꿨고, 반복 알림 당시 상태를 재현한 것은 아니다.
  const qs = ['a', 'b'].map((id) => message(`observed-${id}`, 'escalation', { dispatch_id: id, task_id: `task-${id}`, from_handle: `term_${id}` }))
  const rows = ['a', 'b'].map((id) => ({
    dispatchId: id,
    taskId: `task-${id}`,
    dispatchStatus: 'failed',
    workerState: 'abandoned',
    terminalState: 'retained',
    resource: { ownershipState: 'owned', releaseState: 'not_requested' },
  }))
  fake({ all: { messages: qs }, tasks: ['a', 'b'].map((id) => ({ id: `task-${id}`, status: 'completed' })) })
  for (const q of qs) dismissQuestion(String(q.id), 'dispatch_inactive')
  assert.deepEqual(snapshot('r', { rows: { ok: true, rows } }).pending, [])
  assert.ok(!calls().some((args) => args[0] === 'inbox' || args[0] === 'task-list'))
})

test('해제된 dispatch 와 끝난 Task 는 답변 메일함을 읽기 전에 뺀다', () => {
  const cases = [
    { dispatchStatus: 'released' },
    { dispatchStatus: 'dispatch_inactive' },
    { resource: { ownershipState: 'released' } },
    { resource: { releaseState: 'released' } },
    { terminalState: 'released' },
  ]
  for (const extra of cases) {
    fake({ all: { messages: [message()] } })
    assert.deepEqual(snapshot('r', { rows: { ok: true, rows: [{ dispatchId: 'd', dispatchStatus: 'running', ...extra }] } }).pending, [])
  }
  for (const status of ['completed', 'failed', 'cancelled', 'canceled']) {
    fake({ all: { messages: [message('q', 'escalation', { task_id: 't' })] }, tasks: [{ id: 't', status }] })
    assert.deepEqual(snapshot('r', { rows: { ok: true, rows: [{ dispatchId: 'd', dispatchStatus: 'running' }] } }).pending, [])
  }
  assert.equal(calls().filter((args) => args[0] === 'inbox').length, 0)
})

test('Task 조회 실패나 잘못된 형식은 한 줄 알리고 열린 질문을 남긴다', () => {
  const q = message('q', 'question', { task_id: 't' })
  for (const extra of [{ tasks: 'invalid' }, { taskFail: true }]) {
    fake({ all: { messages: [q] }, ...extra })
    const lookup = { tasks: new Map<string, ReadonlyMap<string, string> | null>() }
    const before = calls().filter((args) => args[0] === 'task-list').length
    const warning = mock.method(process.stderr, 'write', () => true)
    try {
      assert.deepEqual(snapshot('r', lookup).pending, [q])
      assert.deepEqual(snapshot('r', lookup).pending, [q])
      assert.equal(calls().filter((args) => args[0] === 'task-list').length - before, 1)
      assert.equal(warning.mock.calls.length, 1)
      assert.match(String(warning.mock.calls[0].arguments[0]), /^Task 종료 상태를 확인하지 못해 질문을 남긴다: [^\n]+\n$/)
    } finally {
      warning.mock.restore()
    }
  }
})

test('Task 조회는 짧은 응답을 요청하고 id/status 로만 종료를 확인한다', () => {
  const q = message('q', 'question', { task_id: 't' })
  fake({ all: { messages: [q] }, tasks: [{ id: 't', status: 'completed', spec: '긴 지시서', result: '긴 결과' }] })
  assert.deepEqual(snapshot('r').pending, [])
  assert.deepEqual(
    calls().filter((args) => args[0] === 'task-list'),
    [['task-list', '--run', 'r', '--brief']],
  )
})

test('같은 틱의 Task 결과는 Run 별로 재사용하고 다음 틱에 다시 읽는다', () => {
  const lookup = { tasks: new Map<string, ReadonlyMap<string, string> | null>() }
  const q = message('q', 'question', { task_id: 't' })
  fake({ all: { messages: [q] }, tasks: [{ id: 't', status: 'running', spec: '보관하지 않는 본문' }] })
  assert.deepEqual(snapshot('r', lookup).pending, [q])
  fake({ all: { messages: [q] }, tasks: [{ id: 't', status: 'completed' }] })
  assert.deepEqual(snapshot('r', lookup).pending, [q])
  assert.deepEqual([...lookup.tasks.get('r')!], [['t', 'running']])
  const other = { ...q, run_id: 'other', to_handle: 'run:other' }
  fake({ all: { messages: [other] }, tasks: [{ id: 't', status: 'completed' }] })
  assert.deepEqual(snapshot('other', lookup).pending, [])
  fake({ all: { messages: [q] }, tasks: [{ id: 't', status: 'completed' }] })
  assert.deepEqual(snapshot('r', { tasks: new Map() }).pending, [])
  assert.deepEqual(
    calls()
      .filter((args) => args[0] === 'task-list')
      .map((args) => args[2]),
    ['r', 'other', 'r'],
  )
})

test('열린 Task 와 상태를 모르는 dispatch 의 질문은 남긴다', () => {
  const q = message('q', 'question', { task_id: 't' })
  for (const tasks of [[], [{ id: 't', status: 'running' }], [{ id: 'other', status: 'completed' }]]) {
    fake({ all: { messages: [q] }, tasks })
    assert.deepEqual(snapshot('r', { rows: { ok: false, error: 'offline' } }).pending, [q])
  }
})

test('worker_done 이 오면 아직 running 인 행의 질문도 조회하지 않고 다른 Run 의 보고는 무시한다', () => {
  const question = message('q', 'question', { dispatch_id: 'd', from_handle: 'term_d' })
  fake({ all: { messages: [question] } })
  const rows = { ok: true as const, rows: [{ dispatchId: 'd', dispatchStatus: 'running' }] }
  const done = message('done', 'worker_done', { dispatch_id: 'd' })
  assert.deepEqual(snapshot('r', { rows, done: [done] }).pending, [])
  assert.equal(calls().filter((args) => args[0] === 'inbox').length, 0)
  assert.deepEqual(snapshot('r', { rows, done: [{ ...done, run_id: 'another' }] }).pending, [question])
})

describe('unanswered', () => {
  test('최신 질문의 답은 같은 dispatch 의 앞선 질문도 풀고 그 뒤의 새 질문은 남긴다', () => {
    const q1 = message('q1', 'question', { created_at: '2026-01-01T01:00:00Z', payload: { dispatchId: 'd' } })
    const q2 = message('q2', 'question', { created_at: '2026-01-01T02:00:00Z', payload: JSON.stringify({ dispatchId: 'd' }) })
    const q3 = message('q3', 'question', { created_at: '2026-01-01T03:00:00Z' })
    const other = message('other', 'question', { from_handle: 'dispatch:another' })
    assert.deepEqual(unanswered([q2, q1, answer('q2'), other], 'r'), [other])
    assert.deepEqual(unanswered([q2, q1, answer('q2'), q3], 'r'), [q3])
  })

  test('ack 은 질문을 풀지 않고 코디네이터의 답은 푼다', () => {
    const q = message('q', 'question', { read: 1 })
    const follow = { ...q, id: 'follow', type: 'status', thread_id: 'q' }
    const other = { ...q, id: 'other', run_id: 'other', to_handle: 'run:other' }
    assert.deepEqual(unanswered([q, follow, other], 'r'), [q])
    const reply = { ...follow, id: 'answer', from_handle: 'run:r', to_handle: 'dispatch:d' }
    assert.deepEqual(unanswered([q, reply], 'r'), [])
    const e = message('e', 'escalation')
    assert.deepEqual(unanswered([e, reply], 'r'), [e])
    assert.deepEqual(unanswered([e, { ...reply, thread_id: 'e' }], 'r'), [])
  })

  test('--from 없이 코디네이터 터미널이 보낸 답도 worker 쪽으로 갔으면 답이다', () => {
    const q = message('q', 'escalation', { from_handle: 'term_w' })
    const reply = message('answer', 'status', { from_handle: 'term_coord', to_handle: 'dispatch:d', thread_id: 'q' })
    assert.deepEqual(unanswered([q, reply], 'r'), [])
    assert.deepEqual(unanswered([q, { ...reply, to_handle: 'run:r' }], 'r'), [q])
  })

  test('코디네이터 Run 이 보낸 Orca 자동 안내는 답으로 세지 않고 같은 스레드의 다른 답은 센다', () => {
    const q = message('q')
    const stopped =
      'Your coordinator stopped without answering your question and has no worker running for it. Decide it yourself and say what you chose when you report. If an answer comes later, it still reaches you.'
    const withdrawn = 'Your question was removed before your coordinator read it. Decide it yourself and say what you chose when you report.'
    const noReader = 'No one coordinates Run r now, so no one will read your question. Decide it yourself and say what you chose when you report.'
    for (const body of [stopped, `${stopped}\n`, withdrawn, noReader]) {
      assert.deepEqual(unanswered([q, answer('q', { body })], 'r'), [q], body)
    }
    assert.deepEqual(unanswered([q, answer('q', { body: '이렇게 한다' })], 'r'), [])
    assert.deepEqual(unanswered([q, answer('q', { body: `${stopped} 더` })], 'r'), [])
    assert.deepEqual(unanswered([q, answer('q', { body: stopped, from_handle: 'dispatch:d' })], 'r'), [])
    const brief = message('brief', 'status', { from_handle: undefined, from: 'run:r', to_handle: undefined, to: 'dispatch:d', thread_id: 'q', body: noReader })
    assert.deepEqual(unanswered([q, brief], 'r'), [q])
  })
})

describe('snapshot', () => {
  test('Run 을 모르면 run-current 를 읽고, 읽기 전용 조회만 부른다', () => {
    const q = message('q', 'question', { read: 1 })
    fake({ current: 'r', all: { messages: [q] }, peek: { messages: [q] } })
    assert.deepEqual(snapshot(), { run: 'r', pending: [q], acknowledged: new Set(), limited: [] })
    assert.deepEqual(calls(), [
      ['run-current'],
      ['check', '--run', 'r', '--all', '--types', 'question,escalation'],
      ['check', '--run', 'r', '--peek', '--types', 'question,escalation'],
      ['inbox', '--terminal', 'dispatch:d', '--limit', String(REPLY_LIMIT)],
    ])
  })

  test('닫은 질문(send-to-worker 가 답할 수 없다고 적은 것)은 미답변에서 뺀다', () => {
    const old = message('q_old', 'question', { from_handle: 'dispatch:closed' })
    const open = message('q_open')
    fake({ all: { messages: [old, open] }, peek: { messages: [] } })
    dismissQuestion('q_old', 'dispatch_inactive')
    assert.deepEqual(
      snapshot('r').pending.map((m) => m.id),
      ['q_open'],
    )
    assert.deepEqual(readDismissed(), { q_old: 'dispatch_inactive' })
    assert.ok(!calls().some((args) => args.includes('dispatch:closed')))
  })

  test('턴만 끝낸 멈춤 보고는 질문이 아니고, 오류로 멈춘 보고는 질문으로 남는다', () => {
    const quiet = message('msg_stop_a', 'escalation', { subject: 'Worker stopped without reporting', payload: JSON.stringify({ dispatchId: 'd', stopReason: 'finished' }) })
    const rest = { ...quiet, id: 'msg_rest_a' }
    const restError = { ...rest, id: 'msg_rest_b', payload: { dispatchId: 'd', stopReason: 'errored' } }
    const errored = message('msg_stop_b', 'escalation', { subject: 'Worker stopped on an error without reporting', payload: JSON.stringify({ dispatchId: 'd', stopReason: 'errored' }) })
    const restLost = message('msg_rest_lost', 'escalation', { subject: 'Worker lost without reporting', payload: { dispatchId: 'd', stopReason: 'lost' } })
    fake({ all: { messages: [quiet, rest, errored, restError, restLost] }, peek: { messages: [] } })
    assert.deepEqual(
      snapshot('r').pending.map((m) => m.id),
      ['msg_stop_b', 'msg_rest_b', 'msg_rest_lost'],
    )
  })

  // 실측(2026-12-06) Orca 권한 요청과 그 결과 status 의 payload 꼴. 판정은 approval 의 approvalId 와 state 만 본다
  const permission = (id: string, approvalId: string) =>
    message(id, 'escalation', {
      subject: 'Worker is waiting for permission',
      from_handle: 'term_w',
      payload: JSON.stringify({ taskId: 't', dispatchId: 'd', handle: 'term_w', stopReason: 'needs-input', approval: { v: 1, approvalId, state: 'open', allowedActions: ['allow', 'deny'] } }),
    })
  const approvalResult = (id: string, approvalId: string, state: string) =>
    message(id, 'status', {
      subject: 'Worker approval answered',
      from_handle: 'term_w',
      thread_id: null,
      payload: JSON.stringify({ taskId: 't', dispatchId: 'd', handle: 'term_w', approval: { v: 1, approvalId, state, outcome: { by: 'coordinator', decision: 'allow' } } }),
    })

  test('승인이나 거절로 답한 권한 요청은 결과 status 를 보고 다시 알리지 않는다', () => {
    const answered = permission('msg_stop_a', 'apr_a')
    const expired = permission('msg_stop_b', 'apr_b')
    fake({
      all: { messages: [answered, expired] },
      statuses: [approvalResult('msg_stop_ra', 'apr_a', 'answered'), approvalResult('msg_stop_rb', 'apr_b', 'expired')],
    })
    assert.deepEqual(snapshot('r').pending, [])
    assert.ok(calls().some((c) => c[0] === 'check' && c.at(-1) === 'status'))
    // 답을 확인한 요청은 답변 메일함을 읽지 않는다
    assert.ok(!calls().some((c) => c[0] === 'inbox'))
  })

  test('요청 payload 자체가 answered 면 status 를 읽지 않고 뺀다', () => {
    const q = permission('msg_stop_a', 'apr_a')
    const payload = JSON.parse(String(q.payload))
    payload.approval.state = 'answered'
    fake({ all: { messages: [{ ...q, payload }] } })
    assert.deepEqual(snapshot('r').pending, [])
    assert.ok(!calls().some((c) => c.at(-1) === 'status'))
  })

  test('결과가 없거나 다른 요청, 다른 Run 의 결과뿐인 권한 요청은 지금처럼 미답변으로 알린다', () => {
    const open = permission('msg_stop_a', 'apr_a')
    fake({
      all: { messages: [open] },
      statuses: [approvalResult('msg_stop_rx', 'apr_other', 'answered'), { ...approvalResult('msg_stop_ry', 'apr_a', 'answered'), run_id: 'other' }],
    })
    assert.deepEqual(
      snapshot('r').pending.map((m) => m.id),
      ['msg_stop_a'],
    )
  })

  test('권한 요청 결과 조회가 실패하면 한 줄 알리고 요청을 남긴다', () => {
    const open = permission('msg_stop_a', 'apr_a')
    fake({ all: { messages: [open] }, statusFail: true })
    const stderr = mock.method(process.stderr, 'write', () => true)
    try {
      assert.deepEqual(
        snapshot('r').pending.map((m) => m.id),
        ['msg_stop_a'],
      )
      assert.ok(stderr.mock.calls.some((c) => String(c.arguments[0]).includes('권한 요청 결과를 확인하지 못해')))
    } finally {
      stderr.mock.restore()
    }
  })

  test('권한 요청이 없으면 status 를 읽지 않는다', () => {
    fake({ all: { messages: [message()] }, inbox: { 'dispatch:d': [answer()] } })
    assert.deepEqual(snapshot('r').pending, [])
    assert.ok(!calls().some((c) => c.at(-1) === 'status'))
  })

  // 실측(2026-12-01) Orca 사용 한도 경보의 payload 키. 판정은 failureKind 와 resetsAt 만 본다
  const limitAlert = (id: string, dispatch: string, resetsAt = '2026-12-01T14:00:00.000Z') =>
    message(id, 'escalation', {
      subject: 'Worker hit its usage limit',
      from_handle: 'term_w',
      payload: JSON.stringify({
        taskId: 't',
        dispatchId: dispatch,
        handle: 'term_w',
        stopReason: 'errored',
        agent: 'claude',
        turnOutcome: 'failure',
        failureKind: 'usageLimitReached',
        error: 'Claude hit its usage limit.',
        resetsAt,
      }),
    })
  const erroredStop = (id: string, dispatch: string) =>
    message(id, 'escalation', {
      subject: 'Worker stopped on an error without reporting',
      from_handle: 'term_w',
      payload: JSON.stringify({ taskId: 't', dispatchId: dispatch, handle: 'term_w', stopReason: 'errored' }),
    })
  const before = Date.parse('2026-12-01T13:00:00Z')

  test('orch 가 한도로 기록한 dispatch 의 Orca 경보는 resetsAt 전까지 질문이 아니다', () => {
    recordWorkerLimited(before - 60_000, { run: 'r', provider: 'claude', dispatch: 'd' })
    const alerts = [limitAlert('msg_rest_a', 'd'), erroredStop('msg_rest_b', 'd'), limitAlert('msg_rest_other', 'd2')]
    const asked = message('q_d', 'question')
    fake({ all: { messages: [...alerts, asked] }, peek: { messages: [] } })
    const got = snapshot('r', { now: before })
    assert.deepEqual(
      got.pending.map((m) => m.id),
      ['msg_rest_other', 'q_d'],
    )
    assert.deepEqual(got.limited, [
      { id: 'msg_rest_a', dispatch: 'd', until: Date.parse('2026-12-01T14:00:00.000Z') },
      { id: 'msg_rest_b', dispatch: 'd', until: Date.parse('2026-12-01T14:00:00.000Z') },
    ])
    // 한도가 풀리는 시각이 지나면 다시 센다
    assert.deepEqual(
      snapshot('r', { now: Date.parse('2026-12-01T14:00:00Z') }).pending.map((m) => m.id),
      ['msg_rest_a', 'msg_rest_b', 'msg_rest_other', 'q_d'],
    )
  })

  test('resetsAt 을 모르는 한도 dispatch 는 limit-clear 전까지 빼고, 기록이 없으면 지금처럼 센다', () => {
    const alert = erroredStop('msg_rest_b', 'd')
    fake({ all: { messages: [alert] }, peek: { messages: [] } })
    assert.deepEqual(
      snapshot('r', { now: before }).pending.map((m) => m.id),
      ['msg_rest_b'],
    )
    recordWorkerLimited(before, { run: 'r', provider: 'claude', dispatch: 'd' })
    assert.deepEqual(snapshot('r', { now: before + 1 }), { run: 'r', pending: [], acknowledged: new Set(), limited: [{ id: 'msg_rest_b', dispatch: 'd', until: null }] })
    assert.deepEqual(snapshot('other', { now: before + 1 }).limited, [])
    clearLimitCheck('r', 'claude')
    assert.deepEqual(
      snapshot('r', { now: before + 1 }).pending.map((m) => m.id),
      ['msg_rest_b'],
    )
  })

  test('질문 기록이 목록이 아니면 빈 성공이 아니라 오류다', () => {
    for (const all of [{}, { messages: null }, { messages: [null] }]) {
      fake({ all })
      assert.throws(() => snapshot('r'), /질문 기록을 읽지 못했다/, JSON.stringify(all))
    }
  })

  test('답과 짝지은 질문은 빠지고 읽지 않은 옛 질문은 남는다. 답은 보낸 쪽마다 한 번 읽는다', () => {
    const q = message('q', 'question', { read: 1 })
    const old = message('old')
    fake({ all: { messages: [q] }, peek: { messages: [old] }, inbox: { 'dispatch:d': [answer()] } })
    assert.deepEqual(snapshot('r'), { run: 'r', pending: [old], acknowledged: new Set(), limited: [] })
    assert.equal(calls().length, 3)
  })

  test('답 기록이 한도에 닿으면 모든 질문이 답을 받았을 때만 성공이다', () => {
    const unrelated = { ...message(), id: 'follow', type: 'status' }
    const rows = Array.from({ length: REPLY_LIMIT }, () => unrelated)
    fake({ all: { messages: [message()] }, inbox: { 'dispatch:d': rows } })
    assert.throws(() => snapshot('r'), /답변 기록 한도/)
    fake({ all: { messages: [message()] }, inbox: { 'dispatch:d': [{ ...unrelated, id: 'answer', from_handle: 'run:r', to_handle: 'dispatch:d' }, ...rows.slice(1)] } })
    assert.deepEqual(snapshot('r'), { run: 'r', pending: [], acknowledged: new Set(), limited: [] })
  })

  test('터미널에서 보낸 질문은 그 dispatch 의 inbox 에서도 답을 찾는다', () => {
    const q = message('q', 'escalation', { from_handle: 'term_w', payload: JSON.stringify({ dispatchId: 'd' }) })
    const reply = answer('q', { from_handle: 'term_coord' })
    fake({ all: { messages: [q] }, inbox: { 'dispatch:d': [reply] } })
    assert.deepEqual(snapshot('r').pending, [])
    assert.deepEqual(
      calls()
        .filter((c) => c[0] === 'inbox')
        .map((c) => c[2]),
      ['term_w', 'dispatch:d'],
    )
  })

  test('전역 inbox 는 부르지 않는다', () => {
    fake({ all: { messages: [message()] }, inbox: { 'dispatch:d': [answer()] } })
    assert.deepEqual(snapshot('r').pending, [])
    const inbox = calls().filter((c) => c[0] === 'inbox')
    assert.ok(inbox.length > 0 && inbox.every((c) => c.includes('--terminal')), JSON.stringify(inbox))
  })

  test('orca 오류와 객체가 아닌 응답은 오류다', () => {
    for (const [raw, rc] of [
      ['[]', 0],
      ['{"ok":false,"error":"offline"}', 0],
      ['{"result":null}', 0],
      ['', 1],
    ] as const) {
      fake({ raw, rc })
      assert.throws(() => snapshot('r'), Error, raw)
    }
  })
})

describe('ageSeconds', () => {
  test('만들어진 뒤 지난 초. 시각을 읽지 못하면 0', () => {
    const start = Date.UTC(2026, 0, 1) / 1000
    assert.equal(ageSeconds(message(), start + 600), 600)
    assert.equal(ageSeconds(message('q', 'question', { created_at: 'bad' }), start), 0)
  })
})

function seenFile(): string {
  return join(tmp, '.orch/state/questions-seen.json')
}

describe('poll 기록과 재알림', () => {
  // 실측(2026-12-06) 다른 맥 코디네이터가 보낸 질문의 보낸 쪽 꼴이다. 그 맥으로 간 reply 는 이쪽 받은편지함에 남지 않는다
  const remote = () => message('q_remote', 'question', { from_handle: 'term_peer on peer-mac', thread_id: null })

  test('다른 맥에서 온 질문은 알림 줄 끝에 닫는 명령을 안내하고, 답이 없으면 지금처럼 다시 알린다', () => {
    fake({ all: { messages: [remote()] } })
    const state = seenFile()
    const hint = ' (다른 맥 질문: 답한 뒤 orch question close q_remote --reason <이유>)'
    assert.deepEqual(
      poll('r', state, 1000, 600, tmp).notices.map((n) => n.line),
      [`QUESTION q_remote question from=term_peer on peer-mac: 두 줄 질문${hint}`],
    )
    assert.deepEqual(
      poll('r', state, 1600, 600, tmp).notices.map((n) => n.line),
      [`REMINDER q_remote question from=term_peer on peer-mac: 두 줄 질문${hint}`],
    )
  })

  test('질문을 보낸 터미널이 목록에 없거나 끝났으면 알림 줄 끝에 닫는 명령을 안내하고 살아 있으면 붙이지 않는다', () => {
    const from = (id: string, handle: string) => message(id, 'question', { from_handle: handle })
    fake({
      all: { messages: [from('q_gone', 'term_old'), from('q_exited', 'term_exited'), from('q_live', 'term_new')] },
      terminals: [
        { handle: 'term_new', connected: true },
        { handle: 'term_exited', status: 'exited' },
      ],
    })
    const hint = (id: string) => ` (질문 터미널이 사라졌다: 답할 곳이 없으면 orch question close ${id} --reason <이유>)`
    const got = Object.fromEntries(poll('r', seenFile(), 1000, 600, tmp).notices.map((n) => [n.message.id, n.line.endsWith(hint(String(n.message.id)))]))
    assert.deepEqual(got, { q_gone: true, q_exited: true, q_live: false })
  })

  test('터미널 목록을 읽지 못하면 질문 터미널이 사라졌다고 판단하지 않는다', () => {
    fake({ all: { messages: [message('q_old', 'question', { from_handle: 'term_old' })] } })
    const [notice] = poll('r', seenFile(), 1000, 600, tmp).notices
    assert.doesNotMatch(notice.line, /orch question close/)
  })

  test('다른 맥 reply 로 답한 질문은 orch question close 로 닫은 뒤 다시 알리지 않는다', () => {
    fake({ all: { messages: [remote(), message('q_local')] } })
    const log = mock.method(console, 'log', () => {})
    try {
      assert.equal(closeQuestion(['--id', 'q_remote', '--reason', '다른 맥에서 reply 로 답함']), 0)
      assert.deepEqual(
        log.mock.calls.map((c) => c.arguments[0]),
        ['QUESTION-CLOSED q_remote'],
      )
    } finally {
      log.mock.restore()
    }
    assert.deepEqual(readDismissed(), { q_remote: '다른 맥에서 reply 로 답함' })
    // 닫은 질문만 빠지고 같은 Run 의 답 없는 질문은 그대로 알린다
    assert.deepEqual(
      poll('r', seenFile(), 1000, 600, tmp).notices.map((n) => n.message.id),
      ['q_local'],
    )
  })

  test('orch question close 는 질문 id 나 이유가 없으면 아무것도 적지 않고 2 로 끝난다', () => {
    const err = mock.method(console, 'error', () => {})
    try {
      assert.equal(closeQuestion(['--id', 'q_remote']), 2)
      assert.equal(closeQuestion(['--reason', '답함']), 2)
      assert.equal(closeQuestion(['--id', ' ', '--reason', '답함']), 2)
    } finally {
      err.mock.restore()
    }
    assert.deepEqual(readDismissed(), {})
  })

  test('재알림은 알린 뒤 --remind-after 초가 되는 때부터다', () => {
    // 옛 명령의 테스트와 같은 시각이다. 1000 에 알리고 600 초 뒤인 1600 에 다시 알린다. 1599 는 조용하다
    fake({ all: { messages: [message()] } })
    const state = seenFile()
    assert.deepEqual(
      poll('r', state, 1000, 600, tmp).notices.map((n) => n.line),
      ['QUESTION q question from=dispatch:d: 두 줄 질문'],
    )
    assert.deepEqual(poll('r', state, 1599, 600, tmp).notices, [])
    const reminded = poll('r', state, 1600, 600, tmp).notices
    assert.deepEqual(
      reminded.map((n) => [n.line, n.reminder]),
      [['REMINDER q question from=dispatch:d: 두 줄 질문', true]],
    )
    // 파일은 옛 명령의 json.dumps 꼴이다
    assert.equal(readFileSync(state, 'utf8'), '{"r": {"q": 1600}}\n')
  })

  test('만료 줄의 시각이 지난 질문은 줄에 [만료됨] 을 붙인다', () => {
    // 1000 초는 1970-01-01T00:16:40Z 다. 그 전 시각이면 만료, 뒤면 아직이다
    fake({ all: { messages: [message('old', 'question', { body: '코드 입력\n만료: 1970-01-01T00:10:00Z' }), message('new', 'question', { body: '코드 입력\n만료: 2099-01-01T00:00:00Z' })] } })
    assert.deepEqual(
      poll('r', seenFile(), 1000, 600, tmp)
        .notices.map((n) => n.line)
        .sort(),
      ['QUESTION new question from=dispatch:d: 코드 입력 만료: 2099-01-01T00:00:00Z', 'QUESTION old question from=dispatch:d: [만료됨] 코드 입력 만료: 1970-01-01T00:10:00Z'],
    )
  })

  test('깨진 알림 기록과 조회 실패는 기록을 덮지 않고 오류를 낸다', () => {
    fake({ all: { messages: [message()] } })
    mkdirSync(dirname(seenFile()), { recursive: true })
    const raw = '{"r":{"q":"1000"}}'
    writeFileSync(seenFile(), raw)
    assert.throws(() => poll('r', seenFile(), 1600, 600, tmp), /알림 기록 형식/)
    assert.equal(readFileSync(seenFile(), 'utf8'), raw)
    writeFileSync(seenFile(), '{"r":{"q":1000}}')
    fake({ checkSeq: ['fail'] })
    assert.throws(() => poll('r', seenFile(), 1600, 600, tmp), /offline/)
    assert.equal(readFileSync(seenFile(), 'utf8'), '{"r":{"q":1000}}')
  })
})

test('끝난 dispatch 는 같은 Task 의 다른 dispatch PR 로 질문을 닫고, 살아 있으면 닫지 않는다', async () => {
  const { closedReason } = await import('./questions.ts')
  const head = 'a'.repeat(40)
  const q = message('q', 'question', { task_id: 'task', dispatch_id: 'old' })
  const report = message('ready', 'status', { task_id: 'task', dispatch_id: 'new', subject: `준비됨 #123, head ${head}` })
  for (const state of ['MERGED', 'CLOSED', 'OPEN']) {
    const github = new MemoryGitHub({ prs: { 123: { state, headRefOid: head } } })
    const lookup = { rows: { ok: true as const, rows: [{ dispatchId: 'old', dispatchStatus: 'abandoned' }] }, reports: [report] }
    withGitHub(github, () => {
      assert.equal(closedReason(q, 'r', tmp, lookup) !== null, state !== 'OPEN')
      assert.equal(closedReason(q, 'r', tmp, { ...lookup, reports: [{ ...report, task_id: 'another' }] }), null)
      assert.equal(closedReason(q, 'r', tmp, { ...lookup, rows: { ok: true, rows: [{ dispatchId: 'old', dispatchStatus: 'running' }] } }), null)
    })
    const wrongHead = new MemoryGitHub({ prs: { 123: { state, headRefOid: 'b'.repeat(40) } } })
    assert.equal(
      withGitHub(wrongHead, () => closedReason(q, 'r', tmp, lookup)),
      null,
    )
  }
})

test('다른 Task 가 같은 워크트리 브랜치의 PR 을 끝냈으면 질문을 닫는다', async () => {
  const { closedReason } = await import('./questions.ts')
  const q = message('q', 'question', { task_id: 'old-task', dispatch_id: 'old' })
  for (const state of ['MERGED', 'CLOSED', 'OPEN']) {
    const github = new MemoryGitHub({ prs: { 456: { state, headRefName: 'retry-feature' } } })
    const lookup = {
      rows: { ok: true as const, rows: [{ dispatchId: 'old', dispatchStatus: 'abandoned', resource: { worktreeId: 'repo::/work/retry-feature' } }] },
      reports: [{ type: 'status', task_id: 'new-task', dispatch_id: 'new', subject: `준비됨 #456, head ${'a'.repeat(40)}` }],
      branches: new Map([['retry-feature', '/work/retry-feature']]),
    }
    withGitHub(github, () => {
      assert.equal(closedReason(q, 'r', tmp, lookup) !== null, state !== 'OPEN')
      assert.equal((github.calls[0]!.args[0] as { head?: string }).head, 'retry-feature')
      assert.equal(closedReason(q, 'r', tmp, { ...lookup, branches: new Map([['other', '/work/other']]) }), null)
      github.failNext('pulls.list', { kind: 'offline' })
      assert.equal(closedReason(q, 'r', tmp, lookup), null)
    })
  }
})

test('워크트리가 지워져도 띄우기 기록의 브랜치로 PR 종료를 확인한다', async () => {
  const { closedReason } = await import('./questions.ts')
  const worktree = join(tmp, 'removed-worktree')
  const dir = join(tmp, '.orch/state/launched-workers')
  mkdirSync(dir, { recursive: true })
  const launch = { dispatch: 'old', worktree, branch: 'retry-feature', terminal: null, run: 'r' }
  writeFileSync(join(dir, 'old.json'), JSON.stringify(launch))
  const q = message('q', 'question', { task_id: 'old-task', dispatch_id: 'old' })
  for (const state of ['MERGED', 'CLOSED', 'OPEN']) {
    const github = new MemoryGitHub({ prs: { 456: { state, headRefName: 'retry-feature' } } })
    const lookup = {
      rows: { ok: true as const, rows: [{ dispatchId: 'old', dispatchStatus: 'abandoned', resource: { worktreeId: `repo::${worktree}` } }] },
      reports: [],
      branches: new Map<string, string>(),
    }
    assert.equal(withGitHub(github, () => closedReason(q, 'r', tmp, lookup)) !== null, state !== 'OPEN')
  }
})

test('브랜치 없는 옛 띄우기 기록은 끝난 dispatch 의 같은 경로가 없을 때만 질문을 닫는다', async () => {
  const { closedReason } = await import('./questions.ts')
  const worktree = join(tmp, 'removed-worktree')
  const launch = { dispatch: 'old', worktree, terminal: null, run: 'r' }
  const q = message('q', 'question', { dispatch_id: 'old' })
  const lookup = {
    rows: { ok: true as const, rows: [{ dispatchId: 'old', dispatchStatus: 'abandoned', resource: { worktreeId: `repo::${worktree}` } }] },
    reports: [],
    branches: new Map<string, string>(),
    launches: new Map([['old', launch]]),
  }
  assert.match(closedReason(q, 'r', tmp, lookup) ?? '', /recorded worktree removed/u)
  mkdirSync(worktree)
  assert.equal(closedReason(q, 'r', tmp, lookup), null)
  assert.equal(closedReason(q, 'r', tmp, { ...lookup, launches: new Map([['old', { ...launch, worktree: join(tmp, 'other') }]]) }), null)
  assert.equal(closedReason(q, 'r', tmp, { ...lookup, launches: new Map([['old', null]]) }), null)
})

test('종료 근거는 질문별로 보존하고 Run 을 구분한다', async () => {
  const { shareClosedQuestion, sharedClosedReason } = await import('./questions.ts')
  const previous = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tmp, 'machine')
  try {
    shareClosedQuestion('r1', 'q1', 'PR merged')
    shareClosedQuestion('r2', 'q2', 'worktree removed')
    assert.equal(sharedClosedReason('r1', 'q1'), 'PR merged')
    assert.equal(sharedClosedReason('r2', 'q2'), 'worktree removed')
    assert.equal(sharedClosedReason('r2', 'q1'), null)
  } finally {
    if (previous === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = previous
  }
})

test('오랫동안 조회하지 않은 종료 근거만 정리하고 계속 관측한 질문은 보존한다', async () => {
  const { shareClosedQuestion, sharedClosedReason, pruneSharedClosed } = await import('./questions.ts')
  const previous = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tmp, 'machine')
  try {
    shareClosedQuestion('r', 'old', 'merged')
    shareClosedQuestion('r', 'observed', 'merged')
    const directory = join(tmp, 'machine', 'questions-closed')
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    for (const name of readdirSync(directory)) utimesSync(join(directory, name), old, old)
    assert.equal(sharedClosedReason('r', 'observed', true), 'merged')
    shareClosedQuestion('r', 'new', 'merged')
    pruneSharedClosed()
    assert.equal(sharedClosedReason('r', 'old'), null)
    assert.equal(sharedClosedReason('r', 'observed'), 'merged')
    assert.equal(sharedClosedReason('r', 'new'), 'merged')
  } finally {
    if (previous === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = previous
  }
})
