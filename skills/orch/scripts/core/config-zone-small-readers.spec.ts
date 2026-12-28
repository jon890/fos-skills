// 읽는 곳이 하나인 작은 절(plugin, review, feedback, worker, hooks, knowledge, routing, issues, distribute)을 키 정의 표로 옮긴 뒤에도
// 읽는 명령이 옮기기 전과 같은 값과 거절을 받는지 본다. 기본값은 옮기기 전 코드의 값을 글자로 고정한다.
// 표의 값과 비교하면 같은 출처라 표가 틀려도 통과하기 때문이다.
// worker.commit_check 와 review.prepare 는 launch-worker-checks.spec.ts, launch-worker-review.spec.ts 가, require_frontmatter 는 spec-lint.spec.ts 가 CLI 로 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { fileURLToPath } from "node:url"
import { autoMergeConfig } from "./auto-merge.ts"
import { CONFIG_KEYS } from "./config-keys.ts"
import { docOf } from "./config-schema.ts"
import type { Section } from "./config.ts"
import { readKeys } from "./config-zone.ts"
import { repoDistribute } from "./distribute.ts"
import { ConfigError } from "../lib/config.ts"
import type { Config } from "../lib/config.ts"
import { eventTimeoutSec } from "../lib/coordinator/events.ts"
import { closeByConditions, issuesConfig } from "../lib/board/issues.ts"
import { configuredLayers, knowledgeSettings } from "../lib/records/knowledge.ts"
import { reviewSources } from "../lib/usage/routing-log.ts"
import { readonlyTools } from "../lib/advance/step-checks.ts"
import { checkPluginUpdates } from "../loop/lifecycle.ts"

const SMALL = ["hooks", "plugin", "review", "feedback", "routing", "worker", "issues", "distribute", "knowledge"] as const
const saved = { ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }
let tmp: string
let n = 0

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "config-zone-small-")))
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

function repoWith(config: Config): string {
  const repo = join(tmp, `repo-${n++}`)
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify(config))
  return repo
}

// 갱신을 부르면 true 다
async function updates(repo: string): Promise<boolean> {
  let called = false
  await checkPluginUpdates(
    repo,
    () => {},
    async () => {
      called = true
      return null
    },
  )
  return called
}

const knowledgeOf = (repo: string) => {
  const warnings: string[] = []
  return { settings: knowledgeSettings(repo, (line) => warnings.push(line)), layers: configuredLayers(repo, (line) => warnings.push(line)), warnings }
}

// 옮기기 전 코드(loop/lifecycle.ts, lib/advance/step-checks.ts, lib/records/knowledge.ts, lib/coordinator/events.ts, lib/board/issues.ts, core/distribute.ts)의 기본값
const BEFORE_KNOWLEDGE = { repo: null, search: null, timeoutSec: 20, staleDays: 365 }

test("빈 설정으로 읽는 명령은 옮기기 전과 같은 기본값을 받는다", async () => {
  const repo = repoWith({})
  assert.equal(await updates(repo), true)
  assert.deepEqual(readonlyTools(repo), [])
  assert.deepEqual(knowledgeOf(repo), { settings: BEFORE_KNOWLEDGE, layers: null, warnings: [] })
  assert.deepEqual(reviewSources({}), [])
  assert.deepEqual(reviewSources(undefined), [])
  assert.equal(eventTimeoutSec("tick", repo), 120)
  assert.equal(eventTimeoutSec("after-deploy", repo), 1800)
  assert.deepEqual(issuesConfig(repo), { enabled: false, scope: "feature", linkFromTask: false, project: null })
  assert.deepEqual(repoDistribute(undefined).value, { enabled: false, instances: null })
})

