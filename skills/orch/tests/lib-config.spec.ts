import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ConfigError, INBOX_KEYS, readConfigFile, updateConfig, REMOVED_CONFIG_KEYS, ROUTING_KEYS, HEAVY_KEYS, HOOKS_KEYS, loadConfig, PIPELINE_KEYS, QUEUE_KEYS, QUEUE_LOOP_KEYS, QUEUE_GATE_KEYS, section } from '../scripts/lib/config.ts'
import { QUEUE_FLAGS, QUEUE_GROUPS, QUEUE_NAMED, QUEUE_REPEATED, QUEUE_VALUES } from '../scripts/lib/queue-options.ts'
import { QUEUE_READINESS_KEYS } from '../scripts/core/config.ts'
import type { Section } from '../scripts/lib/config.ts'

const OVERLAY = fileURLToPath(new URL('../references/overlay.md', import.meta.url))
const SECTIONS: readonly Section[] = ['finish', 'cleanup', 'queue', 'hooks', 'pipeline', 'heavy', 'migrations', 'board']
const saved = { ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }

let tmp: string
let repo: string
let n = 0

// 테스트마다 다른 파일에 써서 서로 겹치지 않게 한다.
function file(body: string): string {
  n += 1
  const target = join(tmp, `config-${n}.json`)
  writeFileSync(target, body)
  return target
}

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lib-config-')))
  repo = join(tmp, 'repo')
  mkdirSync(repo)
  // repo 는 git 밖 폴더라 주 checkout 이 repo 자신이다. 임시 폴더 위에 git 저장소가 있어도 올라가 찾지 않게 막는다.
  process.env.GIT_CEILING_DIRECTORIES = tmp
  delete process.env.ORCH_DIR
})

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tmp, { recursive: true, force: true })
})

describe('loadConfig', () => {
  test('지금 절과 새 절을 읽는다', () => {
    const body = {
      finish: { run: 'run_1', specs_dir: 'specs' },
      cleanup: { queue_days: 2 },
      queue: { required: ['test'] },
      hooks: { timeouts: { 'before-merge': 900 } },
      pipeline: { enabled: true, ready_slots: 2 },
      heavy: { exclusive: ['docker build'] },
      routing: { review_author: 'review-bot', size_pattern: 'grade: ([A-D])' },
    }
    assert.deepEqual(loadConfig(repo, { file: file(JSON.stringify(body)) }), body)
  })

  test('폐기된 draft CI 키는 설정을 열거나 절을 읽을 때 오류가 아니다', () => {
    const body = { queue: { skipped_is_missing: true }, pipeline: { ready_slots: 0 } }
    const config = loadConfig(repo, { file: file(JSON.stringify(body)) })
    assert.deepEqual(section(config, 'queue', QUEUE_KEYS), body.queue)
    assert.deepEqual(section(config, 'pipeline', PIPELINE_KEYS), body.pipeline)
  })

  test('file 을 주지 않으면 <orch 루트>/config.json 을 읽는다', () => {
    mkdirSync(join(repo, '.orch'), { recursive: true })
    writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ queue: { method: 'squash' } }))
    try {
      assert.deepEqual(loadConfig(repo), { queue: { method: 'squash' } })
    } finally {
      rmSync(join(repo, '.orch'), { recursive: true, force: true })
    }
  })

  test('파일이 없으면 빈 객체다', () => {
    assert.deepEqual(loadConfig(repo), {})
    assert.deepEqual(loadConfig(repo, { file: join(tmp, 'missing.json') }), {})
  })

  test('빈 객체 파일은 빈 객체다', () => {
    assert.deepEqual(loadConfig(repo, { file: file('{}') }), {})
  })

  test('깨진 JSON 은 ConfigError 다', () => {
    const target = file('{"finish": ')
    assert.throws(() => loadConfig(repo, { file: target }), (e: unknown) => e instanceof ConfigError && e.message.includes(target))
  })

  test('최상위가 객체가 아니면 ConfigError 다', () => {
    assert.throws(() => loadConfig(repo, { file: file('[]') }), ConfigError)
  })

  test('모르는 최상위 절은 ConfigError 다', () => {
    assert.throws(
      () => loadConfig(repo, { file: file(JSON.stringify({ queu: { method: 'squash' } })) }),
      (e: unknown) => e instanceof ConfigError && /모르는 절.*queu/.test(e.message),
    )
  })

  test('절이 객체가 아니면 ConfigError 다', () => {
    assert.throws(
      () => loadConfig(repo, { file: file(JSON.stringify({ finish: ['run'] })) }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('"finish" 절은 객체여야 한다'),
    )
  })
})

