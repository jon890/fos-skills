import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DESIGN, FEATURE, Repo, VALID, VALID_REQ } from './fixtures.ts'
// check_feature.ts 가 통과일 때 표준 출력에 내는 결과 요약 줄
const PASSED = 'check_feature: 통과(종료 코드 0)\n'

const SPEC = 'spec.md'
const DESIGN_PATH = 'design.md'
const PROXY = '코디네이터 대리 2026-12-06'
const DECISION_HEADER = '| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n'
const REQUIREMENT_HEADER = '| ID | 요구사항 | 인수 조건 |\n| --- | --- | --- |\n'

function check(spec: string, flags: string[] = [], design = DESIGN) {
  const repo = new Repo('plan-proxy-')
  repo.file(SPEC, spec)
  repo.file(DESIGN_PATH, design)
  return repo.run(FEATURE, [SPEC, ...flags])
}

test('대리 결정 조회는 사용자와 작성자 결정 없이 결정 ID, 날짜, 답을 출력한다', () => {
  const spec = VALID_REQ.replace('사용자 2026-11-02', PROXY).replace('| 작성자 |', '| 작성자(위임) |').replace('확인: 2026-11-02\n', '')
  const regular = check(spec, ['--draft'])
  assert.equal(regular.code, 0, regular.stdout)
  assert.equal(regular.stdout, PASSED)
  const listed = check(spec, ['--draft', '--list-proxy-decisions'])
  assert.equal(listed.code, 0, listed.stdout)
  assert.equal(listed.stdout, `spec.md (스펙) 대리 결정 DECISION1 (${PROXY}) 취소 권한 → 소유자만\n${PASSED}`)

  const confirmed = spec.replace(PROXY, '사용자 2026-12-07').replace('# 취소\n', '# 취소\n확인: 2026-12-07\n')
  const relisted = check(confirmed, ['--list-proxy-decisions'])
  assert.equal(relisted.code, 0, relisted.stdout)
  assert.equal(relisted.stdout, PASSED)
})

test('설계에서도 대리 결정을 받고 스펙과 같은 결정 ID 는 문서 이름으로 구분한다', () => {
  const spec = VALID_REQ.replace('사용자 2026-11-02', PROXY)
  const design = DESIGN.replace('없음: 기존 구조를 유지한다.', DECISION_HEADER + `| DECISION1 | 상태 저장 | 기존 DB | ${PROXY} | 위임받은 범위다 |`)
  const result = check(spec, ['--design', DESIGN_PATH, '--list-proxy-decisions'], design)
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /^spec\.md \(스펙\) 대리 결정 DECISION1 .* 소유자만$/m)
  assert.match(result.stdout, /^design\.md \(설계\) 대리 결정 DECISION1 .* 기존 DB$/m)
})

test('잘못된 대리 표기는 허용 값과 함께 알리고 스펙 확인 줄은 따로 검사한다', () => {
  for (const decider of ['코디네이터 대리', `${PROXY} (확인 대기)`, '코디네이터(위임) 2026-12-06', '코디네이터 대리 2026-02-30']) {
    const result = check(VALID_REQ.replace('사용자 2026-11-02', decider), ['--list-proxy-decisions'])
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /누가 칸은 「사용자 YYYY-MM-DD」.*「작성자」.*「작성자\(위임\)」.*「코디네이터 대리 YYYY-MM-DD」/)
    assert.doesNotMatch(result.stdout, /^spec\.md .* 대리 결정/m)
  }
  const result = check(VALID_REQ.replace('사용자 2026-11-02', PROXY).replace('확인: 2026-11-02', `확인: ${PROXY}`))
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /확인 줄은 「확인: YYYY-MM-DD」/)
})

test('요구사항·결정 표의 빈 줄이나 머리 행 누락으로 떨어진 행을 막는다', () => {
  for (const [spec, id] of [
    [VALID_REQ.replace('| REQ2 |', ' \t\n| REQ2 |'), 'REQ2'],
    [VALID_REQ.replace('| DECISION2 |', '\n| DECISION2 |'), 'DECISION2'],
    [VALID_REQ.replace(REQUIREMENT_HEADER, ''), 'REQ1'],
    [VALID_REQ.replace(DECISION_HEADER.split('\n')[0] + '\n', ''), 'DECISION1'],
    [VALID_REQ.replace('| DECISION2 |', '\n```md\n예시\n```\n| DECISION2 |'), 'DECISION2'],
    [VALID_REQ.replace('| DECISION2 |', '## 결정\n| DECISION2 |'), 'DECISION2'],
    [VALID.replace('| D2 |', '\n| D2 |'), 'D2'],
  ]) {
    const result = check(spec, ['--draft'])
    assert.equal(result.code, 1, result.stdout)
    assert.ok(result.stdout.includes(`${id}: 표 행이 머리 행과 구분 줄에서 떨어졌다`), result.stdout)
  }
})

test('ADR 표와 결정 표 사이 빈 줄 및 코드 블록의 예시 행을 허용한다', () => {
  const spec =
    VALID_REQ.replace('## 결정\n', '## 결정\n| 결정 | 종류 | 근거 |\n| --- | --- | --- |\n| 취소 권한 | 정책 | ADR 참고 |\n\n') + '\n```md\n| DECISION9 | 예시 | 예시 | 작성자 | 예시 |\n```\n'
  const result = check(spec)
  assert.equal(result.code, 0, result.stdout)
})

test('머리 행과 열 구분 줄은 양끝 파이프 없이도 쓸 수 있다', () => {
  const spec = VALID_REQ.replace(DECISION_HEADER, 'ID | 결정 | 답 | 누가 | 근거\n--- | :--- | ---: | :---: | ---\n')
  const result = check(spec)
  assert.equal(result.code, 0, result.stdout)
})
