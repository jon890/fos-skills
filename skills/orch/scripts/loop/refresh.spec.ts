import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { withRunAsync } from "../lib/proc.ts"
import { refreshWatcher } from "./refresh.ts"

test("새로 고침이 응답하지 않아도 머지와 CI 틱은 계속 돌고 30초에 자식 그룹을 중단한다", async () => {
  const logs: string[] = []
  const watcher = refreshWatcher(
    ".",
    (line) => logs.push(line),
    () => true,
  )
  const calls: number[] = []
  let release
  await withRunAsync(
    async (args, opts) => {
      assert.equal(opts.group, true)
      assert.ok(opts.timeoutMs > 29000 && opts.timeoutMs <= 30000)
      calls.push(opts.timeoutMs)
      await new Promise((resolve) => {
        release = resolve
      })
      return { code: 124, timedOut: true, stdout: "", stderr: "" }
    },
    async () => {
      const ticks = []
      for (let t = 0; t < 30000; t += 5000) {
        watcher.tick(t)
        ticks.push(t)
      }
      assert.deepEqual(ticks, [0, 5000, 10000, 15000, 20000, 25000])
      assert.equal(calls.length, 1)
      release()
      await setImmediate()
      assert.match(logs.join(" "), /30초/)
      watcher.tick(30000)
      assert.equal(calls.length, 2)
      release()
      await setImmediate()
    },
  )
})

test("아직 한 시간이 지나지 않았으면 자식을 띄우지 않는다", () => {
  const watcher = refreshWatcher(".", assert.fail, () => false)
  withRunAsync(assert.fail, () => watcher.tick())
})
