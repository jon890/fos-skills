// `orch doctor gh-usage` 가 인자와 기록을 읽지 못했을 때 0회로 내지 않는지 본다. gh-usage.ts 는 main 없이 읽힐 때 바로 돈다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"

const savedArgv = process.argv
afterEach(() => {
  process.argv = savedArgv
})

let calls = 0

function usage(args: string[], cwd: string) {
  return inProcess(
    async () => {
      process.argv = ["node", "gh-usage", ...args]
      // 같은 모듈을 두 번 읽으면 다시 돌지 않아 호출마다 주소를 바꾼다
      await import(new URL(`./gh-usage.ts?call=${++calls}`, import.meta.url).href)
      return Number(process.exitCode ?? 0)
    },
    { now: Date.parse("2026-01-02T12:00:00Z"), env: { ORCH_DIR: undefined }, cwd },
  )
}

function repoWithCalls(name: string, count: number): string {
  const repo = join(tempDir("gh-usage-"), name)
  mkdirSync(join(repo, ".orch/state/gh/logs"), { recursive: true })
  const row = JSON.stringify({ time: "2026-01-02T11:59:00Z", command: "api", cacheHit: false })
  writeFileSync(join(repo, ".orch/state/gh/logs/2026-01-02.jsonl"), `${row}\n`.repeat(count))
  return repo
}

test("--repo=DIR 로 준 저장소의 기록을 센다", async () => {
  const other = repoWithCalls("other", 3)
  const done = await usage([`--repo=${other}`], repoWithCalls("here", 1))
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stdout, /^GH-USAGE last-hour calls=3 /)
})

test("REST 목록과 304 를 GraphQL 목록과 일반 호출에서 나눠 센다", async () => {
  const repo = repoWithCalls("kinds", 1)
  const list = { command: "api", endpoint: "repos/*/*/pulls" }
  const rows = [
    { command: "pr list" },
    list,
    { ...list, notModified: true },
    { ...list, notModified: true },
    { ...list, cacheHit: true },
    { command: "api", endpoint: "repos/*/*/pulls/*", notModified: true },
    { ...list, rateLimited: true },
  ]
  writeFileSync(join(repo, ".orch/state/gh/logs/2026-01-02.jsonl"), rows.map((row) => `${JSON.stringify({ time: "2026-01-02T11:59:00Z", cacheHit: false, ...row })}\n`).join(""))
  const done = await usage(["--repo", repo], repo)
  assert.equal(
    done.stdout,
    "GH-USAGE last-hour calls=2 cache-hits=1 not-modified=3\n" +
      "GH-USAGE last-day calls=2 cache-hits=1 hit-rate=16.7% pr-list-calls=1 pr-list-hit-rate=0.0% not-modified=3 rest-pr-list-calls=1 rest-pr-list-not-modified=2 rest-pr-list-hit-rate=25.0%\n",
  )
})

test("모르는 옵션, 값 없는 --repo, 없는 폴더는 0회로 내지 않고 사용법 오류 2 다", async () => {
  const here = repoWithCalls("here", 1)
  for (const args of [["--rep0", here], ["--repo"], ["--repo", join(here, "nope")]]) {
    const done = await usage(args, here)
    assert.equal(done.code, 2, `${args.join(" ")}\n${done.stdout}`)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /gh-usage: /)
  }
})

test("있는 기록 파일을 읽지 못하면 0회로 내지 않고 1 이다", async () => {
  const repo = tempDir("gh-usage-")
  mkdirSync(join(repo, ".orch/state/gh/logs/2026-01-02.jsonl"), { recursive: true })
  const done = await usage(["--repo", repo], repo)
  assert.equal(done.code, 1, done.stdout)
  assert.equal(done.stdout, "")
  assert.match(done.stderr, /gh-usage: 호출 기록을 읽지 못했다/)
})
