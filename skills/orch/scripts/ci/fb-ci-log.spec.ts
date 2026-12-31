import { github, withGitHub } from "../lib/github/port.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
// orch ci log 의 순수 함수와 진입점. 진입점은 가짜 gh 와 git 메모리 가짜의 임시 저장소로, 테스트 프로세스 안에서 main 을 부른다(tests/helpers/queue-world.ts).
// 계약은 docs/features/merge/orch-ci-log/spec.md 와 design.md 다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as orch } from "../../bin/orch.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { freshReference, startScript, throughEntry } from "../../tests/helpers/entry-start.ts"
import { fakeWaits } from "../../tests/helpers/fake-waits.ts"
import { main as ciLog } from "./ci-log.ts"
import { cleanLog, parseTarget, pickLines, splitChecks } from "../core/ci-log.ts"
import { splitNext } from "../lib/help/next.ts"

const ESC = "\x1b"
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/u

// 2026-12-06 에 받은 이 저장소의 실패 job 로그(실행 47610731812, Tests shard 2)를 줄였다. 색 코드와 시각 도장은 원래 꼴이다
export const FAILED_LOG = [
  `2026-12-06T04:58:10.1000000Z ${ESC}[36;1m##[group]Run node scripts/run-tests.ts --shard 2/2${ESC}[0m`,
  "2026-12-06T04:58:10.2000000Z 결과 폴더: /home/runner/work/_temp/run-tests (node 파일 197개, 동시 4개, shard 2/2)",
  "2026-12-06T05:02:33.1268928Z 통과 skills/orch/tests/lib-refresh.spec.ts 2.3s",
  `2026-12-06T05:02:40.0000000Z ${ESC}[31m실패 skills/orch/tests/golden.spec.ts 22.1s (테스트 실패) 로그: /home/runner/work/_temp/run-tests/node.log${ESC}[0m`,
  "2026-12-06T05:05:56.6650319Z 결과: 통과 196, 실패 1, 전체 197, 걸린 시간 445.6s",
  "2026-12-06T05:05:56.6705894Z ##[error]Process completed with exit code 1.\r",
  "2026-12-06T05:05:56.6776585Z ##[group]Run actions/upload-artifact@v4",
].join("\n")

export const PASSED_LOG = [
  "2026-12-06T04:58:10.1000000Z ##[group]Run node scripts/run-tests.ts",
  "2026-12-06T05:02:33.1268928Z 통과 skills/orch/tests/lib-refresh.spec.ts 2.3s",
  "2026-12-06T05:05:56.6650319Z 결과: 통과 197, 실패 0, 전체 197, 걸린 시간 445.6s",
  "2026-12-06T05:05:56.6776585Z ##[endgroup]",
].join("\n")

