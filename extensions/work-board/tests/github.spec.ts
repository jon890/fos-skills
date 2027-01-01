// bin/github.ts 가 창의 표시용 gh 조회를 orch 와 같은 캐시로 돌리는지 main 을 불러 본다. 프로세스를 띄우지 않는다.
// gh 와 git 은 proc.ts 의 withRun 으로 넣은 가짜가 답하고, 캐시는 실제 gh()(lib/github/gh-call.ts)가 임시 폴더에 쓴다.
// 여러 프로세스가 동시에 같은 조회를 시작할 때 한 번만 실행하는 잠금은 gh-budget.spec.ts 의 「동시에 시작한 두 프로세스」 가 본다
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { gh } from "../../../skills/orch/scripts/lib/github/gh.ts"
import { withRun, type RunResult } from "../../../skills/orch/scripts/lib/proc.ts"
import { main, PR_ARGS, PR_LIMIT } from "../bin/github.ts"
import { PR_LIMIT as BOARD_PR_LIMIT, ciPassed, mergeVerdict, parsePullRequests, prFor, prNumbers, statusLine, workerRowLine } from "../hooks/register.js"
import { withEnv } from "./tool-io.ts"

type Rule = { code?: number; stdout?: string; stderr?: string }
const PR_LIST = { stdout: '[{"number":7,"title":"same"}]' }
const REPO_URL = { stdout: "https://example.invalid/o/r\n" }

// gh 가 읽는 환경 변수. 이 맥의 값이 새지 않게 부르는 동안 모두 정한다
const GH_ENV = {
  GH: "gh",
  ORCH_GH_CACHE: "1",
  ORCH_GH_CACHE_TTL_SECONDS: undefined,
  GH_HOST: undefined,
  GH_REPO: undefined,
  GH_CONFIG_DIR: undefined,
  GH_TOKEN: undefined,
  GITHUB_TOKEN: undefined,
  GH_ENTERPRISE_TOKEN: undefined,
  GITHUB_ENTERPRISE_TOKEN: undefined,
  XDG_CACHE_HOME: undefined,
}

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "board-gh-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // 주 checkout 의 .git 폴더. 가짜 git 이 이 폴더를 공통 git 폴더로 답해 워크트리도 같은 주 checkout 을 가리킨다
  mkdirSync(join(dir, ".git"))
  const calls: string[][] = []
  let rule: (argv: string[]) => Rule = (argv) => (argv[1] === "pr" ? PR_LIST : REPO_URL)
  const runner = (argv: string[]): RunResult => {
    const answer = (r: Rule): RunResult => ({ code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: false })
    if (argv[0] === "gh") {
      calls.push(argv)
      return answer(rule(argv))
    }
    if (argv[0] !== "git") return answer({ code: 1, stderr: `가짜가 모르는 명령: ${argv[0]}` })
    const sub = argv.slice(3).join(" ")
    if (sub === "rev-parse --path-format=absolute --git-common-dir") return answer({ stdout: `${join(dir, ".git")}\n` })
    if (sub === "remote get-url origin") return answer({ stdout: "https://example.invalid/o/r.git\n" })
    if (sub.startsWith("config --get-regexp ")) return answer({ stdout: "remote.origin.url https://example.invalid/o/r.git\n" })
    return answer({ code: 128, stderr: "fatal: 가짜 git" })
  }
  const worktree = (name: string) => {
    const wt = join(dir, name)
    mkdirSync(wt)
    return wt
  }
  const run = (query: string, extra: Record<string, string | undefined> = {}, cwd = dir) => {
    let stdout = "",
      stderr = ""
    const env = { ...GH_ENV, ORCH_DIR: join(dir, ".orch"), ORCH_MACHINE_DIR: join(dir, "machine"), ...extra }
    const code = withEnv(env, () =>
      withRun(runner, () =>
        main(query === "" ? [] : [query], {
          cwd,
          env: process.env,
          gh,
          stdout: (text) => {
            stdout += text
          },
          stderr: (text) => {
            stderr += text
          },
        }),
      ),
    )
    return { code, stdout, stderr }
  }
  return {
    dir,
    run,
    worktree,
    calls,
    setRule: (next: (argv: string[]) => Rule) => {
      rule = next
    },
  }
}

