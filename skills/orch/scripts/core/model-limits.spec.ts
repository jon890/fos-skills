import assert from "node:assert/strict"
import { appendFileSync, utimesSync } from "node:fs"
import { test } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { chooseWithinLimits, exhaustedWindows, refusalLines } from "./model-limits.ts"
import { AUTH_ENV, readClaudeLimits } from "../lib/accounts/claude-limits.ts"
import { readCodexLimits } from "../lib/accounts/codex-limits.ts"
import { parseAccountList, selectedClaudeAccount, selectedCodexAccount } from "../lib/accounts/worker-account.ts"
import { claudeRateLimits, CREATOR, rollout, session, token, turn, window } from "../../tests/fixtures/usage-limits.ts"

const now = Date.now()
const future = Math.ceil(now / 1000) + 3600
const time = (delta: number) => new Date(now + delta).toISOString()
const iso = new Date(now).toISOString()
const started = turn("task_started")

test("99.9%, 100%, 걸림 표시와 초기화 경계를 구분한다", () => {
  const evaluate = (used: number | null, reset: number, reached = false) => exhaustedWindows([{ label: "주간", used, resetsAt: reset, reached }], now).length
  assert.equal(evaluate(99.9, now + 1), 0)
  assert.equal(evaluate(100, now + 1), 1)
  assert.equal(evaluate(100, now), 0)
  assert.equal(evaluate(100, now - 1), 0)
  assert.equal(evaluate(null, now + 1, true), 1)
  assert.equal(evaluate(null, NaN, true), 0)
})

test("같은 등급 순서를 따르고 쓸 후보가 없으면 모든 초기화 시각을 반환한다", () => {
  const model = (name: string) => ({ model: name })
  const candidates = ["a", "b", "c", "d"].map(model)
  const [a, b, c] = candidates
  const read = ({ model }: { model: string }) => ({
    windows:
      model === "c"
        ? []
        : [
            { label: "5시간", used: 100, resetsAt: now + 1 },
            { label: "주간", used: 100, resetsAt: now + 20 },
          ],
  })
  const checked: string[] = []
  const chose = chooseWithinLimits(
    a,
    () => candidates.slice(1),
    (value) => {
      checked.push(value.model)
      return read(value)
    },
    now,
  )
  assert.deepEqual(chose, { chosen: c, reason: `한도: a 주간 100%, ${time(20)}; 한도: b 주간 100%, ${time(20)}` })
  assert.deepEqual(checked, ["a", "b", "c"])
  for (const others of [[], [b]]) {
    const blocked = chooseWithinLimits(a, () => others, read, now)
    assert.ok("blocked" in blocked)
    const lines = refusalLines(blocked.blocked)
    assert.equal(lines.length, 3 + others.length * 2)
    assert.equal(lines.at(-1), `USAGE-RESET 가장 먼저 풀리는 시각 ${time(1)}`)
  }
})

test("Orca host 선택의 null 과 필드 누락을 구분한다", () => {
  const managed = { id: "host-profile" }
  assert.deepEqual(parseAccountList({ codex: { activeAccountId: "old", activeAccountIdsByRuntime: { host: "host-profile" }, accounts: [managed] } }, "codex")?.accounts, [managed])
  assert.equal(parseAccountList({ activeAccountId: "old", activeAccountIdsByRuntime: { host: "host-profile" } }, "codex")?.id, "host-profile")
  assert.equal(parseAccountList({ activeAccountId: "old", activeAccountIdsByRuntime: { host: null } }, "codex")?.id, null)
  assert.equal(parseAccountList({ accounts: [] }, "codex"), null)
  assert.equal(parseAccountList({ activeAccountId: 7 }, "claude"), null)
})

const CLAUDE = { id: "host-profile", home: "/nonexistent", configDir: "/nonexistent" }
const claudeWindow = (usedPercent: number, resetsAt = now + 3600_000) => ({ usedPercent, resetsAt })
const limitsOf = (overrides: Record<string, unknown> = {}, id: string | null = CLAUDE.id) => claudeRateLimits(id, 20, { updatedAt: now, ...overrides })

