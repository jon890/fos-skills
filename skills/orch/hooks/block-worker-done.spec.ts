import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fakeBin } from '../tests/fixtures/fake-bin.ts'

const hook = fileURLToPath(new URL('./block-worker-done.ts', import.meta.url))
// 훅을 GitHub 포트의 메모리 모델로 돌리는 같은 프로세스 실행기
const RUNNER = fileURLToPath(new URL('../tests/fixtures/github-memory-main.ts', import.meta.url))
const handle = 'term_test'
const dispatch = 'ctx_test'
const branch = 'fix/worker'
const command = `orca orchestration send --from ${handle} --type="worker_done" --dispatch-id ${dispatch} --task-id task_test`

function fixture(t: TestContext, options: { instruction?: string; state?: string; ghFailure?: boolean; orcaFailure?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'block-worker-done-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const spec = join(cwd, 'spec.md')
  writeFileSync(spec, options.instruction ?? '허락: PR 을 연다.')
  const launches = join(cwd, 'state', 'launched-workers')
  mkdirSync(launches, { recursive: true })
  writeFileSync(
    join(launches, `${dispatch}.json`),
    JSON.stringify({
      dispatch,
      task: 'task_test',
      terminal: handle,
      branch,
      spec,
      worktree: cwd,
    }),
  )
  const orca = fakeBin(
    cwd,
    'orca',
    options.orcaFailure
      ? [{ args: [], code: 1 }]
      : [
          {
            args: ['worker-list'],
            stdout: JSON.stringify({ result: { workers: [{ agentTerminalHandle: handle, dispatchId: dispatch }], scope: { source: 'all' } } }),
          },
        ],
  )
  // GitHub 은 메모리 모델이다(fixtures/github-memory-main.ts). PR 42 가 맡은 브랜치의 PR 이다
  const memoryFile = join(cwd, 'memory.json')
  const callsFile = join(cwd, 'memory-calls')
  const ghArgv = join(cwd, 'gh-argv')
  writeFileSync(
    memoryFile,
    JSON.stringify({
      state: { prs: { 42: { state: options.state ?? 'OPEN', headRefName: branch, isCrossRepository: false } } },
      failures: options.ghFailure ? { 'pulls.list': [{ kind: 'exit', code: 1 }] } : {},
    }),
  )
  // 마지막 실행에서 메모리 모델이 받은 GitHub 호출
  const gh = { calls: () => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean) : []) }
  function invoke(shell = command, agent: 'claude' | 'codex' = 'claude') {
    const input = { cwd, tool_name: 'Bash', tool_input: { command: shell } }
    // Codex CLI 0.177.3 의 exec_command 호출에서 받은 PreToolUse 필드다.
    const payload =
      agent === 'codex'
        ? {
            ...input,
            hook_event_name: 'PreToolUse',
            session_id: 'session_test',
            turn_id: 'turn_test',
            tool_use_id: 'call_test',
            transcript_path: join(cwd, 'rollout.jsonl'),
            model: 'test',
            permission_mode: 'default',
          }
        : input
    const result = spawnSync(process.execPath, [RUNNER, hook], {
      cwd,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        ORCH_DIR: cwd,
        ORCA: orca.path,
        ORCA_TERMINAL_HANDLE: '',
        GITHUB_MEMORY: memoryFile,
        GITHUB_MEMORY_CALLS: callsFile,
        FAKE_GH_CALLS: ghArgv,
        PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 0, result.stderr)
    // 포트를 거치지 않은 gh 호출은 없어야 한다
    assert.equal(existsSync(ghArgv) ? readFileSync(ghArgv, 'utf8') : '', '')
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null
  }
  return { invoke, orca, gh }
}

test('맡은 PR 이 열려 있으면 완료 보고를 거부하고 준비 보고 방법을 안내한다', (t) => {
  const result = fixture(t).invoke()
  assert.equal(result.permissionDecision, 'deny')
  assert.match(result.permissionDecisionReason, /PR #42.*orch worker report --ready 42/)
})

test('맡은 PR 이 머지되거나 닫히면 완료 보고를 통과시킨다', (t) => {
  for (const state of ['MERGED', 'CLOSED']) {
    const { invoke, gh } = fixture(t, { state })
    assert.equal(invoke(), null)
    assert.equal(gh.calls().length, 1)
  }
})

test('지시서가 머지를 사람에게 맡기거나 PR 을 열지 않도록 하면 통과시킨다', (t) => {
  for (const instruction of ['머지는 사람이 한다.\n## 완료 기준\n준비됨을 보낸다.', '허락: PR 은 열지 않는다.']) {
    const { invoke, gh } = fixture(t, { instruction })
    assert.equal(invoke(), null)
    assert.deepEqual(gh.calls(), [])
  }
})

test('Orca 또는 GitHub 조회에 실패하면 완료 보고를 통과시킨다', (t) => {
  assert.equal(fixture(t, { orcaFailure: true }).invoke(), null)
  const { invoke, gh } = fixture(t, { ghFailure: true })
  assert.equal(invoke(), null)
  assert.equal(gh.calls().length, 1)
})

test('맡은 PR 이 열려 있어도 실패 종료 보고는 조회 없이 통과시킨다', (t) => {
  const { invoke, orca } = fixture(t)
  assert.equal(invoke(`${command} --outcome failed`), null)
  assert.deepEqual(orca.calls(), [])
})

test('본문에 완료 명령을 인용하거나 준비 보고를 보내면 조회 없이 통과시킨다', (t) => {
  const { invoke, orca } = fixture(t)
  assert.equal(invoke(`echo '${command}'`), null)
  assert.equal(invoke('orch worker report --ready 42'), null)
  assert.deepEqual(orca.calls(), [])
})

test('Codex 에서 맡은 PR 이 열려 있으면 준비 보고 방법을 안내하고 완료 보고를 거부한다', (t) => {
  const result = fixture(t).invoke(command, 'codex')
  assert.equal(result.hookEventName, 'PreToolUse')
  assert.equal(result.permissionDecision, 'deny')
  assert.match(result.permissionDecisionReason, /PR #42.*orch worker report --ready 42/)
})

test('Codex 에서 맡은 PR 이 머지되면 완료 보고를 통과시킨다', (t) => {
  const { invoke, gh } = fixture(t, { state: 'MERGED' })
  assert.equal(invoke(command, 'codex'), null)
  assert.equal(gh.calls().length, 1)
})

test('Codex 에서 GitHub 조회가 실패하면 완료 보고를 통과시킨다', (t) => {
  const { invoke, gh } = fixture(t, { ghFailure: true })
  assert.equal(invoke(command, 'codex'), null)
  assert.equal(gh.calls().length, 1)
})
