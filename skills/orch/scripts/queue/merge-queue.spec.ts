// 머지 큐의 main 을 GitHub 메모리 모델과 git, 훅, 셸 명령 가짜로 부른다.
import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, extname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { BOT, BOT_SETTING, receipt } from "../../tests/fixtures/codex-review.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import { portRunner, withFakeState } from "../../tests/fixtures/merge-queue-run.ts"
import type { FakeStateGitHub } from "../../tests/fixtures/github-memory.ts"
import { callIn, queueIn, shell } from "../../tests/helpers/queue-world.ts"
import type { Bins, Done, HookFake } from "../../tests/helpers/queue-world.ts"
import type { RunResult } from "../lib/proc.ts"
import { sendOrcaRun } from "../../tests/helpers/send-orca-fake.ts"
import { CODEX_LIMIT_REQUEST } from "../../tests/fixtures/worker-screens.ts"
import { finishActiveQueue, finishSignal, main } from "./merge_queue.ts"
import { assertNoPortedGh } from "../../tests/fixtures/github-memory.ts"

const SCRIPT = fileURLToPath(new URL("./merge_queue.ts", import.meta.url))
const SCRIPTS = dirname(dirname(SCRIPT))

type Json = Record<string, unknown>
type Ctx = {
  tmp: string
  stateFile: string
  logFile: string
  sweepLog: string
  env: NodeJS.ProcessEnv
  bins: Bins
  hooks: Record<string, HookFake>
  command: (name: string, action: (env: NodeJS.ProcessEnv) => void | RunResult) => string
  call: (args: string[]) => Promise<Done>
  log: () => string
  state: () => Json
  writeState: (state: Json) => void
  runQueue: (state: Json, args: string[], threads?: string) => Promise<Done>
}

function setup(t: TestContext): Ctx {
  const tmp = mkdtempSync(join(tmpdir(), "merge-queue-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const stateFile = join(tmp, "state.json")
  const logFile = join(tmp, "log.txt")
  const ghCalls = join(tmp, "gh-calls.txt")
  const sweepLog = join(tmp, "sweep.txt")
  const sweep = join(tmp, "sweep.py")
  const hooks: Record<string, HookFake> = {}
  const commands: Record<string, (env: NodeJS.ProcessEnv) => void | RunResult> = {}
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: "orca",
    NOTICE_LOG: join(tmp, "notices.jsonl"),
    FAKE_STATE: stateFile,
    FAKE_LOG: logFile,
    FAKE_GH_CALLS: ghCalls,
    FAKE_REMOTE_HEAD: "abc",
    TMPDIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    MERGE_QUEUE_FAKE_GIT: "1",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    CLEANUP_SWEEP: sweep,
  }
  const bins: Bins = {
    git: FAKE_GIT,
    bash: shell(commands),
    orca: (argv) => {
      appendFileSync(env.NOTICE_LOG!, JSON.stringify(argv.slice(1)) + "\n")
      return result(JSON.stringify({ ok: true, result: { message: { id: "notice" } } }))
    },
    python3: (argv, opts) => {
      assert.equal(argv[1], env.CLEANUP_SWEEP)
      writeFileSync(sweepLog, argv[1] === sweep ? argv.slice(2).join(" ") : `out=${opts.env?.ORCH_OUTPUT ?? ""}`)
      return result()
    },
  }
  delete env.GH
  // 핸들러는 --repo 의 .orch/hooks 에 둔다. 바깥 환경의 ORCH_DIR 이 그 위치를 바꾸지 않게 한다
  delete env.ORCH_DIR
  const writeState = (state: Json) => writeFileSync(stateFile, JSON.stringify(state))
  const call = async (args: string[]) => {
    const r = await queueIn(args, env, bins, { hooks })
    assertNoPortedGh(existsSync(ghCalls) ? readFileSync(ghCalls, "utf8") : "")
    return r
  }
  return {
    tmp,
    stateFile,
    logFile,
    sweepLog,
    env,
    bins,
    hooks,
    command: (name, action) => {
      commands[name] = action
      return name
    },
    call,
    log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : ""),
    state: () => JSON.parse(readFileSync(stateFile, "utf8")) as Json,
    writeState,
    runQueue: (state, args, threads = "0") => {
      writeState(state)
      return call(["--repo", tmp, "--threads-cmd", `echo ${threads}`, ...args])
    },
  }
}

function result(stdout = ""): RunResult {
  return { code: 0, stdout, stderr: "", timedOut: false }
}

function changePr(c: Ctx, fields: Json): void {
  const state = c.state()
  Object.assign(state["1"] as Json, fields)
  c.writeState(state)
}

function copyTurn(c: Ctx, dir: string, seen: string): string {
  return c.command("차례 기록 복사", () => {
    const records = readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .sort()
    writeFileSync(seen, records.map((file) => readFileSync(join(dir, file), "utf8")).join(""))
  })
}

function pr(over: Json = {}): Json {
  return {
    state: "OPEN",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
    mergeable: "MERGEABLE",
    url: "https://git.example.com/owner/repo/pull/1",
    headRefName: "feat",
    baseRefName: "main",
    headRefOid: "abc",
    isCrossRepository: false,
    ...over,
  }
}

function check(name: string, conclusion = "SUCCESS"): Json {
  return { name, status: "COMPLETED", conclusion }
}

function rules(...names: string[]): Json[] {
  return [{ type: "required_status_checks", parameters: { required_status_checks: names.map((context) => ({ context })) } }]
}

const FAILED = [{ status: "COMPLETED", conclusion: "FAILURE" }]