describe('section', () => {
  test('아는 키만 있으면 그 절을 낸다', () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ cleanup: { trash: '/t', queue_days: 1 } })) })
    assert.deepEqual(section(config, 'cleanup', ['trash', 'queue_days', 'folder_days']), { trash: '/t', queue_days: 1 })
  })

  test('절이 없으면 빈 객체다', () => {
    assert.deepEqual(section({}, 'pipeline', ['enabled']), {})
  })

  test('hooks.timeouts 는 HOOKS_KEYS 로 통과한다', () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ hooks: { timeouts: { 'after-deploy': 60 } } })) })
    assert.deepEqual(section(config, 'hooks', HOOKS_KEYS), { timeouts: { 'after-deploy': 60 } })
  })

  test('pipeline 절은 PIPELINE_KEYS 로 enabled 와 authors 가 함께 통과하고 모르는 키(authorz)는 ConfigError 다', () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ pipeline: { enabled: true, authors: ['octo'] } })) })
    assert.deepEqual(section(config, 'pipeline', PIPELINE_KEYS), { enabled: true, authors: ['octo'] })
    const typo = loadConfig(repo, { file: file(JSON.stringify({ pipeline: { enabled: true, authorz: ['octo'] } })) })
    assert.throws(() => section(typo, 'pipeline', PIPELINE_KEYS), (e: unknown) => e instanceof ConfigError && /pipeline 절에 모르는 키가 있다: authorz$/.test(e.message))
  })

  test('heavy 절은 HEAVY_KEYS 로 자리 수와 분류 키가 함께 통과하고 모르는 키(exclusiv)는 ConfigError 다', () => {
    const body = { slots: 2, exclusive: ['local-ci'], normal: ['scenario'], light: ['^git(\\s|$)'], wait_idle: ['image-build'] }
    const config = loadConfig(repo, { file: file(JSON.stringify({ heavy: body })) })
    assert.deepEqual(section(config, 'heavy', HEAVY_KEYS), body)
    const typo = loadConfig(repo, { file: file(JSON.stringify({ heavy: { exclusiv: ['local-ci'] } })) })
    assert.throws(() => section(typo, 'heavy', HEAVY_KEYS), (e: unknown) => e instanceof ConfigError && /heavy 절에 모르는 키가 있다: exclusiv$/.test(e.message))
  })

  test('inbox 절은 최상위 절로 통과하고 INBOX_KEYS 의 enabled 와 adapter 이름만 허용한다', () => {
    const ok = loadConfig(repo, { file: file('{"inbox":{"enabled":false,"dooray":{"projects":["p1"]}}}') })
    assert.deepEqual(section(ok, 'inbox', INBOX_KEYS), { enabled: false, dooray: { projects: ['p1'] } })
    const typo = loadConfig(repo, { file: file('{"inbox":{"doorey":{}}}') })
    assert.throws(() => section(typo, 'inbox', INBOX_KEYS), (e: unknown) => e instanceof ConfigError && /inbox 절에 모르는 키가 있다: doorey$/.test(e.message))
  })

  test('모르는 키는 ConfigError 이고 그 키 이름을 알린다', () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ hooks: { timeout: {} }, finish: { run: 'r', bogus: 1 } })) })
    assert.throws(() => section(config, 'hooks', HOOKS_KEYS), (e: unknown) => e instanceof ConfigError && /hooks 절에 모르는 키.*timeout/.test(e.message))
    assert.throws(() => section(config, 'finish', ['run']), (e: unknown) => e instanceof ConfigError && /finish 절에 모르는 키가 있다: bogus$/.test(e.message))
  })
})

