import assert from "node:assert/strict"
import { mkdirSync, appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { askRerun } from "../queue/finish-claim.ts"
import { statSync, unlinkSync, utimesSync } from "node:fs"
import { afterEach, beforeEach, type TestContext } from "node:test"
import { test as commandTest } from "../../../tests/helpers/command-test.ts"
import { withRepoPathGit } from "../../../tests/helpers/repo-path-test.ts"
import { throwOnGhRateLimit } from "../github/gh-call.ts"
import { routingRetry, routingRetryFile, saveRetry, type RoutingProof } from "../queue/routing-retry.ts"
import { saveText } from "../fs.ts"
import { budgetGh } from "../github/gh-budget.ts"
import { BATCH, closedPrs } from "./closed-prs.ts"
import { withGitHub } from "../github/port.ts"
import {
  MAX_MESSAGE_LIMIT,
  MESSAGE_LIMIT,
  accountsOf,
  continuedFrom,
  dispatchWindow,
  launchNote,
  liveEvents,
  dispatchesFor,
  moduleOf,
  recordRouting,
  FINISH_HOLD_MS,
  routingRecords,
  reviewCounts,
  reviewSources,
  segmentsOf,
  sizeBucket,
  storeFollowUps,
  sumTokens,
  sweepRouting,
  writeRoutingRecord,
} from "./routing-log.ts"
import { accountSwitches, recordAccountSwitch } from "./account-switches.ts"
import { markFinishStarted } from "../queue/finish-marks.ts"
import { claimFile, releaseClaim, takeClaim } from "../queue/pr-claim.ts"
import { currentRunner, withRun } from "../proc.ts"
import { recordLaunch } from "../launch/launched.ts"
import { specCounts } from "../launch/launch-history.ts"
import { fixture, launch, msg, PR } from "../../../tests/fixtures/routing-fakes.ts"

let f: ReturnType<typeof fixture>
beforeEach(() => {
  f = fixture()
  withRepoPathGit(() => f.history(launch()))
  f.config()
})
afterEach(() => f.close())

const test = (name: string, body: (context: TestContext) => unknown) => commandTest(name, (context) => withGitHub(f.github, () => body(context)))

test("필수 관측값과 PR 제목, 요청·effective·행을 보존하며 본문과 비용은 남기지 않는다", async () => {
  f.state.pr.title = "목록에 보일 PR 제목"
  f.state.inbox["run:run_a"] = [msg("ready", { body: `준비됨 #7, head ${"a".repeat(40)}` })]
  f.save()
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", primaryWorktreeId: "wt_a", totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.version, 1)
  assert.equal(row.outcome, "merged")
  assert.equal(row.repo, "test/repo")
  assert.equal(row.pr_title, "목록에 보일 PR 제목")
  assert.equal(row.closed_at, null)
  assert.equal(row.task_row, "impl-explore")
  assert.equal(row.dispatches[0].opened_pr, true)
  assert.equal(row.minutes_to_ready, 30)
  assert.equal(row.minutes_waiting_user, 0)
  assert.deepEqual(row.first_review, { P1: 0, P2: 1, P3: 2, P4: 0, P5: 0 })
  assert.equal(row.size_grade, "B")
  assert.equal(row.fix_commits_after_review, 1)
  assert.equal(row.ci_failures, 1)
  assert.deepEqual(row.tokens, { input: 60, output: 30, cache_read: 40, cache_write: 0 })
  const raw = readFileSync(join(f.dir, ".orch/state/routing-log.jsonl"), "utf8")
  for (const forbidden of ["준비됨", "PR 크기 등급", "지시서", "cost", "body"]) assert.ok(!raw.includes(forbidden), forbidden)
})

test("같은 결과는 수집도 반복하지 않고 closed 다음 merged는 한 줄을 바꾼다", async () => {
  Object.assign(f.state.pr, { state: "CLOSED", mergedAt: null, closedAt: PR.mergedAt })
  f.save()
  await recordRouting(f.dir, 7, "closed")
  const count = f.calls().length
  await recordRouting(f.dir, 7, "closed")
  assert.deepEqual(f.calls().slice(count), [["pulls.viewJson"]], "저장소를 확인한 뒤에는 수집을 반복하지 않는다")
  assert.equal(f.rows()[0].merged_at, null)
  Object.assign(f.state.pr, PR)
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows().length, 1)
  assert.equal(f.rows()[0].outcome, "merged")
  await recordRouting(f.dir, 7, "closed")
  assert.equal(f.rows()[0].outcome, "merged")
})

test("수집기 실패는 그 키만 null이고 리뷰와 CI를 보존한다", async () => {
  f.state.fail = "inbox"
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].questions, null)
  assert.equal(f.rows()[0].tokens, null)
  assert.equal(f.rows()[0].ci_failures, 1)
  assert.equal(f.rows()[0].first_review?.P2, 1)
  assert.equal(f.rows()[0].dispatches[0].opened_pr, true)
})

test("리뷰 조회 실패는 CI 수집을 막지 않는다", async () => {
  f.state.fail = "/comments"
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.first_review, null)
  assert.equal(row.fix_commits_after_review, null)
  assert.equal(row.ci_failures, 1)
})

test("routing 절이 없으면 리뷰와 크기는 null이다", async () => {
  writeFileSync(join(f.dir, ".orch/config.json"), "{}")
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].first_review, null)
  assert.equal(f.rows()[0].size_grade, null)
  assert.equal(f.rows()[0].review_rounds, null)
})

test("처리 로그 시각으로 질문과 답, 준비, CI 실행을 남기고 준비 뒤 질문까지 머지까지 대기에 넣는다", async () => {
  const question = msg("q1", { type: "question", created_at: "2026-11-06T01:05:00Z" })
  const late = msg("q2", { type: "question", created_at: "2026-11-06T01:40:00Z" })
  f.state.inbox["run:run_a"] = [question, msg("ready", { body: `준비됨 #7, head ${"a".repeat(40)}` }), late]
  f.state.inbox["dispatch:ctx_a"] = [
    msg("r1", { from_handle: "term_coordinator", to_handle: "dispatch:ctx_a", thread_id: "q1", created_at: "2026-11-06T01:15:00Z" }),
    msg("r2", { from_handle: "term_coordinator", to_handle: "dispatch:ctx_a", thread_id: "q2", created_at: "2026-11-06T01:45:00Z" }),
  ]
  f.state.runs = { head1: [{ id: 1, conclusion: "failure", created_at: "2026-11-06T01:11:00Z" }], head2: [{ id: 2, conclusion: "success", created_at: "2026-11-06T01:41:00Z" }] }
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.minutes_waiting_user, 10)
  assert.equal(row.minutes_waiting_user_to_end, 15)
  assert.equal(row.events?.ready_at, "2026-11-06T01:30:00Z")
  assert.deepEqual(row.events?.questions, [
    { at: "2026-11-06T01:05:00Z", answered_at: "2026-11-06T01:15:00Z" },
    { at: "2026-11-06T01:40:00Z", answered_at: "2026-11-06T01:45:00Z" },
  ])
  assert.ok(row.events?.ci?.length)
  assert.ok(row.events!.ci!.every((run, i, all) => i === 0 || Date.parse(all[i - 1].at) <= Date.parse(run.at)))
})

test("답이 없는 질문이 있으면 머지까지 대기는 null 이고 메일함을 못 읽으면 처리 로그 질문 묶음도 null 이다", async () => {
  f.state.inbox["run:run_a"] = [msg("ready", { body: `준비됨 #7, head ${"a".repeat(40)}` }), msg("q2", { type: "question", created_at: "2026-11-06T01:40:00Z" })]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].minutes_waiting_user, 0)
  assert.equal(f.rows()[0].minutes_waiting_user_to_end, null)
  assert.deepEqual(f.rows()[0].events?.questions, [{ at: "2026-11-06T01:40:00Z", answered_at: null }])
})

test("진행 중인 작업은 메일함에서 같은 꼴의 처리 로그를 읽고 실패하면 null 이다", () => {
  f.state.inbox["run:run_a"] = [msg("q1", { type: "question", created_at: "2026-11-06T01:05:00Z" }), msg("ready", { body: `준비됨 #9, head ${"a".repeat(40)}` })]
  f.save()
  const events = liveEvents([launch()], Date.parse("2026-11-06T02:00:00Z"))
  assert.equal(events?.ready_at, "2026-11-06T01:30:00Z")
  assert.deepEqual(events?.questions, [{ at: "2026-11-06T01:05:00Z", answered_at: null }])
  f.state.fail = "inbox"
  f.save()
  assert.equal(liveEvents([launch()], Date.parse("2026-11-06T02:00:00Z")), null)
})

test("브랜치 재사용과 종료 뒤 dispatch는 제외하고 PR 뒤 재시도는 포함한다", () => {
  const previous = { ...PR, number: 6, createdAt: "2026-11-05T00:00:00Z", mergedAt: "2026-11-06T00:59:00Z" }
  const rows = dispatchesFor(
    PR,
    [previous, PR],
    [
      launch({ dispatch: "old", at: "2026-11-05T00:00:00Z" }),
      launch(),
      launch({ dispatch: "fix", at: "2026-11-06T01:45:00Z", retry_of: "ctx_a" }),
      launch({ dispatch: "future", at: "2026-11-06T02:01:00Z" }),
    ],
  )
  assert.deepEqual(
    rows.map((row) => row.dispatch),
    ["ctx_a", "fix"],
  )
})

test("사람이 연 PR과 앞 PR만 만든 이력은 기록하지 않는다", async () => {
  f.state.pr.headRefName = "human"
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows(), [])
})

test("각 dispatch의 Run을 읽고 준비를 처음 알린 dispatch의 행을 쓴다", async () => {
  f.history(launch({ dispatch: "ctx_b", terminal: "term_b", run: "run_b", at: "2026-11-06T01:05:00Z", row: "hard-design", retry_of: "ctx_a" }))
  const question = msg("question", { type: "question", created_at: "2026-11-06T01:08:00Z", body: "PRIVATE" })
  const ready = msg("ready", { dispatch_id: "ctx_b", run_id: "run_b", from_handle: "term_b", body: `준비됨 #7, head ${"a".repeat(40)}` })
  f.state.inbox["run:run_a"] = [question]
  f.state.inbox["dispatch:ctx_a"] = [msg("reply", { from_handle: "term_coordinator", to_handle: "dispatch:ctx_a", thread_id: "question", created_at: "2026-11-06T01:18:00Z" })]
  f.state.inbox["run:run_b"] = [ready, msg("escalation", { type: "escalation", dispatch_id: "ctx_b", from_handle: "term_b", run_id: "run_b", created_at: "2026-11-06T01:35:00Z" })]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.questions, 1)
  assert.equal(row.escalations, 1)
  assert.equal(row.minutes_waiting_user, 10)
  assert.equal(row.coordinator_messages, 1)
  assert.equal(row.task_row, "hard-design")
  assert.equal(row.dispatches[1].opened_pr, true)
  assert.ok(!JSON.stringify(row).includes("PRIVATE"))
})

test("메시지 한도 안에 창 밖의 과거 시각이 있으면 그대로 쓴다", async () => {
  f.state.inbox["run:run_a"] = [
    msg("ready", { body: `준비됨 #7, head ${"a".repeat(40)}` }),
    ...Array.from({ length: MESSAGE_LIMIT - 1 }, (_, i) => msg(`old_${i}`, { created_at: "2026-11-05T00:00:00Z" })),
  ]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].questions, 0)
  assert.equal(f.rows()[0].minutes_to_ready, 30)
  const reads = f.calls().filter((args) => args.includes("run:run_a"))
  assert.equal(reads.length, 1)
})

test("창 안에서 메시지 한도에 닿으면 넓혀서 오래된 질문과 첫 준비까지 읽는다", async () => {
  f.state.inbox["run:run_a"] = [
    ...Array.from({ length: MESSAGE_LIMIT }, (_, i) => msg(`later_${i}`, { created_at: "2026-11-06T01:40:00Z" })),
    msg("question", { type: "question", created_at: "2026-11-06T01:10:00Z" }),
    msg("ready", { body: `준비됨 #7, head ${"a".repeat(40)}` }),
  ]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].questions, 1)
  assert.equal(f.rows()[0].minutes_to_ready, 30)
  const limits = f
    .calls()
    .filter((args) => args.includes("run:run_a"))
    .map((args) => Number(args[args.indexOf("--limit") + 1]))
  assert.deepEqual(limits, [MESSAGE_LIMIT, MESSAGE_LIMIT * 2])
})

test("사용량의 알려지지 않은 형식과 위치 혼합은 null이다", async () => {
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", primaryWorktreeId: "wt_a", hasMixedLocations: true, totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].tokens, null)
})

test("동시 저장은 다른 PR을 보존하고 잠금을 반납한다", async () => {
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  await Promise.all([writeRoutingRecord(f.dir, { ...row, pr: 8 }), writeRoutingRecord(f.dir, { ...row, pr: 9 })])
  assert.deepEqual(
    f
      .rows()
      .map((row) => row.pr)
      .sort(),
    [7, 8, 9],
  )
  assert.equal(existsSync(join(f.dir, ".orch/state/routing-log.lock")), false)
})

test("리뷰 표와 사용자 정규식은 P1부터 P5까지 읽는다", () => {
  assert.deepEqual(reviewCounts("counts: 1,2,3,4,5", "counts: (\\d+),(\\d+),(\\d+),(\\d+),(\\d+)"), { P1: 1, P2: 2, P3: 3, P4: 4, P5: 5 })
  assert.equal(reviewCounts("리뷰를 시작합니다"), null)
})

test("이전 CI head와 실패 뒤 성공한 재실행의 앞 시도도 센다", async () => {
  f.state.runs.head1 = [{ id: 1, conclusion: "failure" }]
  f.state.runs.head2 = [{ id: 2, conclusion: "success", run_attempt: 2 }]
  f.state.attempts["2/attempts/1"] = { conclusion: "failure" }
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].ci_failures, 2)
  assert.ok(f.calls().some((args) => args.some((arg) => arg.includes("branch=feat%2Fa") && arg.includes("created="))))
})

test("잘못된 크기 정규식은 첫 리뷰 집계를 지우지 않는다", async () => {
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ routing: { review_author: "review-bot", size_pattern: "[" } }))
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].first_review?.P2, 1)
  assert.equal(f.rows()[0].size_grade, null)
})

test("대기 구간은 합집합이고 문자열 payload 공지는 코디네이터 지시에서 뺀다", async () => {
  f.state.inbox["run:run_a"] = [
    msg("q1", { type: "question", created_at: "2026-11-06T01:05:00Z" }),
    msg("q2", { type: "question", created_at: "2026-11-06T01:06:00Z" }),
    msg("ready", { body: `준비됨 #7, head ${"b".repeat(40)}` }),
  ]
  f.state.inbox["dispatch:ctx_a"] = [
    msg("a1", { from_handle: "coordinator", to_handle: "dispatch:ctx_a", thread_id: "q1", created_at: "2026-11-06T01:08:00Z" }),
    msg("a2", { from_handle: "coordinator", to_handle: "dispatch:ctx_a", thread_id: "q2", created_at: "2026-11-06T01:10:00Z" }),
    msg("notice", { from_handle: "coordinator", to_handle: "@all" }),
    msg("notice2", { from_handle: "coordinator", to_handle: "dispatch:ctx_a", payload: JSON.stringify({ broadcast: true }) }),
  ]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].minutes_waiting_user, 5)
  assert.equal(f.rows()[0].coordinator_messages, 2)
})

