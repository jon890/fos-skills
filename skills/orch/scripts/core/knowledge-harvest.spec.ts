// 지식 후보 절의 순수 함수(core/knowledge-harvest.ts)를 본다. 파일을 열지 않는다.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { type Candidate, factLine, parse, render } from './knowledge.ts'
import { chosenLine, closingSection, isKnowledgeDelivery, knowledgeDeliveryId, parseFactLine, SOURCE_EXAMPLE, todayCandidates, withSection, workerCandidateLines } from './knowledge-harvest.ts'

type F = { date: string; fact: string; source?: string; from: string }

function cand(id: string, topic: string, status: string, facts: F[]): Candidate {
  const text = render(
    { 종류: '새 사실', 층: 'team', 주제: topic, 상태: status, '적은 날': facts[0]?.date ?? '2026-12-01' },
    facts.map((f) => ({ ...f, source: f.source ?? '' })),
  )
  const found = parse(text, id)
  assert.ok(found)
  return found
}

describe('사실 줄 읽기', () => {
  test('factLine 으로 만든 줄을 다시 읽으면 같은 값이다', () => {
    const fact = { date: '2026-12-14', fact: '배포는 화요일에 한다', source: '실측 2026-12-14 배포 기록', from: 'worker wt-a' }
    assert.deepEqual(parseFactLine(factLine(fact)), fact)
  })

  test('출처가 없음인 줄은 출처를 빈 값으로 읽는다', () => {
    assert.deepEqual(parseFactLine(factLine({ date: '2026-12-14', fact: '사실', source: '', from: '코디네이터' }))?.source, '')
  })

  test('꼴이 다른 줄은 null 이다', () => {
    assert.equal(parseFactLine('- 2026-12-14 구분자 없는 사실'), null)
    assert.equal(parseFactLine('  - 메모: 글'), null)
    assert.equal(parseFactLine('- 날짜없음 사실 | 출처: 없음 | 적은 곳: 코디네이터'), null)
  })
})

describe('worker 후보 고르기', () => {
  const span = [{ worktree: 'wt-a', from: '2026-12-10', to: '2026-12-12' }]

  test('같은 워크트리 이름의 후보가 기간 안과 밖에 하나씩 있으면 기간 안 것만 고른다', () => {
    const inside = cand('2026-12-11-aaaaaaaa', '안쪽', '후보', [{ date: '2026-12-11', fact: '기간 안 사실', source: 's', from: 'worker wt-a' }])
    const outside = cand('2026-12-01-bbbbbbbb', '바깥', '후보', [{ date: '2026-12-01', fact: '기간 밖 사실', source: 's', from: 'worker wt-a' }])
    const other = cand('2026-12-11-cccccccc', '다른 worker', '후보', [{ date: '2026-12-11', fact: '다른 사실', source: 's', from: 'worker wt-b' }])
    assert.deepEqual(workerCandidateLines([outside, inside, other], span), [{ id: '2026-12-11-aaaaaaaa', line: '안쪽: 기간 안 사실 (2026-12-11-aaaaaaaa)' }])
  })

  test('뺀 후보는 빠지고 보류는 (출처 없음) 이 붙는다', () => {
    const dropped = cand('2026-12-11-aaaaaaaa', '뺀 것', '뺌: 일반 지식', [{ date: '2026-12-11', fact: '뺀 사실', source: 's', from: 'worker wt-a' }])
    const held = cand('2026-12-11-bbbbbbbb', '보류 것', '보류', [{ date: '2026-12-11', fact: '보류 사실', from: 'worker wt-a' }])
    assert.deepEqual(workerCandidateLines([dropped, held], span), [{ id: '2026-12-11-bbbbbbbb', line: '보류 것: 보류 사실 (2026-12-11-bbbbbbbb) (출처 없음)' }])
  })

  test('한 후보에 그 worker 의 사실 줄이 둘이면 마지막 줄을 쓴다', () => {
    const two = cand('2026-12-10-aaaaaaaa', '두 줄', '후보', [
      { date: '2026-12-10', fact: '첫 사실', source: 's', from: 'worker wt-a' },
      { date: '2026-12-12', fact: '둘째 사실', source: 's', from: 'worker wt-a' },
      { date: '2026-12-12', fact: '코디네이터 사실', source: 's', from: '코디네이터' },
    ])
    assert.deepEqual(workerCandidateLines([two], span), [{ id: '2026-12-10-aaaaaaaa', line: '두 줄: 둘째 사실 (2026-12-10-aaaaaaaa)' }])
  })

  test('코디네이터가 고른 후보는 마지막 사실 줄을 쓰고 뺀 후보는 null 이다', () => {
    const one = cand('2026-12-10-aaaaaaaa', '주제', '후보', [
      { date: '2026-12-10', fact: '첫', source: 's', from: '코디네이터' },
      { date: '2026-12-11', fact: '끝', source: 's', from: 'worker x' },
    ])
    assert.equal(chosenLine(one), '주제: 끝 (2026-12-10-aaaaaaaa)')
    assert.equal(chosenLine(cand('2026-12-10-bbbbbbbb', '뺀', '뺌: 이유', [{ date: '2026-12-10', fact: '사실', from: '코디네이터' }])), null)
  })
})