describe('삭제한 설정', () => {
  test('다른 절을 쓰는 명령도 삭제한 설정을 실행 전에 거부하고 옮기는 명령을 알린다', () => {
    for (const { section: name, key } of REMOVED_CONFIG_KEYS) {
      for (const value of ['', 'echo dangerous', null]) {
        const target = file(JSON.stringify({ [name]: { [key]: value } }))
        assert.throws(() => loadConfig(repo, { file: target }), (error: unknown) =>
          error instanceof ConfigError && error.message.includes(`${name}.${key}`) && error.message.includes('doctor migrate-hooks')
        )
      }
    }
  })
})

describe('QUEUE_KEYS', () => {
  test('overlay.md 「마무리 설정 파일」 표의 queue 행 둘째 열의 키 집합과 같다', () => {
    const text = readFileSync(OVERLAY, 'utf8')
    const start = text.indexOf('## 마무리 설정 파일')
    assert.ok(start >= 0, 'overlay.md 에 「마무리 설정 파일」 절이 없다')
    const body = text.slice(start + 1)
    const end = body.search(/^## /m)
    const documented = new Set<string>()
    for (const line of (end >= 0 ? body.slice(0, end) : body).split('\n')) {
      const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim())
      if (cells[1] !== '`queue`') continue
      for (const match of cells[2].matchAll(/`([a-z_]+)`/g)) documented.add(match[1])
    }
    assert.ok(documented.size > 0, 'queue 행을 찾지 못했다')
    assert.deepEqual(QUEUE_KEYS.filter((key) => key !== 'skipped_is_missing').sort(), [...documented].sort())
  })

  test('merge-with-finish 가 머지 큐 옵션으로 바꾸는 표들의 키를 합치면 QUEUE_KEYS 에서 루프와 머지 전 검사 전용 키, 공통 CI 설정과 옛 키를 뺀 집합과 같고 표끼리 겹치지 않는다', () => {
    const tables = [QUEUE_VALUES, QUEUE_FLAGS, QUEUE_REPEATED, QUEUE_GROUPS, QUEUE_NAMED].map((table) => Object.keys(table))
    const union = tables.flat()
    assert.equal(new Set(union).size, union.length, `두 표에 든 키가 있다: ${union.join(', ')}`)
    assert.deepEqual([...union].sort(), QUEUE_KEYS.filter((key) => key !== 'skipped_is_missing' && !QUEUE_LOOP_KEYS.includes(key) && !QUEUE_GATE_KEYS.includes(key) && !QUEUE_READINESS_KEYS.includes(key)).sort())
  })

  test('queue 절은 QUEUE_KEYS 로 required, method, docs_glob 이 함께 통과하고 모르는 키(requird)는 ConfigError 다', () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ queue: { required: ['test'], method: 'squash', docs_glob: 'docs/**' } })) })
    assert.deepEqual(section(config, 'queue', QUEUE_KEYS), { required: ['test'], method: 'squash', docs_glob: 'docs/**' })
    const typo = loadConfig(repo, { file: file(JSON.stringify({ queue: { requird: 'test' } })) })
    assert.throws(() => section(typo, 'queue', QUEUE_KEYS), (e: unknown) => e instanceof ConfigError && /queue 절에 모르는 키가 있다: requird$/.test(e.message))
  })
})

test('routing 절의 알려진 키만 읽는다', () => {
  const body = { review_author: 'bot', review_pattern: '(1)(2)(3)(4)(5)', size_pattern: '([A-D])' }
  assert.deepEqual(section({ routing: body }, 'routing', ROUTING_KEYS), body)
  assert.throws(() => section({ routing: { typo: true } }, 'routing', ROUTING_KEYS), ConfigError)
})