test("Claude 사용량은 다음 dispatch 시작 전 세션만 합친다", async () => {
  // 현재 PR 종료 뒤 같은 워크트리에서 띄운 세션은 다른 PR의 것이다.
  f.history(launch({ dispatch: "ctx_claude", at: "2026-11-06T01:10:00Z", agent: "claude", effective: { agent: "claude" } }), launch({ dispatch: "ctx_next", at: "2026-11-06T02:01:00Z" }))
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", lastCwd: "/temp/worktree", totalInputTokens: 5, totalCachedInputTokens: 3, totalOutputTokens: 1 }])
  f.usage("claude", [
    { firstTimestamp: "2026-11-06T01:11:00Z", lastCwd: "/temp/worktree", totalInputTokens: 10, totalOutputTokens: 20, totalCacheReadTokens: 30, totalCacheWriteTokens: 40 },
    { firstTimestamp: "2026-11-06T02:02:00Z", lastCwd: "/temp/worktree", totalInputTokens: 1000, totalOutputTokens: 2000, totalCacheReadTokens: 3000, totalCacheWriteTokens: 4000 },
  ])
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows()[0].tokens, { input: 12, output: 21, cache_read: 33, cache_write: 40 })
})

test("커밋 조회 한도는 리뷰 뒤 커밋만 null로 두고 CI를 보존한다", async () => {
  f.state.commits = Array.from({ length: 250 }, (_, i) => ({ sha: String(i), commit: { committer: { date: "2026-11-06T01:40:00Z" } } }))
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].fix_commits_after_review, null)
  assert.equal(f.rows()[0].ci_failures, 1)
})

test("effective 응답에 추가 필드가 있어도 실행 설정만 기록한다", async () => {
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), JSON.stringify({ ...launch(), effective: { ...launch().effective, private_note: "PRIVATE" } }) + "\n")
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(Object.keys(f.rows()[0].dispatches[0].effective!).sort(), ["agent", "effort", "model"])
  assert.ok(!JSON.stringify(f.rows()).includes("PRIVATE"))
})

test("계열 이름으로 띄운 Claude 는 세션에서 읽은 모델 ID 로 기록해 보고서가 모델을 나눈다", async () => {
  const row = launch({
    agent: "claude",
    model: "claude-opus-5-6",
    effective: { agent: "claude", model: "opus", effort: "medium", modelId: "claude-opus-5-6", generation: { from: "claude-opus-5-5", to: "opus", reason: "계열 이름으로 최신" } },
  })
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), JSON.stringify(row) + "\n")
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].dispatches[0].effective!.model, "claude-opus-5-6")
})

test("조회 상한까지 창 안에서 가득 차면 값을 0으로 꾸미지 않는다", async () => {
  f.state.inbox["run:run_a"] = Array.from({ length: MAX_MESSAGE_LIMIT }, (_, i) => msg(String(i)))
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].questions, null)
  assert.equal(f.rows()[0].minutes_to_ready, null)
})

test("push에 밀려 취소되거나 stale인 실행은 CI 실패에서 뺀다", async () => {
  f.state.runs.head1 = ["failure", "timed_out", "startup_failure", "cancelled", "stale", "action_required", "success"].map((conclusion, i) => ({ id: i + 10, conclusion }))
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].ci_failures, 3)
})

test("읽기 보고서는 손상 줄을 건너뛰고 쓰기는 경로와 줄 번호로 실패하며 원본을 보존한다", async () => {
  await recordRouting(f.dir, 7, "merged")
  const file = join(f.dir, ".orch/state/routing-log.jsonl")
  const row = f.rows()[0]
  const original = "\n{PRIVATE broken\n" + JSON.stringify(row) + "\n"
  writeFileSync(file, original)
  const warnings: string[] = []
  assert.equal(routingRecords(f.dir, (e) => warnings.push(e.message)).length, 1)
  assert.deepEqual(warnings, [`${file}:2: routing 기록 형식 오류`])
  await assert.rejects(writeRoutingRecord(f.dir, { ...row, pr: 8 }), { message: `${file}:2: routing 기록 형식 오류` })
  assert.equal(readFileSync(file, "utf8"), original)
})

const assistant = (id: string, at: string, usage: Record<string, number>) => ({ type: "assistant", timestamp: at, message: { id, usage } })

const codexRows = (cwd: string, start: string, total: Record<string, number>) => [
  { type: "session_meta", payload: { cwd, timestamp: start } },
  { type: "event_msg", timestamp: "2026-11-06T01:10:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } } } },
  { type: "event_msg", timestamp: "2026-11-06T01:50:00Z", payload: { type: "token_count", info: { total_token_usage: total } } },
]

test("Claude 세션 기록의 usage 를 기간 안에서 message.id 별로 한 번만 센다", async () => {
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), "")
  f.history(launch({ agent: "claude", effective: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium" } }))
  const u = { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }
  f.claudeSession("/temp/worktree", [
    assistant("m1", "2026-11-06T01:05:00Z", u),
    assistant("m1", "2026-11-06T01:05:01Z", u),
    assistant("m2", "2026-11-06T01:20:00Z", u),
    assistant("before", "2026-11-06T00:30:00Z", u),
    assistant("after", "2026-11-06T03:00:00Z", u),
  ])
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.deepEqual(row.tokens, { input: 4, output: 20, cache_read: 200, cache_write: 10 })
  assert.equal(row.tokens_source, "session")
})

test("dispatch 마다 읽은 토큰과 판독 버전을 남기고 하나라도 못 읽으면 PR 합만 비운다", async () => {
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), "")
  f.history(
    launch({ agent: "claude", effective: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium" } }),
    launch({ dispatch: "ctx_b", at: "2026-11-06T01:30:00Z", agent: "codex", effective: { agent: "codex", model: "gpt-6.2-sol", effort: "medium" } }),
  )
  const u = { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }
  f.claudeSession("/temp/worktree", [assistant("m1", "2026-11-06T01:05:00Z", u)])
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.tokens_reader, 2)
  assert.deepEqual(
    row.dispatches.map((d) => [d.dispatch, d.tokens, d.tokens_source]),
    [
      ["ctx_a", { input: 2, output: 10, cache_read: 100, cache_write: 5 }, "session"],
      ["ctx_b", null, null],
    ],
  )
  assert.equal(row.tokens, null)
  assert.equal(row.tokens_source, "unavailable")
})

test("dispatch 기간을 한도 초기화와 계정 바뀐 시각에서 나눠 조각마다 토큰을 남기고 계정을 옮긴다", async () => {
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), "")
  f.history(launch({ agent: "claude", account: "acct-a", effective: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium" } }))
  writeFileSync(
    join(f.dir, ".orch/state/limit-cycles.json"),
    JSON.stringify({
      k: {
        provider: "claude",
        account: "acct-a",
        limit: "주간",
        label: "주간",
        max_used: 10,
        first_at: "2026-11-06T00:00:00.000Z",
        last_at: "2026-11-06T00:00:00.000Z",
        resets_at: "2026-11-06T01:15:00.000Z",
      },
    }),
  )
  writeFileSync(
    join(f.dir, ".orch/state/account-switches.jsonl"),
    JSON.stringify({ at: "2026-11-06T01:30:00.000Z", dispatch: "ctx_new", from: "ctx_a", worktree: "/temp/worktree", account: "acct-b" }) + "\n",
  )
  const u = { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  f.claudeSession("/temp/worktree", [assistant("m1", "2026-11-06T01:05:00Z", u), assistant("m2", "2026-11-06T01:20:00Z", u), assistant("m3", "2026-11-06T01:40:00Z", u)])
  await recordRouting(f.dir, 7, "merged")
  const d = f.rows()[0].dispatches[0]
  assert.equal(d.account, "acct-a")
  assert.deepEqual(d.accounts, [{ at: "2026-11-06T01:30:00.000Z", account: "acct-b" }])
  assert.deepEqual(
    d.segments?.map((x) => [x.until, x.tokens?.input]),
    [
      ["2026-11-06T01:15:00.000Z", 1],
      ["2026-11-06T01:30:00.000Z", 1],
      [d.segments!.at(-1)!.until, 1],
    ],
  )
})

test("Codex 세션 기록의 마지막 누적값을 읽고 입력에서 캐시 읽기를 뺀다", async () => {
  f.codexSession("2026/11/06", codexRows("/temp/worktree", "2026-11-06T01:01:00Z", { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 50 }))
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows()[0].tokens, { input: 100, output: 50, cache_read: 900, cache_write: 0 })
  assert.equal(f.rows()[0].tokens_source, "session")
})

test("다른 워크트리이거나 기간 밖인 Codex 세션은 세지 않고 이유를 unavailable 로 남긴다", async () => {
  f.codexSession("2026/11/06", codexRows("/elsewhere", "2026-11-06T01:01:00Z", { input_tokens: 9, cached_input_tokens: 0, output_tokens: 9 }))
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].tokens, null)
  assert.equal(f.rows()[0].tokens_source, "unavailable")
})

test("세션 기록이 없고 Orca 사용량 파일이 dispatch 시작보다 오래됐으면 stale 로 남긴다", async () => {
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", primaryWorktreeId: "wt_a", totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  const old = new Date("2026-11-05T00:00:00Z")
  utimesSync(join(f.dir, "usage", "orca-codex-usage.json"), old, old)
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].tokens, null)
  assert.equal(f.rows()[0].tokens_source, "stale")
})

test("세션 기록이 없으면 갱신된 Orca 사용량 파일을 쓴다", async () => {
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", primaryWorktreeId: "wt_a", totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].tokens_source, "orca-usage")
  assert.deepEqual(f.rows()[0].tokens, { input: 60, output: 30, cache_read: 40, cache_write: 0 })
})

test("실행 이력보다 먼저 시작한 Codex 세션도 센다", async () => {
  f.codexSession("2026/11/06", codexRows("/temp/worktree", "2026-11-06T00:58:00Z", { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 }))
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows()[0].tokens, { input: 10, output: 5, cache_read: 0, cache_write: 0 })
})

test("Codex 세션의 종료 시각 뒤 누적값은 세지 않는다", async () => {
  const rows = codexRows("/temp/worktree", "2026-11-06T01:01:00Z", { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 })
  rows.push({ type: "event_msg", timestamp: "2026-11-06T05:00:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 999, cached_input_tokens: 0, output_tokens: 999 } } } })
  f.codexSession("2026/11/06", rows)
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows()[0].tokens, { input: 10, output: 5, cache_read: 0, cache_write: 0 })
})

test("Codex 봇의 첫 리뷰 인라인 배지를 출처와 함께 남기고 리뷰 뒤 커밋을 그 시각으로 센다", async () => {
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ routing: { review_sources: [{ author: "codex[bot]", kind: "badges" }] } }))
  f.state.comments = []
  f.state.reviews = [
    { id: 11, user: { login: "codex[bot]" }, body: "review", submitted_at: "2026-11-06T01:15:00Z" },
    { id: 12, user: { login: "codex[bot]" }, body: "later", submitted_at: "2026-11-06T01:50:00Z" },
  ]
  f.state.inline = [
    { pull_request_review_id: 11, user: { login: "codex[bot]" }, body: "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange)</sub></sub>** a" },
    { pull_request_review_id: 11, user: { login: "codex[bot]" }, body: "![P2 Badge](x) b" },
    { pull_request_review_id: 11, user: { login: "codex[bot]" }, body: "![P2 Badge](x) c" },
    { pull_request_review_id: 12, user: { login: "codex[bot]" }, body: "![P0 Badge](x) later" },
    { pull_request_review_id: 11, user: { login: "someone" }, body: "![P0 Badge](x) other" },
  ]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.deepEqual(row.first_review, { P0: 0, P1: 1, P2: 2, P3: 0 })
  assert.equal(row.first_review_source, "codex[bot]")
  assert.equal(row.first_review_at, "2026-11-06T01:15:00Z")
  assert.equal(row.fix_commits_after_review, 1)
  assert.equal(row.size_grade, null)
})

test("리뷰 출처가 여럿이면 출처마다 남기고 가장 이른 것을 첫 리뷰로 쓰며 「문제 없음」 댓글은 0 이다", async () => {
  writeFileSync(
    join(f.dir, ".orch/config.json"),
    JSON.stringify({ routing: { review_author: "review-bot", size_pattern: "PR 크기 등급: \\**([A-D])", review_sources: [{ author: "codex[bot]", kind: "badges" }] } }),
  )
  f.state.comments.push({ user: { login: "codex[bot]" }, body: "Codex Review: Didn't find any major issues.", created_at: "2026-11-06T01:12:00Z" })
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.deepEqual(
    row.first_reviews?.map((r) => r.source),
    ["codex[bot]", "review-bot"],
  )
  assert.deepEqual(row.first_review, { P0: 0, P1: 0, P2: 0, P3: 0 })
  assert.equal(row.first_review_source, "codex[bot]")
  assert.equal(row.size_grade, "B")
  assert.throws(() => reviewSources({ review_sources: [{ kind: "badges" }] }))
  assert.throws(() => reviewSources({ review_sources: {} }))
})

test("같은 커밋에 두 번 받은 리뷰도 각각 한 회차로 세고 모든 출처를 합친다", async () => {
  writeFileSync(
    join(f.dir, ".orch/config.json"),
    JSON.stringify({ routing: { review_author: "review-bot", size_pattern: "PR 크기 등급: \\**([A-D])", review_sources: [{ author: "codex[bot]", kind: "badges" }] } }),
  )
  f.state.reviews = [
    { id: 11, user: { login: "codex[bot]" }, body: "review", submitted_at: "2026-11-06T01:15:00Z", commit_id: "head1" },
    { id: 12, user: { login: "codex[bot]" }, body: "again", submitted_at: "2026-11-06T01:16:00Z", commit_id: "head1" },
  ]
  f.state.comments.push(
    { user: { login: "review-bot" }, body: "| P1 | P2 | P3 | P4 | P5 |\n| --- | --- | --- | --- | --- |\n| 0 | 0 | 0 | 0 | 0 |", created_at: "2026-11-06T01:45:00Z" },
    { user: { login: "review-bot" }, body: "표 없는 답글", created_at: "2026-11-06T01:46:00Z" },
  )
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.review_rounds, 4)
  assert.deepEqual(row.reviews, [
    { source: "codex[bot]", at: "2026-11-06T01:15:00Z", commit: "head1" },
    { source: "codex[bot]", at: "2026-11-06T01:16:00Z", commit: "head1" },
    { source: "review-bot", at: "2026-11-06T01:20:00Z", commit: null },
    { source: "review-bot", at: "2026-11-06T01:45:00Z", commit: null },
  ])
  assert.deepEqual(row.first_review, { P0: 0, P1: 0, P2: 0, P3: 0 })
})

test("리뷰 조회에 실패하거나 출처 설정이 없으면 리뷰 회차는 0 이 아니라 null 이다", async () => {
  f.state.fail = "/reviews"
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].review_rounds, null)
  assert.equal(f.rows()[0].reviews, null)
})

test("리뷰 봇과 무관하게 바뀐 줄, 파일, 모듈 수와 크기 구간을 남긴다", async () => {
  writeFileSync(join(f.dir, ".orch/config.json"), "{}")
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows()[0].size, { lines: 130, files: 3, modules: 2, bucket: "small" })
  assert.equal(moduleOf("skills/orch/scripts/lib/a.ts"), "skills/orch/scripts/lib")
  assert.equal(moduleOf("skills/orch/SKILL.md"), "skills/orch")
  assert.equal(moduleOf("docs/a/b.md"), "docs/a")
  assert.equal(moduleOf("README.md"), ".")
  assert.equal(sizeBucket(68, 3, 1), "small")
  assert.equal(sizeBucket(194, 9, 4), "medium")
  assert.equal(sizeBucket(652, 24, 8), "large")
})