test("같은 저장소의 세션과 워크트리가 orch 캐시를 나누고, 일반 orch 조회도 같은 결과를 읽는다", (t) => {
  const f = fixture(t)
  const wt = f.worktree("worktree")
  const [one, two, three] = [f.run("prs"), f.run("prs"), f.run("prs", {}, wt)]
  assert.equal(one.code, 0, one.stderr)
  assert.deepEqual(one, two)
  assert.deepEqual(two, three)
  assert.equal(f.calls.length, 1)
  const ordinary = withEnv({ ...GH_ENV, ORCH_DIR: join(f.dir, ".orch"), ORCH_MACHINE_DIR: join(f.dir, "machine") }, () =>
    withRun(
      (argv) => {
        if (argv[0] === "gh") f.calls.push(argv)
        return argv[0] === "git" && argv.slice(3).join(" ") === "remote get-url origin"
          ? { code: 0, stdout: "https://example.invalid/o/r.git\n", stderr: "", timedOut: false }
          : argv[0] === "git"
            ? { code: 0, stdout: `${join(f.dir, ".git")}\n`, stderr: "", timedOut: false }
            : { code: 0, stdout: "[]", stderr: "", timedOut: false }
      },
      () => gh(PR_ARGS, { cwd: f.dir }),
    ),
  )
  assert.equal(ordinary.code, 0, ordinary.stderr)
  assert.equal(ordinary.stdout, one.stdout)
  assert.equal(f.calls.length, 1)
  const cache = join(f.dir, ".orch/state/gh/cache")
  const entry = JSON.parse(readFileSync(join(cache, readdirSync(cache)[0]), "utf8"))
  assert.ok(entry.expires - Date.now() > 290_000, "5분 응답을 공유한다")
})

test("TTL 만료, 다른 호스트와 인증 설정은 캐시 적중으로 잘못 가리지 않는다", (t) => {
  const f = fixture(t)
  f.run("prs")
  f.run("prs", { GH_HOST: "other.invalid" })
  f.run("prs", { GH_CONFIG_DIR: join(f.dir, "other-config") })
  assert.equal(f.calls.length, 3)
  const cache = join(f.dir, ".orch/state/gh/cache")
  for (const file of readdirSync(cache)) {
    const target = join(cache, file)
    const entry = JSON.parse(readFileSync(target, "utf8"))
    writeFileSync(target, JSON.stringify({ ...entry, expires: 0 }))
  }
  f.run("prs")
  assert.equal(f.calls.length, 4)
})

test("실패 응답과 명시적으로 끈 캐시는 매번 실행하고, URL 은 같은 캐시로 공유한다", (t) => {
  const f = fixture(t)
  const [a, b] = [f.run("url"), f.run("url")]
  assert.equal(a.code, 0)
  assert.equal(a.stdout, b.stdout)
  assert.equal(f.calls.length, 1)
  f.setRule(() => ({ code: 1, stderr: "offline\n" }))
  const failed = f.run("prs")
  assert.deepEqual([failed.code, failed.stdout, failed.stderr], [1, "", "offline\n"])
  assert.equal(f.run("prs").code, 1)
  assert.equal(f.calls.length, 3)
  f.setRule(() => ({ stdout: "[]" }))
  f.run("prs", { ORCH_GH_CACHE: "0" })
  f.run("prs", { ORCH_GH_CACHE: "0" })
  assert.equal(f.calls.length, 5)
})

