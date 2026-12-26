// 잠금을 쥐고 놓는 시점을 가짜 도우미 자식으로 본다. 잠금 다툼 자체는 운영체제가 맡으므로 보지 않는다.
import assert from "node:assert/strict"
import type { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { locked } from "./flock.ts"

// 바로 잠금을 잡았다고 답하고, stdin 이 닫히면 놓고 끝나는 도우미
function helper(steps: string[]): typeof spawn {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      end() {
        steps.push("놓음")
        setImmediate(() => child.emit("close"))
      },
    }),
    kill: () => true,
  })
  setImmediate(() => child.stdout.emit("data", Buffer.from("locked\n")))
  return (() => child) as unknown as typeof spawn
}

for (const [name, fail] of [
  ["끝날 때까지 잠금을 쥔다", false],
  ["실패해도 그때까지 쥐었다가 놓는다", true],
] as const) {
  test(`잠금 안의 일이 Promise 를 돌려주면 ${name}`, async () => {
    const steps: string[] = []
    const { promise: held, resolve: finish } = Promise.withResolvers<void>()
    const { promise: inside, resolve: enter } = Promise.withResolvers<void>()
    const work = async () => {
      enter()
      await held
      steps.push("일이 끝남")
      if (fail) throw new Error("일이 실패했다")
      return "값"
    }
    const done = locked("a.lock", work, undefined, helper(steps)).catch((error: Error) => error.message)
    await inside
    for (let i = 0; i < 5; i++) await turn()
    assert.deepEqual(steps, [], "일이 끝나기 전에 잠금을 놓았다")
    finish()
    assert.equal(await done, fail ? "일이 실패했다" : "값")
    assert.deepEqual(steps, ["일이 끝남", "놓음"])
  })
}

// Node 의 spawn 은 파일을 더 열 수 없으면(EMFILE) 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
const starved = (() => {
  const child = new EventEmitter()
  process.nextTick(() => {
    child.emit("error", Object.assign(new Error("spawn perl EMFILE"), { code: "EMFILE" }))
    child.emit("close", -24, null)
  })
  return child
}) as unknown as typeof spawn

test("파일을 더 열 수 없어 도우미를 띄우지 못하면(EMFILE) 잠금 안의 일을 하지 않고 거절한다", async () => {
  let ran = false
  const wakes = new Set<() => void>()
  const stop = { stopped: () => false, add: (wake: () => void) => void wakes.add(wake), remove: (wake: () => void) => void wakes.delete(wake), error: () => new Error("멈췄다") }
  await assert.rejects(
    locked("/x/a.lock", () => (ran = true), stop, starved),
    { message: "a.lock 을 잡을 perl 을 띄우지 못했다: spawn perl EMFILE" },
  )
  assert.equal(ran, false)
  assert.equal(wakes.size, 0, "깨울 함수가 남았다")
})