test("되돌림으로 이어 맡은 dispatch 가 준비를 알려도 PR 은 첫 dispatch 의 것이고 되돌림과 멈춤 수를 남긴다", async () => {
  f.history(
    launch({
      dispatch: "ctx_b",
      terminal: "term_b",
      run: "run_a",
      at: "2026-11-06T01:40:00Z",
      row: "small-fix",
      retry_of: "ctx_a",
      origin: "returned",
      agent: "claude",
      model: "claude-opus-5-5",
      effective: { agent: "claude", model: "claude-opus-5-5", effort: "medium" },
    }),
  )
  f.state.inbox["run:run_a"] = [
    msg("ready", { dispatch_id: "ctx_b", from_handle: "term_b", created_at: "2026-11-06T01:45:00Z", body: `준비됨 #7, head ${"a".repeat(40)}` }),
    msg("msg_stop_1", { type: "escalation", subject: "Worker stopped without reporting", payload: { dispatchId: "ctx_a", stopReason: "finished" }, created_at: "2026-11-06T01:20:00Z" }),
  ]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.dispatches.find((d) => d.opened_pr)?.dispatch, "ctx_a")
  assert.equal(row.task_row, "impl-explore")
  assert.equal(row.returned, 1)
  assert.equal(row.stopped, 1)
  assert.equal(row.escalations, 0)
  assert.equal(row.dispatches[1].origin, "returned")
  const chain = [
    { dispatch: "a", retry_of: null },
    { dispatch: "b", retry_of: "a", origin: "stopped" },
    { dispatch: "c", retry_of: "b", origin: "returned" },
  ]
  assert.equal(continuedFrom(chain, chain[2]).dispatch, "a")
  assert.equal(continuedFrom(chain, { dispatch: "d", retry_of: "a" }).dispatch, "d")
})

test("지시서의 할 일 번호와 가리키는 파일을 센다", () => {
  const text =
    "# 일\n`skills/a.ts` 와 `gpt-6.2-sol`\n\n## 할 일\n\n1. `docs/b.md:12` 를 본다\n   1. 안쪽\n2. `https://x.y/z` 와 `.orch/config.json`\n3. `orch routing report` 를 돈다\n\n## 끝\n4. 밖\n"
  assert.deepEqual(specCounts(text), { spec_todos: 3, spec_files: 3 })
  assert.equal(specCounts("할 일 없음").spec_todos, null)
})

test("띄우기 이력의 이유와 그때의 1등을 dispatch 마다 옮기고 이력에 없으면 null 로 둔다", async () => {
  const top = { agent: "codex", model: "gpt-6.2-sol", effort: "low" }
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), JSON.stringify({ ...launch(), reason: "CI 리뷰가 Claude 다", recommended: top }) + "\n")
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].dispatches[0].reason, "CI 리뷰가 Claude 다")
  assert.deepEqual(f.rows()[0].dispatches[0].recommended, top)
})

test("이유와 1등이 없는 옛 이력은 두 칸을 null 로 남긴다", async () => {
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].dispatches[0].reason, null)
  assert.equal(f.rows()[0].dispatches[0].recommended, null)
})

test("도전자 실행에서 실제 모델을 확인하지 못하면 종료 기록이 요청 모델로 비용을 귀속하지 않는다", async () => {
  const requested = { agent: "codex", model: "gpt-6.3-astra", effort: "medium" }
  const dispatch = launch({ ...requested, effective: { requested, model_unverified: true, selection_changes: ["explicit_selection"] } })
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), JSON.stringify(dispatch) + "\n")
  await recordRouting(f.dir, 7, "merged")
  const [record] = f.rows()
  assert.equal(record.dispatches[0].model, null)
  assert.equal(record.dispatches[0].effective?.model, null)
  assert.deepEqual(record.dispatches[0].selection_changes, ["explicit_selection"])
  assert.equal(record.allocation, undefined)
})

test("최초 실행 당시의 집계만 쓰고 결과 PR 크기를 따로 보존한다", async () => {
  f.history(
    launch({
      dispatch: "ctx_open",
      at: "2026-11-06T01:02:00Z",
      task: "task_open",
      first_input: {
        dispatch: "ctx_open",
        source: "counts",
        version: 1,
        plan_linked: true,
        owned_rule: "declared-files",
        todo_count: 4,
        owned_file_count: 2,
        planned_file_count: 9,
      },
    }),
  )
  f.state.inbox["run:run_a"] = [msg("ready", { dispatch_id: "ctx_open", body: `준비됨 #7, head ${"a".repeat(40)}` })]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.input_size?.bucket, "medium")
  assert.equal(row.input_size?.planned_file_count, 9)
  assert.equal(row.size?.files, 3)
  assert.equal(row.redispatched, false)
})

test("같은 브랜치에 겹친 작업이 있어도 묶인 재시도와 원 질문만 센다", async () => {
  f.history(launch({ dispatch: "ctx_retry", retry_of: "ctx_a", at: "2026-11-06T01:08:00Z" }), launch({ dispatch: "ctx_other", task: "task_other", at: "2026-11-06T01:09:00Z" }))
  const q = msg("q", { type: "question", thread_id: "q", created_at: "2026-11-06T01:06:00Z" })
  f.state.inbox["run:run_a"] = [
    q,
    msg("q-reply", { type: "question", thread_id: "q", dispatch_id: "ctx_retry" }),
    msg("ignored", { type: "question", dispatch_id: "ctx_other" }),
    msg("escalation", { type: "escalation" }),
    msg("ready", { body: `준비됨 #7, head ${"a".repeat(40)}`, dispatch_id: "ctx_retry" }),
  ]
  f.state.inbox["dispatch:ctx_a"] = [q]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.redispatched, true)
  assert.equal(row.human_questions, 1)
  assert.equal(row.input_size?.reason, "initial_version_missing")
})

test("완전한 CI 조회의 빈 목록은 0이고 일부만 조회되면 미기록으로 남긴다", async () => {
  f.state.runs.head1 = []
  f.state.runs.head2 = []
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].ci_failures, 0)
  rmRecord()
  f.state.runCount = 1
  f.save()
  await recordRouting(f.dir, 7, "merged")
  assert.equal(f.rows()[0].ci_failures, null)

  function rmRecord() {
    writeFileSync(join(f.dir, ".orch/state/routing-log.jsonl"), "")
  }
})

test("리뷰마다 실제 실행 모델과 출처의 제공자가 같은지, 다른지, 미상인지 남긴다", async () => {
  const entry = f.state.comments[0]
  f.state.comments = ["codex-review", "claude-review", "legacy-review"].map((login) => ({ ...entry, user: { login } }))
  writeFileSync(
    join(f.dir, ".orch/config.json"),
    JSON.stringify({ routing: { review_sources: [{ author: "codex-review", provider: "codex" }, { author: "claude-review", provider: "claude" }, { author: "legacy-review" }] } }),
  )
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.deepEqual(
    row.review_observations?.map((review) => [review.source, review.relation, review.counts.P2]),
    [
      ["codex-review", "same", 1],
      ["claude-review", "different", 1],
      ["legacy-review", "unknown", 1],
    ],
  )
})

test("실행 시작 뒤 영구 이력 저장 전에 들어온 원 질문과 CI도 관측한다", async () => {
  const at = "2026-11-06T00:58:00.000Z"
  writeFileSync(
    join(f.dir, ".orch/state/work-assignments.json"),
    JSON.stringify([
      {
        work_id: "known-assignment",
        first_requested_at: at,
        first_started_at: at,
        first_dispatch: "ctx_a",
        tasks: ["task_a"],
        dispatches: ["ctx_a"],
        input_size: { version: 1, todo_count: 1, owned_file_count: 1, planned_file_count: null, bucket: "small", sources: { plan_linked: false } },
      },
    ]),
  )
  f.state.inbox["run:run_a"] = [msg("early-question", { type: "question", created_at: "2026-11-06T00:59:00Z" })]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.equal(row.human_questions, 1)
  assert.equal(row.work_id, "known-assignment")
  assert.equal(row.input_size?.bucket, "small")
  assert.ok(f.calls().some((call) => call[1]?.includes(encodeURIComponent(at))))
})

const claudeLaunch = (extra: Parameters<typeof launch>[0] = {}) =>
  launch({ agent: "claude", model: "claude-sonnet-5-5", effective: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium" }, ...extra })

const usage = (n: number) => ({ input_tokens: n, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })

test("다른 에이전트가 넘겨받으면 앞 실행의 마지막 5분 토큰도 세고 같은 에이전트면 다음 세션 몫으로 남긴다", async () => {
  for (const [agent, at, expected] of [
    ["codex", "2026-11-06T01:30:00Z", 2100],
    ["codex", "2026-11-06T01:04:00Z", 100],
    ["claude", "2026-11-06T01:30:00Z", 100],
  ] as const) {
    writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), "")
    writeFileSync(join(f.dir, ".orch/state/routing-log.jsonl"), "")
    const next = { dispatch: "ctx_b", terminal: "term_b", at, retry_of: "ctx_a" }
    withRepoPathGit(() => f.history(claudeLaunch(), agent === "claude" ? claudeLaunch(next) : launch(next)))
    f.claudeSession("/temp/worktree", [assistant("m1", "2026-11-06T01:03:00Z", usage(100)), assistant("m2", "2026-11-06T01:26:00Z", usage(1000)), assistant("m3", "2026-11-06T01:29:00Z", usage(1000))])
    await recordRouting(f.dir, 7, "merged")
    assert.equal(f.rows()[0].dispatches[0].tokens?.input, expected, `${agent} ${at}`)
  }
})

// orch worker resume 이 남기는 기록. 새 dispatch 는 띄우기 이력에 없고 launched-workers 의 resumed 로만 이어진다
const resume = (dispatch: string, from: string, terminal: string, at: string) =>
  withRepoPathGit(() => recordLaunch(f.dir, { dispatch, task: "task_a", terminal, worktree: "/temp/worktree", run: "run_a", spec: null, branch: "feat/a", resumed: { from, session: "s", at } }))

test("이어 띄운 dispatch 의 질문, 멈춤, 지시, 준비 보고도 원래 dispatch 의 것으로 센다", async () => {
  resume("ctx_new", "ctx_a", "term_new", "2026-11-06T01:15:00.000Z")
  resume("ctx_newer", "ctx_new", "term_newer", "2026-11-06T01:32:00.000Z")
  writeFileSync(
    join(f.dir, ".orch/state/work-assignments.json"),
    JSON.stringify([
      {
        work_id: "w1",
        first_requested_at: "2026-11-06T01:00:00.000Z",
        first_started_at: "2026-11-06T01:00:00.000Z",
        first_dispatch: "ctx_a",
        tasks: ["task_a"],
        dispatches: ["ctx_a"],
        input_size: { version: 1, todo_count: 1, owned_file_count: 1, planned_file_count: null, bucket: "small", sources: { plan_linked: false } },
      },
    ]),
  )
  const sent = (dispatch: string, terminal: string) => ({ dispatch_id: dispatch, from_handle: terminal })
  const reply = { type: "status", from_handle: "run:run_a", dispatch_id: null }
  f.state.inbox["run:run_a"] = [
    msg("q0", { type: "question", created_at: "2026-11-06T01:10:00Z" }),
    // 옛 터미널이 물은 질문에 이어 띄운 터미널로 답했다
    msg("r0", { ...reply, thread_id: "q0", to_handle: "term_new", created_at: "2026-11-06T01:16:00Z" }),
    msg("q1", { type: "question", created_at: "2026-11-06T01:20:00Z", ...sent("ctx_new", "term_new") }),
    msg("r1", { ...reply, thread_id: "q1", to_handle: "term_new", created_at: "2026-11-06T01:30:00Z" }),
    msg("e1", { type: "escalation", created_at: "2026-11-06T01:35:00Z", ...sent("ctx_newer", "term_newer") }),
    msg("msg_stop_1", { type: "escalation", created_at: "2026-11-06T01:37:00Z", from_handle: "orca", dispatch_id: null, payload: { dispatchId: "ctx_new", stopReason: "finished" } }),
    msg("ready", { created_at: "2026-11-06T01:40:00Z", body: `준비됨 #7, head ${"a".repeat(40)}`, ...sent("ctx_newer", "term_newer") }),
  ]
  // 이어 띄운 dispatch 의 메일함에만 있는 지시
  f.state.inbox["dispatch:ctx_newer"] = [msg("r2", { ...reply, thread_id: "e1", to_handle: "dispatch:ctx_newer", created_at: "2026-11-06T01:36:00Z" })]
  f.save()
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  assert.deepEqual(
    [row.questions, row.human_questions, row.escalations, row.stopped, row.coordinator_messages, row.minutes_to_ready, row.minutes_waiting_user, row.minutes_waiting_user_to_end],
    [2, 2, 1, 1, 3, 40, 17, 17],
  )
  assert.deepEqual(
    row.dispatches.map((d) => [d.dispatch, d.opened_pr]),
    [["ctx_a", true]],
  )
  const events = liveEvents([launch()], Date.parse("2026-11-06T02:00:00Z"), f.dir)
  assert.equal(events?.ready_at, "2026-11-06T01:40:00Z")
  assert.equal(events?.questions?.length, 3)
})

test("닫힘으로 적은 PR 이 다시 열려 머지되면 훑기가 머지로 바꾼다", async (t) => {
  let now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  Object.assign(f.state.pr, { state: "CLOSED", mergedAt: null, closedAt: PR.mergedAt })
  f.save()
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => row.outcome),
    ["closed"],
  )
  Object.assign(f.state.pr, { ...PR, mergedAt: "2026-11-06T05:00:00Z" })
  f.save()
  now += 3 * 86400_000
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.outcome]),
    [[7, "merged"]],
  )
})

test("띄운 지 30일이 지나 끝난 PR 도 훑기가 남긴다", async (t) => {
  const ended = Date.parse("2026-12-20T02:00:00Z")
  const now = ended + 3600_000
  t.mock.method(Date, "now", () => now)
  Object.assign(f.state.pr, { mergedAt: new Date(ended).toISOString() })
  f.save()
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.outcome]),
    [[7, "merged"]],
  )
})

test("띄운 지도 끝난 지도 30일이 지난 PR 은 수집하지 않고 목록은 하루에 한 번만 읽는다", async (t) => {
  let now = Date.parse(PR.mergedAt) + 31 * 86400_000
  t.mock.method(Date, "now", () => now)
  // 실행 뒤 끝난 PR 이 없는 브랜치도 오래된 실행이면 30분이 아니라 하루 동안 기억한다
  f.history(launch({ dispatch: "ctx_quiet", branch: "feat/quiet" }))
  const lists = () => f.calls().filter(([method]) => method === "pulls.closedByHeads").length
  await sweepRouting(f.dir, now)
  assert.equal(lists(), 1)
  now += 3600_000
  await sweepRouting(f.dir, now)
  assert.equal(lists(), 1)
  now += 86400_000
  await sweepRouting(f.dir, now)
  assert.equal(lists(), 2)
  assert.deepEqual(f.rows(), [])
  assert.ok(!f.calls().some(([method]) => method === "pulls.viewJson"))
})

test("오래된 브랜치가 많아도 첫 훑기는 100개씩 묶어 읽고 한도에 걸리면 첫 묶음에서 멈춘다", async (t) => {
  const now = Date.parse(PR.mergedAt) + 31 * 86400_000
  t.mock.method(Date, "now", () => now)
  // 앞의 feat/a 와 더해 250개다
  f.history(...Array.from({ length: 249 }, (_, i) => launch({ dispatch: `ctx_old_${i}`, branch: `feat/old-${i}` })))
  const methods = () => f.calls().map(([method]) => method)
  f.github.failNext("pulls.closedByHeads", { kind: "rateLimit" })
  await sweepRouting(f.dir, now)
  assert.deepEqual(methods(), ["repos.info", "pulls.closedByHeads"])
  await sweepRouting(f.dir, now)
  assert.deepEqual(methods().slice(2), ["repos.info", ...Array(3).fill("pulls.closedByHeads")])
})

// 한 훑기가 기록할 PR 두 개. 브랜치마다 하나다
function twoPrs(): void {
  f.config()
  f.history(launch({ dispatch: "ctx_b", branch: "feat/b", at: "2026-11-06T01:05:00Z" }))
  f.state.siblings = [{ ...PR, number: 8, headRefName: "feat/b", url: "https://github.com/test/repo/pull/8" }]
  f.save()
}