function both(r: Done): string {
  return `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
}

function has(text: string, part: string, detail = text): void {
  assert.ok(text.includes(part), `${JSON.stringify(part)} 가 없다:\n${detail}`)
}

function lacks(text: string, part: string, detail = text): void {
  assert.ok(!text.includes(part), `${JSON.stringify(part)} 가 있으면 안 된다:\n${detail}`)
}

// 로그에서 머지 호출만 고른다. git 줄의 merge-base 와, 경로 끝이 pr 인 임시 디렉터리 인자는 머지가 아니다
function mergedLines(log: string): string[] {
  return log.split("\n").filter((line) => {
    const tokens = line.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || tokens[0] === "git") return false
    return tokens[0] === "pulls.merge" || (tokens[0] === "pr" && tokens[1] === "merge") || (tokens[0] === "gh" && tokens[1] === "pr" && tokens[2] === "merge")
  })
}

function count(text: string, part: string): number {
  return text.split(part).length - 1
}

describe("merge_queue 기본 흐름", () => {
  const reviewHead = "a".repeat(40)
  const oldReviewHead = "b".repeat(40)
  const reviewer = { __typename: "Bot", login: "chatgpt-codex-connector" }
  const receipt = (oid: string) => ({ author: reviewer, body: `Reviewed commit: ${oid}\n<!-- review-done -->`, createdAt: "2026-01-01T00:00:00Z" })
  const running = { author: reviewer, body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: reviewHead, status: "running" } })} -->` }
  const reviewState = (c: Ctx, snapshot: Json) => {
    mkdirSync(join(c.tmp, ".orch"), { recursive: true })
    writeFileSync(
      join(c.tmp, ".orch", "config.json"),
      JSON.stringify({
        queue: {
          auto_review: {
            trusted_bots: [
              {
                login: reviewer.login,
                receipt_marker: "<!-- review-done -->",
                reviewed_commit: "Reviewed commit: ([0-9a-f]{40})",
                request_comment: "@codex review",
              },
            ],
          },
        },
      }),
    )
    return { "1": pr({ headRefOid: reviewHead, bot_review: snapshot }), _remote_head: reviewHead }
  }

  test("앞 영수증이 무효여도 진행 중인 리뷰 결과가 오면 머지한다", async (t) => {
    const c = setup(t)
    const state = reviewState(c, { comments: [receipt(oldReviewHead), running], commits: [reviewHead], appear: { left: 3, set: { comments: [receipt(reviewHead)] } } })
    const result = await c.runQueue(state, ["--no-sweep", "1"])
    assert.equal(result.code, 0, both(result))
    has(result.stdout, "REVIEW-WAIT 1 1분째 봇 리뷰를 기다린다")
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${reviewHead}"}`)
  })

  test("현재 HEAD 리뷰가 대기 한도를 넘기면 이유를 남기고 보류한다", async (t) => {
    const c = setup(t)
    const result = await c.runQueue(reviewState(c, { comments: [running] }), ["--no-sweep", "--review-timeout", "1", "1"])
    assert.equal(result.code, 1, both(result))
    has(result.stdout, "REVIEW-WAIT 1 1분째 봇 리뷰를 기다린다")
    lacks(result.stdout, "REVIEW-WAIT 1 2분째")
    has(result.stdout, "STOP 1")
    has(result.stdout, "현재 HEAD 를 확인한 봇 영수증이 없다")
    lacks(c.log(), "pulls.merge 1")
  })

  test("요청 댓글만 있으면 큐가 앞 영수증으로 머지하지 않는다", async (t) => {
    const c = setup(t)
    const request = { id: "request", author: { __typename: "User", login: "me" }, body: "@codex review" }
    const snapshot = {
      comments: [receipt(oldReviewHead), request],
      commits: [oldReviewHead, reviewHead],
      timelinePages: [[{ __typename: "IssueComment", id: request.id }], [{ __typename: "PullRequestCommit", commit: { oid: reviewHead } }]],
    }
    const result = await c.runQueue(reviewState(c, snapshot), ["--no-sweep", "--review-timeout", "1", "1"])
    assert.equal(result.code, 1, both(result))
    has(result.stdout, "요청한 현재 HEAD 의 리뷰 결과를 기다린다")
    has(result.stdout, "REVIEW-WAIT 1 1분째 봇 리뷰를 기다린다")
    lacks(c.log(), "pulls.merge 1")
  })

  test("처음 판정한 뒤 들어온 리뷰 요청도 머지 직전에 확인한다", async (t) => {
    const c = setup(t)
    const snapshot = {
      comments: [receipt(oldReviewHead)],
      commits: [oldReviewHead, reviewHead],
      appear: {
        left: 2,
        set: {
          timelineItems: [
            { __typename: "PullRequestCommit", commit: { oid: reviewHead } },
            { __typename: "ReviewRequestedEvent", requestedReviewer: reviewer },
          ],
        },
      },
    }
    const result = await c.runQueue(reviewState(c, snapshot), ["--no-sweep", "--review-timeout", "1", "1"])
    assert.equal(result.code, 1, both(result))
    has(result.stdout, "요청한 현재 HEAD 의 리뷰 결과를 기다린다")
    lacks(c.log(), "pulls.merge 1")
  })

  // 사용자 결정 2026-11-24: 머지 전 검사는 PR 본문의 완료 근거 블록을 보지 않는다
  test("기능 PR 은 본문에 완료 근거 블록이 없거나 대기, 옛 커밋이어도 다른 조건이 통과면 머지한다", async (t) => {
    const head = "a".repeat(40)
    const block = (review: string, commit: string) => `<!-- fos-feature-evidence -->\n검증 커밋: ${commit}\n독립 리뷰: ${review}\n<!-- /fos-feature-evidence -->`
    for (const body of ["", block("대기 | 리뷰 전", head), block("통과 | 링크", "b".repeat(40))]) {
      const c = setup(t)
      c.env.FAKE_REMOTE_HEAD = head
      mkdirSync(join(c.tmp, ".orch", "specs"), { recursive: true })
      writeFileSync(join(c.tmp, ".orch", "specs", "feature.md"), "브랜치: `feat`\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)\n")
      const r = await c.runQueue({ "1": pr({ headRefOid: head, body }) }, ["1"])
      assert.equal(r.code, 0, both(r))
      assert.equal(c.state()["1"].state, "MERGED")
    }
  })

  // 메모리 모델은 공유 캐시를 흉내 내지 않는다. 옛 completed 실패 캐시를 건너뛰는지는 STOP 전 체크 조회가 refresh 로 새로 읽는지로 본다.
  // refresh 가 캐시를 건너뛰는 동작 자체는 lib/github/gh-budget.spec.ts 가 본다
  test("옛 completed 실패 캐시가 있어도 STOP 전에 새 실행의 성공을 읽는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("verify")] }) }, ["--required", "verify", "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "QUEUE-DONE")
    assert.ok(
      c
        .log()
        .split("\n")
        .some((line) => line.startsWith("checks.rollup 1 abc ") && line.includes('"refresh":true')),
      c.log(),
    )
  })
  test("머지 전 명령 중 같은 HEAD 에 재실행이 시작되면 completed 캐시로 머지하지 않는다", async (t) => {
    const c = setup(t)
    c.env.ORCH_GH_CACHE = "1"
    const code = c.command("체크 재실행", () => changePr(c, { statusCheckRollup: [{ name: "verify", status: "IN_PROGRESS" }] }))
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("verify")] }) }, ["--required", "verify", `1:${code}`])
    assert.equal(r.code, 1, both(r))
    // 머지 직전 확인도 조건 표(checkReadiness)로 묻는다. 캐시 없이 읽은 체크가 진행 중이라 멈춘다
    has(r.stdout, "STOP 1 체크가 아직 끝나지 않았다(진행 중 1")
    lacks(c.log(), "pulls.merge")
  })
  // fos-study 2026-11-27: CI 가 없는 저장소에서 큐가 5분 동안 짧은 출력 없이 기다려 멈춘 것으로 보였다
  test("체크가 하나도 없으면 기다리지 않고 머지 전 검사와 같은 이유로 멈추고 설정을 켜면 머지한다", async (t) => {
    const c = setup(t)
    // 실제 대기 5분(--missing-timeout 기본값)을 0.6초로 줄인다. 바로 멈추면 그보다 훨씬 짧다
    c.env.MERGE_QUEUE_SLEEP_SCALE = "0.002"
    c.env.ORCH_OUTPUT = "short"
    const state = { "1": pr({ statusCheckRollup: [] }) }
    const args = ["--no-sweep", "--stop-on-hold", "1"]
    const held = await c.runQueue(state, args)
    assert.equal(held.code, 1, both(held))
    has(held.stdout, "STOP 1 PR 에 CI 체크가 하나도 없다. CI 가 없는 저장소면 queue.allow_no_checks 를 켠다")
    lacks(held.stdout, "CHECK-WAIT")
    lacks(c.log(), "pulls.merge")
    delete c.env.ORCH_OUTPUT

    config(c, { queue: { allow_no_checks: true } })
    const merged = await c.runQueue(state, args)
    assert.equal(merged.code, 0, both(merged))
    has(merged.stdout, "QUEUE-DONE")
  })
  test("라벨과 경로 규칙이 더한 필수 체크가 SKIPPED 면 머지하지 않고, 라벨이 없으면 그 체크를 보지 않는다", async (t) => {
    const c = setup(t)
    config(c, { queue: { required_rules: [{ when: { label: "검사:전체", paths: "e2e/**" }, require: "e2e-tests" }] } })
    const files_rest = [{ filename: "e2e/login.spec.ts", status: "modified", previous_filename: null }]
    const rollup = [check("Tests"), check("e2e-tests", "SKIPPED")]
    const args = ["--no-sweep", "--stop-on-hold", "--required", "Tests", "1"]
    const held = await c.runQueue({ "1": pr({ statusCheckRollup: rollup, labels: [{ name: "검사:전체" }], files_rest }) }, args)
    assert.equal(held.code, 1, both(held))
    has(held.stdout, "e2e-tests(SKIPPED)")
    lacks(c.log(), "pulls.merge")

    // 규칙이 더한 필수 체크는 --allow-fail 에 있어도 실패를 허용하지 않는다
    const allowing = await c.runQueue({ "1": pr({ statusCheckRollup: rollup, labels: [{ name: "검사:전체" }], files_rest }) }, ["--allow-fail", "e2e-tests", ...args])
    assert.equal(allowing.code, 1, both(allowing))
    has(allowing.stdout, "e2e-tests(SKIPPED)")

    const merged = await c.runQueue({ "1": pr({ statusCheckRollup: rollup, labels: [], files_rest }) }, args)
    assert.equal(merged.code, 0, both(merged))
    has(merged.stdout, "QUEUE-DONE")
  })
  test("queue.block_skipped_required 를 켜면 SKIPPED 필수 체크로 머지하지 않는다", async (t) => {
    const c = setup(t)
    const state = { "1": pr({ statusCheckRollup: [check("Tests", "SKIPPED")] }) }
    const args = ["--no-sweep", "--stop-on-hold", "--required", "Tests", "1"]
    const passed = await c.runQueue(state, args)
    assert.equal(passed.code, 0, both(passed))
    config(c, { queue: { block_skipped_required: true } })
    const held = await c.runQueue(state, args)
    assert.equal(held.code, 1, both(held))
    has(held.stdout, "Tests(SKIPPED)")
  })
  test("체크를 기다리는 동안 몇 분째 무엇을 기다리는지 짧은 출력에도 낸다", async (t) => {
    const c = setup(t)
    c.env.ORCH_OUTPUT = "short"
    const state = { "1": pr({ statusCheckRollup: [{ name: "Tests", status: "IN_PROGRESS" }], appear: { left: 30, checks: [] } }) }
    const r = await c.runQueue(state, ["--no-sweep", "--stop-on-hold", "--check-timeout", "10", "1"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^CHECK-WAIT 1 1분째 진행 중인 체크 1개가 끝나기를 기다린다$/m)
    assert.match(r.stdout, /^CHECK-WAIT 1 3분째 진행 중인 체크 1개가 끝나기를 기다린다$/m)
    has(r.stdout, "체크 대기 10분 초과")
  })
  test("체크 대기를 끝낸 뒤 새 체크가 붙으면 머지 전 명령에 들어가지 않는다", async (t) => {
    const c = setup(t)
    c.env.ORCH_GH_CACHE = "0"
    const marker = join(c.tmp, "before.txt")
    const state = {
      "1": pr({
        statusCheckRollup: [{ ...check("Tests"), completedAt: "2026-01-01T00:00:00Z" }],
        // 체크 대기를 지난 뒤 머지 전 검사에서 새 체크를 본다.
        appear: { left: 9, checks: [{ name: "Lint", status: "IN_PROGRESS" }] },
      }),
    }
    const held = await c.runQueue(state, ["--no-sweep", "--stop-on-hold", `1:${c.command("실행 표시", () => writeFileSync(marker, ""))}`])
    assert.equal(held.code, 1, `${both(held)}\n${c.log()}`)
    has(held.stdout, "체크가 아직 끝나지 않았다(진행 중 1")
    assert.equal(existsSync(marker), false)
    lacks(c.log(), "pulls.merge")
  })
  test("취소 뒤 같은 HEAD 의 새 실행이 성공하면 머지하고 다른 HEAD 성공은 쓰지 않는다", async (t) => {
    const rollup = [
      { ...check("verify", "CANCELLED"), startedAt: "2026-10-30T01:00:00Z", checkSuite: { workflowRun: { workflow: { name: "CI" } } } },
      { ...check("verify"), startedAt: "2026-10-30T02:00:00Z", checkSuite: { workflowRun: { workflow: { name: "CI" } } }, headSha: "abc" },
    ]
    const c = setup(t)
    c.env.ORCH_GH_CACHE = "1"
    const passed = await c.runQueue({ "1": pr({ statusCheckRollup: rollup }) }, ["--required", "verify", "1"])
    assert.equal(passed.code, 0, both(passed))
    has(passed.stdout, "QUEUE-DONE")
    const d = setup(t)
    const failed = await d.runQueue({ "1": pr({ statusCheckRollup: [rollup[0], { ...rollup[1], headSha: "old" }] }) }, ["--required", "verify", "1"])
    assert.equal(failed.code, 1, both(failed))
    lacks(d.log(), "pulls.merge")
  })
  test("캐시가 꺼져 있어도 draft 전환으로 취소된 옛 실행 대신 뒤의 성공을 쓴다", async (t) => {
    const c = setup(t)
    c.env.ORCH_GH_CACHE = "0"
    const names = ["backend", "changes", "frontend", "infra", "pr-result"]
    const rollup = names.flatMap((name) =>
      ["CANCELLED", "SUCCESS"].map((conclusion, i) => ({
        ...check(name, conclusion),
        startedAt: `2026-10-30T0${i + 1}:00:00Z`,
        workflowName: "PR CI",
      })),
    )
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: rollup }) }, ["--required", names.join(","), "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "QUEUE-DONE")
  })
  test("머지하고 머지 전 명령에 PR, BRANCH, OWNER, REPO 를 넘긴다", async (t) => {
    const c = setup(t)
    c.env.ORCH_GH_CACHE = "1"
    const marker = join(c.tmp, "before.txt")
    const command = c.command("머지 전 명령 환경 기록", (env) => writeFileSync(marker, `${env.PR} ${env.BRANCH} ${env.OWNER}/${env.REPO}\n`))
    const r = await c.runQueue({ "1": pr() }, [`1:${command}`])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "QUEUE-DONE")
    assert.equal(readFileSync(marker, "utf8"), "1 feat owner/repo\n")
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"abc"}')
    has(c.log(), "git push -q --force-with-lease=refs/heads/feat:abc origin --delete refs/heads/feat")
    t.diagnostic(
      `기본 PR 머지의 gh 호출: ${
        c
          .log()
          .split("\n")
          .filter((line) => /^(pr|api) /.test(line)).length
      }`,
    )
  })

  test("도는 동안 차례 기록에 남은 PR, 차례 PR, 단계를 쓰고 끝나면 끝 단계로 남긴다", async (t) => {
    const c = setup(t)
    const dir = join(realpathSync(c.tmp), ".orch", "state", "queue-turn")
    const seen = join(c.tmp, "seen.json")
    const r = await c.runQueue({ "1": pr(), "2": pr({ headRefName: "feat2" }) }, [`1:${copyTurn(c, dir, seen)}`, "2"])
    assert.equal(r.code, 0, both(r))
    const turn = JSON.parse(readFileSync(seen, "utf8")) as Json
    assert.deepEqual({ prs: turn.prs, pr: turn.pr, phase: turn.phase }, { prs: [1, 2], pr: 1, phase: "머지 전 명령" })
    assert.equal(typeof turn.pid, "number")
    assert.equal("run" in turn, false, "정리 인자에 Run 이 없으면 run 필드를 쓰지 않는다")
    const left = readdirSync(dir)
    assert.equal(left.length, 1)
    const end = JSON.parse(readFileSync(join(dir, left[0]), "utf8")) as Json
    assert.deepEqual({ prs: end.prs, pr: end.pr, phase: end.phase, held: end.held }, { prs: [], pr: null, phase: "끝", held: [] })
  })

  test("정리 인자에 Run 을 주고 띄운 큐는 도는 동안과 끝난 뒤의 차례 기록에 그 Run 을 남긴다", async (t) => {
    const c = setup(t)
    const dir = join(realpathSync(c.tmp), ".orch", "state", "queue-turn")
    const seen = join(c.tmp, "seen.json")
    const r = await c.runQueue({ "1": pr() }, ["--sweep-arg", "--run", "--sweep-arg", "run_x", `1:${copyTurn(c, dir, seen)}`])
    assert.equal(r.code, 0, both(r))
    has(readFileSync(seen, "utf8"), '"run":"run_x"')
    const [name] = readdirSync(dir)
    const end = JSON.parse(readFileSync(join(dir, name), "utf8")) as Json
    assert.deepEqual({ phase: end.phase, run: end.run }, { phase: "끝", run: "run_x" })
  })

  test("차례가 왔을 때 체크가 60초 넘게 전에 끝나 있었으면 다시 보는 대기를 건너뛴다. 끝난 시각을 모르면 기다린다", async (t) => {
    const old = new Date(Date.now() - 5 * 60_000).toISOString()
    const c = setup(t)
    const settled = await c.runQueue({ "1": pr({ statusCheckRollup: [{ ...check("verify"), completedAt: old }] }) }, ["--required", "verify", "1"])
    assert.equal(settled.code, 0, both(settled))
    has(settled.stdout, "1 체크가 60초 넘게 전에 끝나 있어 다시 보는 대기를 건너뛴다")
    const d = setup(t)
    const recent = await d.runQueue({ "1": pr({ statusCheckRollup: [{ ...check("verify"), completedAt: new Date().toISOString() }] }) }, ["--required", "verify", "1"])
    assert.equal(recent.code, 0, both(recent))
    lacks(recent.stdout, "다시 보는 대기를 건너뛴다")
    const e = setup(t)
    const unknown = await e.runQueue({ "1": pr({ statusCheckRollup: [{ ...check("verify"), completedAt: old }, check("lint")] }) }, ["--required", "verify", "1"])
    assert.equal(unknown.code, 0, both(unknown))
    lacks(unknown.stdout, "다시 보는 대기를 건너뛴다")
  })

  test("머지가 끝나면 정리를 base 와 --sweep-arg 로 부른다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ baseRefName: "develop" }) }, ["--sweep-arg", "--run", "--sweep-arg", "run x", "1"])
    assert.equal(r.code, 0, both(r))
    // --repo 는 옮겨 간 작업 디렉터리라 실경로다(macOS 의 임시 폴더는 /var 링크 아래다)
    has(readFileSync(c.sweepLog, "utf8"), `--repo ${realpathSync(c.tmp)} --base develop --apply --run run x`)
  })

  test("큐가 볼 때 이미 머지돼 있던 PR 의 base 도 정리한다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ state: "MERGED", baseRefName: "develop" }) }, ["1"])
    has(r.stdout, "1 이미 MERGED")
    has(readFileSync(c.sweepLog, "utf8"), "--base develop --apply")
  })

  test("이미 머지된 PR 의 base 를 읽지 못하면 빈 base 로 정리를 부르지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ state: "MERGED", baseRefName: "" }) }, ["1"])
    has(r.stdout, "1 이미 MERGED")
    assert.ok(!existsSync(c.sweepLog), both(r))
  })

  test("--no-sweep 이나 --stop-on-hold 의 보류로 멈추면 정리를 부르지 않는다", async (t) => {
    const c = setup(t)
    let r = await c.runQueue({ "1": pr() }, ["--no-sweep", "1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(c.sweepLog), false)
    r = await c.runQueue({ "1": pr() }, ["--stop-on-hold", "1"], "2")
    assert.equal(r.code, 1, both(r))
    assert.equal(existsSync(c.sweepLog), false)
  })

  test("미해결 스레드가 있으면 멈춘다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["1"], "2")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "threads=2")
    has(r.stdout, "STOP 1 미해결 리뷰 스레드 2 개. 다음: 지적을 반영해 스레드를 해결한 뒤 그 PR 만 다시 건다\n")
    lacks(c.log(), "pulls.merge")
  })

  test("멈춘 이유가 둘이면 STOP 줄과 worker 에게 보내는 이유에 모두 낸다", async (t) => {
    const c = setup(t)
    const failed = pr({ statusCheckRollup: FAILED })
    // 체크 실패도 대기 중에 멈추지 않고 스레드와 같은 줄에 모은다
    let r = await c.runQueue({ "1": failed }, ["--stop-on-hold", "1"], "1")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 실패한 체크 1 개. 실패 로그는 orch ci log 1 로 본다; 미해결 리뷰 스레드 1 개. 다음: `orch ci log 1` 로 원인을 보고 고쳐 push 한 뒤 `orch queue merge 1`\n")
    lacks(c.log(), "pulls.merge")
    // 이유가 둘이어도 worker 에게 알리는 보류로 간다(워크트리가 없어 보내지는 못한다)
    r = await c.runQueue({ "1": failed }, ["--stop-on-hold", "--sweep-arg", "--run", "--sweep-arg", "run_x", "1"], "2")
    has(r.stdout, "1 worker 에게 알리지 않았다: 워크트리 없음")
  })

  // PR 브랜치의 워크트리에 살아 있는 worker 를 두고 스레드 보류로 큐를 멈춘다. 차례 기록에 남은 보류 이유와 worker 에게 보낸 글을 낸다
  async function holdWithWorker(c: Ctx, screen: string, sendFail = false, runArgs = ["--run", "run_x"]): Promise<{ stdout: string; reason: string; sent: number }> {
    const path = join(c.tmp, "wt")
    const send = sendOrcaRun({ dispatches: { ctx_w: { status: "running", run: "run_x", worktree: path, handle: "term_w", sendFail } } })
    const { orca } = c.bins
    c.bins.orca = (argv, opts) => {
      if (argv[1] === "terminal" && argv[2] === "read") return result(JSON.stringify({ ok: true, result: { terminal: { tail: screen.split("\n") } } }))
      if (argv[2] === "worker-list")
        return result(JSON.stringify({ ok: true, result: { workers: [{ dispatchId: "ctx_w", dispatchStatus: "running", resource: { worktreeId: `repo::${path}` } }], page: {} } }))
      return send.runner(orca as Exclude<Bins[string], string>)(argv, opts)
    }
    const r = await c.runQueue({ "1": pr(), _worktrees: { feat: path } }, ["--stop-on-hold", ...runArgs.flatMap((arg) => ["--sweep-arg", arg]), "1"], "2")
    assert.equal(r.code, 1, both(r))
    const dir = join(realpathSync(c.tmp), ".orch", "state", "queue-turn")
    const turn = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8")) as { held: { reason: string }[] }
    return { stdout: r.stdout, reason: turn.held[0].reason, sent: send.sent().length }
  }

  test("보류 이유를 worker 에게 보냈으면 코디네이터가 받을 이유에 덧붙이지 않는다", async (t) => {
    const held = await holdWithWorker(setup(t), "› Ask Codex to do anything")
    assert.equal(held.sent, 1, held.stdout)
    has(held.stdout, "1 ctx_w 에 보류 이유를 보냈다")
    lacks(held.reason, "보내지 못했다")
  })

  for (const [label, runArgs] of [
    ["--run=값 꼴의 정리 인자", ["--run=run_x"]],
    ["--run=값 뒤에 --run 값을 덧붙인 정리 인자(cleanup-sweep 처럼 마지막 값)", ["--run=run_old", "--run", "run_x"]],
  ] as const) {
    test(`${label}에서도 보류 이유를 그 Run 의 worker 에게 보낸다`, async (t) => {
      const held = await holdWithWorker(setup(t), "› Ask Codex to do anything", false, [...runArgs])
      assert.equal(held.sent, 1, held.stdout)
      has(held.stdout, "1 ctx_w 에 보류 이유를 보냈다")
    })
  }

  for (const [label, screen, sendFail, code] of [
    ["worker 가 한도 화면이나 선택 창에 있어", CODEX_LIMIT_REQUEST, false, 6],
    ["전송이 실패해", "› Ask Codex to do anything", true, 5],
  ] as const) {
    test(`${label} 보류 이유를 보내지 못하면, 코디네이터가 받을 이유(QUEUE-DROPPED)에 대신 전하라고 적는다`, async (t) => {
      const held = await holdWithWorker(setup(t), screen, sendFail)
      assert.equal(held.sent, 0)
      has(held.reason, "미해결 리뷰 스레드 2 개")
      has(held.reason, `ctx_w 에 보내지 못했다(send-to-worker 종료 코드 ${code}). 이 이유를 worker 에게 대신 전한다`)
    })
  }

  test("체크만 실패했으면 이유 하나로 멈추고 worker 에게 알리지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: FAILED }) }, ["--stop-on-hold", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 실패한 체크 1 개. 실패 로그는 orch ci log 1 로 본다. 다음: `orch ci log 1` 로 원인을 보고 고쳐 push 한 뒤 `orch queue merge 1`\n")
    lacks(r.stdout, "worker 에게")
  })

  test("머지 전 검사 조건에서 걸리면 합친 사본 검사와 머지 전 명령을 돌리지 않는다", async (t) => {
    const c = setup(t)
    const marker = join(c.tmp, "ran")
    const r = await c.runQueue({ "1": pr() }, ["--stop-on-hold", `1:${c.command("실행 표시", () => writeFileSync(marker, ""))}`], "1")
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 미해결 리뷰 스레드 1 개")
    assert.equal(existsSync(marker), false)
  })

  test("뒤 PR 을 처리하는 동안 풀린 스레드는 정리 전에 한 번 더 판정한다", async (t) => {
    const c = setup(t)
    const marker = join(c.tmp, "resolved")
    const r = await c.runQueue({ "1": pr(), "2": pr() }, [
      "--threads-cmd",
      c.command("스레드 상태 조회", (env) => result(env.PR === "1" && !existsSync(marker) ? "1\n" : "0\n")),
      "1",
      `2:${c.command("스레드 해결", () => writeFileSync(marker, ""))}`,
    ])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "QUEUE-DONE")
    has(r.stdout, "1 MERGED")
    assert.equal(count(c.log(), "pulls.merge 1 "), 1)
  })

  test("검사 중 새 커밋이 더해지면 정리 전에도 다시 판정하지 않는다", async (t) => {
    const c = setup(t)
    const change = c.command("새 HEAD 에서 체크 시작", () => {
      if ((c.state()["1"] as Json).headRefOid === "abc") {
        changePr(c, { headRefOid: "new", appear: { left: 12, checks: [check("ci")] }, statusCheckRollup: [] })
      }
    })
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("ci")] }), _remote_head: "new", _log_rows: ["new1234 고침", "new1233 다음: 실패한 체크"] }, [
      "--required-check",
      "ci",
      `1:${change}`,
    ])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 검사 중 HEAD 가 바뀌었다 checked=abc now=new. 더해진 커밋 2개: new1234 고침, new1233 다음:실패한 체크. 새 커밋을 읽고 `orch queue merge 1` 로 다시 건다\n")
    has(r.stdout, "QUEUE-HELD 1")
    lacks(r.stdout, "보류 사유를 다시 판정한다")
    lacks(c.log(), "pulls.merge")
  })

  test("해소되지 않은 스레드는 한 번만 재판정하고 계속 도는 새 CI 는 한도에서 보류한다", async (t) => {
    const c = setup(t)
    const calls = join(c.tmp, "calls")
    let r = await c.runQueue({ "1": pr() }, [
      "--threads-cmd",
      c.command("미해결 스레드 조회", () => {
        appendFileSync(calls, "hit\n")
        return result("1\n")
      }),
      "1",
    ])
    assert.equal(r.code, 1, both(r))
    assert.equal(readFileSync(calls, "utf8"), "hit\nhit\n")
    const change = c.command("새 HEAD 의 체크 진행 중", () => changePr(c, { headRefOid: "new", statusCheckRollup: [{ status: "IN_PROGRESS" }] }))
    r = await c.runQueue({ "1": pr(), _remote_head: "new" }, [`1:${change}`])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "체크 대기 5분 초과")
    lacks(c.log(), "pulls.merge")
  })

  test("--stop-on-hold 는 재판정 대상 스레드도 한 번만 보고 끝낸다", async (t) => {
    const c = setup(t)
    const calls = join(c.tmp, "calls")
    const r = await c.runQueue({ "1": pr() }, [
      "--stop-on-hold",
      "--threads-cmd",
      c.command("미해결 스레드 조회", () => {
        appendFileSync(calls, "hit\n")
        return result("1\n")
      }),
      "1",
    ])
    assert.equal(r.code, 1, both(r))
    assert.equal(readFileSync(calls, "utf8"), "hit\n")
    lacks(r.stdout, "보류 사유를 다시 판정한다")
    assert.equal(existsSync(c.sweepLog), false)
  })

  test("실패한 체크는 재판정하지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: FAILED }) }, ["1"])
    assert.equal(r.code, 1, both(r))
    lacks(r.stdout, "보류 사유를 다시 판정한다")
    lacks(c.log(), "pulls.merge")
  })

  test("worker 가 고쳐야 하는 보류는 worker 에게 알리려 하고, Run 이나 워크트리가 없으면 그 이유를 찍는다", async (t) => {
    const c = setup(t)
    let r = await c.runQueue({ "1": pr() }, ["1"], "2")
    has(r.stdout, "1 worker 에게 알리지 않는다(Run 모름)")
    r = await c.runQueue({ "1": pr() }, ["--sweep-arg", "--run", "--sweep-arg", "run_x", "1"], "2")
    has(r.stdout, "1 worker 에게 알리지 않았다: 워크트리 없음")
    // 체크 실패는 루프의 CI 감시가 알리므로 큐는 알리지 않는다
    r = await c.runQueue({ "1": pr({ statusCheckRollup: FAILED }) }, ["--sweep-arg", "--run", "--sweep-arg", "run_x", "1"])
    lacks(r.stdout, "worker 에게")
  })

  test("실패한 체크가 있으면 멈춘다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: FAILED }) }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 실패한 체크 1 개")
  })

  test("큐를 걸 때 git 으로 HEAD 를 읽지 못하면 다시 읽고, 그래도 실패하면 PR 조회로 적는다. 둘 다 실패하면 이유를 내고 보류한다", async (t) => {
    const c = setup(t)
    c.env.MERGE_QUEUE_GH_RETRY_SECONDS = "0"
    // 한 번만 실패하면 다시 읽어 적는다
    let r = await c.runQueue({ "1": pr(), _pull_refs_fail: 1 }, ["1"])
    assert.equal(r.code, 0, both(r))
    r = await c.runQueue({ "1": pr(), _pull_refs_fail: 2 }, ["1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
    // PR 조회도 재시도 횟수만큼 실패한다
    r = await c.runQueue({ "1": pr(), _pull_refs_fail: 2, _view_fails: 3 }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 큐를 걸 때 HEAD 를 읽지 못했다(git ls-remote 종료 코드 128, PR 조회 실패). 그 뒤 올라온 커밋을 가려낼 수 없어 머지하지 않는다")
    lacks(r.stdout, "1 MERGED")
    // 상주 루프가 앞 커밋의 리뷰로 다시 걸지 않게 적는다
    const hold = JSON.parse(readFileSync(join(c.tmp, ".orch", "state", "unread-holds.json"), "utf8")) as Record<string, Json>
    assert.deepEqual([hold["1"].checked, hold["1"].head], ["", "abc"])
  })

  test("--read-head 는 PR번호:40자리 SHA 만 받는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["--read-head", "1:abc", "1"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "--read-head 는 PR번호:40자리 커밋 SHA 형식이다")
  })

  test("PR 조회가 실패하면 MERGE_QUEUE_GH_RETRIES 번까지 다시 부른다", async (t) => {
    const c = setup(t)
    c.env.MERGE_QUEUE_GH_RETRIES = "3"
    c.env.MERGE_QUEUE_GH_RETRY_SECONDS = "0"
    let r = await c.runQueue({ "1": pr(), _view_fails: 2 }, ["1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
    r = await c.runQueue({ "1": pr(), _view_fails: 3 }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 state=조회 실패")
  })

  test("빈 재시도 변수는 기본값을 쓴다. 한쪽만 비어도 다른 쪽 값은 그대로 쓴다", async (t) => {
    const c = setup(t)
    c.env.MERGE_QUEUE_GH_RETRIES = ""
    c.env.MERGE_QUEUE_GH_RETRY_SECONDS = ""
    let r = await c.runQueue({ "1": pr(), _view_fails: 2 }, ["1"])
    assert.equal(r.code, 0, both(r))
    c.env.MERGE_QUEUE_GH_RETRY_SECONDS = "0"
    r = await c.runQueue({ "1": pr(), _view_fails: 3 }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 state=조회 실패")
  })

  test("정수가 아닌 재시도 변수는 하나씩 사용법 오류다", async (t) => {
    const c = setup(t)
    for (const [name, other] of [
      ["MERGE_QUEUE_GH_RETRIES", "MERGE_QUEUE_GH_RETRY_SECONDS"],
      ["MERGE_QUEUE_GH_RETRY_SECONDS", "MERGE_QUEUE_GH_RETRIES"],
    ]) {
      for (const bad of ["x", "-1", "1.5", "²"]) {
        c.env[name] = bad
        c.env[other] = "1"
        const r = await c.runQueue({ "1": pr() }, ["1"])
        assert.equal(r.code, 2, `${name}=${bad}\n${both(r)}`)
        has(r.stderr, `${name} 는 정수다`)
      }
    }
  })

  test("SKIPPED 필수 체크가 있는 PR 을 머지한다", async (t) => {
    const c = setup(t)
    const skipped = [{ name: "verify", status: "COMPLETED", conclusion: "SKIPPED" }]
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: skipped }) }, ["--required", "verify", "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
  })

  test("폐기된 draft CI 이벤트의 시간 제한이 남아 있어도 머지한다", async (t) => {
    const c = setup(t)
    config(c, { hooks: { timeouts: { "before-ready": 15, "pr-ready": 30 } } })
    const seen = join(c.tmp, "before.txt")
    hook(c, "before-merge", recorder(seen))
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(inputs(seen)[0]?.event, "before-merge")
    has(r.stdout, "1 MERGED")
  })

  test("제거된 --skipped-is-missing 플래그를 거절한다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["--skipped-is-missing", "1"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "모르는 옵션: --skipped-is-missing")
  })

  test("after-queue 핸들러는 머지한 PR 로 한 번 돈다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.txt")
    hook(c, "after-queue", recorder(seen))
    const r = await c.runQueue({ "1": pr(), "2": pr(), "3": pr({ state: "MERGED" }) }, ["1", "2", "3"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(inputs(seen)[0].merged_prs, [1, 2])
    assert.deepEqual(inputs(seen)[0].code_prs, [1, 2])
  })

  test("뒤 PR 이 보류로 멈춰도 앞서 머지한 PR 의 after-queue 핸들러는 돈다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.txt")
    hook(c, "after-queue", recorder(seen))
    const r = await c.runQueue({ "1": pr(), "2": pr({ statusCheckRollup: FAILED }) }, ["1", "2"])
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(inputs(seen)[0].merged_prs, [1])
  })

  test("머지한 PR 이 없으면 after-queue 핸들러를 건너뛰고, 그 실패는 종료 코드 3 이다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.txt")
    hook(c, "after-queue", recorder(seen))
    let r = await c.runQueue({ "1": pr({ state: "MERGED" }) }, ["1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(existsSync(seen), false)
    hook(c, "after-queue", "process.exit(7)\n")
    r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 3, both(r))
    has(r.stdout, "AFTER-MERGED-FAILED 7")
    has(r.stdout, "1 MERGED")
  })

  test("PR HEAD 와 원격 브랜치 HEAD 가 다르면 멈춘다", async (t) => {
    const c = setup(t)
    c.env.FAKE_REMOTE_HEAD = "def"
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 head 불일치 pr=abc remote=def")
    lacks(c.log(), "pulls.merge")
  })

  test("머지 전 명령이 실패하면 멈춘다", async (t) => {
    const c = setup(t)
    hook(c, "before-merge", "process.exit(3)\n")
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "HOOK-FAIL before-merge 3")
    has(r.stdout, "STOP 1 HOOK-FAIL")
    lacks(c.log(), "pulls.merge")
    const next = setup(t)
    const second = await next.runQueue({ "1": pr() }, ["1:exit 3"])
    assert.equal(second.code, 1, both(second))
    has(second.stdout, "STOP 1 머지 전 명령 실패")
    lacks(next.log(), "pulls.merge")
  })

  test("이미 MERGED 인 PR 은 건너뛰고 fork PR 의 브랜치는 지우지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ state: "MERGED" }), "2": pr({ isCrossRepository: true }) }, ["1", "2"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 이미 MERGED")
    lacks(c.log(), "--delete")
  })

  test("머지 전 명령이 도는 사이 HEAD 가 바뀌면 머지하지 않고 멈춘다", async (t) => {
    const c = setup(t)
    const move = c.command("PR HEAD 이동", () => changePr(c, { headRefOid: "new" }))
    const r = await c.runQueue({ "1": pr() }, [`1:${move}`])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 검사 중 HEAD 가 바뀌었다 checked=abc now=new")
    // 체크를 읽다 본 HEAD 변경도 다시 시도한다. 새 HEAD 로 다시 판정한 뒤 원격 브랜치 대조에서 멈춘다
    has(r.stdout, "STOP 1 head 불일치 pr=new remote=abc")
    lacks(c.log(), "pulls.merge")
  })

  test("release 브랜치와 다른 열린 PR 의 base 인 브랜치는 남긴다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ headRefName: "release/1.0" }) }, ["1"])
    assert.equal(r.code, 0, both(r))
    const r2 = await c.runQueue({ "2": pr(), _based: [{ number: 9, author: { login: "other" }, url: "https://git.example.com/owner/repo/pull/9" }] }, ["2"])
    assert.equal(r2.code, 0, both(r2))
    lacks(c.log(), "--delete")
  })
})

