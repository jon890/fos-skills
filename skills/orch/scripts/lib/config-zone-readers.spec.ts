// pipeline 절을 읽는 명령이 타입 구역(core/config-zone.ts)으로 옮긴 뒤에도 옮기기 전과 같은 값을 받는지 본다.
// 기본값은 옮기기 전 코드의 값을 글자로 고정한다. 표의 값과 비교하면 같은 출처라 표가 틀려도 통과하기 때문이다.
// 프로세스를 띄우지 않는다. 설정 읽기는 이 프로세스에서 함수로 부르고, git 은 저장소 밖으로 답하는 가짜(tests/helpers/repo-git.ts)다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { after, before, test as nodeTest } from "node:test"
import { fileURLToPath } from "node:url"
import { PIPELINE } from "../core/config-keys.ts"
import { openPrLimit } from "../core/open-pr-limit.ts"
import { refreshSettings } from "../core/refresh.ts"
import { ConfigError } from "./config.ts"
import type { Config } from "./config.ts"
import { watchAuthors } from "./github/gh.ts"
import { movementSettings } from "./advance/movement.ts"
import { context } from "../loop/steps/context.ts"
import { withRun } from "./proc.ts"
import type { Runner } from "./proc.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"

const scripts = fileURLToPath(new URL("../", import.meta.url))
const saved = { ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }
let tmp: string
let n = 0
let refused: string[][] = []

const refuse: Runner = (argv) => {
  refused.push(argv)
  return { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
}

// 테스트 몸통을 가짜 실행 안에서 부른다. 임시 저장소에는 .git 이 없어 git 은 저장소 밖으로 답한다
function test(name: string, body: () => void): void {
  nodeTest(name, () => {
    refused = []
    withRun(repoGit(refuse), body)
    assert.deepEqual(refused, [], "가짜가 답하지 않은 명령을 띄우려 했다")
  })
}

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "config-zone-readers-")))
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

const loopValues = (repo: string) => {
  const ctx = context(repo, undefined, undefined)
  return {
    tickSec: ctx.tickSec,
    slowSec: ctx.slowSec,
    digestSec: ctx.digestSec,
    requestAckSec: ctx.requestAckSec,
    stallTicks: ctx.stallTicks,
    stallErrorRetries: ctx.stallErrorRetries,
    watchAuthors: ctx.watchAuthors,
  }
}

// 옮기기 전 코드(loop/steps/context.ts, lib/advance/movement.ts, core/refresh.ts, lib/github/gh.ts)의 기본값
const BEFORE = { tickSec: 300, slowSec: null, digestSec: 1800, requestAckSec: 1800, stallTicks: { error: 2, idle: 0 }, stallErrorRetries: 3, watchAuthors: [] }

test("빈 설정으로 읽는 명령은 옮기기 전과 같은 기본값을 받는다", () => {
  const repo = repoWith({})
  assert.deepEqual(loopValues(repo), BEFORE)
  assert.deepEqual(movementSettings(repo), { idleMin: 30, exited: true })
  assert.equal(refreshSettings({}).slots, 0)
  assert.deepEqual(watchAuthors({}), [])
})

test("표의 value 기본값은 실제 읽는 함수가 쓰는 값과 같다", () => {
  // main_repos 는 lib/coordinator/main-coordinator.ts 가 표 밖에서 읽어 대조하지 않는다
  const actual: Record<string, unknown> = {
    tick_sec: BEFORE.tickSec,
    digest_sec: BEFORE.digestSec,
    request_ack_sec: BEFORE.requestAckSec,
    stall_ticks: BEFORE.stallTicks,
    stall_error_retries: BEFORE.stallErrorRetries,
    idle_min: 30,
    idle_exited: true,
    refresh_slots: 0,
    max_open_prs: openPrLimit({}),
    fragment_prs: context(repoWith({}), undefined, undefined).fragmentPrs,
  }
  for (const [key, def] of Object.entries(PIPELINE)) {
    if (def.default.kind !== "value" || key === "main_repos") continue
    assert.ok(Object.hasOwn(actual, key), `${key} 의 읽는 쪽 대조가 없다`)
    assert.deepEqual(def.default.value, actual[key], key)
  }
})