for (const part of ["issues/7/comments", "pulls/7/files", "pulls/7/commits", "actions/runs"]) {
  test(`훑기가 ${part} 를 읽다 GitHub 한도에 걸리면 줄을 적지 않고 멈추고, 다음 훑기가 이어 모은다`, async (t) => {
    const now = Date.parse("2026-11-06T03:00:00Z")
    t.mock.method(Date, "now", () => now)
    twoPrs()
    let limited = true
    f.github.onEveryCall((method, args) => {
      if (!limited || method !== "repos.rest" || !String(args[1]).includes(part)) return
      limited = false
      f.github.failNext("repos.rest", { kind: "rateLimit" })
    })
    const lines: string[] = []
    const write = t.mock.method(process.stderr, "write", (line: string) => lines.push(line) > 0)
    await sweepRouting(f.dir, now)
    assert.equal(limited, false)
    assert.deepEqual(f.rows(), [])
    assert.ok(!f.calls().some(([, endpoint]) => /(?:pulls|issues)\/8\b/.test(endpoint ?? "")), "다음 PR 은 묻지 않는다")
    assert.equal(f.calls().filter(([method]) => method === "pulls.viewJson").length, 1)
    assert.deepEqual(lines, ["ROUTING-LOG-FAIL sweep GitHub API 한도에 걸려 훑기를 멈췄다. 남은 브랜치 2개는 다음 훑기에서 읽는다\n"])
    await sweepRouting(f.dir, now)
    write.mock.restore()
    assert.deepEqual(
      f.rows().map((row) => [row.pr, row.size?.lines, row.first_review_source]),
      [
        [7, 130, "review-bot"],
        [8, 130, "review-bot"],
      ],
    )
  })
}

test("훑기가 권한 없음처럼 한도가 아닌 실패를 만나면 그 칸만 비우고 다음 PR 까지 기록한다", async (t) => {
  const now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  twoPrs()
  f.github.onEveryCall((method, args) => {
    if (method === "repos.rest" && String(args[1]).includes("pulls/7/files")) f.github.failNext(method, { kind: "exit", stderr: "gh: Resource not accessible by integration (HTTP 403)" })
  })
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.size?.lines ?? null]),
    [
      [7, null],
      [8, 130],
    ],
  )
})

// part 가 든 REST 조회를 한 번 실패시킨다
function failOnce(part: string, failure: Parameters<typeof f.github.failNext>[1]): void {
  let left = true
  f.github.onEveryCall((method, args) => {
    if (!left || method !== "repos.rest" || !String(args[1]).includes(part)) return
    left = false
    f.github.failNext("repos.rest", failure)
  })
}

// 마무리 시작 표시의 시각을 정해 남긴다
function finishStartedAt(at: number): void {
  markFinishStarted(f.dir, 7)
  utimesSync(join(f.dir, ".orch/state/finish-started/7"), new Date(at), new Date(at))
}

for (const part of ["issues/7/comments", "pulls/7/files", "pulls/7/commits", "actions/runs"]) {
  test(`머지 뒤 마무리가 ${part} 를 읽다 한도에 걸리면 줄을 적지 않고, 마무리가 놓은 뒤의 정리가 빈 칸 없이 적는다`, async (t) => {
    const started = Date.parse(PR.mergedAt) + 60_000
    finishStartedAt(started)
    failOnce(part, { kind: "rateLimit" })
    const lines: string[] = []
    const write = t.mock.method(process.stderr, "write", (line: string) => lines.push(line) > 0)
    await recordRouting(f.dir, 7, "merged")
    write.mock.restore()
    assert.deepEqual(f.rows(), [])
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^ROUTING-LOG-FAIL 7 GitHub API 한도에 걸려 적지 않았다/)
    await sweepRouting(f.dir, started + FINISH_HOLD_MS - 1)
    assert.deepEqual(f.rows(), [], "마무리가 아직 적을 수 있는 동안에는 정리가 적지 않는다")
    await sweepRouting(f.dir, started + FINISH_HOLD_MS)
    assert.deepEqual(
      f.rows().map((row) => [row.pr, row.outcome, row.size?.lines, row.first_review_source, row.fix_commits_after_review, row.ci_failures]),
      [[7, "merged", 130, "review-bot", 1, 1]],
    )
  })
}

test("한 시간이 지나도 마무리가 실행권을 쥐고 있으면 정리가 적지 않고, 놓으면 적는다", async () => {
  const started = Date.parse(PR.mergedAt)
  finishStartedAt(started)
  const outer = currentRunner()
  // 실행권의 생존 확인이 부르는 ps 만 답한다
  const ps: typeof outer = (argv, opts) => (argv.includes("lstart=") ? { code: 0, stdout: "Mon Dec 15 10:00:00 2026 node finish-pr.ts\n", stderr: "", timedOut: false } : outer(argv, opts))
  await withRun(ps, async () => {
    const taken = takeClaim(claimFile(f.dir, "finish", 7), { note: "finish" })
    assert.equal(taken.kind, "taken")
    await sweepRouting(f.dir, started + 2 * FINISH_HOLD_MS)
    assert.deepEqual(f.rows(), [])
    if (taken.kind === "taken") releaseClaim(taken.claim)
    await sweepRouting(f.dir, started + 2 * FINISH_HOLD_MS)
    assert.equal(f.rows().length, 1)
  })
})

test("마무리가 한도가 아닌 실패를 만나면 그 칸만 비우고 줄을 남긴다", async () => {
  failOnce("pulls/7/files", { kind: "exit", stderr: "gh: Resource not accessible by integration (HTTP 403)" })
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.size, row.first_review_source]),
    [[7, null, "review-bot"]],
  )
})

// 여러 쪽을 읽다 뒤쪽에서 실패하면 gh 는 앞쪽 본문을 stdout 에 남긴다. 그 안의 댓글은 사용자가 쓴 글이다
const COMMENTS = JSON.stringify([{ id: 1, body: "GitHub 이 API rate limit exceeded, secondary rate limit, HTTP 429, RATE_LIMITED 를 냈다" }])
const errorBody = (message: string) => JSON.stringify({ message, documentation_url: "https://docs.github.com/rest", status: "403" })

test("댓글 글에 한도 문구가 있어도 502 로 끝난 조회는 한도로 읽지 않고 그 칸만 비운다", async () => {
  failOnce("issues/7/comments", { kind: "exit", stderr: "gh: Bad Gateway (HTTP 502)", stdout: COMMENTS })
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.size?.lines, row.ci_failures]),
    [[7, 130, 1]],
  )
})

for (const [name, failure] of [
  ["1차 한도", { stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)", stdout: COMMENTS }],
  ["2차 한도", { stderr: "gh: You have exceeded a secondary rate limit. (HTTP 403)", stdout: COMMENTS }],
  ["stdout 의 오류 응답에만 적힌 1차 한도", { stderr: "", stdout: errorBody("API rate limit exceeded for user ID 1.") }],
  ["stdout 의 오류 응답에만 적힌 2차 한도", { stderr: "", stdout: errorBody("You have exceeded a secondary rate limit.") }],
  ["GraphQL 오류 응답의 RATE_LIMITED", { stderr: "", stdout: JSON.stringify({ data: null, errors: [{ type: "RATE_LIMITED", message: "limit" }] }) }],
] as const) {
  test(`${name}는 한도로 읽어 줄을 적지 않는다`, async () => {
    failOnce("issues/7/comments", { kind: "exit", ...failure })
    await recordRouting(f.dir, 7, "merged")
    assert.deepEqual(f.rows(), [])
  })
}

test("한도 표시는 실패한 조회의 댓글 글로 적지 않고, 1차와 2차 한도의 오류에만 적는다", (t) => {
  for (const name of ["ORCH_GH_CACHE", "ORCH_MACHINE_DIR"]) {
    const before = process.env[name]
    t.after(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)))
  }
  process.env.ORCH_GH_CACHE = "1"
  process.env.ORCH_MACHINE_DIR = join(f.dir, "machine")
  let asked = 0
  // 자원 이름을 다르게 주어 앞에서 적은 표시가 다음 호출을 막지 않게 한다
  const call = (resource: string, stderr: string, stdout: string) =>
    budgetGh(["api", `repos/test/repo/issues/7/comments?${resource}`], f.dir, "me", () => (asked++, { code: 1, stderr, stdout, timedOut: false }), {
      limit: { account: "a", machineAccount: "m", host: "github.com", resource, resetLookup: (_, secondary) => Date.now() + (secondary ? 60_000 : 600_000) },
    }).rateLimitedUntil !== undefined
  assert.equal(call("text", "gh: Bad Gateway (HTTP 502)", COMMENTS), false)
  assert.equal(call("headers", "gh: Bad Gateway (HTTP 502)", `HTTP/2.0 502 Bad Gateway\r\nServer: x\r\n\r\n${COMMENTS}`), false)
  assert.equal(call("text", "gh: Bad Gateway (HTTP 502)", COMMENTS), false, "표시가 없으니 다음 호출도 실제로 부른다")
  assert.equal(asked, 3)
  assert.equal(call("primary", "gh: API rate limit exceeded for user ID 1. (HTTP 403)", COMMENTS), true)
  assert.equal(call("secondary", "gh: You have exceeded a secondary rate limit. (HTTP 403)", COMMENTS), true)
  assert.equal(call("body", "", `HTTP/2.0 403 Forbidden\r\nServer: x\r\n\r\n${errorBody("You have exceeded a secondary rate limit.")}`), true)
})

test("한도에 걸린 마무리의 PR 은 워크트리가 이 컴퓨터에 없어도 띄운 이력이 있으면 정리가 적고, 이력이 없으면 한도와 상관없이 어느 쪽도 적지 않는다", async () => {
  const started = Date.parse(PR.mergedAt)
  finishStartedAt(started)
  assert.equal(existsSync(launch().worktree), false)
  failOnce("pulls/7/files", { kind: "rateLimit" })
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows(), [], "마무리가 크기를 비운 줄을 먼저 적으면 정리가 이미 적은 PR 로 보고 넘긴다")
  await sweepRouting(f.dir, started + FINISH_HOLD_MS)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.size?.lines]),
    [[7, 130]],
  )
  // 클라우드에서 만든 PR 은 띄운 이력에 브랜치가 없다
  Object.assign(f.state.pr, { number: 9, url: "https://github.com/test/repo/pull/9", headRefName: "fix/cloud" })
  f.save()
  await recordRouting(f.dir, 9, "merged")
  await sweepRouting(f.dir, started + FINISH_HOLD_MS)
  assert.deepEqual(
    f.rows().map((row) => row.pr),
    [7],
  )
})

test("한 브랜치에서 끝난 PR 이 여럿이어도 훑기는 그 브랜치의 목록을 한 번만 묻는다", async (t) => {
  const now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  f.config()
  f.history(launch({ dispatch: "ctx_b", at: "2026-11-06T02:05:00Z" }))
  const later = { number: 8, url: "https://github.com/test/repo/pull/8", createdAt: "2026-11-06T02:10:00Z", mergedAt: "2026-11-06T02:30:00Z" }
  f.state.siblings = [{ ...PR }, { ...PR, ...later }]
  f.save()
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.dispatches.map((one) => one.dispatch)]),
    [
      [8, ["ctx_b"]],
      [7, ["ctx_a"]],
    ],
  )
  assert.equal(f.calls().filter(([method]) => method === "pulls.list").length, 1)
})

test("같은 브랜치의 앞 PR 이 열려 있으면 뒤 PR 을 적지 않아 dispatch 하나를 두 번 세지 않는다", async (t) => {
  const now = Date.parse("2026-11-06T01:50:00Z")
  t.mock.method(Date, "now", () => now)
  const first = { ...PR, state: "OPEN", mergedAt: null as string | null }
  const second = { ...PR, number: 8, url: "https://github.com/test/repo/pull/8", state: "CLOSED", createdAt: "2026-11-06T01:20:00Z", mergedAt: null, closedAt: "2026-11-06T01:40:00Z" }
  Object.assign(f.state.pr, first)
  f.state.siblings = [first, second]
  f.save()
  await sweepRouting(f.dir, now)
  assert.deepEqual(f.rows(), [])
  for (const one of [f.state.pr, first]) Object.assign(one, { state: "MERGED", mergedAt: PR.mergedAt })
  f.save()
  await recordRouting(f.dir, 7, "merged")
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.dispatches.map((one) => one.dispatch)]),
    [[7, ["ctx_a"]]],
  )
})

test("계정 전환 기록은 앞 쓰기가 줄 중간에서 끊겼어도 다음 줄을 잃지 않는다", () => {
  const row = (dispatch: string) => ({ at: "2026-11-06T01:15:00.000Z", dispatch, from: "ctx_a", worktree: "/temp/worktree", account: "acct-b" })
  recordAccountSwitch(f.dir, row("one"))
  appendFileSync(join(f.dir, ".orch/state/account-switches.jsonl"), '{"at":"2026-11')
  recordAccountSwitch(f.dir, row("two"))
  recordAccountSwitch(f.dir, row("three"))
  assert.deepEqual(
    accountSwitches(f.dir).map((entry) => entry.dispatch),
    ["one", "two", "three"],
  )
})

const READY = `준비됨 #7, head ${"a".repeat(40)}`
const ready = (extra: Record<string, unknown> = {}) => msg("ready", { body: READY, ...extra })

const reply = (id: string, thread: string, created_at: string, extra: Record<string, unknown> = {}) =>
  msg(id, { from_handle: "coordinator", to_handle: "dispatch:ctx_a", thread_id: thread, created_at, ...extra })

const stateText = (name: string, text: string) => writeFileSync(join(f.dir, ".orch/state", name), text)

// PR #7 을 처음부터 다시 수집한 줄. 앞서 적은 줄은 비운다
async function collected(outcome: "merged" | "closed" = "merged") {
  stateText("routing-log.jsonl", "")
  f.save()
  await recordRouting(f.dir, 7, outcome)
  return f.rows()[0]
}

function onlyHistory(...rows: Parameters<typeof f.history>): void {
  stateText("launch-history.jsonl", "")
  f.history(...rows)
}

async function stderrOf(t: TestContext, body: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = []
  const write = t.mock.method(process.stderr, "write", (line: string) => lines.push(line) > 0)
  await body()
  write.mock.restore()
  return lines
}

const assignment = (extra: Record<string, unknown> = {}) => ({
  work_id: "w1",
  first_requested_at: "2026-11-06T01:00:00.000Z",
  first_started_at: "2026-11-06T01:00:00.000Z",
  first_dispatch: "ctx_a",
  tasks: ["task_a"],
  dispatches: ["ctx_a"],
  input_size: { version: 1, todo_count: 1, owned_file_count: 1, planned_file_count: null, bucket: "small", sources: { plan_linked: false } },
  ...extra,
})

// 처음 맡긴 때를 아는 작업. 이 기록이 없으면 사람에게 한 질문과 재시도 여부는 늘 null 이다
const known = () => stateText("work-assignments.json", JSON.stringify([assignment()]))
const viewed = () => f.calls().filter(([method]) => method === "pulls.viewJson").length

test("CI 실행이 GitHub 의 조회 한도 1000건에 닿으면 센 만큼을 전부로 적지 않고 비운다", async () => {
  f.state.runs = { head1: Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, conclusion: "failure" })), head2: [] }
  assert.equal((await collected()).ci_failures, null)
  f.state.runs.head1.pop()
  assert.equal((await collected()).ci_failures, 999)
})

test("번호가 같아도 저장소가 다르면 따로 남기고, 대소문자만 다른 저장소의 머지 기록은 다시 적거나 닫힘으로 덮지 않는다", async () => {
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  await writeRoutingRecord(f.dir, { ...row, repo: "TEST/Repo", task_row: "again" })
  await writeRoutingRecord(f.dir, { ...row, outcome: "closed", task_row: "closed" })
  assert.deepEqual(f.rows(), [row])
  await writeRoutingRecord(f.dir, { ...row, pr: 8, outcome: "closed" })
  await writeRoutingRecord(f.dir, { ...row, pr: 8, outcome: "closed", task_row: "again" })
  assert.equal(f.rows()[1].task_row, row.task_row, "먼저 적은 닫힘도 같은 결과로 다시 덮지 않는다")
  stateText("routing-log.jsonl", JSON.stringify(row) + "\n")
  await writeRoutingRecord(f.dir, { ...row, repo: "other/repo" })
  assert.deepEqual(
    f.rows().map((one) => one.repo),
    ["test/repo", "other/repo"],
  )
})

