// finish 절을 키 정의 표로 옮긴 뒤에도 읽는 곳이 옮기기 전과 같은 기본값, 받는 값, 거절을 내는지 본다.
// 기본값은 옮기기 전 코드(queue/finish-pr.ts 의 num 기본값)를 글자로 고정한다. 표의 값과 비교하면 같은 출처라 표가 틀려도 통과하기 때문이다.
// 명령줄 끝까지 도는 확인(글자 "30" 시간 키, 틀린 시간 키의 종료 코드 2)은 config-schema-readers.spec.ts 가 finish-pr 를 돌려 본다.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CONFIG_KEYS } from '../scripts/core/config-keys.ts'
import { rawSection } from '../scripts/core/config-zone.ts'
import { docOf, knownPath, problems } from '../scripts/core/config-schema.ts'
import { ConfigError } from '../scripts/core/config.ts'
import type { Config } from '../scripts/core/config.ts'
import { FINISH_KEYS, FINISH_OPTIONS } from '../scripts/core/finish-options.ts'
import { boardSettingsFromConfig } from '../scripts/core/milestones.ts'
import { finishSettings } from '../scripts/queue/finish-pr.ts'

// 설정 오류의 한 꼴(설정 파일의 <경로> 는 <이유>: <값>)
function throwsAt(fn: () => unknown, path: string, value: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof ConfigError, String(e))
    assert.ok(e.message.startsWith(`설정 파일의 ${path} 는 `) && e.message.endsWith(`: ${value}`), e.message)
    return true
  })
}

const finish = (body: Record<string, unknown>): Config => ({ finish: body })

test('빈 설정에서 finish-pr 가 쓰는 값은 옮기기 전과 같은 기본값이다', () => {
  const s = finishSettings({})
  assert.deepEqual([s.merge_timeout, s.deploy_timeout, s.poll_interval, s.worker_done_timeout], [180, 120, 60, 10])
  assert.deepEqual([s.sweep_arg, s.complete, s.intermediate], [[], false, false])
  for (const key of ['repo', 'gh_host', 'run', 'base_branch', 'specs_dir', 'deploy_workflow', 'deploy_branch', 'task_pattern', 'spec_task_pattern', 'board', 'board_id', 'pid_file'] as const) {
    assert.equal(s[key], undefined, key)
  }
  // show --all 의 value 기본값도 finish-pr 가 쓰는 값과 같다
  for (const [key, def] of Object.entries(CONFIG_KEYS.finish)) {
    if (def.default.kind !== 'value') continue
    assert.deepEqual(def.default.value, s[key as keyof typeof s], key)
  }
})

test('finish-pr 는 지금 받던 값을 같은 값으로 읽는다', () => {
  const s = finishSettings(finish({ merge_timeout: '30', deploy_timeout: -5, poll_interval: 0, worker_done_timeout: null, task_pattern: '#(\\d+)', spec_task_pattern: '', run: null, sweep_arg: ['', '--x'] }))
  assert.deepEqual([s.merge_timeout, s.deploy_timeout, s.poll_interval, s.worker_done_timeout], [30, -5, 0, 10])
  assert.equal(s.task_pattern?.source, '#(\\d+)')
  assert.equal(s.spec_task_pattern, undefined)
  assert.equal(s.run, undefined)
  assert.deepEqual(s.sweep_arg, ['', '--x'])
  // 읽는 쪽은 null 을 생략으로 보지만 검사표는 거절하던 두 키
  assert.equal(finishSettings(finish({ specs_dir: null, board: null })).specs_dir, undefined)
  for (const key of ['specs_dir', 'board']) assert.ok(problems(finish({ [key]: null })).length > 0, key)
})

