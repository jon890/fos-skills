// 원인 줄과 연속 실패 알림을 확인한다. 부모 루프는 테스트 프로세스에서 --foreground --once 로 부르고, 틱 자식은 정해 둔 결과를 낸다.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { chain, fakeOrca, loopCall, scriptedTick } from '../../tests/helpers/loop-inproc.ts'
import { repoGit } from '../../tests/helpers/repo-git.ts'
import { causeKey, tickCause } from './lifecycle.ts'

test('틱 원인 줄은 경고를 빼고 stderr 마지막 줄, stdout 오류 줄 순서로 고른다', () => {
  assert.equal(tickCause(['Error stdout'], ['first', 'last', ' ']), 'last')
  assert.equal(tickCause(['ok', 'orch-loop: 실패'], ['STALE-BUNDLE old']), 'orch-loop: 실패')
  assert.equal(tickCause(['ok'], []), null)
  assert.equal(tickCause([], ['Error: first cause', 'Node.js v24.22.1']), 'Error: first cause')
  assert.equal(
    tickCause([], ['Error: second cause', '(node:123) ExperimentalWarning: Type Stripping', '(Use `node --trace-warnings ...` to show where the warning was created)', 'Node.js v24.22.1']),
    'Error: second cause',
  )
  assert.equal(tickCause(['orch-loop: 원인'], ['(node:123) [DEP0180] DeprecationWarning: fs.Stats', 'Node.js v24.22.1']), 'orch-loop: 원인')
  assert.equal(tickCause([], ['x'.repeat(201)]), 'x'.repeat(200))
  assert.equal(causeKey('pid 123 at 10:20'), causeKey('pid 456 at 11:30'))
})

test('Node 크래시의 스택 뒤에서도 오류 메시지를 원인으로 고른다', () => {
  // 잡지 않은 예외로 끝난 node 의 stderr 꼴: 던진 곳, 빈 줄, 스택, 빈 줄, Node 판 줄
  const error = new Error('tick crash cause')
  const stderr = ['[eval]:1', 'throw new Error("tick crash cause")', '^', '', ...String(error.stack).split('\n'), '', 'Node.js v24.22.1']
  assert.match(stderr.join('\n'), /^\s+at\s/m)
  assert.equal(tickCause([], stderr), 'Error: tick crash cause')
})

test('설정 오류는 세 번째 실패에 한 번 바로 알리고 성공 뒤 다시 센다', async (t) => {
  const root = tempDir('loop-tick-failure-', t)
  const repo = join(root, 'repo')
  const orch = join(root, 'orch')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(orch)
  writeFileSync(join(orch, 'config.json'), JSON.stringify({ pipeline: { tick_sec: 0.2 } }))
  const orca = fakeOrca({})
  const env = {
    ORCH_DIR: orch,
    ORCH_MACHINE_DIR: join(root, 'machine'),
    CODEX_BIN: join(root, 'no-codex'),
    CLAUDE_CONFIG_DIR: join(root, 'cfg'),
    ORCA: 'orca',
    ORCH_LOOP_BOUND: '{"run":null}',
    GIT_CEILING_DIRECTORIES: root,
    ORCA_TERMINAL_HANDLE: undefined,
  }
  // 틱 자식이 설정 오류로 2 를 내는지(broken) 정상으로 끝나는지를 차례로 정한다
  let broken = false
  const tick = scriptedTick(() =>
    broken ? { code: 2, stdout: 'orch-loop: 설정 파일에 모르는 절이 있다: unknown_section\n' } : { stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n` },
  )
  const once = async () => {
    const r = await loopCall(['--repo', repo, '--run', 'r', '--foreground', '--once'], { env, tick, runner: chain(orca.runner, repoGit) })
    assert.equal(r.code, 0, r.stdout + r.stderr)
  }
  const stateFile = join(orch, 'state', 'loop.json')
  const state = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null)
  const notices = () => orca.sent().filter((n) => n.text?.startsWith('repo 루프: tick: 종료 코드 2: orch-loop:'))
  await once()
  assert.equal(state()?.ticks, 1)
  broken = true
  await once()
  await once()
  assert.equal(notices().length, 0, '두 번째 실패까지는 바로 알리지 않는다')
  await once()
  assert.equal(notices().length, 1, '세 번째 실패에 바로 알린다')
  assert.match(notices()[0].text, /모르는 절/)
  await once()
  await once()
  assert.equal(notices().length, 1, '같은 오류가 이어지는 동안 다시 알리지 않는다')
  broken = false
  await once()
  assert.equal(state()?.errors['tick@r'], null)
  broken = true
  for (let i = 0; i < 3; i++) await once()
  assert.equal(notices().length, 2, '성공 뒤에는 다시 세어 세 번째 실패에 알린다')
})