describe('readConfigFile', () => {
  test('파일이 없으면 exists false 다', () => {
    const empty = join(tmp, 'read-none')
    mkdirSync(empty)
    assert.deepEqual(readConfigFile(empty), { file: join(empty, '.orch', 'config.json'), exists: false })
  })

  test('모르는 절과 틀린 값이 있어도 검사하지 않고 값 그대로 돌려준다', () => {
    const dir = join(tmp, 'read-bad')
    mkdirSync(join(dir, '.orch'), { recursive: true })
    writeFileSync(join(dir, '.orch/config.json'), JSON.stringify({ queu: {}, pipeline: { tick_sec: 'x' } }))
    const read = readConfigFile(dir)
    assert.equal(read.exists, true)
    assert.deepEqual(read.value, { queu: {}, pipeline: { tick_sec: 'x' } })
    assert.equal(read.error, undefined)
  })

  test('깨진 JSON 은 error 에 이유를 담는다', () => {
    const dir = join(tmp, 'read-broken')
    mkdirSync(join(dir, '.orch'), { recursive: true })
    writeFileSync(join(dir, '.orch/config.json'), '{')
    const read = readConfigFile(dir)
    assert.equal(read.exists, true)
    assert.equal(read.value, undefined)
    assert.match(read.error ?? '', /JSON/)
  })
})

describe('updateConfig', () => {
  test('임시 파일을 쓴 뒤 잠금을 잃으면 임시 파일을 지우고 원본을 보존한다', () => {
    const dir = join(tmp, 'update-lost')
    mkdirSync(join(dir, '.orch'), { recursive: true })
    const target = join(dir, '.orch/config.json')
    const original = '{ "routing": { "review_author": "old" } }'
    writeFileSync(target, original)
    assert.throws(() => updateConfig(dir, () => ({
      toJSON() {
        // 직렬화와 저장 사이 다른 소유자가 잠금을 가져간 경우를 만든다.
        writeFileSync(`${target}.lock`, 'other-owner')
        return { routing: { review_author: 'new' } }
      },
    })), /잠금을 잃었다/)
    assert.equal(readFileSync(target, 'utf8'), original)
    assert.deepEqual(readdirSync(join(dir, '.orch')).filter(name => /^config\.json\..*\.tmp$/.test(name)), [])
    assert.equal(readFileSync(`${target}.lock`, 'utf8'), 'other-owner')
  })

  test('없던 파일은 저장할 때만 만들고 이전 값을 잠금 안에서 읽는다', () => {
    const dir = join(tmp, 'update-new')
    mkdirSync(dir)
    const target = join(dir, '.orch/config.json')
    updateConfig(dir, (value, exists) => { assert.deepEqual(value, {}); assert.equal(exists, false) })
    assert.equal(existsSync(target), false)
    updateConfig(dir, () => ({ routing: { review_author: 'bot' } }))
    assert.equal(readFileSync(target, 'utf8'), '{\n  "routing": {\n    "review_author": "bot"\n  }\n}\n')
    updateConfig(dir, value => {
      assert.equal(existsSync(`${target}.lock`), true)
      assert.deepEqual(value, { routing: { review_author: 'bot' } })
      return { ...(value as object), pipeline: { tick_sec: 60 } }
    })
    assert.deepEqual(readConfigFile(dir).value, { routing: { review_author: 'bot' }, pipeline: { tick_sec: 60 } })
    assert.equal(existsSync(`${target}.lock`), false)
    assert.equal(existsSync(`${target}.${process.pid}.tmp`), false)
  })

  test('깨진 JSON, 변경 함수의 거절과 잠금 실패는 원본을 그대로 둔다', () => {
    const dir = join(tmp, 'update-bad')
    mkdirSync(join(dir, '.orch'), { recursive: true })
    const target = join(dir, '.orch/config.json')
    writeFileSync(target, '{')
    assert.throws(() => updateConfig(dir, () => ({})), /읽지 못했다/)
    assert.equal(readFileSync(target, 'utf8'), '{')
    writeFileSync(target, '{ "routing": {} }')
    assert.throws(() => updateConfig(dir, () => { throw new Error('거절') }), /거절/)
    assert.equal(readFileSync(target, 'utf8'), '{ "routing": {} }')
    writeFileSync(`${target}.lock`, 'other')
    assert.throws(() => updateConfig(dir, () => ({}), { waitMs: 5, pollMs: 1 }), /잠금/)
    assert.equal(readFileSync(target, 'utf8'), '{ "routing": {} }')
  })
})
