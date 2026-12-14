// worker report 와 worker ask 가 빠진 터미널, dispatch 값을 채우는지와 결정 질문의 블록 검사를 가짜 Orca 로 본다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPORT = fileURLToPath(new URL('../scripts/worker/worker-report.ts', import.meta.url))
const ASK = fileURLToPath(new URL('../scripts/worker/worker-ask.ts', import.meta.url))
const TERM = 'term_w'

// 하위 명령마다 FAKE_<이름>_OUT 을 내고 FAKE_<이름>_RC 로 끝난다. 인자는 한 줄씩 기록한다
const FAKE_ORCA = `#!/usr/bin/env bash
for a in "$@"; do printf '[%s]' "$a" >> "$FAKE_LOG"; done; echo >> "$FAKE_LOG"
case "$2" in
  check) echo "$FAKE_CHECK_OUT"; exit "\${FAKE_CHECK_RC:-0}" ;;
  worker-list) echo "$FAKE_LIST_OUT"; exit 0 ;;
  ask) echo '{"ok":true,"result":{"answer":"좋다"}}'; exit 0 ;;
  *) echo '{"ok":true,"result":{"message":{"id":"msg_r"}}}'; exit 0 ;;
esac
`

let tmp: string
let repo: string
let other: string
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'fb-worker-ids-')))
  writeFileSync(join(tmp, 'orca'), FAKE_ORCA)
  chmodSync(join(tmp, 'orca'), 0o755)
  repo = join(tmp, 'repo')
  other = join(tmp, 'other')
  for (const dir of [repo, other]) {
    mkdirSync(dir)
    spawnSync('git', ['init', '-q', dir])
  }
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function record(dispatch: string, task: string, worktree = repo, terminal = TERM): void {
  const dir = join(tmp, 'orch', 'state', 'launched-workers')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${dispatch}.json`), JSON.stringify({ dispatch, task, terminal, worktree, run: 'run_x' }))
}

const checkOut = (dispatch: string | null) =>
  JSON.stringify({ ok: true, result: { ...(dispatch ? { runId: 'run_x', dispatchId: dispatch } : {}), messages: [], count: 0 } })

function invoke(script: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    ORCA: join(tmp, 'orca'),
    FAKE_LOG: join(tmp, 'log'),
    FAKE_CHECK_OUT: checkOut(null),
    FAKE_LIST_OUT: JSON.stringify({ ok: true, result: { workers: [] } }),
    ORCH_DIR: join(tmp, 'orch'),
    ORCH_ASK_SEEN: join(tmp, 'seen'),
    ORCH_OUTPUT: 'short',
    ...extra,
  }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  if (!('ORCA_TERMINAL_HANDLE' in extra)) delete env.ORCA_TERMINAL_HANDLE
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], { env, encoding: 'utf8', cwd: repo, timeout: 60_000 })
  let log = ''
  try { log = readFileSync(join(tmp, 'log'), 'utf8') } catch { /* 부르지 않았다 */ }
  return { ...done, log, sent: log.split('\n').find((line) => line.startsWith('[orchestration][send]')) ?? '' }
}

const report = (args: string[], extra: NodeJS.ProcessEnv = {}) => invoke(REPORT, [...args, '--body', '확인 요청'], extra)

describe('worker report 가 빠진 값을 채운다', () => {
  test('ORCA_TERMINAL_HANDLE 과 Orca 조회의 dispatch, 띄운 기록의 Task 로 보낸다', () => {
    record('ctx_1', 'task_1')
    const r = report([], { ORCA_TERMINAL_HANDLE: TERM, FAKE_CHECK_OUT: checkOut('ctx_1') })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--from\]\[term_w\]/)
    assert.match(r.sent, /\[--task-id\]\[task_1\]\[--dispatch-id\]\[ctx_1\]/)
    assert.match(r.stderr, /빠진 값을 채웠다: --from term_w\(ORCA_TERMINAL_HANDLE\), --dispatch-id ctx_1\(Orca 조회\), --task-id task_1\(Orca 조회\)/)
    assert.match(r.log, /\[check\]\[--terminal\]\[term_w\]\[--peek\]/)
  })

  test('기록이 없으면 Orca 가 알려 준 Run 의 worker-list 에서 Task 를 찾는다', () => {
    const list = JSON.stringify({ ok: true, result: { workers: [{ dispatchId: 'ctx_9', taskId: 'task_9' }] } })
    const r = report(['--from', TERM], { FAKE_CHECK_OUT: checkOut('ctx_9'), FAKE_LIST_OUT: list })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_9\]\[--dispatch-id\]\[ctx_9\]/)
    assert.match(r.log, /\[worker-list\]\[--run\]\[run_x\]/)
  })

  test('Orca 조회가 실패하면 그 터미널의 띄운 기록 하나로 채운다', () => {
    record('ctx_1', 'task_1')
    record('ctx_other', 'task_other', other, 'term_other')
    const r = report(['--from', TERM], { FAKE_CHECK_RC: '1', FAKE_CHECK_OUT: 'boom' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_1\]\[--dispatch-id\]\[ctx_1\]/)
    assert.match(r.stderr, /--dispatch-id ctx_1\(띄운 기록\)/)
  })

  test('준 값은 그대로 두고 빠진 것만 채운다', () => {
    record('ctx_1', 'task_1')
    record('ctx_2', 'task_2')
    const r = report(['--from', TERM, '--dispatch-id', 'ctx_2'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_2\]\[--dispatch-id\]\[ctx_2\]/)
  })

  test('기록이 둘 이상이면 보내지 않고 후보를 보인다', () => {
    record('ctx_1', 'task_1')
    record('ctx_2', 'task_2')
    const r = report(['--from', TERM])
    assert.equal(r.status, 2)
    assert.equal(r.sent, '')
    assert.match(r.stderr, /worker-report: --task-id, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)
    assert.match(r.stderr, /dispatch 가 2개라 하나로 정하지 못했다/)
    assert.match(r.stderr, /찾은 후보: .*ctx_1 \(Task task_1/)
    assert.match(r.stderr, /찾은 후보: .*ctx_2 \(Task task_2/)
  })

  test('찾은 dispatch 가 다른 워크트리의 것이면 보내지 않는다', () => {
    record('ctx_1', 'task_1', other)
    const r = report([], { ORCA_TERMINAL_HANDLE: TERM, FAKE_CHECK_OUT: checkOut('ctx_1') })
    assert.equal(r.status, 2)
    assert.equal(r.sent, '')
    assert.match(r.stderr, /다른 워크트리\(.*other\)의 것이다/)
  })

  test('같은 워크트리에 더 새 기록이 있으면 옛 터미널의 기록으로 채우지 않는다', () => {
    record('ctx_old', 'task_1')
    record('ctx_new', 'task_1', repo, 'term_new')
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(tmp, 'orch', 'state', 'launched-workers', 'ctx_old.json'), past, past)
    const r = report(['--from', TERM], { FAKE_CHECK_RC: '1', FAKE_CHECK_OUT: 'boom' })
    assert.equal(r.status, 2)
    assert.equal(r.sent, '')
    assert.match(r.stderr, /새 dispatch ctx_new 가 같은 워크트리에 있다/)
  })

  test('준 --task-id 는 Task 를 모르는 Orca 후보에도 쓴다', () => {
    const r = report(['--from', TERM, '--task-id', 'task_5'], { FAKE_CHECK_OUT: checkOut('ctx_5') })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_5\]\[--dispatch-id\]\[ctx_5\]/)
  })

  test('터미널을 모르면 Orca 를 부르지 않고 2 다', () => {
    const r = report([])
    assert.equal(r.status, 2)
    assert.equal(r.log, '')
    assert.match(r.stderr, /worker-report: --from, --task-id, --dispatch-id 가 필요하다/)
  })

  test('세 값을 모두 주면 조회하지 않는다', () => {
    const r = report(['--from', TERM, '--task-id', 'task_1', '--dispatch-id', 'ctx_1'], { ORCA_TERMINAL_HANDLE: 'term_env' })
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.log, /\[check\]/)
    assert.match(r.sent, /\[--from\]\[term_w\]/)
    assert.doesNotMatch(r.stderr, /채웠다/)
  })
})

const BLOCK = (title: string) => `결정: ${title}\n- 바꾼다: 빠르다\n- 둔다: 안전하다\n권장: 둔다`
const decide = (question: string, extra: NodeJS.ProcessEnv = {}) => invoke(ASK, ['--from', TERM, '--question', question, '--decision'], extra)
const violations = (stderr: string) => stderr.split('\n').filter((line) => line.startsWith('worker-ask: --decision 형식 위반:'))
  .map((line) => line.slice('worker-ask: --decision 형식 위반: '.length))
const asked = (log: string) => log.includes('[orchestration][ask]')

describe('worker ask', () => {
  test('--from 이 없으면 ORCA_TERMINAL_HANDLE 로 보낸다', () => {
    const r = invoke(ASK, ['--question', '질문'], { ORCA_TERMINAL_HANDLE: 'term_env' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, /\[ask\]\[--from\]\[term_env\]/)
    assert.match(r.stderr, /--from 을 ORCA_TERMINAL_HANDLE 로 채웠다: term_env/)
  })

  test('--from 도 ORCA_TERMINAL_HANDLE 도 없으면 2 다', () => {
    const r = invoke(ASK, ['--question', '질문'])
    assert.equal(r.status, 2)
    assert.equal(asked(r.log), false)
  })

  test('앞쪽 빈 줄은 건너뛰고 결정 블록 둘을 보낸다', () => {
    const r = decide(`\n\n${BLOCK('저장 형식')}\n\n${BLOCK('보관 기간')}\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(violations(r.stderr), [])
    assert.ok(asked(r.log))
    assert.match(r.log, /\[--question\]\[결정: 저장 형식\n/, '보드가 첫 줄을 제목으로 읽게 앞쪽 빈 줄을 지운다')
  })

  test('전각 공백만 있는 앞 줄도 지우고 보낸다', () => {
    const r = decide(`\u3000\n${BLOCK('저장 형식')}`)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, /\[--question\]\[결정: 저장 형식\n/)
  })

  test('첫 결정 앞의 다른 줄만 알리고 블록 오류를 섞지 않는다', () => {
    const r = decide(`배경: 먼저 설명한다\n${BLOCK('저장 형식')}\n${BLOCK('보관 기간')}`)
    assert.equal(r.status, 2)
    assert.deepEqual(violations(r.stderr), ['첫 `결정:` 앞에 다른 줄이 있다. 지우거나 블록 안으로 옮긴다: 배경: 먼저 설명한다'])
    assert.equal(asked(r.log), false)
  })

  test('앞 줄이 있어도 블록은 나눠서 검사한다', () => {
    const r = decide(`배경: 먼저 설명한다\n${BLOCK('저장 형식')}\n결정: 보관 기간\n- 1년\n- 3년`)
    assert.equal(r.status, 2)
    assert.deepEqual(violations(r.stderr), [
      '첫 `결정:` 앞에 다른 줄이 있다. 지우거나 블록 안으로 옮긴다: 배경: 먼저 설명한다',
      '결정 블록 2: `권장:` 줄이 정확히 하나여야 한다(지금 0개)',
    ])
  })

  test('결정 줄이 없으면 첫 줄 규칙만 알린다', () => {
    const r = decide('배경: 설명\n- 하나\n권장: a\n권장: b')
    assert.equal(r.status, 2)
    assert.deepEqual(violations(r.stderr), ['첫 줄이 `결정:` 으로 시작해야 한다'])
  })
})
