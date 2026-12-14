// spec-lint 의 「새 명령」 판정(newCommandGaps)을 함수로 직접 본다. 프로세스를 띄우지 않는다.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { COMMAND_TABLE, newCommandGaps } from './spec-lint.ts'

const ENTRY = 'skills/orch/scripts/pr/'

describe('새 orch 명령을 더하는 지시서의 담당 경로', () => {
  test('명령 표에 없는 동작을 적고 담당에 명령 표와 진입 폴더가 없으면 둘 다 알린다', () => {
    const lines = ['# 리뷰 회신 명령', '', '## 할 일', '', '1. `orch pr resolve` 를 더한다']
    assert.deepEqual(newCommandGaps(lines, ['skills/review-fix/']), [{ no: 5, form: 'orch pr resolve', missing: [COMMAND_TABLE, ENTRY] }])
  })

  test('담당이 명령 표와 그 묶음 폴더를 덮으면 알리지 않는다', () => {
    const lines = ['1. orch pr resolve 를 더한다']
    assert.deepEqual(newCommandGaps(lines, [COMMAND_TABLE, 'skills/orch/scripts/pr/']), [])
    assert.deepEqual(newCommandGaps(lines, ['skills/orch/scripts/**']), [])
  })

  test('진입 폴더만 빠지면 그 폴더만 알린다', () => {
    assert.deepEqual(newCommandGaps(['`orch pr resolve`'], [COMMAND_TABLE]), [{ no: 1, form: 'orch pr resolve', missing: [ENTRY] }])
  })

  test('없는 묶음의 명령은 그 묶음 이름의 폴더를 진입 폴더로 알린다', () => {
    assert.deepEqual(newCommandGaps(['`orch gizmo run` 을 만든다'], [COMMAND_TABLE]), [{ no: 1, form: 'orch gizmo run', missing: ['skills/orch/scripts/gizmo/'] }])
  })

  test('명령 표에 있는 명령과 두 낱말 동작은 새 명령이 아니다', () => {
    const lines = ['`orch pr reply --pr 1` 로 회신한다', '`orch config get queue.auto_review` 를 본다', '`orch paths tmp` 를 한 번 부른다']
    assert.deepEqual(newCommandGaps(lines, []), [])
  })

  test('코드 블록, 예외 줄, 담당 줄, 경로 일부의 orch 는 보지 않는다', () => {
    const lines = ['```sh', 'orch gizmo run', '```', '예외: orch gizmo run', '담당: `orch gizmo run`', '`.orch gizmo run` 과 `fos-orch gizmo run`']
    assert.deepEqual(newCommandGaps(lines, []), [])
  })

  test('같은 새 명령은 처음 나온 줄에 한 번만 알린다', () => {
    const found = newCommandGaps(['orch pr resolve 를 더한다', 'orch pr resolve 의 출력'], [])
    assert.equal(found.length, 1)
    assert.equal(found[0].no, 1)
  })
})