describe("merge_queue 필수 체크", () => {
  test("필수 체크가 나타날 때까지 기다린다. 대기 0 을 완료로 보지 않는다", async (t) => {
    const c = setup(t)
    const p = pr({ statusCheckRollup: [], appear: { left: 8, checks: [check("backend")] } })
    const r = await c.runQueue({ "1": p, _rules: rules("backend") }, ["1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
    // 머지된 시점에 필수 체크가 이미 나타나 있어야 한다
    const rollup = (c.state()["1"] as { statusCheckRollup: { name: string }[] }).statusCheckRollup
    assert.deepEqual(
      rollup.map((x) => x.name),
      ["backend"],
    )
  })

  test("--required 가 저장소 규칙보다 앞서고, 체크 대기 한도를 넘으면 멈춘다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _rules: rules("backend") }, ["--required", "backend,frontend", "--check-timeout", "0", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "나타나지 않은 필수 체크 frontend")
    lacks(c.log(), "pulls.merge")
  })

  test("--required-check 는 쉼표가 든 이름 하나를 나누지 않고, 그 체크가 통과하면 머지한다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("Lint, Test & Build")] }) }, ["--required-check", "Lint, Test & Build", "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
  })

  test("--required-check 로 준 이름에 쉼표로 나뉜 조각만 있으면 나타나지 않은 것으로 본다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("Lint"), check(" Test & Build")] }) }, ["--required-check", "Lint, Test & Build", "--check-timeout", "0", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "나타나지 않은 필수 체크 Lint, Test & Build")
  })

  test("--required A,B 는 전처럼 두 이름을 기다리고, --required-check 와 함께 쓰면 이어 붙는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("A")] }) }, ["--required", "A,B", "--check-timeout", "0", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "나타나지 않은 필수 체크 B")
    lacks(r.stdout, "나타나지 않은 필수 체크 A")
    const r2 = await c.runQueue({ "1": pr({ statusCheckRollup: [check("A")] }) }, ["--required", "A", "--required-check", "X, Y", "--check-timeout", "0", "1"])
    assert.equal(r2.code, 1, both(r2))
    has(r2.stdout, "나타나지 않은 필수 체크 X, Y")
  })

  test("저장소 규칙에서 읽은 필수 체크 이름에 쉼표가 있어도 나누지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("Lint, Test & Build")] }), _rules: rules("Lint, Test & Build") }, ["1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
  })

  test("--allow-fail-check 는 쉼표가 든 이름의 실패를 허용하고, 필수 체크와 겹치면 사용법 오류다", async (t) => {
    const c = setup(t)
    const rollup = [check("backend"), check("Review, Bot", "FAILURE")]
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: rollup }) }, ["--required", "backend", "--allow-fail-check", "Review, Bot", "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "경고: 1 실패를 허용한 체크 Review, Bot")
    const r2 = await c.runQueue({ "1": pr() }, ["--required-check", "Review, Bot", "--allow-fail-check", "Review, Bot", "1"])
    assert.equal(r2.code, 2, both(r2))
    has(r2.stderr + r2.stdout, "필수 체크의 실패는 허용할 수 없다")
  })

  test("진행 중인 체크 없이 필수 체크가 나타나지 않으면 --check-timeout 전에 멈추고, 없는 이름과 붙은 체크 이름을 찍는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("Lint"), check(" Test & Build")] }) }, ["--required-check", "Lint, Test & Build", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "5분째 나타나지 않는다")
    has(r.stdout, "나타나지 않은 필수 체크 Lint, Test & Build")
    has(r.stdout, '[" Test & Build","Lint"]')
    has(r.stdout, "이름이 틀렸을 수 있다")
    lacks(r.stdout, "체크 대기 60분 초과")
    lacks(c.log(), "pulls.merge")
  })

  test("--missing-timeout 으로 기준 시간을 바꾼다. 0 이면 끈다", async (t) => {
    const c = setup(t)
    const state = { "1": pr({ statusCheckRollup: [check("A")] }) }
    const r = await c.runQueue(state, ["--required", "A,B", "--missing-timeout", "1", "1"])
    has(r.stdout, "1분째 나타나지 않는다")
    const r2 = await c.runQueue(state, ["--required", "A,B", "--missing-timeout", "0", "--check-timeout", "2", "1"])
    has(r2.stdout, "체크 대기 2분 초과")
  })

  test("같은 상태라도 기준 시간 안에 필수 체크가 나타나면 멈추지 않는다", async (t) => {
    const c = setup(t)
    // 한 대기에서 필드별로 여러 번 조회한다. backoff 가 누적되기 전에 체크가 나타난다.
    const p = pr({ statusCheckRollup: [check("A")], appear: { left: 8, checks: [check("B")] } })
    const r = await c.runQueue({ "1": p }, ["--required", "A,B", "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
  })

  test("필수 체크를 저장소 규칙에서 읽는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _rules: rules("backend", "lint") }, ["--check-timeout", "0", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "나타나지 않은 필수 체크 lint")
  })

  test("규칙 조회가 실패하면 멈춘다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr(), _api_fails: true }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "필수 체크 규칙 조회 실패")
    lacks(c.log(), "pulls.merge")
  })

  test("플랜 제한의 403 은 필수 체크 목록이 빈 것으로 다룬다", async (t) => {
    const c = setup(t)
    const msg = "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)"
    const r = await c.runQueue({ "1": pr(), _rules_error: msg }, ["1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "저장소 규칙을 읽을 수 없다")
    has(r.stdout, "필수 체크 목록이 비어 있다")
    has(c.log(), "pulls.merge")
  })

  test("그 밖의 규칙 조회 실패는 멈춘다", async (t) => {
    const c = setup(t)
    for (const msg of ["gh: Resource not accessible by integration (HTTP 403)", "gh: Not Found (HTTP 404)", "gh: Bad credentials (HTTP 401)"]) {
      const r = await c.runQueue({ "1": pr(), _rules_error: msg }, ["1"])
      assert.equal(r.code, 1, `${msg}\n${both(r)}`)
      has(r.stdout, "필수 체크 규칙 조회 실패")
      lacks(c.log(), "pulls.merge")
    }
  })

  test("필수 체크 목록이 비면 경고하고 지금 있는 체크만 기다린다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "필수 체크 목록이 비어 있다")
  })
})

