// 핸들러의 orca 와 gh 가드(guard.ts 의 main)를 같은 프로세스에서 부른다. 진짜 실행 파일은 띄우지 않고 가짜 exec 가 받는다.
// 진짜 실행 파일이 stdin, stdout, stderr 를 물려받는 것(spawnSync 의 stdio: 'inherit')은 운영체제의 동작으로 본다.
// shim(확장자 없는 orca, gh)이 main 을 부르는 것은 shim 의 글로 본다.

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { gh } from "../github/gh.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { check, main } from "./guard.ts"
import type { Tool } from "./guard.ts"

const GUARD = import.meta.dirname
const SHIM = { orca: join(GUARD, "orca"), gh: join(GUARD, "gh") }

let tmp: string
const REAL = { orca: "/opt/real/orca", gh: "/opt/real/gh" }
// 가짜 exec 가 받은 호출. 테스트 전체에 쌓이므로 argv 로 찾는다
const execs: Array<{ tool: Tool; path: string; argv: string[] }> = []

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-guard-")))
})

after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

// 저장소 위치를 묻는 git 에는 저장소 밖이라고 답한다
const OUTSIDE: RunResult = { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n", timedOut: false }
const outsideGit = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => (argv[0] === "git" ? OUTSIDE : refuse(argv, opts))

// 진짜 실행 파일 자리의 가짜. gh view 는 3, 나머지는 0 으로 끝난다
function fakeExec(tool: Tool, path: string, argv: string[]): number {
  execs.push({ tool, path, argv })
  return tool === "gh" && argv.includes("view") ? 3 : 0
}

// shim 이 하듯 main 을 부른다. 환경은 shim 이 받는 핸들러 환경이다
async function shim(tool: Tool, argv: string[], env: Record<string, string | undefined> = {}) {
  const r = await inProcess(() => main(tool, argv, { exec: fakeExec }), {
    runner: outsideGit,
    env: { ORCH_REAL_ORCA: REAL.orca, ORCH_REAL_GH: REAL.gh, ORCH_REPO: tmp, ORCH_DIR: join(tmp, ".orch"), ORCH_GH_BUDGET_PARENT: undefined, ...env },
  })
  assert.deepEqual(r.spawned, [])
  return r
}

function called(tool: Tool, argv: string[]): boolean {
  return execs.some((call) => call.tool === tool && call.path === REAL[tool] && JSON.stringify(call.argv) === JSON.stringify(argv))
}

describe("shim", () => {
  for (const tool of ["orca", "gh"] as const) {
    test(`${tool} shim 은 같은 폴더의 guard.ts 를 읽어 ${tool} 와 받은 인자로 main 을 부르고 그 값을 종료 코드로 둔다`, () => {
      const source = readFileSync(SHIM[tool], "utf8")
      assert.match(source, /join\(dirname\(realpathSync\(process\.argv\[1\]\)\), 'guard\.ts'\)/)
      assert.ok(source.includes(`process.exitCode = guard.main('${tool}', process.argv.slice(2))`), source)
      assert.match(source, /process\.exitCode = 126/)
    })
  }
})

describe("통과하는 호출은 진짜 실행 파일로 간다", () => {
  const allowed: Array<[Tool, string[]]> = [
    ["gh", ["pr", "view", "1"]],
    ["gh", ["api", "repos/o/r/pulls/1/merge"]],
    ["gh", ["api", "graphql", "-f", "query={viewer{login}}"]],
    ["orca", ["terminal", "list"]],
  ]
  for (const [tool, argv] of allowed) {
    test(`${tool} ${argv.join(" ")}`, async () => {
      const r = await shim(tool, argv)
      assert.equal(called(tool, argv), true, `진짜 ${tool} 가 ${JSON.stringify(argv)} 로 불리지 않았다. stderr: ${r.stderr}`)
      assert.equal(r.code, tool === "gh" && argv.includes("view") ? 3 : 0, `종료 코드가 진짜 실행 파일의 것이 아니다: ${r.stderr}`)
    })
  }
})

test("코어와 가드가 gh 를 중복 기록하지 않고 가드의 쓰기도 캐시를 비운다", async () => {
  const root = join(tmp, "budget")
  let realCalls = 0
  // 코어 gh() 가 shim 을 띄우는 자리. shim 은 코어가 준 환경을 받고 그 부모는 코어 프로세스다
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] !== SHIM.gh) return outsideGit(argv, opts, refuse)
    const saved = process.env.ORCH_GH_BUDGET_PARENT
    process.env.ORCH_GH_BUDGET_PARENT = opts.env?.ORCH_GH_BUDGET_PARENT
    try {
      const code = main("gh", argv.slice(1), { exec: () => (realCalls++, 0), parentPid: process.pid })
      return { code, stdout: "{}", stderr: "", timedOut: false }
    } finally {
      if (saved === undefined) delete process.env.ORCH_GH_BUDGET_PARENT
      else process.env.ORCH_GH_BUDGET_PARENT = saved
    }
  }
  const env = {
    GH: SHIM.gh,
    ORCH_REAL_GH: REAL.gh,
    ORCH_REPO: tmp,
    ORCH_DIR: root,
    ORCH_MACHINE_DIR: join(root, "machine"),
    ORCH_GH_CACHE: "1",
    ORCH_GH_CACHE_TTL_SECONDS: undefined,
    ORCH_GH_BUDGET_PARENT: undefined,
  }
  const core = async () => {
    const result = await inProcess(() => (process.stdout.write(gh(["pr", "view", "7"], { cwd: tmp }).stdout), 0), { runner, env })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout, "{}")
  }
  await core()
  await core()
  assert.equal(realCalls, 1)
  // 핸들러가 직접 부른 가드(부모가 코어가 아니다)는 호출을 기록하고 쓰기로 캐시를 비운다
  const direct = await inProcess(() => main("gh", ["pr", "comment", "7"], { exec: () => (realCalls++, 0), parentPid: process.pid + 1 }), {
    runner: outsideGit,
    env: { ...env, ORCH_GH_BUDGET_PARENT: String(process.pid) },
  })
  assert.equal(direct.code, 0, direct.stderr)
  await core()
  assert.equal(realCalls, 3)
  const logDir = join(root, "state/gh/logs")
  const rows = readdirSync(logDir).flatMap((name) =>
    readFileSync(join(logDir, name), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  )
  assert.equal(rows.length, 4)
  assert.equal(rows.filter((row) => row.cacheHit).length, 1)
})