test("색 코드와 시각 도장, 제어 문자를 지운다", () => {
  const clean = cleanLog(`${FAILED_LOG}\n${ESC}]0;title\x07bell\x07 ${ESC}(B끝\x00`)
  assert.doesNotMatch(clean, CONTROL)
  assert.ok(!clean.includes(ESC))
  assert.match(clean, /^##\[group\]Run node/mu)
  assert.ok(!/^\d{4}-\d{2}-\d{2}T/mu.test(clean))
  assert.ok(clean.includes("bell 끝"))
})

test("실패 로그에서 실패 줄만 고른다", () => {
  const picked = pickLines(cleanLog(FAILED_LOG))
  assert.equal(picked.tail, false)
  assert.deepEqual(picked.lines, [
    "실패 skills/orch/tests/golden.spec.ts 22.1s (테스트 실패) 로그: /home/runner/work/_temp/run-tests/node.log",
    "결과: 통과 196, 실패 1, 전체 197, 걸린 시간 445.6s",
    "##[error]Process completed with exit code 1.",
  ])
})

test("node:test, TypeScript, jest 의 실패 꼴을 고른다", () => {
  const log = [
    "ok 1 - 통과",
    "not ok 2 - 취소는 소유자만",
    "  ✖ 반복 취소 (3ms)",
    "AssertionError [ERR_ASSERTION]: Expected values",
    "src/a.ts(3,1): error TS2345: Argument",
    "FAIL src/b.test.ts",
    "  ● 묶음 › 이름",
    "Error: boom",
    "# fail 2",
    "# pass 1",
  ].join("\n")
  assert.deepEqual(pickLines(log).lines, [
    "not ok 2 - 취소는 소유자만",
    "  ✖ 반복 취소 (3ms)",
    "AssertionError [ERR_ASSERTION]: Expected values",
    "src/a.ts(3,1): error TS2345: Argument",
    "FAIL src/b.test.ts",
    "  ● 묶음 › 이름",
    "Error: boom",
    "# fail 2",
  ])
})

test("node:test 실패 모음에서 긴 오류 내용은 앞부분만 남기고 다음 실패와 모음 뒤의 줄을 이어서 고른다", () => {
  const diff = Array.from({ length: 30 }, (_, i) => `  +   줄 ${i}`)
  const log = ["✖ failing tests:", "", "test at a.spec.ts:1:1", "✖ 큰 차이 (1ms)", ...diff, "      at x (a.ts:1:1)", "test at a.spec.ts:9:1", "✖ 다음 실패 (1ms)", "  'boom'"]
  const { lines } = pickLines([...log, "결과: 통과 0, 실패 1, 전체 1", "모음 밖의 줄"].join("\n"))
  assert.deepEqual(lines.slice(0, 4), ["✖ failing tests:", "test at a.spec.ts:1:1", "✖ 큰 차이 (1ms)", "  +   줄 0"])
  assert.deepEqual(lines.slice(-5), ["  … 오류 내용이 더 있다(LOG 파일)", "test at a.spec.ts:9:1", "✖ 다음 실패 (1ms)", "  'boom'", "결과: 통과 0, 실패 1, 전체 1"])
})

test("실패 모음 뒤에 같은 단계의 다른 도구가 낸 실패도 고른다", () => {
  const block = ["✖ failing tests:", "", "test at a.spec.ts:1:1", "✖ 이름 (1ms)", "  Error: boom", "      at x (a.ts:1:1) {", "    code: 'X'", "  }"]
  const rest = ["실패 로그 tsc.log: 전체는 산출물 x 에 있다", "src/a.ts(3,1): error TS2345: 다르다", "FAIL src/b.test.ts", "  ● 다른 실패"]
  const { lines } = pickLines([...block, "", ...rest].join("\n"))
  assert.deepEqual(lines.slice(3), ["  Error: boom", ...rest])
})

test("실패가 많아 상한을 넘으면 오류 내용을 줄이고 모든 테스트의 이름을 남긴다", () => {
  const log = ["✖ failing tests:"]
  for (let i = 0; i < 20; i++) log.push(`test at a.spec.ts:${i}:1`, `✖ 실패 ${i} (1ms)`, "  Error: 첫 줄", ...Array.from({ length: 20 }, (_, n) => `  줄 ${n}`), "      at x (a.ts:1:1)")
  const { lines } = pickLines(log.join("\n"))
  assert.ok(lines.length <= 60, String(lines.length))
  assert.equal(lines.filter((line) => /^✖ 실패 \d+ /u.test(line)).length, 20)
})

test("at 으로 시작하는 오류 문장은 스택으로 보지 않고 뒤의 내용까지 고른다", () => {
  const log = [
    "✖ failing tests:",
    "test at a.spec.ts:1:1",
    "✖ 개수 (1ms)",
    "  Error: expected",
    "  at least 2 items",
    "  got 1",
    "      at async Promise.all (index 0)",
    "      at new Promise (<anonymous>) {",
    "    code: 'X'",
  ]
  assert.deepEqual(pickLines(log.join("\n")).lines.slice(3), ["  Error: expected", "  at least 2 items", "  got 1"])
})

test("Gradle 실패 로그에서 실패한 테스트 이름과 요약, 단언 오류 줄을 고른다", () => {
  const log = [
    "2026-12-09T03:10:01.0000000Z > Task :backend:test",
    "2026-12-09T03:10:02.0000000Z ",
    "2026-12-09T03:10:02.1000000Z ActionServiceTest > saves action() FAILED",
    "2026-12-09T03:10:02.2000000Z     org.opentest4j.AssertionFailedError: expected: <1> but was: <2>",
    "2026-12-09T03:10:02.3000000Z         at app//org.junit.jupiter.api.AssertionFailureBuilder.build(AssertionFailureBuilder.java:151)",
    "2026-12-09T03:10:03.0000000Z ActionServiceTest > loads action() PASSED",
    "2026-12-09T03:10:04.0000000Z 42 tests completed, 1 failed",
    "2026-12-09T03:10:05.0000000Z > Task :backend:test FAILED",
    "2026-12-09T03:10:06.0000000Z ##[error]Process completed with exit code 1.",
  ].join("\n")
  const picked = pickLines(cleanLog(log))
  assert.equal(picked.tail, false)
  assert.deepEqual(picked.lines, [
    "ActionServiceTest > saves action() FAILED",
    "    org.opentest4j.AssertionFailedError: expected: <1> but was: <2>",
    "42 tests completed, 1 failed",
    "##[error]Process completed with exit code 1.",
  ])
})

test("실패 0 건인 Gradle 요약 뒤에 다른 단계가 실패하면 요약을 고르지 않고 끝 줄을 낸다", () => {
  const log = [
    "> Task :backend:test",
    "42 tests completed, 0 failed, 1 skipped",
    "> Task :backend:jacocoTestCoverageVerification",
    "Rule violated for bundle backend: lines covered ratio is 0.71",
    "##[error]Process completed with exit code 1.",
  ].join("\n")
  const picked = pickLines(log)
  assert.equal(picked.tail, true)
  assert.ok(picked.lines.includes("Rule violated for bundle backend: lines covered ratio is 0.71"))
})

test("통과 로그에서는 고를 줄이 없어 끝 줄만 낸다", () => {
  const picked = pickLines(cleanLog(PASSED_LOG))
  assert.equal(picked.tail, true)
  assert.ok(!picked.lines.some((line) => /^실패 |##\[error\]/u.test(line)))
})

test("알려진 꼴이 없는 실패 로그는 끝 줄을 낸다", () => {
  const log = Array.from({ length: 100 }, (_, i) => `줄 ${i}`).join("\n") + "\n\n"
  const picked = pickLines(log, { tail: 40 })
  assert.equal(picked.tail, true)
  assert.equal(picked.lines.length, 40)
  assert.equal(picked.lines[0], "줄 60")
  assert.equal(picked.lines.at(-1), "줄 99")
})

test("고른 줄이 상한을 넘으면 남은 수 한 줄로 줄인다", () => {
  const log = Array.from({ length: 70 }, (_, i) => `not ok ${i + 1} - t${i}`).join("\n")
  const picked = pickLines(log)
  assert.equal(picked.lines.length, 61)
  assert.equal(picked.lines.at(-1), "… 10줄 더(LOG 파일)")
})

test("인자는 PR 번호, job 주소, --job 번호로 푼다", () => {
  assert.deepEqual(parseTarget(undefined, undefined), { kind: "branch" })
  assert.deepEqual(parseTarget("812", undefined), { kind: "pr", number: "812" })
  assert.deepEqual(parseTarget("#812", undefined), { kind: "pr", number: "812" })
  assert.deepEqual(parseTarget("https://github.com/o/r/actions/runs/11/job/22", undefined), { kind: "job", host: "github.com", slug: "o/r", run: "11", job: "22" })
  assert.deepEqual(parseTarget(undefined, "22"), { kind: "job-id", job: "22" })
  assert.deepEqual(parseTarget(undefined, "https://ghe.example.com/o/r/actions/runs/11/job/22"), { kind: "job", host: "ghe.example.com", slug: "o/r", run: "11", job: "22" })
  assert.equal(typeof parseTarget("812", "22"), "string")
  assert.equal(typeof parseTarget("https://github.com/o/r/pull/3", undefined), "string")
  assert.equal(typeof parseTarget(undefined, "abc"), "string")
})

test("롤업을 실패 job, 외부 실패, 진행 중으로 나눈다", () => {
  const run = (id: number, job: number) => `https://github.com/o/r/actions/runs/${id}/job/${job}`
  const rollup = [
    { __typename: "CheckRun", name: "Tests shard 1", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: run(1, 10), workflowName: "CI", startedAt: "2026-12-06T00:00:00Z" },
    { __typename: "CheckRun", name: "Tests shard 2", status: "IN_PROGRESS", conclusion: null, detailsUrl: run(1, 11), workflowName: "CI", startedAt: "2026-12-06T00:00:00Z" },
    { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: run(1, 12), workflowName: "CI", startedAt: "2026-12-06T00:00:00Z" },
    { __typename: "StatusContext", context: "jenkins", state: "FAILURE", targetUrl: "https://ci.example.com/7" },
    { __typename: "StatusContext", context: "deploy-preview", state: "PENDING", targetUrl: "https://ci.example.com/8" },
    { __typename: "CheckRun", name: "other-app", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://other.example.com/x", startedAt: "2026-12-06T00:00:00Z" },
    { __typename: "CheckRun", name: "fork", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/x/y/actions/runs/5/job/6", startedAt: "2026-12-06T00:00:00Z" },
  ]
  assert.deepEqual(splitChecks(rollup, undefined, "github.com", "o/r"), {
    failedJobs: [{ name: "Tests shard 1", conclusion: "FAILURE", url: run(1, 10), run: "1", job: "10" }],
    external: [
      { name: "jenkins", url: "https://ci.example.com/7" },
      { name: "other-app", url: "https://other.example.com/x" },
      { name: "fork", url: "https://github.com/x/y/actions/runs/5/job/6" },
    ],
    pending: ["Tests shard 2", "deploy-preview"],
  })
})

// ---------- 진입점 ----------
// 가짜 gh 는 상태 파일의 응답을 돌려주고 받은 인자를 한 줄씩 남긴다. runs 의 응답은 목록이면 조회마다 다음 것을 쓴다
// ci-log.ts 의 main 을 부르거나(ENTRY), 진입점이 고른 스크립트를 같은 프로세스에서 부르게 진입점 main 을 부른다(ORCH)
const ENTRY = (args: string[]) => ciLog(args)
const ORCH = (args: string[]) => orch(args, startScript)
const FAKE_GH = `const fs=require('node:fs');const a=process.argv.slice(2);const S=process.env.FAKE_STATE;const s=JSON.parse(fs.readFileSync(S,'utf8'));
fs.appendFileSync(process.env.FAKE_CALLS,a.join(' ')+'\\n');
const say=(v)=>{fs.writeSync(1,typeof v==='string'?v:JSON.stringify(v));process.exit(0)};
const no=(m)=>{fs.writeSync(2,m+'\\n');process.exit(1)};
if(a[0]==='pr'&&a[1]==='view'){if(!s.pr)no('GraphQL: Could not resolve to a PullRequest');say(s.pr)}
if(a[0]==='repo'&&a[1]==='view')say({url:'https://github.com/o/r'});
if(a[0]==='api'){const p=a[a.length-1];
 if(a.includes('POST')){if(s.postFail)no('HTTP 403');say('')}
 if(p.includes('/commits/abc/check-runs?')){if(!s.checkRuns)no('HTTP 403');say([{check_runs:s.checkRuns}])}
 if(p.includes('/actions/runs?head_sha=abc')){if(!s.headRuns)no('HTTP 403');say({workflow_runs:s.headRuns})}
 let m=p.match(/actions\\/jobs\\/(\\d+)\\/logs$/);if(m){const l=(s.logs||{})[m[1]];if(l===undefined)no('HTTP 404');say(l)}
 m=p.match(/actions\\/jobs\\/(\\d+)$/);if(m){const j=(s.jobs||{})[m[1]];if(!j)no('HTTP 404');say(j)}
 m=p.match(/actions\\/runs\\/(\\d+)$/);if(m){let r=(s.runs||{})[m[1]];if(Array.isArray(r)){const k='n'+m[1];const n=s[k]||0;s[k]=n+1;fs.writeFileSync(S,JSON.stringify(s));r=r[Math.min(n,r.length-1)]}if(!r)no('HTTP 404');say(r)}
}
no('fake gh: 모르는 호출 '+a.join(' '))`

const jobUrlOf = (run: number, job: number) => `https://github.com/o/r/actions/runs/${run}/job/${job}`

const checkRun = (name: string, run: number, job: number, status: string, conclusion: string | null) => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
  detailsUrl: jobUrlOf(run, job),
  workflowName: "CI",
  startedAt: "2026-12-06T00:00:00Z",
})

const runOf = (id: number, status: string, attempt = 1) => ({ status, run_attempt: attempt, html_url: `https://github.com/o/r/actions/runs/${id}` })

function entrySetup(t: { after(fn: () => void): void }, { ignoreOrch = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ci-log-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo)
  const memory = new MemoryGit()
  const g = (...args: string[]) => {
    const done = memory.run(["-C", repo, ...args])
    return { status: done.code, stdout: done.stdout, stderr: done.stderr }
  }
  g("init", "-q", "-b", "main")
  g("commit", "-q", "--allow-empty", "-m", "init")
  if (ignoreOrch) writeFileSync(join(repo, ".git", "info", "exclude"), "/.orch/\n")
  mkdirSync(join(root, "tmp"))
  const bins = {
    gh: FAKE_GH,
    orca: `process.stdout.write(JSON.stringify({ ok: true, result: { dispatchId: 'dispatch-ci' } }))`,
    git: (argv: string[], opts: { cwd?: string }) => memory.run(argv.slice(1), opts),
  }
  const state = join(root, "state.json")
  const calls = join(root, "calls")
  writeFileSync(calls, "")
  const setState = (value: unknown) => writeFileSync(state, JSON.stringify(value))
  setState({})
  const run = async (args: string[], cwd = repo, entry = ENTRY) => {
    const done = await callIn(
      () => withGitHub({ ...github(), writeDecision: new MemoryGitHub().writeDecision }, () => entry(args)),
      {
        ...process.env,
        GH: "gh",
        FAKE_STATE: state,
        FAKE_CALLS: calls,
        ORCH_GH_CACHE: "0",
        ORCH_CI_LOG_POLL_MS: "20",
        ORCH_DIR: join(root, "orch"),
        ORCH_MACHINE_DIR: join(root, "machine"),
        TMPDIR: join(root, "tmp"),
        GH_REPO: "",
        ORCA_TERMINAL_HANDLE: "term-ci-worker",
        ORCA: "orca",
        ORCH_SCRIPTS_DIR: fileURLToPath(new URL("..", import.meta.url)),
        ORCH_OUTPUT: "",
      },
      bins,
      { cwd },
    )
    const result = { status: done.code, stdout: done.stdout, stderr: done.stderr }
    // lines 는 `다음:` 안내를 뗀 앞부분이다. 판정 낱말과 자리가 전과 같은지 본다
    return {
      ...result,
      lines: result.stdout
        .trim()
        .split("\n")
        .map((line) => splitNext(line).head),
    }
  }
  // ORCH_DIR 의 설정 파일이 queue.required 를 준다. 진입점이 설정 참고 파일을 새로 만들지 않게 지금 것을 둔다
  freshReference(join(root, "orch"))
  writeFileSync(join(root, "orch", "config.json"), JSON.stringify({ queue: { required: ["Lint"] } }))
  const gotCalls = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
  return { root, repo, run, setState, gotCalls, g }
}

const prWith = (rollup: unknown[]) => ({ number: 7, url: "https://github.com/o/r/pull/7", headRefOid: "abc", baseRefName: "main", statusCheckRollup: rollup })

test("실패 job 과 진행 중 job 이 섞인 PR 에서 실패 줄과 로그 파일을 보인다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([checkRun("Tests shard 2", 1, 10, "COMPLETED", "FAILURE"), checkRun("Tests shard 1", 1, 11, "IN_PROGRESS", null), checkRun("Lint", 1, 12, "COMPLETED", "SUCCESS")]),
    logs: { 10: FAILED_LOG },
  })
  const r = await c.run(["7"])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.lines[0], `JOB Tests shard 2 FAILURE ${jobUrlOf(1, 10)} (필수 아님)`)
  assert.ok(r.lines.includes("  실패 skills/orch/tests/golden.spec.ts 22.1s (테스트 실패) 로그: /home/runner/work/_temp/run-tests/node.log"))
  const file = join(c.repo, ".orch", "scratch", "ci-log", "10.log")
  assert.ok(r.lines.includes(`LOG ${file}`))
  assert.doesNotMatch(readFileSync(file, "utf8"), CONTROL)
  assert.doesNotMatch(r.stdout, CONTROL)
  assert.ok(r.lines.includes("PENDING Tests shard 1"))
  assert.ok(c.gotCalls().some((line) => line.includes("--allow-escape-sequences") && line.endsWith("repos/o/r/actions/jobs/10/logs")))
})

