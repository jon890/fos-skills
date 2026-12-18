// worker report 와 worker ask 가 빠진 터미널, dispatch 값을 채우는지와 결정 질문의 블록 검사를 가짜 Orca 로 본다.
// 프로세스를 띄우지 않는다. 두 스크립트의 main 을 tests/helpers/in-process.ts 의 inProcess 로 부르고, orca 호출은 아래 orcaFake 가,
// 저장소 위치를 묻는 git 은 tests/helpers/repo-git.ts 의 repoGit 이 받는다(`.git` 폴더 하나로 저장소).

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { repoGit } from '../../tests/helpers/repo-git.ts'
import type { RunOptions, RunResult, Runner } from '../lib/proc.ts'
import { main as askMain } from './worker-ask.ts'
import { main as reportMain } from './worker-report.ts'

const TERM = 'term_w'
const ORCA = 'orca-fake'

// 하위 명령마다 FAKE_<이름>_OUT 을 내고 FAKE_<이름>_RC 로 끝난다. 인자는 한 줄씩 기록한다
function orcaFake(env: NodeJS.ProcessEnv, lines: string[]) {
  return (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
    const args = argv.slice(1)
    lines.push(
      ...args
        .map((a) => `[${a}]`)
        .join('')
        .split('\n'),
    )
    const done = (code: number, stdout: string): RunResult => ({ code, stdout: `${stdout}\n`, stderr: '', timedOut: false })
    if (args[1] === 'check') return done(Number(env.FAKE_CHECK_RC ?? 0), env.FAKE_CHECK_OUT ?? '')
    if (args[1] === 'worker-list') return done(0, env.FAKE_LIST_OUT ?? '')
    if (args[1] === 'ask') return done(0, '{"ok":true,"result":{"answer":"좋다"}}')
    return done(0, '{"ok":true,"result":{"message":{"id":"msg_r"}}}')
  }
}

