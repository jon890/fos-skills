import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import type { RunResult } from "../lib/proc.ts"
import { gateIn } from "../../tests/helpers/queue-world.ts"

// 머지 전 검사를 메모리 모델로 테스트 프로세스 안에서 돌린다(tests/helpers/queue-world.ts). git 은 git 메모리 가짜의 임시 저장소다
const MERGE = "b".repeat(40)
const PASSED = [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2020-01-01T00:00:00Z" }]
const RUNNING = [{ name: "Tests", status: "IN_PROGRESS" }]
const PR_STATE = "state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit"

type Call = { method: string; args: unknown[] }

// --threads-cmd 로 준 셸 명령. `echo N` 과 `echo "<오류>" >&2; exit N` 꼴만 안다
function shell(argv: string[]): RunResult {
  const command = argv[2] ?? ""
  const out = /^echo (\S+)$/.exec(command)
  if (argv[1] === "-c" && out) return { code: 0, stdout: `${out[1]}\n`, stderr: "", timedOut: false }
  const failed = /^echo "(.*)" >&2; exit (\d+)$/.exec(command)
  if (argv[1] === "-c" && failed) return { code: Number(failed[2]), stdout: "", stderr: `${failed[1]}\n`, timedOut: false }
  throw new Error(`모르는 셸 명령: ${argv.join(" ")}`)
}

function setup(t: TestContext, extraEnv: NodeJS.ProcessEnv = {}) {
  const tmp = tempDir("gate-wait-state-", t)
  const memory = new MemoryGit()
  const dir = join(tmp, "work")
  const origin = join(tmp, "work-origin.git")
  const git = (cwd: string, args: string[]): string => {
    const done = memory.run(args, { cwd })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")} 실패 (종료 ${done.code}): ${done.stderr}`)
    return done.stdout.trim()
  }
  git(tmp, ["init", "-q", "--bare", "-b", "main", origin])
  git(tmp, ["clone", "-q", origin, dir])
  git(dir, ["commit", "-q", "--allow-empty", "-m", "init"])
  git(dir, ["push", "-q", "-u", "origin", "main"])
  const head = git(dir, ["rev-parse", "HEAD"])
  const portLog = join(tmp, "port-calls.txt")
  const ghLog = join(tmp, "gh-calls.txt")
  const state = join(tmp, "state.json")
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_STATE: state, FAKE_PORT_CALLS: portLog, FAKE_GH_CALLS: ghLog, GATE_REAL_GIT: "1", MERGE_QUEUE_SLEEP_SCALE: "0" }
  delete env.ORCH_DIR
  Object.assign(env, extraEnv)
  const bins = { git: (argv: string[], opts: { cwd?: string }) => memory.run(argv.slice(1), opts), bash: shell }
  async function gate(fixture: Record<string, unknown>, flags: string[] = ["--wait"], threadsCmd = "echo 0") {
    writeFileSync(portLog, "")
    writeFileSync(ghLog, "")
    writeFileSync(
      state,
      JSON.stringify({
        ...fixture,
        "1": {
          state: "OPEN",
          headRefOid: head,
          headRefName: "feat",
          baseRefName: "main",
          mergeable: "MERGEABLE",
          isCrossRepository: false,
          url: "https://github.com/test/repo/pull/1",
          statusCheckRollup: RUNNING,
          ...(fixture["1"] as object),
        },
      }),
    )
    const result = await gateIn(["1", "--repo", dir, "--required", "Tests", "--threads-cmd", threadsCmd, ...flags], env, bins)
    assert.equal(readFileSync(ghLog, "utf8"), "", `머지 전 검사가 gh 실행 파일을 띄웠다:\n${result.stdout}${result.stderr}`)
    const calls: Call[] = readFileSync(portLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [method, args] = line.split("\t")
        return { method, args: JSON.parse(args) as unknown[] }
      })
    return { ...result, calls }
  }
  return { dir, git, gate }
}

const called = (calls: Call[], method: string) => calls.some((call) => call.method === method)
const views = (calls: Call[], fields: string) => calls.filter((call) => call.method === "pulls.view" && call.args[1] === fields).length

test("CI 를 기다리는 중 머지되면 남은 머지 전 조건을 읽지 않는다", async (t) => {
  const { gate } = setup(t)
  const result = await gate({ transition: { after: 2, pr: { state: "MERGED", mergeable: "UNKNOWN", mergeCommit: { oid: MERGE }, statusCheckRollup: PASSED } } })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, `GATE-MERGED ${MERGE}\n`)
  assert.ok(called(result.calls, "checks.rollup"), "CI 상태를 읽지 않았다")
  assert.equal(views(result.calls, "mergeable") + views(result.calls, "body"), 0, "머지된 뒤 남은 조건(충돌 여부, 본문)을 읽었다")
})