test("실패가 없으면 로그를 받지 않고 진행 중 체크와 함께 3 으로 끝난다", async (t) => {
  const c = entrySetup(t)
  c.setState({ pr: prWith([checkRun("Tests", 1, 11, "IN_PROGRESS", null), checkRun("Lint", 1, 12, "COMPLETED", "SUCCESS")]) })
  const r = await c.run([])
  assert.equal(r.status, 3, r.stderr)
  assert.deepEqual(r.lines, ["PENDING Tests", "NO-FAILED #7 진행 중 1"])
  assert.ok(!c.gotCalls().some((line) => line.includes("/logs")))
})

test("외부 CI 의 실패만 있으면 이름과 주소를 보이고 0 으로 끝난다", async (t) => {
  const c = entrySetup(t)
  c.setState({ pr: prWith([{ __typename: "StatusContext", context: "jenkins", state: "FAILURE", targetUrl: "https://ci.example.com/7" }]) })
  const r = await c.run(["7"])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.lines, ["EXTERNAL jenkins https://ci.example.com/7"])
  assert.ok(!c.gotCalls().some((line) => line.includes("/check-runs")))
})

const externalCheck = { __typename: "CheckRun", name: "jenkins", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example.com/7" }

test("실패한 외부 체크의 요약과 본문을 길이 제한 안에서 보인다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([externalCheck]),
    checkRuns: [
      {
        name: externalCheck.name,
        details_url: externalCheck.detailsUrl,
        conclusion: "failure",
        output: { summary: "테스트가 실패했다", text: `ServiceTest FAILED\n${"x".repeat(6000)}\n숨겨질 끝` },
      },
    ],
  })
  const r = await c.run(["7"])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.lines.slice(0, 3), ["EXTERNAL jenkins https://ci.example.com/7", "  테스트가 실패했다", "  ServiceTest FAILED"])
  assert.ok(!r.stdout.includes("숨겨질 끝"))
  assert.ok(r.stdout.length < 3000)
})

