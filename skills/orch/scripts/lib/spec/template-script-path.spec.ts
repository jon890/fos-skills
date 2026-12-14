import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ruleBodies } from './common-rules.ts'

const template = readFileSync(new URL('../../../templates/spec-common.md', import.meta.url), 'utf8')
const entry = fileURLToPath(new URL('../../../bin/orch.ts', import.meta.url))
const scripts = fileURLToPath(new URL('../..', import.meta.url))

// 명령은 주 checkout 의 설정과 orch 폴더를 읽는다. 테스트 실행 위치의 설정이 바뀌어도 결과가 같도록 임시 저장소와 임시 폴더로 돌린다.
const sandbox = mkdtempSync(join(tmpdir(), 'orch-template-path-'))
const repo = join(sandbox, 'repo')
const orchRoot = join(sandbox, 'orch')
mkdirSync(repo)
execFileSync('git', ['init', '-q'], { cwd: repo })
mkdirSync(orchRoot)
after(() => rmSync(sandbox, { recursive: true, force: true }))

test('공통 지시서의 표지 항목은 규칙 한 줄과 하위 bullet 이고 실행기 설치와 인자 설명은 넣지 않는다', () => {
  assert.doesNotMatch(template, /ORCH_SCRIPTS|\$SKILL_DIR|bin\/orch\.ts|installed_plugins|command -v orch/)
  for (const [name, item] of ruleBodies(template)) {
    const [head, ...rest] = item.body.split('\n')
    assert.ok(head.includes(`orch-rule: ${name}`), name)
    for (const line of rest) assert.match(line, /^ {2,3}- \S/, `${name}: ${line}`)
  }
})

for (const [name, command, helpText] of [
  ['worker-ask', 'worker ask', /SENT-RUN.*\n.*5 면/],
  ['migration', 'queue reserve', /renewed.*기존 파일/],
  ['wait-in-turn', 'queue gate', /GATE-FAIL.*다시 검사/],
  ['feedback-add', 'feedback add', /--structural/],
  ['study-candidates', 'study add', /--memo.*실제 선택/],
  ['knowledge-candidates', 'knowledge add', /--source.*담당자 확인/],
] as const) {
  test(`${command} 의 도움말과 사용법 오류에 실행 안내가 나온다`, () => {
    assert.ok(ruleBodies(template).get(name)?.body.includes(`orch ${command}`))
    const run = (arg: string) =>
      spawnSync(process.execPath, [entry, ...command.split(' '), arg], {
        encoding: 'utf8',
        cwd: repo,
        env: { ...process.env, ORCH_SCRIPTS_DIR: scripts, ORCH_DIR: orchRoot },
      })
    const help = run('--help')
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, helpText)
    const error = run('--invalid-option')
    assert.equal(error.status, 2, error.stderr)
    assert.match(error.stderr, helpText)
  })
}

test('작업 위치의 저장소 설정이 깨져 있어도 ORCH_DIR 을 준 명령은 그 설정을 읽지 않는다', () => {
  // 작업 저장소의 .orch/config.json 에 모르는 절을 넣으면 설정을 읽는 명령이 설정 오류로 멈춘다
  const broken = join(sandbox, 'broken')
  mkdirSync(join(broken, '.orch'), { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: broken })
  writeFileSync(join(broken, '.orch', 'config.json'), '{"모르는절": {}}')
  const read = (env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [entry, 'config', 'get', 'queue.integration_tests'], {
      encoding: 'utf8',
      cwd: broken,
      env: { ...process.env, ORCH_SCRIPTS_DIR: scripts, ...env },
    })
  // ORCH_DIR 이 없으면 깨진 저장소 설정을 읽어 오류가 난다(이 테스트가 잡으려는 상황)
  assert.match(read({ ORCH_DIR: '' }).stderr, /모르는 절이다/)
  // ORCH_DIR 을 주면 임시 폴더의 설정(없음)을 읽으므로 그 오류가 나지 않는다
  assert.doesNotMatch(read({ ORCH_DIR: orchRoot }).stderr, /모르는 절이다/)
})

test('공통 지시서는 머지 전 검사 종료 코드 3 에 같은 전경 명령을 다시 실행하도록 안내한다', () => {
  assert.match(ruleBodies(template).get('wait-in-turn')?.body ?? '', /종료 코드 3.*같은 명령을 전경으로 다시 실행/)
})

test('자동 리뷰 workflow 를 바꾼 경우 독립 리뷰를 요청한다', () => {
  const policy = ruleBodies(template).get('review-workflow')?.body ?? ''
  const replying = readFileSync(new URL('../../../references/replying.md', import.meta.url), 'utf8')
  for (const text of [policy, replying]) {
    assert.match(text, /workflow/)
    assert.match(text, /Ready 뒤 자동 리뷰를 기다리지 않고 코디네이터에게 독립 리뷰를 요청/)
    assert.match(text, /review-fix/)
  }
})
