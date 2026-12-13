// board 절을 키 정의 표로 옮긴 뒤에도 판정 함수(boardSettingsFromConfig, autoAdvanceOf, taskAdapterOf, waitEventsOf)가
// 옮기기 전과 같은 값과 거절을 내는지 본다. 기본값은 옮기기 전 코드의 값을 글자로 고정한다.
// 표의 값과 비교하면 같은 출처라 표가 틀려도 통과하기 때문이다.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { autoAdvanceOf } from '../scripts/core/auto-advance.ts'
import { CONFIG_KEYS } from '../scripts/core/config-keys.ts'
import { docOf, knownPath, problems } from '../scripts/core/config-schema.ts'
import { BOARD_KEYS, ConfigError } from '../scripts/core/config.ts'
import type { Config } from '../scripts/core/config.ts'
import { boardSettingsFromConfig, DEFAULT_STEPS } from '../scripts/core/milestones.ts'
import { taskAdapterOf } from '../scripts/core/task-adapters.ts'
import { waitEventsOf } from '../scripts/core/wait-events.ts'

const DOORAY = { adapter: 'dooray', web_url: 'https://nhn.dooray.com/', project: 'p' }

// 설정 오류의 한 꼴(설정 파일의 <경로> 는 <이유>: <값>)
function throwsAt(fn: () => unknown, path: string, value: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof ConfigError, String(e))
    assert.ok(e.message.startsWith(`설정 파일의 ${path} 는 `) && e.message.endsWith(`: ${value}`), e.message)
    return true
  })
}

const board = (body: Record<string, unknown>): Config => ({ board: body })

test('빈 설정에서 board 판정 함수는 옮기기 전과 같은 기본값을 낸다', () => {
  assert.deepEqual(boardSettingsFromConfig({}), { steps: null, doneAfter: null, deploy: null, taskLine: null })
  assert.equal(autoAdvanceOf({}), true)
  assert.equal(taskAdapterOf({}), null)
  assert.deepEqual(waitEventsOf({}), {})
})

test('show --all 의 value 기본값은 판정 함수와 부르는 쪽이 빈 설정에서 쓰는 값과 같다', () => {
  // steps 와 done_after 는 판정 함수가 null 을 돌려주고 부르는 쪽이 DEFAULT_STEPS 와 merge 를 쓴다
  const actual: Record<string, unknown> = {
    steps: DEFAULT_STEPS.map((step) => (step.kind ? `[${step.kind}] ${step.text}` : step.text)),
    done_after: 'merge',
    auto_advance: autoAdvanceOf({}),
  }
  assert.deepEqual(actual.steps, ['[merge] PR 머지'])
  for (const [key, def] of Object.entries(CONFIG_KEYS.board)) {
    if (def.default.kind !== 'value') continue
    assert.ok(Object.hasOwn(actual, key), `board.${key} 의 읽는 쪽 대조가 없다`)
    assert.deepEqual(def.default.value, actual[key], key)
  }
})

test('받는 값은 옮기기 전과 같은 값으로 읽는다', () => {
  const settings = boardSettingsFromConfig(board({ steps: ['[deploy] 배포', '확인'], done_after: 'deploy', task_line: '(?<number>\\d+)' }))
  assert.deepEqual(settings.steps, [{ kind: 'deploy', text: '배포' }, { kind: null, text: '확인' }])
  assert.equal(settings.doneAfter, 'deploy')
  assert.deepEqual([settings.taskLine?.source, settings.taskLine?.flags], ['(?<number>\\d+)', 'mu'])
  assert.equal(autoAdvanceOf(board({ auto_advance: false })), false)
  assert.deepEqual(taskAdapterOf(board({ task: DOORAY })), { kind: 'dooray', name: '두레이', host: 'nhn.dooray.com', webUrl: 'https://nhn.dooray.com', project: 'p' })
  assert.deepEqual(taskAdapterOf(board({ task: { adapter: 'url-template', url: 'https://j/{number}' } })), { kind: 'url-template', name: '업무', host: 'j', url: 'https://j/{number}' })
  assert.deepEqual(waitEventsOf(board({ wait_events: { deploy: { command: 'true' }, 'qa-1': { command: 'x', timeout_sec: 600 } } })), {
    deploy: { command: 'true', timeoutSec: 60 }, 'qa-1': { command: 'x', timeoutSec: 600 },
  })
})

