// check_feature 의 --base 경계 테스트. 임시 git 저장소에 예전 결정 행을 커밋하고, 그 뒤 바뀐 줄만 실패로 보는지 확인한다.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FEATURE, Repo, type Result, VALID_REQ } from './helpers.ts'
// check_feature.ts 가 통과일 때 표준 출력에 내는 결과 요약 줄
const PASSED = 'check_feature: 통과(종료 코드 0)\n'

const SPEC = 'docs/features/cancel/spec.md'
// 이미 머지된 예전 행. 누가 칸 꼴이 지금 규칙과 다르다
const LEGACY = '| DECISION3 | 재시도 | 하지 않는다 | 코디네이터 2026-12-01 | 예전 형식 |\n'
const BAD_NEW = '| DECISION4 | 알림 | 보낸다 | 작성자(PR 리뷰 지적) | 새 행 |\n'
const GOOD_NEW = '| DECISION4 | 알림 | 보낸다 | 작성자 | 새 행 |\n'

// 예전 행이 든 스펙을 커밋한 저장소
function committed(spec = VALID_REQ + LEGACY): Repo {
  const repo = new Repo('plan-feature-base-', true)
  repo.file(SPEC, spec)
  repo.git('add', '.')
  repo.git('commit', '--quiet', '-m', 'base')
  return repo
}

const check = (repo: Repo, ...args: string[]): Result => repo.run(FEATURE, [SPEC, ...args])

test('--base 를 주면 예전 줄의 누가 칸 위반은 경고로 낮추고 새 줄의 위반만 실패로 낸다', () => {
  const repo = committed()
  repo.file(SPEC, VALID_REQ + LEGACY + BAD_NEW)
  const bad = check(repo, '--base', 'HEAD')
  assert.equal(bad.code, 1, bad.stdout)
  assert.match(bad.stdout, /DECISION4: 누가 칸/)
  assert.doesNotMatch(bad.stdout, /DECISION3/)
  assert.match(bad.stderr, /경고\(--base HEAD 에 이미 있던 줄\): DECISION3: 누가 칸/)

  repo.file(SPEC, VALID_REQ + LEGACY + GOOD_NEW)
  const good = check(repo, '--base', 'HEAD')
  assert.equal(good.code, 0, good.stdout)
  assert.equal(good.stdout, PASSED)
  assert.match(good.stderr, /DECISION3: 누가 칸/)
})

test('--base 를 주지 않으면 예전 줄의 위반도 지금처럼 실패로 낸다', () => {
  const repo = committed()
  repo.file(SPEC, VALID_REQ + LEGACY + GOOD_NEW)
  const result = check(repo)
  assert.equal(result.code, 1)
  assert.match(result.stdout, /DECISION3: 누가 칸/)
  assert.doesNotMatch(result.stderr, /이미 있던 줄/)
})

test('--base 를 줘도 예전 줄의 열린 답과 기준 커밋에 없던 새 문서의 위반은 실패로 남긴다', () => {
  const open = committed(VALID_REQ + '| DECISION3 | 재시도 | 미정 | 작성자 | 아직 안 정함 |\n')
  const openResult = check(open, '--base', 'HEAD')
  assert.equal(openResult.code, 1)
  assert.match(openResult.stdout, /DECISION3: 답이 닫히지 않았다/)

  const fresh = committed(VALID_REQ)
  fresh.file('docs/features/retry/spec.md', VALID_REQ + LEGACY)
  const freshResult = fresh.run(FEATURE, ['docs/features/retry/spec.md', '--base', 'HEAD'])
  assert.equal(freshResult.code, 1)
  assert.match(freshResult.stdout, /DECISION3: 누가 칸/)
})

test('--base 를 줘도 구분 줄을 지워 새로 생긴 표 모양 위반은 실패로 내고, 기준 문서에 있던 표 모양 위반만 경고로 낮춘다', () => {
  const separator = '| ID | 결정 | 답 | 누가 | 근거 |\n| --- | --- | --- | --- | --- |\n'
  const broken = committed(VALID_REQ)
  broken.file(SPEC, VALID_REQ.replace(separator, '| ID | 결정 | 답 | 누가 | 근거 |\n'))
  const brokenResult = check(broken, '--base', 'HEAD')
  assert.equal(brokenResult.code, 1, brokenResult.stdout)
  assert.match(brokenResult.stdout, /표 행이 머리 행과 구분 줄에서 떨어졌다/)

  const wide = '| DECISION3 | 재시도 | 하지 않는다 | 작성자 | 예전 근거 | 남은 칸 |\n'
  const legacy = committed(VALID_REQ + wide)
  legacy.file(SPEC, VALID_REQ + wide + GOOD_NEW)
  const legacyResult = check(legacy, '--base', 'HEAD')
  assert.equal(legacyResult.code, 0, legacyResult.stdout)
  assert.match(legacyResult.stderr, /이미 있던 줄\): [0-9]+행: 표 칸 수가 머리 행과 다르다/)
})

test('--base 커밋을 찾지 못하면 사용 오류 2 로 끝낸다', () => {
  const result = check(committed(), '--base', 'no-such-branch')
  assert.equal(result.code, 2)
  assert.match(result.stderr, /--base no-such-branch 커밋을 찾지 못했다/)
})