describe("거부 표의 호출은 126 이고 진짜 실행 파일을 부르지 않는다", () => {
  const denied: Array<[Tool, string[]]> = [
    ["orca", ["terminal", "send", "--terminal", "term_1", "--text", "hi"]],
    ["orca", ["--json", "x", "terminal", "send", "--text", "hi"]],
    ["gh", ["pr", "merge", "1"]],
    ["gh", ["pr", "-R", "o/r", "merge", "1"]],
    ["gh", ["-R", "o/r", "pr", "merge", "1"]],
    ["gh", ["pr", "update-branch", "7"]],
    ["gh", ["pr", "ready", "7"]],
    ["gh", ["pr", "-R", "o/r", "ready", "7", "--undo"]],
    ["gh", ["api", "repos/o/r/pulls/1/update-branch"]],
    ["gh", ["api", "-X", "GET", "/repos/o/r/pulls/1/update-branch"]],
    ["gh", ["api", "-X", "PUT", "repos/o/r/pulls/1/merge"]],
    ["gh", ["api", "-XPUT", "repos/o/r/pulls/1/merge"]],
    ["gh", ["api", "--method=PUT", "repos/{owner}/{repo}/pulls/1/merge"]],
    ["gh", ["api", "repos/o/r/pulls/1/merge", "-f", "merge_method=squash"]],
    ["gh", ["api", "repos/o/r/merges", "-f", "base=main", "-f", "head=feat"]],
    ["gh", ["api", "graphql", "-f", "query=mutation { mergePullRequest(input: {}) { clientMutationId } }"]],
    ["gh", ["api", "graphql", "-f", "query=mutation { updatePullRequestBranch(input: {}) { clientMutationId } }"]],
    ["gh", ["api", "graphql", "-F", "query=mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }"]],
    ["gh", ["api", "-X", "PUT", "https://api.github.com/repos/o/r/pulls/1/merge"]],
    ["gh", ["api", "-X", "PUT", "https://ghe.example.com/api/v3/repos/o/r/pulls/1/update-branch"]],
    ["gh", ["api", "-iX", "PUT", "repos/o/r/pulls/1/merge"]],
    ["gh", ["api", "-iXPUT", "repos/o/r/pulls/1/merge"]],
    ["gh", ["api", "/graphql", "-f", "query=mutation { mergePullRequest(input: {}) { clientMutationId } }"]],
    ["gh", ["api", "https://ghe.example.com/api/graphql", "--input", "body.json"]],
    ["gh", ["api", "graphql", "--input", "body.json"]],
    ["gh", ["api", "graphql", "-F", "query=@mutation.graphql"]],
    ["gh", ["api", "graphql", "--field=query=@mutation.graphql"]],
    ["gh", ["api", "graphql", "-fquery=@mutation.graphql"]],
    ["gh", ["api", "graphql", "--raw-field", "@body"]],
    ["orca", ["terminal", "--x", "y", "send"]],
  ]
  for (const [tool, argv] of denied) {
    test(`${tool} ${argv.join(" ")}`, async () => {
      const r = await shim(tool, argv)
      assert.equal(r.code, 126, `거부되지 않았다: ${r.stderr}`)
      assert.match(r.stderr, /코어 명령을 쓴다/)
      assert.equal(called(tool, argv), false, `거부했는데 진짜 ${tool} 가 불렸다`)
    })
  }
})