test("Claude 는 OMC 파일 없이 Orca 한도에서 걸림과 여유를 읽고 모델별 창을 가른다", () => {
  const read = readClaudeLimits(CLAUDE, { claude: limitsOf({ session: claudeWindow(30), fableWeekly: claudeWindow(100) }) }, now)
  assert.deepEqual(
    read("claude-sonnet-5-5").windows.map((w) => [w.label, w.used]),
    [
      ["주간", 20],
      ["5시간", 30],
    ],
  )
  assert.equal(read("claude-sonnet-5-5").unknown, undefined)
  assert.deepEqual(exhaustedWindows(read("claude-sonnet-5-5").windows, now), [])
  assert.deepEqual(
    exhaustedWindows(read("fable").windows, now).map((w) => w.label),
    ["fable 주간"],
  )
  const session = readClaudeLimits(CLAUDE, { claude: limitsOf({ session: claudeWindow(100) }) }, now)
  assert.deepEqual(
    exhaustedWindows(session("opus").windows, now).map((w) => w.label),
    ["5시간"],
  )
})

test("Claude 는 띄울 계정이 활성 계정과 다르면 그 쉬는 계정의 값을 쓴다", () => {
  const rateLimits = {
    claude: limitsOf({ weekly: claudeWindow(100) }, "other-profile"),
    inactiveClaudeAccounts: [{ accountId: CLAUDE.id, rateLimits: limitsOf({ usageMetadata: {} }) }],
  }
  assert.deepEqual(
    readClaudeLimits(CLAUDE, rateLimits, now)("opus").windows.map((w) => w.used),
    [20],
  )
  // 시스템 기본 계정은 id 가 null 인 활성 값만 받는다
  const system = { ...CLAUDE, id: null }
  assert.equal(readClaudeLimits(system, { claude: limitsOf({}, null) }, now)("opus").unknown, undefined)
  assert.ok(readClaudeLimits(system, rateLimits, now)("opus").unknown)
})

test("Claude 한도를 믿을 수 없으면 여유로 읽지 않고 모름으로 남긴다", () => {
  const cases: [string, unknown][] = [
    ["명령 실패로 한도가 없음", null],
    ["다른 계정의 값", { claude: limitsOf({}, "other-profile") }],
    ["읽기 오류 상태", { claude: limitsOf({ status: "error" }) }],
    ["30분보다 오래된 값", { claude: limitsOf({ updatedAt: now - 31 * 60_000 }) }],
    ["갱신 시각 없음", { claude: limitsOf({ updatedAt: null }) }],
    ["초기화 시각이 지난 값", { claude: limitsOf({ weekly: claudeWindow(100, now - 1) }) }],
  ]
  for (const [name, rateLimits] of cases) {
    const evidence = readClaudeLimits(CLAUDE, rateLimits, now)("opus")
    assert.ok(evidence.unknown, name)
    assert.deepEqual(evidence.windows, [], name)
  }
  // 주간 창이 없으면 다른 창의 소진은 살리되 여유가 있다고 읽지 않는다
  const partial = readClaudeLimits(CLAUDE, { claude: limitsOf({ weekly: null, session: claudeWindow(100) }) }, now)("opus")
  assert.ok(partial.unknown)
  assert.equal(exhaustedWindows(partial.windows, now).length, 1)
})

test("Claude 의 오래됐거나 읽기 오류인 값은 초기화 전의 100% 창만 다 쓴 것으로 남긴다", () => {
  const old = { updatedAt: now - 31 * 60_000 }
  const cases: [string, Record<string, unknown>, number][] = [
    ["오래된 100%", { ...old, weekly: claudeWindow(100) }, 1],
    ["오류 상태의 100%", { status: "error", weekly: claudeWindow(100) }, 1],
    ["오래된 99%", { ...old, weekly: claudeWindow(99) }, 0],
    ["초기화가 지난 100%", { ...old, weekly: claudeWindow(100, now - 1) }, 0],
  ]
  for (const [name, overrides, count] of cases) {
    const evidence = readClaudeLimits(CLAUDE, { claude: limitsOf(overrides) }, now)("opus")
    assert.ok(evidence.unknown, name)
    assert.equal(evidence.windows.length, count, name)
    // 모름 이유가 함께 있어도 다 쓴 창이 있으면 그 모델을 피한다
    const choice = chooseWithinLimits(
      { model: "opus" },
      () => [{ model: "other" }],
      ({ model }) => (model === "opus" ? evidence : { windows: [] }),
      now,
    )
    assert.ok("chosen" in choice)
    assert.equal(choice.chosen.model, count ? "other" : "opus", name)
  }
})

