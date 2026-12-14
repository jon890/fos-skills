// check_feature 가 폴더 인자를 받았을 때의 종료 코드를 run 함수로 직접 확인한다. 프로세스를 띄우지 않는다.
// --plan 은 계획 폴더를 index.json 으로 풀고, 스펙과 --design 에 준 폴더는 읽기 오류로 종료 코드 2 를 낸다.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { run } from '../scripts/check_feature.ts'

const SPEC = 'docs/features/cancel/spec.md'
const PLAN_DIR = 'tasks/plan1-cancel'
const SPEC_TEXT = `# 취소
확인: 2026-11-02
## 목표
작업 취소
## 범위
소유자의 작업
## 요구사항과 인수 조건
| ID | 요구사항 | 인수 조건 |
| --- | --- | --- |
| R1 | 권한 | 타 사용자는 거부 |
## 설계
실행 API 의 상태를 통합 테스트로 확인한다.
## 결정
| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| D1 | 취소 권한 | 소유자만 | 사용자 2026-11-02 | 대리 취소 요청이 없었다 |
`

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function repo(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-paths-')))
  roots.push(root)
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }
  return root
}

const PLAN = JSON.stringify({ spec: SPEC, requirements: ['R1'], phases: [{ requirements: ['R1'] }] })

test('--plan 에 계획 폴더를 주면 그 안의 index.json 을 읽어 통과한다', () => {
  const root = repo({ [SPEC]: SPEC_TEXT, [`${PLAN_DIR}/index.json`]: PLAN })
  const result = run([SPEC, '--plan', PLAN_DIR], root)
  assert.deepEqual([result.code, result.stdout, result.stderr], [0, '', ''])
})

test('--plan 폴더의 index.json 이 틀리면 파일을 줬을 때와 같은 위반으로 종료 코드 1 이다', () => {
  const broken = JSON.stringify({ spec: SPEC, requirements: ['R1'], phases: [] })
  const root = repo({ [SPEC]: SPEC_TEXT, [`${PLAN_DIR}/index.json`]: broken })
  const byFolder = run([SPEC, '--plan', PLAN_DIR], root)
  const byFile = run([SPEC, '--plan', `${PLAN_DIR}/index.json`], root)
  assert.equal(byFolder.code, 1)
  assert.match(byFolder.stdout, /phases 배열이 필요하다/)
  assert.deepEqual(byFolder, byFile)
})

test('--plan 폴더에 index.json 이 없으면 통과로 끝나지 않고 종료 코드 2 다', () => {
  const root = repo({ [SPEC]: SPEC_TEXT, [`${PLAN_DIR}/README.md`]: '# 계획\n' })
  const result = run([SPEC, '--plan', PLAN_DIR], root)
  assert.equal(result.code, 2)
  assert.match(result.stderr, /index\.json/)
})

test('스펙이나 --design 자리에 폴더를 주면 읽기 오류로 종료 코드 2 다', () => {
  const root = repo({ [SPEC]: SPEC_TEXT })
  const folder = dirname(SPEC)
  for (const argv of [[folder], [SPEC, '--design', folder]]) {
    const result = run(argv, root)
    assert.equal(result.code, 2, `인자 ${argv.join(' ')} 의 종료 코드`)
    assert.match(result.stderr, /Is a directory/)
  }
})
