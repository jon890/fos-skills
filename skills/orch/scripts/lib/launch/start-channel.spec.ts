import assert from "node:assert/strict"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import { sendUp, startGate, listen, executeStart, type Request, createTerminal, NotSent, withTicket } from "./start-channel.ts"
import { withRunAsync } from "../proc.ts"

const request: Request = {
  tick: "t",
  repo: "/a",
  root: "/state",
  id: "a",
  attempt: 1,
  until: 70000,
  cwd: "/work",
  env: { ORCH_DIR: "/state" },
  command: { kind: "worker", args: ["orchestration", "worker-start", "--json"], timeoutMs: 60000 },
}
const success = { code: 0, stdout: "ok", stderr: "", timedOut: false }

test("전송을 닫은 뒤에도 중복 요청에는 원래 결과를 주고 새 요청만 거절한다", async () => {
  const calls: number[] = []
  const pending = Promise.withResolvers<typeof success>()
  const gate = startGate(
    "t",
    () => true,
    (_, ms) => {
      calls.push(ms)
      return pending.promise
    },
    () => 20000,
  )
  const result = gate.accept(request)
  assert.deepEqual(calls, [50000])
  gate.close()
  const duplicate = gate.accept(request)
  assert.equal(await gate.accept({ ...request, id: "b" }), "unsent")
  assert.equal(await gate.accept({ ...request, attempt: 2 }), "unsent")
  pending.resolve(success)
  assert.deepEqual(await Promise.all([result, duplicate]), [success, success])
  assert.deepEqual(calls, [50000])
})

test("응답이 깨지거나 접수 여부를 모른다고 답하면 시작 실패로 단정하지 않는다", async () => {
  for (const stdout of [
    "",
    "연결 끊김",
    JSON.stringify({ error: { message: "connection lost" } }),
    JSON.stringify({ error: { code: "   " } }),
    JSON.stringify({ ok: false, error: { code: "agent_session_operation_unknown" } }),
  ]) {
    const gate = startGate(
      "t",
      () => true,
      async () => ({ ...success, code: 1, stdout }),
      () => 0,
    )
    assert.equal(await gate.accept(request), "unknown")
    assert.equal(await gate.accept({ ...request, attempt: 2 }), "unsent")
  }
})

test("클라우드 생성 거절이 확정돼야 같은 행의 일반 시작을 새로 한 번 보낸다", async () => {
  for (const rejected of [true, false]) {
    const calls: string[] = []
    const gate = startGate(
      "t",
      () => true,
      async (r) => {
        calls.push(r.command.kind)
        return r.command.kind === "worker" ? success : { ...success, code: 1, timedOut: !rejected, stdout: JSON.stringify({ ok: false, error: { code: "denied" } }) }
      },
      () => 0,
    )
    const cloud: Request = { ...request, command: { kind: "terminal", args: ["terminal", "create", "--title", "orch-cloud"], timeoutMs: 60000 } }
    await gate.accept(cloud)
    const result = await gate.accept(request)
    await gate.accept(request)
    await gate.accept(cloud)
    assert.deepEqual(calls, rejected ? ["terminal", "worker"] : ["terminal"])
    assert.deepEqual(result, rejected ? success : "unknown")
  }
})

test("선택자가 없다는 응답을 받은 때만 같은 행을 한 번 더 전송한다", async () => {
  for (const code of ["selector_not_found", "consumer_fenced"]) {
    const calls: number[] = []
    const gate = startGate(
      "t",
      () => true,
      async (r) => {
        calls.push(r.attempt)
        return { ...success, code: 1, stdout: JSON.stringify({ error: { code } }) }
      },
      () => 0,
    )
    const again = { ...request, attempt: 2 }
    assert.equal(await gate.accept(again), "unsent")
    await gate.accept(request)
    await gate.accept(again)
    await gate.accept(again)
    assert.deepEqual(calls, code === "selector_not_found" ? [1, 2] : [1])
  }
})