test("외부 CI 요약에서 토큰이 감지되어도 비밀값이 없는 본문은 보인다", async (t) => {
  const c = entrySetup(t)
  const secret = `ghp_${"a".repeat(36)}`
  c.setState({
    pr: prWith([externalCheck]),
    checkRuns: [
      {
        name: externalCheck.name,
        details_url: externalCheck.detailsUrl,
        conclusion: "failure",
        output: { summary: `실패 요약 ${secret}`, text: "ServiceTest FAILED" },
      },
    ],
  })
  const r = await c.run(["7"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!r.stdout.includes(secret))
  assert.deepEqual(r.lines, ["EXTERNAL jenkins https://ci.example.com/7", "  (비밀값이 감지되어 출력을 가렸다)", "  ServiceTest FAILED"])
})

test("외부 체크 요약을 조회하지 못하면 주소를 보이고 종료 코드를 유지한다", async (t) => {
  const c = entrySetup(t)
  c.setState({ pr: prWith([externalCheck]) })
  const r = await c.run(["7"])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.lines, ["EXTERNAL jenkins https://ci.example.com/7"])
  assert.ok(c.gotCalls().some((line) => line.includes("/check-runs")))
})

test("외부 CI 출력에서 비밀번호와 토큰 뒤의 문자열이 한 글자도 남지 않는다", async (t) => {
  const c = entrySetup(t)
  const password = "dummy multiword password"
  const token = "dummy-token-with-visible-tail"
  c.setState({
    pr: prWith([externalCheck]),
    checkRuns: [
      {
        name: externalCheck.name,
        details_url: externalCheck.detailsUrl,
        conclusion: "failure",
        output: { summary: `password="${password}"`, text: `token=${token}` },
      },
    ],
  })
  const r = await c.run(["7"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!r.stdout.includes("multiword password"), "따옴표 안의 비밀번호 뒷부분도 가려야 한다")
  assert.ok(!r.stdout.includes(token.slice(1)), "토큰 뒷부분도 가려야 한다")
  assert.deepEqual(r.lines, ["EXTERNAL jenkins https://ci.example.com/7", "  (비밀값이 감지되어 출력을 가렸다)", "  (비밀값이 감지되어 출력을 가렸다)"])
})

test("조회가 실패하면 ERROR 를 stderr 에 내고 1 로 끝난다", async (t) => {
  const c = entrySetup(t)
  const r = await c.run(["999"])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^ERROR PR 조회 /mu)
})

