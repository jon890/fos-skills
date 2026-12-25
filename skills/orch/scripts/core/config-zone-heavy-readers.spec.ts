// 판정 함수가 읽는 절(heavy, remote, adr, contracts, migrations, docker, test_times)을 키 정의 표로 옮긴 뒤에도
// 판정 함수가 옮기기 전과 같은 값과 거절을 내는지 본다. 기본값은 옮기기 전 코드의 값을 글자로 고정한다.
// 표의 값과 비교하면 같은 출처라 표가 틀려도 통과하기 때문이다.
// heavy-slot 이 틀린 heavy 설정에서 종료 코드 2 로 끝나는 것은 heavy-slot.spec.ts 가 CLI 로 본다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { afterEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { autoMergeConfig } from "./auto-merge.ts"
import { CONFIG_KEYS } from "./config-keys.ts"
import { docOf, knownPath } from "./config-schema.ts"
import type { Section } from "./config.ts"
import { contractSettings } from "./contracts.ts"
import { dockerRules, sharedProjects } from "./docker.ts"
import { compileHeavy } from "./heavy.ts"
import { remoteSettings } from "./remote.ts"
import { adrDirs } from "./reservations.ts"
import { testTimesSettings } from "./test-times.ts"
import { showAllRows } from "../lib/setup/config-reference.ts"
import { ConfigError } from "../lib/config.ts"
import { cleanupRepos, initScript, makeRepo } from "../../tests/helpers/init-repo.ts"

afterEach(cleanupRepos)

const MOVED = ["heavy", "remote", "adr", "contracts", "migrations", "docker", "test_times"] as const
const REMOTE_MIN = { host: "h", commands: ["x"] }

// 옮기기 전 코드의 기본값(core/heavy.ts, core/remote.ts, core/auto-merge.ts, core/docker.ts, core/test-times.ts)
const BEFORE_TEST_TIMES = { workflow: null, branch: null, artifact: "test-times-*", format: "run-tests", fileSec: 120, totalSec: 900, slowdownPct: 30, samples: 5, minSamples: 3 }

// 설정 오류의 한 꼴(설정 파일의 <경로> 는 <이유>: <값>)
function throwsAt(fn: () => unknown, path: string, value: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof ConfigError, String(e))
    assert.ok(e.message.startsWith(`설정 파일의 ${path} 는 `) && e.message.endsWith(`: ${value}`), e.message)
    return true
  })
}

test("빈 설정에서 판정 함수는 옮기기 전과 같은 기본값을 낸다", () => {
  assert.deepEqual(compileHeavy(undefined), { exclusive: [], normal: [], light: [], wait_idle: [], local_only: [], require_slot: [], long: [], weights: [], memory_gb: [] })
  assert.equal(remoteSettings(undefined), null)
  assert.equal(remoteSettings({}), null)
  assert.deepEqual(remoteSettings(REMOTE_MIN), { host: "h", commands: [/x/], when: "always", slots: 2, secrets: [], browsers: [], deps: [] })
  assert.deepEqual(adrDirs({}), {})
  assert.equal(contractSettings({}), null)
  const merge = autoMergeConfig({})
  assert.deepEqual([merge.dirs, merge.watch, merge.before, merge.blockedAfterSec], [{}, {}, null, 3600])
  assert.deepEqual(dockerRules({}), { containers: [], images: [] })
  assert.deepEqual(testTimesSettings({}), BEFORE_TEST_TIMES)
})

test("show --all 의 value 기본값은 판정 함수가 빈 설정에서 쓰는 값과 같다", () => {
  // 판정 함수의 결과를 설정 키 이름으로 옮긴 표. value 기본값이 있는 키는 모두 여기 있어야 한다
  const heavy = compileHeavy(undefined)
  const remote = remoteSettings(REMOTE_MIN)!
  const merge = autoMergeConfig({})
  const times = testTimesSettings({})
  const actual: Record<string, unknown> = {
    "heavy.exclusive": heavy.exclusive,
    "heavy.normal": heavy.normal,
    "heavy.light": heavy.light,
    "heavy.wait_idle": heavy.wait_idle,
    "heavy.local_only": heavy.local_only,
    "heavy.require_slot": heavy.require_slot,
    "heavy.long": heavy.long,
    "heavy.weights": Object.fromEntries(heavy.weights.map(([re, n]) => [re.source, n])),
    "heavy.memory_gb": Object.fromEntries(heavy.memory_gb.map(([re, n]) => [re.source, n])),
    "remote.when": remote.when,
    "remote.slots": remote.slots,
    "remote.secrets": remote.secrets,
    "remote.browsers": remote.browsers,
    "remote.deps": remote.deps,
    "migrations.watch": merge.watch,
    "migrations.blocked_after_sec": merge.blockedAfterSec,
    "migrations.out_of_order": merge.outOfOrder,
    "docker.containers": dockerRules({}).containers,
    "docker.images": dockerRules({}).images,
    "docker.shared_projects": sharedProjects({}),
    "test_times.artifact": times.artifact,
    "test_times.format": times.format,
    "test_times.file_sec": times.fileSec,
    "test_times.total_sec": times.totalSec,
    "test_times.slowdown_pct": times.slowdownPct,
    "test_times.samples": times.samples,
    "test_times.min_samples": times.minSamples,
  }
  for (const section of MOVED) {
    for (const [key, def] of Object.entries(CONFIG_KEYS[section])) {
      if (def.default.kind !== "value") continue
      const path = `${section}.${key}`
      assert.ok(Object.hasOwn(actual, path), `${path} 의 읽는 쪽 대조가 없다`)
      assert.deepEqual(def.default.value, actual[path], path)
    }
  }
})

