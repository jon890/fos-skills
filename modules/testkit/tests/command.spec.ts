import assert from "node:assert/strict"
import type { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { nodeScript, runCommand, runCommandAsync } from "../command.ts"
import { tempDir } from "../temp.ts"

const node = (code: string) => [process.execPath, "-e", code]

describe("runCommand", () => {
  it("종료 코드를 돌려준다", () => {
    const r = runCommand(node("process.exit(3)"))
    assert.equal(r.code, 3)
    assert.equal(r.timedOut, false)
  })

  it("신호로 끝나면 signal 이 있다", () => {
    const r = runCommand(node("process.kill(process.pid, 'SIGTERM')"))
    assert.equal(r.signal, "SIGTERM")
    assert.equal(r.code, null)
  })

  it("stdin 을 그대로 돌려준다", () => {
    const r = runCommand(node("process.stdin.pipe(process.stdout)"), { input: "hello" })
    assert.equal(r.stdout, "hello")
  })

  it("시간 초과면 timedOut 이다", () => {
    const r = runCommand(node("setTimeout(() => {}, 30000)"), { timeoutMs: 200 })
    assert.equal(r.timedOut, true)
  })

  it("NODE_TEST_CONTEXT 를 자식에게 넘기지 않는다", () => {
    const r = runCommand(node("process.stdout.write(String(process.env.NODE_TEST_CONTEXT))"), {
      env: { ...process.env, NODE_TEST_CONTEXT: "child-v8" },
    })
    assert.equal(r.stdout, "undefined")
  })

  it("1MB 를 넘는 출력도 끊지 않고 모두 받는다", () => {
    const r = runCommand(node("process.stdout.write('x'.repeat(2 * 1024 * 1024))"))
    assert.deepEqual([r.code, r.signal, r.stdout.length], [0, null, 2 * 1024 * 1024])
  })

  it("nodeScript 는 현재 node 로 스크립트를 부른다", () => {
    assert.deepEqual(nodeScript("a.ts", ["x"]), [process.execPath, "a.ts", "x"])
  })
})

// 실행기가 테스트 파일마다 먼저 읽히는 no-process-preload.ts 를 실제 node --test 로 본다. 종료는 진짜 프로세스에서만 드러난다
describe("실행기의 preload 아래 node --test", () => {
  const PRELOAD = new URL("../../../scripts/test-runner/no-process-preload.ts", import.meta.url).href
  function run(t: TestContext, body: string) {
    const dir = tempDir("preload-", t)
    const file = join(dir, "a.spec.ts")
    writeFileSync(file, `import { test } from "node:test"\n${body}`)
    return runCommand([process.execPath, "--test", `--import=${PRELOAD}`, file], {
      cwd: dir,
      env: { ...process.env, RUN_TESTS_FILES: JSON.stringify([file]), RUN_TESTS_PROCESS_REPORT: join(dir, "report.jsonl"), RUN_TESTS_FAIL_ON_PROCESS: "1" },
    })
  }

  it("테스트 도중 process.exit(0) 을 부르면 남은 테스트를 돌지 않은 파일이 통과하지 않는다", (t) => {
    const done = run(t, 'test("a", () => process.exit(0))\ntest("b", () => { throw new Error("돌지 않은 실패") })\n')
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stdout, /테스트를 모두 돌기 전에 종료 코드 0 으로 끝났다/)
  })

  it("자기 파일을 worker 로 다시 띄우고 그 worker 가 process.exit(0) 으로 끝나도 통과한다", (t) => {
    const body =
      'import { isMainThread, Worker } from "node:worker_threads"\n' +
      "if (!isMainThread) process.exit(0)\n" +
      'test("a", async () => { const code = await new Promise((r) => new Worker(new URL(import.meta.url)).on("exit", r)); if (code !== 0) throw new Error(String(code)) })\n'
    const done = run(t, body)
    assert.equal(done.code, 0, done.stdout)
  })

  it("테스트를 모두 돌고 끝난 파일은 통과한다", (t) => {
    const done = run(t, 'test("a", async () => { await new Promise((r) => setTimeout(r, 10)) })\n')
    assert.equal(done.code, 0, done.stdout)
  })
})

describe("runCommandAsync", () => {
  it("같은 꼴로 돌려준다", async () => {
    const r = await runCommandAsync(node("process.stdin.pipe(process.stdout); process.stderr.write('e')"), { input: "in" })
    assert.deepEqual([r.code, r.stdout, r.stderr, r.timedOut], [0, "in", "e", false])
  })

  it("손자가 파이프를 쥐고 있어도 제한 시간 안에 돌려준다", async () => {
    const code = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); setTimeout(() => {}, 5000)`
    const start = Date.now()
    const r = await runCommandAsync(node(code), { timeoutMs: 150 })
    assert.equal(r.timedOut, true)
    assert.ok(Date.now() - start < 2000, `${Date.now() - start}ms`)
  })

  it("시간이 지나면 SIGKILL 하고 timedOut 이다", async () => {
    const r = await runCommandAsync(node("setTimeout(() => {}, 30000)"), { timeoutMs: 200 })
    assert.equal(r.timedOut, true)
    assert.equal(r.signal, "SIGKILL")
  })

  it("실행 파일이 없으면 음수 종료 코드와 이유를 stderr 로 돌려준다", async () => {
    const r = await runCommandAsync(["/no/such/command"], { input: "in", timeoutMs: 5000 })
    assert.deepEqual(r, { code: -2, signal: null, stdout: "", stderr: "spawn /no/such/command ENOENT", timedOut: false })
  })

  // Node 의 spawn 은 파일을 더 열 수 없으면(EMFILE) 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤, 다음 틱에 error 와 close 를 낸다
  const starved = (() => {
    const child = new EventEmitter()
    process.nextTick(() => {
      child.emit("error", Object.assign(new Error("spawn node EMFILE"), { code: "EMFILE" }))
      child.emit("close", -24, null)
    })
    return child
  }) as unknown as typeof spawn

  it("파일을 더 열 수 없어 띄우지 못하면(EMFILE) 실행 파일이 없을 때와 같은 꼴로 돌려준다", async () => {
    const r = await runCommandAsync(node(""), { input: "in", timeoutMs: 5000 }, starved)
    assert.deepEqual(r, { code: -24, signal: null, stdout: "", stderr: "spawn node EMFILE", timedOut: false })
  })
})