test("로그 받기가 실패해도 다른 job 은 보이고 1 로 끝난다", async (t) => {
  const c = entrySetup(t)
  c.setState({ pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE"), checkRun("B", 1, 13, "COMPLETED", "FAILURE")]), logs: { 13: FAILED_LOG } })
  const r = await c.run(["7"])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^ERROR 로그 받기 /mu)
  assert.ok(r.lines.some((line) => line.startsWith("JOB B ")))
})

test("Git 이 .orch 를 무시하지 않는 저장소는 로그를 시스템 임시 폴더에 쓴다", async (t) => {
  const c = entrySetup(t, { ignoreOrch: false })
  c.setState({ pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE")]), logs: { 10: FAILED_LOG } })
  const r = await c.run(["7"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.lines.includes(`LOG ${join(c.root, "tmp", "orch-ci-log", "10.log")}`), r.stdout)
  assert.ok(!existsSync(join(c.repo, ".orch")))
})

test("--job 으로 가리킨 job 이 진행 중이면 PENDING 과 3 이다", async (t) => {
  const c = entrySetup(t)
  c.setState({ jobs: { 22: { id: 22, name: "Tests", status: "in_progress", conclusion: null, run_id: 2, run_attempt: 1, html_url: jobUrlOf(2, 22) } } })
  const r = await c.run(["--job", "22"])
  assert.equal(r.status, 3, r.stderr)
  assert.deepEqual(r.lines, ["PENDING Tests", "NO-FAILED job 22 진행 중 1"])
})

test("--rerun 은 진행 중인 실행이 끝나기를 기다렸다가 한 번 다시 돌린다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE"), checkRun("B", 1, 11, "IN_PROGRESS", null)]),
    logs: { 10: FAILED_LOG },
    jobs: { 10: { id: 10, name: "A", status: "completed", conclusion: "failure", run_id: 1, run_attempt: 1, html_url: jobUrlOf(1, 10) } },
    runs: { 1: [runOf(1, "in_progress"), runOf(1, "in_progress"), runOf(1, "completed")] },
  })
  const r = await c.run(["7", "--rerun", "--max-wait", "30"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.lines.includes("RERUN https://github.com/o/r/actions/runs/1 A"))
  const posts = c.gotCalls().filter((line) => line.includes("POST"))
  assert.deepEqual(posts, ["api -X POST --hostname github.com repos/o/r/actions/runs/1/rerun-failed-jobs"])
})

