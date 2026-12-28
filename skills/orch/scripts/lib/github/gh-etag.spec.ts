// 조건부 요청(gh-etag.ts)을 가짜 gh 로 본다. 가짜는 If-None-Match 가 지금 본문의 ETag 와 같으면 gh 처럼 종료 코드 1 과 `gh: HTTP 304` 를 낸다
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { ghRestWorld, restPull } from "../../../tests/helpers/gh-rest-world.ts"
import { conditionalList, conditionalPath, ETAG_KEEP_MS, ETAG_MAX_BYTES, ETAG_MAX_ENTRIES, ETAG_MAX_TOTAL_BYTES, etagKey, readEtag, splitHeaders, writeEtag } from "./gh-etag.ts"
import { withRun } from "../proc.ts"
import { gh } from "./gh.ts"
import { github } from "./port.ts"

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
    "actions/workflows/review.yml/runs?status=queued&per_page=100&page=1",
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

// PR 마다 PR, 체크 실행, 커밋 상태, 실행 목록을 묻는다(머지 전 검사 한 번이 묻는 주소). 상한이 200개일 때는 240개를 차례로 돌면 다시 묻기 전에 모두 지워져 304 가 한 번도 없었다
test("열린 PR 60개의 조회를 차례로 두 번 돌면 바뀌지 않은 둘째 바퀴는 REST 한도를 쓰지 않는다", (t) => {
  const world = ghRestWorld(t)
  for (let n = 1; n <= 60; n++) {
    const sha = String(n).padStart(40, "a")
    world.rest.set(`repos/o/r/pulls/${n}`, restPull(n, { head: { sha } }))
    world.rest.set(`repos/o/r/commits/${sha}/check-runs?per_page=100`, { total_count: 0, check_runs: [] })
    world.rest.set(`repos/o/r/commits/${sha}/status?per_page=100`, { total_count: 0, statuses: [] })
    world.rest.set(`repos/o/r/actions/runs?head_sha=${sha}&per_page=100`, { total_count: 0, workflow_runs: [] })
  }
  const round = () => {
    world.calls.length = 0
    for (const path of world.rest.keys()) fresh(world, ["api", "--hostname", "github.com", path])
    return { rest: world.count("rest"), notModified: world.count("notModified") }
  }
  assert.deepEqual(round(), { rest: 240, notModified: 0 })
  assert.deepEqual(round(), { rest: 0, notModified: 240 })
})

test("리뷰 워크플로를 기다리며 되풀이해 묻는 실행 목록은 바뀌지 않았으면 REST 한도를 쓰지 않고, 새 실행이 생기면 바로 보인다", (t) => {
  const world = ghRestWorld(t)
  const path = "repos/o/r/actions/workflows/review.yml/runs?status=queued&per_page=100&page=1"
  world.rest.set(path, { total_count: 0, workflow_runs: [] })
  const ask = () => world.run(() => github().checks.reviewRuns({ host: "github.com", slug: "o/r" }, { workflow: "review.yml", status: "queued", perPage: 100, page: 1 }, { cwd: world.repo }))
  const runs = () => {
    const got = ask()
    assert.ok(got.ok)
    return (got.value as { workflow_runs: { id: number }[] }).workflow_runs.map((run) => run.id)
  }
  assert.deepEqual([runs(), runs(), runs()], [[], [], []])
  assert.deepEqual([world.count("rest"), world.count("notModified")], [1, 2])
  world.rest.set(path, { total_count: 1, workflow_runs: [{ id: 7, status: "queued" }] })
  assert.deepEqual(runs(), [7])
})

// 무엇을 바꾸는지 모르는 쓰기(gh-scope.ts 의 writeScopes 가 null). 실제로 부르는 것 가운데 하나다
const RERUN = "repos/o/r/actions/runs/5/rerun-failed-jobs"

const rerun = (world: ReturnType<typeof ghRestWorld>) => {
  world.rest.set(RERUN, {})
  const done = world.run(() => github().checks.rerunFailed({ host: "github.com", slug: "o/r" }, 5, { cwd: world.repo }))
  assert.ok(done.ok)
}

