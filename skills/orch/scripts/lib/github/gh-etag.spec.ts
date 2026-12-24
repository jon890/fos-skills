// 조건부 요청(gh-etag.ts)을 가짜 gh 로 본다. 가짜는 If-None-Match 가 지금 본문의 ETag 와 같으면 gh 처럼 종료 코드 1 과 `gh: HTTP 304` 를 낸다
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { ghRestWorld, restPull } from "../../../tests/helpers/gh-rest-world.ts"
import { conditionalPath, ETAG_KEEP_MS, ETAG_MAX_BYTES, ETAG_MAX_ENTRIES, ETAG_MAX_TOTAL_BYTES, etagKey, readEtag, splitHeaders, writeEtag } from "./gh-etag.ts"
import { gh } from "./gh.ts"

const PATH = "repos/o/r/pulls/7"
const args = ["api", "--hostname", "github.com", PATH]
const fresh = (world: ReturnType<typeof ghRestWorld>, call = args) => world.run(() => gh(call, { cwd: world.repo, cache: false }))
const files = (world: ReturnType<typeof ghRestWorld>) => {
  const dir = join(world.repo, ".orch/state/gh/cache")
  return readdirSync(dir)
    .filter((name) => name.startsWith("etag-"))
    .map((name) => join(dir, name))
}

test("캐시를 끈 조회도 바뀌지 않았으면 304 로 앞 본문을 받고, 바뀌면 새 본문을 받는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(PATH, restPull(7))
  const first = fresh(world)
  assert.deepEqual(JSON.parse(first.stdout), restPull(7), "응답 머리말은 떼고 본문만 낸다")
  assert.deepEqual(fresh(world), first)
  assert.deepEqual([world.count("rest"), world.count("notModified")], [1, 1])
  world.rest.set(PATH, restPull(7, { title: "새 제목" }))
  assert.equal(JSON.parse(fresh(world).stdout).title, "새 제목")
  assert.equal(JSON.parse(fresh(world).stdout).title, "새 제목")
  assert.deepEqual([world.count("rest"), world.count("notModified")], [2, 2])
  const dir = join(world.repo, ".orch/state/gh/logs")
  const rows = readFileSync(join(dir, readdirSync(dir)[0]), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    rows.map((row) => row.notModified === true),
    [false, true, false, true],
  )
  assert.ok(rows.every((row) => row.cacheHit === false))
})

test("기록에는 ETag 와 본문만 적고, 깨졌으면 조건 없이 묻고, 보낸 기록 없이 304 가 오면 한 번만 다시 묻는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(PATH, restPull(7))
  fresh(world)
  const [file] = files(world)
  assert.doesNotMatch(readFileSync(file, "utf8"), /secret|Ratelimit|"one"/i)
  writeFileSync(file, "{깨진 기록")
  assert.equal(fresh(world).code, 0)
  assert.deepEqual([world.count("rest"), world.count("notModified")], [2, 0])
  writeFileSync(file, "{깨진 기록")
  world.alwaysNotModified = true
  world.calls.length = 0
  assert.equal(fresh(world).code, 1, "다시 물어도 304 면 실패로 돌려준다")
  assert.equal(world.calls.length, 2)
  assert.ok(world.calls.every((call) => !call.some((arg) => arg.startsWith("If-None-Match"))))
})

test("다른 계정, 호스트, 저장소, 질의의 본문을 돌려주지 않는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(PATH, restPull(7))
  world.rest.set("repos/a/b/pulls/7", restPull(7))
  fresh(world)
  process.env.GH_TOKEN = "two"
  fresh(world)
  fresh(world, ["api", "--hostname", "ghe.example.com", PATH])
  fresh(world, ["api", "--hostname", "github.com", "repos/a/b/pulls/7"])
  assert.equal(world.count("notModified"), 0)
  assert.equal(new Set([etagKey("a", "h", "p?x=1"), etagKey("a", "h", "p?x=2"), etagKey("b", "h", "p?x=1"), etagKey("a", "g", "p?x=1")]).size, 4)
})

test("캐시를 끈 실행(ORCH_GH_CACHE=0)은 기록하지 않고 원래 인자로 부른다", (t) => {
  const world = ghRestWorld(t, { ORCH_GH_CACHE: "0" })
  world.rest.set(PATH, restPull(7))
  fresh(world)
  assert.deepEqual(world.calls, [["rest", ...args]])
})