test("null 을 생략으로 읽던 키는 null 이어도 기본값이고, 거절하던 키는 설정 오류다", () => {
  const nulls = repoWith({ pipeline: { tick_sec: null, slow_sec: null, digest_sec: null, request_ack_sec: null, stall_error_retries: null, idle_min: null, idle_exited: null, refresh_slots: null } })
  assert.deepEqual(loopValues(nulls), BEFORE)
  assert.deepEqual(movementSettings(nulls), { idleMin: 30, exited: true })
  assert.equal(refreshSettings({ pipeline: { refresh_slots: null } }).slots, 0)
  for (const key of ["stall_ticks", "watch_authors"]) {
    assert.throws(() => context(repoWith({ pipeline: { [key]: null } }), undefined, undefined), ConfigError, key)
  }
  assert.throws(() => refreshSettings({ pipeline: { refresh_slots: 1, refresh_worker_paths: null } }), ConfigError)
})

test("최신화를 끈 저장소는 refresh_worker_paths 가 틀려도 읽지 않는다", () => {
  assert.equal(refreshSettings({ pipeline: { refresh_slots: 0, refresh_worker_paths: "(" } }).slots, 0)
  assert.throws(() => refreshSettings({ pipeline: { refresh_slots: 1, refresh_worker_paths: "(" } }), /설정 파일의 pipeline\.refresh_worker_paths 는 정규식으로 읽혀야 한다/)
})

test("실행 중에 설정 파일을 고치면 다음 읽기부터 새 값이다", () => {
  const repo = repoWith({ pipeline: { digest_sec: 60 } })
  assert.equal(context(repo, undefined, undefined).digestSec, 60)
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ pipeline: { digest_sec: 90 } }))
  assert.equal(context(repo, undefined, undefined).digestSec, 90)
})

// 정적 import 만 따라간다. 실행 중 불러오기(import())는 지금 허용 목록대로 둔다
function staticImports(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen
  seen.add(file)
  const text = readFileSync(file, "utf8")
  for (const match of text.matchAll(/^\s*(?:import|export)\s+(type\s+)?[^;'"]*?from\s*['"]([^'"]+)['"]/gm)) {
    const name = match[2]
    if (match[1]) continue
    if (name.startsWith(".")) staticImports(resolve(dirname(file), name), seen)
    else seen.add(name)
  }
  return seen
}

test("루프, worker 띄우기, 설정 읽기의 정적 import 는 검사표와 zod 에 닿지 않는다", () => {
  for (const entry of ["loop/orch-loop.ts", "worker/launch-worker.ts", "lib/config.ts"]) {
    const found = staticImports(join(scripts, entry))
    assert.ok(!found.has("zod"), `${entry} 가 zod 에 닿는다`)
    assert.ok(![...found].some((file) => file.endsWith("core/config-schema.ts")), `${entry} 가 검사표에 닿는다`)
  }
})

// 실행 중 닿는 모든 import 다. 정적 import, 값 없는 import('./x.ts' 꼴), 글자로 적은 실행 중 불러오기(import('...'))를 따라간다
function runtimeImports(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen
  seen.add(file)
  const text = readFileSync(file, "utf8")
  const names = [
    ...[...text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;'"]*?from\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]),
    ...[...text.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]),
    ...[...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
  ]
  for (const name of names) {
    if (name.startsWith(".")) runtimeImports(resolve(dirname(file), name), seen)
    else seen.add(name)
  }
  return seen
}

// zod 가 없는 번들(설치본은 node_modules 를 싣지 않는다)에서도 루프 설정 읽기가 도는지는, 그 읽기가 실행 중 zod 에 닿지 않는 것으로 본다
test("zod 를 찾지 못하는 번들에서도 루프 설정을 읽고, 틀린 값은 설정 오류다", () => {
  const found = runtimeImports(join(scripts, "loop/steps/context.ts"))
  assert.ok(!found.has("zod"), "루프 설정 읽기가 실행 중 zod 에 닿는다")
  assert.ok(![...found].some((file) => file.endsWith("core/config-schema.ts")), "루프 설정 읽기가 실행 중 검사표에 닿는다")
  assert.equal(context(repoWith({ pipeline: { tick_sec: 45 } }), undefined, undefined).tickSec, 45)
  assert.throws(
    () => context(repoWith({ pipeline: { tick_sec: -1 } }), undefined, undefined),
    (e: Error) => e instanceof ConfigError && /설정 파일의 pipeline\.tick_sec 는 양수여야 한다: -1/.test(e.message) && !/ERR_MODULE_NOT_FOUND|zod/.test(e.message),
  )
})
