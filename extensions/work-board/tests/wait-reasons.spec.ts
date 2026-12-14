// 단계 줄과 대기 사유(hooks/wait-reasons.js)를 본다. 보드 창(register.js)에서 옮긴 함수가 같은 값을 내는지와,
// 세션 마무리가 쓰는 외부 대기 고르기를 본다.
//
// 실행: node --test extensions/work-board/tests/wait-reasons.spec.ts

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as board from '../hooks/register.js'
import { externalWaitReasons, openPrRowTexts, parseStep, stepBody, stepProgress, stepRows, waitReasons } from '../hooks/wait-reasons.js'

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, number: 1, name: '구현', requirements: [], after: [], status: '작업 중', prs: [{ repo: '', number: 7 }], ...extra })

describe('옮긴 단계 줄 함수', () => {
  test('보드 창은 옮긴 함수를 그대로 다시 내보낸다', () => {
    assert.equal(board.stepRows, stepRows)
    assert.equal(board.waitReasons, waitReasons)
    assert.equal(board.openPrRowTexts, openPrRowTexts)
    assert.equal(board.parseStep, parseStep)
    assert.equal(board.stepBody, stepBody)
    assert.equal(board.stepProgress, stepProgress)
  })

  test('대기 사유는 끝나지 않은 단계와 기다림을 적은 참고 줄, 끝나지 않은 PR 줄이고 사건 꼬리표와 앞 표시는 뗀다', () => {
    const item = {
      details: [
        { text: '1. 구현', done: true },
        { text: '2. 머지 (#310 merge)', done: false },
        { text: '참고: 메모', done: false },
        { text: '기획 답 대기', done: false },
      ],
      'pr-rows': [row('r1', { wait: '리뷰' }), row('r2', { prs: [{ repo: '', number: 8, merged: true }] })],
    }
    assert.deepEqual(waitReasons(item), ['2. 머지', '기획 답 대기', 'PR1 구현 #7 · 작업 중 · 기다림: 리뷰'])
    assert.equal(stepRows(item)[1].state, 'now')
    assert.equal('raw' in stepRows(item)[1], false)
  })

  test('옛 문자열 줄의 완료 표시를 읽고 진행률을 센다', () => {
    assert.equal(stepProgress(['✓ 1. 하나', '[ ] 2. 둘', '메모']), '1/2')
    assert.deepEqual(parseStep('[x] 3. 셋'), { number: 3, done: true })
    assert.equal(stepBody('▶ 4. 넷'), '4. 넷')
  })
})

describe('외부 대기 고르기', () => {
  test('배포 사건 꼬리표나 사건 표시가 붙은 끝나지 않은 단계는 외부 대기다', () => {
    const item = {
      details: [
        { text: '1. real 반영 (#1455 deploy)', done: false },
        { text: '2. [release] 릴리스 확인', done: false },
        { text: '3. 끝난 배포 (#1400 deploy)', done: true },
        { text: '4. 머지 (#1455 merge)', done: false },
      ],
    }
    assert.deepEqual(externalWaitReasons(item), ['1. real 반영', '2. [release] 릴리스 확인'])
  })

  test('[wait] 단계는 조건이, 조건이 없으면 본문이 외부 답이나 회신을 가리킬 때만 외부 대기다', () => {
    const item = {
      details: [
        { text: '1. [wait: 기획 회신] 정책', done: false },
        { text: '2. [wait] 고객사 답', done: false },
        { text: '3. [wait: 2026-11-10 19:00] 회차', done: false },
        { text: '4. [wait: PR #12 머지] 다음', done: false },
        { text: '5. [wait: 사용자] 결정', done: false },
      ],
    }
    assert.deepEqual(externalWaitReasons(item), ['1. [wait: 기획 회신] 정책', '2. [wait] 고객사 답'])
  })

  test('표시 없는 옛 줄은 기다림 낱말과 외부 낱말이 함께 있을 때만, 큐와 체크 대기는 빼고 고른다', () => {
    const item = {
      next: [
        { text: '외부 회신 기다림', done: false },
        { text: '체크 대기', done: false },
        { text: 'CI 회신 대기', done: false },
        { text: '2. 배포 뒤 확인', done: false },
      ],
    }
    assert.deepEqual(externalWaitReasons(item), ['외부 회신 기다림'])
  })

  test('PR 줄은 기다림 칸이 외부 회신을 가리킬 때만 고르고 머지된 줄과 큐 대기는 뺀다', () => {
    const item = {
      'pr-rows': [row('r1', { 'wait-note': '고객사 회신' }), row('r2', { number: 2, wait: '머지 큐' }), row('r3', { number: 3, 'wait-note': '외부 답', prs: [{ repo: '', number: 9, merged: true }] })],
    }
    assert.deepEqual(externalWaitReasons(item), ['PR1 구현 #7 · 작업 중 · 기다림: 고객사 회신'])
  })
})
