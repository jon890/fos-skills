// 설정 키 정의 표(core/config-keys.ts)의 값 꼴과 타입 구역(core/config-zone.ts)의 readKeys 를 본다.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  bool,
  CONFIG_KEYS,
  DEFAULT_STALL_TICKS,
  listOfNonEmptyStrings,
  listOfTrimmedStrings,
  nonNegativeInt,
  nonEmptyStringList,
  nonNegativeNumber,
  objectOf,
  optional,
  orAbsent,
  positiveInt,
  reviewSourceList,
  PIPELINE,
  positiveNumber,
  regexpSourceList,
  stallTicksForm,
  stringItems,
  text,
  trimmedText,
  trueOnly,
  valued,
} from '../scripts/core/config-keys.ts'
import type { Form } from '../scripts/core/config-keys.ts'
import { ADR_KEYS, BOARD_KEYS, CLEANUP_KEYS, ConfigError, CONTRACTS_KEYS, DISTRIBUTE_KEYS, DOCKER_KEYS, FEEDBACK_KEYS, HEAVY_KEYS, HOOKS_KEYS, ISSUES_KEYS, KNOWLEDGE_KEYS, MIGRATIONS_KEYS, PIPELINE_KEYS, PLUGIN_KEYS, QUEUE_KEYS, REMOTE_KEYS, REVIEW_KEYS, ROUTING_KEYS, TEST_TIMES_KEYS, WORKER_KEYS } from '../scripts/core/config.ts'
import { FINISH_KEYS } from '../scripts/core/finish-options.ts'
import { configError, readFrom, readKeys } from '../scripts/core/config-zone.ts'

const accepted = <T>(form: Form<T>, raw: unknown) => form(raw).ok
const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')

test('값 꼴은 읽는 명령이 받던 값을 받고 거절하던 값만 거절한다', () => {
  for (const raw of [1, 0.5, 300]) assert.ok(accepted(positiveNumber, raw), `positiveNumber ${raw}`)
  for (const raw of [0, -1, '300', null, Number.POSITIVE_INFINITY]) assert.ok(!accepted(positiveNumber, raw), `positiveNumber ${String(raw)}`)
  for (const raw of [0, 2.5]) assert.ok(accepted(nonNegativeNumber, raw))
  for (const raw of [-1, '1', true]) assert.ok(!accepted(nonNegativeNumber, raw))
  for (const raw of [0, 3]) assert.ok(accepted(nonNegativeInt, raw))
  for (const raw of [-1, 1.5, '3']) assert.ok(!accepted(nonNegativeInt, raw))
  assert.ok(accepted(bool, false))
  assert.ok(!accepted(bool, 'true'))
  for (const raw of [[], ['a']]) assert.ok(accepted(listOfNonEmptyStrings, raw))
  for (const raw of [[''], 'a', [1], null]) assert.ok(!accepted(listOfNonEmptyStrings, raw))
  assert.ok(accepted(listOfNonEmptyStrings, [' ']))
  assert.ok(!accepted(listOfTrimmedStrings, [' ']))
  assert.ok(accepted(listOfTrimmedStrings, []))
})

test('정규식 꼴은 목록을 이어 컴파일하고 컴파일 실패도 거절한다', () => {
  const form = regexpSourceList('|')
  const joined = form(['^a/', '^b/'])
  assert.ok(joined.ok && joined.value.test('b/x'))
  assert.ok(!accepted(form, ''))
  assert.ok(!accepted(form, []))
  const broken = form('(')
  assert.ok(!broken.ok && broken.reason.startsWith('정규식으로 읽혀야 한다'), JSON.stringify(broken))
})

test('stall_ticks 꼴은 빠진 하위 키를 채우고 틀린 하위 키를 알린다', () => {
  assert.deepEqual(stallTicksForm({ idle: 4 }), { ok: true, value: { error: DEFAULT_STALL_TICKS.error, idle: 4 } })
  assert.deepEqual(stallTicksForm({ error: -1 }), { ok: false, reason: '0 이상의 정수여야 한다', at: 'error' })
  assert.deepEqual(stallTicksForm({ zeta: 1, beta: 1 }), { ok: false, reason: '모르는 키다', at: 'beta' })
  assert.ok(!accepted(stallTicksForm, null))
})