describe("merge_queue --require-up-to-date", () => {
  test("캐시를 켜도 쓰기 직후 HEAD 와 머지 상태가 늦게 반영되면 다시 조회한다", async (t) => {
    const c = setup(t)
    c.env.ORCH_GH_CACHE = "1"
    const p = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")], after_update_delay: 1, merge_delay: 1 })
    const r = await c.runQueue({ "1": p, _behind: 2 }, ["--required", "backend", "--require-up-to-date", "1"])
    assert.equal(r.code, 0, both(r))
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
    has(r.stdout, "1 MERGED")
  })

  test("뒤처지면 PR URL 호스트와 검사한 HEAD 로 update-branch 하고 체크를 다시 기다려 새 HEAD 로 머지한다", async (t) => {
    const c = setup(t)
    const p = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const r = await c.runQueue({ "1": p, _behind: 2 }, ["--required", "backend", "--require-up-to-date", "1"])
    assert.equal(r.code, 0, both(r))
    const log = c.log()
    has(log, 'pulls.updateBranch {"slug":"owner/repo","host":"git.example.com"} 1 abc\n')
    has(log, 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
    assert.ok(log.indexOf("pulls.updateBranch") < log.indexOf("pulls.merge"), log)
    has(r.stdout, "1 base(main) 보다 2 커밋 뒤처졌다. update-branch 후 체크를 다시 기다린다")
  })

  test("PR URL 의 엔터프라이즈 호스트가 모든 api 호출과 스레드 명령의 GH_HOST 로 간다", async (t) => {
    const c = setup(t)
    const hostSeen = join(c.tmp, "threads-host.txt")
    const p = pr({ url: "https://ghe.example.com/owner/repo/pull/1", statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    c.writeState({ "1": p, _rules: rules("backend"), _behind: 1 })
    delete c.env.GH_HOST
    const threads = c.command("스레드 조회 호스트 기록", (env) => {
      writeFileSync(hostSeen, `${env.GH_HOST}\n`)
      return result("0\n")
    })
    const r = await c.call(["--repo", c.tmp, "--require-up-to-date", "--threads-cmd", threads, "1"])
    assert.equal(r.code, 0, both(r))
    const api = c
      .log()
      .split("\n")
      .filter((line) => line.includes('"host":'))
    for (const method of ["repos.requiredChecks", "repos.behindBy", "pulls.updateBranch", "pulls.files"]) {
      assert.ok(
        api.some((line) => line.startsWith(`${method} `)),
        api.join("\n"),
      )
    }
    for (const line of api) assert.ok(line.includes('"host":"ghe.example.com"'), line)
    assert.equal(readFileSync(hostSeen, "utf8"), "ghe.example.com\n")
  })

  test("전역 GH_HOST 가 다른 호스트를 가리켜도 PR URL 호스트를 따른다", async (t) => {
    const c = setup(t)
    const hostSeen = join(c.tmp, "threads-host.txt")
    c.env.GH_HOST = "github.com"
    c.writeState({ "1": pr(), _rules: rules() })
    const threads = c.command("스레드 조회 호스트 기록", (env) => {
      writeFileSync(hostSeen, `${env.GH_HOST}\n`)
      return result("0\n")
    })
    const r = await c.call(["--repo", c.tmp, "--threads-cmd", threads, "1"])
    assert.equal(r.code, 0, both(r))
    has(c.log(), 'repos.requiredChecks {"host":"git.example.com","slug":"owner/repo"} main')
    assert.equal(readFileSync(hostSeen, "utf8"), "git.example.com\n")
  })

  test("공개 지식 PR 이 뒤처지면 update-branch 하지 않고 게시 모듈에 맡긴 채 머지하지 않는다", async (t) => {
    const c = setup(t)
    const p = pr({ headRefName: "knowledge-public/ab12cd34", statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const r = await c.runQueue({ "1": p, _behind: 2 }, ["--required", "backend", "--require-up-to-date", "1"])
    lacks(c.log(), "pulls.updateBranch")
    lacks(c.log(), "pulls.merge")
    has(both(r), "1 공개 지식 브랜치의 게시 기록이 없어 기준 브랜치를 합치지 않는다")
  })

  test("기본은 꺼져 있어 뒤처져도 update-branch 없이 머지한다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _behind: 2 }, ["--required", "backend", "1"])
    assert.equal(r.code, 0, both(r))
    lacks(c.log(), "pulls.updateBranch")
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"abc"}')
  })

  test("최신이면 update-branch 를 부르지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _behind: 0 }, ["--required", "backend", "--require-up-to-date", "1"])
    assert.equal(r.code, 0, both(r))
    lacks(c.log(), "pulls.updateBranch")
  })

  test("update-branch 가 실패하면 멈춘다", async (t) => {
    const c = setup(t)
    const p = pr({ statusCheckRollup: [check("backend")], update_fails: true })
    const r = await c.runQueue({ "1": p, _behind: 1 }, ["--required", "backend", "--require-up-to-date", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 update-branch 실패")
    lacks(r.stdout, "CONFLICT")
    lacks(c.log(), "pulls.merge")
  })

  test("필수 체크 목록이 없으면 쓸 수 없다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["--require-up-to-date", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "--required 로 준다")
  })
})

// 겹침 판정은 진짜 함수(overlap_units.ts 의 overlapVerdict)가 가짜 git 의 diff 목록(_diff_files)으로 한다. 판정 규칙은 overlap-units.spec.ts 가 본다.
// 목록을 주지 않은 diff 는 빈 목록이라 base 쪽 변경이 없어 「바로 머지」 다.
// OVERLAPS 는 PR(HEAD abc)과 base 가 모두 api 단위를 바꿔 「갱신 필요(단위 겹침: api)」 다.
// 갱신한 HEAD(new)는 목록이 없어 바꾼 파일이 없는 것으로 보고, 다시 판정하면 「바로 머지」 다.
const OVERLAPS = { _diff_files: { abc: ["modules/api/A.java"], "origin/main": ["modules/api/B.java"] } }
// base 가 moved 로 움직인 뒤에만 겹친다
const OVERLAPS_AFTER_MOVE = { _diff_files: { abc: ["modules/api/A.java"], "origin/main@moved": ["modules/api/B.java"] } }

// 판정할 때마다 `<PR> 판정: ` 한 줄을 찍는다
function judgedCount(r: Done, n = "1"): number {
  return count(r.stdout, `${n} 판정: `)
}

const UP_TO_DATE_OVERLAP = ["--required", "backend", "--require-up-to-date", "--up-to-date-when", "overlap"]

function overlapQueue(c: Ctx, judged: Json, extra: string[] = [], behind = 2): Promise<Done> {
  const p = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
  return c.runQueue({ "1": p, _behind: behind, ...judged }, [...UP_TO_DATE_OVERLAP, ...extra, "1"])
}

describe("merge_queue --up-to-date-when overlap", () => {
  const settled = () => [{ ...check("backend"), completedAt: new Date(Date.now() - 5 * 60_000).toISOString() }]

  test("차례 PR 이 갱신 뒤 체크를 기다리는 동안 준비된 뒤 PR 을 먼저 머지하고 돌아온다", async (t) => {
    const c = setup(t)
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    // 갱신 뒤 가짜 원격 HEAD 가 new 가 되므로 뒤 PR 의 HEAD 도 new 로 둔다
    const second = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: settled() })
    const r = await c.runQueue({ "1": first, "2": second, _behind: 2, ...OVERLAPS }, [...UP_TO_DATE_OVERLAP, "1", "2"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 이 update-branch 뒤 체크를 기다리는 동안 겹치지 않고 준비된 뒤 PR 을 먼저 머지한다")
    has(r.stdout, "2 차례 PR 1 보다 먼저 머지했다")
    has(r.stdout, "1 차례로 돌아와 체크를 기다린다")
    const log = c.log()
    assert.ok(log.indexOf("pulls.merge 2") >= 0 && log.indexOf("pulls.merge 2") < log.indexOf("pulls.merge 1"), log)
    has(log, 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
    assert.equal(count(log, "pulls.updateBranch"), 1)
  })

  const running = () => [{ name: "backend", status: "IN_PROGRESS", conclusion: "" }]
  // 차례 PR 1 은 첫 CI 가 돌고 있다가 PR 2 를 머지하려 할 때(before-merge) 통과한다
  const firstRunning = (c: Ctx) => {
    hook(c, "before-merge", () => {
      changePr(c, { statusCheckRollup: settled() })
      return result()
    })
    return pr({ statusCheckRollup: running() })
  }

  test("차례 PR 이 첫 CI 를 기다리는 동안 준비된 뒤 PR 을 먼저 머지하고, 돌아온 차례 PR 은 바뀐 base 로 다시 판정한다", async (t) => {
    const c = setup(t)
    const first = firstRunning(c)
    const second = pr({ headRefName: "b", statusCheckRollup: settled() })
    const r = await c.runQueue({ "1": first, "2": second, _behind: 2 }, [...UP_TO_DATE_OVERLAP, "1", "2"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 이 첫 체크를 기다리는 동안 겹치지 않고 준비된 뒤 PR 을 먼저 머지한다")
    has(r.stdout, "2 차례 PR 1 보다 먼저 머지했다")
    has(r.stdout, "1 차례로 돌아와 체크를 기다린다")
    const log = c.log()
    assert.deepEqual(
      mergedLines(log).map((line) => line.split(" ")[1]),
      ["2", "1"],
      log,
    )
    assert.ok(r.stdout.lastIndexOf("1 판정: ") > r.stdout.indexOf("1 차례로 돌아와"), r.stdout)
  })

  // 필수 체크가 조금 뒤에 나타나 통과하는 PR. 차례를 처음 볼 때는 체크를 기다린다
  const appearing = (over: Json = {}) => pr({ statusCheckRollup: [], appear: { left: 10, checks: [check("backend")] }, ...over })

  test("차례 PR 이 첫 CI 를 기다려도 겹치거나 묶음에 든 뒤 PR 은 앞지르지 않고 차례대로 머지한다", async (t) => {
    const c = setup(t)
    const second = pr({ headRefName: "b", statusCheckRollup: settled() })
    const chained = pr({ headRefName: "c", statusCheckRollup: settled() })
    const r = await c.runQueue(
      // 차례대로 미룬 PR 1 의 파일, 앞지르려는 PR 2 의 파일
      { "1": appearing(), "2": second, "3": chained, _behind: 0, _diff_sequence: [["modules/api/A.java"], ["modules/api/B.java"]] },
      [...UP_TO_DATE_OVERLAP, "--chain", "1,3", "1", "2", "3"],
    )
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "2 앞지르지 않는다: #1 과 겹친다(단위 겹침: api)")
    lacks(r.stdout, "3 앞지르지 않는다")
    assert.equal(count(r.stdout, "1 이 첫 체크를 기다리는 동안"), 1, "첫 대기는 한 번만 미룬다")
    assert.deepEqual(
      mergedLines(c.log()).map((line) => line.split(" ")[1]),
      ["1", "2", "3"],
    )
  })

  test("첫 CI 를 기다리는 동안 Draft 였던 뒤 PR 이 Ready 가 되면 빠지지 않고 제 차례에 머지한다", async (t) => {
    const c = setup(t)
    const ready = c.command("뒤 PR 을 Ready 로", () => {
      const state = c.state()
      Object.assign(state["2"] as Json, { isDraft: false })
      c.writeState(state)
    })
    const draft = pr({ headRefName: "b", statusCheckRollup: settled(), isDraft: true })
    const third = pr({ headRefName: "c", statusCheckRollup: settled() })
    const r = await c.runQueue({ "1": appearing(), "2": draft, "3": third, _behind: 0 }, [...UP_TO_DATE_OVERLAP, `1:${ready}`, "2", "3"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "2 앞지르지 않는다: Draft PR 이다")
    lacks(r.stdout, "GATE-HOLD")
    assert.deepEqual(
      mergedLines(c.log()).map((line) => line.split(" ")[1]),
      ["3", "1", "2"],
    )
  })

  test("PR 6개가 함께 첫 CI 를 기다려도 PR 조회가 PR 수의 제곱으로 늘지 않는다", async (t) => {
    const c = setup(t)
    const names = ["1", "2", "3", "4", "5", "6"]
    const prs = Object.fromEntries(names.map((n) => [n, appearing({ headRefName: `b${n}` })]))
    const r = await c.runQueue({ ...prs, _behind: 0 }, [...UP_TO_DATE_OVERLAP, ...names])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "앞지르지 않는다")
    // 첫 CI 대기에서 앞지르지 않던 때와 같은 PR 마다 11번이다
    assert.ok(count(c.log(), "pulls.view ") <= 66, `pulls.view ${count(c.log(), "pulls.view ")}번`)
    assert.ok(count(c.log(), "pulls.list ") <= 6 * 2, `pulls.list ${count(c.log(), "pulls.list ")}번`)
  })

  test("충돌이나 체크 실패로 걸린 뒤 PR 은 HEAD 가 같으면 제 차례까지 한 번만 읽는다", async (t) => {
    const c = setup(t)
    const waiting = ["1", "2", "3"]
    const names = [...waiting, "4", "5", "6"]
    const failed = pr({ headRefName: "b6", statusCheckRollup: [{ ...settled()[0], conclusion: "FAILURE" }] })
    const stuck = (n: string) => pr({ headRefName: `b${n}`, statusCheckRollup: settled(), mergeable: "CONFLICTING" })
    const prs = { ...Object.fromEntries(waiting.map((n) => [n, appearing({ headRefName: `b${n}` })])), "4": stuck("4"), "5": stuck("5"), "6": failed }
    const r = await c.runQueue({ ...prs, _behind: 0 }, [...UP_TO_DATE_OVERLAP, ...names])
    assert.deepEqual(
      mergedLines(c.log()).map((line) => line.split(" ")[1]),
      waiting,
      both(r),
    )
    // 앞지르기 시도와 제 차례에 한 번씩 읽는다
    for (const n of ["4", "5", "6"]) assert.equal(count(c.log(), `pulls.view ${n} headRefName `), 2, both(r))
  })

  test("첫 CI 대기를 미룬 차례 PR 도 update-branch 뒤의 대기를 한 번 더 미룬다", async (t) => {
    const c = setup(t)
    const fresh = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: [{ ...check("backend"), completedAt: new Date().toISOString() }] })
    const r = await c.runQueue({ "1": appearing({ after_update: [check("backend")] }), "2": fresh, _behind: 2, ...OVERLAPS }, [...UP_TO_DATE_OVERLAP, "1", "2"])
    assert.equal(r.code, 0, both(r))
    assert.equal(count(r.stdout, "1 이 첫 체크를 기다리는 동안"), 1)
    assert.equal(count(r.stdout, "1 이 update-branch 뒤 체크를 기다리는 동안"), 1)
    assert.equal(count(c.log(), "pulls.updateBranch"), 1)
    assert.deepEqual(
      mergedLines(c.log()).map((line) => line.split(" ")[1]),
      ["1", "2"],
    )
  })

  test("앞지를 PR 에 리뷰 대기가 필요하면 앞 PR 을 먼저 머지한다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.tmp, ".orch"), { recursive: true })
    writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    const head = "a".repeat(40)
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")], after_update_heads: [head], bot_review: { comments: [receipt(head)] } })
    const running = { author: BOT, state: "PENDING", body: "", commit: { oid: head } }
    const second = pr({ headRefName: "b", headRefOid: head, statusCheckRollup: settled(), bot_review: { reviews: [running], appear: { left: 5, set: { reviews: [], comments: [receipt(head)] } } } })
    const result = await c.runQueue({ "1": first, "2": second, _behind: 2, ...OVERLAPS }, [...UP_TO_DATE_OVERLAP, "--no-sweep", "1", "2"])
    assert.equal(result.code, 0, both(result))
    has(result.stdout, "2 앞지르지 않는다: 봇 리뷰 결과를 기다린다")
    const log = c.log()
    assert.ok(log.indexOf("pulls.merge 1") >= 0 && log.indexOf("pulls.merge 1") < log.indexOf("pulls.merge 2"), log)
  })

  test("옛 경로의 단위와 겹치는 뒤 PR 은 앞지르지 않는다", async (t) => {
    const c = setup(t)
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const second = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: settled() })
    const r = await c.runQueue(
      {
        "1": first,
        "2": second,
        _behind: 2,
        // 차례대로 PR 1 판정의 PR 쪽과 base 쪽, 미룬 PR 1 의 파일, 앞지르려는 PR 2 의 파일
        _diff_sequence: [["modules/api/A.java"], ["modules/api/B.java"], ["modules/api/A.java", "modules/web/A.java"], ["modules/api/B.java"]],
      },
      [...UP_TO_DATE_OVERLAP, "1", "2"],
    )
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "2 앞지르지 않는다: #1 과 겹친다(단위 겹침: api)")
    lacks(r.stdout, "2 차례 PR 1 보다 먼저 머지했다")
    const log = c.log()
    assert.ok(log.indexOf("pulls.merge 1") >= 0 && log.indexOf("pulls.merge 1") < log.indexOf("pulls.merge 2"), log)
    has(log, "diff --name-only --no-renames")
  })

  test("뒤 PR 의 체크가 막 끝났거나 묶음에 들었으면 앞지르지 않고 제 차례에 머지한다", async (t) => {
    const c = setup(t)
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const fresh = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: [{ ...check("backend"), completedAt: new Date().toISOString() }] })
    const chained = pr({ headRefName: "c", headRefOid: "new", statusCheckRollup: settled() })
    const r = await c.runQueue({ "1": first, "2": fresh, "3": chained, _behind: 2, ...OVERLAPS }, [...UP_TO_DATE_OVERLAP, "--chain", "1,3", "1", "2", "3"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "2 앞지르지 않는다: 체크가 끝난 지 60초가 지나지 않았다")
    lacks(r.stdout, "3 앞지르지 않는다")
    const log = c.log()
    assert.ok(log.indexOf("pulls.merge 1") < log.indexOf("pulls.merge 2") && log.indexOf("pulls.merge 2") < log.indexOf("pulls.merge 3"), log)
  })

  test("--stop-on-hold 면 앞지르지 않는다", async (t) => {
    const c = setup(t)
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const second = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: settled() })
    const r = await c.runQueue({ "1": first, "2": second, _behind: 2, ...OVERLAPS }, [...UP_TO_DATE_OVERLAP, "--stop-on-hold", "1", "2"])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "앞지르")
    const log = c.log()
    assert.ok(log.indexOf("pulls.merge 1") < log.indexOf("pulls.merge 2"), log)
  })

  test("체크 확인 간격 옵션은 1 이상의 정수이고 최소가 최대보다 클 수 없다", async (t) => {
    const c = setup(t)
    for (const args of [
      ["--poll-min-sec", "0"],
      ["--poll-max-sec", "x"],
      ["--ci-expected-sec", "-1"],
      ["--poll-min-sec", "400"],
    ]) {
      const r = await c.runQueue({ "1": pr() }, [...args, "1"])
      assert.equal(r.code, 2, `${args.join(" ")}\n${both(r)}`)
    }
  })

  test("판정에 큐의 옵션이 그대로 간다", async (t) => {
    const c = setup(t)
    const options = ["--shared-paths", "^libs/common/", "--unit-prefix", "apps/", "--docs-glob", "docs/*,*.md", "--unit-group", "web,bff", "--unit-group", "a,b"]
    // 기본 접두(modules/)로는 겹치지 않는다. apps/ 접두와 web,bff 묶음이어야 web 과 bff 가 한 단위다. 양쪽 문서는 세지 않는다
    const grouped = await overlapQueue(c, { _diff_files: { abc: ["apps/web/A.ts", "docs/a.md"], "origin/main": ["apps/bff/B.ts", "docs/a.md"] } }, options)
    assert.equal(grouped.code, 0, both(grouped))
    has(grouped.stdout, "1 판정: 갱신 필요(단위 겹침: web+bff)")
    const shared = setup(t)
    const sharedRun = await overlapQueue(shared, { _diff_files: { abc: ["apps/a/A.ts"], "origin/main": ["libs/common/B.ts"] } }, options)
    has(sharedRun.stdout, "1 판정: 갱신 필요(공용 경로: libs/common/B.ts)")
    const apart = setup(t)
    const apartRun = await overlapQueue(apart, { _diff_files: { abc: ["apps/web/A.ts"], "origin/main": ["apps/api/B.ts", "README.md"] } }, options)
    assert.equal(apartRun.code, 0, both(apartRun))
    has(apartRun.stdout, "1 판정: 바로 머지")
    lacks(apart.log(), "pulls.updateBranch")
    has(apart.log(), 'pulls.merge 1 {"method":"merge","matchHead":"abc"}')
  })

  test("- 로 시작하는 옵션 값도 판정에 값으로 간다", async (t) => {
    const c = setup(t)
    const r = await overlapQueue(c, { _diff_files: { abc: ["-m/-a/A.ts", "-x/a.md"], "origin/main": ["-m/-b/B.ts", "-x/a.md"] } }, [
      "--shared-paths",
      "-lock$",
      "--docs-glob",
      "-x/*",
      "--unit-prefix",
      "-m/",
      "--unit-group",
      "-a,-b",
    ])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정: 갱신 필요(단위 겹침: -a+-b)")
  })

  // git 은 한글 경로를 따옴표로 감싸 바이트마다 8진수로 낸다(core.quotePath). modules/api/주문.ts 의 실제 출력이다
  const KOREAN = '"modules/api/\\354\\243\\274\\353\\254\\270.ts"'

  test("한글 경로만 바꾼 PR 도 같은 단위가 겹치면 갱신한다", async (t) => {
    for (const [mine, theirs] of [
      [KOREAN, "modules/api/B.java"],
      ["modules/api/A.java", KOREAN],
    ]) {
      const r = await overlapQueue(setup(t), { _diff_files: { abc: [mine], "origin/main": [theirs] } })
      assert.equal(r.code, 0, both(r))
      has(r.stdout, "1 판정: 갱신 필요(단위 겹침: api)")
    }
  })

  test("차례 PR 과 같은 단위의 한글 경로를 바꾼 뒤 PR 은 앞질러 머지하지 않는다", async (t) => {
    const c = setup(t)
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const second = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: settled() })
    const files = { abc: ["modules/api/A.java"], new: [KOREAN], "origin/main": ["modules/api/B.java"] }
    const r = await c.runQueue({ "1": first, "2": second, _behind: 2, _diff_files: files }, [...UP_TO_DATE_OVERLAP, "1", "2"])
    has(r.stdout, "2 앞지르지 않는다: #1 과 겹친다(단위 겹침: api)")
  })

  test("단위가 겹치면 갱신하고 새 HEAD 로 머지한다", async (t) => {
    const c = setup(t)
    const r = await overlapQueue(c, OVERLAPS)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정: 갱신 필요(단위 겹침: api)")
    has(c.log(), 'pulls.updateBranch {"slug":"owner/repo","host":"git.example.com"} 1')
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
  })

  test("판정하지 못하면 갱신 필요로 다룬다", async (t) => {
    const c = setup(t)
    const r = await overlapQueue(c, { _diff_fails: "diff 실패" })
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정: 갱신 필요(판정 실패: 오류: git diff --name-only --no-renames mb abc: diff 실패)")
    has(c.log(), 'pulls.updateBranch {"slug":"owner/repo","host":"git.example.com"} 1')
  })

  test("최신인 브랜치는 판정하지 않는다", async (t) => {
    const c = setup(t)
    const r = await overlapQueue(c, OVERLAPS, [], 0)
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "판정")
  })

  test("always 는 판정 없이 늘 갱신한다", async (t) => {
    const c = setup(t)
    const p = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const r = await c.runQueue({ "1": p, _behind: 2 }, ["--required", "backend", "--require-up-to-date", "--up-to-date-when", "always", "1"])
    assert.equal(r.code, 0, both(r))
    has(c.log(), 'pulls.updateBranch {"slug":"owner/repo","host":"git.example.com"} 1')
    lacks(r.stdout, "판정:")
  })

  test("옵션 조합을 검사한다", async (t) => {
    const c = setup(t)
    const cases: [string[], string][] = [
      [["--up-to-date-when", "overlap"], "--require-up-to-date 와 함께"],
      [["--require-up-to-date", "--up-to-date-when", "never"], "always, overlap, risky 중 하나"],
      [["--up-to-date-when", "risky"], "--up-to-date-when risky 는 --require-up-to-date 와"],
      [["--shared-paths", "^x/"], "--up-to-date-when overlap 과 함께"],
      [["--unit-group", "a,b"], "--up-to-date-when overlap 과 함께"],
    ]
    for (const [args, message] of cases) {
      const r = await c.runQueue({ "1": pr() }, [...args, "1"])
      assert.equal(r.code, 2, `${args.join(" ")}\n${both(r)}`)
      has(r.stderr, message)
    }
  })

  test("바로 머지로 판정한 뒤 머지 직전에 base 가 움직이면 멈추지 않고 다시 판정해 머지한다", async (t) => {
    const c = setup(t)
    hook(c, "before-merge", stateHook(c, { _base_head: "moved", _behind: 3 }))
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _behind: 2 }, [...UP_TO_DATE_OVERLAP, "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정한 뒤 base(main) 가 움직였다. 새로 들어온 변경으로 다시 판정한다")
    assert.equal(count(r.stdout, "1 판정: 바로 머지"), 2, r.stdout)
    lacks(c.log(), "pulls.updateBranch")
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"abc"}')
  })

  test("최신이라 판정 없이 지나갔어도 그 뒤 base 가 움직이면 다시 판정한다", async (t) => {
    const c = setup(t)
    hook(c, "before-merge", stateHook(c, { _base_head: "moved", _behind: 3 }))
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _behind: 0 }, [...UP_TO_DATE_OVERLAP, "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정한 뒤 base(main) 가 움직였다. 새로 들어온 변경으로 다시 판정한다")
    assert.equal(judgedCount(r), 1)
    assert.equal(count(r.stdout, "1 판정: 바로 머지"), 1, r.stdout)
    lacks(c.log(), "pulls.updateBranch")
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"abc"}')
  })

  test("최신이었다가 움직인 base 가 겹치면 그때 갱신한다", async (t) => {
    const c = setup(t)
    const p = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    hook(c, "before-merge", stateHook(c, { _base_head: "moved", _behind: 3 }))
    const r = await c.runQueue({ "1": p, _behind: 0, ...OVERLAPS_AFTER_MOVE }, [...UP_TO_DATE_OVERLAP, "1"])
    assert.equal(r.code, 0, both(r))
    assert.equal(count(c.log(), "pulls.updateBranch"), 1, c.log())
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
  })

  test("base 조회가 실패하면 움직인 것으로 읽지 않고 멈춘다", async (t) => {
    const c = setup(t)
    hook(c, "before-merge", stateHook(c, { _ls_remote_fails: true }))
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _behind: 2 }, [...UP_TO_DATE_OVERLAP, "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 base 조회 실패")
    lacks(r.stdout, "다시 판정한다")
    assert.equal(judgedCount(r), 1)
    lacks(c.log(), "pulls.merge")
  })

  test("머지 직전에 움직인 base 가 겹치면 그때 갱신하고 새 HEAD 로 머지한다", async (t) => {
    const c = setup(t)
    const p = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    hook(c, "before-merge", stateHook(c, { _base_head: "moved", _behind: 3 }))
    const r = await c.runQueue({ "1": p, _behind: 2, ...OVERLAPS_AFTER_MOVE }, [...UP_TO_DATE_OVERLAP, "1"])
    has(r.stdout, "1 판정: 바로 머지")
    has(r.stdout, "1 판정: 갱신 필요(단위 겹침: api)")
    assert.equal(r.code, 0, both(r))
    assert.equal(count(c.log(), "pulls.updateBranch"), 1, c.log())
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
    // 갱신으로 base 를 모두 품으면 더 판정하지 않는다
    assert.equal(judgedCount(r), 2)
  })

  test("갱신 뒤 base 가 또 움직여도 새 변경이 겹치지 않으면 다시 갱신하지 않고 머지한다", async (t) => {
    const c = setup(t)
    const p = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const r = await c.runQueue({ "1": p, _behind: 2, ...OVERLAPS, _behind_after_update: 1 }, [...UP_TO_DATE_OVERLAP, "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정: 갱신 필요(단위 겹침: api)")
    has(r.stdout, "1 판정: 바로 머지")
    assert.ok(r.stdout.indexOf("갱신 필요") < r.stdout.indexOf("1 판정: 바로 머지"), r.stdout)
    assert.equal(count(c.log(), "pulls.updateBranch"), 1, c.log())
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
    assert.equal(judgedCount(r), 2)
  })

  test("base 가 계속 움직이면 다시 판정 5번 뒤 멈춘다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")] }), _behind: 2, _diff_moves_base: true }, [...UP_TO_DATE_OVERLAP, "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 다시 판정을 5번 했는데도 base(main) 가 계속 움직인다")
    // 처음 한 번과 다시 판정 5번
    assert.equal(judgedCount(r), 6)
    lacks(c.log(), "pulls.merge")
  })

  test("한 단위가 두 묶음에 들면 시작할 때 사용법 오류다", async (t) => {
    const c = setup(t)
    const r = await overlapQueue(c, {}, ["--unit-group", "a,b", "--unit-group", "b,c"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "--unit-group")
    has(r.stderr, "묶음 둘에 들어 있다")
    lacks(c.log(), "pulls.view")
  })

  test("--docs-glob 은 --up-to-date-when overlap 과만 함께 써도 된다", async (t) => {
    const c = setup(t)
    const r = await overlapQueue(c, {}, ["--docs-glob", "*.md"])
    assert.equal(r.code, 0, both(r))
  })
})

