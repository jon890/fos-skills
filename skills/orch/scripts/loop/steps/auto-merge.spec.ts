// 자동 머지가 기준 브랜치의 마이그레이션 번호를 읽는 부분만 본다. 틱 전체는 loop/orch-loop-auto-merge.spec.ts 가 본다
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { autoMergeConfig } from "../../core/auto-merge.ts"
import { withGitHub } from "../../lib/github/port.ts"
import { withRun } from "../../lib/proc.ts"
import type { Runner, RunResult } from "../../lib/proc.ts"
import { migrationContext } from "./auto-merge.ts"

const fail = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr, timedOut: false })

// 원격 main 에 file 을 둔 저장소. before 가 결과를 돌려주면 git 대신 그 값을 쓴다
function baseRead(t: Parameters<typeof tempDir>[1], file: string, before: (argv: string[]) => RunResult | undefined = () => undefined) {
  const root = realpathSync(tempDir("auto-merge-step-", t))
  const [origin, repo] = [join(root, "origin.git"), join(root, "a")]
  const memory = new MemoryGit()
  const git = (cwd: string, ...args: string[]): void => {
    const done = memory.run(args, { cwd })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
  }
  git(root, "init", "-q", "--bare", "-b", "main", origin)
  git(root, "init", "-q", "-b", "main", repo)
  git(repo, "remote", "add", "origin", origin)
  mkdirSync(join(repo, "db/api"), { recursive: true })
  writeFileSync(join(repo, file), "select 1;\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "작업")
  git(repo, "push", "-q", "origin", "main")
  const calls: string[][] = []
  const run: Runner = (argv, opts = {}) => {
    calls.push(argv)
    return before(argv) ?? { ...memory.run(argv.slice(1), { cwd: opts.cwd ?? repo, env: opts.env }), timedOut: false }
  }
  const autoMerge = autoMergeConfig({ migrations: { dirs: { api: "db/api" } } })
  const got = withGitHub(new MemoryGitHub(), () => withRun(run, () => migrationContext({ repo, autoMerge }, ["main"])))
  return { got, fetches: calls.filter((argv) => argv.includes("fetch")) }
}

test("기준 브랜치의 한글 이름 마이그레이션도 번호로 센다", (t) => {
  const { got } = baseRead(t, "db/api/V7__주문.sql")
  assert.deepEqual(got.ok && got.baseFiles.get("main")?.map((found) => [found.module, found.label]), [["api", "V7"]])
})

test("이름이 같은 태그를 받지 않게 브랜치 ref 를 적어 받는다", (t) => {
  const { fetches } = baseRead(t, "db/api/V7__a.sql")
  assert.deepEqual(
    fetches.map((argv) => argv.at(-1)),
    ["+refs/heads/main:refs/remotes/origin/main"],
  )
})

test("fetch 가 ref 잠금 충돌로 실패하면 다시 받고, 다른 실패는 바로 이유를 낸다", (t) => {
  let left = 1
  const lost = fail(`error: cannot lock ref 'refs/remotes/origin/main': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}\n`)
  const again = baseRead(t, "db/api/V7__a.sql", (argv) => (argv.includes("fetch") && left-- > 0 ? lost : undefined))
  assert.deepEqual([again.got.ok, again.fetches.length], [true, 2])
  const denied = baseRead(t, "db/api/V7__a.sql", (argv) => (argv.includes("fetch") ? fail("Permission denied (publickey).\n") : undefined))
  assert.match(denied.got.ok ? "" : denied.got.error, /origin main 를 받지 못했다.*Permission denied/)
  assert.equal(denied.fetches.length, 1)
})

test("기준 브랜치의 목록을 읽지 못하면 번호가 없다고 보지 않는다", (t) => {
  const { got } = baseRead(t, "db/api/V7__a.sql", (argv) => (argv.includes("ls-tree") ? fail("boom") : undefined))
  assert.match(got.ok ? "" : got.error, /db\/api 를 읽지 못했다/)
})
