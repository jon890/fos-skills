import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setLogFile } from "./steps/shared.ts"
import assert from "node:assert/strict"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import type { RunResult } from "../lib/proc.ts"
import { overlapChecks } from "./launch-overlap.ts"
import { holdReason } from "./launch-owner.ts"

const ok = { code: 0, stdout: "", stderr: "", timedOut: false }

function channel() {
  const answers = new Map<string, unknown>()
  const child = Object.assign(new EventEmitter(), { connected: true, send: ({ key, reply }: { key: string; reply: unknown }) => answers.set(key, reply) }) as unknown as ChildProcess
  function request(key: string, repo = "/repo", attempt = 1) {
    child.emit("message", { key, request: { tick: "g-1", repo, id: "a", attempt, until: Date.now() + 60000, command: { kind: "worker", timeoutMs: 5000 } } })
  }
  return { child, answers, request }
}

for (const [label, branches] of [
  ["조회 성공", ["a", "a"]],
  ["조회 실패", null],
] as const) {
  test(`${label} 뒤 첫 주기에만 확인을 띄우고 응답이 늦어도 다음 틱을 열며 중복 전송을 막는다`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] })
    const result = Promise.withResolvers<RunResult>()
    const finished = Promise.withResolvers<RunResult>()
    const calls: string[] = []
    const inputs: unknown[] = []
    const checks = overlapChecks((r) => {
      calls.push(r.repo)
      return result.promise
    })
    const tick = channel(),
      check = channel()
    const first = checks.begin(
      "g-1",
      "/repo",
      100,
      () => true,
      (opts) => {
        inputs.push(JSON.parse(opts.input!))
        opts.spawned!(10)
        opts.ipc!(check.child)
        return finished.promise
      },
    )
    first.connect(tick.child)
    const snapshot = { tick: "g-1", repo: "/repo", branches }
    for (const msg of [{ ...snapshot, tick: "old-1" }, { ...snapshot, repo: "/other" }, { ...snapshot, branches: [1] }, {}]) {
      tick.child.emit("message", msg)
      t.mock.timers.tick(100)
    }
    assert.deepEqual(inputs, [])
    tick.child.emit("message", snapshot)
    tick.child.emit("message", { ...snapshot, branches: [] })
    t.mock.timers.tick(99)
    assert.deepEqual(inputs, [])
    t.mock.timers.tick(301)
    assert.deepEqual(inputs, [snapshot])
    check.request("a")
    check.request("other", "/other")
    tick.child.emit("exit")
    check.request("duplicate")
    check.request("retry", "/repo", 2)
    const next = channel()
    const second = checks.begin(
      "g-2",
      "/repo",
      100,
      () => true,
      async () => {
        inputs.push("next")
        return ok
      },
    )
    second.connect(next.child)
    next.child.emit("message", { ...snapshot, tick: "g-2", branches: ["full"] })
    t.mock.timers.tick(200)
    assert.deepEqual(inputs, [snapshot])
    assert.equal(checks.pid(), 10)
    result.resolve(ok)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, ["/repo"])
    assert.equal(check.answers.get("a"), ok)
    assert.equal(check.answers.get("duplicate"), ok)
    assert.equal(check.answers.get("other"), "unsent")
    assert.equal(check.answers.get("retry"), "unsent")
    finished.resolve(ok)
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(100)
    second.close()
    t.mock.timers.tick(300)
    assert.deepEqual(inputs, [snapshot, "next"])
  })
}

test("단발 실행은 끝 확인만 허용하고 연결이 끊기면 선택자 거절 뒤 재호출도 막는다", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const rejected = { ...ok, code: 1, stdout: JSON.stringify({ error: "selector_not_found" }) }
  const tick = channel()
  let runs = 0
  const checks = overlapChecks(async () => rejected)
  checks
    .begin(
      "g-1",
      "/repo",
      0,
      () => true,
      async () => {
        runs++
        return ok
      },
    )
    .connect(tick.child)
  tick.child.emit("message", { tick: "g-1", repo: "/repo", branches: [] })
  t.mock.timers.tick(1000)
  tick.request("first")
  await new Promise((resolve) => setImmediate(resolve))
  tick.child.emit("disconnect")
  tick.request("again", "/repo", 2)
  await Promise.resolve()
  assert.equal(runs, 0)
  assert.equal(tick.answers.get("first"), rejected)
  assert.equal(tick.answers.get("again"), "unsent")
})

