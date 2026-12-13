// queue 절을 키 정의 표로 옮긴 뒤에도 읽는 곳이 옮기기 전과 같은 기본값, 받는 값, 거절을 내는지 본다.
// 기본값은 옮기기 전 코드의 값을 글자로 고정한다. 표의 값과 비교하면 같은 출처라 표가 틀려도 통과하기 때문이다.
// 머지 큐 옵션과 설정을 합친 명령 옵션 판정(queue/steps/options.ts)까지 도는 확인은 config-schema-readers.spec.ts 가 본다.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { autoMergeConfig } from '../scripts/core/auto-merge.ts'
import { botPrRules } from '../scripts/core/bot-prs.ts'
import { CONFIG_KEYS } from '../scripts/core/config-keys.ts'
import { docOf, knownPath, problems } from '../scripts/core/config-schema.ts'
import { ConfigError, QUEUE_KEYS } from '../scripts/core/config.ts'
import type { Config } from '../scripts/core/config.ts'
import { integrationRules } from '../scripts/core/integration-evidence.ts'
import { allowNoChecksOf, holdCheckOf } from '../scripts/core/queue-settings.ts'
import { refreshSettings } from '../scripts/core/refresh.ts'
import { requiredNames } from '../scripts/lib/gh.ts'
import { queueDefaults } from '../scripts/lib/queue-defaults.ts'

// 설정 오류의 한 꼴(설정 파일의 <경로> 는 <이유>: <값>)
function throwsAt(fn: () => unknown, path: string, value: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof ConfigError, String(e))
    assert.ok(e.message.startsWith(`설정 파일의 ${path} 는 `) && e.message.endsWith(`: ${value}`), e.message)
    return true
  })
}

const queue = (body: Record<string, unknown>): Config => ({ queue: body })

test('빈 queue 절에서 읽는 곳은 옮기기 전과 같은 기본값을 쓴다', () => {
  assert.equal(allowNoChecksOf({}), false)
  assert.equal(holdCheckOf({}), null)
  const auto = autoMergeConfig({})
  assert.equal(auto.enabled, false)
  assert.equal(auto.review, null)
  assert.deepEqual(botPrRules({}), [])
  assert.deepEqual(integrationRules({}), [])
})

test('지금 받던 값은 같은 값으로 읽는다', () => {
  assert.equal(allowNoChecksOf(queue({ allow_no_checks: true })), true)
  assert.equal(holdCheckOf(queue({ hold_check: ' 보류 ' })), ' 보류 ')
  // auto_merge 는 읽는 쪽이 null 을 생략으로 본다. 검사표는 지금처럼 null 을 거절한다
  assert.equal(autoMergeConfig(queue({ auto_merge: null })).enabled, false)
  assert.ok(problems(queue({ auto_merge: null })).some((p) => p.path === 'queue.auto_merge'))
  const [rule] = botPrRules(queue({ bot_prs: [{ author: 'app/dependabot', head: 'dependabot/*', after_min: null }] }))
  assert.deepEqual([rule.author, rule.afterMin, rule.head.test('dependabot/npm'), rule.headText], ['dependabot', 60, true, 'dependabot/*'])
  const [it] = integrationRules(queue({ integration_tests: [{ paths: 'modules/<모듈>/**', command: ' ./gradlew :<모듈>:it ', modules: ['api'] }] }))
  assert.deepEqual([it.command, it.paths[0].exec('modules/api/a.kt')?.[1], [...(it.modules ?? [])]], ['./gradlew :<모듈>:it', 'api', ['api']])
  assert.deepEqual(autoMergeConfig(queue({ auto_review: { review_checks: ['review'], pass: 'x' } })).ignoredReviewKeys, ['pass'])
})

