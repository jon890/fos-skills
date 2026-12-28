import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { withLocker } from "../flock.ts"
import { withGhCaller } from "./gh-caller.ts"
import { recordResponse } from "./gh-counters.ts"
import { HEADER_SHARE, machineAccountKey, recordBudget } from "./gh-rate-limit.ts"
import { withOutside } from "./outside.ts"
import { canReserve, refreshBudget, type RefreshBudget, HOUR } from "./refresh-budget.ts"

test("저장소와 인증을 합친 한 시간 예산과 인증별 남은 10%를 지킨다", () => {
  const budget = { limit: 5000, remaining: 501, reset: 10000 }
  const used = [{ account: "a", limit: 3000, at: 0, points: 29 }]
  assert.equal(canReserve(used, budget, "b", 1, 2), false)
  assert.equal(canReserve(used, budget, "a", 1, 1), false)
  assert.equal(canReserve(used, budget, "b", 1, 1), true)
  assert.equal(canReserve(used, budget, "a", HOUR, 1), true)
  assert.equal(canReserve([], budget, "a", 10000000, 1), false)
})

test("시간당 상한에 세지 않는 호출은 상한이 차도 나가지만 실제로 남은 10%는 지키고, 다른 호출의 몫을 줄이지 않는다", () => {
  const budget = { limit: 5000, remaining: 4000, reset: 10000 }
  const full = [{ account: "a", limit: 5000, at: 0, points: 50 }]
  assert.equal(canReserve(full, budget, "a", 1, 1), false)
  assert.equal(canReserve(full, budget, "a", 1, 1, "graphql", true), true)
  assert.equal(canReserve(full, { ...budget, remaining: 550 }, "a", 1, 1, "graphql", true), false)
  assert.equal(canReserve([{ account: "a", limit: 5000, at: 0, points: 50, uncounted: true }], budget, "b", 1, 50), true)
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
  writeFileSync(process.env.ORCH_MACHINE_CONFIG, JSON.stringify({ limits: { github_graphql_reserve: 2000, github_rest_reserve: 2000 } }))
  let now = Date.now()
  const reset = Math.floor(now / 1000) + 1800
  const head = (resource: string) =>
    `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: 3500\r\nX-Ratelimit-Remaining: 1500\r\nX-Ratelimit-Reset: ${reset}\r\nX-Ratelimit-Resource: ${resource}\r\n\r\n`
  recordResponse(root, machineAccountKey(process.env), "github.com", "api graphql", head("graphql"), now)
  let calls = 0
  const sent: string[] = []
  const round = (id: string, caller: string, ask: (budget: RefreshBudget) => Promise<unknown> = (budget) => budget.query("query", "batch", 1)) => {
    // 회차 사이의 간격
    now += 1500
    return withGhCaller(caller, () =>
      ask(
        refreshBudget(
          ".",
          id,
          now + 50_000,
          () => {},
          root,
          () => now,
        ),
      ),
    )
  }
  const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
  await withLocker(
    async (_, fn) => fn(),
    () =>
      withOutside(
        {
          refreshPage(q) {
            if (!q) return ok({ resources: { graphql: { limit: 5000, remaining: 1500, reset }, core: { limit: 5000, remaining: 1500, reset } } })
            calls++
            return ok({ data: { rateLimit: { cost: 1 } } })
          },
          refreshRest(args) {
            sent.push(args.at(-1)!)
            return { ...ok({}), stdout: `${head("core")}{}` }
          },
        },
        async () => {
          await assert.rejects(round("a", "board auto-refresh"), /GH-RESERVED \S+ graphql: /)
          assert.equal(calls, 0)
          await round("b", "board refresh")
          assert.equal(calls, 1)
          // 이슈를 닫는 회차의 REST 도 조회만 쉬고 쓰기는 보낸다
          const read = (n: number) => (budget: RefreshBudget) => budget.rest([`repos/o/r/issues/${n}`])
          await round("c", "board auto-refresh", read(1))
          await assert.rejects(round("d", "board auto-refresh", read(2)), /GH-RESERVED \S+ core: /)
          await round("d", "board auto-refresh", (budget) => budget.rest(["-X", "PATCH", "repos/o/r/issues/2", "-f", "state=closed"]))
          await round("e", "board refresh", read(3))
          assert.deepEqual(sent, ["repos/o/r/issues/1", "state=closed", "repos/o/r/issues/3"])
        },
      ),
  )
})