test("앞 틱에서 응답을 기다리는 우리 확인 자식과 재실행만 담당 인수 검사에서 제외한다", () => {
  const input = { parent: 10, repo: "/repo", previous: [], check: 11 }
  const own = [
    { pid: 11, ppid: 10, command: "node orch-loop.ts --tick" },
    { pid: 12, ppid: 11, command: "node launch-worker.ts" },
  ]
  assert.equal(
    holdReason(input, undefined, () => own),
    null,
  )
  assert.ok(holdReason(input, undefined, () => [...own, { pid: 13, ppid: 9, command: "node orch-loop.ts --tick" }]))
})

for (const reason of ["잠금 상실", "마지막 등록 해제", "인계", "인계 실패"]) {
  test(`${reason} 때 앞 틱의 확인과 명령을 함께 종료한다`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] })
    const stopped: string[] = []
    const wait = (name: string, signal?: AbortSignal) =>
      new Promise<typeof ok>((resolve) => {
        signal?.addEventListener("abort", () => {
          stopped.push(name)
          resolve(ok)
        })
      })
    const checks = overlapChecks((r, _, signal) => (r.tick === "next" ? Promise.resolve(ok) : wait("명령", signal)))
    const tick = channel(),
      check = channel()
    let lock = true,
      registered = true
    const old = checks.begin(
      "g-1",
      "/repo",
      10,
      () => lock && registered,
      (opts) => {
        opts.ipc!(check.child)
        return wait("확인", opts.signal)
      },
    )
    old.connect(tick.child)
    tick.child.emit("message", { tick: "g-1", repo: "/repo", branches: [] })
    t.mock.timers.tick(10)
    check.request("first")
    if (reason === "잠금 상실") lock = false
    if (reason === "마지막 등록 해제") registered = false
    if (!lock || !registered) {
      tick.request("refused", "/other")
      await Promise.resolve()
      assert.equal(tick.answers.get("refused"), "unsent")
    }
    old.close()
    assert.deepEqual(stopped, [])
    await checks.stop()
    assert.deepEqual(stopped.sort(), ["명령", "확인"])
    if (reason === "인계 실패") {
      const restored = channel()
      const next = checks.begin(
        "next",
        "/repo",
        0,
        () => true,
        async () => ok,
      )
      next.connect(restored.child)
      restored.child.emit("message", { key: "again", request: { tick: "next", id: "a", repo: "/repo", attempt: 1, until: Date.now() + 1000, command: { kind: "worker", timeoutMs: 1000 } } })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(restored.answers.get("again"), ok)
      next.close()
    }
  })
}

test("확인 자식의 실패 원인을 부모 로그에 한 번 남기고 원문이 없을 때만 종료 코드를 쓴다", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const dir = mkdtempSync(join(tmpdir(), "overlap-log-"))
  const file = join(dir, "loop.log")
  const before = setLogFile(file)
  t.after(() => {
    setLogFile(before)
    rmSync(dir, { recursive: true, force: true })
  })
  const tick = channel()
  const checks = overlapChecks(async () => ok)
  const results = [
    { ...ok, code: 1, stdout: "LAUNCH-WAIT-ERROR 시작 기록 실패\n" },
    { ...ok, code: 2, stderr: "시작 준비 실패\n" },
    { ...ok, code: 3 },
  ]
  const gate = checks.begin(
    "g-1",
    "/repo",
    10,
    () => true,
    async () => results.shift()!,
  )
  gate.connect(tick.child)
  tick.child.emit("message", { tick: "g-1", repo: "/repo", branches: null })
  for (let remaining = results.length; remaining > 0; remaining--) {
    t.mock.timers.tick(10)
    await new Promise((resolve) => setImmediate(resolve))
  }
  gate.close()
  assert.deepEqual(readFileSync(file, "utf8").trim().split("\n"), ["LAUNCH-WAIT-ERROR 시작 기록 실패", "시작 준비 실패", "LAUNCH-WAIT-ERROR 3"])
})