test("쓰기 명령과 잘못된 인자를 받으면 gh 를 실행하지 않는다", (t) => {
  const f = fixture(t)
  for (const query of ["merge", "constructor", "toString", ""]) {
    const done = f.run(query)
    assert.deepEqual([done.code, done.stderr], [2, "사용법: github.ts prs|url\n"], query)
  }
  assert.equal(f.calls.length, 0)
})

test("orch 없는 저장소는 외부 사용자 캐시를 세션과 워크트리가 공유하고 .orch 를 만들지 않는다", (t) => {
  const f = fixture(t)
  const cache = mkdtempSync(join(tmpdir(), "board-user-cache-"))
  t.after(() => rmSync(cache, { recursive: true, force: true }))
  const wt = f.worktree("worktree")
  const env = { ORCH_DIR: undefined, XDG_CACHE_HOME: cache }
  const [one, two, three] = [f.run("prs", env), f.run("prs", env), f.run("prs", env, wt)]
  assert.equal(one.code, 0, one.stderr)
  assert.deepEqual(one, two)
  assert.deepEqual(two, three)
  assert.equal(f.calls.length, 1)
  assert.equal(existsSync(join(f.dir, ".orch")), false)
  assert.equal(existsSync(join(wt, ".orch")), false)
  const folders = readdirSync(join(cache, "fos-skills", "work-board"))
  assert.equal(folders.length, 1)
  assert.match(folders[0], /^[a-f0-9]{64}$/)
  assert.ok(existsSync(join(cache, "fos-skills", "work-board", folders[0], "state", "gh", "cache")))
})

test("기존 .orch 가 있으면 ORCH_DIR 없이도 기존 orch 캐시 경로를 쓴다", (t) => {
  const f = fixture(t)
  mkdirSync(join(f.dir, ".orch"))
  const first = f.run("prs", { ORCH_DIR: undefined })
  const second = f.run("prs", { ORCH_DIR: undefined })
  assert.equal(first.code, 0, first.stderr)
  assert.deepEqual(first, second)
  assert.equal(f.calls.length, 1)
  assert.ok(existsSync(join(f.dir, ".orch", "state", "gh", "cache")))
})

// 저장소에 열린 PR 이 count 개 있을 때 gh 가 --limit 만큼만 답하게 하고, 그 답으로 상태 줄을 만든다. 앞의 failing 개는 CI 실패다
function statusWith(t: TestContext, count: number, failing = 0): string {
  const f = fixture(t)
  const open = Array.from({ length: count }, (_, i) => ({ number: i + 1, title: `PR ${i + 1}`, statusCheckRollup: i < failing ? [{ name: "Tests", conclusion: "FAILURE" }] : [] }))
  f.setRule((argv) => ({ stdout: JSON.stringify(open.slice(0, Number(argv[argv.indexOf("--limit") + 1]))) }))
  const done = f.run("prs")
  assert.equal(done.code, 0, done.stderr)
  assert.equal(f.calls.length, 1, "수를 따로 묻지 않고 한 번만 조회한다")
  return statusLine([], { prs: parsePullRequests(done.stdout) })
}

test("열린 PR 이 38개면 상태 줄에 38 이 그대로 보인다", (t) => {
  assert.equal(statusWith(t, 38, 3), "PR 38(CI 실패 3)   /board")
})

test("목록 길이가 한도와 같으면 PR 수와 CI 실패 수에 + 를 붙인다", (t) => {
  assert.equal(statusWith(t, PR_LIMIT, 3), `PR ${PR_LIMIT}+(CI 실패 3+)   /board`)
  assert.equal(statusWith(t, PR_LIMIT + 30), `PR ${PR_LIMIT}+(CI 실패 0+)   /board`)
})

test("목록이 한도보다 하나라도 적으면 + 를 붙이지 않는다", (t) => {
  assert.equal(statusWith(t, PR_LIMIT - 1, 3), `PR ${PR_LIMIT - 1}(CI 실패 3)   /board`)
})