function allowFailState(...failed: string[]): Json {
  return { "1": pr({ statusCheckRollup: [check("backend"), ...failed.map((name) => check(name, "FAILURE"))] }) }
}

describe("merge_queue --allow-fail 과 사용법 오류", () => {
  test("--allow-fail 이 없으면 비필수 체크의 실패로 멈춘다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue(allowFailState("claude-review"), ["--required", "backend", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "실패한 체크 1 개")
    lacks(c.log(), "pulls.merge")
  })

  test("--allow-fail 로 준 체크의 실패는 경고하고 머지한다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue(allowFailState("claude-review"), ["--required", "backend", "--allow-fail", "claude-review", "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "경고: 1 실패를 허용한 체크 claude-review")
    has(r.stdout, "1 MERGED")
    assert.ok(r.stdout.indexOf("경고:") < r.stdout.indexOf("MERGED"), r.stdout)
  })

  test("--allow-fail 은 다른 실패한 체크를 덮지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue(allowFailState("claude-review", "browser"), ["--required", "backend", "--allow-fail", "claude-review", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "실패한 체크 1 개")
    lacks(c.log(), "pulls.merge")
  })

  test("--required 에 든 이름을 --allow-fail 로 주면 사용법 오류다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue(allowFailState(), ["--required", "backend,lint", "--allow-fail", "lint", "1"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "필수 체크의 실패는 허용할 수 없다")
  })

  test("저장소 규칙의 필수 체크를 --allow-fail 로 주면 멈춘다", async (t) => {
    const c = setup(t)
    const state = { ...allowFailState("backend"), _rules: rules("backend") }
    const r = await c.runQueue(state, ["--allow-fail", "backend", "1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "필수 체크의 실패는 허용할 수 없다")
    lacks(c.log(), "pulls.merge")
  })

  test("--allow-fail 은 따옴표를 받지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({}, ["--allow-fail", 'a"b', "1"])
    assert.equal(r.code, 2, both(r))
  })

  test("값이 없는 옵션과 정수가 아닌 --check-timeout 은 사용법 오류다", async (t) => {
    const c = setup(t)
    let r = await c.runQueue({}, ["1", "--check-timeout"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "--check-timeout 에 값이 없다")
    r = await c.runQueue({}, ["--check-timeout", "1.5", "1"])
    assert.equal(r.code, 2, both(r))
  })

  test("모르는 옵션과 줄여 쓴 옵션은 사용법 오류다", async (t) => {
    const c = setup(t)
    for (const arg of ["--nope", "--req", "--repo=x", "--no-swee"]) {
      const r = await c.runQueue({}, [arg, "1"])
      assert.equal(r.code, 2, `${arg}\n${both(r)}`)
      has(r.stderr, `모르는 옵션: ${arg}`)
    }
  })

  test("PR 번호가 없으면 2, 도움말을 청하면 0 이고 둘 다 사용법을 stdout 에 찍는다", async (t) => {
    const c = setup(t)
    for (const [args, code] of [
      [[], 2],
      [["-h"], 0],
      [["--help", "1"], 0],
    ] as const) {
      const r = await c.runQueue({}, [...args])
      assert.equal(r.code, code, `${args.join(" ")}\n${both(r)}`)
      has(r.stdout, "사용법: orch queue run [옵션] PR[:머지 전 명령]...")
      has(r.stdout, "종료 코드: 0 모두 머지")
    }
  })

  test("--verify-merged-when 과 --docs-glob 은 verify-merged 핸들러가 있어야 한다", async (t) => {
    const c = setup(t)
    for (const args of [
      ["--verify-merged-when", "code"],
      ["--verify-merged-when", "always"],
      ["--docs-glob", "*.md"],
    ]) {
      const r = await c.runQueue({}, [...args, "1"])
      assert.equal(r.code, 2, `${args.join(" ")}\n${both(r)}`)
      has(r.stderr, "hooks/verify-merged.ts")
    }
    hook(c, "verify-merged", "process.exit(0)\n")
    const r = await c.runQueue({}, ["--verify-merged-when", "sometimes", "1"])
    assert.equal(r.code, 2, both(r))
  })

  test("삭제한 legacy hook CLI 옵션은 사용법 오류다", async (t) => {
    const c = setup(t)
    for (const option of ["--before", "--verify-merged", "--after-merged"]) {
      const r = await c.runQueue({ "1": pr() }, [option, "true", "1"])
      assert.equal(r.code, 2, `${option}\n${both(r)}`)
      has(r.stderr, `모르는 옵션: ${option}`)
      lacks(c.log(), "pulls.merge")
    }
  })
})

describe("merge_queue 보류", () => {
  test("--stop-on-hold 는 첫 보류에서 멈추고 정리를 부르지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: FAILED }), "2": pr({ headRefName: "b" }) }, ["--stop-on-hold", "1", "2"])
    assert.equal(r.code, 1, both(r))
    lacks(c.log(), "pulls.merge 2")
    lacks(r.stdout, "QUEUE-")
    assert.equal(existsSync(c.sweepLog), false)
  })

  test("기본은 보류한 PR 만 빼고 뒤 PR 을 머지하며, 뺀 이유를 차례 기록의 held 에 남긴다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: FAILED }), "2": pr({ headRefName: "b" }) }, ["1", "2"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 실패한 체크 1 개")
    has(r.stdout, "1 보류. 다음 PR 로 간다")
    has(c.log(), 'pulls.merge 2 {"method":"merge"')
    has(r.stdout, "QUEUE-HELD 1")
    const dir = join(realpathSync(c.tmp), ".orch", "state", "queue-turn")
    const [name] = readdirSync(dir)
    const turn = JSON.parse(readFileSync(join(dir, name), "utf8")) as Json
    assert.deepEqual(
      { pr: turn.pr, phase: turn.phase, prs: turn.prs, held: turn.held },
      { pr: null, phase: "끝", prs: [], held: [{ pr: 1, reason: "1 실패한 체크 1 개. 실패 로그는 orch ci log 1 로 본다" }] },
    )
  })

  test("--continue-on-hold 는 나머지를 머지하고 보류한 PR 을 알린다", async (t) => {
    const c = setup(t)
    const state = { "1": pr({ statusCheckRollup: FAILED }), "2": pr({ headRefName: "b", baseRefName: "develop" }), "3": pr({ statusCheckRollup: FAILED }) }
    const r = await c.runQueue(state, ["--continue-on-hold", "1", "2", "3"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 실패한 체크 1 개")
    has(r.stdout, "1 보류. 다음 PR 로 간다")
    has(c.log(), 'pulls.merge 2 {"method":"merge"')
    has(r.stdout, "QUEUE-HELD 1 3")
    lacks(r.stdout, "QUEUE-DONE")
    // 머지된 PR 이 있으니 정리는 돈다. base 는 머지한 PR(2) 의 것이고, 머지하지 않은 PR 의 base 로는 돌지 않는다
    has(readFileSync(c.sweepLog, "utf8"), "--base develop --apply")
  })

  for (const [form, runArgs] of [
    ["--run 값", ["--run", "run_q"]],
    ["--run=값", ["--run=run_q"]],
    ["--run=옛값 뒤의 --run 값", ["--run=run_old", "--run", "run_q"]],
  ] as const) {
    test(`update-branch 가 충돌로 실패한 PR 은 --continue-on-hold 없이도 빼고 뒤 PR 을 머지하고, 정리 인자가 ${form} 꼴이면 충돌 알림이 run_q 로 간다`, async (t) => {
      const c = setup(t)
      const conflict = "gh: merge conflict between base and head (HTTP 422)"
      const state = {
        "1": pr({ statusCheckRollup: [check("backend")], update_fails: conflict }),
        "2": pr({ headRefName: "b", statusCheckRollup: [check("backend")], after_update: [check("backend")] }),
        _behind: 1,
      }
      const r = await c.runQueue(state, ["--required", "backend", "--require-up-to-date", ...runArgs.flatMap((arg) => ["--sweep-arg", arg]), "1", "2"])
      assert.equal(r.code, 1, both(r))
      has(r.stdout, "CONFLICT 1 update-branch 가 충돌로 실패했다")
      has(r.stdout, "1 충돌. 큐에서 빼고 다음 PR 로 간다")
      lacks(r.stdout, "STOP 1")
      lacks(c.log(), "pulls.merge 1 ")
      has(c.log(), 'pulls.merge 2 {"method":"merge"')
      has(r.stdout, "QUEUE-CONFLICT 1\nQUEUE-HELD 1\n")
      const events = readFileSync(join(c.tmp, "notices.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const args = JSON.parse(line)
          assert.equal(args[args.indexOf("--to") + 1], "run:run_q")
          return { ...JSON.parse(args[args.indexOf("--payload") + 1]), text: args[args.indexOf("--body") + 1] }
        })
      assert.deepEqual(
        events.map((e) => [e.kind, e.pr, e.text.split(". 다음: ")[0]]),
        [["QUEUE-CONFLICT", 1, "1 update-branch 가 충돌로 실패했다"]],
      )
      assert.match(events[0].text, /다음: .*orch worker send/)
      // 머지한 PR 이 있으니 정리는 돈다
      assert.equal(existsSync(c.sweepLog), true)
    })
  }

  test("mergeable 이 CONFLICTING 인 PR 도 충돌로 빼고 뒤 PR 을 머지한다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr({ mergeable: "CONFLICTING" }), "2": pr({ headRefName: "b" }) }, ["1", "2"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "CONFLICT 1 base(main) 와 충돌한다(mergeable=CONFLICTING)")
    has(c.log(), 'pulls.merge 2 {"method":"merge"')
    has(r.stdout, "QUEUE-HELD 1")
  })

  test("--chain 안에서 앞 PR 이 빠지면 뒤 PR 은 SKIP 하고 묶음 밖 PR 은 머지한다", async (t) => {
    const c = setup(t)
    const state = { "1": pr({ mergeable: "CONFLICTING" }), "2": pr({ headRefName: "b" }), "3": pr({ headRefName: "c" }), "4": pr({ headRefName: "d" }) }
    const r = await c.runQueue(state, ["--chain", "1,2,4", "1", "2", "3", "4"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "SKIP 2 묶음의 앞 PR 1 가 머지되지 않았다")
    has(r.stdout, "SKIP 4 묶음의 앞 PR 1 가 머지되지 않았다")
    has(c.log(), 'pulls.merge 3 {"method":"merge"')
    for (const n of ["2", "4"]) lacks(c.log(), `pulls.merge ${n} `)
    has(r.stdout, "QUEUE-CONFLICT 1\nQUEUE-HELD 1 2 4\n")
  })

  test("--chain 의 앞 PR 이 머지되면 뒤 PR 도 머지한다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr(), "2": pr({ headRefName: "b" }) }, ["--chain", "1,2", "1", "2"])
    assert.equal(r.code, 0, both(r))
    has(c.log(), 'pulls.merge 2 {"method":"merge"')
    has(r.stdout, "QUEUE-DONE")
  })

  test("--chain 이 틀리면 사용법 오류다", async (t) => {
    const c = setup(t)
    const cases: [string[], string][] = [
      [["--chain", "1", "1", "2"], "둘 이상을 쉼표로 잇는다"],
      [["--chain", "1,x", "1", "2"], "둘 이상을 쉼표로 잇는다"],
      [["--chain", "1,3", "1", "2"], "3 는 큐에 없는 PR 이다"],
      [["--chain", "2,1", "1", "2"], "큐의 순서와 같게 적는다"],
      [["--chain", "1,2", "--chain", "2,3", "1", "2", "3"], "2 는 다른 묶음에도 있다"],
    ]
    for (const [args, message] of cases) {
      const r = await c.runQueue({ "1": pr(), "2": pr(), "3": pr() }, args)
      assert.equal(r.code, 2, `${args.join(" ")}: ${both(r)}`)
      has(r.stderr, message)
    }
    lacks(c.log(), "pulls.merge")
  })

  test("--continue-on-hold 에서 보류가 없으면 QUEUE-DONE 이다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["--continue-on-hold", "1"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "QUEUE-DONE")
  })
})

