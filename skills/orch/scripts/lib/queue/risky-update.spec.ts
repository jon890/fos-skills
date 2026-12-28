// up_to_date_when risky 에서 뒤처진 PR 을 최신화해야 하는지 정하는 판정을 직접 불러 본다. git 은 메모리 가짜가 답하고 프로세스를 띄우지 않는다.
// 라벨, 봇 예외, 머지 직전의 재확인은 큐를 끝까지 돌리는 queue/steps/carry.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import type { Runner } from "../proc.ts"
import { riskyUpdate } from "./risky-update.ts"

const text = (first = "줄 1", last = "줄 12") => [first, ...Array.from({ length: 10 }, (_, i) => `줄 ${i + 2}`), last].join("\n") + "\n"

// 갈라진 뒤 PR 은 mine 을, 기준 브랜치는 theirs 를 커밋했다. 값이 null 이면 지운다
function world(t: TestContext, mine: Record<string, string | null>, theirs: Record<string, string | null>) {
  const repo = realpathSync(tempDir("risky-update-", t))
  const memory = new MemoryGit()
  const git = (...args: string[]): string => {
    const done = memory.run(args, { cwd: repo })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const commit = (files: Record<string, string | null>): string => {
    for (const [file, body] of Object.entries(files)) {
      if (body === null) rmSync(join(repo, file))
      else {
        mkdirSync(dirname(join(repo, file)), { recursive: true })
        writeFileSync(join(repo, file), body)
      }
    }
    git("add", "-A")
    git("commit", "-q", "-m", "작업")
    return git("rev-parse", "HEAD")
  }
  git("init", "-q", "-b", "main", repo)
  commit({ "lib/a.ts": text(), "lib/b.ts": "b\n" })
  git("checkout", "-q", "-b", "feat")
  const head = commit(mine)
  git("checkout", "-q", "main")
  const base = commit(theirs)
  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { verification_carry_over: { enabled: true, reverify_paths: ["src/auth/**"] } } }))
  // broken 이 고른 git 명령만 실패한다
  return (broken: (argv: string[]) => boolean = () => false) => {
    const runner: Runner = (argv, opts = {}) => {
      assert.equal(argv[0], "git", "git 밖의 명령을 부르지 않는다")
      if (broken(argv)) return { code: 128, stdout: "", stderr: "깨졌다\n", timedOut: false }
      return memory.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
    }
    const target = { repo, number: 1, head, base: "main", branch: "feat", host: "github.com", slug: "o/r", draft: false }
    return withRun(runner, () => riskyUpdate(target, base))
  }
}

test("위험한 경로와 관계없는 PR 은 뒤처졌어도 최신화를 요구하지 않는다", async (t) => {
  assert.equal(await world(t, { "lib/a.ts": text("PR") }, { "lib/b.ts": "기준\n" })(), null)
})

test("PR 이 고친 파일을 기준 브랜치가 위험한 폴더로 옮겼으면, 합친 결과를 보고 최신화를 요구한다", async (t) => {
  const why = await world(t, { "lib/a.ts": text("PR") }, { "lib/a.ts": null, "src/auth/a.ts": text() })()
  assert.equal(why, "위험한 경로를 바꿨다: src/auth/a.ts")
})

test("PR 이 바꾼 파일을 읽지 못하면 위험한 PR 로 보고 최신화를 요구한다. 어느 단계에서 실패해도 같다", async (t) => {
  const ask = world(t, { "lib/a.ts": text("PR") }, { "lib/b.ts": "기준\n" })
  for (const [name, broken] of [
    ["갈라진 커밋 조회", (argv) => argv.includes("merge-base")],
    ["합치기", (argv) => argv.includes("merge-tree")],
    ["합친 결과의 파일 목록", (argv) => argv.includes("diff") && argv.indexOf("--no-renames") < argv.indexOf("-z") && argv.indexOf("-z") < argv.indexOf("--name-only")],
  ] as [string, (argv: string[]) => boolean][])
    assert.match((await ask(broken)) ?? "요구하지 않음", /바꾼 파일을 읽지 못했거나/, name)
})

test("기준 브랜치와 충돌하는 PR 은 위험한 경로를 바꾸지 않았어도 최신화를 요구한다", async (t) => {
  assert.match((await world(t, { "lib/a.ts": text("PR") }, { "lib/a.ts": text("기준") })()) ?? "요구하지 않음", /기준 브랜치와 충돌한다/)
})
