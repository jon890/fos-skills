import assert from "node:assert/strict"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { ConfigError, RemovedConfigError, readConfigFile, updateConfig, REMOVED_CONFIG_KEYS, loadConfig, QUEUE_LOOP_KEYS, QUEUE_GATE_KEYS } from "./config.ts"
import { CONFIG_KEYS } from "../core/config-keys.ts"
import { rawSection } from "../core/config-zone.ts"
import { QUEUE_FLAGS, QUEUE_GROUPS, QUEUE_NAMED, QUEUE_REPEATED, QUEUE_VALUES } from "../core/queue-options.ts"
import { QUEUE_READINESS_KEYS } from "../core/config.ts"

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
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-config-")))
  repo = join(tmp, "repo")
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

describe("loadConfig", () => {
  test("지금 절과 새 절을 읽는다", () => {
    const body = {
      finish: { run: "run_1", specs_dir: "specs" },
      cleanup: { queue_days: 2 },
      queue: { required: ["test"] },
      hooks: { timeouts: { "before-merge": 900 } },
      pipeline: { enabled: true, ready_slots: 2 },
      heavy: { exclusive: ["docker build"] },
      routing: { review_author: "review-bot", size_pattern: "grade: ([A-D])" },
    }
    assert.deepEqual(loadConfig(repo, { file: file(JSON.stringify(body)) }), body)
  })

  test("폐기된 draft CI 키는 설정을 열거나 절을 읽을 때 오류가 아니다", () => {
    const body = { queue: { skipped_is_missing: true }, pipeline: { ready_slots: 0 } }
    const config = loadConfig(repo, { file: file(JSON.stringify(body)) })
    assert.deepEqual(rawSection(config, "queue"), body.queue)
    assert.deepEqual(rawSection(config, "pipeline"), body.pipeline)
  })

  test("file 을 주지 않으면 <orch 루트>/config.json 을 읽는다", () => {
    mkdirSync(join(repo, ".orch"), { recursive: true })
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ queue: { method: "squash" } }))
    try {
      assert.deepEqual(loadConfig(repo), { queue: { method: "squash" } })
    } finally {
      rmSync(join(repo, ".orch"), { recursive: true, force: true })
    }
  })

  test("파일이 없으면 빈 객체다", () => {
    assert.deepEqual(loadConfig(repo), {})
    assert.deepEqual(loadConfig(repo, { file: join(tmp, "missing.json") }), {})
  })

  test("끊긴 링크와 열 수 없는 대상은 없는 설정으로 보지 않고 ConfigError 다", () => {
    const broken = join(tmp, "broken-link.json")
    symlinkSync(join(tmp, "no-such-target.json"), broken)
    const folder = join(tmp, "folder-link.json")
    symlinkSync(repo, folder)
    for (const target of [broken, folder]) {
      assert.throws(
        () => loadConfig(repo, { file: target }),
        (e: unknown) => e instanceof ConfigError && e.message.includes(target),
      )
      const read = readConfigFile(repo, target)
      assert.equal(read.exists, true)
      assert.ok(read.error)
      assert.throws(() => updateConfig(repo, () => ({}), { file: target }), ConfigError)
      assert.equal(lstatSync(target).isSymbolicLink(), true)
    }
    assert.equal(existsSync(join(tmp, "no-such-target.json")), false)
  })

  test("빈 객체 파일은 빈 객체다", () => {
    assert.deepEqual(loadConfig(repo, { file: file("{}") }), {})
  })

  test("깨진 JSON 은 ConfigError 다", () => {
    const target = file('{"finish": ')
    assert.throws(
      () => loadConfig(repo, { file: target }),
      (e: unknown) => e instanceof ConfigError && e.message.includes(target),
    )
  })

  test("최상위가 객체가 아니면 ConfigError 다", () => {
    assert.throws(() => loadConfig(repo, { file: file("[]") }), ConfigError)
  })

  test("모르는 최상위 절은 ConfigError 다", () => {
    assert.throws(
      () => loadConfig(repo, { file: file(JSON.stringify({ queu: { method: "squash" } })) }),
      (e: unknown) => e instanceof ConfigError && /모르는 절.*queu/.test(e.message),
    )
  })

  test("절이 객체가 아니면 ConfigError 다", () => {
    assert.throws(
      () => loadConfig(repo, { file: file(JSON.stringify({ finish: ["run"] })) }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('"finish" 절은 객체여야 한다'),
    )
  })
})