test("무엇을 바꾸는지 모르는 쓰기 뒤의 첫 조회는 캐시로 답하지 않고 조건부로 다시 묻고, 바뀌지 않았으면 REST 한도를 쓰지 않는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(PATH, restPull(7))
  const shared = () => world.run(() => gh(args, { cwd: world.repo }))
  const first = shared()
  assert.deepEqual(shared(), first)
  assert.deepEqual([world.count("rest"), world.count("notModified")], [1, 0], "쓰기 전에는 일반 캐시로 답한다")
  rerun(world)
  world.calls.length = 0
  assert.deepEqual(shared(), first)
  assert.deepEqual([world.count("rest"), world.count("notModified")], [0, 1])
  assert.ok(world.calls[0].some((arg) => arg.startsWith("If-None-Match: ")))
})

test("무엇을 바꾸는지 모르는 쓰기가 값을 바꿨으면 기록이 남아 있어도 첫 조회부터 새 본문을 받는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(PATH, restPull(7))
  const shared = () => world.run(() => gh(args, { cwd: world.repo }))
  shared()
  rerun(world)
  assert.equal(files(world).length, 1, "조건부 요청의 기록이 남는다")
  world.rest.set(PATH, restPull(7, { title: "새 제목" }))
  assert.equal(JSON.parse(shared().stdout).title, "새 제목")
  assert.equal(JSON.parse(fresh(world).stdout).title, "새 제목")
})

test("무엇을 바꾸는지 모르는 쓰기는 조건부 요청의 기록만 남기고 일반 캐시, 범위 표시, 임시 파일, 깨진 파일, 보관 기간이 지난 기록을 지운다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(PATH, restPull(7))
  world.run(() => gh(args, { cwd: world.repo }))
  const [record] = files(world)
  const dir = join(record, "..")
  assert.equal(readdirSync(dir).length, 2, "일반 캐시와 기록이 하나씩 있다")
  const old = Date.now() / 1000 - ETAG_KEEP_MS / 1000 - 1
  for (const name of ["scope-pr-7", `${basename(record)}.123.tmp`, "abc.json.123.tmp", "broken.json", "etag-old.json"]) writeFileSync(join(dir, name), "{깨진 파일")
  utimesSync(join(dir, "etag-old.json"), old, old)
  mkdirSync(join(dir, "folder"))
  writeFileSync(join(dir, "folder/one"), "")
  rerun(world)
  assert.deepEqual(readdirSync(dir), [basename(record)])
})

