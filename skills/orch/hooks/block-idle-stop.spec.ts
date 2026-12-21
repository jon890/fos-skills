// worker 가 열린 PR 의 검사를 기다린다며 턴을 끝내려 할 때 Stop 훅(block-idle-stop.ts)이 되돌리는지 본다. 프로세스를 띄우지 않는다.
// 준비물은 block-worker-done.spec.ts 와 같다. 대화 기록(rollout)은 임시 파일에 한 줄씩 쓴다.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { evalNodeBin } from '../../../modules/testkit/inproc-bin.ts'
import { withGitHub } from '../scripts/lib/github/port.ts'
import { fakeBin } from '../tests/fixtures/fake-bin.ts'
import { memoryOf } from '../tests/fixtures/github-spec.ts'
import { inProcess } from '../tests/helpers/in-process.ts'
import { repoRunner } from '../tests/helpers/repo-git.ts'
import { main } from './block-idle-stop.ts'

const handle = 'term_test'
const dispatch = 'ctx_test'
const branch = 'fix/worker'
const PUSH = 'git push -u origin HEAD'
const GATE = 'orch queue gate 42 --wait'
const ASK = 'orch worker ask --decision --question "범위를 넓혀도 되는가"'
const READY = 'orch worker report --ready 42'

// Codex rollout 의 도구 호출 줄과 어시스턴트 메시지 줄
const call = (command: string) => JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: command }) } })
const done = (callId: string, code: number) => JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: `Process exited with code ${code}` } })
const say = (text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })

function fixture(t: TestContext, options: { instruction?: string; state?: string; ghFailure?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'block-idle-stop-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const spec = join(cwd, 'spec.md')
  writeFileSync(spec, options.instruction ?? '허락: PR 을 연다.')
  const launches = join(cwd, 'state', 'launched-workers')
  mkdirSync(launches, { recursive: true })
  writeFileSync(join(launches, `${dispatch}.json`), JSON.stringify({ dispatch, task: 'task_test', terminal: handle, branch, spec, worktree: cwd }))
  const orca = fakeBin(cwd, 'orca', [{ args: ['worker-list'], stdout: JSON.stringify({ result: { workers: [{ agentTerminalHandle: handle, dispatchId: dispatch }], scope: { source: 'all' } } }) }])
  async function stop(commands: string[], extra: Record<string, unknown> = {}) {
    const { say: _ignored, raw: _raw, ...rest } = extra
    const transcript = join(cwd, 'rollout.jsonl')
    writeFileSync(transcript, [...commands.map(call), ...((extra.raw as string[]) ?? []), ...(extra.say ? [say(String(extra.say))] : [])].join('\n'))
    const payload = { hook_event_name: 'Stop', cwd, session_id: 's', turn_id: 't', transcript_path: transcript, stop_hook_active: false, last_assistant_message: 'CI 를 기다립니다', ...rest }
    const model = memoryOf({
      state: { prs: { 42: { state: options.state ?? 'OPEN', headRefName: branch, isCrossRepository: false } } },
      failures: options.ghFailure ? { 'pulls.list': [{ kind: 'exit', code: 1 }] } : {},
    })
    const result = await inProcess(() => withGitHub(model, () => main(() => JSON.stringify(payload))), {
      cwd,
      env: { ORCH_DIR: cwd, ORCA: orca.path, ORCA_TERMINAL_HANDLE: handle },
      runner: (argv, opts, refuse) => (argv[0] === orca.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse)),
    })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(result.spawned, [])
    return result.stdout ? JSON.parse(result.stdout) : null
  }
  return { stop }
}