test("표의 value 기본값은 실제 읽는 함수가 쓰는 값과 같다", () => {
  const repo = repoWith({})
  const issues = issuesConfig(repo)
  const knowledge = knowledgeSettings(repo, () => {})
  // 옮기기 전 코드의 글자 값과 실제 함수의 값. commit_check, require_frontmatter 는 CLI 테스트가 보고 여기서는 글자 값만 고정한다
  const actual: Record<string, unknown> = {
    "plugin.auto_update": true,
    "worker.common": {},
    "worker.commit_check": true,
    "worker.readonly_tools": readonlyTools(repo),
    "worker.require_frontmatter": false,
    "knowledge.search_timeout_sec": knowledge.timeoutSec,
    "knowledge.stale_days": knowledge.staleDays,
    "issues.enabled": issues.enabled,
    "issues.scope": issues.scope,
    "issues.link_from_task": issues.linkFromTask,
    "issues.close_by_conditions": closeByConditions(repo) === "on",
    "distribute.enabled": repoDistribute(undefined).value.enabled,
  }
  for (const section of SMALL) {
    for (const [key, def] of Object.entries(CONFIG_KEYS[section])) {
      if (def.default.kind !== "value") continue
      const path = `${section}.${key}`
      assert.ok(Object.hasOwn(actual, path), `${path} 의 읽는 쪽 대조가 없다`)
      assert.deepEqual(def.default.value, actual[path], path)
    }
  }
})

test("show --all 과 참고 파일이 읽는 설명, 기본값, null 설명은 옮기기 전 글자 그대로다", () => {
  // fixtures 파일은 옮기기 전 검사표(KEYS)의 doc 을 그대로 떠 둔 것이다. 키 순서도 show --all 의 행 순서라 함께 본다
  const before = JSON.parse(readFileSync(fileURLToPath(new URL("../../tests/fixtures/config-zone-small-docs.json", import.meta.url)), "utf8")) as Record<string, Record<string, unknown>>
  for (const section of SMALL) {
    assert.deepEqual(Object.keys(CONFIG_KEYS[section]), Object.keys(before[section]), section)
    for (const key of Object.keys(before[section])) assert.deepEqual(docOf(section as Section, key), before[section][key], `${section}.${key}`)
  }
})

test("null 은 키마다 옮기기 전처럼 거절하거나 기본값이다", async () => {
  await assert.rejects(updates(repoWith({ plugin: { auto_update: null } })), ConfigError)
  assert.throws(() => readKeys({ worker: { commit_check: null } }, "worker", ["commit_check"]), ConfigError)
  assert.throws(() => readKeys({ review: { prepare: null } }, "review", ["prepare"]), ConfigError)
  assert.throws(() => eventTimeoutSec("tick", repoWith({ hooks: { timeouts: null } })), ConfigError)
  assert.deepEqual(readonlyTools(repoWith({ worker: { readonly_tools: null } })), [])
  assert.equal(readKeys({ worker: { require_frontmatter: null } }, "worker", ["require_frontmatter"]).require_frontmatter, false)
  const nulls = knowledgeOf(repoWith({ knowledge: { repo: null, search: null, search_timeout_sec: null, stale_days: null } }))
  assert.deepEqual(nulls.settings, BEFORE_KNOWLEDGE)
  // layers 의 null 은 문자열 목록이 아니라 경고 한 줄과 null 이다
  const layers = knowledgeOf(repoWith({ knowledge: { layers: null } }))
  assert.equal(layers.layers, null)
  assert.equal(layers.warnings.length, 1)
  assert.match(layers.warnings[0], /knowledge\.layers 가 문자열 목록이 아니라/)
  assert.deepEqual(reviewSources({ review_sources: null }), [])
})

test("너그럽게 읽던 값은 설정 오류 없이 옮기기 전과 같은 값이다", () => {
  assert.deepEqual(readonlyTools(repoWith({ worker: { readonly_tools: ["curl", 1] } })), ["curl"])
  assert.deepEqual(readonlyTools(repoWith({ worker: { readonly_tools: "curl" } })), [])
  assert.equal(readKeys({ worker: { require_frontmatter: "yes" } }, "worker", ["require_frontmatter"]).require_frontmatter, false)
  const loose = knowledgeOf(repoWith({ knowledge: { repo: " ctx ", search: [], search_timeout_sec: 0, stale_days: 1.5 } }))
  assert.deepEqual(loose.settings, { repo: "ctx", search: null, timeoutSec: 20, staleDays: 365 })
  const set = knowledgeOf(repoWith({ knowledge: { search: ["rg", "-l"], search_timeout_sec: 5, stale_days: 30, layers: [" team ", "org"] } }))
  assert.deepEqual(set.settings, { repo: null, search: ["rg", "-l"], timeoutSec: 5, staleDays: 30 })
  assert.deepEqual(set.layers, ["team", "org"])
  assert.deepEqual(reviewSources({ review_author: "bot", review_pattern: "", review_sources: [{ author: "b", kind: "badges" }] }), [
    { author: "bot", kind: "table" },
    { author: "b", kind: "badges" },
  ])
})