test("알려 준 시각이 지난 자동 회차를 시간당 예산이 막으면, 예산이 돌아온 뒤에 한 번 읽는다", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "refresh-"))
  const saved = process.env.ORCH_MACHINE_CONFIG
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_CONFIG
    else process.env.ORCH_MACHINE_CONFIG = saved
    rmSync(root, { recursive: true, force: true })
  })
  process.env.ORCH_MACHINE_CONFIG = join(root, "config.json")
  writeFileSync(process.env.ORCH_MACHINE_CONFIG, JSON.stringify({ limits: { github_graphql_reserve: 2000 } }))
  const account = machineAccountKey(process.env)
  let now = Date.now()
  let reset = Math.floor(now / 1000) + 600
  const short = () => {
    const head = `HTTP/2.0 200 OK\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Used: 3500\r\nX-Ratelimit-Remaining: 1500\r\nX-Ratelimit-Reset: ${reset}\r\nX-Ratelimit-Resource: graphql\r\n\r\n`
    recordResponse(root, account, "github.com", "api graphql", head, now)
  }
  let calls = 0
  const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
  const round = () => {
    now += 1500
    const budget = refreshBudget(
      ".",
      "a",
      now + 50_000,
      () => {},
      root,
      () => now,
    )
    return withGhCaller("board auto-refresh", () => budget.query("query", "batch", 1))
  }
  short()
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
          await assert.rejects(round(), /GH-RESERVED/)
          // 다른 회차가 새 창의 모자란 값을 받았고, 한 시간 예산도 이미 다 썼다
          now += 11 * 60_000
          reset += 3600
          short()
          const spent = { at: now - HOUR + 25_000, points: 50, account, limit: 5000 }
          writeFileSync(join(root, "refresh-github.com.json"), JSON.stringify({ entries: [spent], queue: [], pause: 0, last: 0, blocked: [] }))
          await assert.rejects(round(), /예산/)
          assert.equal(calls, 0)
          now += 30_000
          await round()
          assert.equal(calls, 1)
          await assert.rejects(round(), /GH-RESERVED/)
          assert.equal(calls, 1)
        },
      ),
  )
})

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

test("보낸 뒤 이어서 할 호출의 시간이나 몫이 없으면 쓰기를 보내지 않고, 보내도 되는지는 그다음에 묻는다", async (t) => {
  await shared(
    t,
    async (round) => {
      const budget = round("a")
      await budget.query("q", "batch", 1)
      // 한도를 확인한 호출도 여기에 센다
      const before = budget.stats.rest
      const after = { ms: 1000, shape: "batch", points: 2, rest: 1 }
      let asked = 0
      const ready = () => void asked++
      // 한도 300 의 1% 는 3 이다. 조회 1점을 이미 썼다
      for (const more of [{ ms: 10 * HOUR }, { points: 3 }, { rest: 3 }, { share: "conditions" as const }])
        await assert.rejects(budget.rest(["repos/x"], { after: { ...after, ...more }, ready }), /확인할 시간이나 조회 몫/)
      assert.equal(asked, 0)
      const stop = () => {
        throw new Error("꺼졌다")
      }
      await assert.rejects(budget.rest(["repos/x"], { after, ready: stop }), /꺼졌다/)
      assert.equal(budget.stats.rest, before)
      await budget.rest(["repos/x"], { after, ready })
      assert.deepEqual([asked, budget.stats.rest], [1, before + 1])
    },
    300,
  )
})

test("이미 보낸 쓰기를 확인하는 조회는 따로 둔 몫이 찼어도 보내지만 시간당 1% 는 지킨다", async (t) => {
  await shared(
    t,
    async (round) => {
      const budget = round("a")
      // 한도 400 의 몫은 2 이고 1% 는 4 다
      await budget.query("q", "batch", 1, "conditions")
      await assert.rejects(budget.query("q", "batch", 1, "conditions"), /시간당 몫/)
      await budget.query("q", "batch", 1, "conditions", true)
      await budget.query("q", "batch", 1, "conditions", true)
      await assert.rejects(budget.query("q", "batch", 1, "conditions", true), /시간당 예산/)
    },
    400,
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
