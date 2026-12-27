import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { claudeProfile, CREATOR, rollout, session, token, turn, window } from "../../../tests/fixtures/usage-limits.ts"
import { both, env, launch, lines, orcaReply, result, shown, spec, state, tmp, useLaunchWorld, worktree } from "../../../tests/helpers/launch-worker-world.ts"
import { callIn } from "../../../tests/helpers/queue-world.ts"
import { recordLimitReset, recordWorkerLimited } from "../worker/worker-limited.ts"

useLaunchWorld()

const ACCOUNT = "test-codex"
const PICK = "# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-explore. 이유: 테스트."
const WEEKLY = 10080
const MINUTE = 60_000
const CREDITS = "workspace_member_credits_depleted"
const readingFor = (accountId: string) => ({ readingAccount: { accountId, runtime: "host", wslDistro: null } })

function prepare(
  change: (snapshot: Record<string, unknown>, recordedAt: number) => Record<string, unknown>,
  {
    recordAge = 2 * MINUTE,
    reachedType,
    cap,
    used = 100,
    minutes = WEEKLY,
    inactive = false,
  }: { recordAge?: number; reachedType?: string; cap?: number; used?: number | null; minutes?: number; inactive?: boolean } = {},
) {
  const now = Date.now()
  const recordedAt = now - recordAge
  const resetAt = Math.floor((now + 60 * MINUTE) / 1000) * 1000
  env.ORCA_CODEX_ACCOUNTS = join(tmp, "codex-accounts")
  const home = join(env.ORCA_CODEX_ACCOUNTS, ACCOUNT, "home")
  if (cap !== undefined) writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ limits: { codex_weekly: cap } }))
  rollout(home, "depleted", [
    session(),
    turn("task_started"),
    ...(used === null
      ? []
      : [token(new Date(recordedAt).toISOString(), { limit_id: "codex", primary: window(used, resetAt / 1000, minutes), credits: { has_credits: false, unlimited: false, balance: null } })]),
    ...(reachedType
      ? [
          token(new Date(recordedAt + 1).toISOString(), {
            limit_id: "premium",
            limit_name: null,
            primary: null,
            secondary: null,
            rate_limit_reached_type: reachedType,
            credits: { has_credits: false, unlimited: false, balance: null },
          }),
        ]
      : []),
  ])
  const codex = { activeAccountId: ACCOUNT, accounts: [{ id: ACCOUNT, providerAccountId: CREATOR }] }
  const claude = claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0)
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, accounts: { codex, claude } })
  const snapshot = change(
    {
      status: "ok",
      updatedAt: now - MINUTE,
      session: null,
      weekly: { usedPercent: 0, resetsAt: resetAt + 60 * MINUTE, windowMinutes: WEEKLY },
      monthly: null,
      usageMetadata: readingFor(ACCOUNT),
    },
    recordedAt,
  )
  let combinedReads = 0
  const rateLimits = inactive ? { codex: { ...snapshot, usageMetadata: readingFor("other-account") }, inactiveCodexAccounts: [{ accountId: ACCOUNT, rateLimits: snapshot }] } : { codex: snapshot }
  orcaReply((argv) => {
    if (argv[0] !== "account" || argv[1] !== "list" || argv.includes("--agent")) return null
    combinedReads++
    return result(0, JSON.stringify({ ok: true, result: { codex, claude, rateLimits: { ...rateLimits, claude: claude.rateLimits } } }))
  })
  writeFileSync(spec, PICK)
  return () => combinedReads
}

test("주간 소진 뒤 Orca 가 같은 계정의 사용률을 0%로 읽으면 계정 목록을 한 번 읽고 Codex 로 띄운다", async () => {
  const combinedReads = prepare((snapshot) => snapshot)
  await callIn(async () => {
    recordWorkerLimited(Date.now() - 2 * MINUTE, { run: "run_1", provider: "codex", dispatch: "old" })
    recordLimitReset("run_1", "old", Date.now() + 60 * MINUTE, Date.now() - 2 * MINUTE)
    return 0
  }, env)
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent codex /)
  assert.doesNotMatch(r.stdout, /^USAGE-DEPLETED codex /m)
  assert.equal(combinedReads(), 1)
})

test("Orca 가 비활성 목록에서 같은 호스트 계정의 한도를 확인하면 주간 소진을 푼다", async () => {
  prepare((snapshot) => snapshot, { inactive: true })
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent codex /)
})

test("5시간 소진 뒤 해당 창의 사용률이 내려가면 Codex 로 띄운다", async () => {
  prepare((snapshot) => ({ ...snapshot, session: { usedPercent: 10, resetsAt: Date.now() + 60 * MINUTE, windowMinutes: 300 } }), { minutes: 300 })
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent codex /)
})