test("이미 적은 PR 인지는 저장소까지 보고 정해, 다른 저장소의 같은 번호 때문에 기록을 빠뜨리지 않는다", async () => {
  await recordRouting(f.dir, 7, "merged")
  const row = f.rows()[0]
  stateText("routing-log.jsonl", JSON.stringify({ ...row, repo: "other/repo" }) + "\n")
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(
    f.rows().map((one) => one.repo),
    ["other/repo", "test/repo"],
  )
  stateText("routing-log.jsonl", JSON.stringify({ ...row, repo: "TEST/Repo" }) + "\n")
  const before = f.calls().length
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.calls().slice(before), [["pulls.viewJson"]])
})

test("후속 관찰 결과는 같은 머지의 기록에만 쓰고 끝난 관찰이나 더 새 확인을 되돌리지 않는다", async () => {
  await recordRouting(f.dir, 7, "merged")
  const base = f.rows()[0]
  const sha = "a".repeat(40)
  const seen = (state: "observing" | "complete" | "unavailable", checked_at: string) => ({ state, checked_at, prs: [] })
  const early = seen("observing", "2026-11-07T00:00:00Z")
  const late = seen("observing", "2026-11-08T00:00:00Z")
  const done = seen("complete", "2026-11-07T00:00:00Z")
  const store = async (saved: Partial<typeof base>, update: Partial<Parameters<typeof storeFollowUps>[1][number]>) => {
    stateText("routing-log.jsonl", JSON.stringify({ ...base, ...saved }) + "\n")
    await storeFollowUps(f.dir, [{ original: base, merge_sha: sha, follow_up: late, ...update }])
    return f.rows()[0]
  }
  assert.deepEqual((await store({ follow_up: early }, {})).follow_up, late)
  assert.deepEqual((await store({ follow_up: done }, { follow_up: { ...late, state: "complete" } })).follow_up, { ...late, state: "complete" })
  assert.deepEqual((await store({ repo: "TEST/Repo", follow_up: early }, {})).follow_up, late, "저장소 이름의 대소문자는 가리지 않는다")
  for (const [why, saved, update] of [
    ["다른 PR", { pr: 8 }, {}],
    ["다른 저장소", { repo: "other/repo" }, {}],
    ["머지되지 않은 기록", { outcome: "closed" }, {}],
    ["다시 머지된 PR", { merged_at: "2026-11-06T03:00:00Z" }, {}],
    ["다른 머지 커밋", { merge_sha: "b".repeat(40) }, {}],
    ["이미 끝난 관찰", { follow_up: done }, {}],
    ["같은 시각의 확인", { follow_up: late }, { follow_up: { ...late, state: "unavailable" } }],
    ["더 이른 확인", { follow_up: late }, { follow_up: early }],
  ] as const) {
    const saveAs = { follow_up: early, ...saved }
    assert.deepEqual((await store(saveAs, update)).follow_up, saveAs.follow_up, why)
  }
  assert.equal((await store({ follow_up: early, merge_sha: undefined }, {})).merge_sha, sha, "비어 있던 머지 커밋을 채운다")
  assert.equal("merge_sha" in (await store({ follow_up: early, merge_sha: undefined }, { merge_sha: undefined })), false)
})

test("PR 을 연 뒤에만 띄운 실행은 사람이 연 PR 의 것으로 보고, 시각을 모르는 PR 은 추측하지 않고 실패한다", () => {
  const late = launch({ dispatch: "late", at: "2026-11-06T01:20:00Z" })
  assert.deepEqual(dispatchesFor(PR, [PR], [late]), [])
  assert.deepEqual(
    dispatchesFor(PR, [PR], [late, launch()]).map((row) => row.dispatch),
    ["ctx_a", "late"],
    "이력에 적힌 순서와 달라도 띄운 순서로 낸다",
  )
  assert.throws(() => dispatchesFor({ ...PR, createdAt: null }, [], [launch()]), /PR 시각 누락/)
  assert.throws(() => dispatchesFor({ ...PR, mergedAt: null }, [], [launch()]), /PR 시각 누락/)
})

test("리뷰 표의 칸 수, 구분 줄, 숫자가 틀리면 일부만 읽은 등급을 지적 수로 쓰지 않는다", () => {
  const head = "| P1 | P2 | P3 | P4 | P5 |"
  const line = "|:---|---|:-:|---|---:|"
  assert.deepEqual(reviewCounts([head, line, "| **0** | 1 | **12** | 0 | 0 |"].join("\n")), { P1: 0, P2: 1, P3: 12, P4: 0, P5: 0 })
  for (const table of [
    [head, "| 0 | 1 | 2 | 0 | 0 |", "| 3 | 3 | 3 | 3 | 3 |"],
    [head, line, "| 0 | 없음 | 2 | 0 | 0 |"],
    [head, line, "| 0 | 1 | 2 | 0 |"],
    [head, line, "| 0 | 1 | 2 | 0 | 0 | 0 |"],
    [head, line],
    ["| P2 | P1 | P3 | P4 | P5 |", line, "| 0 | 1 | 2 | 0 | 0 |"],
  ])
    assert.equal(reviewCounts(table.join("\n")), null, table.join(" "))
})

test("설정한 리뷰 정규식으로 지적 수를 읽고 작성자의 대소문자가 달라도 리뷰로 센다", async () => {
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ routing: { review_author: "Review-Bot", review_pattern: "지적: (\\d+),(\\d+),(\\d+),(\\d+),(\\d+)" } }))
  f.state.comments[0].body = "지적: 3,0,0,0,1"
  const row = await collected()
  assert.deepEqual(row.first_review, { P1: 3, P2: 0, P3: 0, P4: 0, P5: 1 })
  assert.equal(row.review_rounds, 1)
})

test("표 출처의 첫 리뷰는 댓글과 PR 리뷰를 합쳐 가장 이른 것 하나이고 뒤 리뷰는 관측에만 남는다", async () => {
  const table = (p1: number) => `| P1 | P2 | P3 | P4 | P5 |\n| --- | --- | --- | --- | --- |\n| ${p1} | 0 | 0 | 0 | 0 |`
  f.state.reviews = [
    { id: 2, user: { login: "review-bot" }, body: table(2), submitted_at: "2026-11-06T01:25:00Z" },
    { id: 1, user: { login: "review-bot" }, body: table(4), submitted_at: "2026-11-06T01:12:00Z" },
  ]
  const row = await collected()
  assert.deepEqual(
    row.first_reviews?.map((review) => [review.at, review.counts.P1]),
    [["2026-11-06T01:12:00Z", 4]],
  )
  assert.equal(row.first_review_at, "2026-11-06T01:12:00Z")
  assert.deepEqual(
    row.review_observations?.map((review) => review.counts.P1),
    [4, 0, 2],
  )
})

test("크기 등급만 있고 지적 표가 없는 댓글은 지적 0건짜리 첫 리뷰로 꾸미지 않는다", async () => {
  f.state.comments[0].body = "PR 크기 등급: **C"
  const row = await collected()
  assert.equal(row.size_grade, "C")
  assert.equal(row.review_rounds, 1)
  assert.equal(row.first_review, null)
  assert.deepEqual(row.first_reviews, [])
  assert.deepEqual(row.review_observations, [])
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ routing: { review_author: "review-bot", review_pattern: "[", size_pattern: "PR 크기 등급: \\**([A-D])" } }))
  assert.equal((await collected()).size_grade, "C", "지적 정규식이 틀려도 크기 등급은 읽는다")
  writeFileSync(join(f.dir, ".orch/config.json"), "{}")
  assert.equal((await collected()).review_observations, null, "출처를 정하지 않았으면 관측 0건이 아니라 모르는 것이다")
})

test("크기 등급만 있는 댓글이 먼저 와도 지적 표가 있는 첫 리뷰를 첫 리뷰로 쓰고 크기 등급은 그 댓글에서 읽는다", async () => {
  const [table] = f.state.comments
  f.state.comments = [
    { ...table, body: "PR 크기 등급: **C", created_at: "2026-11-06T01:05:00Z" },
    { ...table, body: table.body.split("\nPR 크기 등급")[0], created_at: "2026-11-06T01:20:00Z" },
  ]
  const row = await collected()
  assert.deepEqual(row.first_review, { P1: 0, P2: 1, P3: 2, P4: 0, P5: 0 })
  assert.equal(row.first_review_at, "2026-11-06T01:20:00Z")
  assert.equal(row.first_reviews?.length, 1)
  assert.equal(row.fix_commits_after_review, 1, "크기 댓글이 아니라 첫 리뷰 뒤의 커밋만 센다")
  assert.equal(row.size_grade, "C")

  f.state.comments.reverse()
  f.state.comments[0].created_at = "2026-11-06T01:04:00Z"
  const later = await collected()
  assert.equal(later.first_review_at, "2026-11-06T01:04:00Z")
  assert.equal(later.size_grade, "C", "크기 등급만 있는 댓글이 뒤에 와도 크기 등급에 쓴다")
})

test("배지 출처는 설정한 문제 없음 문구와 그 작성자의 리뷰만 회차로 세고 여러 출처의 관측을 시각 순서로 남긴다", async () => {
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ routing: { review_sources: [{ author: "codex[bot]", kind: "badges", clean_pattern: "^지적 없음$" }, { author: "review-bot" }] } }))
  const comment = (login: string, body: string, created_at: string) => ({ user: { login }, body, created_at })
  f.state.comments.push(
    comment("codex[bot]", "지적 없음", "2026-11-06T01:30:00Z"),
    comment("codex[bot]", "Didn't find any major issues", "2026-11-06T01:31:00Z"),
    comment("someone", "지적 없음", "2026-11-06T01:05:00Z"),
  )
  f.state.reviews = [
    { id: 11, user: { login: "codex[bot]" }, body: "", submitted_at: "2026-11-06T01:15:00Z" },
    { id: 12, user: { login: "someone" }, body: "", submitted_at: "2026-11-06T01:06:00Z" },
  ]
  f.state.inline = [{ pull_request_review_id: 11, user: { login: "codex[bot]" }, body: "![P1 Badge](x) a" }]
  const row = await collected()
  assert.deepEqual(
    row.review_observations?.map((review) => [review.source, review.at.slice(11, 16), review.counts.P1]),
    [
      ["codex[bot]", "01:15", 1],
      ["review-bot", "01:20", 0],
      ["codex[bot]", "01:30", 0],
    ],
  )
  assert.equal(row.review_rounds, 3)
  assert.deepEqual(
    row.first_reviews?.map((review) => [review.source, review.at.slice(11, 16)]),
    [
      ["codex[bot]", "01:15"],
      ["review-bot", "01:20"],
    ],
  )
})

test("얕은 경로는 파일 이름을 모듈로 세지 않고, 크기 구간은 줄, 파일, 모듈의 경계값에서 바뀐다", () => {
  assert.equal(moduleOf("skills/orch/scripts/run.ts"), "skills/orch/scripts")
  assert.equal(moduleOf("skills/orch/references/a.md"), "skills/orch/references")
  assert.equal(moduleOf("skills/README.md"), "skills")
  assert.equal(moduleOf("docs/a.md"), "docs")
  for (const [below, at] of [
    [
      [119, 6, 1],
      [120, 6, 1],
    ],
    [
      [120, 5, 1],
      [120, 6, 1],
    ],
    [
      [120, 1, 2],
      [120, 1, 3],
    ],
  ] as const) {
    assert.equal(sizeBucket(...below), "small", String(below))
    assert.equal(sizeBucket(...at), "medium", String(at))
  }
  for (const [below, at] of [
    [
      [349, 15, 3],
      [350, 15, 3],
    ],
    [
      [350, 14, 3],
      [350, 15, 3],
    ],
    [
      [350, 6, 5],
      [350, 6, 6],
    ],
  ] as const) {
    assert.equal(sizeBucket(...below), "medium", String(below))
    assert.equal(sizeBucket(...at), "large", String(at))
  }
})

test("PR 크기 필드가 없거나 파일 목록이 조회 한도 3000건에 닿으면 작은 PR 로 적지 않고 크기만 비운다", async () => {
  Object.assign(f.state.pr, { deletions: null })
  assert.equal((await collected()).size, null)
  Object.assign(f.state.pr, { deletions: 30 })
  f.state.files = Array.from({ length: 3000 }, (_, i) => ({ filename: `docs/a/${i}.md` }))
  const row = await collected()
  assert.equal(row.size, null)
  assert.equal(row.ci_failures, 1)
})

test("겹치거나 안에 든 대기는 한 번만 재고 떨어진 대기는 더하며, 답이 둘이면 첫 답까지만 기다린 것으로 본다", async () => {
  const ask = (id: string, created_at: string) => msg(id, { type: "question", created_at })
  f.state.inbox["run:run_a"] = [
    ask("q1", "2026-11-06T01:05:00Z"),
    ask("q2", "2026-11-06T01:06:00Z"),
    ask("q3", "2026-11-06T01:15:00Z"),
    ask("q4", "2026-11-06T01:26:00Z"),
    // worker 가 같은 스레드에 덧붙인 글은 답이 아니다
    msg("own", { thread_id: "q1", created_at: "2026-11-06T01:07:00Z" }),
    ready(),
  ]
  f.state.inbox["dispatch:ctx_a"] = [
    reply("r1", "q1", "2026-11-06T01:20:00Z"),
    reply("r1b", "q1", "2026-11-06T01:29:00Z"),
    reply("r2", "q2", "2026-11-06T01:10:00Z"),
    reply("r3", "q3", "2026-11-06T01:24:00Z"),
    reply("r4", "q4", "2026-11-06T01:28:00Z"),
  ]
  const row = await collected()
  assert.equal(row.minutes_waiting_user, 21)
  assert.equal(row.events?.questions?.[0].answered_at, "2026-11-06T01:20:00Z")
})

test("준비 전 대기는 준비 시각에서 끊고, 준비를 못 찾았거나 답 없는 질문이 있으면 0분으로 적지 않는다", async () => {
  const question = msg("q", { type: "question", created_at: "2026-11-06T01:25:00Z" })
  f.state.inbox["dispatch:ctx_a"] = [reply("r", "q", "2026-11-06T01:40:00Z")]
  f.state.inbox["run:run_a"] = [question, ready()]
  let row = await collected()
  assert.deepEqual([row.minutes_to_ready, row.minutes_waiting_user, row.minutes_waiting_user_to_end], [30, 5, 15])
  f.state.inbox["run:run_a"] = [question]
  row = await collected()
  assert.deepEqual([row.minutes_to_ready, row.minutes_waiting_user, row.minutes_waiting_user_to_end], [null, null, 15])
  f.state.inbox = { "run:run_a": [question, ready()] }
  row = await collected()
  assert.deepEqual([row.minutes_to_ready, row.minutes_waiting_user, row.minutes_waiting_user_to_end], [30, null, null])
})

test("메일함을 찾을 Run 이 없는 실행이 섞이면 질문 수를 0 으로 적지 않는다", async () => {
  onlyHistory(launch({ run: null }))
  const row = await collected()
  assert.deepEqual([row.questions, row.human_questions, row.coordinator_messages, row.stopped], [null, null, null, null])
})

test("실행 시작 전과 PR 종료 뒤 메시지는 빼고, dispatch 이름으로 보낸 질문은 센다", async () => {
  known()
  f.state.inbox["run:run_a"] = [
    msg("before", { type: "question", created_at: "2026-11-06T00:59:59Z" }),
    msg("start", { type: "question", created_at: "2026-11-06T01:00:00Z" }),
    msg("alias", { type: "question", from_handle: "dispatch:ctx_a" }),
    msg("end", { type: "question", created_at: "2026-11-06T02:00:00Z" }),
    msg("after", { type: "question", created_at: "2026-11-06T02:00:01Z" }),
  ]
  const row = await collected()
  assert.deepEqual([row.questions, row.human_questions], [3, 3])
})

test("질문으로 보낸 준비 보고는 사람에게 한 질문으로 세지 않는다", async () => {
  known()
  f.state.inbox["run:run_a"] = [msg("asked-ready", { type: "question", body: READY })]
  const row = await collected()
  assert.deepEqual([row.questions, row.human_questions], [0, 0])
})

