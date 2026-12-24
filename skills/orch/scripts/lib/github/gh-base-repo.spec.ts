// 하루 기억하는 저장소 주소를 gh 의 기준 저장소가 바뀌면 다시 읽는지 본다. 실제 gh 와 git 은 부르지 않는다
import assert from "node:assert/strict"
import { mkdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeCommand, test } from "../../../tests/helpers/command-test.ts"
import { currentRunner, withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { gh } from "./gh-call.ts"

const ORIGIN = "remote.origin.url https://github.example/me/repo\n"
const UPSTREAM = "remote.upstream.url https://github.example/team/repo\n"

function setup(t: TestContext) {
  const repo = tempDir("gh-base-repo-", t)
  const set: Record<string, string | undefined> = {
    ORCH_DIR: join(repo, ".orch"),
    ORCH_MACHINE_DIR: join(repo, "machine"),
    ORCH_GH_CACHE: "1",
    ORCH_GH_CACHE_TTL_SECONDS: undefined,
    GH: undefined,
    GH_CONFIG_DIR: join(repo, "gh-config"),
  }
  let calls = 0
  set.GH = fakeCommand(join(repo, "gh"), () => ({ stdout: String(++calls) }))
  const saved = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(set)
  t.after(() => apply(saved))
  // remotes 는 git config 가 답하는 원격 설정이다
  const view = (remotes: Partial<RunResult>, fields = "url") => {
    const fallback = currentRunner()
    return withRun(
      (argv, opts) => (argv[3] === "config" ? { code: 0, stdout: "", stderr: "", timedOut: false, ...remotes } : fallback(argv, opts)),
      () => gh(["repo", "view", "--json", fields], { cwd: repo }).stdout,
    )
  }
  return { view, config: join(repo, "gh-config") }
}

test("원격 설정이 그대로면 저장소 주소를 다시 묻지 않는다", (t) => {
  const { view } = setup(t)
  assert.equal(view({ stdout: ORIGIN }), "1")
  assert.equal(view({ stdout: ORIGIN }), "1")
})

test("upstream 원격을 더하거나 gh repo set-default 로 기준을 바꾸면 하루가 지나지 않아도 저장소 주소를 다시 묻는다", (t) => {
  const { view } = setup(t)
  assert.equal(view({ stdout: ORIGIN }), "1")
  assert.equal(view({ stdout: ORIGIN + UPSTREAM }), "2")
  assert.equal(view({ stdout: `${ORIGIN}remote.origin.gh-resolved base\n${UPSTREAM}` }), "3")
  assert.equal(view({ stdout: ORIGIN }), "1", "원래 설정으로 돌아오면 앞서 읽은 주소를 쓴다")
})

test("원격 설정을 읽지 못하면 저장소 주소를 기억하지 않고 매번 묻는다", (t) => {
  const { view } = setup(t)
  const broken = { code: 128, stderr: "fatal: bad config line 1\n" }
  assert.equal(view(broken), "1")
  assert.equal(view(broken), "2")
})

test("다른 호스트에 로그인해 로그인 파일이 바뀌면 저장소 주소를 다시 묻는다", (t) => {
  const { view, config } = setup(t)
  const both = { stdout: ORIGIN + UPSTREAM }
  mkdirSync(config)
  writeFileSync(join(config, "hosts.yml"), "")
  utimesSync(join(config, "hosts.yml"), 1, 1)
  assert.equal(view(both), "1")
  assert.equal(view(both), "1")
  utimesSync(join(config, "hosts.yml"), 2, 2)
  assert.equal(view(both), "2")
})