describe("rawSection(절 하나 꺼내기)", () => {
  test("아는 키만 있으면 그 절을 낸다", () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ cleanup: { trash: "/t", queue_days: 1 } })) })
    assert.deepEqual(rawSection(config, "cleanup"), { trash: "/t", queue_days: 1 })
  })

  test("절이 없으면 빈 객체다", () => {
    assert.deepEqual(rawSection({}, "pipeline"), {})
  })

  test("hooks.timeouts 는 아는 키로 통과한다", () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ hooks: { timeouts: { "after-deploy": 60 } } })) })
    assert.deepEqual(rawSection(config, "hooks"), { timeouts: { "after-deploy": 60 } })
  })

  test("pipeline 절은 enabled 와 authors 가 함께 통과하고 모르는 키(authorz)는 ConfigError 다", () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ pipeline: { enabled: true, authors: ["octo"] } })) })
    assert.deepEqual(rawSection(config, "pipeline"), { enabled: true, authors: ["octo"] })
    const typo = loadConfig(repo, { file: file(JSON.stringify({ pipeline: { enabled: true, authorz: ["octo"] } })) })
    assert.throws(
      () => rawSection(typo, "pipeline"),
      (e: unknown) => e instanceof ConfigError && e.message.startsWith("설정 파일의 pipeline.authorz 는 모르는 키다: "),
    )
  })

  test("heavy 절은 자리 수와 분류 키가 함께 통과하고 모르는 키(exclusiv)는 ConfigError 다", () => {
    const body = { slots: 2, exclusive: ["local-ci"], normal: ["scenario"], light: ["^git(\\s|$)"], wait_idle: ["image-build"] }
    const config = loadConfig(repo, { file: file(JSON.stringify({ heavy: body })) })
    assert.deepEqual(rawSection(config, "heavy"), body)
    const typo = loadConfig(repo, { file: file(JSON.stringify({ heavy: { exclusiv: ["local-ci"] } })) })
    assert.throws(
      () => rawSection(typo, "heavy"),
      (e: unknown) => e instanceof ConfigError && e.message.startsWith("설정 파일의 heavy.exclusiv 는 모르는 키다: "),
    )
  })

  test("다른 맥에 남은 지운 inbox 절은 모르는 절이 아니라 RemovedConfigError 로 config unset inbox 를 안내한다", () => {
    assert.throws(
      () => loadConfig(repo, { file: file('{"inbox":{"enabled":false}}') }),
      (e: unknown) => e instanceof RemovedConfigError && /지운 절이 있다: inbox\. .*config unset inbox /.test(e.message) && !/모르는 절/.test(e.message),
    )
  })

  test("모르는 키는 ConfigError 이고 그 키 이름을 알린다", () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ hooks: { timeout: {} }, finish: { run: "r", bogus: 1 } })) })
    assert.throws(
      () => rawSection(config, "hooks"),
      (e: unknown) => e instanceof ConfigError && e.message.startsWith("설정 파일의 hooks.timeout 는 모르는 키다: "),
    )
    assert.throws(
      () => rawSection(config, "finish"),
      (e: unknown) => e instanceof ConfigError && /^설정 파일의 finish\.bogus 는 모르는 키다: 1$/.test(e.message),
    )
  })
})

describe("삭제한 설정", () => {
  test("다른 절을 쓰는 명령도 삭제한 설정을 실행 전에 거부하고 옮기는 명령을 알린다", () => {
    for (const { section: name, key } of REMOVED_CONFIG_KEYS) {
      for (const value of ["", "echo dangerous", null]) {
        const target = file(JSON.stringify({ [name]: { [key]: value } }))
        assert.throws(
          () => loadConfig(repo, { file: target }),
          (error: unknown) => error instanceof ConfigError && error.message.includes(`${name}.${key}`) && error.message.includes("doctor migrate-hooks"),
        )
      }
    }
  })
})