test('열린 PR 의 검사를 기다리며 턴을 끝내려 하면 되돌리고 전경 대기 명령을 안내한다', async (t) => {
  const result = await fixture(t).stop([PUSH, GATE])
  assert.equal(result.decision, 'block')
  assert.match(result.reason, /PR #42.*orch queue gate 42 --wait.*전경/)
})

test('push 뒤 아직 gate 를 돌리지 않고 끝내려 해도 되돌린다', async (t) => {
  assert.equal((await fixture(t).stop([ASK, PUSH])).decision, 'block')
})

test('질문(ask)을 보낸 뒤 답을 기다리며 끝내는 것은 통과시킨다', async (t) => {
  assert.equal(await fixture(t).stop([PUSH, GATE, ASK]), null)
})

test('마지막 메시지가 준비 보고 명령을 설명만 한 것은 보낸 것으로 세지 않고 되돌린다', async (t) => {
  const result = await fixture(t).stop([PUSH, GATE], { say: 'CI 를 기다립니다. 끝나면 orch worker report --ready 42 로 보고하겠습니다.' })
  assert.equal(result.decision, 'block')
})

test('gate 와 준비 보고를 한 호출로 이어 실행했으면 준비 보고가 뒤라 통과시킨다', async (t) => {
  assert.equal(await fixture(t).stop([PUSH, `${GATE} && ${READY}`]), null)
})

test('준비 보고의 옵션 순서가 달라도 보낸 것으로 센다', async (t) => {
  assert.equal(await fixture(t).stop([PUSH, GATE, 'orch worker report --from term_test --ready 42']), null)
})

test('gate 가 종료 코드 3 으로 끝나 뒤의 준비 보고가 실행되지 않은 호출은 되돌린다', async (t) => {
  const result = await fixture(t).stop([PUSH], { raw: [call(`${GATE} && ${READY}`).replace('"payload":{', '"payload":{"call_id":"c1",'), done('c1', 3)] })
  assert.equal(result.decision, 'block')
})

test('질문 본문에 인용한 gate 명령은 작업으로 세지 않아 질문 뒤 대기를 통과시킨다', async (t) => {
  assert.equal(await fixture(t).stop([PUSH, GATE, 'orch worker ask --question "orch queue gate 42 --wait 가 계속 3 인데 어떻게 할까요?"']), null)
})

test('세션 ID 로 폴링해 받은 종료 코드 3 도 원래 호출에 연결해 뒤의 준비 보고를 세지 않는다', async (t) => {
  const running = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Process running with session ID 77' } })
  const poll = JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'write_stdin', call_id: 'c2', arguments: JSON.stringify({ session_id: 77, chars: '' }) } })
  const result = await fixture(t).stop([PUSH], { raw: [call(`${GATE} && ${READY}`).replace('"payload":{', '"payload":{"call_id":"c1",'), running, poll, done('c2', 3)] })
  assert.equal(result.decision, 'block')
})

test('준비됨을 보낸 뒤 머지를 기다리며 끝내는 것은 통과시킨다', async (t) => {
  assert.equal(await fixture(t).stop([PUSH, GATE, READY]), null)
})

test('PR 이 머지되거나 닫혔으면 끝내는 것을 통과시킨다', async (t) => {
  for (const state of ['MERGED', 'CLOSED']) assert.equal(await fixture(t, { state }).stop([PUSH, GATE]), null)
})

test('앞 거부로 이미 한 번 이어 간 턴(stop_hook_active)은 다시 막지 않는다', async (t) => {
  assert.equal(await fixture(t).stop([PUSH, GATE], { stop_hook_active: true }), null)
})

test('지시서가 머지를 사람에게 맡기거나 PR 을 열지 않도록 하면 통과시킨다', async (t) => {
  for (const instruction of ['머지는 사람이 한다.\n## 완료 기준\n준비됨을 보낸다.', '허락: PR 은 열지 않는다.']) {
    assert.equal(await fixture(t, { instruction }).stop([PUSH, GATE]), null)
  }
})

test('GitHub 조회가 실패하거나 대화 기록에 대기 흔적이 없으면 통과시킨다', async (t) => {
  assert.equal(await fixture(t, { ghFailure: true }).stop([PUSH, GATE]), null)
  assert.equal(await fixture(t).stop(['ls']), null)
})

test('Stop 이 아닌 이벤트와 깨진 입력은 통과시킨다', async (t) => {
  assert.equal(await fixture(t).stop([PUSH, GATE], { hook_event_name: 'PreToolUse' }), null)
  assert.equal(await main(() => 'not json'), 0)
})