test("지금 거절하던 값은 한 꼴의 설정 오류다", async () => {
  await assert.rejects(updates(repoWith({ plugin: { auto_update: "yes" } })), { message: '설정 파일의 plugin.auto_update 는 true 나 false 여야 한다: "yes"' })
  assert.equal(await updates(repoWith({ plugin: { auto_update: false } })), false)
  assert.throws(() => readKeys({ worker: { commit_check: "no" } }, "worker", ["commit_check"]), { message: '설정 파일의 worker.commit_check 는 true 나 false 여야 한다: "no"' })
  assert.throws(() => readKeys({ review: { prepare: 3 } }, "review", ["prepare"]), { message: "설정 파일의 review.prepare 는 bash 명령 문자열이어야 한다: 3" })
  assert.throws(() => eventTimeoutSec("tick", repoWith({ hooks: { timeouts: [] } })), { message: "설정 파일의 hooks.timeouts 는 이벤트 이름에서 초로 가는 객체여야 한다: []" })
  assert.throws(() => eventTimeoutSec("tick", repoWith({ hooks: { timeouts: { zz: 1, tikc: 5 } } })), { message: "설정 파일의 hooks.timeouts.tikc 는 모르는 이벤트다: 5" })
  assert.throws(() => eventTimeoutSec("tick", repoWith({ hooks: { timeouts: { tick: 0 } } })), { message: "설정 파일의 hooks.timeouts.tick 는 양수(초)여야 한다: 0" })
  assert.throws(() => reviewSources({ review_sources: {} }), { message: "설정 파일의 routing.review_sources 는 목록이어야 한다: {}" })
  assert.throws(() => reviewSources({ typo: 1 }), { message: "설정 파일의 routing.typo 는 모르는 키다: 1" })
  assert.throws(() => readonlyTools(repoWith({ worker: { typo: 1 } })), { message: "설정 파일의 worker.typo 는 모르는 키다: 1" })
})

test("독립 리뷰 설정은 생략하면 값이 없고 bool 만 받으며, 켜고 꺼도 머지 전 검사의 리뷰 조건은 그대로다", () => {
  const read = (review: Config) => readKeys({ review }, "review", ["independent"]).independent
  assert.equal(read({}), undefined)
  assert.equal(read({ independent: true }), true)
  assert.equal(read({ independent: false }), false)
  assert.throws(() => read({ independent: "on" }), { message: '설정 파일의 review.independent 는 true 나 false 여야 한다: "on"' })
  for (const queue of [{}, { auto_review: { review_checks: ["claude-review"] } }]) {
    for (const independent of [true, false]) assert.deepEqual(autoMergeConfig({ queue, review: { independent } }), autoMergeConfig({ queue }))
  }
})

test("같은 절의 읽지 않는 키가 틀려도 읽는 키는 지나간다", () => {
  const repo = repoWith({ worker: { commit_check: "no", readonly_tools: ["curl"] } })
  assert.deepEqual(readonlyTools(repo), ["curl"])
  assert.equal(readKeys({ worker: { readonly_tools: 3, require_frontmatter: true } }, "worker", ["require_frontmatter"]).require_frontmatter, true)
  assert.equal(readKeys({ worker: { readonly_tools: 3, commit_check: false } }, "worker", ["commit_check"]).commit_check, false)
  // 같은 키 안에서도 지금처럼 부른 이벤트의 값만 본다. 폐기된 이벤트 이름은 모르는 이벤트가 아니다
  assert.equal(eventTimeoutSec("tick", repoWith({ hooks: { timeouts: { "after-merge": 0, "before-ready": 0, tick: 7 } } })), 7)
})

test("설정을 읽지 못하면 지식 후보는 경고하고 기본값으로 계속한다", () => {
  const broken = knowledgeOf(repoWith({ knowledge: { typo: 1 } }))
  assert.deepEqual(broken.settings, BEFORE_KNOWLEDGE)
  assert.equal(broken.layers, null)
  assert.equal(broken.warnings.length, 2)
  for (const line of broken.warnings) assert.match(line, /설정 파일의 knowledge\.typo 는 모르는 키다: 1/)
  // 이슈 추적은 지금처럼 절의 모르는 키를 보지 않는다(표 밖 읽기)
  assert.equal(issuesConfig(repoWith({ issues: { enabled: true, typo: 1 } })).enabled, true)
})
