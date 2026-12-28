import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { withLocker } from "../flock.ts"
import { withGhCaller } from "./gh-caller.ts"
import { recordResponse } from "./gh-counters.ts"
import { machineAccountKey } from "./gh-rate-limit.ts"
import { withOutside } from "./outside.ts"
import { canReserve, refreshBudget, HOUR } from "./refresh-budget.ts"

test("저장소와 인증을 합친 한 시간 예산과 인증별 남은 10%를 지킨다", () => {
  const budget = { limit: 5000, remaining: 501, reset: 10000 }
  const used = [{ account: "a", limit: 3000, at: 0, points: 29 }]
  assert.equal(canReserve(used, budget, "b", 1, 2), false)
  assert.equal(canReserve(used, budget, "a", 1, 1), false)
  assert.equal(canReserve(used, budget, "b", 1, 1), true)
  assert.equal(canReserve(used, budget, "a", HOUR, 1), true)
  assert.equal(canReserve([], budget, "a", 10000000, 1), false)
})

// 거절과 비용 초과는 한도를 넉넉히 둔다. 작으면 예산 부족이 먼저 막아 중단 표시를 확인하지 못한다
const refusals = {
  "HTTP 429 거절": { code: 1, body: {}, stderr: "HTTP 429" },
  "errors 로 온 거절": { code: 0, body: { errors: [{ type: "RATE_LIMITED" }] }, stderr: "" },
  "message 만 온 200 거절": { code: 0, body: { message: "You have exceeded a secondary rate limit." }, stderr: "" },
}
for (const scenario of [...Object.keys(refusals), "응답 유실", "비용 초과", "경합"]) {
  test(scenario + " 뒤 다른 회차가 예약과 대기 순서를 지킨다", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "refresh-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    let now = 10000,
      calls = 0,
      starts = 0
    const round = (id: string) =>
      refreshBudget(
        ".",
        id,
        50000,
        () => starts++,
        root,
        () => now,
      ).query("query", "batch", 1)
    const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
    await withLocker(
      async (_, fn) => fn(),
      () =>
        withOutside(
          {
            refreshPage(q) {
              if (!q)
                return ok({ resources: { graphql: scenario === "응답 유실" || scenario === "경합" ? { limit: 300, remaining: 200, reset: 1000 } : { limit: 5000, remaining: 4000, reset: 1000 } } })
              calls++
              const refusal = refusals[scenario]
              if (refusal) return { ...ok(refusal.body), code: refusal.code, stderr: refusal.stderr }
              if (scenario === "응답 유실") throw new Error("유실")
              return ok({ data: { rateLimit: { cost: scenario === "비용 초과" ? 3 : 1 } } })
            },
          },
          async () => {
            if (scenario === "경합") {
              await round("a")
              await assert.rejects(round("b"), /차례/)
              now += 1500
              await assert.rejects(round("a"), /차례/)
              await round("b")
              assert.equal(starts, 2)
            } else {
              await assert.rejects(round("a"), refusals[scenario] ? /거절해/ : undefined)
              now += 1500
              await assert.rejects(round("b"), scenario === "응답 유실" ? /예산/ : /중단 표시/)
              assert.equal(calls, 1)
            }
          },
        ),
    )
  })
}

test("보드의 자동 새로 고침은 다른 서비스의 몫보다 적게 남으면 쉬고, 사람이 부른 새로 고침은 나간다", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "refresh-"))
  const saved = process.env.ORCH_MACHINE_CONFIG
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = saved
    rmSync(root, { recursive: true, force: true })
  })
  process.env.ORCH_MACHINE_CONFIG = join(root, "config.json")
  writeFileSync(process.env.ORCH_MACHINE_CONFIG, JSON.stringify({ limits: { github_graphql_reserve: 2000 } }))
  const now = Date.now()
  const reset = Math.floor(now / 1000) + 1800
  const head = `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: 3500\r\nX-Ratelimit-Remaining: 1500\r\nX-Ratelimit-Reset: ${reset}\r\nX-Ratelimit-Resource: graphql\r\n\r\n`
  recordResponse(root, machineAccountKey(process.env), "github.com", "api graphql", head, now)
  let calls = 0
  const round = (id: string, caller: string) =>
    withGhCaller(caller, () =>
      refreshBudget(
        ".",
        id,
        now + 50_000,
        () => {},
        root,
        () => now,
      ).query("query", "batch", 1),
    )
  const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
  await withLocker(
    async (_, fn) => fn(),
    () =>
      withOutside(
        {
          refreshPage(q) {
            if (!q) return ok({ resources: { graphql: { limit: 5000, remaining: 1500, reset } } })
            calls++
            return ok({ data: { rateLimit: { cost: 1 } } })
          },
        },
        async () => {
          await assert.rejects(round("a", "board auto-refresh"), /GH-RESERVED \S+ graphql: /)
          assert.equal(calls, 0)
          await round("b", "board refresh")
          assert.equal(calls, 1)
        },
      ),
  )
})
