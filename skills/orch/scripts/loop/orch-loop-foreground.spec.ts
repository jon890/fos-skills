// orch-loop.ts 의 --foreground 부모가 틱을 돌리며 하는 일을 본다. 생존 타이머, 틱의 실패, 틱 뒤의 모델 감지, 옆 폴더다.
// 프로세스를 띄우지 않는다. 부모와 틱 모두 이 테스트 프로세스에서 돈다(tests/helpers/loop-harness.ts).
// --once 없는 루프는 Run r 의 등록을 지우면 다음 틱 전에 LOOP-EMPTY 로 끝난다. 테스트는 그렇게 루프를 끝낸다.
// 신호와 --repo 폴더 삭제로 끝낼지와 그때의 정리 차례는 orch-loop-process.spec.ts 가 본다. 틱 자식이 별도 프로세스라 그 안의 동기 조회가 부모를 막지 않는 것은 운영체제 동작으로 보고 테스트하지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { describe, test } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { inProcessTick } from "../../tests/helpers/loop-inproc.ts"
import { config, events, logText, loop, loopState, once, orchFile, repo, script, tmp, useLoopHarness } from "../../tests/helpers/loop-harness.ts"
import type { Json, Result } from "../../tests/helpers/loop-harness.ts"
import type { TickRunner } from "./lifecycle.ts"

useLoopHarness()

// ready 가 참이 될 때까지 50ms 마다 본다
async function until(ready: () => boolean, label: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ready()) {
    assert.ok(Date.now() < deadline, label)
    await sleep(50)
  }
}

// 도는 루프를 Run r 의 등록을 지워 끝낸다. 다음 틱 전에 LOOP-EMPTY 로 0 이다
async function finish(running: Promise<Result>): Promise<Result> {
  rmSync(orchFile("state", "loop-runs", "r.json"), { force: true })
  const r = await running
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^LOOP-EMPTY /m)
  return r
}

describe("생존 타이머", () => {
  test("정리가 도는 동안에도 alive_at 이 바뀌고 last_tick 은 그대로다", async () => {
    // 0.6초 걸리는 정리. 기다리는 동안 이 프로세스의 생존 타이머가 돈다
    const sweep = script("slow-sweep", async () => {
      await sleep(600)
      return {}
    })
    let settled = false
    const running = loop(["--run", "r", "--foreground", "--once"], { CLEANUP_SWEEP: sweep, ORCH_LOOP_ALIVE_SEC: "0.05" }).finally(() => (settled = true))
    const samples: Json[] = []
    while (!settled) {
      const state = loopState()
      if (state) samples.push(state)
      await sleep(50)
    }
    assert.equal((await running).code, 0)
    const distinct = new Set(samples.filter((state) => state.last_tick === null).map((state) => state.alive_at))
    // 처음 쓴 값과 그 뒤 두 번 이상 바뀐 값
    assert.ok(distinct.size >= 3, JSON.stringify([...distinct]))
  })
})

describe("루프가 띄운 명령의 표시", () => {
  test("루프가 부른 정리는 루프에서 왔다는 표시를 받아, 띄운 세션의 옛 기준 폴더를 지금 세션의 것으로 보지 않는다", async () => {
    let seen: string | undefined
    const sweep = script("marked-sweep", async () => {
      seen = process.env.ORCH_FROM_LOOP
      return {}
    })
    assert.equal((await loop(["--run", "r", "--foreground", "--once"], { CLEANUP_SWEEP: sweep })).code, 0)
    assert.equal(seen, "1")
  })
})

