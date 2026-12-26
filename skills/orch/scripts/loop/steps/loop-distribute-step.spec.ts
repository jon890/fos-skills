// 상주 루프의 분배 단계(loop/steps/distribute.ts)가 질문 전달 틱과 분배 결과를 주 Run 에 알리고 실패를 오류 줄로 남기는지 본다.
// 분배 자체는 distribute-tick.spec.ts, 질문 전달 틱은 relay-tick.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/command-test.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeCommandRules, type FakeBin } from "../../../tests/fixtures/fake-bin.ts"
import { distributeStep } from "./distribute.ts"
import type { StepContext, StepState } from "./context.ts"

let repo: string, bin: FakeBin
const saved = { ...process.env }
beforeEach((t) => {
  repo = tempDir("loop-distribute-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.ORCH_MACHINE_DIR = join(repo, "machine")
  process.env.GIT_CEILING_DIRECTORIES = repo
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  bin = fakeCommandRules(repo, "orca", [{ args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }) }])
  process.env.ORCA = bin.path
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

const ctx = (primary: string | null, previous: Record<string, string | null> = {}) => ({ repo, primary, previous }) as unknown as StepContext
const subjects = () =>
  bin
    .calls()
    .filter((c) => c.argv.includes("send"))
    .map((c) => c.argv[c.argv.indexOf("--subject") + 1])

test("분배 단계는 넘긴 기능과 넘기지 못한 이유를 주 Run 에 알린다", async () => {
  const seen: string[] = []
  const result = await distributeStep(ctx("run_main"), {} as StepState, {
    relay: async () => [],
    tick: async (target, run) => {
      seen.push(`${target} ${run}`)
      return [
        { kind: "DISTRIBUTED", text: "feat-a env-b ho-1" },
        { kind: "DISTRIBUTE-HELD", text: "feat-b full 후보가 모두 찼다" },
      ]
    },
  })
  assert.deepEqual(seen, [`${repo} run_main`])
  assert.deepEqual(result.errors, {})
  assert.equal(subjects().length, 2)
  assert.match(subjects()[0], /^DISTRIBUTED /)
  assert.match(subjects()[1], /^DISTRIBUTE-HELD /)
})

test("질문 전달 틱을 분배보다 먼저 부르고, GitHub 에 닿지 않는 틱에는 질문 전달만 GitHub 없이 돌린다", async () => {
  const order: string[] = []
  const relay = async (_repo: string, _run: string, deps: { offline?: boolean } = {}) => {
    order.push(`relay offline=${deps.offline === true}`)
    return [{ kind: "RELAY-QUESTION", text: "ho-1-q1 mac-b https://github.com/o/r/issues/7" }]
  }
  const tick = async () => {
    order.push("distribute")
    return []
  }
  await distributeStep(ctx("run_main"), {} as StepState, { relay, tick })
  await distributeStep(ctx("run_main"), {} as StepState, { relay, tick, offline: true })
  assert.deepEqual(order, ["relay offline=false", "distribute", "relay offline=true"])
  assert.deepEqual(
    subjects().map((s) => s.split(" ")[0]),
    ["RELAY-QUESTION", "RELAY-QUESTION"],
  )
})

test("GitHub 에 연결되지 않는 틱은 앞 틱의 기록 실패를 남기고 다른 오류는 푼다", async () => {
  const told = { "told:distribute": JSON.stringify({ envNote: "이유" }) }
  const offline = (why: string) => distributeStep(ctx("run_main", { ...told, "distribute@run_main": why }), {} as StepState, { relay: async () => [], offline: true })
  assert.equal("distribute@run_main" in ((await offline("주 Run 에 알린 설정 문제를 기록하지 못했다: EISDIR")).errors ?? {}), false)
  assert.equal((await offline("질문 장부를 읽지 못했다")).errors?.["distribute@run_main"], null)
})

test("주 Run 이 없는 루프는 분배 단계를 돌지 않는다", async () => {
  const result = await distributeStep(ctx(null), {} as StepState, {
    relay: async () => assert.fail("주 Run 없이 질문 전달을 부르면 안 된다"),
    tick: async () => assert.fail("주 Run 없이 분배를 부르면 안 된다"),
  })
  assert.deepEqual(result, {})
})

test("분배가 실패하면 출처 distribute 의 오류로 남기고 다음 틱이 성공하면 푼다", async () => {
  const failed = await distributeStep(ctx("run_main"), {} as StepState, {
    relay: async () => [],
    tick: async () => {
      throw new Error("넘김 장부 잠금을 잡지 못했다")
    },
  })
  assert.deepEqual(Object.keys(failed.errors ?? {}), ["distribute@run_main"])
  const cleared = await distributeStep(ctx("run_main", { "distribute@run_main": "넘김 장부 잠금을 잡지 못했다" }), {} as StepState, { relay: async () => [], tick: async () => [] })
  assert.deepEqual(cleared.errors, { "distribute@run_main": null })
})
