import assert from "node:assert/strict"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { utimesSync } from "node:fs"
import { afterEach, beforeEach, type TestContext } from "node:test"
import { test as commandTest } from "../../../tests/helpers/command-test.ts"
import { withRepoPathGit } from "../../../tests/helpers/repo-path-test.ts"
import { budgetGh } from "../github/gh-budget.ts"
import { withGitHub } from "../github/port.ts"
import {
  MAX_MESSAGE_LIMIT,
  MESSAGE_LIMIT,
  continuedFrom,
  liveEvents,
  dispatchesFor,
  moduleOf,
  recordRouting,
  FINISH_HOLD_MS,
  routingRecords,
  reviewCounts,
  reviewSources,
  sizeBucket,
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
  f.usage("codex", [])
  f.usage("claude", [
    { firstTimestamp: "2026-11-06T01:11:00Z", lastCwd: "/temp/worktree", totalInputTokens: 10, totalOutputTokens: 20, totalCacheReadTokens: 30, totalCacheWriteTokens: 40 },
    { firstTimestamp: "2026-11-06T02:02:00Z", lastCwd: "/temp/worktree", totalInputTokens: 1000, totalOutputTokens: 2000, totalCacheReadTokens: 3000, totalCacheWriteTokens: 4000 },
  ])
  await recordRouting(f.dir, 7, "merged")
  assert.deepEqual(f.rows()[0].tokens, { input: 10, output: 20, cache_read: 30, cache_write: 40 })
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
