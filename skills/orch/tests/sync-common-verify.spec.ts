// 공통 지시서의 검증 줄(verify 표지) 이행을 확인한다. 저장소가 채운 검증 명령과 덧붙인 문장은 그대로 두고 표지만 붙인다.
// 설계: docs/features/orch-onboarding/design.md 「책임과 경계」 의 sync-common 이행.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { syncCommon, verifyCandidates, verifyCommandOf, withVerifyCommand } from '../scripts/spec/sync-common.ts'

const TEMPLATE = fileURLToPath(new URL('../templates/spec-common.md', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../scripts/spec/sync-common.ts', import.meta.url))
const template = '### 검증\n\n- 검증 명령(`{{VERIFY_CMD}}`)을 실제로 실행한다. <!-- orch-rule: verify -->\n- 다른 규칙 <!-- orch-rule: other -->\n'

let repo: string
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'sync-verify-'))
  mkdirSync(join(repo, '.orch', 'specs'), { recursive: true })
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

test('틀의 검증 줄에 verify 표지가 있다', () => {
  assert.match(readFileSync(TEMPLATE, 'utf8'), /^- 검증 명령\(`\{\{VERIFY_CMD\}\}`\)을 실제로 실행한다\. <!-- orch-rule: verify -->$/m)
})

test('틀과 같은 옛 검증 줄에는 표지만 붙이고 저장소 명령을 그대로 둔다', () => {
  const copy = '### 검증\n\n- 검증 명령(`npm test`)을 실제로 실행한다.\n- 다른 규칙 <!-- orch-rule: other -->\n'
  const result = syncCommon(copy, template, repo)
  assert.equal(result.manual, false)
  assert.ok(result.text.includes('- 검증 명령(`npm test`)을 실제로 실행한다. <!-- orch-rule: verify -->\n'))
  assert.match(result.output[0], /^SYNC-UPDATE verify: 기존 검증 줄에 표지를 붙인다$/)
  const again = syncCommon(result.text, template, repo)
  assert.equal(again.text, result.text, '두 번째 실행은 바꾸지 않는다')
  assert.deepEqual(again.output, [])
})

test('문장을 덧붙인 옛 검증 줄은 keep 표지로 저장소 문장을 지킨다', () => {
  const line = '- 검증 명령(`node scripts/run-tests.ts --changed`)을 실제로 실행한다. 고른 테스트만 돈다.'
  const copy = `### 검증\n\n${line}\n- 다른 규칙 <!-- orch-rule: other -->\n`
  const result = syncCommon(copy, template, repo)
  assert.ok(result.text.includes(`${line} <!-- orch-rule: verify keep -->\n`))
  assert.match(result.output[0], /keep 으로 저장소 문장을 지킨다/)
  assert.deepEqual(syncCommon(result.text, template, repo).output, ['SYNC-KEEP verify'])
})

test('검증 줄 후보가 없거나 여럿이면 사본을 바꾸지 않고 수동 확인으로 남긴다', () => {
  const none = '### 검증\n\n- 테스트를 돈다.\n- 다른 규칙 <!-- orch-rule: other -->\n'
  const noneResult = syncCommon(none, template, repo)
  assert.equal(noneResult.text, none)
  assert.equal(noneResult.manual, true)
  assert.match(noneResult.output.join('\n'), /SYNC-MANUAL verify: .*후보가 없다/)

  const two = '### 검증\n\n- 검증 명령(`npm test`)을 실제로 실행한다.\n- 검증 명령(`make check`)을 실제로 실행한다.\n- 다른 규칙 <!-- orch-rule: other -->\n'
  const twoResult = syncCommon(two, template, repo)
  assert.equal(twoResult.text, two)
  assert.match(twoResult.output.join('\n'), /SYNC-MANUAL verify: .*후보가 2개다\(3, 4줄\)/)
})

test('코드 예시 안의 검증 줄과 다른 표지 항목의 하위 줄은 후보가 아니다', () => {
  const text = '```\n- 검증 명령(`a`)을 실제로 실행한다.\n```\n- 규칙 <!-- orch-rule: other -->\n  - 검증 명령(`b`)을 실제로 실행한다.\n- 검증 명령(`c`)을 실제로 실행한다.\n'
  assert.deepEqual(verifyCandidates(text), [5])
})

test('--apply 는 지시서 잠금 안에서 쓰고 잠금 파일을 남기지 않는다', () => {
  const file = join(repo, '.orch', 'specs', 'spec-common.md')
  writeFileSync(file, '### 검증\n\n- 검증 명령(`npm test`)을 실제로 실행한다.\n- 다른 규칙 <!-- orch-rule: other -->\n')
  const templateFile = join(repo, 'template.md')
  writeFileSync(templateFile, template)
  spawnSync('git', ['init', '-q'], { cwd: repo })
  const done = spawnSync(process.execPath, [SCRIPT, '--repo', repo, '--apply'], { encoding: 'utf8', env: { ...process.env, SPEC_TEMPLATE: templateFile, ORCH_DIR: '' } })
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /SYNC-APPLIED/)
  assert.ok(readFileSync(file, 'utf8').includes('<!-- orch-rule: verify -->'))
  assert.equal(spawnSync('ls', [join(repo, '.orch', 'specs')], { encoding: 'utf8' }).stdout.trim(), 'spec-common.md')
})

test('다른 문장 뒤에 이어 쓴 검증 줄과 두 겹 백틱도 후보로 찾아 명령만 읽고 바꾼다', () => {
  const joined = '- 끝까지 진행하고 판단이 필요한 것만 묻는다. 검증 명령(`pnpm test`)을 실제로 실행한다.'
  const double = '- 검증 명령(``node --test `ls tests` ``)을 실제로 실행한다.'
  assert.deepEqual(verifyCandidates(`${joined}\n- 백틱 없는 검증 명령(테스트)을 돈다.\n`), [0])
  assert.equal(verifyCommandOf(joined), 'pnpm test')
  assert.equal(verifyCommandOf(double), 'node --test `ls tests`')
  assert.equal(withVerifyCommand(joined, 'pnpm -r test'), '- 끝까지 진행하고 판단이 필요한 것만 묻는다. 검증 명령(`pnpm -r test`)을 실제로 실행한다.')
  assert.equal(withVerifyCommand(double, 'make `x`'), '- 검증 명령(``make `x```)을 실제로 실행한다.')
  assert.equal(withVerifyCommand('- 테스트를 돈다.', 'x'), null)
  const result = syncCommon(`### 검증\n\n${joined}\n- 다른 규칙 <!-- orch-rule: other -->\n`, template, repo)
  assert.ok(result.text.includes(`${joined} <!-- orch-rule: verify keep -->`))
})