test("단일 쪽 읽기만 조건부로 묻는다", () => {
  const path = (...rest: string[]) => conditionalPath(["api", "--hostname", "h", ...rest])
  for (const one of [
    "pulls/7",
    "pulls?state=open&per_page=100",
    "pulls/7/files?per_page=100",
    "commits/abc/check-runs?per_page=100&page=2",
    "commits/abc/status?per_page=100",
    "actions/runs?head_sha=abc&per_page=100",
  ])
    assert.equal(path(`repos/o/r/${one}`), `repos/o/r/${one}`)
  assert.equal(path("repos/o/r/pulls/7/files", "--paginate"), null)
  assert.equal(path("repos/o/r/pulls/7", "--jq", ".state"), null)
  assert.equal(path("-X", "PUT", "repos/o/r/pulls/7/update-branch"), null)
  assert.equal(path("repos/o/r/actions/jobs/1/logs"), null)
  assert.equal(path("rate_limit"), null)
  assert.equal(conditionalPath(["pr", "view", "7"]), null)
})

test("기록은 크기, 개수, 보관 기간의 상한을 지킨다", (t) => {
  const root = tempDir("gh-etag-", t)
  const record = { etag: '"x"', body: "{}" }
  writeEtag(root, "big", { ...record, body: "x".repeat(ETAG_MAX_BYTES + 1) })
  assert.equal(readEtag(root, "big"), null)
  const now = Date.now()
  writeEtag(root, "old", record, now)
  assert.deepEqual(readEtag(root, "old", now), record)
  assert.equal(readEtag(root, "old", now + ETAG_KEEP_MS), null, "보관 기간이 지났다")
  mkdirSync(join(root, "cache"), { recursive: true })
  for (let i = 0; i < ETAG_MAX_ENTRIES; i++) {
    const file = join(root, "cache", `etag-${i}.json`)
    writeFileSync(file, "{}")
    utimesSync(file, now / 1000 - 1000 - i, now / 1000 - 1000 - i)
  }
  writeEtag(root, "new", record, now)
  const names = readdirSync(join(root, "cache"))
  assert.equal(names.length, ETAG_MAX_ENTRIES)
  assert.ok(names.includes("etag-new.json") && !names.includes(`etag-${ETAG_MAX_ENTRIES - 1}.json`))
})

test("PR 100개가 든 목록도 기록해 두 번째는 304 로 읽는다", (t) => {
  const world = ghRestWorld(t)
  const path = "repos/o/r/pulls?state=open&per_page=100"
  const rows = Array.from({ length: 100 }, (_, i) => restPull(i + 1, { body: "본문".repeat(6000) }))
  world.rest.set(path, rows)
  const call = ["api", "--hostname", "github.com", path]
  fresh(world, call)
  assert.equal(JSON.parse(fresh(world, call).stdout).length, 100)
  assert.deepEqual([world.count("rest"), world.count("notModified")], [1, 1])
})

test("큰 기록이 쌓이면 모두 더한 크기의 상한까지만 남기고 오래된 것부터 지운다", (t) => {
  const root = tempDir("gh-etag-", t)
  const now = Date.now()
  const each = ETAG_MAX_BYTES - 1
  const fits = Math.floor(ETAG_MAX_TOTAL_BYTES / ETAG_MAX_BYTES)
  for (let i = 0; i < fits + 2; i++) {
    writeEtag(root, String(i), { etag: '"x"', body: "x".repeat(each) }, now)
    const file = join(root, "cache", `etag-${i}.json`)
    utimesSync(file, now / 1000 - 1000 + i, now / 1000 - 1000 + i)
  }
  const kept = readdirSync(join(root, "cache"))
  assert.ok(kept.length <= fits && kept.length >= fits - 1, String(kept))
  assert.ok(kept.includes(`etag-${fits + 1}.json`) && !kept.includes("etag-0.json"))
})

test("머리말을 뗀 본문은 빈 줄이 든 글도 그대로다", () => {
  assert.deepEqual(splitHeaders('HTTP/2.0 200 OK\nEtag: "x"\r\n\r\n{"body":1}\n\n끝'), { head: 'HTTP/2.0 200 OK\nEtag: "x"', body: '{"body":1}\n\n끝' })
  assert.deepEqual(splitHeaders("{}\n\n"), { head: "", body: "{}\n\n" })
})