test("창이 잘림을 판정하는 한도는 조회 한도와 같다", () => {
  assert.equal(BOARD_PR_LIMIT, PR_LIMIT)
})

const checkRun = (conclusion: string, startedAt = "2026-11-20T00:00:00Z") => ({ __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion, startedAt })
const parsed = (...checks: object[]) => parsePullRequests(JSON.stringify([{ number: 1, title: "t", headRefName: "b", mergeStateStatus: "CLEAN", statusCheckRollup: checks }]))[0]

test("같은 검사를 다시 돌려 통과했으면 앞선 실패와 취소를 세지 않는다", () => {
  for (const old of ["FAILURE", "CANCELLED"]) {
    const pr = parsed(checkRun(old), checkRun("SUCCESS", "2026-11-20T00:10:00Z"))
    assert.deepEqual([pr.pass, pr.fail, pr.pending, pr.failed], [1, 0, 0, []])
    assert.equal(ciPassed(pr), true)
    assert.equal(mergeVerdict(pr).label, "머지 가능")
  }
  assert.equal(parsed(checkRun("SUCCESS"), checkRun("FAILURE", "2026-11-20T00:10:00Z")).fail, 1)
})

test("취소된 옛 실행의 늦은 성공이 새 실행의 실패를 가리지 않는다", () => {
  const row = (run: number, name: string, conclusion: string, at: string) => ({
    ...checkRun(conclusion, `2026-11-20T00:${at}Z`),
    name,
    detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/${run}1`,
  })
  const pr = parsed(row(1, "build", "CANCELLED", "00:00"), row(1, "gate", "SUCCESS", "02:00"), row(2, "build", "SUCCESS", "00:30"), row(2, "gate", "FAILURE", "01:30"))
  assert.deepEqual(pr.failed, ["gate"])
  assert.equal(ciPassed(pr), false)
  // 같은 실행을 다시 돌렸거나 새 실행이 늦게 시작했으면 마지막 것만 센다
  for (const next of [1, 2]) assert.equal(parsed(row(1, "gate", "FAILURE", "00:00"), row(next, "gate", "SUCCESS", "01:00")).fail, 0)
})

test("시작 실패, 사람 조치 필요, 오래됨으로 끝난 검사는 검사 중이 아니라 실패다", () => {
  for (const conclusion of ["STARTUP_FAILURE", "ACTION_REQUIRED", "STALE"]) {
    const pr = parsed(checkRun(conclusion))
    assert.deepEqual([pr.fail, pr.pending, pr.failed], [1, 0, ["test"]], conclusion)
  }
})

test("pr 칸에서 번호 뒤에 글자가 이어진 메시지 id 와 버전 숫자는 PR 번호가 아니다", () => {
  assert.deepEqual(prNumbers("#492 (v2)"), [492])
  assert.deepEqual(prNumbers("#49dfc2f9"), [])
  assert.deepEqual(prNumbers("492, 495"), [492, 495])
  assert.deepEqual(prNumbers(12), [12])
  assert.deepEqual(prNumbers(undefined), [])
})

test("PR 이 여럿인 worker 줄은 번호를 이어 붙이지 않고 하나씩 적는다", () => {
  const row = { role: "review", worktree: "wr", status: "working", pr: "492, 495", live: null }
  assert.equal(workerRowLine(row, [{ number: 495, branch: "b", pass: 2, fail: 0, pending: 0 }]), "리뷰 wr  PR #492  PR #495 CI 2/2")
})

test("워크트리 이름과 똑같은 브랜치의 PR 을 끝만 같은 브랜치보다 먼저 고른다", () => {
  const prs = [
    { number: 1, branch: "alice/fix-login" },
    { number: 2, branch: "fix-login" },
  ]
  assert.equal(prFor({ worktree: "fix-login" }, prs)?.number, 2)
  assert.equal(prFor({ worktree: "fix-login" }, prs.slice(0, 1))?.number, 1)
})
