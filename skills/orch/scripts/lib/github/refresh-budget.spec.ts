import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { withLocker } from "../flock.ts"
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

for (const scenario of ["거절", "응답 유실", "비용 초과", "경합"]) {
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
              if (!q) return ok({ resources: { graphql: { limit: 300, remaining: 200, reset: 1000 } } })
              calls++
              if (scenario === "거절") return { ...ok({}), code: 1, stderr: "HTTP 429" }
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
              await assert.rejects(round("a"))
              now += 1500
              await assert.rejects(round("b"))
              assert.equal(calls, 1)
            }
          },
        ),
    )
  })
}