test("기다릴 때 기준 브랜치 합치기만 따라가고 새 작업 커밋은 실패로 알린다", async (t) => {
  const { dir, git, gate } = setup(t)
  const commitFile = (name: string) => {
    writeFileSync(join(dir, name), name)
    git(dir, ["add", name])
    git(dir, ["commit", "-m", name])
  }
  git(dir, ["branch", "feat"])
  commitFile("base.txt")
  git(dir, ["push", "origin", "main"])
  git(dir, ["checkout", "feat"])
  git(dir, ["merge", "--no-ff", "main"])
  const updated = git(dir, ["rev-parse", "HEAD"])
  const baseMerge = await gate({ transition: { after: 4, pr: { headRefOid: updated, statusCheckRollup: PASSED } } })
  assert.equal(baseMerge.code, 0, baseMerge.stdout + baseMerge.stderr)
  assert.match(baseMerge.stdout, /^GATE-OK 1$/m)

  // 앞 HEAD 가 체크를 기다리던 중에 합쳤다. 이어 세면 전체 한도보다 체크 대기 한도(1분)에 먼저 걸려 실패한다
  const restarted = await gate({ transition: { after: 2, pr: { headRefOid: updated } } }, ["--wait", "--check-timeout", "1", "--max-wait", "60"])
  assert.match(restarted.stdout, /^GATE-PENDING 1$/m, "합친 HEAD 의 체크 대기를 앞 HEAD 의 대기에 이어 세었다")

  commitFile("feature.txt")
  const pushed = git(dir, ["rev-parse", "HEAD"])
  const additionalWork = await gate({ transition: { after: 4, pr: { headRefOid: pushed, statusCheckRollup: PASSED } } })
  assert.equal(additionalWork.code, 1, additionalWork.stdout + additionalWork.stderr)
  assert.match(additionalWork.stdout, /^GATE-FAIL 1\n  검사 중 HEAD 가 바뀌었다/m)
})

test("충돌이면 CI 조회 전에 충돌 파일을 알린다", async (t) => {
  const { dir, git, gate } = setup(t)
  git(dir, ["branch", "feat"])
  for (const [branch, contents] of [
    ["main", "base"],
    ["feat", "head"],
  ]) {
    git(dir, ["checkout", branch])
    writeFileSync(join(dir, "conflicting.txt"), contents)
    git(dir, ["add", "conflicting.txt"])
    git(dir, ["commit", "-m", contents])
  }
  const head = git(dir, ["rev-parse", "HEAD"])
  for (const branch of ["main", "feat"]) git(dir, ["push", "origin", branch])
  const result = await gate({ "1": { mergeable: "CONFLICTING", headRefOid: head } })
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stdout, /^GATE-FAIL 1\n  .*충돌 파일: conflicting\.txt\. 다음: 기준 브랜치를 merge 해/m)
  assert.ok(!called(result.calls, "checks.rollup"), "충돌인데 CI 상태를 읽었다")
})

test("PR 상태를 읽는 중 연결이 끊기면 재실행 안내와 종료 코드 3을 낸다", async (t) => {
  const { gate } = setup(t)
  for (const stderr of [
    'Post "https://api.github.com/graphql": dial tcp: i/o timeout',
    'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host',
    "gh: connection reset",
  ]) {
    const result = await gate({ error: { at: PR_STATE, stderr } }, [])
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.match(result.stdout, /^GATE-PENDING 1\n  GitHub 에 연결하지 못했다\. 같은 명령을 전경으로 다시 실행한다/m)
    assert.doesNotMatch(result.stderr, /NETWORK-WAIT/)
  }
})

test("대기 중 연결이 돌아오면 검사를 끝내고 장애가 계속되면 전체 한도에서 멈춘다", async (t) => {
  const { gate } = setup(t)
  const error = { at: PR_STATE, stderr: 'Post "https://api.github.com/graphql": dial tcp: i/o timeout' }
  const recovered = await gate({ "1": { statusCheckRollup: PASSED }, error: { ...error, once: true } })
  assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr)
  assert.match(recovered.stdout, /^GATE-OK 1$/m)
  assert.match(recovered.stderr, /NETWORK-WAIT 1/)

  const offline = await gate({ error }, ["--wait", "--max-wait", "15", "--poll-min-sec", "10", "--poll-max-sec", "10"])
  assert.equal(offline.code, 3, offline.stdout + offline.stderr)
  assert.match(offline.stdout, /^GATE-PENDING 1\n  GitHub 에 연결하지 못했다/m)
  assert.equal(views(offline.calls, PR_STATE), 2)
})

for (const [label, stderr] of [
  ["권한이 없는", "gh: Resource not accessible (HTTP 403)"],
  ["존재하지 않는", "GraphQL: Could not resolve to a PullRequest with the number of 1."],
]) {
  test(`${label} PR 조회는 대기 없이 종료 코드 1로 끝낸다`, async (t) => {
    const { gate } = setup(t)
    const result = await gate({ error: { at: PR_STATE, stderr } })
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /^GATE-FAIL 1\n  PR 상태 조회 실패/m)
    assert.doesNotMatch(result.stderr, /NETWORK-WAIT/)
  })
}