describe("queue 절의 키", () => {
  const QUEUE_KEYS = Object.entries(CONFIG_KEYS.queue)
    .filter(([, def]) => !("status" in def && def.status === "legacy"))
    .map(([key]) => key)
  test("merge-with-finish 가 머지 큐 옵션으로 바꾸는 표들의 키를 합치면 QUEUE_KEYS 에서 루프와 머지 전 검사 전용 키, 공통 CI 설정과 옛 키를 뺀 집합과 같고 표끼리 겹치지 않는다", () => {
    const tables = [QUEUE_VALUES, QUEUE_FLAGS, QUEUE_REPEATED, QUEUE_GROUPS, QUEUE_NAMED].map((table) => Object.keys(table))
    const union = tables.flat()
    assert.equal(new Set(union).size, union.length, `두 표에 든 키가 있다: ${union.join(", ")}`)
    assert.deepEqual([...union].sort(), QUEUE_KEYS.filter((key) => !QUEUE_LOOP_KEYS.includes(key) && !QUEUE_GATE_KEYS.includes(key) && !QUEUE_READINESS_KEYS.includes(key)).sort())
  })

  test("queue 절은 required, method, docs_glob 이 함께 통과하고 모르는 키(requird)는 ConfigError 다", () => {
    const config = loadConfig(repo, { file: file(JSON.stringify({ queue: { required: ["test"], method: "squash", docs_glob: "docs/**" } })) })
    assert.deepEqual(rawSection(config, "queue"), { required: ["test"], method: "squash", docs_glob: "docs/**" })
    const typo = loadConfig(repo, { file: file(JSON.stringify({ queue: { requird: "test" } })) })
    assert.throws(
      () => rawSection(typo, "queue"),
      (e: unknown) => e instanceof ConfigError && e.message.startsWith("설정 파일의 queue.requird 는 모르는 키다: "),
    )
  })
})

test("routing 절의 알려진 키만 읽는다", () => {
  const body = { review_author: "bot", review_pattern: "(1)(2)(3)(4)(5)", size_pattern: "([A-D])" }
  assert.deepEqual(rawSection({ routing: body }, "routing"), body)
  assert.throws(() => rawSection({ routing: { typo: true } }, "routing"), ConfigError)
})

describe("readConfigFile", () => {
  test("파일이 없으면 exists false 다", () => {
    const empty = join(tmp, "read-none")
    mkdirSync(empty)
    assert.deepEqual(readConfigFile(empty), { file: join(empty, ".orch", "config.json"), exists: false })
  })

  test("모르는 절과 틀린 값이 있어도 검사하지 않고 값 그대로 돌려준다", () => {
    const dir = join(tmp, "read-bad")
    mkdirSync(join(dir, ".orch"), { recursive: true })
    writeFileSync(join(dir, ".orch/config.json"), JSON.stringify({ queu: {}, pipeline: { tick_sec: "x" } }))
    const read = readConfigFile(dir)
    assert.equal(read.exists, true)
    assert.deepEqual(read.value, { queu: {}, pipeline: { tick_sec: "x" } })
    assert.equal(read.error, undefined)
  })

  test("깨진 JSON 은 error 에 이유를 담는다", () => {
    const dir = join(tmp, "read-broken")
    mkdirSync(join(dir, ".orch"), { recursive: true })
    writeFileSync(join(dir, ".orch/config.json"), "{")
    const read = readConfigFile(dir)
    assert.equal(read.exists, true)
    assert.equal(read.value, undefined)
    assert.match(read.error ?? "", /JSON/)
  })
})

