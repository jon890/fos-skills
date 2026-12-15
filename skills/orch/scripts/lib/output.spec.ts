// lib/output.ts 의 짧은 출력 판정과 줄 규칙을 본다. 프로세스를 띄우지 않는다.
// 신호(ORCH_OUTPUT)는 lib/bundle.ts 가 import 할 때 읽으므로, 테스트는 환경에 신호를 두고 takeEntrySignals 로 다시 읽힌 뒤 부른다.
// short() 가 기본으로 보는 process.argv 도 호출 동안만 바꾼다.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { takeEntrySignals } from './bundle.ts'
import * as o from './output.ts'

// signal 은 ORCH_OUTPUT 값(undefined 면 신호 없음), args 는 스크립트 뒤 인자(process.argv.slice(2))다. 끝나면 신호와 argv 를 되돌린다
function withSignal<T>(signal: string | undefined, args: string[], action: () => T): T {
  const savedArgv = process.argv
  const savedOutput = process.env.ORCH_OUTPUT
  if (signal === undefined) delete process.env.ORCH_OUTPUT
  else process.env.ORCH_OUTPUT = signal
  takeEntrySignals()
  process.argv = [savedArgv[0], 'script.ts', ...args]
  try {
    return action()
  } finally {
    process.argv = savedArgv
    if (savedOutput === undefined) delete process.env.ORCH_OUTPUT
    else process.env.ORCH_OUTPUT = savedOutput
    takeEntrySignals()
  }
}

// emit 이 쓴 글을 모은다
function emitted(signal: string | undefined, text: string, rules: o.Rule[] = [], fix?: boolean): string {
  let out = ''
  withSignal(signal, [], () => o.emit(text, rules, { fix, write: (s) => (out += s) }))
  return out
}

const RULES: o.Rule[] = [
  [/^옮김 (\S+)$/, (m) => `MOVED ${m[1]}`],
  [/^버림$/, () => null],
]

describe('emit', () => {
  test('짧은 출력이면 규칙 결과와 판정 줄만 내고 설명 줄은 버린다', () => {
    assert.equal(emitted('short', '옮김 a.md\nLOOP-ALIVE 1 run=r\n안내: 설명이다\n버림', RULES), 'MOVED a.md\nLOOP-ALIVE 1 run=r\n')
  })

  test('신호가 없으면 받은 글을 그대로 낸다', () => {
    assert.equal(emitted(undefined, '옮김 a.md\n안내: 설명이다', RULES), '옮김 a.md\n안내: 설명이다\n')
  })

  test('fix 를 켜면 남긴 판정 줄 바로 뒤의 고칠 줄만 남기고 안내 줄과 버린 줄 뒤의 들여쓰기는 버린다', () => {
    const text = 'LOOP-STALE /r 1 4.0\n  안내: 설명\n  orch loop start\n설명 줄\n  orch 다른 명령\nCLI-MISSING /x\n  고칠 명령: orch doctor install-cli'
    assert.equal(emitted('short', text, [], true), 'LOOP-STALE /r 1 4.0\n  orch loop start\nCLI-MISSING /x\n  고칠 명령: orch doctor install-cli\n')
  })

  test('fix 가 없으면 들여 쓴 줄은 판정 줄 뒤여도 버린다', () => {
    assert.equal(emitted('short', 'FINISH-MISSING #1 b\n  worktree 를 지울 것 b'), 'FINISH-MISSING #1 b\n')
  })

  test('남길 줄이 없으면 아무것도 쓰지 않는다', () => {
    assert.equal(emitted('short', '설명뿐이다'), '')
  })
})

describe('short 와 신호', () => {
  test('--json, --help, -h 를 첫 -- 앞에 주면 짧은 출력이 아니다', () => {
    for (const flag of ['--json', '--help', '-h']) {
      assert.equal(
        withSignal('short', [flag], () => o.short()),
        false,
        flag,
      )
    }
    assert.equal(
      withSignal('short', ['--', '--json'], () => o.short()),
      true,
    )
    assert.equal(
      withSignal(undefined, [], () => o.short()),
      false,
    )
  })

  test('import 한 뒤 환경에서 ORCH_OUTPUT 을 지우고 shortEnv 는 짧을 때만 신호를 낸다', () => {
    const seen = () => [process.env.ORCH_OUTPUT ?? null, o.shortEnv()]
    assert.deepEqual(withSignal('short', [], seen), [null, { ORCH_OUTPUT: 'short' }])
    assert.deepEqual(withSignal(undefined, [], seen), [null, {}])
    assert.deepEqual(withSignal('short', ['--json'], seen), [null, {}])
  })

  test('판정 줄은 대문자 낱말로 시작하는 줄이다', () => {
    const lines = ['LAST_DELIVERY d', 'QUEUE-DONE', 'answer: x', '#12 CONFLICTING', 'LOOP-ALIVE', 'Ok 1']
    assert.deepEqual(
      lines.map((l) => o.isVerdict(l)),
      [true, true, false, false, true, false],
    )
  })

  test('oneLine 은 줄바꿈을 공백 하나로 바꾸고 글자 수로 자른다', () => {
    assert.equal(o.oneLine('가나\n  다라\r\n마', 4), '가나 다')
  })
})