// 핸들러 파일 <--repo>/.skills/orch/hooks/<이벤트>.ts 를 쓴다
function hook(c: Ctx, event: string, fake: string | HookFake): void {
  const dir = join(c.tmp, ".orch", "hooks")
  mkdirSync(dir, { recursive: true })
  const name = `${event}.ts`
  const file = join(dir, name)
  writeFileSync(file, "")
  c.hooks[name] = typeof fake === "string" ? (input, env) => runBody(fake, [file], { input, env }) : fake
}

function stateHook(c: Ctx, fields: Json): string {
  return [
    "const { readFileSync, writeFileSync } = require('node:fs')",
    `const file = ${JSON.stringify(c.stateFile)}`,
    "const state = JSON.parse(readFileSync(file, 'utf8'))",
    `Object.assign(state, ${JSON.stringify(fields)})`,
    "writeFileSync(file, JSON.stringify(state))",
  ].join("\n")
}

// 받은 입력을 file 에 한 줄씩 덧붙이고 code 로 끝나는 핸들러 본문
function recorder(file: string, code = 0, reason = ""): string {
  return [
    "const { appendFileSync, readFileSync } = require('node:fs')",
    `appendFileSync(${JSON.stringify(file)}, JSON.stringify(JSON.parse(readFileSync(0, 'utf8'))) + '\\n')`,
    reason ? `console.log(${JSON.stringify(reason)})` : "",
    `process.exit(${code})`,
  ].join("\n")
}

function inputs(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line)
        .map((line) => JSON.parse(line) as Json)
    : []
}

function config(c: Ctx, body: Json): void {
  mkdirSync(join(c.tmp, ".orch"), { recursive: true })
  writeFileSync(join(c.tmp, ".orch", "config.json"), JSON.stringify(body))
}

const MINE = { number: 7, author: { login: "me" }, url: "https://git.example.com/owner/repo/pull/7" }
const THEIRS = { number: 8, author: { login: "other" }, url: "https://git.example.com/owner/repo/pull/8" }

describe("merge_queue 이벤트", () => {
  test("before-merge 중 Draft 로 전환한 PR 은 실제 머지 직전에 보류한다", async (t) => {
    const c = setup(t)
    hook(c, "before-merge", stateHook(c, { "1": pr({ isDraft: true }) }))
    const r = await c.runQueue({ "1": pr() }, ["--stop-on-hold", "1"])
    assert.equal(r.code, 1)
    has(r.stdout, "GATE-HOLD draft PR 이다")
    assert.deepEqual(mergedLines(c.log()), [])
  })

  test("before-merge 가 10 이면 그 PR 은 HOOK-REJECT 로 멈추고 머지하지 않는다", async (t) => {
    const c = setup(t)
    hook(c, "before-merge", recorder(join(c.tmp, "in.jsonl"), 10, "백업이 없다"))
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "HOOK-REJECT before-merge 백업이 없다")
    has(r.stdout, "STOP 1 HOOK-REJECT")
    lacks(c.log(), "pulls.merge")
  })

  test("before-merge 입력은 pr, owner, name 과 --last-of-task 로 정한 last_of_task 다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "in.jsonl")
    hook(c, "before-merge", recorder(file))
    const first = pr({ title: "첫 PR", author: { login: "me" }, isDraft: false })
    const r = await c.runQueue({ "1": first, "2": pr({ headRefName: "b" }) }, ["--last-of-task", "1", "1", "2"])
    assert.equal(r.code, 0, both(r))
    const seen = inputs(file)
    assert.deepEqual(
      seen.map((input) => [(input.pr as Json).number, input.last_of_task]),
      [
        [1, true],
        [2, false],
      ],
    )
    assert.deepEqual(seen[0].pr, { number: 1, title: "첫 PR", branch: "feat", head: "abc", author: "me", draft: false, url: "https://git.example.com/owner/repo/pull/1" })
    assert.equal(seen[0].owner, "owner")
    assert.equal(seen[0].name, "repo")
    assert.equal(seen[0].event, "before-merge")
    assert.equal(seen[0].base, "main")
    assert.equal(seen[0].run, null)
  })

  test("큐에 없는 --last-of-task 는 사용법 오류다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["--last-of-task", "3", "1"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "--last-of-task 3")
    lacks(c.log(), "pulls.merge")
  })

  test("큐가 낼 이벤트의 hooks.timeouts 값이 틀리면 첫 머지 전에 2 로 끝난다", async (t) => {
    const c = setup(t)
    hook(c, "after-merge", recorder(join(c.tmp, "in.jsonl")))
    config(c, { hooks: { timeouts: { "after-merge": -1 } } })
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "hooks.timeouts.after-merge 는 양수(초)여야 한다")
    lacks(c.log(), "pulls.merge")
  })

  test("pipeline.authors 가 문자열이면 머지하지 않고 2 로 끝난다", async (t) => {
    const c = setup(t)
    config(c, { pipeline: { authors: "me" } })
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 2, both(r))
    has(r.stderr, "pipeline.authors")
    lacks(c.log(), "pulls.merge")
  })

  test("PR:명령 은 해당 PR의 머지 전에 돈다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "before.txt")
    const r = await c.runQueue({ "1": pr(), "2": pr({ headRefName: "b" }) }, [`1:${c.command("머지 전 명령 기록", (env) => appendFileSync(seen, `Y ${env.PR}\n`))}`, "2"])
    assert.equal(r.code, 0, both(r))
    assert.equal(readFileSync(seen, "utf8"), "Y 1\n")
  })

  test("before-merge 의 has_pr_command 는 PR별 명령과 빈 PR:을 대체로 표시한다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "input.jsonl")
    hook(c, "before-merge", recorder(seen))
    const r = await c.runQueue({ "1": pr(), "2": pr({ headRefName: "b" }), "3": pr({ headRefName: "c" }) }, ["1", "2:true", "3:"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(
      inputs(seen).map((input) => [input.pr.number, input.has_pr_command]),
      [
        [1, false],
        [2, true],
        [3, true],
      ],
    )
  })

  test("hooks/before-merge.ts 와 PR:명령 이 있으면 핸들러 다음에 그 명령이 돈다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "order.txt")
    hook(c, "before-merge", `const { appendFileSync } = require('node:fs')\nappendFileSync(${JSON.stringify(seen)}, 'H\\n')\n`)
    const r = await c.runQueue({ "1": pr() }, [`1:${c.command("머지 전 명령 기록", () => appendFileSync(seen, "Y\n"))}`])
    assert.equal(r.code, 0, both(r))
    assert.equal(readFileSync(seen, "utf8"), "H\nY\n")
  })

  test("hooks.timeouts.before-merge 를 넘긴 핸들러는 HOOK-FAIL timeout 으로 멈춘다", async (t) => {
    const c = setup(t)
    config(c, { hooks: { timeouts: { "before-merge": 1 } } })
    hook(c, "before-merge", () => ({ ...result(), timedOut: true }))
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "HOOK-FAIL before-merge timeout")
    has(r.stdout, "STOP 1 HOOK-FAIL")
    lacks(c.log(), "pulls.merge")
  })

  test("내 PR 이 머지한 브랜치를 base 로 두면 base 를 옮긴 뒤 원격 브랜치를 지운다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "in.jsonl")
    hook(c, "after-merge", recorder(file))
    const r = await c.runQueue({ "1": pr(), _based: [MINE] }, ["1"])
    assert.equal(r.code, 0, both(r))
    const log = c.log()
    const edit = log.indexOf("pulls.editBase 7 main")
    const push = log.indexOf("git push -q --force-with-lease=refs/heads/feat:abc origin --delete refs/heads/feat")
    assert.ok(edit >= 0 && push > edit, `base 를 옮긴 뒤 지워야 한다:\n${log}`)
    const [input] = inputs(file)
    assert.deepEqual(input.retargeted, [7])
    assert.equal(input.remote_branch_deleted, true)
    assert.equal((input.pr as Json).number, 1)
  })

  test("다른 사람의 PR 이 머지한 브랜치를 base 로 두면 옮기지도 지우지도 않는다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "in.jsonl")
    hook(c, "after-merge", recorder(file))
    const r = await c.runQueue({ "1": pr(), _based: [MINE, THEIRS] }, ["1"])
    assert.equal(r.code, 0, both(r))
    lacks(c.log(), "pulls.editBase")
    lacks(c.log(), "--delete")
    const [input] = inputs(file)
    assert.deepEqual(input.retargeted, [])
    assert.equal(input.remote_branch_deleted, false)
  })

  test("쌓인 PR 조회나 base 옮기기가 실패하면 원격 브랜치를 남긴다", async (t) => {
    const c = setup(t)
    let r = await c.runQueue({ "1": pr(), _based: [MINE], _list_fails: true }, ["1"])
    assert.equal(r.code, 0, both(r))
    lacks(c.log(), "--delete")
    r = await c.runQueue({ "1": pr(), _based: [MINE], _edit_fails: true }, ["1"])
    assert.equal(r.code, 0, both(r))
    has(c.log(), "pulls.editBase 7 main")
    lacks(c.log(), "--delete")
  })

  test("hooks/after-merge.ts 가 1 이면 HOOK-FAIL 을 남기고 다음 PR 도 머지하며 3 으로 끝난다", async (t) => {
    const c = setup(t)
    hook(c, "after-merge", recorder(join(c.tmp, "in.jsonl"), 1))
    const r = await c.runQueue({ "1": pr(), "2": pr({ headRefName: "b" }) }, ["1", "2"])
    assert.equal(r.code, 3, both(r))
    assert.equal(count(r.stdout, "HOOK-FAIL after-merge 1"), 2, r.stdout)
    has(c.log(), "pulls.merge 1")
    has(c.log(), "pulls.merge 2")
    has(r.stdout, "QUEUE-DONE")
  })

  test("보류가 있으면 after-merge 가 실패해도 종료 코드는 1 이다", async (t) => {
    const c = setup(t)
    hook(c, "after-merge", recorder(join(c.tmp, "in.jsonl"), 1))
    const r = await c.runQueue({ "1": pr(), "2": pr({ statusCheckRollup: FAILED }) }, ["--continue-on-hold", "1", "2"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "HOOK-FAIL after-merge 1")
    has(r.stdout, "QUEUE-HELD 2")
  })

  test("hooks/after-queue.ts 가 1 이면 AFTER-MERGED-FAILED 1 과 3 으로 끝난다", async (t) => {
    const c = setup(t)
    const file = join(c.tmp, "in.jsonl")
    hook(c, "after-queue", recorder(file, 1))
    const r = await c.runQueue({ "1": pr(), "2": pr({ state: "MERGED" }) }, ["1", "2"])
    assert.equal(r.code, 3, both(r))
    has(r.stdout, "HOOK-FAIL after-queue 1")
    has(r.stdout, "AFTER-MERGED-FAILED 1")
    const [input] = inputs(file)
    assert.deepEqual([input.merged_prs, input.code_prs, input.held_prs], [[1], [1], []])
  })
})

describe("merge_queue 신호", () => {
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    test(`${signal} 를 받으면 진행 중인 명령을 멈춘 뒤 정리하고 ${code} 로 끝난다`, async () => {
      const calls: (string | number)[] = []
      const { promise, resolve } = Promise.withResolvers<void>()
      const finished = finishSignal(
        signal,
        (received) => {
          calls.push(received)
          return promise
        },
        () => {
          calls.push("정리")
        },
        (exitCode) => {
          calls.push(exitCode)
        },
      )
      assert.deepEqual(calls, [signal])
      resolve()
      await finished
      assert.deepEqual(calls, [signal, "정리", code])
    })
  }
})

// `gh run list --commit` 은 최근 실행 N 개를 받은 뒤 커밋으로 필터링한다. CI 가 몰리면 그 PR 의 실행이 밀려나
// 「실행 없음」 으로 머지를 보류한다(2026-10-23 실측). 커밋의 실행은 actions/runs?head_sha= 로 읽는다.
// 명령이 .ts 로 옮겨 가므로 .py, .sh 에 더해 .ts 와 lib/ 아래 .ts 도 본다
describe("CI 조회", () => {
  // 묶음 폴더(queue/ 같은 것)와 lib/ 까지 모두 내려간다
  function scripts(dir: string): string[] {
    const found: string[] = []
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) found.push(...scripts(path))
      else if ([".py", ".sh", ".ts"].includes(extname(name)) && !name.endsWith(".spec.ts")) found.push(path)
    }
    return found
  }

  test("어느 스크립트도 run list 를 커밋으로 필터링하지 않는다", () => {
    const files = scripts(SCRIPTS)
    assert.ok(files.includes(SCRIPT), "훑은 목록에 merge_queue.ts 가 없다")
    assert.ok(files.includes(join(SCRIPTS, "lib", "github", "gh.ts")), "훑은 목록에 lib/github/gh.ts 가 없다")
    const pattern = /run["', ]+list[^\n]*--commit/
    const bad = files.filter((file) => pattern.test(readFileSync(file, "utf8")))
    assert.deepEqual(bad, [])
  })
})