test("틀린 값은 한 꼴 문구로 거절하고 하위 경로와 그 값을 알린다", () => {
  throwsAt(() => compileHeavy({ light: "x" }), "heavy.light", '"x"')
  throwsAt(() => compileHeavy({ normal: ["ok", "("] }), "heavy.normal[1]", '"("')
  throwsAt(() => compileHeavy({ weights: { gradlew: 0 } }), "heavy.weights.gradlew", "0")
  throwsAt(() => compileHeavy({ memory_gb: { gradlew: -1 } }), "heavy.memory_gb.gradlew", "-1")
  throwsAt(() => compileHeavy({ memory_gb: { gradlew: "4" } }), "heavy.memory_gb.gradlew", '"4"')
  throwsAt(() => compileHeavy({ memory_gb: { "(": 4 } }), "heavy.memory_gb.(", "4")
  throwsAt(() => compileHeavy({ memory_gb: ["gradlew"] }), "heavy.memory_gb", '["gradlew"]')
  throwsAt(() => compileHeavy({ slots: 1.5 }), "heavy.slots", "1.5")
  throwsAt(() => remoteSettings({ ...REMOTE_MIN, host: "-oProxy" }), "remote.host", '"-oProxy"')
  throwsAt(() => remoteSettings({ ...REMOTE_MIN, when: "later" }), "remote.when", '"later"')
  throwsAt(() => adrDirs({ adr: { dirs: { core: "/" } } }), "adr.dirs.core", '"/"')
  throwsAt(() => contractSettings({ contracts: { merge_command: " ", paths: "x" } }), "contracts.merge_command", '" "')
  assert.throws(() => contractSettings({ contracts: { merge_command: "m", paths: "(" } }), /^Error: 설정 파일의 contracts\.paths 는 정규식으로 읽혀야 한다/)
  throwsAt(() => autoMergeConfig({ migrations: { watch: { core: ["db/", ""] } } }), "migrations.watch.core", '["db/",""]')
  throwsAt(() => dockerRules({ docker: { containers: [{ label: "k" }, { label: "=v" }] } }), "docker.containers[1].label", '"=v"')
  throwsAt(() => dockerRules({ docker: { images: [{ repository: "x", tag: 1 }] } }), "docker.images[0].tag", "1")
  throwsAt(() => testTimesSettings({ test_times: { samples: 3, min_samples: 4 } }), "test_times.min_samples", "4")
  throwsAt(() => sharedProjects({ docker: { shared_projects: ["fos-local", "fos-local*"] } }), "docker.shared_projects", '["fos-local","fos-local*"]')
})

test("빠진 짝 키와 모르는 키는 옮기기 전 순서대로 첫 하나를 알린다", () => {
  // host 가 빠지면 commands 값이 틀려도 host 를 먼저 알린다
  throwsAt(() => remoteSettings({ commands: "x" }), "remote.host", '{"commands":"x"}')
  throwsAt(() => remoteSettings({ host: "h" }), "remote.commands", '{"host":"h"}')
  throwsAt(() => contractSettings({ contracts: { paths: "x" } }), "contracts.merge_command", '{"paths":"x"}')
  throwsAt(() => compileHeavy({ zz: 1, aa: 2 }), "heavy.aa", "2")
  // migrations 의 모르는 키는 queue 값보다 먼저, migrations 의 틀린 값은 queue 값 뒤에 알린다
  throwsAt(() => autoMergeConfig({ queue: { auto_merge: "yes" }, migrations: { typo: 1 } }), "migrations.typo", "1")
  assert.throws(() => autoMergeConfig({ queue: { auto_merge: "yes" }, migrations: { blocked_after_sec: 0 } }), /queue\.auto_merge/)
})