test("--rerun 은 이미 다시 돌린 실행을 건너뛴다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE")]),
    logs: { 10: FAILED_LOG },
    jobs: { 10: { id: 10, name: "A", status: "completed", conclusion: "failure", run_id: 1, run_attempt: 1, html_url: jobUrlOf(1, 10) } },
    runs: { 1: runOf(1, "queued", 2) },
  })
  const r = await c.run(["7", "--rerun"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.lines.includes("ALREADY https://github.com/o/r/actions/runs/1"))
  assert.ok(!c.gotCalls().some((line) => line.includes("POST")))
})

test("--rerun 의 한도를 넘긴 실행은 다시 돌리지 않고 끝난 실행만 돌린 뒤 3 으로 끝난다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE"), checkRun("B", 2, 20, "COMPLETED", "FAILURE")]),
    logs: { 10: FAILED_LOG, 20: FAILED_LOG },
    jobs: {
      10: { id: 10, name: "A", status: "completed", conclusion: "failure", run_id: 1, run_attempt: 1, html_url: jobUrlOf(1, 10) },
      20: { id: 20, name: "B", status: "completed", conclusion: "failure", run_id: 2, run_attempt: 1, html_url: jobUrlOf(2, 20) },
    },
    runs: { 1: runOf(1, "completed"), 2: runOf(2, "in_progress") },
  })
  const r = await c.run(["7", "--rerun", "--max-wait", "0"])
  assert.equal(r.status, 3, r.stderr)
  assert.ok(r.lines.includes("RERUN https://github.com/o/r/actions/runs/1 A"))
  assert.ok(r.lines.includes("WAITING https://github.com/o/r/actions/runs/2"))
  assert.ok(r.lines.includes("NEXT orch ci log 7 --rerun --max-wait 0"))
  assert.deepEqual(
    c.gotCalls().filter((line) => line.includes("POST")),
    ["api -X POST --hostname github.com repos/o/r/actions/runs/1/rerun-failed-jobs"],
  )
})

test("job 하나를 가리킨 --rerun 은 그 job 만 다시 돌린다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    logs: { 22: FAILED_LOG },
    runs: { 2: runOf(2, "completed") },
    jobs: { 22: { id: 22, name: "Tests", status: "completed", conclusion: "failure", run_id: 2, run_attempt: 1, html_url: jobUrlOf(2, 22) } },
  })
  const r = await c.run([jobUrlOf(2, 22), "--rerun"])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.lines[0], `JOB Tests FAILURE ${jobUrlOf(2, 22)}`)
  assert.deepEqual(
    c.gotCalls().filter((line) => line.includes("POST")),
    ["api -X POST --hostname github.com repos/o/r/actions/jobs/22/rerun"],
  )
})