test('읽는 키의 틀린 값은 한 꼴 문구로 거절한다', () => {
  throwsAt(() => allowNoChecksOf(queue({ allow_no_checks: null })), 'queue.allow_no_checks', 'null')
  throwsAt(() => holdCheckOf(queue({ hold_check: 'a\nb' })), 'queue.hold_check', '"a\\nb"')
  throwsAt(() => holdCheckOf(queue({ hold_check: '  ' })), 'queue.hold_check', '"  "')
  throwsAt(() => autoMergeConfig(queue({ auto_merge: 'yes' })), 'queue.auto_merge', '"yes"')
  throwsAt(() => autoMergeConfig(queue({ auto_review: null })), 'queue.auto_review', 'null')
  throwsAt(() => autoMergeConfig(queue({ auto_review: { zz: 1 } })), 'queue.auto_review.zz', '1')
  throwsAt(() => autoMergeConfig(queue({ auto_review: { max_rounds: 0 } })), 'queue.auto_review.max_rounds', '0')
  throwsAt(() => autoMergeConfig(queue({ auto_review: { trusted_bots: [{ login: 'a b', receipt_marker: 'm', reviewed_commit: '([a-f0-9]+)' }] } })), 'queue.auto_review.trusted_bots[0].login', '"a b"')
  throwsAt(() => botPrRules(queue({ bot_prs: [] })), 'queue.bot_prs', '[]')
  throwsAt(() => botPrRules(queue({ bot_prs: [{ author: 'a', head: 'h', zz: 1, yy: 2 }] })), 'queue.bot_prs[0].yy', '2')
  throwsAt(() => botPrRules(queue({ bot_prs: [{ author: 'a', head: 'h', after_min: -1 }] })), 'queue.bot_prs[0].after_min', '-1')
  throwsAt(() => integrationRules(queue({ integration_tests: null })), 'queue.integration_tests', 'null')
  throwsAt(() => integrationRules(queue({ integration_tests: [{ paths: 'x/**', command: 'c' }] })), 'queue.integration_tests[0].paths', '"x/**"')
  throwsAt(() => integrationRules(queue({ integration_tests: [{ paths: '<모듈>/a', command: 'c', modules: ['a b'] }] })), 'queue.integration_tests[0].modules', '["a b"]')
  throwsAt(() => allowNoChecksOf(queue({ zz: 1 })), 'queue.zz', '1')
})

test('같은 절의 읽지 않는 키가 틀려도 읽는 곳은 멈추지 않는다', () => {
  const broken = queue({ method: 3, bot_prs: 'x', hold_check: 4 })
  assert.equal(allowNoChecksOf(broken), false)
  assert.deepEqual(integrationRules(broken), [])
  assert.equal(autoMergeConfig(broken).enabled, false)
})

test('필수 체크 이름(requiredNames)은 옮기기 전처럼 목록의 빈 이름을 빼고 쉼표 문자열을 나눈다', () => {
  const names = (value: unknown) => requiredNames('/nonexistent', 'github.com', 'o/r', 'main', queue({ required: value }))
  assert.deepEqual(names(['a,b', '', 'c']), { ok: true, names: ['a,b', 'c'] })
  assert.deepEqual(names('a,,b'), { ok: true, names: ['a', 'b'] })
  assert.deepEqual(names(','), { ok: true, names: [] })
  throwsAt(() => names(['', '']), 'queue.required', '["",""]')
  throwsAt(() => names(''), 'queue.required', '""')
  throwsAt(() => names(null), 'queue.required', 'null')
})

test('queue 키 목록은 표에서 오고 show --all 의 설명과 하위 경로 판정은 옮기기 전과 같다', () => {
  assert.deepEqual([...QUEUE_KEYS], Object.keys(CONFIG_KEYS.queue))
  const before = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/config-zone-pr5-docs.json', import.meta.url)), 'utf8')) as { queue: Record<string, unknown>; knownPath: Record<string, string> }
  assert.deepEqual(Object.keys(CONFIG_KEYS.queue), Object.keys(before.queue))
  for (const key of Object.keys(before.queue)) assert.deepEqual(docOf('queue', key), before.queue[key], key)
  for (const [path, expected] of Object.entries(before.knownPath)) assert.equal(knownPath(path.split('.')), expected, path)
})

test('머지 큐 옵션(queueDefaults)은 설정에 있는 키만 옮기기 전과 같은 인자로 바꾼다', () => {
  assert.deepEqual(queueDefaults([], {}), [])
  const body = {
    required: ['a,b', 'c'], method: 'squash', docs_glob: ['docs/**', '', '*.md'], shared_paths: ['^a/', '^b/'], poll_min_sec: 5,
    require_up_to_date: true, update_docs_on_overlap: false, sweep_args: [], unit_groups: [['x', 'y']], shared_groups: { g: ['^p/', '^q/'] },
  }
  assert.deepEqual(queueDefaults([], queue(body)), [
    '--required-check', 'a,b', '--required-check', 'c', '--docs-glob', 'docs/**,,*.md', '--method', 'squash', '--shared-paths', '^a/|^b/', '--poll-min-sec', '5',
    '--require-up-to-date', '--unit-group', 'x,y', '--shared-group', 'g=^p/|^q/',
  ])
  assert.deepEqual(queueDefaults([], queue({ required: 'a,b' })), ['--required', 'a,b'])
})

