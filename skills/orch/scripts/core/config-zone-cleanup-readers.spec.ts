// cleanup 절을 키 정의 표로 옮긴 뒤에도 정리 명령이 옮기기 전과 같은 기본값, 받는 값, 거절을 내는지 본다.
// 기본값은 옮기기 전 코드(handoff-cleanup 의 num 기본값, SWEEP_RETENTION_DAYS, QUEUE_DAYS, FOLDER_DAYS)를 글자로 고정한다.
// 정기 정리(cleanup/steps/state.ts, specs.ts)는 readKeys 로 공통 꼴을 읽으므로 같은 호출로 그 기준을 본다.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cleanupSettings } from '../scripts/lib/cleanup/cleanup-settings.ts'
import { CONFIG_KEYS } from '../scripts/core/config-keys.ts'
import { readKeys } from '../scripts/core/config-zone.ts'
import { docOf, problems } from '../scripts/core/config-schema.ts'
import { CLEANUP_KEYS, ConfigError, SWEEP_RETENTION_DAYS } from '../scripts/core/config.ts'
import type { Config } from '../scripts/core/config.ts'
import { FOLDER_DAYS } from '../scripts/lib/cleanup/folder-retention.ts'
import { QUEUE_DAYS } from '../scripts/lib/queue/queue-logs.ts'

// 설정 오류의 한 꼴(설정 파일의 <경로> 는 <이유>: <값>)
function throwsAt(fn: () => unknown, path: string, value: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof ConfigError, String(e))
    assert.ok(e.message.startsWith(`설정 파일의 ${path} 는 `) && e.message.endsWith(`: ${value}`), e.message)
    return true
  })
}

const cleanup = (body: Record<string, unknown>): Config => ({ cleanup: body })
const SWEEP_KEYS = ['queue_days', 'state_days', 'gh_log_days', 'handoff_days', 'folder_days'] as const

test('빈 설정에서 정리 명령이 쓰는 일수와 확장자는 옮기기 전과 같다', () => {
  const s = cleanupSettings({})
  assert.deepEqual([s.queue_days, s.folder_days, s.data_days, s.handoff_days, s.data_ext, s.apply], [1, 3, 1, 3, 'csv,tsv', false])
  assert.equal(s.previews, undefined)
  const sweep = readKeys({}, 'cleanup', [...SWEEP_KEYS, 'specs_days'])
  assert.deepEqual(sweep, { queue_days: 1, state_days: 3, gh_log_days: 1, handoff_days: 3, folder_days: 3, specs_days: 3 })
  assert.deepEqual({ ...SWEEP_RETENTION_DAYS }, { state_days: 3, gh_log_days: 1, handoff_days: 3, specs_days: 3 })
  assert.deepEqual([QUEUE_DAYS, FOLDER_DAYS], [1, 3])
  // show --all 의 value 기본값도 명령이 쓰는 값과 같다
  const actual: Record<string, unknown> = { ...sweep, data_days: s.data_days, data_ext: s.data_ext, apply: s.apply }
  for (const [key, def] of Object.entries(CONFIG_KEYS.cleanup)) {
    if (def.default.kind !== 'value') continue
    assert.ok(Object.hasOwn(actual, key), `cleanup.${key} 의 읽는 쪽 대조가 없다`)
    assert.deepEqual(def.default.value, actual[key], key)
  }
})

test('handoff-cleanup 은 음수와 글자 숫자 일수를 받고 previews 의 null 은 생략과 다르다', () => {
  const s = cleanupSettings(cleanup({ queue_days: -1, folder_days: '2', data_days: -3, handoff_days: '-2', previews: null, data_ext: '', state_days: 'x' }))
  assert.deepEqual([s.queue_days, s.folder_days, s.data_days, s.handoff_days], [-1, 2, -3, -2])
  assert.equal(s.previews, null)
  assert.equal(s.data_ext, '')
  // 검사표(doctor, orch config set)는 음수를 받지 않는다
  assert.ok(problems(cleanup({ folder_days: -1 })).length > 0)
})

test('handoff-cleanup 의 틀린 설정 값은 한 꼴 문구로 거절하고 명령줄 값이 있으면 그 키를 보지 않는다', () => {
  throwsAt(() => cleanupSettings(cleanup({ queue_days: 'abc' })), 'cleanup.queue_days', '"abc"')
  throwsAt(() => cleanupSettings(cleanup({ handoff_days: ' ' })), 'cleanup.handoff_days', '" "')
  throwsAt(() => cleanupSettings(cleanup({ trash: 3 })), 'cleanup.trash', '3')
  throwsAt(() => cleanupSettings(cleanup({ apply: null })), 'cleanup.apply', 'null')
  throwsAt(() => cleanupSettings(cleanup({ zz: 1 })), 'cleanup.zz', '1')
  const s = cleanupSettings(cleanup({ queue_days: 'abc', trash: 3, previews: 1 }), new Set(['queue_days', 'trash', 'previews']))
  assert.equal(s.folder_days, 3)
  assert.throws(() => cleanupSettings(cleanup({ handoff_days: 'abc' }), new Set(['handoff_days'])), ConfigError)
})

test('정기 정리는 일수의 음수와 수가 아닌 값을 거절하고 null 은 기본값이다', () => {
  for (const key of SWEEP_KEYS) {
    throwsAt(() => readKeys(cleanup({ [key]: -1 }), 'cleanup', [key]), `cleanup.${key}`, '-1')
    throwsAt(() => readKeys(cleanup({ [key]: true }), 'cleanup', [key]), `cleanup.${key}`, 'true')
    assert.equal(readKeys(cleanup({ [key]: '2' }), 'cleanup', [key])[key], 2, key)
    assert.equal(readKeys(cleanup({ [key]: null }), 'cleanup', [key])[key], readKeys({}, 'cleanup', [key])[key], key)
  }
})

test('specs_days 는 지금처럼 Number() 로 읽어 참거짓, 빈 글자, 빈 목록도 받는다', () => {
  const read = (value: unknown) => readKeys(cleanup({ specs_days: value }), 'cleanup', ['specs_days']).specs_days
  assert.deepEqual([read(true), read(''), read([]), read('2'), read(null)], [1, 0, 0, 2, 3])
  throwsAt(() => read(-1), 'cleanup.specs_days', '-1')
  throwsAt(() => read({}), 'cleanup.specs_days', '{}')
})

test('show --all 의 cleanup 설명과 기본값은 옮기기 전 글자 그대로이고 키 목록은 표에서 온다', () => {
  const before = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/config-zone-pr4-docs.json', import.meta.url)), 'utf8')) as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(CONFIG_KEYS.cleanup), Object.keys(before.cleanup))
  assert.deepEqual([...CLEANUP_KEYS], Object.keys(before.cleanup))
  for (const key of Object.keys(before.cleanup)) assert.deepEqual(docOf('cleanup', key), before.cleanup[key], key)
})
