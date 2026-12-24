import "../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

test("루프를 import 하면 CLI 를 실행하거나 신호 처리기를 걸지 않고 main 을 내보낸다", async () => {
  const events = ["SIGTERM", "SIGINT", "SIGHUP", "uncaughtException", "unhandledRejection", "exit"] as const
  const before = events.map((event) => process.listenerCount(event))
  const exitCode = process.exitCode
  const { main } = await import("./orch-loop.ts")
  assert.equal(typeof main, "function")
  assert.deepEqual(
    events.map((event) => process.listenerCount(event)),
    before,
  )
  assert.equal(process.exitCode, exitCode)
})

test("루프 진입점은 직접 실행될 때만 main 을 부른다", () => {
  // 이 테스트 프로세스에 다른 테스트가 먼저 orch-loop.ts 를 읽었으면 위 import 확인은 처음 읽기를 보지 못한다. 그래서 소스도 본다
  const source = readFileSync(new URL("./orch-loop.ts", import.meta.url), "utf8")
  const guard = source.indexOf("if (import.meta.main")
  assert.ok(guard > 0, "진입점 확인 블록이 있다")
  const calls = [...source.matchAll(/\bmain\(process\.argv/g)].map((m) => m.index)
  assert.ok(calls.length > 0 && calls.every((at) => at! > guard), "main(process.argv…) 호출은 진입점 확인 블록 안에만 있다")
  assert.doesNotMatch(source.slice(0, guard), /^process\.on\(/m, "모듈 최상위에서 신호 처리기를 걸지 않는다")
})