test('readKeys 는 생략한 키와 null 을 생략으로 보는 키에 표의 기본값을 채운다', () => {
  const empty = readKeys({}, 'pipeline', ['tick_sec', 'slow_sec', 'stall_ticks', 'idle_exited', 'authors'])
  assert.deepEqual(empty, { tick_sec: 300, slow_sec: undefined, stall_ticks: { error: 2, idle: 0 }, idle_exited: true, authors: undefined })
  const nulls = readKeys({ pipeline: { tick_sec: null, slow_sec: null, refresh_slots: null } }, 'pipeline', ['tick_sec', 'slow_sec', 'refresh_slots'])
  assert.deepEqual(nulls, { tick_sec: 300, slow_sec: undefined, refresh_slots: 0 })
})

test('readKeys 는 null 을 거절하던 키의 null 을 한 꼴의 설정 오류로 막는다', () => {
  for (const key of ['stall_ticks', 'authors', 'watch_authors', 'refresh_worker_paths'] as const) {
    assert.throws(() => readKeys({ pipeline: { [key]: null } }, 'pipeline', [key]), (e: Error) => e instanceof ConfigError && e.message.startsWith(`설정 파일의 pipeline.${key} 는 `) && e.message.endsWith(': null'), key)
  }
})

test('readKeys 는 읽는 키만 판정하고 같은 절의 다른 키의 틀린 값은 지나간다', () => {
  const config = { pipeline: { tick_sec: 10, digest_sec: -1 } }
  assert.deepEqual(readKeys(config, 'pipeline', ['tick_sec']), { tick_sec: 10 })
  assert.throws(() => readKeys(config, 'pipeline', ['digest_sec']), { message: '설정 파일의 pipeline.digest_sec 는 양수여야 한다: -1' })
  assert.throws(() => readKeys({ pipeline: { stall_ticks: { error: 'x' } } }, 'pipeline', ['stall_ticks']), { message: '설정 파일의 pipeline.stall_ticks.error 는 0 이상의 정수여야 한다: "x"' })
})

test('모르는 키는 이름 순 첫 키 하나를 한 꼴로 알리고 읽는 키가 없어도 막는다', () => {
  assert.throws(() => readKeys({ pipeline: { zz: 1, foo: 3 } }, 'pipeline', []), { message: '설정 파일의 pipeline.foo 는 모르는 키다: 3' })
  assert.throws(() => readKeys({ pipeline: 3 } as never, 'pipeline', []), { message: '설정 파일의 "pipeline" 절은 객체여야 한다' })
  assert.deepEqual(readKeys({ pipeline: { enabled: true, ready_slots: 9 } }, 'pipeline', []), {})
})

test('명령별 꼴(readers)을 고르면 그 꼴로 판정하고 고르지 않으면 공통 꼴이다', () => {
  const strict: Form<number> = (raw) => (raw === 1 ? { ok: true, value: 1 } : { ok: false, reason: '1 이어야 한다' })
  const table = { n: { ...valued(positiveNumber, 5, '수'), readers: { only: strict } }, m: optional(bool, '없음', '참거짓') }
  assert.deepEqual(readFrom(table, 'x', { x: { n: 2 } } as never, ['n', 'm']), { n: 2, m: undefined })
  assert.throws(() => readFrom(table, 'x', { x: { n: 2 } } as never, ['n'], 'only'), { message: '설정 파일의 x.n 는 1 이어야 한다: 2' })
})

test('기본값을 받은 쪽이 값을 바꿔도 표의 기본값은 그대로다', () => {
  const first = readKeys({}, 'pipeline', ['stall_ticks'])
  first.stall_ticks.error = 99
  assert.equal(readKeys({}, 'pipeline', ['stall_ticks']).stall_ticks.error, DEFAULT_STALL_TICKS.error)
})