test('틀린 값은 한 꼴 문구로 거절하고 하위 경로와 그 값을 알린다', () => {
  throwsAt(() => boardSettingsFromConfig(board({ steps: [] })), 'board.steps', '[]')
  throwsAt(() => boardSettingsFromConfig(board({ steps: ['[merge] a', '[merge] b'] })), 'board.steps', '["[merge] a","[merge] b"]')
  throwsAt(() => boardSettingsFromConfig(board({ done_after: 'pr' })), 'board.done_after', '"pr"')
  throwsAt(() => boardSettingsFromConfig(board({ task_line: '(\\d+)' })), 'board.task_line', '"(\\\\d+)"')
  throwsAt(() => boardSettingsFromConfig(board({ task_line: '(?<number>' })), 'board.task_line', '"(?<number>"')
  throwsAt(() => autoAdvanceOf(board({ auto_advance: 'no' })), 'board.auto_advance', '"no"')
  throwsAt(() => taskAdapterOf(board({ task: { ...DOORAY, web_url: 'ftp://x' } })), 'board.task.web_url', '"ftp://x"')
  throwsAt(() => taskAdapterOf(board({ task: { ...DOORAY, url: 'u' } })), 'board.task.url', '"u"')
  throwsAt(() => taskAdapterOf(board({ task: { adapter: 'jira' } })), 'board.task.adapter', '"jira"')
  throwsAt(() => taskAdapterOf(board({ task: { adapter: 'url-template', url: 'https://j/' } })), 'board.task.url', '"https://j/"')
  throwsAt(() => waitEventsOf(board({ wait_events: { Deploy: { command: 'x' } } })), 'board.wait_events.Deploy', '{"command":"x"}')
  throwsAt(() => waitEventsOf(board({ wait_events: { deploy: { command: ' ' } } })), 'board.wait_events.deploy.command', '" "')
  throwsAt(() => waitEventsOf(board({ wait_events: { deploy: { command: 'x', timeout_sec: 601 } } })), 'board.wait_events.deploy.timeout_sec', '601')
  throwsAt(() => waitEventsOf(board({ wait_events: { deploy: { command: 'x', z: 1, a: 2 } } })), 'board.wait_events.deploy.a', '2')
  throwsAt(() => autoAdvanceOf(board({ zz: 1, aa: 2 })), 'board.aa', '2')
})

test('판정 함수는 같은 절에서 자기가 읽지 않는 키의 틀린 값을 보지 않는다', () => {
  const broken = board({ steps: 'x', task: 3, wait_events: [], auto_advance: 'no' })
  assert.throws(() => boardSettingsFromConfig(broken), ConfigError)
  assert.equal(autoAdvanceOf(board({ steps: 'x', task: 3, wait_events: [] })), true)
  assert.equal(taskAdapterOf(board({ steps: 'x', auto_advance: 'no', wait_events: [] })), null)
  assert.deepEqual(waitEventsOf(board({ steps: 'x', task: 3, auto_advance: 'no' })), {})
})

test('null 은 board 의 모든 키에서 옮기기 전처럼 거절한다', () => {
  for (const key of ['steps', 'done_after', 'task_line']) assert.throws(() => boardSettingsFromConfig(board({ [key]: null })), ConfigError, key)
  assert.throws(() => autoAdvanceOf(board({ auto_advance: null })), ConfigError)
  assert.throws(() => taskAdapterOf(board({ task: null })), ConfigError)
  assert.throws(() => waitEventsOf(board({ wait_events: null })), ConfigError)
  // 검사표(doctor, orch config set)도 null 을 받지 않는다
  for (const key of BOARD_KEYS) assert.ok(problems({ board: { [key]: null } }).length > 0, key)
})

test('show --all 의 board 설명과 기본값은 옮기기 전 글자 그대로이고 하위 경로 판정도 같다', () => {
  // fixtures 파일은 옮기기 전 검사표(KEYS)의 doc 을 그대로 떠 둔 것이다. 키 순서도 show --all 의 행 순서라 함께 본다
  const before = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/config-zone-pr4-docs.json', import.meta.url)), 'utf8')) as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(CONFIG_KEYS.board), Object.keys(before.board))
  assert.deepEqual([...BOARD_KEYS], Object.keys(before.board))
  for (const key of Object.keys(before.board)) assert.deepEqual(docOf('board', key), before.board[key], key)
  assert.equal(knownPath(['board', 'task', 'adapter']), 'known')
  assert.equal(knownPath(['board', 'task', 'zz']), 'unknown')
  assert.equal(knownPath(['board', 'wait_events', 'deploy', 'command']), 'known')
  assert.equal(knownPath(['board', 'steps', '0']), 'unknown')
})