test("워크트리에서 부른 --rerun 은 명령 표를 거쳐도 GitHub 를 부르기 전에 거절한다", async (t) => {
  const c = entrySetup(t)
  const tree = join(c.root, "tree")
  c.g("worktree", "add", "-q", "-b", "w", tree)
  c.setState({ pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE")]), logs: { 10: FAILED_LOG } })
  const r = await c.run(["ci", "log", "--rerun"], tree, ORCH)
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stdout, /^REFUSED .*ci-rerun.*orch worker ask/)
  assert.deepEqual(c.gotCalls(), [])
  const read = await c.run(["ci", "log", "7"], tree, ORCH)
  assert.equal(read.status, 0, read.stderr)
  assert.ok(read.lines.includes(`LOG ${join(realpathSync(tree), ".orch", "scratch", "ci-log", "10.log")}`), read.stdout)
})

test("CI 재실행이 허락된 워크트리는 자기 PR의 실패 작업만 다시 돌린다", async (t) => {
  const c = entrySetup(t)
  const tree = join(c.root, "tree")
  assert.equal(c.g("worktree", "add", "-q", "-b", "w", tree).status, 0)
  const spec = join(c.root, "spec-ci.md")
  const launches = join(c.root, "orch", "state", "launched-workers")
  mkdirSync(launches, { recursive: true })
  writeFileSync(
    join(launches, "dispatch-ci.json"),
    JSON.stringify({
      dispatch: "dispatch-ci",
      terminal: "term-ci-worker",
      worktree: realpathSync(tree),
      branch: "w",
      spec,
    }),
  )
  function writeSpec(permissions: string) {
    writeFileSync(
      spec,
      [
        "---",
        "version: 1",
        "kind: work",
        "branch: w",
        "common: spec-common.md",
        "paths: [test.ts]",
        "worker: {agent: codex, model: gpt-6.2-sol, effort: low, row: impl-planned, reason: 구현}",
        "board: {none: 검증용}",
        "loop: {none: 테스트}",
        `permissions: ${permissions}`,
        "---",
        "# CI 검증",
      ].join("\n"),
    )
  }
  c.setState({
    pr: { ...prWith([checkRun("Tests", 1, 10, "COMPLETED", "FAILURE")]), headRefName: "w", isCrossRepository: false },
    jobs: { 10: { run_attempt: 1 } },
    runs: { 1: runOf(1, "completed") },
    logs: { 10: FAILED_LOG },
  })
  for (const permissions of ["[push, pr-create]", "[]"]) {
    writeSpec(permissions)
    const denied = await c.run(["--rerun"], tree)
    assert.equal(denied.status, 1, denied.stderr)
    assert.match(denied.stdout, /^REFUSED .*ci-rerun/)
  }
  writeFileSync(spec, "브랜치: `w`\n허락: push 와 실패한 CI 작업 재실행을 허락했다.\n")
  const legacy = await c.run(["--rerun"], tree)
  assert.equal(legacy.status, 1, legacy.stderr)
  assert.match(legacy.stdout, /^REFUSED .*ci-rerun/)
  assert.deepEqual(c.gotCalls(), [])

  writeSpec("[ci-rerun]")
  assert.match((await c.run(["8", "--rerun"], tree)).stdout, /^REFUSED 이 워크트리/)
  assert.match((await c.run(["https://github.com/other/repo/actions/runs/1/job/10", "--rerun"], tree)).stdout, /^REFUSED 이 작업 PR/)
  assert.deepEqual(
    c.gotCalls().filter((line) => line.includes("POST")),
    [],
  )

  const r = await c.run([jobUrlOf(1, 10), "--rerun"], tree)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(
    c.gotCalls().filter((line) => line.includes("POST")),
    ["api -X POST --hostname github.com repos/o/r/actions/jobs/10/rerun"],
  )
})

test("사용법 오류와 git 저장소 밖은 2 다", async (t) => {
  const c = entrySetup(t)
  assert.equal((await c.run(["7", "--job", "1"])).status, 2)
  assert.equal((await c.run(["7", "--max-wait", "5"])).status, 2)
  assert.equal((await c.run(["7", "--rerun", "--max-wait", ""])).status, 2)
  assert.equal((await c.run(["7"], c.root)).status, 2)
})

test("진입점은 orch ci log 를 ci-log.ts 에 같은 인자로 넘긴다", async (t) => {
  const c = entrySetup(t)
  const r = await throughEntry((start) => orch(["ci", "log", "7", "--rerun"], start), c.repo)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["ci/ci-log.ts", ["7", "--rerun"]]],
  )
})

test("콜론 꼴 색 코드도 지운다", () => {
  assert.equal(cleanLog(`${ESC}[38:5:196m빨강${ESC}[0m`), "빨강")
})

test("실행의 실패 job 가운데 하나라도 지금 회차에서 실패했으면 행 차례와 상관없이 다시 돌린다", async (t) => {
  for (const order of [
    ["B", "A"],
    ["A", "B"],
  ]) {
    const c = entrySetup(t)
    const rows = { A: checkRun("A", 1, 10, "COMPLETED", "FAILURE"), B: checkRun("B", 1, 11, "COMPLETED", "FAILURE") }
    c.setState({
      pr: prWith(order.map((name) => rows[name as "A" | "B"])),
      logs: { 10: FAILED_LOG, 11: FAILED_LOG },
      jobs: {
        10: { id: 10, name: "A", status: "completed", conclusion: "failure", run_id: 1, run_attempt: 2, html_url: jobUrlOf(1, 10) },
        11: { id: 11, name: "B", status: "completed", conclusion: "failure", run_id: 1, run_attempt: 1, html_url: jobUrlOf(1, 11) },
      },
      runs: { 1: runOf(1, "completed", 2) },
    })
    const r = await c.run(["7", "--rerun"])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!r.lines.some((line) => line.startsWith("ALREADY")), order.join())
    assert.equal(c.gotCalls().filter((line) => line.includes("POST")).length, 1, order.join())
  }
})