test('머지 큐 옵션은 명령줄에 준 옵션의 키 값을 보지 않고, sweep_args 와 unit_groups 는 늘 본다', () => {
  // 옵션을 준 키의 틀린 값은 통과한다
  assert.deepEqual(queueDefaults(['--method', 'merge', '--shared-group', 'a=b', '--require-up-to-date'], queue({ method: 3, shared_groups: 1, require_up_to_date: 'x' })), [])
  // required 목록과 --required-check 를 함께 주면 설정의 이름을 넘기지 않지만, 목록이 틀리면 거절한다
  assert.deepEqual(queueDefaults(['--required-check', 'z'], queue({ required: ['a'] })), [])
  throwsAt(() => queueDefaults(['--required-check', 'z'], queue({ required: ['a', ''] })), 'queue.required', '["a",""]')
  throwsAt(() => queueDefaults(['--sweep-arg', 'x'], queue({ sweep_args: [''] })), 'queue.sweep_args', '[""]')
  throwsAt(() => queueDefaults(['--unit-group', 'a,b'], queue({ unit_groups: [] })), 'queue.unit_groups', '[]')
})

test('머지 큐 옵션의 틀린 값과 null 은 한 꼴 문구로 거절한다', () => {
  throwsAt(() => queueDefaults([], queue({ method: '' })), 'queue.method', '""')
  throwsAt(() => queueDefaults([], queue({ docs_glob: [] })), 'queue.docs_glob', '[]')
  throwsAt(() => queueDefaults([], queue({ poll_max_sec: 1.5 })), 'queue.poll_max_sec', '1.5')
  throwsAt(() => queueDefaults([], queue({ up_to_date_when: null })), 'queue.up_to_date_when', 'null')
  throwsAt(() => queueDefaults([], queue({ shared_groups: { 'a b': 'x' } })), 'queue.shared_groups.a b', '"x"')
  // 두 키가 함께 틀리면 옵션 표 순서의 앞 키(VALUES 의 method)를 먼저 알린다
  throwsAt(() => queueDefaults([], queue({ require_up_to_date: 1, method: 2 })), 'queue.method', '2')
})

test('최신화 판정(refreshSettings)은 queue 절이 비면 옮기기 전 기본값이고 null 을 기본값으로 보는 키를 지킨다', () => {
  const on = (body: Record<string, unknown>): Config => ({ pipeline: { refresh_slots: 1 }, queue: body })
  const empty = refreshSettings(on({}))
  assert.deepEqual([empty.upToDate, empty.when, empty.judge], [false, 'always', { sharedPaths: '', sharedGroups: [], unitPrefix: 'modules/', docsGlobs: [], groups: [] }])
  const nulls = refreshSettings(on({ require_up_to_date: null, up_to_date_when: null, unit_prefix: null, unit_groups: null }))
  assert.deepEqual([nulls.upToDate, nulls.when, nulls.judge.unitPrefix, nulls.judge.groups], [false, 'always', 'modules/', []])
  const set = refreshSettings(on({ up_to_date_when: 'overlap', require_up_to_date: true, docs_glob: ['docs/**', '*.md'], shared_paths: '^c/', unit_groups: [] }))
  assert.deepEqual([set.when, set.judge.docsGlobs, set.judge.sharedPaths, set.judge.groups], ['overlap', ['docs/**', '*.md'], '^c/', []])
  throwsAt(() => refreshSettings(on({ up_to_date_when: 'code' })), 'queue.up_to_date_when', '"code"')
  throwsAt(() => refreshSettings(on({ docs_glob: ['a', ''] })), 'queue.docs_glob', '["a",""]')
  throwsAt(() => refreshSettings(on({ shared_paths: '(' })), 'queue.shared_paths', '"("')
  throwsAt(() => refreshSettings(on({ shared_groups: null })), 'queue.shared_groups', 'null')
  // 끈 저장소는 queue 절을 읽지 않는다
  assert.equal(refreshSettings({ queue: { up_to_date_when: 'code' } }).slots, 0)
  // 검사표는 지금처럼 null 을 거절한다
  for (const key of ['require_up_to_date', 'up_to_date_when', 'unit_prefix', 'unit_groups']) assert.ok(problems(queue({ [key]: null })).some((p) => p.path === `queue.${key}`), key)
})
