// spec-lint.ts 가 잘못된 기능 단계 줄에 막힌 낱말과 허용 이름을 안내하는지 본다. 프로세스를 띄우지 않는다.
//   main 을 함수로 부르고 inProcess 로 출력을 받는다. 저장소의 git 은 메모리 가짜(modules/testkit/git-memory.ts)가 답한다.
//   추천 1등은 고정값(없음)으로 두어 이 기계의 등록 저장소 기록을 읽지 않는다.

import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { withGitExec } from '../../../../modules/kit/git-exec.ts'
import { MemoryGit } from '../../../../modules/testkit/git-memory.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { ORDER } from '../core/feature-stages.ts'
import { fixedRecommend, main } from './spec-lint.ts'

async function lint(t: TestContext, stageLine: string) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'fb-stage-line-error-')))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const fake = new MemoryGit()
  assert.equal(fake.run(['init', '-q', folder]).code, 0)
  const file = join(folder, 'stage.md')
  writeFileSync(
    file,
    [
      '# 기능 단계 검사',
      '브랜치: `feat/sample`',
      '보드 항목: 새로',
      'worker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-planned. 이유: 검사 표본이다.',
      stageLine,
      '## 할 일',
      '루프를 쓴다(스펙: 새로 쓴다)',
      '',
    ].join('\n'),
  )
  const result = await inProcess(() => withGitExec(fake.exec, () => main(['--repo', folder, file], fixedRecommend(null))), {
    runner: (argv, opts, refuse) => (argv[0] === 'git' ? fake.run(argv.slice(1), { cwd: opts.cwd }) : refuse(argv, opts)),
  })
  assert.deepEqual(result.spawned, [])
  return { status: result.code, stdout: result.stdout, stderr: result.stderr }
}

test('잘못된 단계 줄은 실패한 낱말과 허용 이름, 공백 구분을 안내한다', async (t) => {
  for (const [input, invalidToken] of [
    ['plan technical-design', 'technical-design'],
    ['implementation, verify', 'implementation,'],
    ['implementation 4/3 verify', '4/3'],
    ['verify implementation', 'implementation'],
    ['implementation 1/2 verify docs-consolidate', 'docs-consolidate'],
  ]) {
    const result = await lint(t, `기능 단계: ${input}`)
    assert.equal(result.status, 1, result.stderr || result.stdout)
    const error = result.stdout.split('\n').find((line) => line.startsWith('stage.md:5: 단계: '))
    assert.ok(error, result.stdout)
    assert.ok(error.includes(`\`${invalidToken}\`에서 막혔다.`), error)
    assert.ok(error.includes(ORDER.join(', ')), error)
    assert.match(error, /공백으로 구분/)
  }
})

test('기능 단계 줄이 비면 빈 낱말 없이 작성 방법을 안내한다', async (t) => {
  const result = await lint(t, '기능 단계:')
  assert.equal(result.status, 1, result.stderr || result.stdout)
  assert.match(result.stdout, /^stage\.md:5: 단계: 허용하는 단계 이름은 .*공백으로 구분/m)
})

test('공백으로 구분한 연속 단계와 구현 차수는 통과한다', async (t) => {
  const result = await lint(t, '기능 단계: implementation 2/3\tverify')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.doesNotMatch(result.stdout, /: 단계: /)
})