test("Claude 는 셸에 별도 인증 환경이 있으면 계정 한도를 쓰지 않는다", () => {
  for (const key of AUTH_ENV) {
    process.env[key] = "fake-override"
    try {
      assert.ok(readClaudeLimits(CLAUDE, { claude: limitsOf() }, now)("opus").unknown, key)
    } finally {
      delete process.env[key]
    }
  }
})

test("바깥 셸에 인증 환경 변수가 모두 있어도 한도 고정 입력을 불러오면 없을 때와 같은 한도를 읽는다", async () => {
  const rateLimits = { claude: limitsOf() }
  const read = () => readClaudeLimits(CLAUDE, rateLimits, now)("opus")
  const expected = read()
  assert.equal(expected.unknown, undefined)
  try {
    for (const key of AUTH_ENV) process.env[key] = "outer-shell"
    assert.ok(read().unknown)
    // 쿼리를 붙이면 모듈을 새로 불러와, 바깥 변수가 있는 셸에서 테스트 파일을 시작한 때와 같다
    await import("../../tests/fixtures/usage-limits.ts?outer-shell")
    assert.deepEqual(
      AUTH_ENV.filter((key) => key in process.env),
      [],
    )
    assert.deepEqual(read(), expected)
  } finally {
    for (const key of AUTH_ENV) delete process.env[key]
  }
})

test("계정 목록에 한 제공자가 없거나 오류여도 다른 제공자의 선택은 그대로다", () => {
  const codex = { activeAccountId: null, systemDefault: {} }
  for (const data of [{ codex }, { codex, claude: { activeAccountId: 7 } }, { codex, rateLimits: null }]) {
    assert.equal(selectedCodexAccount(data).failure, null)
    assert.equal(selectedClaudeAccount("/nonexistent", data), null)
  }
  assert.ok(selectedCodexAccount({ claude: { activeAccountId: null } }).failure)
  assert.ok(selectedCodexAccount(null).failure)
})

test("Codex 는 선택 계정의 첫 턴에서 창 길이별 최신 값만 읽는다", (t) => {
  const root = tempDir("codex-limits-", t)
  rollout(
    root,
    "first",
    [
      session(),
      started,
      token(time(-10_000), { limit_id: "codex", primary: window(100, future), secondary: window(100, future, 300) }),
      turn("task_complete"),
      started,
      token(iso, { primary: window(100, future) }),
    ],
    "2000/01/01",
  )
  const second = rollout(root, "second", [
    session(),
    started,
    token(time(-2000), { limit_id: "codex", primary: window(99.9, future), secondary: window(88, future, 5) }),
    token(time(-1000), { limit_id: "codex", primary: window(0, future, 5), secondary: { window_minutes: 10080 } }),
  ])
  appendFileSync(second, '{"type":')
  rollout(root, "other", [session("other-account"), started, token(iso, { primary: window(100, future) })])
  rollout(root, "no-turn", [session(), token(iso, { primary: window(100, future) })])
  rollout(root, "missing-creator", [{ type: "session_meta", payload: {} }, started, token(iso, { primary: window(100, future) })])
  const read = readCodexLimits(root, CREATOR, now)
  const windows = read("gpt-6.2-sol").windows
  assert.deepEqual(windows.map(({ label, used }) => [label, used]).sort(), [
    ["5시간", 100],
    ["주간", 99.9],
  ])
  assert.ok(readCodexLimits(root, CREATOR, now, { bytes: 4, milliseconds: 3000 })("gpt-6.2-sol").unknown?.includes("탐색 한도"))
  assert.ok(readCodexLimits(root, CREATOR, now, { bytes: 100000, milliseconds: 0 })("gpt-6.2-sol").unknown?.includes("탐색 한도"))
})