test("job 을 가리킨 --rerun 도 이미 다시 돌린 실행은 건너뛴다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    logs: { 22: FAILED_LOG },
    runs: { 2: runOf(2, "in_progress", 2) },
    jobs: { 22: { id: 22, name: "Tests", status: "completed", conclusion: "failure", run_id: 2, run_attempt: 1, html_url: jobUrlOf(2, 22) } },
  })
  const r = await c.run(["--job", "22", "--rerun"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.lines.includes("ALREADY https://github.com/o/r/actions/runs/2"))
  assert.ok(!c.gotCalls().some((line) => line.includes("POST")))
})

test("--rerun 은 여러 번 조회한 뒤 한도에 걸리면 WAITING 과 따옴표 친 NEXT 로 3 이다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE")]),
    logs: { 10: FAILED_LOG },
    jobs: { 10: { id: 10, name: "A", status: "completed", conclusion: "failure", run_id: 1, run_attempt: 1, html_url: jobUrlOf(1, 10) } },
    runs: { 1: [runOf(1, "in_progress")] },
  })
  const waits = fakeWaits(t)
  const r = await c.run(["#7", "--rerun", "--max-wait", "1"])
  assert.equal(r.status, 3, r.stderr)
  // 한도 1초를 조회 간격 20ms 씩 쉬며 채운 뒤 그만둔다
  assert.deepEqual(waits, Array(50).fill(20))
  assert.ok(r.lines.includes("WAITING https://github.com/o/r/actions/runs/1"))
  assert.ok(r.lines.includes("NEXT orch ci log '#7' --rerun --max-wait 1"), r.stdout)
  // 회차 확인 한 번, 첫 조회 한 번, 쉰 뒤마다 한 번
  assert.equal(c.gotCalls().filter((line) => line.endsWith("actions/runs/1")).length, 52)
  assert.ok(!c.gotCalls().some((line) => line.includes("POST")))
})

test("대기 중 실행 조회가 한 번 실패해도 다음 조회에서 이어 간다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([checkRun("A", 1, 10, "COMPLETED", "FAILURE")]),
    logs: { 10: FAILED_LOG },
    jobs: { 10: { id: 10, name: "A", status: "completed", conclusion: "failure", run_id: 1, run_attempt: 1, html_url: jobUrlOf(1, 10) } },
    runs: { 1: [runOf(1, "in_progress"), null, runOf(1, "completed")] },
  })
  const r = await c.run(["7", "--rerun", "--max-wait", "30"])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.lines.includes("RERUN https://github.com/o/r/actions/runs/1 A"))
})

// 같은 HEAD 의 워크플로 실행 목록(actions/runs?head_sha=)의 한 줄
const headRun = (id: number, status: string, conclusion: string | null) => ({ id, workflow_id: 5, status, conclusion })

test("같은 HEAD 의 새 실행에 밀려 취소된 옛 실행은 실패로 보이지 않고 다시 돌리지 않는다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([checkRun("Tests (${{ matrix.shard }})", 1, 10, "COMPLETED", "CANCELLED")]),
    logs: { 10: FAILED_LOG },
    jobs: { 10: { run_attempt: 1 } },
    runs: { 1: runOf(1, "completed") },
    headRuns: [headRun(2, "queued", null), headRun(1, "completed", "cancelled")],
  })
  const r = await c.run(["7", "--rerun"])
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.deepEqual(r.lines, ["PENDING Tests (${{ matrix.shard }})", "NO-FAILED #7 진행 중 1"])
  assert.ok(!c.gotCalls().some((line) => line.includes("POST")))
})

test("취소된 옛 실행의 늦게 시작한 후속 job 이 새 실행의 실패를 가리지 않는다", async (t) => {
  const c = entrySetup(t)
  c.setState({
    pr: prWith([{ ...checkRun("Gate", 1, 10, "COMPLETED", "FAILURE"), startedAt: "2026-12-06T00:09:00Z" }, checkRun("Gate", 2, 20, "COMPLETED", "FAILURE")]),
    logs: { 10: FAILED_LOG, 20: FAILED_LOG },
    jobs: { 10: { run_attempt: 1 }, 20: { run_attempt: 1 } },
    runs: { 1: runOf(1, "completed"), 2: runOf(2, "completed") },
    headRuns: [headRun(2, "in_progress", null), headRun(1, "completed", "cancelled")],
  })
  const r = await c.run(["7", "--rerun"])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.deepEqual(
    c.gotCalls().filter((line) => line.includes("POST")),
    ["api -X POST --hostname github.com repos/o/r/actions/runs/2/rerun-failed-jobs"],
  )
})
