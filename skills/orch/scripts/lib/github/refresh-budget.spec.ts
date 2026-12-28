import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { withLocker } from "../flock.ts"
import { withOutside } from "./outside.ts"
import { HEADER_SHARE, machineAccountKey, recordBudget } from "./gh-rate-limit.ts"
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

// 호출 한도를 끈 서버는 rate_limit 이 404 이고 본문의 rateLimit 이 null 이다. 헤더에는 한도 값이 남아 다른 조회가 공유한다
for (const shared of [true, false]) {
  for (const host of ["ghe.example.com", "github.com"]) {
    const failed = host === "github.com"
    test(`rateLimit 이 null 인 ${host} 응답은 ${failed ? "실패다" : "받는다"}: 공유 한도 값이 ${shared ? "있다" : "없다"}`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "refresh-"))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      let now = 10000
      if (shared) recordBudget(root, machineAccountKey(process.env), host, { graphql: { limit: 5000, remaining: 5000, reset: 1000 } }, now, HEADER_SHARE)
      const asked = { limit: 0, query: 0 }
      const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
      const off = {
        code: 1,
        stdout: "HTTP/2.0 404 Not Found\n\n" + JSON.stringify({ message: "Rate limiting is not enabled." }),
        stderr: "gh: Rate limiting is not enabled. (HTTP 404)",
        timedOut: false,
      }
      const round = (id: string) =>
        refreshBudget(
          ".",
          id,
          50000,
          () => {},
          root,
          () => now,
          host,
        )
      await withLocker(
        async (_, fn) => fn(),
        () =>
          withOutside(
            {
              refreshPage(q) {
                if (!q) {
                  asked.limit++
                  // github.com 은 rate_limit 이 값을 주는데 본문만 null 인 경우를 본다
                  return failed ? ok({ resources: { graphql: { limit: 5000, remaining: 5000, reset: 1000 } } }) : off
                }
                asked.query++
                return ok({ data: { rateLimit: null } })
              },
            },
            async () => {
              const first = round("a")
              if (failed) {
                await assert.rejects(first.query("query", "batch", 1), /조회 비용 미확인/)
                return
              }
              // 한 회차에서 두 번, 다음 회차에서 한 번 더 읽는다
              await first.query("query", "batch", 1)
              await first.query("query", "batch", 1)
              now += 1500
              const second = round("b")
              await second.query("query", "batch", 1)
              assert.deepEqual([first.stats.graphql, first.stats.points, second.stats.graphql], [2, 4, 1])
              assert.equal(asked.query, 3)
              assert.equal(asked.limit, shared ? 0 : 2)
            },
          ),
      )
    })
  }
}
