// 설정 키 검사표(core/config-schema.ts)가 받는 값(good 표본)을 그 키를 읽는 코드도 받는지 본다.
// 검사표는 키 정의 표(core/config-keys.ts)의 값 꼴을 먼저 돌리므로, 읽는 쪽이 표의 꼴만 거치는 키는 따로 볼 필요가 없다.
// 이 파일은 읽는 쪽이 표 밖에서 따로 거절하는 곳만 본다(docs/features/config-zone/design.md 의 "표본 테스트를 지우는 조건").
// 한 방향만 본다. 읽는 쪽이 받는데 검사표가 거절하는 값(0 이하의 대기 시간, 타이머 상한 초과)은 설계가 일부러 막은 것이다.
// 어긋나면 읽는 코드가 아니라 검사표를 좁힌다.
//
// 읽는 곳
//   queue 키        lib/queue/queue-defaults.ts 의 queueDefaults 와 queue/steps/options.ts 의 parseArgs. 명령 옵션과 설정을 합친 짝 규칙과
//                   따옴표 금지처럼 표 밖의 거절이 남아 있다
//   finish 시간 키  표의 꼴만 거치므로 표본 행은 없다. queue/finish-pr.ts 를 가짜 gh(PR 이 닫힘)로 명령줄 끝까지 돌려
//                   글자로 적은 수를 받는지와 틀린 값의 종료 코드 2 만 본다

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.ts'
import type { Config } from './config.ts'
import { queueDefaults } from './queue/queue-defaults.ts'
import { parseArgs } from '../queue/steps/options.ts'
import { SAMPLES } from '../../tests/fixtures/config-samples.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'
import { writeMemorySpec } from '../../tests/fixtures/github-spec.ts'

const FINISH_PR = fileURLToPath(new URL('../queue/finish-pr.ts', import.meta.url))

// GitHub 는 메모리 모델 실행기(tests/fixtures/memory-main.ts)가 답한다. PR 77 은 머지 없이 닫혔다. 설정을 읽고 나면 FINISH-FAIL(종료 코드 1)로 바로 끝난다
const MEMORY_MAIN = fileURLToPath(new URL('../../tests/fixtures/memory-main.ts', import.meta.url))

const saved = { ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }
let tmp: string
let n = 0

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'config-readers-')))
  // 임시 저장소는 git 밖 폴더라 주 checkout 이 그 폴더 자신이다. 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
  process.env.GIT_CEILING_DIRECTORIES = tmp
  delete process.env.ORCH_DIR
  writeMemorySpec(join(tmp, 'github.json'), { state: { prs: { 77: { state: 'CLOSED' } } } })
})

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tmp, { recursive: true, force: true })
})

function repoWith(config: Config, gitRepo = false): string {
  n += 1
  const repo = join(tmp, `repo-${n}`)
  mkdirSync(join(repo, '.orch'), { recursive: true })
  // finish-pr 는 --repo 가 git 작업 트리여야 한다
  if (gitRepo) assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo, env: { ...process.env, ...GIT_ISOLATION } }).status, 0)
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify(config))
  return repo
}

// 읽는 곳이 거절하면 키, 값, 읽는 곳을 메시지에 담아 실패로 만든다
function accepts(reader: string, key: string, value: unknown, run: () => unknown): void {
  try {
    run()
  } catch (e) {
    assert.fail(`${key} = ${JSON.stringify(value)} 를 ${reader} 가 거절했다: ${(e as Error).message}`)
  }
}

function good(section: string, key: string): unknown[] {
  return SAMPLES[section][key].good
}

// 이 키의 good 값이 설정에서 따로 설 수 있게 짝 규칙을 채운 queue 절
function queueBody(key: string, value: unknown): Record<string, unknown> {
  const body: Record<string, unknown> = { [key]: value }
  if (key === 'up_to_date_when' || key === 'shared_paths' || key === 'shared_groups' || key === 'unit_groups') {
    body.up_to_date_when = 'overlap'
    body.require_up_to_date = true
  }
  if (key === 'update_docs_on_overlap') body.docs_glob = 'docs/**'
  if (key === 'poll_min_sec') body.poll_max_sec = 2147483
  if (key === 'poll_max_sec') body.poll_min_sec = 1
  return body
}

const QUEUE_READ_BY_COMMAND = Object.keys(SAMPLES.queue).filter((key) => key !== 'auto_merge' && key !== 'auto_review')

describe('queue 키: 머지 큐 옵션과 사용법 검사', () => {
  for (const key of QUEUE_READ_BY_COMMAND) {
    test(`queue.${key}`, () => {
      for (const value of good('queue', key)) {
        const config = { queue: queueBody(key, value) } as Config
        accepts('queueDefaults 와 머지 큐 옵션 검사(parseArgs)', `queue.${key}`, value, () => parseArgs([...queueDefaults([], config), '77']))
      }
    })
  }
})

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH: join(tmp, 'no-gh'),
    GITHUB_MEMORY: join(tmp, 'github.json'),
    GIT_CEILING_DIRECTORIES: tmp,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  }
  delete env.ORCH_DIR
  delete env.GH_HOST
  return env
}

function runScript(script: string, args: string[]) {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', MEMORY_MAIN, script, ...args], { env: childEnv(), encoding: 'utf8', timeout: 60_000 })
  return { code: done.status, out: done.stdout, err: done.stderr, both: `종료 코드 ${done.status}\n--- stdout\n${done.stdout}\n--- stderr\n${done.stderr}` }
}

describe('finish-pr 의 시간 키(명령줄 끝까지)', () => {
  test('글자 "30" 인 finish.merge_timeout 으로도 마무리 명령이 설정 오류·사용법 오류 없이 지금처럼 돈다', () => {
    const repo = repoWith({ finish: { merge_timeout: '30' } } as Config, true)
    const done = runScript(FINISH_PR, ['77', '--repo', repo])
    assert.equal(done.code, 1, done.both)
    assert.match(done.out, /^FINISH-FAIL/m, done.both)
    assert.match(done.out + done.err, /머지 없이 닫혔다/)
  })

  test('대조군: 수가 아닌 글자는 설정 오류(종료 코드 2)다', () => {
    const repo = repoWith({ finish: { merge_timeout: 'abc' } } as Config, true)
    const done = runScript(FINISH_PR, ['77', '--repo', repo])
    assert.equal(done.code, 2, done.both)
    assert.match(done.err, /설정 파일의 finish\.merge_timeout 는 수나 수로 읽히는 문자열이어야 한다: "abc"/)
  })
})

test('임시 저장소의 설정 파일을 읽는 길이 맞다', () => {
  assert.deepEqual(loadConfig(repoWith({ queue: { method: 'squash' } } as Config)), { queue: { method: 'squash' } })
})
