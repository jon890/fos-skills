import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { GIT_ISOLATION } from '../../../modules/testkit/git.ts'
import { ORDER } from '../scripts/core/feature-stages.ts'

const script = fileURLToPath(new URL('../scripts/spec/spec-lint.ts', import.meta.url))

function lint(t: TestContext, stageLine: string) {
  const folder = mkdtempSync(join(tmpdir(), 'fb-stage-line-error-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  // 추천 경고(1등 계산)가 이 기계의 등록 저장소 기록을 읽지 않게 빈 목록으로 둔다
  const env = { ...process.env, ...GIT_ISOLATION, ORCH_DASHBOARD_REPOS: '' }
  const init = spawnSync('git', ['init', '-q', folder], { env, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  const file = join(folder, 'stage.md')
  writeFileSync(file, [
    '# 기능 단계 검사',
    '브랜치: `feat/sample`',
    '보드 항목: 새로',
    'worker 선택: `codex` `gpt-6.1-sol` effort `low`. 행: impl-planned. 이유: 검사 표본이다.',
    stageLine,
    '## 할 일',
    '루프를 쓴다(스펙: 새로 쓴다)',
    '',
  ].join('\n'))
  return spawnSync(process.execPath, [script, '--repo', folder, file], { env, encoding: 'utf8' })
}

test('잘못된 단계 줄은 실패한 낱말과 허용 이름, 공백 구분을 안내한다', (t) => {
  for (const [input, invalidToken] of [
    ['plan implementation', 'plan'],
    ['implementation, verify', 'implementation,'],
    ['implementation 4/3 verify', '4/3'],
    ['verify implementation', 'implementation'],
    ['implementation 1/2 verify docs-consolidate', 'docs-consolidate'],
  ]) {
    const result = lint(t, `기능 단계: ${input}`)
    assert.equal(result.status, 1, result.stderr || result.stdout)
    const error = result.stdout.split('\n').find((line) => line.startsWith('stage.md:5: 단계: '))
    assert.ok(error, result.stdout)
    assert.ok(error.includes(`\`${invalidToken}\`에서 막혔다.`), error)
    assert.ok(error.includes(ORDER.join(', ')), error)
    assert.match(error, /공백으로 구분/)
  }
})

test('기능 단계 줄이 비면 빈 낱말 없이 작성 방법을 안내한다', (t) => {
  const result = lint(t, '기능 단계:')
  assert.equal(result.status, 1, result.stderr || result.stdout)
  assert.match(result.stdout, /^stage\.md:5: 단계: 허용하는 단계 이름은 .*공백으로 구분/m)
})

test('공백으로 구분한 연속 단계와 구현 차수는 통과한다', (t) => {
  const result = lint(t, '기능 단계: implementation 2/3\tverify')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.doesNotMatch(result.stdout, /: 단계: /)
})