test("GraphQL 한도는 초기화 시각을 내고 --wait 에서는 다시 조회한다", async (t) => {
  const { gate } = setup(t)
  const reset = Math.floor(Date.now() / 1000) + 90
  const fixture = {
    "1": { statusCheckRollup: PASSED },
    error: { at: "statusCheckRollup,headRefOid", stderr: "GraphQL: API rate limit already exceeded", once: true },
    resources: { core: { remaining: 7, reset: reset + 10 }, graphql: { remaining: 0, reset } },
  }
  const immediate = await gate(fixture, [])
  assert.equal(immediate.code, 3, immediate.stderr)
  assert.match(immediate.stdout, /^GATE-PENDING 1\n  GitHub API 한도 초과/)
  assert.ok(immediate.stdout.includes(new Date(reset * 1000).toISOString()), immediate.stdout)
  assert.doesNotMatch(immediate.stdout, /GATE-FAIL/)

  const budget = await gate(fixture, ["--wait", "--max-wait", "10"])
  assert.equal(budget.code, 3, budget.stderr)
  assert.doesNotMatch(budget.stderr, /API-WAIT/)

  const retry = await gate(fixture)
  assert.equal(retry.code, 0, retry.stdout + retry.stderr)
  assert.match(retry.stderr, /API-WAIT 1 GitHub API 한도 초과/)
  assert.match(retry.stdout, /^GATE-OK 1$/m)
})

test("남은 GraphQL 한도가 20% 미만이면 CI 조회 간격을 4배로 늘리고 그 까닭을 한 줄로 알린다", async (t) => {
  // 남은 한도 읽기는 한도 표시처럼 ORCH_GH_CACHE=0 이면 하지 않는다. 이 테스트만 켜고, 읽은 한도와 대기 기록이 섞이지 않게 실행마다 orch 폴더를 따로 둔다
  const reset = Math.floor(Date.now() / 1000) + 1800
  const flags = ["--wait", "--max-wait", "600", "--poll-min-sec", "60", "--poll-max-sec", "60"]
  const run = (remaining: number) =>
    setup(t, { ORCH_GH_CACHE: "1", ORCH_DIR: tempDir("gate-slowdown-orch-", t), ORCH_MACHINE_DIR: tempDir("gate-slowdown-machine-", t) }).gate(
      { resources: { graphql: { remaining, limit: 5000, reset } } },
      flags,
    )
  const rollups = (calls: Call[]) => calls.filter((call) => call.method === "checks.rollup").length
  const plenty = await run(4000)
  assert.equal(plenty.code, 3, plenty.stdout + plenty.stderr)
  assert.doesNotMatch(plenty.stdout + plenty.stderr, /GH-SLOWDOWN/, "한도가 넉넉한데 늦췄다")

  const low = await run(600)
  assert.equal(low.code, 3, low.stdout + low.stderr)
  assert.match(low.stdout + low.stderr, /GH-SLOWDOWN GitHub 남은 한도가 graphql 12% 라 조회 간격을 4배로 늘린다/)
  assert.equal((low.stdout + low.stderr).match(/GH-SLOWDOWN/g)?.length, 1, "같은 배수를 대기마다 다시 알렸다")
  assert.ok(rollups(low.calls) * 2 < rollups(plenty.calls), `늦춘 쪽 CI 조회 ${rollups(low.calls)}번, 평소 ${rollups(plenty.calls)}번`)
})

test("리뷰 스레드와 REST 의 한도 오류를 일반 조회 실패와 구분한다", async (t) => {
  const { gate } = setup(t)
  const passed = { "1": { statusCheckRollup: PASSED } }
  const threads = await gate(passed, [], 'echo "gh: API rate limit already exceeded" >&2; exit 1')
  assert.equal(threads.code, 3, threads.stdout + threads.stderr)
  assert.match(threads.stdout, /^GATE-PENDING 1/m)

  const rest = await gate({ ...passed, error: { at: "repos/test/repo/pulls/1/files?per_page=100", stderr: "gh: secondary rate limit (HTTP 403)\nRetry-After: 120" } }, [])
  assert.equal(rest.code, 3, rest.stdout + rest.stderr)
  assert.match(rest.stdout, /^GATE-PENDING 1\n  .*초기화 시각/m)
  assert.ok(!called(rest.calls, "checks.rateLimitReset"), "초기화 시각이 오류에 있는데 한도 조회를 했다")

  const denied = await gate(passed, [], 'echo "gh: Resource not accessible (HTTP 403)" >&2; exit 1')
  assert.equal(denied.code, 1, denied.stdout + denied.stderr)
  assert.match(denied.stdout, /^GATE-FAIL 1\n  스레드 조회 실패/m)
})