describe("짧은 출력", () => {
  test("시각 붙은 진행 줄 대신 MERGED 와 QUEUE-DONE 이고 정리에 신호를 넘긴다", async (t) => {
    const c = setup(t)
    const sweep = join(c.tmp, "sweep-signal.py")
    c.env.CLEANUP_SWEEP = sweep
    c.env.ORCH_OUTPUT = "short"
    const r = await c.runQueue({ "1": pr(), "2": pr({ state: "MERGED" }) }, ["1", "2"])
    assert.equal(r.code, 0, both(r))
    const out = r.stdout.trim().split("\n")
    assert.ok(
      out.every((l) => /^[A-Z]/.test(l)),
      r.stdout,
    )
    assert.ok(out.includes("MERGED 1") && out.includes("MERGED 2"), r.stdout)
    assert.equal(out.at(-1), "QUEUE-DONE")
    assert.equal(readFileSync(c.sweepLog, "utf8"), "out=short")
  })

  test("머지하지 못하면 gh 의 마지막 줄을 STOP 의 이유로 붙인다", async (t) => {
    const c = setup(t)
    c.env.ORCH_OUTPUT = "short"
    const r = await c.runQueue({ "1": pr({ merge_delay: 99 }) }, ["1"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STOP 1 머지 실패: merged\. 다음: 큐 로그의 앞 줄에서 원인을 고친 뒤 그 PR 만 다시 건다$/m)
    assert.doesNotMatch(r.stdout, /^merged$/m)
  })

  test("신호가 없으면 지금처럼 시각 붙은 줄이고 정리에 신호가 없다", async (t) => {
    const c = setup(t)
    const sweep = join(c.tmp, "sweep-signal.py")
    c.env.CLEANUP_SWEEP = sweep
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.match(r.stdout, /^\d\d:\d\d 1 MERGED$/m)
    assert.equal(readFileSync(c.sweepLog, "utf8"), "out=")
  })
})

// before-merge 핸들러가 종료 코드 11 로 base 합치기를 요청한다(docs/features/merge/hook-update-branch/spec.md).
// codes 는 그 PR 의 호출마다 낼 종료 코드이고 다 쓰면 마지막 것을 되풀이한다. 11 을 낼 때는 base 가 움직인 것으로 _behind 를 1 로 둔다.
// only 를 주면 그 PR 에만 codes 를 쓰고 다른 PR 은 0 이다. 호출마다 PR 번호를 calls 파일에 한 줄씩 적는다
function updateHook(c: Ctx, codes: number[], opts: { only?: number; behind?: boolean } = {}): string {
  const calls = join(c.tmp, "before-calls.txt")
  hook(
    c,
    "before-merge",
    [
      "const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')",
      "const n = JSON.parse(readFileSync(0, 'utf8')).pr.number",
      `const calls = ${JSON.stringify(calls)}`,
      "const seen = existsSync(calls) ? readFileSync(calls, 'utf8').split('\\n').filter((x) => x === String(n)).length : 0",
      "appendFileSync(calls, n + '\\n')",
      `const codes = ${JSON.stringify(codes)}`,
      `const code = ${opts.only ?? "n"} === n ? codes[Math.min(seen, codes.length - 1)] : 0`,
      "if (code === 11) {",
      opts.behind === false ? "" : `  const file = ${JSON.stringify(c.stateFile)}; const state = JSON.parse(readFileSync(file, 'utf8')); state._behind = 1; writeFileSync(file, JSON.stringify(state))`,
      "  console.log('docs 도 겹쳐 base 를 다시 합쳐야 한다')",
      "}",
      "process.exit(code)",
    ].join("\n"),
  )
  return calls
}

function hookCalls(file: string): number {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((x) => x).length
    : 0
}

describe("merge_queue before-merge 의 base 합치기 요청", () => {
  test("요청을 받으면 보류 없이 update-branch 하고 체크를 다시 기다린 뒤 새 HEAD 에서 다시 판정해 머지한다. 큐를 건 경로와 최신화 설정과 관계없이 같다", async (t) => {
    const variants: string[][] = [[], ["--continue-on-hold"], ["--stop-on-hold"], ["--required", "backend", "--require-up-to-date"], [...UP_TO_DATE_OVERLAP]]
    for (const extra of variants) {
      const c = setup(t)
      const calls = updateHook(c, [11, 0])
      const r = await c.runQueue({ "1": pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] }), _behind: 0 }, [...extra, "1"])
      const detail = `${extra.join(" ")}\n${both(r)}\n${c.log()}`
      assert.equal(r.code, 0, detail)
      assert.equal(c.state()["1"].state, "MERGED", detail)
      assert.equal(count(c.log(), "pulls.updateBranch"), 1, detail)
      assert.equal(hookCalls(calls), 2, detail)
      has(r.stdout, "HOOK-UPDATE before-merge docs 도 겹쳐 base 를 다시 합쳐야 한다", detail)
      has(r.stdout, "1 before-merge 가 base 합치기를 요청했다(1/3)", detail)
      has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}', detail)
      lacks(r.stdout, "STOP 1", detail)
    }
  })

  test("요청에 따라 합칠 때는 PR:명령 을 돌리지 않고 새 HEAD 의 before-merge 다음에 한 번 돌린다", async (t) => {
    const c = setup(t)
    updateHook(c, [11, 0])
    const marker = join(c.tmp, "pr-command.txt")
    const r = await c.runQueue({ "1": pr({ after_update: [check("backend")] }), _behind: 0 }, [`1:${c.command("실행 횟수 기록", () => appendFileSync(marker, "x\n"))}`])
    assert.equal(r.code, 0, both(r))
    assert.equal(readFileSync(marker, "utf8"), "x\n")
  })

  test("합친 직후 새 HEAD 에 체크가 아직 없어도 멈추지 않고 붙기를 기다린다", async (t) => {
    const c = setup(t)
    updateHook(c, [11, 0])
    // 필수 체크 이름이 없는 큐다. 차례 첫 확인이면 `PR 에 CI 체크가 하나도 없다` 로 멈추는 자리다
    const r = await c.runQueue({ "1": pr({ after_update: [check("lint")], after_update_left: 3 }), _behind: 0 }, ["--stop-on-hold", "1"])
    assert.equal(r.code, 0, `${both(r)}\n${c.log()}`)
    lacks(r.stdout, "CI 체크가 하나도 없다")
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
  })

  test("합칠 때 충돌하면 지금의 충돌 처리처럼 빼고 뒤 PR 을 머지한다", async (t) => {
    const c = setup(t)
    updateHook(c, [11], { only: 1 })
    const state = {
      "1": pr({ update_fails: "gh: merge conflict between base and head (HTTP 422)" }),
      "2": pr({ headRefName: "b" }),
      _behind: 0,
    }
    const r = await c.runQueue(state, ["--stop-on-hold", "--sweep-arg", "--run", "--sweep-arg", "run_q", "1", "2"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "CONFLICT 1 update-branch 가 충돌로 실패했다")
    has(r.stdout, "1 충돌. 큐에서 빼고 다음 PR 로 간다")
    has(r.stdout, "QUEUE-CONFLICT 1\nQUEUE-HELD 1\n")
    has(c.log(), 'pulls.merge 2 {"method":"merge"')
    lacks(c.log(), "pulls.merge 1 ")
  })

  test("요청이 되풀이되면 update-branch 를 3번 한 뒤 보류하고 한도 보류 기록을 남긴다", async (t) => {
    const c = setup(t)
    const calls = updateHook(c, [11])
    const p = pr({ after_update: [check("backend")], after_update_heads: ["h1", "h2", "h3"] })
    const r = await c.runQueue({ "1": p, _behind: 0, _behind_after_update: 1 }, ["--stop-on-hold", "1"])
    assert.equal(r.code, 1, `${both(r)}\n${c.log()}`)
    assert.equal(count(c.log(), "pulls.updateBranch"), 3, c.log())
    assert.equal(hookCalls(calls), 4)
    assert.equal(count(r.stdout, "HOOK-UPDATE before-merge "), 4, r.stdout)
    has(r.stdout, "HOOK-UPDATE-LIMIT 1 h3\n")
    has(r.stdout, "STOP 1 HOOK-UPDATE 한도(3번)를 넘었다: docs 도 겹쳐 base 를 다시 합쳐야 한다. 다음: 이유를 고친 뒤 그 PR 만 다시 건다\n")
    lacks(c.log(), "pulls.merge")
    const record = JSON.parse(readFileSync(join(c.tmp, ".orch", "state", "hook-update-limit.json"), "utf8")) as Record<string, Json>
    assert.equal(record["1"].head, "h3")
    assert.equal(record["1"].reason, "docs 도 겹쳐 base 를 다시 합쳐야 한다")
    // 짧은 출력에도 보류 줄과 한도 줄이 남는다
    const d = setup(t)
    updateHook(d, [11])
    d.env.ORCH_OUTPUT = "short"
    const short = await d.runQueue({ "1": pr({ after_update: [check("backend")], after_update_heads: ["h1", "h2", "h3"] }), _behind: 0, _behind_after_update: 1 }, ["--stop-on-hold", "1"])
    has(short.stdout, "HOOK-UPDATE-LIMIT 1 h3\n")
    has(short.stdout, "STOP 1 HOOK-UPDATE 한도(3번)를 넘었다: docs 도 겹쳐 base 를 다시 합쳐야 한다")
  })

  test("한도 보류 기록을 쓰지 못해도 경고 한 줄만 내고 보류는 그대로 한다", async (t) => {
    const c = setup(t)
    updateHook(c, [11])
    // 기록 파일 자리에 폴더를 두어 rename 이 실패하게 한다. 권한을 빼는 방식은 root 로 돌면 막히지 않는다
    mkdirSync(join(c.tmp, ".orch", "state", "hook-update-limit.json"), { recursive: true })
    const p = pr({ after_update: [check("backend")], after_update_heads: ["h1", "h2", "h3"] })
    const r = await c.runQueue({ "1": p, _behind: 0, _behind_after_update: 1 }, ["--stop-on-hold", "1"])
    assert.equal(r.code, 1, both(r))
    assert.equal(count(r.stdout, "경고: 1 합치기 요청 한도 기록을 쓰지 못했다"), 1, r.stdout)
    has(r.stdout, "STOP 1 HOOK-UPDATE 한도(3번)를 넘었다")
  })

  test("base 보다 뒤처지지 않은 PR 에 요청이 오면 합치지 않고 보류한다", async (t) => {
    const c = setup(t)
    updateHook(c, [11], { behind: false })
    const r = await c.runQueue({ "1": pr(), _behind: 0 }, ["1"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 합치기 요청을 받았지만 base(main) 보다 뒤처지지 않았다: docs 도 겹쳐 base 를 다시 합쳐야 한다")
    lacks(c.log(), "pulls.updateBranch")
    lacks(c.log(), "pulls.merge")
  })

  test("앞지르기 시도에서 요청을 받은 PR 은 앞지르지 않고 제 차례에 다시 본다", async (t) => {
    const c = setup(t)
    const calls = updateHook(c, [11, 0], { only: 2, behind: false })
    const settled = [{ ...check("backend"), completedAt: new Date(Date.now() - 5 * 60_000).toISOString() }]
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const second = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: settled })
    const r = await c.runQueue({ "1": first, "2": second, _behind: 2, ...OVERLAPS }, [...UP_TO_DATE_OVERLAP, "1", "2"])
    assert.equal(r.code, 0, `${both(r)}\n${c.log()}`)
    has(r.stdout, "2 앞지르지 않는다: 훅이 base 합치기를 요청했다")
    const log = c.log()
    assert.ok(log.indexOf("pulls.merge 1") >= 0 && log.indexOf("pulls.merge 1") < log.indexOf("pulls.merge 2"), log)
    // 앞지르기 시도의 요청은 합치지도 세지도 않는다. 차례 PR 1 의 최신화 한 번뿐이다
    assert.equal(count(log, "pulls.updateBranch"), 1, log)
    assert.ok(hookCalls(calls) >= 3)
  })

  test("앞지르기를 허용한 차례에서 요청으로 합치면 미루지 않고 그 자리에서 체크를 기다린다", async (t) => {
    const c = setup(t)
    updateHook(c, [11, 0], { only: 1 })
    const settled = [{ ...check("backend"), completedAt: new Date(Date.now() - 5 * 60_000).toISOString() }]
    const first = pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })
    const second = pr({ headRefName: "b", headRefOid: "new", statusCheckRollup: settled })
    const r = await c.runQueue({ "1": first, "2": second, _behind: 0 }, [...UP_TO_DATE_OVERLAP, "1", "2"])
    assert.equal(r.code, 0, `${both(r)}\n${c.log()}`)
    lacks(r.stdout, "먼저 머지한다")
    const log = c.log()
    assert.ok(log.indexOf("pulls.merge 1") >= 0 && log.indexOf("pulls.merge 1") < log.indexOf("pulls.merge 2"), log)
  })

  test("PR 을 머지하면 그 PR 의 한도 보류 기록을 지우고 다른 PR 의 기록은 둔다", async (t) => {
    const c = setup(t)
    const dir = join(c.tmp, ".orch", "state")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "hook-update-limit.json")
    const entry = { head: "abc", at: "2026-11-30T00:00:00.000Z", reason: "이유" }
    writeFileSync(file, JSON.stringify({ "1": entry, "9": entry }))
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { "9": entry })
  })
})

// 상주 루프가 도는 큐에 넘긴 PR(queue/steps/join.ts). merge-with-finish 가 주는 ORCH_QUEUE_JOIN_DIR 를 테스트가 직접 준다
describe("merge_queue 넘김", () => {
  const RUN_ID = "run_t"
  const settled = () => [{ ...check("backend"), completedAt: new Date(Date.now() - 5 * 60_000).toISOString() }]
  // 차례 PR 1 의 필수 체크가 몇 번 조회한 뒤에 나타난다. 가짜 gh 는 그 PR 의 모든 조회에서 수를 줄이고, 차례를 볼 때마다 조회가 여덟 번쯤이다
  const waiting = () => pr({ statusCheckRollup: [], appear: { left: 12, checks: [check("backend")] } })
  const joined = () => pr({ headRefName: "b", url: "https://git.example.com/owner/repo/pull/2", statusCheckRollup: settled() })
  // 미루지 않는 큐도 체크가 나타날 때까지 기다리게 미등장 한도를 끈다
  const args = (...rest: string[]) => ["--required", "backend", "--missing-timeout", "0", "--no-sweep", "--sweep-arg", "--run", "--sweep-arg", RUN_ID, ...rest]

  function offer(c: Ctx, over: Json = {}): string {
    const dir = join(c.tmp, "joins")
    mkdirSync(dir, { recursive: true })
    const entry = { pr: 2, item: "2", head: "abc", run: RUN_ID, last: false, pid: process.pid, at: new Date().toISOString(), status: "pending", ...over }
    writeFileSync(join(dir, `${entry.pr}.json`), JSON.stringify(entry))
    c.env.ORCH_QUEUE_JOIN_DIR = dir
    return join(dir, `${entry.pr}.json`)
  }
  const result = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Json

  test("차례 PR 의 체크를 기다리는 동안 넘겨받은 PR 을 머지 직전 확인을 거쳐 먼저 머지하고 결과를 적는다", async (t) => {
    const c = setup(t)
    const file = offer(c)
    const r = await c.runQueue({ "1": waiting(), "2": joined() }, args("1"))
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "2 넘겨받은 PR 을 차례 PR 1 보다 먼저 머지했다")
    has(r.stdout, "1 차례로 돌아와 체크를 기다린다")
    const log = c.log()
    assert.ok(log.indexOf('pulls.merge 2 {"method":"merge","matchHead":"abc"}') >= 0 && log.indexOf("pulls.merge 2") < log.indexOf("pulls.merge 1"), log)
    assert.equal(result(file).status, "merged")
  })

  test("넘길 때 판정한 HEAD 와 지금 HEAD 가 다르면 머지하지 않고 받지 않은 것으로 적는다", async (t) => {
    const c = setup(t)
    const file = offer(c, { head: "f".repeat(40) })
    const r = await c.runQueue({ "1": waiting(), "2": joined() }, args("1"))
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "2 앞지르지 않는다: HEAD(abc) 가 넘길 때 판정한 HEAD(ffffffff) 와 다르다")
    lacks(c.log(), "pulls.merge 2")
    assert.equal(result(file).status, "declined")
  })

  test("다른 Run, 큐에 이미 든 PR, 넘긴 프로세스가 끝난 PR 은 받지 않는다", async (t) => {
    const c = setup(t)
    const file = offer(c, { run: "run_other" })
    let r = await c.runQueue({ "1": waiting(), "2": joined() }, args("1"))
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "2 넘겨받지 않는다: 큐의 Run(run_t) 과 넘긴 PR 의 Run(run_other) 이 다르다")
    assert.equal(result(file).status, "declined")

    offer(c, { pr: 1, item: "1" })
    r = await c.runQueue({ "1": waiting() }, args("1"))
    has(r.stdout, "1 넘겨받지 않는다: 이미 이 큐에 든 PR 이다")

    // 쓰지 않는 큰 pid 는 끝난 프로세스로 읽힌다
    offer(c, { pid: 2 ** 22 + 1 })
    r = await c.runQueue({ "1": waiting(), "2": joined() }, args("1"))
    has(r.stdout, "넘긴 프로세스(pid 4194305) 가 끝났다")
    lacks(c.log(), "pulls.merge 2")
  })

  test("체크를 기다리지 않은 큐, --stop-on-hold 큐, 넘김 폴더가 없는 큐는 넘긴 PR 을 머지하지 않고 끝날 때 큐가 끝났다로 적는다", async (t) => {
    const c = setup(t)
    let file = offer(c)
    let r = await c.runQueue({ "1": pr({ statusCheckRollup: settled() }), "2": joined() }, args("1"))
    assert.equal(r.code, 0, both(r))
    lacks(c.log(), "pulls.merge 2")
    assert.deepEqual([result(file).status, result(file).reason], ["declined", "큐가 끝났다"])

    file = offer(c)
    r = await c.runQueue({ "1": waiting(), "2": joined() }, args("--stop-on-hold", "1"))
    assert.equal(r.code, 0, both(r))
    lacks(c.log(), "pulls.merge 2")
    assert.equal(result(file).status, "declined")

    file = offer(c)
    delete c.env.ORCH_QUEUE_JOIN_DIR
    r = await c.runQueue({ "1": waiting(), "2": joined() }, args("1"))
    assert.equal(r.code, 0, both(r))
    lacks(c.log(), "pulls.merge 2")
    assert.equal(result(file).status, "pending")
  })
})

// GitHub 호출 사이에 상태를 바꾼다. 바꾼 상태 파일은 다음 호출부터 보인다
function watchedQueue(c: Ctx, state: Json, args: string[], watch: (method: string, args: unknown[], memory: FakeStateGitHub) => void): Promise<Done> {
  c.writeState(state)
  const run = () =>
    withFakeState("0", (memory) => {
      memory.onEveryCall((method, callArgs) => watch(method, callArgs, memory))
      return main(["--repo", c.tmp, "--threads-cmd", "echo 0", ...args], portRunner(true))
    })
  return callIn(run, c.env, c.bins, { hooks: c.hooks })
}

const mergeState = (c: Ctx, fields: Json) => c.writeState({ ...c.state(), ...fields })
const isLastRead = (method: string, args: unknown[]) => method === "pulls.view" && args[1] === "isDraft,baseRefName"