test("Codex 모델 전용 값과 걸림 표시는 적용 대상을 확인한다", (t) => {
  const root = tempDir("codex-scoped-", t)
  rollout(root, "limits", [
    session(),
    started,
    token(iso, { limit_id: "codex", primary: window(0, future), rate_limit_reached_type: "workspace_owner_credits_depleted" }),
    token(iso, { limit_id: "codex_bengalfox", limit_name: "GPT-5.3-Codex-Spark", secondary: window(99, future), rate_limit_reached_type: "rate_limit_reached" }),
    token(iso, { limit_id: "base_model_inference", limit_name: "gpt-reserve", primary: window(100, future) }),
    token(iso, { limit_id: "codex_other", primary: window(100, future) }),
  ])
  const read = readCodexLimits(root, CREATOR, now)
  assert.equal(exhaustedWindows(read("gpt-6-luna").windows, now).length, 0)
  assert.equal(exhaustedWindows(read("gpt-5.3-codex-spark").windows, now).length, 1)
  assert.equal(exhaustedWindows(read("gpt-reserve").windows, now).length, 1)
  assert.ok(read("gpt-5.3-codex-sonic").unknown)
})

// 2026-12-18 에 크레딧이 소진된 계정의 실제 기록과 같은 꼴이다
const CREDITS_DEPLETED = {
  limit_id: "premium",
  limit_name: null,
  primary: null,
  secondary: null,
  credits: { has_credits: false, unlimited: false, balance: null },
  rate_limit_reached_type: "workspace_member_credits_depleted",
}

test("풀리는 시각을 모르는 소진은 걸림 표시가 있을 때만 소진이고, 이유와 거부 안내에 시각을 모른다고 적는다", () => {
  const credits = { label: "크레딧", used: null, resetsAt: null, reached: true }
  assert.equal(exhaustedWindows([credits], now).length, 1)
  assert.equal(exhaustedWindows([{ ...credits, reached: false }], now).length, 0)
  const only = [{ model: "a", windows: [credits] }]
  assert.deepEqual(refusalLines(only), ["USAGE-LIMIT 한도: a 크레딧 소진, 풀리는 시각 모름", "USAGE-RESET 풀리는 시각을 모른다"])
  const mixed = refusalLines([...only, { model: "b", windows: [{ label: "주간", used: 100, resetsAt: now + 5 }] }])
  assert.equal(mixed.at(-1), `USAGE-RESET 가장 먼저 풀리는 시각 ${time(5)}`)
  const alerted = refusalLines(only.map((entry) => ({ ...entry, windows: entry.windows.map((window) => ({ ...window, alertedAt: Date.parse(time(5)) })) })))
  assert.deepEqual(alerted, [`USAGE-LIMIT 한도: a 크레딧 소진, Orca 경보의 초기화 시각 ${time(5)}`, `USAGE-RESET Orca 경보의 초기화 시각 ${time(5)}(그때 풀렸는지 확인한다)`])
})

test("크레딧 소진 기록을 소진으로 보고, 모델 전용 한도에는 적용하지 않는다", (t) => {
  const root = tempDir("codex-credits-", t)
  rollout(root, "before", [session(), started, token(time(-5000), { limit_id: "codex", primary: window(40, future) })])
  rollout(root, "depleted", [session(), started, token(time(-1000), CREDITS_DEPLETED)])
  const read = readCodexLimits(root, CREATOR, now)
  for (const model of ["gpt-6.2-sol", "gpt-6.3-astra"]) {
    const exhausted = exhaustedWindows(read(model).windows, now)
    assert.deepEqual(
      exhausted.map(({ label, resetsAt }) => [label, resetsAt]),
      [["크레딧", null]],
    )
  }
  assert.ok(read("gpt-5.3-codex-spark").unknown)
})

