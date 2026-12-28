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

// 회차마다 장부를 나눠 쓰는 가짜 GitHub 와 시계. 기다리면 시계만 옮긴다
async function shared(
  t: { after: (fn: () => void) => void },
  scenario: (round: (id: string, wait?: boolean, deadline?: number) => ReturnType<typeof refreshBudget>, clock: { now: number; waited: number; onWait?: () => Promise<unknown> }) => Promise<void>,
  limit = 5000,
) {
  const root = mkdtempSync(join(tmpdir(), "refresh-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const clock: { now: number; waited: number; onWait?: () => Promise<unknown> } = { now: 10000, waited: 0 }
  const answer = (status: number, data: unknown) => ({ code: 0, stdout: `HTTP/2.0 ${status} x\r\n\r\n${JSON.stringify(data)}`, stderr: "", timedOut: false })
  const bucket = { limit, remaining: limit - 1, reset: 1000 }
  const pause = async (ms: number) => {
    clock.now += ms
    clock.waited++
    await clock.onWait?.()
  }
  await withLocker(
    async (_, fn) => fn(),
    () =>
      withOutside(
        {
          refreshPage: (q) => answer(200, q ? { data: { rateLimit: { cost: 1 } } } : { resources: { graphql: bucket, core: bucket } }),
          refreshRest: ([path]) => {
            if (path === "글") return answer(200, { body: "API rate limit exceeded 를 고친다" })
            if (path === "잠김") return answer(403, { message: "locked" })
            if (path === "한도") return answer(403, { message: "You have exceeded a secondary rate limit" })
            return answer(path === "없음" ? 404 : 201, { id: 1 })
          },
        },
        () =>
          scenario(
            (id, wait = false, deadline = 60000) =>
              refreshBudget(
                ".",
                id,
                deadline,
                () => {},
                root,
                () => clock.now,
                wait,
                pause,
              ),
            clock,
          ),
      ),
  )
}

test("사람이 부른 회차는 다른 저장소의 조회가 끝나길 기다렸다가 자동 회차보다 먼저 읽고, 자동 회차는 바로 끝낸다", async (t) => {
  await shared(t, async (round, clock) => {
    await round("a").query("q", "batch", 1)
    await assert.rejects(round("b").query("q", "batch", 1), /차례/)
    assert.equal(clock.waited, 0)
    await round("me", true).query("q", "batch", 1)
    assert.equal(clock.waited, 2)
    clock.now += 1500
    await round("b").query("q", "batch", 1)
  })
})

test("사람이 부른 회차도 시한 안에 차례가 오지 않으면 끝난다", async (t) => {
  await shared(t, async (round, clock) => {
    const busy = round("a")
    await busy.query("q", "batch", 1)
    // 다른 저장소가 쉬지 않고 읽는다
    clock.onWait = () => busy.rest(["repos/x"]).catch(() => {})
    await assert.rejects(round("me", true, 13000).query("q", "batch", 1), /차례|시한/)
    assert.ok(clock.now <= 13000)
  })
})

test("REST 쓰기는 조회와 다른 한도로 한 번씩 예약하고 예산을 넘으면 보내지 않는다", async (t) => {
  await shared(
    t,
    async (round) => {
      const budget = round("a")
      await budget.query("q", "batch", 1)
      assert.deepEqual(await budget.rest(["없음"]), { status: 404, body: { id: 1 } })
      await budget.rest(["repos/x"])
      await budget.rest(["repos/x"])
      // 한도 300 의 1% 는 3 이다
      await assert.rejects(budget.rest(["repos/x"]), /예산/)
      // 조회 한도는 따로 센다
      await budget.query("q", "batch", 1)
    },
    300,
  )
})

test("REST 응답 본문의 글이나 권한 거절로는 멈추지 않고 한도 거절일 때만 모든 회차를 멈춘다", async (t) => {
  await shared(t, async (round, clock) => {
    const budget = round("a")
    assert.equal((await budget.rest(["글"])).status, 200)
    assert.equal((await budget.rest(["잠김"])).status, 403)
    await assert.rejects(budget.rest(["한도"]), /거절해/)
    clock.now += 1500
    await assert.rejects(round("b").query("q", "batch", 1), /중단 표시/)
  })
})

// 호출 한도를 끈 서버는 rate_limit 이 404 이고 본문의 rateLimit 이 null 이다. 헤더에는 한도 값이 남아 다른 조회가 공유한다
for (const header of [true, false]) {
  for (const host of ["ghe.example.com", "github.com"]) {
    const failed = host === "github.com"
    test(`rateLimit 이 null 인 ${host} 응답은 ${failed ? "실패다" : "받는다"}: 공유 한도 값이 ${header ? "있다" : "없다"}`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "refresh-"))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      let now = 10000
      if (header) recordBudget(root, machineAccountKey(process.env), host, { graphql: { limit: 5000, remaining: 5000, reset: 1000 } }, now, HEADER_SHARE)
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
          undefined,
          undefined,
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
              assert.equal(asked.limit, header ? 0 : 2)
            },
          ),
      )
    })
  }
}