describe("진짜 실행 파일 경로 검사", () => {
  test("ORCH_REAL_GH 가 없으면 126 이다", async () => {
    const r = await shim("gh", ["pr", "view", "9"], { ORCH_REAL_GH: undefined })
    assert.equal(r.code, 126)
    assert.match(r.stderr, /ORCH_REAL_GH/)
  })

  test("ORCH_REAL_GH 가 상대경로면 126 이고 그 파일을 부르지 않는다", async () => {
    const argv = ["pr", "view", "10"]
    const r = await shim("gh", argv, { ORCH_REAL_GH: "gh" })
    assert.equal(r.code, 126)
    assert.match(r.stderr, /절대경로/)
    assert.equal(
      execs.some((call) => JSON.stringify(call.argv) === JSON.stringify(argv)),
      false,
    )
  })

  test("ORCH_REAL_GH 가 가드 폴더의 gh 를 가리키면 126 이다", async () => {
    const r = await shim("gh", ["pr", "view", "11"], { ORCH_REAL_GH: SHIM.gh })
    assert.equal(r.code, 126)
    assert.match(r.stderr, /가드 폴더/)
  })

  test("가드 폴더의 gh 를 가리키는 링크도 실경로로 보아 126 이다", async () => {
    const link = join(tmp, "link-to-shim")
    symlinkSync(SHIM.gh, link)
    const r = await shim("gh", ["pr", "view", "12"], { ORCH_REAL_GH: link })
    assert.equal(r.code, 126)
    assert.match(r.stderr, /가드 폴더/)
  })
})

describe("check", () => {
  test("플래그 값과 -- 뒤의 낱말은 하위 명령으로 읽지 않는다", () => {
    assert.equal(check("gh", ["pr", "view", "--json", "merge"]), null)
    assert.equal(check("gh", ["--repo", "merge", "pr", "view"]), null)
    assert.notEqual(check("gh", ["pr", "--", "merge"]), null)
  })

  test("merge 경로의 GET 은 통과하고 필드가 있으면 POST 로 보아 거부한다", () => {
    assert.equal(check("gh", ["api", "repos/o/r/pulls/1/merge", "--jq", ".merged"]), null)
    assert.equal(check("gh", ["api", "-X", "get", "repos/o/r/pulls/1/merge"]), null)
    assert.notEqual(check("gh", ["api", "repos/o/r/pulls/1/merge", "--raw-field", "sha=abc"]), null)
  })

  test("orca 는 플래그를 건너뛴 낱말 열에서 terminal 뒤에 send 가 있을 때 거부한다", () => {
    assert.equal(check("orca", ["terminal", "read", "--terminal", "term_1"]), null)
    assert.equal(check("orca", ["orchestration", "send", "--to", "terminal"]), null)
    assert.notEqual(check("orca", ["x", "terminal", "send"]), null)
    assert.notEqual(check("orca", ["terminal", "read", "--terminal", "send"]), null)
  })

  test("graphql 의 @ 값이 아닌 필드는 통과한다", () => {
    assert.equal(check("gh", ["api", "graphql", "-f", "query={viewer{login}}", "-F", "n=1", "-f", "email=a@b.c"]), null)
  })
})
