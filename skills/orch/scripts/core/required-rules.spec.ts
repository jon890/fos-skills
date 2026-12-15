// 필수 체크의 SKIPPED 차단(queue.block_skipped_required)과 라벨·경로 조건의 필수 체크 규칙(queue.required_rules)을 본다(요청 141).
// 설정 꼴, 체크 판단(core/checks.ts), 머지 전 조건 표의 ci 조건(core/merge-readiness.ts)을 차례로 본다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failedChecksText, judgeChecks, requiredFor, rulesRequire } from './checks.ts'
import { ConfigError } from './config.ts'
import type { Config } from './config.ts'
import { judgeReadiness } from './merge-readiness.ts'
import type { FactValues, ReadinessPolicy, ReadinessSnapshot } from './merge-readiness.ts'
import { blockSkippedRequiredOf, requiredRulesOf } from './queue-settings.ts'

const HEAD = 'a'.repeat(40)
const queue = (body: Record<string, unknown>): Config => ({ queue: body })
const pass = (name: string) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })
const skipped = (name: string) => ({ name, status: 'COMPLETED', conclusion: 'SKIPPED' })
const running = (name: string) => ({ name, status: 'IN_PROGRESS', conclusion: null })

// fos-assistant 가 넣을 설정과 같은 꼴
const RULES = requiredRulesOf(
  queue({
    required_rules: [
      { when: { label: '검사:전체', paths: ['web/**', 'frontend/**'] }, require: ['browser-mobile-shard-1', 'browser-desktop-shard-1'] },
      { when: { label: '검사:전체', paths: 'e2e/**' }, require: 'e2e-tests' },
    ],
  }),
)

function configThrows(fn: () => unknown, path: string): void {
  assert.throws(fn, (e: unknown) => e instanceof ConfigError && e.message.startsWith(`설정 파일의 ${path} 는 `))
}

test('두 설정 칸이 없으면 SKIPPED 차단은 꺼지고 규칙은 빈 목록이다', () => {
  assert.equal(blockSkippedRequiredOf({}), false)
  assert.deepEqual(requiredRulesOf({}), [])
  assert.equal(blockSkippedRequiredOf(queue({ block_skipped_required: true })), true)
})

test('규칙 설정의 꼴이 틀리면 그 경로로 설정 오류를 낸다', () => {
  configThrows(() => blockSkippedRequiredOf(queue({ block_skipped_required: 'yes' })), 'queue.block_skipped_required')
  configThrows(() => requiredRulesOf(queue({ required_rules: {} })), 'queue.required_rules')
  configThrows(() => requiredRulesOf(queue({ required_rules: [{ when: {}, require: ['x'] }] })), 'queue.required_rules[0].when')
  configThrows(() => requiredRulesOf(queue({ required_rules: [{ when: { labels: 'a' }, require: ['x'] }] })), 'queue.required_rules[0].when.labels')
  configThrows(() => requiredRulesOf(queue({ required_rules: [{ when: { label: 'a' }, require: [] }] })), 'queue.required_rules[0].require')
  configThrows(() => requiredRulesOf(queue({ required_rules: [{ when: { paths: [] }, require: 'x' }] })), 'queue.required_rules[0].when.paths')
  configThrows(() => requiredRulesOf(queue({ required_rules: [{ when: { label: 'a' }, require: 'x', extra: 1 }] })), 'queue.required_rules[0].extra')
})

test('라벨과 경로가 모두 맞는 규칙의 체크만 필수로 더한다', () => {
  assert.deepEqual(rulesRequire(RULES, ['검사:전체'], ['web/src/app.ts', 'e2e/login.spec.ts']), ['browser-mobile-shard-1', 'browser-desktop-shard-1', 'e2e-tests'])
  assert.deepEqual(rulesRequire(RULES, ['검사:전체'], ['e2e/login.spec.ts']), ['e2e-tests'])
  // 라벨이 없으면 경로가 맞아도 더하지 않는다
  assert.deepEqual(rulesRequire(RULES, [], ['web/src/app.ts']), [])
  // 라벨이 있어도 경로가 맞지 않으면 더하지 않는다. `web/**` 는 web 폴더 밖의 이름을 잡지 않는다
  assert.deepEqual(rulesRequire(RULES, ['검사:전체'], ['docs/readme.md', 'webapp/x.ts']), [])
  // 조건 하나만 적은 규칙
  const labelOnly = requiredRulesOf(queue({ required_rules: [{ when: { label: 'e2e' }, require: 'e2e-tests' }] }))
  assert.deepEqual(rulesRequire(labelOnly, ['e2e'], null), ['e2e-tests'])
  const pathsOnly = requiredRulesOf(queue({ required_rules: [{ when: { paths: '**/*.sql' }, require: 'db-tests' }] }))
  assert.deepEqual(rulesRequire(pathsOnly, null, ['db/v1.sql']), ['db-tests'])
})

