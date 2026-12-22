import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { weekStart } from "../../scripts/lib/usage/dashboard-data.ts"

export const fixtureReason = "검토할 경계 조건과 작업을 넘겨받는 경우를 먼저 확인했어요. ".repeat(12) + "긴_선택_이유_".repeat(18)
const opus = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }
const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
const tokens = (input: number) => ({ input, output: 0, cache_read: 0, cache_write: 0 })

export function writeTaskCardFixtures(root: string, now = Date.now()) {
  const a = join(root, "repo-a")
  const b = join(root, "repo-b")
  const iso = (ms: number) => new Date(ms).toISOString()
  const week = weekStart(now)
  const step = Math.max(1, Math.floor((now - week) / 16))
  const recent = (i: number) => iso(now - i * step)
  const dispatch = (id: string, ended: string, worker: typeof opus, input: number | null, opened_pr = true) => ({
    dispatch: id,
    at: iso(Date.parse(ended) - 3600_000),
    effective: worker,
    opened_pr,
    tokens: input === null ? null : tokens(input),
  })
  const record = (pr: number, ended: string, row: string | null, worker = opus, input: number | null = 100_000) => ({
    version: 1,
    recorded_at: ended,
    repo: "fixture/project",
    pr,
    branch: `work/${pr}-${"very-long-branch-".repeat(10)}`,
    pr_title: pr === 1 ? "작업 상태와 재실행 경계를 함께 검증하고 긴 제목을 펼쳐서 읽을 수 있도록 처리 로그를 정리해요" : `예제 작업 ${pr}`,
    outcome: "merged",
    merged_at: ended,
    closed_at: null,
    task_row: row,
    dispatches: [dispatch(`done-${pr}`, ended, worker, input)],
    tokens_reader: 2,
    minutes_waiting_user_to_end: 0,
    input_size: { bucket: "small" },
    size: { bucket: "large", files: 20, lines: 350, modules: 3 },
    ci_failures: 0,
    redispatched: false,
    human_questions: 0,
    first_review: { P0: 0, P1: 0 },
    follow_up: { state: "complete", prs: [] },
  })
  const first = record(1, recent(1), "design", opus, 1_000_000)
  const active = (repo: string, id: string, row: string, worker: typeof opus) => {
    const launch = { dispatch: id, worktree: join(repo, id), branch: `work/${"long-branch-".repeat(18)}${id}`, terminal: null, run: null }
    return { ...launch, ...worker, row, at: iso(now - 920 * 3600_000), title: "진행 중인 예제 작업 " + "작업 처리 순서를 확인해요 ".repeat(9), reason: fixtureReason }
  }
  const write = (repo: string, done: unknown[], running: ReturnType<typeof active>[]) => {
    const state = join(repo, ".orch", "state")
    const launches = join(state, "launched-workers")
    mkdirSync(launches, { recursive: true })
    const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
    writeFileSync(join(state, "routing-log.jsonl"), jsonl(done))
    const history = running.flatMap((r) => (r.dispatch === "live-design" ? [{ ...r, ...opus, at: iso(Date.parse(r.at) - 3600_000), dispatch: "live-design-first" }, r] : [r]))
    writeFileSync(join(state, "launch-history.jsonl"), jsonl(history))
    for (const r of running) writeFileSync(join(launches, `${r.dispatch}.json`), JSON.stringify(r))
  }
  write(
    a,
    [
      {
        ...first,
        redispatched: true,
        follow_up: { state: "observing", prs: [] },
        dispatches: [{ ...first.dispatches[0], reason: fixtureReason }, dispatch("retry-1", recent(1), sol, 1_000_000, false)],
        review_observations: ["same", "different", "unknown"].map((relation, i) => ({
          relation,
          provider: ["claude", "codex", null][i],
          source: `리뷰 ${i + 1}`,
          at: recent(1),
          counts: { P0: 0, P1: 0 },
        })),
      },
      record(2, recent(2), "design", opus, 0),
      { ...record(3, recent(3), "design", opus, null), input_size: null, ci_failures: null, follow_up: { state: "unavailable", prs: [] } },
      ...[4, 5, 6].map((pr) => ({ ...record(pr, recent(pr), "design"), ci_failures: pr === 6 ? null : 0 })),
      { ...record(8, recent(8), "design", sol), outcome: "closed", merged_at: null, closed_at: recent(8) },
      record(9, recent(9), "impl-explore", sol),
      record(11, iso(week - 1), "impl-explore", sol),
      { ...record(12, recent(12), "impl-explore", sol), pr_title: null },
      record(13, recent(13), "design", { ...sol, effort: "low" }),
    ],
    [active(a, "live-design", "design", sol)],
  )
  write(
    b,
    [record(1, recent(7), "design", { ...sol, model: "gpt-6.1-sol" }), record(10, recent(10), null, { ...sol, model: "unknown-model" }), record(14, iso(week), "impl-explore", sol)],
    [active(b, "live-explore", "impl-explore", opus)],
  )
  return { a, b }
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error("합성 저장소를 만들 루트 경로를 지정해 주세요.")
  writeTaskCardFixtures(process.argv[2])
}