test("정상 기록의 has_credits: false 는 소진이 아니다", (t) => {
  const root = tempDir("codex-no-credits-", t)
  rollout(root, "normal", [session(), started, token(iso, { limit_id: "codex", primary: window(40, future), credits: CREDITS_DEPLETED.credits, rate_limit_reached_type: null })])
  assert.equal(exhaustedWindows(readCodexLimits(root, CREATOR, now)("gpt-6.2-sol").windows, now).length, 0)
})

test("크레딧 소진 뒤의 기록에 정상 창이 보이면 소진을 푼다", (t) => {
  const root = tempDir("codex-refilled-", t)
  rollout(root, "depleted", [session(), started, token(time(-5000), CREDITS_DEPLETED)])
  rollout(root, "refilled", [session(), started, token(time(-1000), { limit_id: "codex", primary: window(3, future) })])
  const read = readCodexLimits(root, CREATOR, now)("gpt-6.2-sol")
  assert.equal(exhaustedWindows(read.windows, now).length, 0)
  assert.equal(read.unknown, undefined)
})

test("limit-clear 시각까지의 크레딧 소진은 풀고, 그 뒤에 다시 소진되면 소진으로 본다", (t) => {
  const root = tempDir("codex-cleared-", t)
  rollout(root, "depleted", [session(), started, token(time(-5000), CREDITS_DEPLETED)])
  const exhausted = (clearedAt: number) => exhaustedWindows(readCodexLimits(root, CREATOR, now, undefined, clearedAt)("gpt-6.2-sol").windows, now).length
  assert.equal(exhausted(now - 6000), 1)
  assert.equal(exhausted(now - 1000), 0)
})

// 파일은 최근에 고친 것부터 읽는다. 큰 옛 기록에서 바이트 상한에 닿게 한다
function scanLimited(root: string, recent: unknown, recentDelta: number, oldDelta: number) {
  const first = rollout(root, "recent", [session(), started, token(time(recentDelta), recent)])
  const old = rollout(root, "old", [session(), { type: "event_msg", payload: { type: "noise", text: "x".repeat(50_000) } }, started])
  utimesSync(first, new Date(now), new Date(now))
  utimesSync(old, new Date(now + oldDelta), new Date(now + oldDelta))
  return readCodexLimits(root, CREATOR, now, { milliseconds: 3000, bytes: 20_000 })("gpt-6.2-sol")
}

test("기록이 많아 탐색 상한에 닿아도 남은 파일보다 늦은 크레딧 소진은 소진으로 본다", (t) => {
  const read = scanLimited(tempDir("codex-scan-newer-", t), CREDITS_DEPLETED, -1000, -60_000)
  assert.equal(exhaustedWindows(read.windows, now).length, 1)
  assert.equal(read.unknown, undefined)
})

test("탐색 상한에 닿았고 남은 파일에 더 늦은 기록이 있을 수 있으면 소진을 확정하지 않는다", (t) => {
  const read = scanLimited(tempDir("codex-scan-older-", t), CREDITS_DEPLETED, -60_000, -1000)
  assert.deepEqual(read.windows, [])
  assert.match(read.unknown ?? "", /탐색 한도/)
})

test("크레딧 소진 뒤 8일 동안 새 기록이 없어도 소진을 유지하고, 그 사이 정상 창이 보인 계정은 풀린 것으로 본다", (t) => {
  const DAY = 24 * 60 * 60_000
  const aged = (root: string, name: string, limits: unknown, days: number) => {
    const file = rollout(root, name, [session(), started, token(time(-days * DAY), limits)])
    utimesSync(file, new Date(now - days * DAY), new Date(now - days * DAY))
  }
  const root = tempDir("codex-aged-", t)
  aged(root, "depleted", CREDITS_DEPLETED, 8)
  assert.equal(exhaustedWindows(readCodexLimits(root, CREATOR, now)("gpt-6.2-sol").windows, now).length, 1)
  aged(root, "refilled", { limit_id: "codex", primary: window(3, future) }, 7.5)
  const refilled = readCodexLimits(root, CREATOR, now)("gpt-6.2-sol")
  assert.deepEqual(refilled.windows, [], "7일이 지난 사용률 창은 한도 자료로 쓰지 않는다")
  assert.ok(refilled.unknown)
})