describe("merge_queue 머지 결과 확인", () => {
  // 머지 호출 뒤의 PR 조회를 fails 번 실패시킨다
  const failViews = (fails: number) => {
    let left = -1
    return (method: string, _args: unknown[], memory: FakeStateGitHub) => {
      if (method === "pulls.merge") left = fails
      if (method !== "pulls.view" || left <= 0) return
      left -= 1
      memory.failNext("pulls.view", { kind: "exit", code: 1, stderr: "HTTP 502\n" })
    }
  }

  test("머지한 뒤 상태 조회가 세 번 모두 실패해도 보류하지 않고, 머지된 것을 확인해 머지 뒤 명령을 돌린다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    hook(c, "after-merge", recorder(seen))
    hook(c, "after-queue", recorder(seen))
    // 조회 하나가 세 번씩 다시 부르므로 12번이면 확인 네 번이 모두 빈 응답이다
    const r = await watchedQueue(c, { "1": pr() }, ["1"], failViews(12))
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "STOP 1")
    has(r.stdout, "경고: 1 머지를 요청했지만 PR 상태를 읽지 못했다")
    assert.deepEqual(
      inputs(seen).map((input) => input.event),
      ["after-merge", "after-queue"],
    )
    assert.equal(mergedLines(c.log()).length, 1)
  })

  test("상태를 계속 읽지 못하면 경과 시간과 멈추는 명령을 주기적으로 알린다", async (t) => {
    const c = setup(t)
    const r = await watchedQueue(c, { "1": pr() }, ["1"], failViews(90))
    assert.equal(r.code, 0, both(r))
    const notes = r.stdout.split("\n").filter((line) => /경고: 1 머지를 요청하고 \d+분째 .*`orch queue stop`/.test(line))
    assert.equal(notes.length, 2, both(r))
  })

  test("머지한 뒤 상태 조회가 한도로 계속 거절돼도 보류하지 않고, 확인한 뒤 머지 뒤 명령을 돌린다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    hook(c, "after-merge", recorder(seen))
    hook(c, "after-queue", recorder(seen))
    // 첫 state 조회는 차례를 시작할 때의 것이다. 뒤의 다섯 번은 한 PR 의 대기 상한(3번)을 넘는다
    const limits = [0, 1, 2, 3, 4].map((i) => ({ at: "pulls.view state", ...(i === 0 ? { skip: 1 } : {}) }))
    const r = await c.runQueue({ "1": pr(), limits }, ["1"])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "STOP 1")
    assert.equal(count(r.stdout, "API-WAIT 1 "), 5, both(r))
    assert.equal(count(r.stdout, "경고: 1 머지를 요청했지만 GitHub API 한도가 풀리지 않아"), 1, both(r))
    assert.deepEqual(
      inputs(seen).map((input) => input.event),
      ["after-merge", "after-queue"],
    )
    assert.equal(mergedLines(c.log()).length, 1)
  })

  test("상태를 읽었는데 머지되지 않았으면 지금처럼 보류한다", async (t) => {
    const c = setup(t)
    const r = await watchedQueue(c, { "1": pr({ merge_delay: 20 }) }, ["1"], failViews(3))
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 머지 실패")
  })
})

describe("merge_queue 남은 after-queue", () => {
  const pendingFile = (c: Ctx) => join(realpathSync(c.tmp), ".orch", "state", "queue-turn", "after-queue.json")
  const read = (c: Ctx) => (existsSync(pendingFile(c)) ? readFileSync(pendingFile(c), "utf8") : null)
  // 큐가 그 자리에서 죽은 것처럼 그때의 기록을 되살린다. 테스트의 큐는 프로세스를 끝내지 않고 이어 돈다
  const restore = (c: Ctx, text: string | null) => {
    if (text !== null) writeFileSync(pendingFile(c), text)
  }

  test("다음 PR 을 기다리다 멈춘 큐가 머지한 PR 의 after-queue 를 다음 큐가 한 번 이어 한다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    let left: string | null = null
    hook(c, "after-queue", () => ({ code: 0 }))
    hook(c, "before-merge", async (raw) => {
      if ((JSON.parse(raw).pr as Json).number !== 2) return { code: 0 }
      left = read(c)
      await finishActiveQueue(
        "SIGTERM",
        async () => {},
        () => {},
      )
      return { code: 1 }
    })
    const stopped = await c.runQueue({ "1": pr(), "2": pr({ headRefName: "b" }) }, ["1", "2"])
    assert.equal(count(stopped.stdout, "PR 1 의 after-queue 를 돌리지 못하고 끝난다. 머지된 것은 다음 큐가 이어 한다"), 1, both(stopped))
    restore(c, left)

    hook(c, "before-merge", "process.exit(0)")
    hook(c, "after-queue", recorder(seen))
    const next = await c.runQueue({ "2": pr({ headRefName: "b" }) }, ["2"])
    assert.equal(next.code, 0, both(next))
    assert.deepEqual(
      inputs(seen).map((input) => input.merged_prs),
      [[1, 2]],
    )
    assert.equal(read(c), null)

    const later = await c.runQueue({ "3": pr({ headRefName: "d" }) }, ["3"])
    assert.equal(later.code, 0, both(later))
    assert.deepEqual(
      inputs(seen).map((input) => input.merged_prs),
      [[1, 2], [3]],
    )
  })

  test("after-queue 가 도는 중에 끝났으면 다시 돌리지 않고 무엇이 남았는지 한 번 알린다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    let left: string | null = null
    hook(c, "after-queue", () => {
      left = read(c)
      return { code: 0 }
    })
    await c.runQueue({ "1": pr() }, ["1"])
    restore(c, left)

    hook(c, "after-queue", recorder(seen))
    const merged = { "1": pr({ state: "MERGED" }) }
    const next = await c.runQueue(merged, ["1"])
    assert.equal(next.code, 3, both(next))
    has(next.stdout, "경고: 머지한 PR 1 의 after-queue 가 도는 중에 큐가 끝났다")
    assert.deepEqual(inputs(seen), [])
    const later = await c.runQueue(merged, ["1"])
    assert.equal(later.code, 0, both(later))
  })

  test("머지를 요청하다 끝났으면 다음 큐가 머지된 PR 만 이어 한다", async (t) => {
    for (const [state, expected] of [
      ["MERGED", [[1]]],
      ["OPEN", []],
    ] as const) {
      const c = setup(t)
      const seen = join(c.tmp, "after.jsonl")
      let left: string | null = null
      hook(c, "after-queue", () => ({ code: 0 }))
      await watchedQueue(c, { "1": pr() }, ["1"], (method) => {
        if (method === "pulls.merge") left = read(c)
      })
      restore(c, left)
      hook(c, "after-queue", recorder(seen))
      const next = await c.runQueue({ "1": pr({ state }), "2": pr({ state: "MERGED" }) }, ["2"])
      assert.equal(next.code, 0, both(next))
      assert.deepEqual(
        inputs(seen).map((input) => input.merged_prs),
        expected,
      )
      assert.equal(read(c), null)
    }
  })

  // 핸들러가 신호로 끊겨 큐 본문이 신호 처리기보다 먼저 끝나는 순서. 처리기는 큐가 끝난 뒤에 풀어 준다
  function cutByTerm() {
    let release = () => {}
    let finished: Promise<void> = Promise.resolve()
    const exits: number[] = []
    const cut = () => {
      finished = finishActiveQueue(
        "SIGTERM",
        () => new Promise((resolve) => (release = resolve)),
        (code) => void exits.push(code),
      )
      return { code: 143 }
    }
    const finish = async () => {
      release()
      await finished
      assert.deepEqual(exits, [143])
    }
    return { cut, finish }
  }

  test("before-merge 가 신호로 끊겨 큐 본문이 먼저 끝나도 남은 after-queue 를 한 번 알리고 기록을 남긴다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    const term = cutByTerm()
    hook(c, "after-queue", recorder(seen))
    hook(c, "before-merge", (raw) => ((JSON.parse(raw).pr as Json).number === 2 ? term.cut() : { code: 0 }))
    const stopped = await c.runQueue({ "1": pr(), "2": pr({ headRefName: "b" }) }, ["1", "2"])
    await term.finish()
    assert.equal(count(stopped.stdout, "PR 1 의 after-queue 를 돌리지 못하고 끝난다. 머지된 것은 다음 큐가 이어 한다"), 1, both(stopped))
    assert.deepEqual(inputs(seen), [])

    hook(c, "before-merge", "process.exit(0)")
    const next = await c.runQueue({ "2": pr({ headRefName: "b" }) }, ["2"])
    assert.equal(next.code, 0, both(next))
    assert.deepEqual(
      inputs(seen).map((input) => input.merged_prs),
      [[1, 2]],
    )
  })

  test("after-queue 가 신호로 끊겨 큐 본문이 먼저 끝나도 도는 중에 끝났다고 한 번 알린다", async (t) => {
    const c = setup(t)
    const term = cutByTerm()
    hook(c, "after-queue", () => term.cut())
    const stopped = await c.runQueue({ "1": pr() }, ["1"])
    await term.finish()
    assert.equal(count(stopped.stdout, "경고: 머지한 PR 1 의 after-queue 가 도는 중에 큐가 끝났다"), 1, both(stopped))
    has(String(read(c)), '"stage":"started"')
  })

  test("깨진 기록은 한 번 알리고 옮긴 뒤 빈 기록으로 시작한다", async (t) => {
    for (const broken of ["{", '[{"pr":"9","base":"main","kind":"code","stage":"later"}]']) {
      const c = setup(t)
      const during: (string | null)[] = []
      hook(c, "after-queue", () => {
        during.push(read(c))
        return { code: 0 }
      })
      mkdirSync(dirname(pendingFile(c)), { recursive: true })
      writeFileSync(pendingFile(c), broken)
      const codes: number[] = []
      const warned: number[] = []
      for (const [n, branch] of [
        ["1", "a"],
        ["2", "b"],
        ["3", "d"],
      ]) {
        const r = await c.runQueue({ [n]: pr({ headRefName: branch }) }, [n])
        codes.push(r.code)
        warned.push(count(r.stdout, "after-queue 기록"))
        if (n !== "1") continue
        const moved = readdirSync(dirname(pendingFile(c))).filter((name) => name.startsWith("after-queue.json."))
        assert.equal(moved.length, 1)
        has(r.stdout, join(dirname(pendingFile(c)), moved[0]))
        assert.equal(readFileSync(join(dirname(pendingFile(c)), moved[0]), "utf8"), broken)
      }
      assert.deepEqual(codes, [3, 0, 0])
      assert.deepEqual(warned, [1, 0, 0])
      assert.deepEqual(
        during.map((text) => (JSON.parse(text ?? "[]") as Json[]).map((one) => [one.pr, one.stage])),
        [[["1", "started"]], [["2", "started"]], [["3", "started"]]],
      )
      assert.equal(read(c), null)
    }
  })
})

describe("merge_queue 확인한 base 대조", () => {
  const ALWAYS = ["--required", "backend", "--require-up-to-date", "1"]
  const checked = () => pr({ statusCheckRollup: [check("backend")], after_update: [check("backend")] })

  test("always 도 최신인지 확인한 뒤 base 가 움직이면 갱신하고 새 HEAD 로 머지한다", async (t) => {
    const c = setup(t)
    hook(c, "before-merge", stateHook(c, { _base_head: "moved", _behind: 3 }))
    const r = await c.runQueue({ "1": checked(), _behind: 0 }, ALWAYS)
    has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
    lacks(c.log(), '"matchHead":"abc"')
    has(r.stdout, "1 판정한 뒤 base(main) 가 움직였다")
  })

  for (const [when, extra] of [
    ["always", []],
    ["overlap", ["--up-to-date-when", "overlap"]],
  ] as const) {
    test(`${when} 에서 마지막 조회 동안 base 가 움직여도 머지 직전에 알아채 다시 판정한다`, async (t) => {
      const c = setup(t)
      let moved = false
      const r = await watchedQueue(c, { "1": checked(), _behind: 0, ...OVERLAPS_AFTER_MOVE }, [...extra, ...ALWAYS], (method, args) => {
        if (moved || !isLastRead(method, args)) return
        moved = true
        mergeState(c, { _base_head: "moved", _behind: 1 })
      })
      assert.equal(r.code, 0, both(r))
      has(r.stdout, "1 머지 직전에 base(main) 가 움직였다")
      has(c.log(), 'pulls.merge 1 {"method":"merge","matchHead":"new"}')
      lacks(c.log(), '"matchHead":"abc"')
    })
  }

  test("base 가 머지 직전마다 움직이면 머지하지 않고 멈춘다", async (t) => {
    const c = setup(t)
    let moves = 0
    const r = await watchedQueue(c, { "1": checked(), _behind: 0 }, ALWAYS, (method, args) => {
      if (isLastRead(method, args)) mergeState(c, { _base_head: `base${++moves}` })
    })
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 다시 판정을 5번 했는데도 base(main) 가 계속 움직인다")
    lacks(c.log(), "pulls.merge")
  })
})

describe("merge_queue 여러 base", () => {
  const sweeps = (c: Ctx) => {
    const bases: string[] = []
    c.bins.python3 = (argv) => {
      bases.push(argv[argv.indexOf("--base") + 1])
      return result()
    }
    return bases
  }

  test("머지한 PR 의 base 마다 after-queue 와 정리를 돌리고, 머지하지 않은 PR 의 base 로는 돌지 않는다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    hook(c, "after-queue", recorder(seen))
    const bases = sweeps(c)
    const state = {
      "1": pr(),
      "2": pr({ headRefName: "b", baseRefName: "develop" }),
      "3": pr({ headRefName: "d" }),
      "4": pr({ headRefName: "e", baseRefName: "hotfix", statusCheckRollup: FAILED }),
    }
    const r = await c.runQueue(state, ["1", "2", "3", "4"])
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(
      inputs(seen).map((input) => [input.base, input.merged_prs, input.held_prs]),
      [
        ["main", [1, 3], [4]],
        ["develop", [2], [4]],
      ],
    )
    assert.deepEqual(bases, ["main", "develop"])
  })

  const byBase = (seen: string) => inputs(seen).map((input) => [input.base, input.merged_prs])

  test("쌓인 PR 을 차례로 머지하면 없어진 브랜치의 PR 도 마지막 base 에서 함께 넘긴다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    hook(c, "after-queue", recorder(seen))
    const bases = sweeps(c)
    const two = await c.runQueue({ "1": pr({ headRefName: "child", baseRefName: "feat" }), "2": pr() }, ["1", "2"])
    assert.equal(two.code, 0, both(two))
    assert.deepEqual(byBase(seen), [["main", [1, 2]]])
    assert.deepEqual(bases, ["main"])

    const state = {
      "3": pr({ headRefName: "top", baseRefName: "mid" }),
      "4": pr({ headRefName: "mid", baseRefName: "low" }),
      "5": pr({ headRefName: "low", baseRefName: "develop" }),
    }
    const three = await c.runQueue(state, ["3", "4", "5"])
    assert.equal(three.code, 0, both(three))
    assert.deepEqual(byBase(seen).slice(1), [["develop", [3, 4, 5]]])
    assert.deepEqual(bases, ["main", "develop"])
  })

  test("남은 after-queue 기록도 옮긴 base 로 적어 다음 큐가 한 번에 이어 한다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.jsonl")
    const file = join(realpathSync(c.tmp), ".orch", "state", "queue-turn", "after-queue.json")
    let left = ""
    hook(c, "after-queue", () => ({ code: 0 }))
    hook(c, "before-merge", (raw) => {
      if ((JSON.parse(raw).pr as Json).number === 3) left = readFileSync(file, "utf8")
      return { code: 0 }
    })
    await c.runQueue({ "1": pr({ headRefName: "child", baseRefName: "feat" }), "2": pr(), "3": pr({ headRefName: "d" }) }, ["1", "2", "3"])
    assert.deepEqual(
      (JSON.parse(left) as Json[]).map((one) => [one.pr, one.base]),
      [
        ["1", "main"],
        ["2", "main"],
      ],
    )
    writeFileSync(file, left)
    hook(c, "after-queue", recorder(seen))
    const next = await c.runQueue({ "4": pr({ headRefName: "e" }) }, ["4"])
    assert.equal(next.code, 0, both(next))
    assert.deepEqual(byBase(seen), [["main", [1, 2, 4]]])
  })

  test("GitHub 가 스스로 지워 큐의 삭제가 실패해도 없어진 브랜치의 PR 을 옮긴다", async (t) => {
    for (const [lsRemote, expected] of [
      [2, [["main", [1, 2]]]],
      [
        0,
        [
          ["feat", [1]],
          ["main", [2]],
        ],
      ],
    ] as const) {
      const c = setup(t)
      const seen = join(c.tmp, "after.jsonl")
      hook(c, "after-queue", recorder(seen))
      c.env.MERGE_QUEUE_FAKE_GIT = "0"
      c.bins.git = (argv, opts) => {
        if (argv.includes("--delete")) return { ...result(), code: 1 }
        if (argv.includes("--exit-code")) return { ...result(), code: lsRemote }
        return runBody(FAKE_GIT, argv, { env: opts.env })
      }
      const r = await c.runQueue({ "1": pr({ headRefName: "child", baseRefName: "feat" }), "2": pr() }, ["1", "2"])
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(byBase(seen), expected)
    }
  })

  test("지우지 않은 브랜치가 base 인 묶음은 그대로 돌린다", async (t) => {
    const c = setup(t)
    const bases = sweeps(c)
    const r = await c.runQueue({ "1": pr({ headRefName: "child", baseRefName: "feat" }), "2": pr() }, ["--keep-branch", "1", "2"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(bases, ["feat", "main"])
  })

  test("머지한 PR 이 없으면 보류한 PR 의 base 로 정리하지 않는다", async (t) => {
    const c = setup(t)
    const bases = sweeps(c)
    const r = await c.runQueue({ "1": pr({ statusCheckRollup: FAILED }) }, ["1"])
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(bases, [])
  })
})

describe("merge_queue 원격 브랜치 삭제", () => {
  test("머지한 HEAD 그대로일 때만 지우게 처음부터 --force-with-lease 를 붙인다", async (t) => {
    const c = setup(t)
    const r = await c.runQueue({ "1": pr() }, ["1"])
    assert.equal(r.code, 0, both(r))
    const pushes = c
      .log()
      .split("\n")
      .filter((line) => line.startsWith("git push "))
    assert.deepEqual(pushes, ["git push -q --force-with-lease=refs/heads/feat:abc origin --delete refs/heads/feat"])
  })

  test("정리 명령이 지키는 오래 쓰는 브랜치는 남긴다", async (t) => {
    for (const headRefName of ["develop", "staging", "release/1.0"]) {
      const c = setup(t)
      const r = await c.runQueue({ "1": pr({ headRefName }), _based: [MINE] }, ["1"])
      assert.equal(r.code, 0, both(r))
      lacks(c.log(), "--delete")
      lacks(c.log(), "pulls.editBase")
      has(r.stdout, `브랜치라 남긴다 ${headRefName}`)
    }
  })
})
