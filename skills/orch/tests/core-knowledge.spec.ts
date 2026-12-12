// 지식 후보 파일의 꼴과 같은 후보 판정, 상태 전이(core/knowledge.ts)를 본다(스펙 REQ2, REQ5).
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { canSet, compareIds, decideAdd, factLine, freeId, idBase, keyOf, parse, render, statusAfterMerge, statusOf, textProblem, withFact } from '../scripts/core/knowledge.ts'

function candidate(id: string, head: Record<string, string>) {
  const c = parse(render(head, [{ date: '2026-12-12', fact: '사실', source: 's', from: '코디네이터' }]), id)
  assert.ok(c)
  return c
}

const team = { 종류: '새 사실', 층: 'team', 주제: '배포 서버 DNS' }

describe('파일 꼴', () => {
  test('머리 칸과 사실 줄로 쓰고 다시 읽는다', () => {
    const text = render({ ...team, 상태: '보류', '적은 날': '2026-12-12' }, [{ date: '2026-12-12', fact: '운영 담당에게 요청한다', source: '', from: 'worker w1' }])
    assert.match(text, /^---\n종류: 새 사실\n층: team\n주제: 배포 서버 DNS\n상태: 보류\n적은 날: 2026-12-12\n겹침:\n원본 문서:\n고칠 쪽:\n이전:\n---\n- 2026-12-12 운영 담당에게 요청한다 \| 출처: 없음 \| 적은 곳: worker w1\n$/)
    const c = parse(text, 'x')
    assert.equal(c?.status, '보류')
    assert.equal(c?.values['주제'], '배포 서버 DNS')
  })

  test('상태 칸의 첫 낱말이 상태이고 모르는 낱말은 null 이다', () => {
    assert.equal(statusOf('보냄: R12 2026-12-12'), '보냄')
    assert.equal(statusOf('넘김: https://example.invalid/pr/1'), '넘김')
    assert.equal(statusOf('뺌: 중복'), '뺌')
    assert.equal(statusOf('보류중'), null)
    assert.equal(statusOf(''), null)
  })

  test('사실을 더하면 본문 끝에 줄이 붙고 상태를 바꿀 수 있다', () => {
    const c = candidate('a', { ...team, 상태: '보류' })
    const text = withFact(c, { date: '2026-12-13', fact: '둘째', source: '메일', from: '코디네이터' }, '후보')
    assert.match(text, /상태: 후보\n/)
    assert.equal(text.trimEnd().split('\n').at(-1), factLine({ date: '2026-12-13', fact: '둘째', source: '메일', from: '코디네이터' }))
  })

  test('줄바꿈과 사실 줄 구분자가 든 입력은 문제를 낸다', () => {
    assert.ok(textProblem('a\nb'))
    assert.ok(textProblem('a | b'))
    assert.equal(textProblem('a|b'), null)
  })

  test('파일 이름은 날짜와 층과 주제의 해시이고 겹치면 꼬리를 붙인다', () => {
    const base = idBase('2026-12-12', 'team', '배포 서버 DNS')
    assert.match(base, /^2026-12-12-[0-9a-f]{8}$/)
    assert.equal(idBase('2026-12-12', 'team', ' 배포  서버 dns'), base)
    assert.notEqual(idBase('2026-12-12', 'org', '배포 서버 DNS'), base)
    assert.equal(freeId(base, (x) => x === base || x === `${base}-2`), `${base}-3`)
  })
})

describe('같은 후보 판정', () => {
  const key = { layer: 'team', topic: '배포 서버 dns', kind: '새 사실' as const }

  test('보류나 후보가 있으면 합친다', () => {
    const open = candidate('a', { ...team, 상태: '후보' })
    const d = decideAdd([open], key)
    assert.equal(d.action, 'merge')
  })

  test('뺀 후보가 있으면 적지 않는다', () => {
    assert.equal(decideAdd([candidate('a', { ...team, 상태: '뺌: 중복' })], key).action, 'dropped')
  })

  test('보냄이나 넘김뿐이면 새 후보를 만들고 가장 늦은 것을 이전으로 가리킨다', () => {
    const d = decideAdd([candidate('2026-12-01-aaaaaaaa', { ...team, 상태: '넘김: pr' }), candidate('2026-12-05-aaaaaaaa', { ...team, 상태: '보냄: R3 2026-12-05' })], key)
    assert.equal(d.action, 'new')
    assert.equal(d.action === 'new' ? d.previous?.id : null, '2026-12-05-aaaaaaaa')
  })

  test('같은 날 꼬리가 두 자리가 되어도 이전은 수가 가장 큰 후보를 가리킨다', () => {
    const base = '2026-12-12-aaaaaaaa'
    const closed = [base, ...Array.from({ length: 9 }, (_, i) => `${base}-${i + 2}`)].map((id) => candidate(id, { ...team, 상태: '넘김: pr' }))
    const d = decideAdd(closed, key)
    assert.equal(d.action === 'new' ? d.previous?.id : null, `${base}-10`)
    assert.ok(compareIds(`${base}-9`, `${base}-10`) < 0)
    assert.ok(compareIds(base, `${base}-2`) < 0)
    assert.ok(compareIds('2026-12-11-bbbbbbbb-3', base) < 0)
  })

  test('층이나 종류나 원본 문서가 다르면 다른 후보다', () => {
    const open = candidate('a', { ...team, 상태: '후보' })
    assert.deepEqual(decideAdd([open], { ...key, layer: 'org' }), { action: 'new', previous: null })
    assert.deepEqual(decideAdd([open], { ...key, kind: '저장소 문서', repoDoc: 'docs/a.md' }), { action: 'new', previous: null })
    const doc = candidate('b', { ...team, 종류: '저장소 문서', '원본 문서': 'docs/a.md', 상태: '후보' })
    assert.equal(decideAdd([doc], { ...key, kind: '저장소 문서', repoDoc: 'docs/a.md' }).action, 'merge')
    assert.deepEqual(decideAdd([doc], { ...key, kind: '저장소 문서', repoDoc: 'docs/b.md' }), { action: 'new', previous: null })
    assert.equal(keyOf(candidate('c', { ...team, 종류: '모름', 상태: '후보' })), null)
  })

  test('보류는 출처가 있는 사실이 더해질 때만 후보가 된다', () => {
    assert.equal(statusAfterMerge('보류', '메일 제목'), '후보')
    assert.equal(statusAfterMerge('보류', ' '), '보류')
    assert.equal(statusAfterMerge('후보', ''), '후보')
  })
})

describe('set 전이', () => {
  test('보류와 후보와 보냄은 뺌으로, 보냄과 저장소 문서 후보만 넘김으로 바꾼다', () => {
    assert.ok(canSet(candidate('a', { ...team, 상태: '보류' }), '뺌'))
    assert.ok(canSet(candidate('a', { ...team, 상태: '보냄: R1 2026-12-12' }), '넘김'))
    assert.equal(canSet(candidate('a', { ...team, 상태: '후보' }), '넘김'), false)
    assert.ok(canSet(candidate('a', { ...team, 종류: '저장소 문서', 상태: '후보' }), '넘김'))
    assert.equal(canSet(candidate('a', { ...team, 상태: '넘김: pr' }), '뺌'), false)
    assert.equal(canSet(candidate('a', { ...team, 상태: '뺌: x' }), '뺌'), false)
  })
})
