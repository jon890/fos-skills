// `orch doctor gh-usage` 가 인자와 기록을 읽지 못했을 때 0회로 내지 않는지 본다. gh-usage.ts 는 main 없이 읽힐 때 바로 돈다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import type { RunResult } from "../lib/proc.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"

const savedArgv = process.argv
afterEach(() => {
  process.argv = savedArgv
})

let calls = 0

const NOW = Date.parse("2026-01-02T12:00:00Z")
type Answer = (argv: string[], cwd?: string) => Partial<RunResult> | null

// answer 가 답하지 않은 실행(gh, orca, git)은 모두 실패다. 명령은 그래도 기록의 수를 낸다
function usage(args: string[], cwd: string, answer: Answer = () => null, env: Record<string, string | undefined> = {}) {
  return inProcess(
    async () => {
      process.argv = ["node", "gh-usage", ...args]
      // 같은 모듈을 두 번 읽으면 다시 돌지 않아 호출마다 주소를 바꾼다
      await import(new URL(`./gh-usage.ts?call=${++calls}`, import.meta.url).href)
      return Number(process.exitCode ?? 0)
    },
    {
      now: NOW,
      env: { ORCH_DIR: undefined, GH: "gh", ORCA: "orca", ORCH_MACHINE_DIR: join(cwd, "machine"), ORCH_MACHINE_CONFIG: join(cwd, "machine.json"), ...env },
      cwd,
      runner: (argv, opts) => ({ code: 1, stdout: "", stderr: "답이 없다\n", timedOut: false, ...answer(argv, opts.cwd) }),
    },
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
    done.stdout.split("\n").slice(0, 2).join("\n") + "\n",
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

const RESET = NOW / 1000 + 20 * 60

const head = (resource: string, used: number, reset: number, status = "200 OK") => ({
  code: status.startsWith("200") ? 0 : 1,
  stdout: `HTTP/2.0 ${status}\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: ${used}\r\nX-Ratelimit-Remaining: ${5000 - used}\r\nX-Ratelimit-Reset: ${reset}\r\nX-Ratelimit-Resource: ${resource}\r\n\r\n[]`,
})

const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

const local = (epoch: number) => {
  const time = new Date(epoch * 1000)
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`
}

const logOf = (repo: string, rows: object[]) =>
  writeFileSync(
    join(repo, ".orch/state/gh/logs/2026-01-02.jsonl"),
    rows.map((row) => `${JSON.stringify({ time: at(5), command: "api", cacheHit: false, caller: "loop checkCi", host: "github.com", ...row })}\n`).join(""),
  )

// PR 목록은 4100, 실행 목록은 913 을 쓴 다른 카운터고 GraphQL 은 바닥났다
function answers(asked: string[], repos: string[] = []): Answer {
  return (argv, cwd) => {
    const line = argv.join(" ")
    if (line.includes("remote get-url origin")) return { code: 0, stdout: `https://${cwd?.includes("company") || line.includes("company") ? "git.example.com/team/app" : "github.com/octo/app"}.git\n` }
    if (argv[0] === "orca") return { code: 0, stdout: JSON.stringify({ ok: true, result: { repos: repos.map((path) => ({ path, kind: "git" })) } }) }
    if (argv[0] !== "gh") return null
    asked.push(argv.slice(1).join(" "))
    if (line.includes("graphql")) return head("graphql", 5000, RESET + 60, "403 Forbidden")
    return line.includes("/pulls") ? head("core", 4100, RESET) : head("core", 913, RESET + 1800)
  }
}

test("카운터마다 실제 조회 한 번의 헤더로 사용, 남음, 초기화 시각, 막힘과 orch 밖에서 쓴 수를 보인다", async () => {
  const repo = repoWithCalls("here", 0)
  logOf(repo, [
    { endpoint: "repos/*/*/pulls" },
    { endpoint: "repos/*/*/pulls", time: at(39) },
    // 창이 시작하기 전의 호출과 한도를 쓰지 않은 호출은 세지 않는다
    { endpoint: "repos/*/*/pulls", time: at(41) },
    { endpoint: "repos/*/*/pulls", notModified: true },
    { endpoint: "repos/*/*/pulls", refused: true },
    { endpoint: "repos/*/*/pulls", reserved: true },
    { endpoint: "repos/*/*/actions/runs" },
    { endpoint: "repos/*/*/issues" },
  ])
  writeFileSync(join(repo, "machine.json"), JSON.stringify({ limits: { github_rest_reserve: 1000 } }))
  const asked: string[] = []
  const done = await usage(["--repo", repo], repo, answers(asked))
  assert.equal(done.code, 0, done.stderr)
  const lines = done.stdout.split("\n").filter((line) => line.startsWith("GH-COUNTER"))
  assert.deepEqual(lines, [
    `GH-COUNTER github.com core used=4100 remaining=900 limit=5000 reset=${local(RESET)} blocked=reserve reserve=1000 orch=3 outside-orch=4097 kinds=repos/*/*/pulls`,
    `GH-COUNTER github.com core used=913 remaining=4087 limit=5000 reset=${local(RESET + 1800)} blocked=no reserve=1000 orch=2 outside-orch=911 kinds=repos/*/*/actions/runs`,
    `GH-COUNTER github.com graphql used=5000 remaining=0 limit=5000 reset=${local(RESET + 60)} blocked=rate-limit reserve=off orch=1 outside-orch=4999 kinds=api graphql`,
    "GH-COUNTER-UNPLACED github.com core calls=1 어느 카운터인지 몰라 outside-orch 에 들어 있을 수 있다",
  ])
  // 한도가 바닥나면 많이 남았다고 답할 때가 있는 rate_limit 은 부르지 않는다
  assert.deepEqual(asked, [
    "api --hostname github.com -i repos/octo/app/pulls?per_page=1",
    "api --hostname github.com -i repos/octo/app/actions/runs?per_page=1",
    "api --hostname github.com -i graphql -f query=query{viewer{login}}",
  ])
})

test("두 조회가 같은 카운터의 값을 답하면 한 줄로 보인다", async () => {
  const repo = repoWithCalls("here", 0)
  const same: Answer = (argv, cwd) => (argv.join(" ").includes("/actions/runs") ? head("core", 4101, RESET) : answers([])(argv, cwd))
  const done = await usage(["--repo", repo], repo, same)
  const lines = done.stdout.split("\n").filter((line) => line.startsWith("GH-COUNTER github.com core"))
  assert.equal(lines.length, 1, done.stdout)
  assert.match(lines[0], /used=4101 .* kinds=.*pulls.*runs|used=4101 .* kinds=.*runs.*pulls/)
})

// 앞에 적힌 사용 수. null 이면 그 조회를 아직 모르는 때다
for (const [before, pulls, runs] of [
  [[1, 1], 4100, 20],
  [[1, 1], 20, 4100],
  [[1, 1], 200, 4100],
  [[500, null], 4100, 1500],
  [[1, null], 4100, 20],
  [[null, 500], 1500, 4100],
  [[500, 1500], 2000, 4300],
] as [[number | null, number | null], number, number][])
  test(`창이 같은 때 시작한 두 카운터가 PR 목록 ${pulls}, 실행 목록 ${runs} 를 답하면 앞 기록 ${before.join(", ")} 과 상관없이 둘로 나눠 보인다`, async () => {
    const repo = repoWithCalls("here", 0)
    writeFileSync(join(repo, "machine.json"), JSON.stringify({ limits: { github_rest_reserve: 1000 } }))
    let [usedPulls, usedRuns] = before
    const unread = { code: 1, stdout: "", stderr: "offline" }
    const answer: Answer = (argv, cwd) => {
      const line = argv.join(" ")
      const used = line.includes("/pulls") ? usedPulls : line.includes("/actions/runs") ? usedRuns : undefined
      return used === undefined ? answers([])(argv, cwd) : used === null ? unread : head("core", used, RESET)
    }
    await usage(["--repo", repo], repo, answer)
    ;[usedPulls, usedRuns] = [pulls, runs]
    const done = await usage(["--repo", repo], repo, answer)
    const lines = done.stdout.split("\n").filter((line) => line.startsWith("GH-COUNTER github.com core"))
    const row = (count: number, kind: string) => `used=${count} blocked=${count > 4000 ? "reserve" : "no"} kinds=repos/*/*/${kind}`
    assert.deepEqual(lines.map((line) => line.match(/used=\d+|blocked=\S+|kinds=\S+/g)!.join(" ")).toSorted(), [row(pulls, "pulls"), row(runs, "actions/runs")].toSorted())
  })

test("두 조회를 모르고 다른 조회의 카운터만 적혀 있어도, 값이 다른 두 카운터를 둘로 나눠 보인다", async () => {
  const repo = repoWithCalls("here", 0)
  let used: { pulls: number; runs?: number } = { pulls: 3950 }
  const answer: Answer = (argv, cwd) => {
    const line = argv.join(" ")
    if (line.includes("/pulls")) return head("core", used.pulls, RESET)
    if (line.includes("/actions/runs")) return used.runs === undefined ? { code: 1, stdout: "", stderr: "offline" } : head("core", used.runs, RESET)
    return answers([])(argv, cwd)
  }
  await usage(["--repo", repo], repo, answer)
  // 앞 응답을 PR 단건의 것으로 바꿔 적는다
  const file = join(repo, "machine", "github", "counters.json")
  writeFileSync(file, readFileSync(file, "utf8").replace('"repos/*/*/pulls"', '"repos/*/*/pulls/*"'))
  used = { pulls: 4050, runs: 3900 }
  const done = await usage(["--repo", repo], repo, answer)
  const lines = done.stdout.split("\n").filter((line) => line.startsWith("GH-COUNTER github.com core"))
  assert.deepEqual(lines.map((line) => /used=\d+/.exec(line)![0]).toSorted(), ["used=3900", "used=4050"])
})

test("최근 한 시간을 저장소, 부른 곳, 명령마다 실제 호출, 304, 거절, 보내지 않은 것으로 나눠 많은 순으로 보이고 회사용 서버는 따로 보인다", async () => {
  const repo = repoWithCalls("here", 0)
  const other = repoWithCalls("company", 0)
  for (const dir of [repo, other]) mkdirSync(join(dir, ".git"))
  logOf(repo, [
    { command: "pr list", caller: "loop readOpenPrs" },
    ...Array.from({ length: 3 }, () => ({ endpoint: "repos/*/*/pulls/*" })),
    { endpoint: "repos/*/*/pulls/*", notModified: true },
    { endpoint: "repos/*/*/pulls/*", refused: true },
    { endpoint: "repos/*/*/pulls/*", rateLimited: true },
    { endpoint: "repos/*/*/pulls/*", reserved: true },
    { endpoint: "repos/*/*/pulls/*", cacheHit: true },
    { endpoint: "repos/*/*/pulls/*", time: at(61) },
  ])
  // 호스트 칸이 생기기 전의 줄은 그 저장소의 원격 호스트로 본다
  logOf(other, [{ command: "pr view", host: undefined }])
  const git = repoGit(() => ({ code: 1, stdout: "", stderr: "", timedOut: false }))
  const done = await usage(["--repo", repo], repo, (argv, cwd) => (argv.includes("rev-parse") ? git(argv, { cwd }) : answers([], [repo, other])(argv, cwd)))
  const table = done.stdout.slice(done.stdout.indexOf("GH-CALLS"))
  assert.equal(
    table,
    "GH-CALLS last-hour github.com calls=4 not-modified=1 refused=1 held=2\n" +
      "  calls=3 not-modified=1 refused=1 held=2 octo/app | loop checkCi | repos/*/*/pulls/*\n" +
      "  calls=1 not-modified=0 refused=0 held=0 octo/app | loop readOpenPrs | pr list\n" +
      "GH-CALLS last-hour git.example.com calls=1 not-modified=0 refused=0 held=0\n" +
      "  calls=1 not-modified=0 refused=0 held=0 team/app | loop checkCi | pr view\n",
  )
})

test("GitHub 와 저장소 목록을 읽지 못하면 이유를 내고 이 저장소의 기록만 센다", async () => {
  const repo = repoWithCalls("here", 2)
  const done = await usage(["--repo", repo], repo)
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stdout, /^GH-COUNTER-UNREAD github\.com user 응답에서 한도 헤더를 읽지 못했다: 답이 없다$/m)
  assert.match(done.stdout, /^GH-CALLS last-hour 호스트-모름 calls=2 /m)
  assert.match(done.stdout, /^GH-USAGE-REPOS 이 저장소의 기록만 셌다\. 이 컴퓨터의 다른 저장소를 찾지 못했다: /m)
})