test('칸이 꺼져 있으면 SKIPPED 필수 체크는 지금처럼 통과다', () => {
  const { required, skippedFails } = requiredFor(['Tests'], [], false)
  const judged = judgeChecks([skipped('Tests')], { required, skippedFails, allowNoChecks: false })
  assert.equal(judged.state, 'passed')
  assert.deepEqual(judged.failed, [])
})

test('칸이 켜져 있으면 SKIPPED 필수 체크를 실패로 세고 실패 줄에 이름과 SKIPPED 를 적는다', () => {
  const { required, skippedFails } = requiredFor(['Tests'], [], true)
  const judged = judgeChecks([skipped('Tests'), skipped('lint')], { required, skippedFails, allowNoChecks: false })
  assert.equal(judged.state, 'failed')
  // 필수가 아닌 체크의 SKIPPED 는 그대로 통과다
  assert.deepEqual(judged.failed, ['Tests'])
  assert.equal(failedChecksText(1, judged.checks, [], 12, skippedFails), '실패한 체크 1 개: Tests(SKIPPED). 실패 로그는 orch ci log 12 로 본다')
})

test('규칙이 더한 체크는 칸이 꺼져 있어도 SKIPPED 를 막는다', () => {
  const { required, skippedFails } = requiredFor(['Tests'], ['e2e-tests'], false)
  assert.deepEqual(required, ['Tests', 'e2e-tests'])
  assert.deepEqual(skippedFails, ['e2e-tests'])
  const judged = judgeChecks([skipped('Tests'), skipped('e2e-tests')], { required, skippedFails, allowNoChecks: false })
  assert.deepEqual(judged.failed, ['e2e-tests'])
})

// 머지 전 조건 표의 ci 조건
const policy: ReadinessPolicy = { required: ['Tests'], allowFail: [], allowNoChecks: false, review: null, integrationRules: [], migrationDirs: {}, privateWords: false, requiredRules: RULES }

function ci(facts: FactValues, p: ReadinessPolicy = policy) {
  const snapshot: ReadinessSnapshot = { pr: { number: 7, head: HEAD, base: 'main', branch: 'feat/x', draft: false }, facts }
  return judgeReadiness(snapshot, p, { scope: 'full', only: ['ci'] })
}

test('머지 판정은 규칙이 있으면 라벨을 먼저 달라 하고, 라벨이 맞을 때만 바뀐 파일을 달라 한다', () => {
  const checks = { ok: true as const, value: [pass('Tests')], head: HEAD }
  assert.deepEqual(ci({ checks }).need, ['labels'])
  assert.deepEqual(ci({ checks, labels: { ok: true, value: ['검사:전체'], head: HEAD } }).need, ['integrationFiles'])
  // 라벨이 없으면 바뀐 파일을 읽지 않고 규칙의 체크를 보지 않는다
  const noLabel = ci({ checks, labels: { ok: true, value: [], head: HEAD } })
  assert.deepEqual(noLabel.need, [])
  assert.deepEqual(noLabel.reasons, [])
  // 규칙이 없으면 라벨도 읽지 않는다
  assert.deepEqual(ci({ checks }, { ...policy, requiredRules: [] }).need, [])
})

