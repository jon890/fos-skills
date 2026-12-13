// 설정 검사표(core/config-schema.ts)의 키별 설명과 기본값이 빠짐없고, 값 기본값이 그 키를 읽는 쪽의 기본값과 같은지 본다.
// core 밖(lib, 명령)이 읽는 키는 검사표가 상수를 import 하지 못해 값을 직접 적는다. 그 값이 어긋나지 않게 읽는 쪽과 대조한다.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { activeKeys, docOf, KEYS, problems } from '../scripts/core/config-schema.ts'
import { CONFIG_KEYS } from '../scripts/core/config-keys.ts'
import type { DefaultInfo } from '../scripts/core/config-schema.ts'
import { allowNoChecksOf, SECTIONS } from '../scripts/core/config.ts'
import { autoAdvanceOf } from '../scripts/core/auto-advance.ts'
import { refreshSettings } from '../scripts/core/refresh.ts'
import { EVENTS } from '../scripts/lib/events.ts'
import { movementSettings } from '../scripts/lib/movement.ts'
import { DEFAULT_DIGEST_SEC } from '../scripts/lib/notice-digest.ts'
import { QUEUE_DAYS } from '../scripts/lib/queue-logs.ts'
import { DEFAULT_STALL_ERROR_RETRIES } from '../scripts/lib/stall-retry.ts'
import { DEFAULT_REQUEST_ACK_SEC } from '../scripts/loop/steps/context.ts'
import { parseArgs } from '../scripts/queue/steps/options.ts'

const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const valueOf = (section: (typeof SECTIONS)[number], key: string): unknown => {
  const info = docOf(section, key)?.default as DefaultInfo
  assert.equal(info.kind, 'value', `${section}.${key} 의 기본값이 값이 아니다`)
  return (info as { value: unknown }).value
}

test('모든 키에 설명과 기본값이 있고, 하위 키 설명은 아는 하위 키만 쓴다', () => {
  for (const section of SECTIONS) {
    for (const [key, check] of Object.entries(KEYS[section])) {
      const path = `${section}.${key}`
      assert.ok(check.doc.text.trim(), `${path} 의 설명이 비었다`)
      assert.ok(['value', 'none', 'computed'].includes(check.doc.default.kind), path)
      if (check.doc.default.kind !== 'value') assert.ok(check.doc.default.note.trim(), `${path} 의 기본값 설명이 비었다`)
      if (check.doc.fields && check.kind === 'core') {
        assert.ok(Array.isArray(check.names), `${path} 는 하위 키 목록이 있어야 하위 키를 설명한다`)
        for (const field of Object.keys(check.doc.fields)) assert.ok((check.names as readonly string[]).includes(field), `${path}.${field} 는 아는 하위 키가 아니다`)
      }
    }
  }
})

test('옛 설정은 활성 키 목록과 참고 파일에서 빠진다', () => {
  const active = new Set(activeKeys().map(({ section, key }) => `${section}.${key}`))
  for (const legacy of ['queue.skipped_is_missing', 'pipeline.ready_slots', 'pipeline.enabled', 'routing.usage_boost', 'heavy.slots']) assert.ok(!active.has(legacy), legacy)
  for (const kept of ['queue.method', 'board.steps', 'heavy.weights', 'pipeline.tick_sec']) assert.ok(active.has(kept), kept)
})

test('머지 큐 키의 기본값은 머지 큐 인자의 기본값과 같다', () => {
  // PR 번호 하나만 준다. 옵션을 주지 않은 머지 큐의 값이 기본값이다
  const o = parseArgs(['77'])
  assert.equal(valueOf('queue', 'method'), o.method)
  assert.equal(valueOf('queue', 'verify_merged_when'), o.verifyWhen)
  assert.equal(valueOf('queue', 'up_to_date_when'), o.upToDateWhen)
  assert.equal(valueOf('queue', 'unit_prefix'), o.unitPrefix)
  assert.equal(valueOf('queue', 'poll_min_sec'), Number(o.pollMinSec))
  assert.equal(valueOf('queue', 'poll_max_sec'), Number(o.pollMaxSec))
  assert.equal(valueOf('queue', 'require_up_to_date'), o.upToDate)
  assert.equal(valueOf('queue', 'update_docs_on_overlap'), o.updateDocs)
  assert.equal(o.ciExpectedSec, '')
  assert.equal(docOf('queue', 'ci_expected_sec')?.default.kind, 'none')
})