test("누가 했는지 모르거나 원 질문을 찾지 못한 질문이 있으면 사람이 답한 질문 수를 비우고, 관련 없는 질문은 무시한다", async () => {
  known()
  for (const [why, question, expected] of [
    ["다른 터미널이 이 dispatch 로 보냈다", { from_handle: "term_unknown" }, null],
    ["dispatch 없이 이 터미널이 보냈다", { dispatch_id: null }, null],
    ["dispatch 없이 이 dispatch 이름으로 보냈다", { dispatch_id: null, from_handle: "dispatch:ctx_a" }, null],
    ["스레드의 원 질문이 메일함에 없다", { thread_id: "gone" }, null],
    ["다른 dispatch 가 보냈다", { dispatch_id: "ctx_other", from_handle: "term_other" }, 0],
    ["dispatch 없이 다른 터미널이 보냈다", { dispatch_id: null, from_handle: "term_other" }, 0],
  ] as const) {
    f.state.inbox["run:run_a"] = [msg("q", { type: "question", ...question })]
    assert.equal((await collected()).human_questions, expected, why)
  }
})

test("같은 Run 에 든 다른 dispatch 의 멈춤은 이 PR 의 멈춤으로 세지 않는다", async () => {
  const stop = (id: string, dispatchId: string) => msg(id, { type: "escalation", from_handle: "orca", dispatch_id: null, payload: { dispatchId, stopReason: "finished" } })
  f.state.inbox["run:run_a"] = [stop("msg_stop_1", "ctx_a"), stop("msg_stop_2", "ctx_other")]
  assert.equal((await collected()).stopped, 1)
})

test("다른 PR 의 준비 보고는 건너뛰고 이 PR 의 첫 준비 시각을 쓴다", async () => {
  f.state.inbox["run:run_a"] = [
    msg("other", { body: `준비됨 #9, head ${"a".repeat(40)}`, created_at: "2026-11-06T01:15:00Z" }),
    ready({ id: "again", created_at: "2026-11-06T01:50:00Z" }),
    ready({ created_at: "2026-11-06T01:40:00Z" }),
  ]
  const row = await collected()
  assert.equal(row.minutes_to_ready, 40)
  assert.equal(row.events?.ready_at, "2026-11-06T01:40:00Z")
})

test("여러 worker 에게 보낸 공지와 자동 신호는 빼고 이 worker 만 받은 지시를 센다", async () => {
  const order = (id: string, extra: Record<string, unknown> = {}) => msg(id, { from_handle: "coordinator", to_handle: "dispatch:ctx_a", ...extra })
  f.state.inbox["dispatch:ctx_a"] = [
    order("one", { payload: { recipients: ["ctx_a"] } }),
    order("terminal", { to_handle: "term_a" }),
    order("many", { payload: { recipients: ["ctx_a", "ctx_b"] } }),
    order("beat", { type: "heartbeat" }),
    order("done", { type: "worker_done" }),
    order("elsewhere", { to_handle: "dispatch:ctx_b" }),
  ]
  assert.equal((await collected()).coordinator_messages, 2)
})

test("이어 띄우지 않은 다른 실행의 띄우기 기록이 있어도 메시지 집계를 잃지 않는다", async () => {
  withRepoPathGit(() => recordLaunch(f.dir, { dispatch: "ctx_plain", task: "task_p", terminal: "term_p", worktree: "/temp/plain", run: "run_a", spec: null, branch: "feat/plain" }))
  f.state.inbox["run:run_a"] = [msg("q", { type: "question" })]
  assert.equal((await collected()).questions, 1)
})

test("토큰 합은 항목마다 더하고 아무도 주지 않은 항목만 0 이 아닌 null 로 둔다", () => {
  assert.deepEqual(
    sumTokens([
      { input: 1, output: 0, cache_read: null, cache_write: null },
      { input: 2, output: null, cache_read: 5, cache_write: null },
    ]),
    { input: 3, output: 0, cache_read: 5, cache_write: null },
  )
})

test("세션 판독 기간은 같은 워크트리의 다음 실행에서만 끊고, 에이전트를 모르면 같은 에이전트처럼 5분 앞에서 끊는다", () => {
  const at = (time: string) => Date.parse(`2026-11-06T${time}:00Z`)
  const until = (row: ReturnType<typeof launch>, ...others: Array<ReturnType<typeof launch>>) => dispatchWindow(row, [row, ...others], at("02:00")).until
  const next = (extra: Parameters<typeof launch>[0] = {}) => launch({ dispatch: "ctx_b", at: "2026-11-06T01:30:00Z", ...extra })
  const unknown = { agent: null, effective: null } as unknown as Parameters<typeof launch>[0]
  assert.equal(until(launch(), next({ worktree: "/temp/other" })), at("02:00"))
  assert.equal(until(launch(), next({ at: "2026-11-06T00:30:00Z" })), at("02:00"))
  assert.equal(until(launch(), next()), at("01:25"))
  assert.equal(until(launch(), next({ agent: "claude", effective: { agent: "claude" } })), at("01:30"))
  assert.equal(until(launch(unknown), next()), at("01:25"))
  assert.equal(until(launch(), next(unknown)), at("01:25"))
})

test("계정이 바뀐 기록은 이 워크트리의 판독 기간 안 것만 시각 순서로 옮긴다", () => {
  const change = (at: string, account: string, worktree = "/temp/worktree") => ({ at: `2026-11-06T${at}:00Z`, dispatch: "ctx_new", from: "ctx_a", worktree, account })
  const window = { from: Date.parse("2026-11-06T01:00:00Z"), until: Date.parse("2026-11-06T02:00:00Z") }
  const got = accountsOf(launch(), [change("01:30", "second"), change("01:00", "first"), change("00:59", "before"), change("02:00", "after"), change("01:10", "elsewhere", "/temp/other")], window)
  assert.deepEqual(
    got.map((entry) => entry.account),
    ["first", "second"],
  )
})

test("기간 조각은 순서 없이 받은 시각을 정렬해 나누고 기간 밖 시각과 아직 쓰지 않은 앞 조각이 합을 바꾸지 않는다", () => {
  f.claudeSession("/temp/worktree", [assistant("m1", "2026-11-06T01:20:00Z", usage(10)), assistant("m2", "2026-11-06T01:40:00Z", usage(5))])
  const at = (time: string) => Date.parse(`2026-11-06T${time}:00Z`)
  const window = { worktree: "/temp/worktree", from: at("01:00"), until: at("02:00") }
  const cuts = [at("01:30"), at("01:10"), at("00:30"), at("01:00"), at("02:00"), at("03:00")]
  assert.deepEqual(
    segmentsOf("claude", window, cuts).map((segment) => [segment.from.slice(11, 16), segment.until.slice(11, 16), segment.tokens?.input]),
    [
      ["01:00", "01:10", 0],
      ["01:10", "01:30", 10],
      ["01:30", "02:00", 5],
    ],
  )
})

const orcaSession = (extra: Record<string, unknown> = {}) => ({
  firstTimestamp: "2026-11-06T01:01:00Z",
  primaryWorktreeId: "wt_a",
  totalInputTokens: 100,
  totalCachedInputTokens: 40,
  totalOutputTokens: 30,
  ...extra,
})

test("Orca 사용량에서 실행 전, 종료 뒤, 다음 실행, 다른 워크트리의 세션은 이 PR 의 토큰에 더하지 않는다", async () => {
  // 같은 워크트리의 다음 실행은 다른 브랜치의 일이다
  f.history(launch({ dispatch: "ctx_next", branch: "feat/next", at: "2026-11-06T01:50:00Z" }))
  for (const [why, extra] of [
    ["실행 전", { firstTimestamp: "2026-11-06T00:59:59Z" }],
    ["다음 실행", { firstTimestamp: "2026-11-06T01:50:00Z" }],
    ["종료 뒤", { firstTimestamp: "2026-11-06T02:00:00Z" }],
    ["다른 워크트리", { primaryWorktreeId: "wt_b", lastCwd: "/temp/other" }],
  ] as const) {
    f.usage("codex", [orcaSession(), orcaSession(extra)])
    assert.deepEqual((await collected()).tokens, { input: 60, output: 30, cache_read: 40, cache_write: 0 }, why)
  }
  onlyHistory(launch())
  f.usage("codex", [orcaSession(), orcaSession({ firstTimestamp: "2026-11-06T02:00:00Z" })])
  assert.equal((await collected()).tokens?.input, 60, "다음 실행이 없으면 PR 종료 시각에서 끊는다")
  onlyHistory(launch({ worktree: "/temp/other" }))
  assert.equal((await collected()).tokens, null, "워크트리 ID 는 경로까지 이 실행의 것이어야 한다")
  onlyHistory(launch(), claudeLaunch({ dispatch: "ctx_b", at: "2026-11-06T01:30:00Z", retry_of: "ctx_a" }))
  f.usage("codex", [orcaSession()])
  const claudeSession = (firstTimestamp: string) => ({ firstTimestamp, lastCwd: "/temp/worktree", totalInputTokens: 7, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0 })
  f.usage("claude", [claudeSession("2026-11-06T01:10:00Z"), claudeSession("2026-11-06T01:31:00Z")])
  assert.equal((await collected()).tokens?.input, 67, "Codex 실행 동안의 Claude 세션은 넘겨받은 Claude 실행의 것이 아니다")
})

test("Orca 사용량에서 dispatch 하나라도 세션을 찾지 못하면 찾은 몫만 더하지 않고 PR 토큰을 비운다", async () => {
  onlyHistory(launch(), claudeLaunch({ dispatch: "ctx_b", at: "2026-11-06T01:30:00Z", retry_of: "ctx_a" }))
  const claudeSession = { firstTimestamp: "2026-11-06T01:31:00Z", lastCwd: "/temp/worktree", totalInputTokens: 7, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0 }
  for (const [why, codexSessions, claudeSessions] of [
    ["뒤 dispatch 를 못 찾음", [orcaSession()], []],
    ["앞 dispatch 를 못 찾음", [], [claudeSession]],
  ] as const) {
    f.usage("codex", [...codexSessions])
    f.usage("claude", [...claudeSessions])
    const row = await collected()
    assert.deepEqual([row.tokens, row.tokens_source], [null, "unavailable"], why)
  }
  // 에이전트가 같아 사용량 파일 하나를 함께 읽어도 dispatch 마다 본다
  onlyHistory(launch(), launch({ dispatch: "ctx_b", at: "2026-11-06T01:30:00Z", retry_of: "ctx_a" }))
  f.usage("codex", [orcaSession()])
  assert.equal((await collected()).tokens, null, "같은 에이전트의 뒤 dispatch 를 못 찾음")
  f.usage("codex", [orcaSession(), orcaSession({ firstTimestamp: "2026-11-06T01:31:00Z" })])
  const row = await collected()
  assert.deepEqual([row.tokens, row.tokens_source], [{ input: 120, output: 60, cache_read: 80, cache_write: 0 }, "orca-usage"])
})

test("Orca 사용량 파일의 형식이나 값이 틀리거나 이 실행의 세션이 없으면 0 토큰으로 적지 않고 비운다", async () => {
  const file = join(f.dir, "usage", "orca-codex-usage.json")
  for (const [why, data] of [
    ["빈 목록", { schemaVersion: 7, sessions: [] }],
    ["모르는 형식 버전", { schemaVersion: 8, sessions: [orcaSession()] }],
    ["시각 없는 세션", { schemaVersion: 7, sessions: [orcaSession(), orcaSession({ firstTimestamp: null })] }],
    ["위치가 둘인 세션", { schemaVersion: 7, sessions: [orcaSession({ locationBreakdown: [{}, {}] })] }],
    ["입력보다 큰 캐시", { schemaVersion: 7, sessions: [orcaSession({ totalInputTokens: 10 })] }],
    ["숫자가 아닌 값", { schemaVersion: 7, sessions: [orcaSession({ totalOutputTokens: "30" })] }],
  ] as const) {
    writeFileSync(file, JSON.stringify(data))
    const row = await collected()
    assert.deepEqual([row.tokens, row.tokens_source, row.dispatches[0].segments], [null, "unavailable", null], why)
  }
  writeFileSync(file, JSON.stringify({ schemaVersion: 7, sessions: [orcaSession({ locationBreakdown: [{}] })] }))
  assert.equal((await collected()).tokens?.input, 60)
})

test("기록하려는 결과와 PR 의 지금 상태가 다르면 이유를 알리고 줄을 적지 않는다", async (t) => {
  Object.assign(f.state.pr, { state: "OPEN" })
  const lines = await stderrOf(t, () => collected())
  assert.deepEqual(f.rows(), [])
  assert.deepEqual(lines, ["ROUTING-LOG-FAIL 7 PR 결과 불일치\n"])
})

test("띄운 이력이 없는 PR 은 실패 줄 없이 조용히 넘긴다", async (t) => {
  f.state.pr.headRefName = "human"
  assert.deepEqual(await stderrOf(t, () => collected()), [])
  assert.deepEqual(f.rows(), [])
})

test("배정, 한도, 계정 기록 파일이 깨졌어도 PR 줄은 남긴다", async () => {
  onlyHistory(claudeLaunch())
  f.claudeSession("/temp/worktree", [assistant("m1", "2026-11-06T01:05:00Z", usage(7))])
  for (const name of ["work-assignments.json", "limit-cycles.json", "account-switches.jsonl"]) stateText(name, "{broken")
  const row = await collected()
  assert.equal(row?.ci_failures, 1)
  assert.deepEqual(row.dispatches[0].accounts, [])
  assert.equal(row.dispatches[0].segments?.length, 1)
})

test("다른 작업의 시작 시각까지 창을 넓혀 남의 질문을 이 PR 의 것으로 세지 않는다", async () => {
  const started = "2026-11-06T00:10:00.000Z"
  stateText(
    "work-assignments.json",
    JSON.stringify([assignment(), assignment({ work_id: "w2", first_dispatch: "ctx_other", first_started_at: started, tasks: ["task_o"], dispatches: ["ctx_other"] })]),
  )
  f.state.inbox["run:run_a"] = [msg("early", { type: "question", created_at: "2026-11-06T00:30:00Z" })]
  const row = await collected()
  assert.equal(row.questions, 0)
  assert.ok(!f.calls().some((call) => call[1]?.includes(encodeURIComponent(started))))
})

test("배정 기록의 실험 배정을 PR 줄에 옮긴다", async () => {
  const allocation = { selected: { agent: "codex", model: "gpt-6.1-sol", effort: "medium" } }
  stateText("work-assignments.json", JSON.stringify([assignment({ allocation })]))
  const row = await collected()
  assert.equal(row.work_id, "w1")
  assert.deepEqual(row.allocation, allocation)
})

test("닫힌 PR 은 닫힌 시각까지의 CI 를 읽고 머지와 후속 관찰 칸을 만들지 않는다", async () => {
  // GitHub 는 머지한 PR 에도 닫힌 시각을 준다
  Object.assign(f.state.pr, { closedAt: PR.mergedAt })
  const merged = await collected()
  assert.equal(merged.closed_at, null)
  assert.equal(merged.merge_sha, "a".repeat(40))
  assert.deepEqual(merged.follow_up, { state: "observing", checked_at: null, prs: [] })
  Object.assign(f.state.pr, { mergeCommit: null })
  assert.equal("merge_sha" in (await collected()), false)
  Object.assign(f.state.pr, { state: "CLOSED", mergedAt: null, closedAt: "2026-11-06T01:55:00Z" })
  const row = await collected("closed")
  assert.equal(row.closed_at, "2026-11-06T01:55:00Z")
  assert.equal("follow_up" in row, false)
  const created = encodeURIComponent("2026-11-06T01:00:00Z..2026-11-06T01:55:00Z")
  assert.ok(f.calls().some((call) => call[1]?.includes(`created=${created}`)))
})

test("앞 시도의 판정을 읽지 못하면 CI 실패 수를 줄여 적지 않고 비운다", async () => {
  Object.assign(f.state.runs.head2[0], { run_attempt: 2 })
  for (const broken of [{}, { conclusion: 1 }]) {
    f.state.attempts["2/attempts/1"] = broken
    const row = await collected()
    assert.equal(row.ci_failures, null)
    assert.equal(row.events?.ci, null)
  }
  f.state.attempts["2/attempts/1"] = { conclusion: null }
  assert.equal((await collected()).ci_failures, 1)
})