test("null 은 키마다 옮기기 전처럼 거절하거나 생략과 같게 본다", () => {
  for (const key of Object.keys(CONFIG_KEYS.heavy)) assert.throws(() => compileHeavy({ [key]: null }), ConfigError, `heavy.${key}`)
  for (const key of Object.keys(CONFIG_KEYS.remote)) assert.throws(() => remoteSettings({ ...REMOTE_MIN, [key]: null }), ConfigError, `remote.${key}`)
  assert.throws(() => adrDirs({ adr: { dirs: null } }), ConfigError)
  assert.throws(() => contractSettings({ contracts: { merge_command: null, paths: "x" } }), ConfigError)
  for (const key of ["dirs", "watch", "before", "out_of_order"]) assert.throws(() => autoMergeConfig({ migrations: { [key]: null } }), ConfigError, `migrations.${key}`)
  assert.equal(autoMergeConfig({ migrations: { blocked_after_sec: null } }).blockedAfterSec, 3600)
  assert.deepEqual(dockerRules({ docker: { containers: null, images: null } }), { containers: [], images: [] })
  // 이미지 규칙의 keep 은 null 이면 기본 1 이고, 컨테이너 규칙의 label 은 null 을 거절한다
  assert.equal(dockerRules({ docker: { images: [{ repository: "x", keep: null }] } }).images[0].keep, 1)
  assert.throws(() => dockerRules({ docker: { containers: [{ label: null }] } }), ConfigError)
  assert.deepEqual(testTimesSettings({ test_times: { workflow: null, branch: "", artifact: "", format: null } }), BEFORE_TEST_TIMES)
  for (const key of ["file_sec", "samples"]) assert.throws(() => testTimesSettings({ test_times: { [key]: null } }), ConfigError, `test_times.${key}`)
})

test("show --all 과 참고 파일이 읽는 설명과 기본값은 옮기기 전 글자 그대로이고 null 을 받는 키에만 뜻이 붙는다", () => {
  // fixtures 파일은 옮기기 전 검사표(KEYS)의 doc 을 그대로 떠 둔 것이다. 키 순서도 show --all 의 행 순서라 함께 본다
  const before = JSON.parse(readFileSync(fileURLToPath(new URL("../../tests/fixtures/config-zone-pr3-docs.json", import.meta.url)), "utf8")) as Record<string, Record<string, Record<string, unknown>>>
  // 옮기기 전 판정 함수가 null 을 생략으로 봐 검사표도 받던 키다. 지금 뜻을 적는다
  const notes: Record<string, string> = {
    "migrations.blocked_after_sec": "기본값을 쓴다",
    "docker.containers": "빈 목록과 같다",
    "docker.images": "빈 목록과 같다",
    "docker.shared_projects": "빈 목록과 같다",
    "test_times.workflow": "기록 단계가 꺼진다",
    "test_times.branch": "저장소 기본 브랜치를 쓴다",
    "test_times.artifact": "기본값을 쓴다",
    "test_times.format": "기본값을 쓴다",
  }
  // 옮긴 뒤에 더한 키라 옮기기 전 글자가 없다
  const later = ["migrations.out_of_order", "heavy.memory_gb"]
  for (const section of MOVED) {
    assert.deepEqual(
      Object.keys(CONFIG_KEYS[section]).filter((key) => !later.includes(`${section}.${key}`)),
      Object.keys(before[section]),
      section,
    )
    for (const key of Object.keys(before[section])) {
      const path = `${section}.${key}`
      const expected = Object.hasOwn(notes, path) ? { ...before[section][key], nullNote: notes[path] } : before[section][key]
      assert.deepEqual(docOf(section as Section, key), expected, path)
    }
  }
  const row = showAllRows({ docker: { containers: null } }, "docker").find((r) => r.key === "docker.containers")!
  assert.equal(row.current, "null (빈 목록과 같다)")
})

test("하위 경로를 orch config set 으로 고치던 키는 옮긴 뒤에도 아는 경로다", () => {
  assert.equal(knownPath(["adr", "dirs", "core"]), "known")
  assert.equal(knownPath(["migrations", "dirs", "core"]), "known")
  assert.equal(knownPath(["migrations", "watch", "core"]), "known")
  assert.equal(knownPath(["migrations", "before", "core"]), "known")
  assert.equal(knownPath(["migrations", "blocked_after_sec", "x"]), "unknown")
  assert.equal(knownPath(["heavy", "weights", "gradlew"]), "unknown")
  assert.equal(knownPath(["docker", "containers", "x"]), "unknown")
})

test("null 을 받는 키에 명시한 null 은 orch init 정리 후보가 아니다", async () => {
  const repo = makeRepo({}, { orch: { config: { docker: { containers: null }, test_times: { workflow: null }, migrations: { blocked_after_sec: null } } } })
  const done = await initScript(repo, ["--json"], "[]")
  const cleanup = (JSON.parse(done.stdout).proposal.cleanup as { path: string }[]).map((c) => c.path)
  assert.deepEqual(cleanup, [])
})