const withWeekly = (snapshot: Record<string, unknown>, usedPercent: number) => ({
  ...snapshot,
  weekly: { ...(snapshot.weekly as object), usedPercent },
})

const keepDepleted: [string, Parameters<typeof prepare>[0], number?][] = [
  ["다른 계정의 창이 여유 있어도 소진을 유지한다", (snapshot) => ({ ...snapshot, usageMetadata: readingFor("another-account") })],
  ["조회한 계정을 확인할 수 없으면 소진을 유지한다", (snapshot) => ({ ...snapshot, usageMetadata: { attemptedAccount: readingFor(ACCOUNT).readingAccount } })],
  ["같은 계정의 원격 실행에서 읽은 값이면 소진을 유지한다", (snapshot) => ({ ...snapshot, usageMetadata: { readingAccount: { accountId: ACCOUNT, runtime: "wsl" } } })],
  ["Orca 조회가 실패했으면 소진을 유지한다", (snapshot) => ({ ...snapshot, status: "error" })],
  ["Orca 갱신 시각이 없으면 소진을 유지한다", (snapshot) => ({ ...snapshot, updatedAt: undefined })],
  ["Orca 조회가 소진 기록보다 이르면 소진을 유지한다", (snapshot, recordedAt) => ({ ...snapshot, updatedAt: recordedAt - 1 })],
  ["Orca 조회와 소진 기록의 시각이 같으면 소진을 유지한다", (snapshot, recordedAt) => ({ ...snapshot, updatedAt: recordedAt })],
  ["Orca 갱신 시각이 미래면 소진을 유지한다", (snapshot) => ({ ...snapshot, updatedAt: Date.now() + MINUTE })],
  ["Orca 조회가 소진 기록보다 늦어도 30분이 지났으면 소진을 유지한다", (snapshot) => ({ ...snapshot, updatedAt: Date.now() - 31 * MINUTE }), 32 * MINUTE],
  ["Orca 주간 창이 여전히 100%면 소진을 유지한다", (snapshot) => withWeekly(snapshot, 100)],
  [
    "주간 창은 여유 있어도 다른 사용률 창이 100%면 소진을 유지한다",
    (snapshot) => ({
      ...snapshot,
      session: { usedPercent: 100, resetsAt: Date.now() + MINUTE, windowMinutes: 300 },
    }),
  ],
  [
    "Orca 응답에 주간 창이 빠졌으면 주간 소진을 유지한다",
    (snapshot) => ({
      ...snapshot,
      weekly: null,
      session: { usedPercent: 0, resetsAt: Date.now() + MINUTE, windowMinutes: 300 },
    }),
  ],
  [
    "Orca 주간 창의 초기화 시각이 지났으면 소진을 유지한다",
    (snapshot) => ({
      ...snapshot,
      weekly: { ...(snapshot.weekly as object), resetsAt: Date.now() - 1 },
    }),
  ],
]

for (const [title, change, recordAge] of keepDepleted) {
  test(title, async () => {
    prepare(change, { recordAge })
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent claude /)
  })
}

test("같은 세션에서 주간 99% 직후 크레딧 소진이 찍혀도 Orca 가 0%를 읽으면 Codex 로 띄운다", async () => {
  prepare((snapshot) => snapshot, { used: 99, reachedType: CREDITS, recordAge: 4 * 24 * 60 * MINUTE })
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent codex /)
})

for (const [title, used, reachedType] of [
  ["기간 창에 여유가 있으면 크레딧 소진을 유지한다", 98, CREDITS],
  ["앞선 기간 창을 모르면 크레딧 소진을 유지한다", null, CREDITS],
  ["기간 창이 거의 찼어도 지출 한도 소진은 유지한다", 99, "workspace_member_usage_limit_reached"],
] as const) {
  test(title, async () => {
    prepare((snapshot) => snapshot, { reachedType, used })
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^USAGE-DEPLETED codex /m)
    assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent claude /)
  })
}

test("소진에 이르지 않은 세션 기록의 주간 사용률은 기존 설정 상한과 비교한다", async () => {
  prepare((snapshot) => snapshot, { cap: 70, used: 80 })
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(r.stdout, /주간 사용량 80% \(설정 상한 70%\)/)
  assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent claude /)
})

test("주간 소진이 풀린 뒤에도 새 사용률이 설정 상한에 이르면 Claude 로 띄운다", async () => {
  prepare((snapshot) => withWeekly(snapshot, 80), { cap: 70 })
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(r.stdout, /주간 사용량 80% \(설정 상한 70%\)/)
  assert.match(lines("orca orchestration worker-start")[0] ?? "", /--agent claude /)
})