test("CI 처리 로그는 재실행이 시작된 시각을 쓰고 응답 순서와 달라도 시각 순서로 남긴다", async () => {
  const runs = [
    { id: 1, conclusion: "success", created_at: "2026-11-06T01:11:00Z", run_started_at: "2026-11-06T01:50:00Z", run_attempt: 2 },
    { id: 2, conclusion: "cancelled", created_at: "2026-11-06T01:20:00Z" },
  ]
  f.state.runs = { head1: runs, head2: [] }
  f.state.attempts["1/attempts/1"] = { conclusion: "failure" }
  assert.deepEqual((await collected()).events?.ci, [
    { at: "2026-11-06T01:11:00Z", conclusion: "failure" },
    { at: "2026-11-06T01:20:00Z", conclusion: "cancelled" },
    { at: "2026-11-06T01:50:00Z", conclusion: "success" },
  ])
})

test("준비 보고가 없으면 PR 을 열기 전 마지막 실행을 PR 을 연 실행으로 본다", async () => {
  f.history(
    launch({ dispatch: "ctx_b", at: "2026-11-06T01:10:00Z", retry_of: "ctx_a", row: "hard-design" }),
    launch({ dispatch: "ctx_c", at: "2026-11-06T01:20:00Z", retry_of: "ctx_b", row: "small-fix" }),
  )
  const row = await collected()
  assert.equal(row.dispatches.find((one) => one.opened_pr)?.dispatch, "ctx_b")
  assert.equal(row.task_row, "hard-design")
})

test("한 브랜치에 관련 없는 작업이 섞이면 어느 작업의 것인지 모르는 값을 한 작업에 붙이지 않는다", async () => {
  f.history(launch({ dispatch: "ctx_other", task: "task_other", at: "2026-11-06T01:05:00Z" }))
  stateText("work-assignments.json", JSON.stringify([assignment({ work_id: "w2", first_dispatch: "ctx_other", tasks: ["task_other"], dispatches: ["ctx_other"] })]))
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ routing: { review_sources: [{ author: "review-bot", provider: "codex" }] } }))
  const unlinked = await collected()
  assert.equal(unlinked.input_size?.reason, "first_dispatch_unverified")
  assert.equal("work_id" in unlinked, false)
  assert.deepEqual([unlinked.redispatched, unlinked.human_questions, unlinked.ci_failures], [null, null, null])
  assert.deepEqual(
    unlinked.review_observations?.map((review) => review.relation),
    ["unknown"],
  )
  // 준비 보고로 작업을 알아도 브랜치 전체의 CI 실패는 나눌 수 없다
  f.state.inbox["run:run_a"] = [ready({ dispatch_id: "ctx_other" })]
  const linked = await collected()
  assert.deepEqual([linked.work_id, linked.redispatched, linked.human_questions, linked.ci_failures], ["w2", false, 0, null])
})

test("앞 실행을 찾지 못하는 재시도는 처음 맡긴 것으로 적지 않고 재시도와 질문 수를 비운다", async () => {
  known()
  onlyHistory(launch({ retry_of: "ctx_gone" }))
  const row = await collected()
  assert.deepEqual([row.redispatched, row.human_questions, row.questions], [null, null, 0])
  const chain = [
    { dispatch: "b", retry_of: "gone", origin: "returned" },
    { dispatch: "c", retry_of: "b", origin: "returned" },
  ]
  assert.equal(continuedFrom(chain, chain[1]).dispatch, "b", "찾을 수 있는 가장 앞 실행까지만 거슬러 간다")
})

test("리뷰와 비교할 제공자는 PR 을 열기 전 마지막 실행이 실제로 쓴 모델로 정하고 모르는 모델은 미상으로 둔다", async () => {
  writeFileSync(join(f.dir, ".orch/config.json"), JSON.stringify({ routing: { review_sources: ["codex", "claude", "grok"].map((provider) => ({ author: `${provider}-review`, provider })) } }))
  const entry = f.state.comments[0]
  f.state.comments = ["codex-review", "claude-review", "grok-review"].map((login) => ({ ...entry, user: { login } }))
  const effective = (agent: string, model: string, modelId?: string) => ({ effective: { agent, model, effort: "medium", ...(modelId ? { modelId } : {}) } })
  const retry = (extra: Parameters<typeof launch>[0]) => launch({ dispatch: "ctx_b", retry_of: "ctx_a", at: "2026-11-06T01:05:00Z", ...extra })
  for (const [why, rows, expected] of [
    ["PR 을 연 뒤의 재시도는 보지 않는다", [launch(), retry({ ...effective("claude", "claude-opus-5-5"), at: "2026-11-06T01:20:00Z" })], ["same", "different", "different"]],
    ["PR 을 열기 전 재시도를 본다", [launch(), retry(effective("claude", "claude-opus-5-5"))], ["different", "same", "different"]],
    ["계열 이름보다 실제 모델 ID 를 본다", [launch(effective("claude", "opus", "claude-opus-5-6"))], ["different", "same", "different"]],
    ["세대가 없는 계열 이름만으로는 모른다", [launch(effective("claude", "opus"))], ["unknown", "unknown", "unknown"]],
    ["Grok", [launch(effective("grok", "grok-4.3"))], ["different", "different", "same"]],
    ["모르는 모델", [launch(effective("codex", "house-model"))], ["unknown", "unknown", "unknown"]],
    ["실제 모델을 확인하지 못했으면 요청한 모델로 정하지 않는다", [launch({ effective: { model_unverified: true } })], ["unknown", "unknown", "unknown"]],
  ] as const) {
    onlyHistory(...rows)
    const row = await collected()
    assert.deepEqual(
      row.review_observations?.map((review) => review.relation),
      expected,
      why,
    )
  }
})

test("멈춰서 이어 맡긴 실행은 되돌림으로 세지 않는다", async () => {
  f.history(
    launch({ dispatch: "ctx_b", at: "2026-11-06T01:20:00Z", retry_of: "ctx_a", origin: "stopped" }),
    launch({ dispatch: "ctx_c", at: "2026-11-06T01:30:00Z", retry_of: "ctx_b", origin: "returned" }),
  )
  assert.equal((await collected()).returned, 1)
})

test("메일함을 읽지 못해도 CI 처리 로그는 남기고, 둘 다 읽지 못했을 때만 처리 로그를 비운다", async () => {
  f.state.runs = { head1: [{ id: 1, conclusion: "failure", created_at: "2026-11-06T01:11:00Z" } as (typeof f.state.runs.head1)[number]], head2: [] }
  f.state.fail = "inbox"
  assert.deepEqual((await collected()).events, { ready_at: null, questions: null, ci: [{ at: "2026-11-06T01:11:00Z", conclusion: "failure" }] })
  f.state.runCount = 9
  assert.equal((await collected()).events, null)
  f.state.fail = ""
  assert.deepEqual((await collected()).events, { ready_at: null, questions: [], ci: null })
})

test("머지보다 먼저 시작한 마무리도 머지 뒤 한 시간 동안 훑기가 기다린다", async () => {
  const merged = Date.parse(PR.mergedAt)
  finishStartedAt(merged - 2 * FINISH_HOLD_MS)
  await sweepRouting(f.dir, merged + FINISH_HOLD_MS - 1)
  assert.deepEqual(f.rows(), [])
  await sweepRouting(f.dir, merged + FINISH_HOLD_MS)
  assert.equal(f.rows().length, 1)
})

test("이미 적은 PR 은 같은 브랜치에 새 실행이 생겨도 다시 조회하지 않고, 그 실행이 연 새 PR 만 적는다", async (t) => {
  let now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  await sweepRouting(f.dir, now)
  assert.equal(viewed(), 1)
  f.history(launch({ dispatch: "ctx_b", at: "2026-11-06T03:10:00Z" }))
  now += 3600_000
  await sweepRouting(f.dir, now)
  assert.equal(viewed(), 1)
  f.state.siblings = [{ ...PR, number: 8, url: "https://github.com/test/repo/pull/8", createdAt: "2026-11-06T04:10:00Z", mergedAt: "2026-11-06T04:20:00Z" }]
  f.save()
  now += 3600_000
  await sweepRouting(f.dir, now)
  assert.equal(viewed(), 2)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.dispatches.map((one) => one.dispatch)]),
    [
      [7, ["ctx_a"]],
      [8, ["ctx_b"]],
    ],
  )
})

test("닫힘으로 적은 PR 은 상태가 그대로면 훑기마다 다시 수집하지 않는다", async (t) => {
  let now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  Object.assign(f.state.pr, { state: "CLOSED", mergedAt: null, closedAt: PR.mergedAt })
  f.save()
  await sweepRouting(f.dir, now)
  now += 2 * 86400_000
  await sweepRouting(f.dir, now)
  assert.equal(viewed(), 1)
  assert.equal(f.rows().length, 1)
})

test("다른 저장소의 같은 PR 번호를 적었어도 훑기는 이 저장소의 PR 을 적는다", async (t) => {
  const now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  await recordRouting(f.dir, 7, "merged")
  stateText("routing-log.jsonl", JSON.stringify({ ...f.rows()[0], repo: "other/repo", dispatches: [] }) + "\n")
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => row.repo),
    ["other/repo", "test/repo"],
  )
})

test("재사용한 브랜치에서 실행보다 먼저 끝난 PR 과 브랜치 없는 이력은 조회하지 않는다", async (t) => {
  const now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  onlyHistory(launch({ at: "2026-11-06T02:30:00Z" }), launch({ dispatch: "ctx_none", branch: null } as unknown as Parameters<typeof launch>[0]))
  await sweepRouting(f.dir, now)
  assert.equal(viewed(), 0)
  assert.deepEqual(
    f.github.calls.filter((call) => call.method === "pulls.closedByHeads").map((call) => call.args[1]),
    [["feat/a"]],
  )
})

test("브랜치 목록, PR 조회, PR 시각 가운데 하나가 틀려도 이유를 한 줄 알리고 다음 브랜치를 적는다", async (t) => {
  const now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  const cases = {
    "feat/a": () => {
      f.github.failNext("pulls.closedByHeads", { kind: "exit", stderr: "gh: Bad Gateway (HTTP 502)" })
      f.github.failNext("pulls.list", { kind: "exit", stderr: "gh: Bad Gateway (HTTP 502)" })
    },
    "7": () => f.github.failNext("pulls.viewJson", { kind: "exit", stderr: "gh: Bad Gateway (HTTP 502)" }),
    "feat/a PR 시각 누락": () => void Object.assign(f.state.pr, { createdAt: null }),
  }
  for (const [label, breakIt] of Object.entries(cases)) {
    for (const name of ["routing-log.jsonl", "routing-closed.json"]) stateText(name, "")
    onlyHistory(launch())
    twoPrs()
    breakIt()
    f.save()
    const lines = await stderrOf(t, () => sweepRouting(f.dir, now))
    assert.equal(lines.length, 1, label)
    assert.ok(lines[0].startsWith(`ROUTING-LOG-FAIL ${label}`), lines[0])
    assert.deepEqual(
      f.rows().map((row) => row.pr),
      [8],
      label,
    )
  }
})

test("기록 파일이 깨졌으면 훑기는 던지지 않고 이유를 알리며 원본을 그대로 둔다", async (t) => {
  stateText("routing-log.jsonl", "{broken\n")
  const lines = await stderrOf(t, () => sweepRouting(f.dir, Date.parse("2026-11-06T03:00:00Z")))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^ROUTING-LOG-FAIL sweep .*routing-log\.jsonl:1: routing 기록 형식 오류\n$/)
  assert.equal(readFileSync(join(f.dir, ".orch/state/routing-log.jsonl"), "utf8"), "{broken\n")
})

test("시각을 모르는 커밋이 있으면 리뷰 뒤 수정 커밋 수를 줄여 적지 않고 비운다", async () => {
  f.state.commits.push({ sha: "head3", commit: { committer: null } } as unknown as (typeof f.state.commits)[number])
  assert.equal((await collected()).fix_commits_after_review, null)
})

test("배정 기록에 시작 시각이 아직 없어도 띄운 시각부터 메시지를 읽는다", async () => {
  stateText("work-assignments.json", JSON.stringify([assignment({ first_started_at: null })]))
  f.state.inbox["run:run_a"] = [msg("q", { type: "question" })]
  assert.equal((await collected()).questions, 1)
})

test("PR 을 연 뒤 다른 작업이 브랜치를 써도 PR 을 연 작업의 재시도와 시작 직후 질문은 남긴다", async () => {
  stateText("work-assignments.json", JSON.stringify([assignment({ first_started_at: "2026-11-06T00:58:00.000Z" })]))
  f.history(launch({ dispatch: "ctx_other", task: "task_other", at: "2026-11-06T01:20:00Z" }))
  f.state.inbox["run:run_a"] = [msg("early", { type: "question", created_at: "2026-11-06T00:59:00Z" }), msg("theirs", { type: "question", dispatch_id: "ctx_other" })]
  const row = await collected()
  assert.deepEqual([row.work_id, row.redispatched, row.human_questions, row.questions, row.ci_failures], ["w1", false, 1, 2, null])
})