test('메시지 꼴은 경로, 이유, 적힌 값의 JSON 순이다', () => {
  assert.equal(configError('pipeline.tick_sec', '양수여야 한다', -1).message, '설정 파일의 pipeline.tick_sec 는 양수여야 한다: -1')
})

test('옮긴 절의 아는 키 목록은 표의 키와 그 순서다', () => {
  const lists: Record<string, readonly string[]> = { queue: QUEUE_KEYS, board: BOARD_KEYS, finish: FINISH_KEYS, cleanup: CLEANUP_KEYS, heavy: HEAVY_KEYS, remote: REMOTE_KEYS, adr: ADR_KEYS, contracts: CONTRACTS_KEYS, migrations: MIGRATIONS_KEYS, docker: DOCKER_KEYS, test_times: TEST_TIMES_KEYS, hooks: HOOKS_KEYS, pipeline: PIPELINE_KEYS, plugin: PLUGIN_KEYS, review: REVIEW_KEYS, feedback: FEEDBACK_KEYS, routing: ROUTING_KEYS, worker: WORKER_KEYS, issues: ISSUES_KEYS, distribute: DISTRIBUTE_KEYS, knowledge: KNOWLEDGE_KEYS }
  assert.deepEqual(Object.keys(CONFIG_KEYS), Object.keys(lists))
  for (const [section, table] of Object.entries(CONFIG_KEYS)) assert.deepEqual(lists[section], Object.keys(table), section)
  assert.deepEqual(PIPELINE_KEYS, Object.keys(PIPELINE))
})

test('작은 절의 값 꼴은 읽는 쪽이 지금 받는 값과 거절하는 값을 따른다', () => {
  // 너그러운 읽기: 틀린 값은 설정 오류가 아니라 없음(undefined)이고 fill 이 기본값을 채운다
  assert.deepEqual(orAbsent(positiveInt)(0), { ok: true, value: undefined })
  assert.deepEqual(orAbsent(positiveInt)(5), { ok: true, value: 5 })
  for (const raw of [1.5, '20', -1, null]) assert.ok(!accepted(positiveInt, raw), `positiveInt ${String(raw)}`)
  assert.deepEqual(trimmedText(' repo '), { ok: true, value: 'repo' })
  assert.ok(!accepted(trimmedText, '  '))
  assert.ok(accepted(nonEmptyStringList, ['rg']))
  for (const raw of [[], [''], 'rg']) assert.ok(!accepted(nonEmptyStringList, raw))
  assert.deepEqual(stringItems(['a', 1, 'b']), { ok: true, value: ['a', 'b'] })
  assert.deepEqual(stringItems('a'), { ok: true, value: [] })
  assert.deepEqual(trueOnly('true'), { ok: true, value: false })
  assert.deepEqual(trueOnly(true), { ok: true, value: true })
  assert.ok(accepted(text('x'), ''))
  assert.deepEqual(text('bash 명령 문자열이어야 한다')(3), { ok: false, reason: 'bash 명령 문자열이어야 한다' })
  for (const raw of [null, [], 'x']) assert.ok(!accepted(objectOf('객체'), raw))
  assert.ok(accepted(reviewSourceList, [{ author: 'bot', kind: 'badges' }]))
  for (const raw of [{}, [{ kind: 'badges' }], [{ author: 'a', kind: 'x' }], [{ author: 'a', pattern: 1 }]]) assert.ok(!accepted(reviewSourceList, raw), JSON.stringify(raw))
})

test('표와 타입 구역은 zod 와 검사표를 불러오지 않는다', () => {
  for (const file of ['../scripts/core/config-keys.ts', '../scripts/core/config-zone.ts']) {
    const text = source(file)
    assert.doesNotMatch(text, /from\s+['"]zod['"]/, file)
    assert.doesNotMatch(text, /config-schema\.ts['"]/, file)
  }
})