describe('절 만들기', () => {
  const a = { id: 'a', line: 'A: 사실 (a)' }
  const b = { id: 'b', line: 'B: 사실 (b)' }

  test('worker 와 코디네이터가 같은 id 를 고르면 한 번만 나오고 worker 후보가 먼저다', () => {
    assert.deepEqual(closingSection({ mode: 'person', worker: [a], chosen: [b, a], none: null }), { required: false, lines: [a.line, b.line] })
  })

  test('사람 경로에 후보도 이유도 없으면 required 다', () => {
    assert.deepEqual(closingSection({ mode: 'person', worker: [], chosen: [], none: null }), { required: true })
    assert.deepEqual(closingSection({ mode: 'person', worker: [], chosen: [], none: '  ' }), { required: true })
  })

  test('사람 경로에 이유만 있으면 없음 줄 하나다', () => {
    assert.deepEqual(closingSection({ mode: 'person', worker: [], chosen: [], none: '설정만 바꿨다' }), { required: false, lines: ['지식 후보 없음: 설정만 바꿨다'] })
  })

  test('자동 경로에 아무것도 없으면 지식 후보 기록 없음 한 줄이다', () => {
    assert.deepEqual(closingSection({ mode: 'auto', worker: [], chosen: [], none: null }), { required: false, lines: ['지식 후보 기록 없음'] })
  })

  test('후보 줄과 이유가 함께 오면 이유는 빠지고 경고가 나온다', () => {
    const got = closingSection({ mode: 'person', worker: [a], chosen: [], none: '없다' })
    assert.equal(got.required, false)
    assert.ok(!got.required)
    assert.deepEqual(got.lines, [a.line])
    assert.match(got.warning ?? '', /없다/)
  })

  test('withSection 은 요약 뒤 빈 줄과 절을 붙이고, 요약이 null 이면 절만 돌려준다', () => {
    assert.equal(withSection('끝냈다\n', ['x']), '끝냈다\n\n지식 후보:\n- x')
    assert.equal(withSection(null, ['지식 후보 기록 없음']), '지식 후보:\n- 지식 후보 기록 없음')
  })
})

describe('오늘 후보', () => {
  test('날짜 목록에 맞는 사실 줄이 있는 후보만 세고 상태와 적은 쪽을 가리지 않는다', () => {
    const list = [
      cand('2026-12-14-aaaaaaaa', '보류 것', '보류', [{ date: '2026-12-14', fact: '사실', from: 'worker wt' }]),
      cand('2026-12-13-bbbbbbbb', '뺀 것', '뺌: 이유', [
        { date: '2026-12-01', fact: '옛', from: '코디네이터' },
        { date: '2026-12-13', fact: '어제', from: '코디네이터' },
      ]),
      cand('2026-12-01-cccccccc', '옛 것', '후보', [{ date: '2026-12-01', fact: '옛', source: 's', from: '코디네이터' }]),
    ]
    assert.deepEqual(todayCandidates(list, ['2026-12-13', '2026-12-14']), [
      { id: '2026-12-13-bbbbbbbb', topic: '뺀 것', status: '뺌' },
      { id: '2026-12-14-aaaaaaaa', topic: '보류 것', status: '보류' },
    ])
  })

  test('출처 꼴 예는 날짜 자리 표시를 담는다', () => {
    assert.match(SOURCE_EXAMPLE, /실측 YYYY-MM-DD/)
  })
})

describe('지식 묶음 전송 ID', () => {
  test('숫자 버전과 chat 둘 다 지식 묶음이다', () => {
    assert.equal(knowledgeDeliveryId('2026-12-14', 3), 'knowledge-2026-12-14-3')
    assert.equal(isKnowledgeDelivery(knowledgeDeliveryId('2026-12-14', 3)), true)
    assert.equal(isKnowledgeDelivery(knowledgeDeliveryId('2026-12-14', 'chat')), true)
  })

  test('버전이 없거나 다른 접두사면 지식 묶음이 아니다', () => {
    assert.equal(isKnowledgeDelivery('knowledge-2026-12-14'), false)
    assert.equal(isKnowledgeDelivery('feedback-2026-12-14-3'), false)
    assert.equal(isKnowledgeDelivery(undefined), false)
    assert.equal(isKnowledgeDelivery('knowledge-2026-12-14-2-chat'), true)
    assert.equal(isKnowledgeDelivery('knowledge-2026-12-14-3-42'), true)
    for (const suffix of ['1-3', '02-3', '9007199254740992-3', '2-3-extra']) {
      assert.equal(isKnowledgeDelivery(`knowledge-2026-12-14-${suffix}`), false)
    }
  })
})