describe("updateConfig", () => {
  test("임시 파일을 쓴 뒤 잠금을 잃으면 임시 파일을 지우고 원본을 보존한다", () => {
    const dir = join(tmp, "update-lost")
    mkdirSync(join(dir, ".orch"), { recursive: true })
    const target = join(dir, ".orch/config.json")
    const original = '{ "routing": { "review_author": "old" } }'
    writeFileSync(target, original)
    assert.throws(
      () =>
        updateConfig(dir, () => ({
          toJSON() {
            // 직렬화와 저장 사이 다른 소유자가 잠금을 가져간 경우를 만든다.
            writeFileSync(`${target}.lock`, "other-owner")
            return { routing: { review_author: "new" } }
          },
        })),
      /잠금을 잃었다/,
    )
    assert.equal(readFileSync(target, "utf8"), original)
    assert.deepEqual(
      readdirSync(join(dir, ".orch")).filter((name) => /^config\.json\..*\.tmp$/.test(name)),
      [],
    )
    assert.equal(readFileSync(`${target}.lock`, "utf8"), "other-owner")
  })

  test("없던 파일은 저장할 때만 만들고 이전 값을 잠금 안에서 읽는다", () => {
    const dir = join(tmp, "update-new")
    mkdirSync(dir)
    const target = join(dir, ".orch/config.json")
    updateConfig(dir, (value, exists) => {
      assert.deepEqual(value, {})
      assert.equal(exists, false)
    })
    assert.equal(existsSync(target), false)
    updateConfig(dir, () => ({ routing: { review_author: "bot" } }))
    assert.equal(readFileSync(target, "utf8"), '{\n  "routing": {\n    "review_author": "bot"\n  }\n}\n')
    updateConfig(dir, (value) => {
      assert.equal(existsSync(`${target}.lock`), true)
      assert.deepEqual(value, { routing: { review_author: "bot" } })
      return { ...(value as object), pipeline: { tick_sec: 60 } }
    })
    assert.deepEqual(readConfigFile(dir).value, { routing: { review_author: "bot" }, pipeline: { tick_sec: 60 } })
    assert.equal(existsSync(`${target}.lock`), false)
    assert.equal(existsSync(`${target}.${process.pid}.tmp`), false)
  })

  test("링크면 원본에 원래 권한으로 쓰고 링크를 남긴다", () => {
    const dir = join(tmp, "update-link")
    mkdirSync(join(dir, ".orch"), { recursive: true })
    const original = join(dir, "original.json")
    writeFileSync(original, '{ "routing": { "review_author": "old" } }')
    chmodSync(original, 0o600)
    const link = join(dir, ".orch/config.json")
    symlinkSync("../original.json", link)
    updateConfig(dir, () => ({ routing: { review_author: "new" } }))
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(readFileSync(original, "utf8")), { routing: { review_author: "new" } })
    assert.equal(statSync(original).mode & 0o777, 0o600)
  })

  test("링크가 아닌 파일도 원래 권한을 지킨다", () => {
    const target = file("{}")
    // umask 가 지우는 비트까지 지키는지 본다
    for (const mode of [0o600, 0o666]) {
      chmodSync(target, mode)
      updateConfig(repo, () => ({ routing: {} }), { file: target })
      assert.equal(statSync(target).mode & 0o777, mode)
    }
  })

  test("깨진 JSON, 변경 함수의 거절과 잠금 실패는 원본을 그대로 둔다", () => {
    const dir = join(tmp, "update-bad")
    mkdirSync(join(dir, ".orch"), { recursive: true })
    const target = join(dir, ".orch/config.json")
    writeFileSync(target, "{")
    assert.throws(() => updateConfig(dir, () => ({})), /읽지 못했다/)
    assert.equal(readFileSync(target, "utf8"), "{")
    writeFileSync(target, '{ "routing": {} }')
    assert.throws(
      () =>
        updateConfig(dir, () => {
          throw new Error("거절")
        }),
      /거절/,
    )
    assert.equal(readFileSync(target, "utf8"), '{ "routing": {} }')
    writeFileSync(`${target}.lock`, "other")
    assert.throws(() => updateConfig(dir, () => ({}), { waitMs: 5, pollMs: 1 }), /잠금/)
    assert.equal(readFileSync(target, "utf8"), '{ "routing": {} }')
  })
})
