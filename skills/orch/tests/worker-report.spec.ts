// worker-report.ts 를 가짜 Orca 로 본다. 보고 종류와 메일 전달 확인을 다룬다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../scripts/worker/worker-report.ts', import.meta.url))
const SHA = 'b'.repeat(40)
// send 는 인자를 한 줄로 기록하고 FAKE_SEND_OUT 을 낸다
const FAKE_ORCA = `#!/usr/bin/env bash
for a in "$@"; do printf '[%s]' "$a" >> "$FAKE_LOG"; done; echo >> "$FAKE_LOG"
echo "$FAKE_SEND_OUT"; exit "\${FAKE_SEND_RC:-0}"
`
const PASSIVE = '{"ok":true,"result":{"recordedOnTask":"task_1","dispatchId":"ctx_1","next":"Recorded as passive progress note on task task_1; NOT delivered as mail and did not wake your coordinator."}}'

let tmp: string
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'worker-report-')))
  writeFileSync(join(tmp, 'orca'), FAKE_ORCA)
  chmodSync(join(tmp, 'orca'), 0o755)
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function invoke(args: string[], out = '{"ok":true,"result":{"message":{"id":"msg_r"}}}', rc = 0) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`, ORCA: join(tmp, 'orca'), FAKE_LOG: join(tmp, 'log'), FAKE_SEND_OUT: out, FAKE_SEND_RC: String(rc), ORCH_OUTPUT: 'short' },
  })
  let log = ''
  try { log = readFileSync(join(tmp, 'log'), 'utf8') } catch { /* 부르지 않았다 */ }
  return { ...result, log }
}

function report(args: string[], out = '{"ok":true,"result":{"message":{"id":"msg_r"}}}', rc = 0) {
  return invoke(['--from', 'term_w', '--task-id', 'task_1', '--dispatch-id', 'ctx_1', ...args], out, rc)
}

describe('worker-report', () => {
  test('--ready 는 준비됨 줄을 merge_ready 로 보내고 메시지 ID 를 낸다', () => {
    const r = report(['--ready', '42', '--head', SHA])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^REPORTED msg_r/)
    assert.match(r.log, /\[--type\]\[merge_ready\]/)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${SHA}\\]`))
    assert.match(r.log, /\[--task-id\]\[task_1\]\[--dispatch-id\]\[ctx_1\]/)
  })

  test('--body 는 둘째 줄부터 붙고 제목은 첫 줄이다', () => {
    const r = report(['--ready', '42', '--head', SHA, '--body', 'HOLD: 리뷰 대기'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, new RegExp(`\\[--subject\\]\\[준비됨 #42, head ${SHA}\\]`))
    assert.match(r.log, /HOLD: 리뷰 대기\]/)
  })

  test('진행 메모로만 남은 응답은 PASSIVE 와 4 다', () => {
    const r = report(['--body', '검증 요청: #42'], PASSIVE)
    assert.match(r.log, /\[--type\]\[question\]/)
    assert.equal(r.status, 4)
    assert.match(r.stdout, /^PASSIVE/)
  })

  test('메시지 ID 가 없으면 메일로 갔는지 몰라 4 다', () => {
    const r = report(['--body', '검증 요청'], '{"ok":true,"result":{}}')
    assert.equal(r.status, 4)
  })

  test('send 실패는 2 다', () => {
    assert.equal(report(['--body', 'x'], '{"ok":false}', 1).status, 2)
  })

  test('잘못된 PR 번호와 SHA, 빈 본문은 보내지 않고 2 다', () => {
    for (const args of [['--ready', 'abc', '--head', SHA], ['--ready', '1', '--head', 'abc'], [], ['--head', SHA, '--body', 'x']]) {
      const r = report(args)
      assert.equal(r.status, 2, args.join(' '))
      assert.equal(r.log, '')
    }
  })

  test('빠진 필수 인자를 한 번에 모두 알리고 2 로 끝난다', () => {
    const all = invoke([])
    assert.equal(all.status, 2)
    assert.equal(all.log, '')
    assert.equal((all.stderr.match(/사용법:/g) ?? []).length, 1)
    assert.match(all.stderr, /worker-report: --from, --task-id, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)

    const two = invoke(['--task-id', 'task_1', '--body', 'x'])
    assert.equal(two.status, 2)
    assert.equal(two.log, '')
    assert.match(two.stderr, /worker-report: --from, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)

    for (const [name, args] of [
      ['--from', ['--task-id', 'task_1', '--dispatch-id', 'ctx_1', '--body', 'x']],
      ['--task-id', ['--from', 'term_w', '--dispatch-id', 'ctx_1', '--body', 'x']],
      ['--dispatch-id', ['--from', 'term_w', '--task-id', 'task_1', '--body', 'x']],
    ] as const) {
      const one = invoke([...args])
      assert.equal(one.status, 2, name)
      assert.equal(one.log, '', name)
      const line = one.stderr.split('\n').find((row) => row.startsWith('worker-report:')) ?? ''
      assert.equal(line, `worker-report: ${name} 가 필요하다. dispatch 머리말의 값을 쓴다`)
    }
  })
})