test('상주 루프와 lib 가 읽는 키의 기본값은 읽는 쪽 상수와 같다', () => {
  assert.equal(valueOf('pipeline', 'digest_sec'), DEFAULT_DIGEST_SEC)
  assert.equal(valueOf('pipeline', 'request_ack_sec'), DEFAULT_REQUEST_ACK_SEC)
  assert.equal(valueOf('pipeline', 'stall_error_retries'), DEFAULT_STALL_ERROR_RETRIES)
  assert.equal(valueOf('cleanup', 'queue_days'), QUEUE_DAYS)
  assert.equal(valueOf('pipeline', 'refresh_slots'), refreshSettings({}).slots)
  const repo = mkdtempSync(join(tmpdir(), 'config-defaults-'))
  try {
    assert.equal(valueOf('pipeline', 'idle_exited'), movementSettings(repo).exited)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('핸들러 시간 제한의 계산 설명은 이벤트 표의 긴 제한 목록과 같다', () => {
  const long = Object.entries(EVENTS).filter(([, spec]) => spec.timeoutSec === 1800).map(([name]) => name)
  const short = new Set(Object.values(EVENTS).map((spec) => spec.timeoutSec).filter((sec) => sec !== 1800))
  assert.deepEqual([...short], [120])
  const note = (docOf('hooks', 'timeouts')?.default as { note: string }).note
  assert.match(note, /120초/)
  for (const name of long) assert.ok(note.includes(name), name)
  assert.equal([...note.matchAll(/[a-z]+-[a-z]+/g)].length, long.length)
})

test('명령 스크립트가 인라인으로 읽는 기본값은 검사표와 같다', () => {
  const finish = source('../scripts/queue/finish-pr.ts')
  for (const [key, option] of [['merge_timeout', 'merge-timeout'], ['deploy_timeout', 'deploy-timeout'], ['poll_interval', 'poll-interval'], ['worker_done_timeout', 'worker-done-timeout']]) {
    assert.ok(finish.includes(`num('${option}', ${valueOf('finish', key)})`), key)
  }
  const cleanup = source('../scripts/cleanup/handoff-cleanup.ts')
  assert.ok(cleanup.includes(`num('folder-days', ${valueOf('cleanup', 'folder_days')})`))
  assert.ok(cleanup.includes(`num('data-days', ${valueOf('cleanup', 'data_days')})`))
  assert.ok(cleanup.includes(`?? '${valueOf('cleanup', 'data_ext')}'`))
  const lifecycle = source('../scripts/loop/lifecycle.ts')
  assert.match(lifecycle, /plugin\.auto_update === false\) return/)
  assert.equal(valueOf('plugin', 'auto_update'), true)
})

test('null 을 받는 활성 키는 명시한 null 의 뜻을 적는다', () => {
  for (const { section, key } of activeKeys()) {
    const check = KEYS[section][key]
    // 키 정의 표에서 만든 항목은 core 종류도 표의 꼴로 null 을 판정한다. 나머지 core 판정은 짝 키가 필요해 따로 보지 않는다
    if (check.kind !== 'zod' && !Object.hasOwn(CONFIG_KEYS, section)) continue
    const accepts = !problems({ [section]: { [key]: null } }).some((problem) => problem.path.startsWith(`${section}.${key}`) && problem.kind !== 'pair')
    assert.equal(Boolean(check.doc.nullNote), accepts, `${section}.${key}: null 을 ${accepts ? '받는데 뜻이 없다' : '받지 않는데 뜻이 있다'}`)
  }
})

test('core 판정이 읽는 참거짓 키의 기본값은 빈 설정에서 판정이 내는 값과 같다', () => {
  assert.equal(valueOf('queue', 'allow_no_checks'), allowNoChecksOf({}))
  assert.equal(valueOf('board', 'auto_advance'), autoAdvanceOf({}))
})

test('옮긴 절의 검사표 키는 키 정의 표의 키와 같은 집합, 같은 순서다', () => {
  for (const [section, table] of Object.entries(CONFIG_KEYS)) {
    assert.deepEqual(Object.keys(KEYS[section as (typeof SECTIONS)[number]]), Object.keys(table), section)
  }
})