describe("틱의 실패", () => {
  test("결과 줄 없이 3 으로 끝나면 errors.tick 과 WATCH-ERROR tick 한 줄이고 다음 틱은 그대로 돈다", async () => {
    config({ pipeline: { tick_sec: 0.2 } })
    // 두 번째 틱까지는 결과 줄 없이 3 으로 끝나고 세 번째부터 실제 틱이 돈다
    let n = 0
    const tick: TickRunner = async (args, opts) => (++n <= 2 ? { code: 3, stdout: "결과 없이 끝난다\n", stderr: "", timedOut: false } : inProcessTick(args, opts))
    const running = loop(["--run", "r", "--foreground"], {}, tick)
    const seen: Json[] = []
    await until(() => {
      const state = loopState()
      if (state && Number(state.ticks) >= 1 && seen.length === 0) seen.push(state)
      if (state && Number(state.ticks) >= 3) seen.push(state)
      return seen.length === 2
    }, "틱이 세 번 돌지 않았다")
    await finish(running)
    const [first, third] = seen
    assert.equal((first.errors as Json)["tick@r"], "종료 코드 3")
    assert.equal(first.last_tick, null)
    // 같은 이유로 두 번 끝났지만 알림은 한 줄이다
    assert.deepEqual(
      events().map((line) => line.text),
      ["tick: 종료 코드 3"],
    )
    // 세 번째 틱은 성공했다
    assert.equal((third.errors as Json)["tick@r"], null)
    assert.ok(!Number.isNaN(Date.parse(String(third.last_tick))), String(third.last_tick))
    assert.match(logText(), /^결과 없이 끝난다$/m)
  })

  // 감지 자체는 model-watch.spec.ts 가 본다. 여기서는 루프 부모가 틱 뒤에 watchModels 를 부르고 알림을 loop.log 에 남기는지 본다
  test("--once 가 아닌 루프는 틱 뒤에 모델 감지를 불러 새 모델을 MODEL-NEW 로 남긴다", async () => {
    config({ pipeline: { tick_sec: 0.2 } })
    const models = [
      { slug: "gpt-6.2-sol", visibility: "list", description: "Fast.", supported_reasoning_levels: [{ effort: "medium" }] },
      { slug: "gpt-6.2-astra", visibility: "list", description: "Most capable.", supported_reasoning_levels: [{ effort: "medium" }] },
    ]
    // node 로 쓴 가짜 codex. 하네스가 같은 프로세스에서 평가한다
    const codex = linkBin(join(tmp, "codex-bin"), "codex", `console.log(${JSON.stringify(JSON.stringify({ models }))})`)
    const running = loop(["--run", "r", "--foreground"], { CODEX_BIN: codex })
    await until(() => /^MODEL-NEW gpt-6\.2-astra Most capable\.$/m.test(logText()), "MODEL-NEW 가 loop.log 에 없다")
    await finish(running)
    const watch = JSON.parse(readFileSync(join(tmp, "machine", "model-watch.json"), "utf8"))
    assert.deepEqual(watch.found, ["gpt-6.2-astra"])
    assert.deepEqual(watch.repos[repo].announced, ["gpt-6.2-astra"])
    assert.ok(existsSync(join(tmp, "machine", "routing-policy.json")) || /ROUTING-POLICY-FAIL/.test(logText()))
  })

  test("--once 는 routing-policy.json 을 만들지 않는다", async () => {
    await once()
    assert.equal(existsSync(join(tmp, "machine", "routing-policy.json")), false)
  })
})

describe("대상 폴더", () => {
  test("옆 폴더가 사라져도 루프는 계속 돈다", async () => {
    config({ pipeline: { tick_sec: 0.2 } })
    const sibling = join(tmp, "sibling")
    mkdirSync(sibling)
    let settled = false
    const running = loop(["--run", "r", "--foreground"], { ORCH_LOOP_ALIVE_SEC: "0.05" }).finally(() => (settled = true))
    await until(() => typeof loopState()?.pid === "number", "loop.json 이 없다")
    rmSync(sibling, { recursive: true, force: true })
    // 생존 타이머와 틱이 여러 번 도는 동안 끝나지 않는다
    await sleep(400)
    assert.equal(settled, false, "루프가 끝났다")
    const r = await finish(running)
    assert.equal(r.stdout.includes("LOOP-REPO-GONE"), false, r.stdout)
  })
})
