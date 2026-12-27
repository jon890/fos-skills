import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { withRunAsync } from "../lib/proc.ts"
import { BUSY_EXIT } from "../lib/github/refresh-budget.ts"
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
      assert.equal(calls.length, 1)
      watcher.tick(600000)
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

test("첫 호출 전에 같은 이유로 계속 실패하면 10분에 한 번만 다시 띄우고 로그는 한 번만 남긴다", async () => {
  const logs: string[] = []
  const watcher = refreshWatcher(
    ".",
    (line) => logs.push(line),
    () => true,
  )
  const failed = { code: 1, timedOut: false, stdout: "", stderr: "GitHub 조회 중단 표시" }
  const replies = [failed, { ...failed, stderr: "예산 부족" }, failed, { ...failed, code: 0, stderr: "" }, failed]
  let calls = 0
  await withRunAsync(
    async () => replies[calls++],
    async () => {
      for (let t = 0; t < 1800000; t += 5000) {
        watcher.tick(t)
        await setImmediate()
      }
      assert.equal(calls, 3)
      assert.equal(logs.length, 2)
      // 성공한 뒤의 실패는 새 일이라 다시 적는다
      watcher.tick(1800000)
      await setImmediate()
      watcher.tick(1815000)
      await setImmediate()
      assert.equal(logs.length, 3)
    },
  )
})

test("다른 저장소 차례라 밀리면 로그 없이 다음 틱에 다시 시도한다", async () => {
  const watcher = refreshWatcher(".", assert.fail, () => true)
  let calls = 0
  await withRunAsync(
    async () => ({ code: calls++ ? 0 : BUSY_EXIT, timedOut: false, stdout: "", stderr: "" }),
    async () => {
      watcher.tick(0)
      await setImmediate()
      watcher.tick(15000)
      await setImmediate()
      assert.equal(calls, 2)
    },
  )
})