let tmp: string
let repo: string
let other: string
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'fb-worker-ids-')))
  repo = join(tmp, 'repo')
  other = join(tmp, 'other')
  // git init 대신 .git 폴더 하나로 저장소를 만든다(repoGit 이 위치를 답한다)
  for (const dir of [repo, other]) mkdirSync(join(dir, '.git'), { recursive: true })
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function record(dispatch: string, task: string, worktree = repo, terminal = TERM): void {
  const dir = join(tmp, 'orch', 'state', 'launched-workers')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${dispatch}.json`), JSON.stringify({ dispatch, task, terminal, worktree, run: 'run_x' }))
}

const checkOut = (dispatch: string | null) => JSON.stringify({ ok: true, result: { ...(dispatch ? { runId: 'run_x', dispatchId: dispatch } : {}), messages: [], count: 0 } })

async function invoke(script: (argv: string[]) => number | Promise<number>, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const fake: NodeJS.ProcessEnv = {
    FAKE_CHECK_OUT: checkOut(null),
    FAKE_LIST_OUT: JSON.stringify({ ok: true, result: { workers: [] } }),
    ...extra,
  }
  const env: Record<string, string | undefined> = {
    ORCA,
    ORCH_DIR: join(tmp, 'orch'),
    ORCH_ASK_SEEN: join(tmp, 'seen'),
    ORCH_OUTPUT: 'short',
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    ORCA_TERMINAL_HANDLE: extra.ORCA_TERMINAL_HANDLE,
  }
  const lines: string[] = []
  const done = await inProcess(() => script(args), { env, cwd: repo, runner: orcaFake(fake, lines) })
  assert.deepEqual(done.spawned, [], 'orca 와 저장소 위치 밖의 명령을 부르지 않는다')
  const log = lines.length ? `${lines.join('\n')}\n` : ''
  return { status: done.code, stdout: done.stdout, stderr: done.stderr, log, sent: lines.find((line) => line.startsWith('[orchestration][send]')) ?? '' }
}

const report = async (args: string[], extra: NodeJS.ProcessEnv = {}) => await invoke(reportMain, [...args, '--body', '확인 요청'], extra)

describe('worker report 가 빠진 값을 채운다', () => {
  test('ORCA_TERMINAL_HANDLE 과 Orca 조회의 dispatch, 띄운 기록의 Task 로 보낸다', async () => {
    record('ctx_1', 'task_1')
    const r = await report([], { ORCA_TERMINAL_HANDLE: TERM, FAKE_CHECK_OUT: checkOut('ctx_1') })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--from\]\[term_w\]/)
    assert.match(r.sent, /\[--task-id\]\[task_1\]\[--dispatch-id\]\[ctx_1\]/)
    assert.match(r.stderr, /빠진 값을 채웠다: --from term_w\(ORCA_TERMINAL_HANDLE\), --dispatch-id ctx_1\(Orca 조회\), --task-id task_1\(Orca 조회\)/)
    assert.match(r.log, /\[check\]\[--terminal\]\[term_w\]\[--peek\]/)
  })

  test('기록이 없으면 Orca 가 알려 준 Run 의 worker-list 에서 Task 를 찾는다', async () => {
    const list = JSON.stringify({ ok: true, result: { workers: [{ dispatchId: 'ctx_9', taskId: 'task_9' }] } })
    const r = await report(['--from', TERM], { FAKE_CHECK_OUT: checkOut('ctx_9'), FAKE_LIST_OUT: list })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_9\]\[--dispatch-id\]\[ctx_9\]/)
    assert.match(r.log, /\[worker-list\]\[--run\]\[run_x\]/)
  })

  test('Orca 조회가 실패하면 그 터미널의 띄운 기록 하나로 채운다', async () => {
    record('ctx_1', 'task_1')
    record('ctx_other', 'task_other', other, 'term_other')
    const r = await report(['--from', TERM], { FAKE_CHECK_RC: '1', FAKE_CHECK_OUT: 'boom' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_1\]\[--dispatch-id\]\[ctx_1\]/)
    assert.match(r.stderr, /--dispatch-id ctx_1\(띄운 기록\)/)
  })

  test('준 값은 그대로 두고 빠진 것만 채운다', async () => {
    record('ctx_1', 'task_1')
    record('ctx_2', 'task_2')
    // 같은 초에 쓰면 Linux 에서 수정 시각이 같아져 디렉터리 순서가 최신이 된다. ctx_2 를 더 나중으로 둔다.
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(tmp, 'orch', 'state', 'launched-workers', 'ctx_2.json'), later, later)
    const r = await report(['--from', TERM, '--dispatch-id', 'ctx_2'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_2\]\[--dispatch-id\]\[ctx_2\]/)
  })

  test('기록이 둘 이상이면 보내지 않고 후보를 보인다', async () => {
    record('ctx_1', 'task_1')
    record('ctx_2', 'task_2')
    const r = await report(['--from', TERM])
    assert.equal(r.status, 2)
    assert.equal(r.sent, '')
    assert.match(r.stderr, /worker-report: --task-id, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)
    assert.match(r.stderr, /dispatch 가 2개라 하나로 정하지 못했다/)
    assert.match(r.stderr, /찾은 후보: .*ctx_1 \(Task task_1/)
    assert.match(r.stderr, /찾은 후보: .*ctx_2 \(Task task_2/)
  })

  test('찾은 dispatch 가 다른 워크트리의 것이면 보내지 않는다', async () => {
    record('ctx_1', 'task_1', other)
    const r = await report([], { ORCA_TERMINAL_HANDLE: TERM, FAKE_CHECK_OUT: checkOut('ctx_1') })
    assert.equal(r.status, 2)
    assert.equal(r.sent, '')
    assert.match(r.stderr, /다른 워크트리\(.*other\)의 것이다/)
  })

  test('같은 워크트리에 더 새 기록이 있으면 옛 터미널의 기록으로 채우지 않는다', async () => {
    record('ctx_old', 'task_1')
    record('ctx_new', 'task_1', repo, 'term_new')
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(tmp, 'orch', 'state', 'launched-workers', 'ctx_old.json'), past, past)
    const r = await report(['--from', TERM], { FAKE_CHECK_RC: '1', FAKE_CHECK_OUT: 'boom' })
    assert.equal(r.status, 2)
    assert.equal(r.sent, '')
    assert.match(r.stderr, /새 dispatch ctx_new 가 같은 워크트리에 있다/)
  })

  test('준 --task-id 는 Task 를 모르는 Orca 후보에도 쓴다', async () => {
    const r = await report(['--from', TERM, '--task-id', 'task_5'], { FAKE_CHECK_OUT: checkOut('ctx_5') })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.sent, /\[--task-id\]\[task_5\]\[--dispatch-id\]\[ctx_5\]/)
  })

  test('터미널을 모르면 Orca 를 부르지 않고 2 다', async () => {
    const r = await report([])
    assert.equal(r.status, 2)
    assert.equal(r.log, '')
    assert.match(r.stderr, /worker-report: --from, --task-id, --dispatch-id 가 필요하다/)
  })

  test('세 값을 모두 주면 조회하지 않는다', async () => {
    const r = await report(['--from', TERM, '--task-id', 'task_1', '--dispatch-id', 'ctx_1'], { ORCA_TERMINAL_HANDLE: 'term_env' })
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.log, /\[check\]/)
    assert.match(r.sent, /\[--from\]\[term_w\]/)
    assert.doesNotMatch(r.stderr, /채웠다/)
  })
})

const BLOCK = (title: string) => `결정: ${title}\n- 바꾼다: 빠르다\n- 둔다: 안전하다\n권장: 둔다`
const decide = async (question: string, extra: NodeJS.ProcessEnv = {}) => await invoke(askMain, ['--from', TERM, '--question', question, '--decision'], extra)
const violations = (stderr: string) =>
  stderr
    .split('\n')
    .filter((line) => line.startsWith('worker-ask: --decision 형식 위반:'))
    .map((line) => line.slice('worker-ask: --decision 형식 위반: '.length))
const asked = (log: string) => log.includes('[orchestration][ask]')

describe('worker ask', () => {
  test('--from 이 없으면 ORCA_TERMINAL_HANDLE 로 보낸다', async () => {
    const r = await invoke(askMain, ['--question', '질문'], { ORCA_TERMINAL_HANDLE: 'term_env' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, /\[ask\]\[--from\]\[term_env\]/)
    assert.match(r.stderr, /--from 을 ORCA_TERMINAL_HANDLE 로 채웠다: term_env/)
  })

  test('--from 도 ORCA_TERMINAL_HANDLE 도 없으면 2 다', async () => {
    const r = await invoke(askMain, ['--question', '질문'])
    assert.equal(r.status, 2)
    assert.equal(asked(r.log), false)
  })

  test('앞쪽 빈 줄은 건너뛰고 결정 블록 둘을 보낸다', async () => {
    const r = await decide(`\n\n${BLOCK('저장 형식')}\n\n${BLOCK('보관 기간')}\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(violations(r.stderr), [])
    assert.ok(asked(r.log))
    assert.match(r.log, /\[--question\]\[결정: 저장 형식\n/, '보드가 첫 줄을 제목으로 읽게 앞쪽 빈 줄을 지운다')
  })

  test('전각 공백만 있는 앞 줄도 지우고 보낸다', async () => {
    const r = await decide(`\u3000\n${BLOCK('저장 형식')}`)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, /\[--question\]\[결정: 저장 형식\n/)
  })

  test('첫 결정 앞의 다른 줄만 알리고 블록 오류를 섞지 않는다', async () => {
    const r = await decide(`배경: 먼저 설명한다\n${BLOCK('저장 형식')}\n${BLOCK('보관 기간')}`)
    assert.equal(r.status, 2)
    assert.deepEqual(violations(r.stderr), ['첫 `결정:` 앞에 다른 줄이 있다. 지우거나 블록 안으로 옮긴다: 배경: 먼저 설명한다'])
    assert.equal(asked(r.log), false)
  })

  test('앞 줄이 있어도 블록은 나눠서 검사한다', async () => {
    const r = await decide(`배경: 먼저 설명한다\n${BLOCK('저장 형식')}\n결정: 보관 기간\n- 1년\n- 3년`)
    assert.equal(r.status, 2)
    assert.deepEqual(violations(r.stderr), ['첫 `결정:` 앞에 다른 줄이 있다. 지우거나 블록 안으로 옮긴다: 배경: 먼저 설명한다', '결정 블록 2: `권장:` 줄이 정확히 하나여야 한다(지금 0개)'])
  })

  test('결정 줄이 없으면 첫 줄 규칙만 알린다', async () => {
    const r = await decide('배경: 설명\n- 하나\n권장: a\n권장: b')
    assert.equal(r.status, 2)
    assert.deepEqual(violations(r.stderr), ['첫 줄이 `결정:` 으로 시작해야 한다'])
  })
})