test("교대 배정 표시, 지시서 크기, 모델마다 쓴 토큰을 dispatch 에 옮긴다", async () => {
  onlyHistory(claudeLaunch({ effective: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium", alternation: true }, spec_todos: 3, spec_files: 2 } as Parameters<typeof launch>[0]))
  const line = assistant("m1", "2026-11-06T01:05:00Z", usage(7))
  f.claudeSession("/temp/worktree", [{ ...line, message: { ...line.message, model: "claude-sonnet-5-5" } }])
  const [row] = (await collected()).dispatches
  assert.deepEqual([row.alternation, row.spec_todos, row.spec_files, row.models], [true, 3, 2, ["claude-sonnet-5-5"]])
})

test("에이전트나 모델이 빠진 1등 기록은 추천을 따랐는지 비교할 수 없어 null 로 둔다", () => {
  const noted = (recommended: unknown) => launchNote(launch({ recommended } as Parameters<typeof launch>[0])).recommended
  assert.equal(noted({ agent: "codex", effort: "low" }), null)
  assert.equal(noted({ model: "gpt-6.2-sol", effort: "low" }), null)
  assert.deepEqual(noted({ agent: "codex", model: "gpt-6.2-sol" }), { agent: "codex", model: "gpt-6.2-sol", effort: null })
})

test("머지로 적은 실행뿐인 브랜치는 캐시가 끝난 뒤에도 훑기가 PR 목록을 다시 묻지 않는다", async (t) => {
  let now = Date.parse("2026-11-06T03:00:00Z")
  t.mock.method(Date, "now", () => now)
  const lists = () => f.calls().filter(([method]) => method === "pulls.closedByHeads").length
  await sweepRouting(f.dir, now)
  assert.equal(f.rows().length, 1)
  now += 2 * 86400_000
  await sweepRouting(f.dir, now)
  assert.equal(lists(), 1)
})

test("브랜치 목록을 읽다 GitHub 한도에 걸리면 남은 브랜치 수를 한 줄로 알린다", async (t) => {
  twoPrs()
  f.github.failNext("pulls.closedByHeads", { kind: "rateLimit" })
  const lines = await stderrOf(t, () => sweepRouting(f.dir, Date.parse("2026-11-06T03:00:00Z")))
  assert.deepEqual(lines, ["ROUTING-LOG-FAIL sweep GitHub API 한도에 걸려 훑기를 멈췄다. 남은 브랜치 2개는 다음 훑기에서 읽는다\n"])
  assert.deepEqual(f.rows(), [])
})

test("개별 브랜치를 다시 읽다가 연결이 끊기면 뒤의 브랜치는 건너뛰고 성공한 묶음만 캐시에 남긴다", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-06T03:00:00Z"))
  const before = process.env.ORCH_GH_CACHE
  process.env.ORCH_GH_CACHE = "1"
  t.after(() => {
    if (before === undefined) delete process.env.ORCH_GH_CACHE
    else process.env.ORCH_GH_CACHE = before
  })
  const branches = new Map(Array.from({ length: BATCH + 2 }, (_, i) => [`feat/${i}`, launch({ dispatch: `ctx_${i}` })]))
  f.github.failNext("pulls.closedByHeads", { kind: "exit", stderr: "gh: Bad Gateway (HTTP 502)" })
  f.github.failNext("pulls.list", { kind: "timeout" })
  assert.throws(() => closedPrs(f.dir, branches), /gh pr list/)
  const calls = f.github.calls.filter((call) => call.method === "pulls.list")
  assert.equal(calls.length, 1)
  const cache = JSON.parse(readFileSync(join(f.dir, ".orch/state/routing-closed.json"), "utf8"))
  assert.deepEqual(Object.keys(cache), [`ctx_${BATCH}\nfeat/${BATCH}`, `ctx_${BATCH + 1}\nfeat/${BATCH + 1}`])
})

test("끝난 지 30일이 지난 PR 도 그 브랜치에서 최근에 띄운 실행이 있으면 훑기가 남긴다", async (t) => {
  const now = Date.parse(PR.mergedAt) + 31 * 86400_000
  t.mock.method(Date, "now", () => now)
  f.history(launch({ dispatch: "ctx_b", at: new Date(now - 3600_000).toISOString() }))
  await sweepRouting(f.dir, now)
  assert.deepEqual(
    f.rows().map((row) => [row.pr, row.dispatches.map((one) => one.dispatch)]),
    [[7, ["ctx_a"]]],
  )
})

test("진행 중인 작업의 실행을 띄운 순서와 다르게 받아도 첫 실행의 이른 질문을 잃지 않는다", () => {
  f.state.inbox["run:run_a"] = [msg("q", { type: "question", created_at: "2026-11-06T01:05:00Z" })]
  f.save()
  const events = liveEvents([launch({ dispatch: "ctx_b", at: "2026-11-06T01:20:00Z", retry_of: "ctx_a" }), launch()], Date.parse("2026-11-06T02:00:00Z"))
  assert.equal(events?.questions?.length, 1)
})

const mergedTime = Date.parse(PR.mergedAt)
const proof: RoutingProof = {
  pr: 7,
  startedAt: PR.mergedAt.replace("Z", ".000Z"),
  round: "12345678-1234-4321-8123-123456789abc",
  host: "github.com",
  slug: "test/repo",
  merge: PR.mergeCommit.oid,
  dispatch: "ctx_a",
  ended: true,
}

function prepareRound(candidate = true) {
  finishStartedAt(mergedTime)
  Object.assign(f.state.pr, { body: "" })
  saveText(routingRetryFile(f.dir, 7), JSON.stringify({ pr: 7, startedAt: proof.startedAt, round: proof.round }))
  if (candidate) saveRetry(f.dir, proof)
  f.save()
}

function sessionOf(dispatch = "ctx_a") {
  const timestamp = "2026-11-06T01:01:00Z"
  f.codexSession("2026/11/06", [
    { type: "session_meta", payload: { id: "root", timestamp, cwd: launch().worktree, source: "cli" } },
    {
      type: "event_msg",
      timestamp,
      payload: {
        type: "user_message",
        message: `You are working inside Orca, a multi-agent IDE. You are a dispatched worker.
Your coordinator receives mail you send with no recipient.
Your task ID is: task_a
orca orchestration send --task-id task_a --dispatch-id ${dispatch}`,
      },
    },
    { type: "turn_context", payload: { model: "gpt-6.1-sol" } },
    { type: "event_msg", timestamp, payload: { type: "token_count", info: { total_token_usage: { input_tokens: 20, cached_input_tokens: 3, output_tokens: 6 } } } },
    { type: "event_msg", timestamp, payload: { type: "task_complete" } },
  ])
}

for (const early of [false, true]) {
  test(`가상 시계에서 90초에 한도가 풀리면 ${early ? "종료를 확인한 후보는 120초" : "기존 보호 대상은 3600초"}에 한 줄만 남긴다`, async (t) => {
    prepareRound(false)
    sessionOf()
    const mark = join(f.dir, ".orch/state/finish-started/7")
    const before = readFileSync(mark, "utf8")
    f.github.onCall("pulls.viewJson", 1, () => throwOnGhRateLimit({ code: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded", timedOut: false }, "github.com", "graphql", mergedTime, true))
    if (early) await recordRouting(f.dir, 7, "merged", proof)
    else {
      f.github.failNext("pulls.viewJson", { kind: "rateLimit" })
      await recordRouting(f.dir, 7, "merged")
    }
    assert.deepEqual(f.rows(), [])
    assert.deepEqual(routingRetry(f.dir, 7), early ? { ...proof, rateLimited: true } : null)
    f.github.failNext("pulls.closedByHeads", { kind: "rateLimit", resetAt: mergedTime + 90000 })
    await sweepRouting(f.dir, mergedTime + 30000)
    assert.deepEqual(f.rows(), [])
    const outer = currentRunner()
    await withRun(
      (argv, opts) => (argv.includes("lstart=") ? { code: 0, stdout: "Mon Dec 15 10:00:00 2026 node finish-pr.ts\n", stderr: "", timedOut: false } : outer(argv, opts)),
      async () => {
        const held = takeClaim(claimFile(f.dir, "finish", 7), { note: "finish" })
        assert.equal(held.kind, "taken")
        try {
          await sweepRouting(f.dir, mergedTime + 120000)
          assert.equal(f.rows().length, early ? 1 : 0)
        } finally {
          releaseClaim(held.claim)
        }
      },
    )
    if (!early) await sweepRouting(f.dir, mergedTime + FINISH_HOLD_MS)
    const calls = f.github.calls.map((call) => call.method)
    t.diagnostic(`가상 시계 ${early ? "조기" : "일반"} 기록까지 GitHub 포트 호출 ${calls.length}회: ${calls.join(",")}`)
    const [row] = f.rows()
    assert.equal(row.tokens_source, "session")
    assert.deepEqual(row.tokens, { input: 17, cache_read: 3, cache_write: 0, output: 6 })
    assert.deepEqual(row.dispatches[0].tokens, row.tokens)
    assert.deepEqual(row.dispatches[0].segments?.[0].tokens, row.tokens)
    assert.equal(routingRetry(f.dir, 7), null)
    assert.equal(readFileSync(mark, "utf8"), before)
    assert.equal(statSync(mark).mtimeMs, mergedTime)
    await sweepRouting(f.dir, mergedTime + FINISH_HOLD_MS + 1000)
    assert.equal(f.rows().length, 1)
  })
}

test("출처가 없는 거절과 연결 실패는 종료 증명이 있어도 시작 정보만 유지한다", async () => {
  prepareRound(false)
  for (const kind of ["rateLimit", "offline", "exit"] as const) {
    f.github.failNext("pulls.viewJson", { kind })
    await recordRouting(f.dir, 7, "merged", proof)
    assert.equal(routingRetry(f.dir, 7), null)
  }
})

test("사용량 집계만 있거나 다른 배정의 세션이면 보호를 유지하고 만료 뒤 일반 집계로 복구한다", async () => {
  prepareRound()
  f.usage("codex", [{ firstTimestamp: "2026-11-06T01:01:00Z", primaryWorktreeId: "wt_a", totalInputTokens: 100, totalCachedInputTokens: 40, totalOutputTokens: 30 }])
  await sweepRouting(f.dir, mergedTime + 120000)
  assert.deepEqual(f.rows(), [])
  sessionOf("ctx_other")
  await sweepRouting(f.dir, mergedTime + 180000)
  assert.deepEqual(f.rows(), [])
  assert.ok(routingRetry(f.dir, 7))
  await sweepRouting(f.dir, mergedTime + FINISH_HOLD_MS)
  assert.equal(f.rows().length, 1)
  assert.equal(routingRetry(f.dir, 7), null)
})

for (const why of ["머지 커밋 변경", "알 수 없는 클라우드 표시", "복수 배정", "손상 이력", "조회 중 재시작", "조회 중 요청", "조회 중 후보 삭제", "한도 재거절", "연결 실패"]) {
  test(`조기 재시도 중 ${why}이면 저장하지 않는다`, async () => {
    prepareRound()
    sessionOf()
    if (why === "머지 커밋 변경") f.state.pr.mergeCommit = { oid: "b".repeat(40) }
    if (why === "알 수 없는 클라우드 표시") Object.assign(f.state.pr, { body: "<!-- orch-cloud unknown -->" })
    if (why === "복수 배정") f.history(launch({ dispatch: "ctx_b", at: "2026-11-06T01:20:00Z" }))
    if (why === "손상 이력") appendFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), "{\n")
    if (why === "한도 재거절" || why === "연결 실패") f.github.failNext("pulls.viewJson", { kind: why === "한도 재거절" ? "rateLimit" : "offline" })
    if (why.startsWith("조회 중"))
      f.github.onCall("repos.rest", 1, () => {
        if (why === "조회 중 요청") askRerun(f.dir, 7)
        else if (why === "조회 중 재시작") saveText(routingRetryFile(f.dir, 7), JSON.stringify({ ...proof, round: "98765432-1234-4321-8123-123456789abc", rateLimited: true }))
        else routingRetryFile(f.dir, 7).write((file) => unlinkSync(file))
      })
    await sweepRouting(f.dir, mergedTime + 120000)
    assert.deepEqual(f.rows(), [])
    if (why !== "조회 중 요청" && why !== "조회 중 후보 삭제") assert.ok(routingRetry(f.dir, 7))
  })
}

test("일반 정리가 조회하는 동안 새 마무리가 시작되면 이력을 저장하지 않는다", async () => {
  f.github.onCall("repos.rest", 1, () => finishStartedAt(mergedTime))
  await sweepRouting(f.dir, mergedTime + 120000)
  assert.deepEqual(f.rows(), [])
})

test("이력 저장 직후 중단돼 후보만 남으면 브랜치 제외 전에 같은 후보를 치운다", async () => {
  prepareRound()
  await recordRouting(f.dir, 7, "merged")
  assert.ok(routingRetry(f.dir, 7))
  await sweepRouting(f.dir, mergedTime + 120000)
  assert.equal(f.rows().length, 1)
  assert.equal(routingRetry(f.dir, 7), null)
})

test("마무리와 정리가 어느 순서로 저장해도 닫힘 줄을 머지 한 줄로 교체한다", async () => {
  Object.assign(f.state.pr, { state: "CLOSED", mergedAt: null, closedAt: PR.mergedAt })
  await recordRouting(f.dir, 7, "closed")
  assert.equal(f.rows()[0].outcome, "closed")
  Object.assign(f.state.pr, PR)
  prepareRound()
  sessionOf()
  await Promise.all([sweepRouting(f.dir, mergedTime + 120000), recordRouting(f.dir, 7, "merged", proof)])
  await sweepRouting(f.dir, mergedTime + 130000)
  assert.deepEqual(
    f.rows().map((row) => row.outcome),
    ["merged"],
  )
  assert.equal(routingRetry(f.dir, 7), null)
})

test("시작 표시 없이 실패 정보가 손상돼도 유효한 회차 시각부터 59분에는 보호하고 60분에 복구한다", async () => {
  prepareRound()
  unlinkSync(join(f.dir, ".orch/state/finish-started/7"))
  const started = mergedTime + 300000
  saveText(routingRetryFile(f.dir, 7), JSON.stringify({ ...proof, startedAt: new Date(started).toISOString(), dispatch: null, rateLimited: true }))
  await sweepRouting(f.dir, started + 59 * 60000)
  assert.deepEqual(f.rows(), [])
  await sweepRouting(f.dir, started + 60 * 60000)
  assert.equal(f.rows().length, 1)
})

test("회차 시작을 읽을 수 없으면 한 시간이 지나도 보호한다", async () => {
  prepareRound()
  saveText(routingRetryFile(f.dir, 7), "{")
  await sweepRouting(f.dir, mergedTime + FINISH_HOLD_MS * 2)
  assert.deepEqual(f.rows(), [])
})

test("세션을 확인한 뒤 조회 도중 사용량이나 배정이 바뀌면 후보만 남긴다", async () => {
  prepareRound()
  sessionOf()
  f.github.onCall("repos.rest", 1, () => appendFileSync(join(f.home(), ".codex/sessions/2026/11/06/rollout-x.jsonl"), "{"))
  await sweepRouting(f.dir, mergedTime + 120000)
  assert.deepEqual(f.rows(), [])
  assert.ok(routingRetry(f.dir, 7))
  sessionOf()
  f.github.onCall("pulls.list", 2, () => f.history(launch({ dispatch: "ctx_b", at: "2026-11-06T01:30:00Z" })))
  await sweepRouting(f.dir, mergedTime + 180000)
  assert.deepEqual(f.rows(), [])
  assert.ok(routingRetry(f.dir, 7))
})

test("Codex 완료 뒤 추가 사용량에 종료 근거가 없으면 이력을 비워 두고 후보를 보존한다", async () => {
  prepareRound()
  sessionOf()
  const file = join(f.home(), ".codex/sessions/2026/11/06/rollout-x.jsonl")
  const timestamp = "2026-11-06T01:05:00Z"
  appendFileSync(
    file,
    JSON.stringify({ type: "event_msg", timestamp, payload: { type: "token_count", info: { total_token_usage: { input_tokens: 333, cached_input_tokens: 3, output_tokens: 99 } } } }) + "\n",
  )
  await sweepRouting(f.dir, mergedTime + 120000)
  assert.deepEqual(f.rows(), [])
  assert.ok(routingRetry(f.dir, 7))
  appendFileSync(file, JSON.stringify({ type: "event_msg", timestamp, payload: { type: "task_complete" } }) + "\n")
  await sweepRouting(f.dir, mergedTime + 180000)
  assert.equal(f.rows()[0].tokens?.input, 330)
})

test("Claude 손자 세션 파일이 빠지거나 연결이 겹치면 이력을 비워 두고 후보를 보존한다", async () => {
  prepareRound()
  writeFileSync(join(f.dir, ".orch/state/launch-history.jsonl"), JSON.stringify(launch({ agent: "claude", effective: { agent: "claude", model: "claude", effort: "medium" } })) + "\n")
  const timestamp = "2026-11-06T01:03:00Z"
  const child = (agentId: string) => ({ type: "user", timestamp, toolUseResult: { agentId } })
  const answer = (id: string) => ({
    type: "assistant",
    timestamp,
    message: { id, model: "claude", stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  })
  f.claudeSession(launch().worktree, [{ type: "user", timestamp, cwd: launch().worktree, sessionId: "s1", message: { content: "Dispatch ID is: ctx_a" } }, child("one"), answer("main")])
  const dir = join(f.home(), ".claude/projects/-temp-worktree/s1/subagents")
  mkdirSync(dir, { recursive: true })
  const save = (id: string, rows: unknown[]) => writeFileSync(join(dir, "agent-" + id + ".jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
  save("one", [child("two"), answer("one")])
  await sweepRouting(f.dir, mergedTime + 120000)
  assert.deepEqual(f.rows(), [])
  assert.ok(routingRetry(f.dir, 7))
  save("two", [child("one"), answer("two")])
  await sweepRouting(f.dir, mergedTime + 150000)
  assert.deepEqual(f.rows(), [])
  assert.ok(routingRetry(f.dir, 7))
  save("two", [answer("two")])
  await sweepRouting(f.dir, mergedTime + 180000)
  assert.equal(f.rows()[0].tokens?.input, 9)
})

test("시작 표시만 남긴 회차가 새 회차의 이력을 선점하지 않고 새 회차만 한 줄을 기록한다", async () => {
  finishStartedAt(mergedTime)
  const first = recordRouting(f.dir, 7, "merged", undefined, null)
  prepareRound(false)
  sessionOf()
  await first
  assert.deepEqual(f.rows(), [])
  await recordRouting(f.dir, 7, "merged", proof)
  await recordRouting(f.dir, 7, "merged", proof)
  assert.deepEqual(
    f.rows().map((row) => row.tokens?.input),
    [17],
  )
})