test("무엇을 바꾸는지 모르는 쓰기가 캐시 파일을 하나씩 지우지 못하면 기록까지 통째로 비우고, 다음 조회는 조건 없이 묻는다", (t) => {
  const world = ghRestWorld(t)
  world.rest.set(PATH, restPull(7))
  world.run(() => gh(args, { cwd: world.repo }))
  const dir = join(files(world)[0], "..")
  // 폴더라서 기록 정리가 파일로 지우지 못한다
  mkdirSync(join(dir, "etag-old.json"))
  utimesSync(join(dir, "etag-old.json"), 1, 1)
  rerun(world)
  assert.deepEqual(readdirSync(dir), [])
  world.calls.length = 0
  assert.equal(fresh(world).code, 0)
  assert.deepEqual([world.count("rest"), world.count("notModified")], [1, 0])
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

const COMMIT_PULLS = "repos/o/r/commits/abc/pulls?per_page=100"
const listCall = ["api", "--hostname", "github.com", COMMIT_PULLS, "--paginate", "--slurp"]

test("한 쪽에 다 드는 이어 읽기는 첫 쪽만 조건부로 묻고, 바뀌지 않았으면 REST 한도를 쓰지 않는다", (t) => {
  const world = ghRestWorld(t)
  const read = () => world.run(() => github().repos.rest("github.com", COMMIT_PULLS, { cwd: world.repo, cache: false }, true))
  world.rest.set(COMMIT_PULLS, [{ number: 1 }])
  assert.deepEqual([read(), read()], Array(2).fill({ ok: true, value: [[{ number: 1 }]] }), "쪽마다 읽은 배열이라는 꼴은 그대로다")
  assert.deepEqual([world.count("rest"), world.count("notModified")], [1, 1])
  world.rest.set(COMMIT_PULLS, [{ number: 1 }, { number: 2 }])
  assert.deepEqual(read(), { ok: true, value: [[{ number: 1 }, { number: 2 }]] })
})

test("다음 쪽이 있는 목록은 적지 않고 끝까지 이어 읽는다", (t) => {
  const world = ghRestWorld(t)
  const whole = JSON.stringify([[{ number: 1 }], [{ number: 2 }]])
  const asked: string[][] = []
  const seen = withRun(
    (argv) => {
      if (argv[0] !== "gh") return { code: 128, stdout: "", stderr: "", timedOut: false }
      asked.push(argv.slice(1))
      const first = argv.includes("-i")
      return { code: 0, stdout: first ? `HTTP/2.0 200 OK\r\nEtag: "x"\r\nLink: <https://api.github.com/x?page=2>; rel="next"\r\n\r\n[{"number":1}]` : whole, stderr: "", timedOut: false }
    },
    () => gh(listCall, { cwd: world.repo, cache: false }),
  )
  assert.equal(seen.stdout, whole)
  assert.deepEqual(asked, [["api", "--hostname", "github.com", COMMIT_PULLS, "-i"], listCall])
  assert.deepEqual(files(world), [])
})

test("조건부로 물은 목록이 실패하면 머리말 없이 원래 실패를 준다", (t) => {
  const world = ghRestWorld(t)
  world.restFailure = { code: 1, stdout: 'HTTP/2.0 422 Unprocessable Entity\r\n\r\n{"message":"No commit found"}', stderr: "gh: No commit found (HTTP 422)\n", timedOut: false }
  const done = fresh(world, listCall)
  assert.deepEqual([done.code, done.stdout, done.stderr], [1, '{"message":"No commit found"}', "gh: No commit found (HTTP 422)\n"])
  assert.equal(world.calls.length, 1)
})

test("이어 읽기 가운데 커밋이 속한 PR 만 첫 쪽을 조건부로 묻고, PR 의 커밋과 파일은 전처럼 읽는다", () => {
  const list = (path: string, ...rest: string[]) => conditionalList(["api", "--hostname", "h", path, ...rest])
  assert.equal(list(COMMIT_PULLS, "--paginate", "--slurp"), COMMIT_PULLS)
  for (const one of ["pulls/7/commits", "pulls/7/files"]) assert.equal(list(`repos/o/r/${one}?per_page=100`, "--paginate", "--slurp"), null)
  assert.equal(list("repos/o/r/commits/abc/check-runs?per_page=100", "--paginate", "--slurp"), null, "배열이 아니다")
  assert.equal(list(COMMIT_PULLS, "--paginate", "--jq", ".[]"), null)
  assert.equal(list("repos/o/r/commits/abc/pulls", "--paginate", "--slurp"), null)
})

test("첫 쪽이 100개로 가득 찬 목록은 적지 않아, 다음 쪽이 생긴 것을 놓치지 않는다", (t) => {
  const world = ghRestWorld(t)
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ number: i }))
  for (const [n, kept] of [
    [100, 0],
    [99, 1],
  ]) {
    world.rest.set(COMMIT_PULLS, rows(n))
    assert.deepEqual(JSON.parse(fresh(world, listCall).stdout), [rows(n)])
    assert.equal(files(world).length, kept, `${n}개`)
  }
})

test("회사용 서버의 이어 읽기는 첫 쪽을 따로 묻지 않고 원래 인자 그대로 부른다", (t) => {
  const world = ghRestWorld(t)
  const asked: string[][] = []
  const call = ["api", "--hostname", "git.example.com", COMMIT_PULLS, "--paginate", "--slurp"]
  withRun(
    (argv) => {
      if (argv[0] === "gh") asked.push(argv.slice(1))
      return { code: 0, stdout: "[[]]", stderr: "", timedOut: false }
    },
    () => gh(call, { cwd: world.repo, cache: false }),
  )
  assert.deepEqual(asked, [call])
})