test("이전 연결, 권한 상실과 실행 기한 만료를 거절하고 명령 한도를 지킨다", async () => {
  let owns = false
  const calls: number[] = []
  const gate = startGate(
    "t",
    () => owns,
    async (_, ms) => {
      calls.push(ms)
      return success
    },
    () => 1000,
  )
  assert.equal(await gate.accept(request), "unsent")
  owns = true
  assert.equal(await gate.accept({ ...request, tick: "old" }), "unsent")
  assert.equal(await gate.accept({ ...request, until: 999 }), "unsent")
  await gate.accept(request)
  await gate.accept({ ...request, root: "/other" })
  assert.deepEqual(calls, [60000, 60000])
})

test("일반 시작과 터미널 생성은 원래 작업 폴더와 환경을 쓰며 독립 실행기는 한 번 만든다", async () => {
  const calls: string[] = []
  const gate = startGate(
    "t",
    () => true,
    (r, ms) =>
      executeStart(r, ms, async (job) => {
        calls.push(job.id)
        return true
      }),
    () => 0,
  )
  await withRunAsync(
    async (args, opts) => {
      assert.equal(opts.cwd, "/work")
      assert.equal(opts.env?.ORCH_DIR, "/state")
      assert.equal(opts.group, true)
      calls.push(args[2])
      return success
    },
    async () => {
      await gate.accept(request)
      for (const id of ["resume", "cloud"]) {
        const terminal = { ...request, id, command: { kind: "terminal" as const, args: ["terminal", "create", "--json"], timeoutMs: 100 } }
        await gate.accept(terminal)
        await gate.accept(terminal)
      }
      const codex = { ...request, id: "codex", command: { kind: "codex" as const, job: { id: "codex" } } }
      await gate.accept(codex)
      await gate.accept(codex)
    },
  )
  assert.deepEqual(calls, ["worker-start", "create", "create", "codex"])
})

test("요청 도착 뒤 응답 연결이 끊기면 미전송으로 되돌리지 않는다", async () => {
  const parent = Object.assign(new EventEmitter(), {
    connected: true,
    send: ({ key }) => {
      parent.emit("message", { key: "다른 연결", reply: "unsent" })
      parent.emit("disconnect")
      parent.emit("message", { key, reply: success })
    },
  })
  assert.equal(await sendUp(request, parent), "unknown")
  assert.equal(parent.listenerCount("message"), 0)
  parent.connected = false
  assert.equal(await sendUp(request, parent), "unsent")
})

test("단발 실행은 중계한 시작의 결과를 기록하고 나서 끝난다", async () => {
  const events: string[] = []
  const pending = Promise.withResolvers<typeof success>()
  const gate = startGate(
    "t",
    () => true,
    () => {
      events.push("전송")
      return pending.promise
    },
    () => 0,
  )
  const child = Object.assign(new EventEmitter(), { connected: true, send: (message) => parent.emit("message", message) })
  const parent = Object.assign(new EventEmitter(), { connected: true, send: (message) => child.emit("message", message) })
  listen(child, gate.accept, gate.close)
  const once = sendUp(request, parent)
    .then((result) => {
      assert.deepEqual(result, success)
      events.push("기록")
      child.emit("exit")
    })
    .finally(() => events.push("종료"))
  assert.deepEqual(events, ["전송"])
  pending.resolve(success)
  await once
  assert.deepEqual(events, ["전송", "기록", "종료"])
})

test("출력 파이프가 남아도 종료와 단절 시점에 새 명령을 막는다", async () => {
  for (const event of ["exit", "error", "disconnect"]) {
    const child = new EventEmitter()
    const gate = startGate(
      "t",
      () => true,
      async () => success,
      () => 0,
    )
    listen(child, gate.accept, gate.close)
    child.emit(event)
    assert.equal(await gate.accept(request), "unsent")
  }
})

test("내부 연결이 없으면 수동 터미널 생성으로 넘어가지 않는다", async () => {
  await assert.rejects(
    withTicket(request, () => createTerminal(["terminal", "create"])),
    NotSent,
  )
})