test('라벨과 경로가 맞으면 규칙의 체크가 필수가 되어 없으면 기다리고 SKIPPED 면 막는다', () => {
  const labels = { ok: true as const, value: ['검사:전체'], head: HEAD }
  const integrationFiles = { ok: true as const, value: ['e2e/login.spec.ts'] }
  const absent = ci({ checks: { ok: true, value: [pass('Tests')], head: HEAD }, labels, integrationFiles })
  assert.deepEqual(
    absent.reasons.map((r) => [r.code, r.text]),
    [['ci-pending', '체크가 아직 끝나지 않았다(진행 중 0, 나타나지 않은 필수 체크 e2e-tests)']],
  )
  const inProgress = ci({ checks: { ok: true, value: [pass('Tests'), running('e2e-tests')], head: HEAD }, labels, integrationFiles })
  assert.deepEqual(
    inProgress.reasons.map((r) => r.code),
    ['ci-pending'],
  )
  const skip = ci({ checks: { ok: true, value: [pass('Tests'), skipped('e2e-tests')], head: HEAD }, labels, integrationFiles })
  assert.deepEqual(
    skip.reasons.map((r) => [r.code, r.text]),
    [['ci-failed', '실패한 체크 1 개: e2e-tests(SKIPPED). 실패 로그는 orch ci log 7 로 본다']],
  )
  const ok = ci({ checks: { ok: true, value: [pass('Tests'), pass('e2e-tests')], head: HEAD }, labels, integrationFiles })
  assert.deepEqual(ok.reasons, [])
})

test('라벨이 있어도 경로가 맞지 않으면 규칙의 체크를 보지 않는다', () => {
  const judged = ci({
    checks: { ok: true, value: [pass('Tests'), skipped('e2e-tests')], head: HEAD },
    labels: { ok: true, value: ['검사:전체'], head: HEAD },
    integrationFiles: { ok: true, value: ['docs/readme.md'] },
  })
  assert.deepEqual(judged.reasons, [])
})

test('머지 판정은 칸을 켜면 SKIPPED 필수 체크를 막고 끄면 통과로 본다', () => {
  const checks = { ok: true as const, value: [skipped('Tests')], head: HEAD }
  const base = { ...policy, requiredRules: [] }
  assert.deepEqual(ci({ checks }, base).reasons, [])
  assert.deepEqual(
    ci({ checks }, { ...base, blockSkippedRequired: true }).reasons.map((r) => r.text),
    ['실패한 체크 1 개: Tests(SKIPPED). 실패 로그는 orch ci log 7 로 본다'],
  )
})

test('라벨을 읽은 HEAD 가 판정 대상과 다르면 head 이유 하나만 낸다', () => {
  const judged = ci({ checks: { ok: true, value: [pass('Tests')], head: HEAD }, labels: { ok: true, value: [], head: 'b'.repeat(40) } })
  assert.deepEqual(
    judged.reasons.map((r) => r.kind),
    ['head'],
  )
})

test('라벨을 읽지 못하면 조회 실패로 막는다', () => {
  const judged = ci({ checks: { ok: true, value: [pass('Tests')], head: HEAD }, labels: { ok: false, error: 'PR 라벨 조회 실패' } })
  assert.deepEqual(
    judged.reasons.map((r) => [r.kind, r.text]),
    [['lookup', 'PR 라벨 조회 실패']],
  )
})

test('규칙이 더한 필수 체크는 실패 허용 목록에 있어도 실패와 SKIPPED 를 막는다', () => {
  const labels = { ok: true as const, value: ['검사:전체'], head: HEAD }
  const integrationFiles = { ok: true as const, value: ['e2e/login.spec.ts'] }
  const allowing = { ...policy, allowFail: ['e2e-tests'] }
  const failed = ci({ checks: { ok: true, value: [pass('Tests'), { name: 'e2e-tests', status: 'COMPLETED', conclusion: 'FAILURE' }], head: HEAD }, labels, integrationFiles }, allowing)
  assert.deepEqual(
    failed.reasons.map((r) => r.code),
    ['ci-failed'],
  )
  const skip = ci({ checks: { ok: true, value: [pass('Tests'), skipped('e2e-tests')], head: HEAD }, labels, integrationFiles }, allowing)
  assert.deepEqual(
    skip.reasons.map((r) => r.code),
    ['ci-failed'],
  )
  // 라벨이 없으면 규칙의 체크가 아니라서 허용 목록대로 실패를 허용한다
  const noLabel = ci(
    { checks: { ok: true, value: [pass('Tests'), { name: 'e2e-tests', status: 'COMPLETED', conclusion: 'FAILURE' }], head: HEAD }, labels: { ok: true, value: [], head: HEAD } },
    allowing,
  )
  assert.deepEqual(noLabel.reasons, [])
})