test('finish-pr 의 틀린 설정 값은 한 꼴 문구로 거절한다', () => {
  throwsAt(() => finishSettings(finish({ merge_timeout: 'abc' })), 'finish.merge_timeout', '"abc"')
  throwsAt(() => finishSettings(finish({ poll_interval: ' ' })), 'finish.poll_interval', '" "')
  throwsAt(() => finishSettings(finish({ task_pattern: '(' })), 'finish.task_pattern', '"("')
  throwsAt(() => finishSettings(finish({ spec_task_pattern: '\\d+' })), 'finish.spec_task_pattern', '"\\\\d+"')
  throwsAt(() => finishSettings(finish({ sweep_arg: null })), 'finish.sweep_arg', 'null')
  throwsAt(() => finishSettings(finish({ sweep_arg: ['a', 1] })), 'finish.sweep_arg', '["a",1]')
  throwsAt(() => finishSettings(finish({ complete: null })), 'finish.complete', 'null')
  throwsAt(() => finishSettings(finish({ run: 3 })), 'finish.run', '3')
  throwsAt(() => finishSettings(finish({ zz: 1 })), 'finish.zz', '1')
})

test('명령줄 값이 있는 키는 지금처럼 설정의 틀린 값을 보지 않고, 합치는 키는 늘 읽는다', () => {
  const broken = finish({ merge_timeout: 'abc', task_pattern: '(', run: 3, specs_dir: 4 })
  const s = finishSettings(broken, new Set(['merge_timeout', 'task_pattern', 'run', 'specs_dir']))
  assert.equal(s.poll_interval, 60)
  assert.throws(() => finishSettings(finish({ complete: 'yes' }), new Set(['complete'])), ConfigError)
  assert.throws(() => finishSettings(finish({ sweep_arg: 'x' }), new Set(['sweep_arg'])), ConfigError)
})

test('모르는 키만 보는 너그러운 읽기는 값이 틀려도 오류를 내지 않는다', () => {
  // orch-status, stalled-workers, followups, board-sync, prTaskRef, orch-request, lib/context 가 쓰는 읽기다
  assert.deepEqual(rawSection(finish({ run: 3, deploy_workflow: 1 }), 'finish'), { run: 3, deploy_workflow: 1 })
  assert.deepEqual(rawSection({}, 'finish'), {})
  throwsAt(() => rawSection(finish({ zz: 1 }), 'finish'), 'finish.zz', '1')
  assert.deepEqual(boardSettingsFromConfig(finish({ deploy_workflow: 1, deploy_branch: 'main' })).deploy, null)
  assert.deepEqual(boardSettingsFromConfig(finish({ deploy_workflow: 'cd.yml', deploy_branch: 'main' })).deploy, { workflow: 'cd.yml', branch: 'main' })
})

test('설정 키 목록은 표에서 오고 finish-pr 옵션 이름과 짝이 맞는다', () => {
  // 옵션 표는 키 정의 표에서 만들지 않는다(코디네이터 결정 2026-12-14). 옵션 이름의 하이픈을 밑줄로 바꾸고 config, help 를 뺀 것에 옛 키 board_bin 을 더하면 표의 키다
  const fromOptions = Object.keys(FINISH_OPTIONS).filter((name) => name !== 'config' && name !== 'help').map((name) => name.replaceAll('-', '_'))
  assert.deepEqual(new Set([...fromOptions, 'board_bin']), new Set(FINISH_KEYS))
  assert.deepEqual([...FINISH_KEYS], Object.keys(CONFIG_KEYS.finish))
})

test('show --all 의 finish 설명과 기본값은 옮기기 전 글자 그대로이고 하위 경로 판정도 같다', () => {
  const before = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/config-zone-pr4-docs.json', import.meta.url)), 'utf8')) as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(CONFIG_KEYS.finish), Object.keys(before.finish))
  for (const key of Object.keys(before.finish)) assert.deepEqual(docOf('finish', key), before.finish[key], key)
  assert.equal(knownPath(['finish', 'run']), 'known')
  assert.equal(knownPath(['finish', 'board_bin']), 'known')
  assert.equal(knownPath(['finish', 'sweep_arg', '0']), 'unknown')
})
