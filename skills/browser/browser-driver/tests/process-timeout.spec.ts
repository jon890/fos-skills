import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { join } from "node:path"
import { test } from "node:test"
import { main } from "../browser_driver.ts"
import { withRuntime } from "../driver/runtime.ts"
import { run } from "../driver/shell.ts"
import { DriverError } from "../driver/errors.ts"
import { Box, egoOut, write } from "./helpers.ts"

test("ego 명령의 대기 시간에 정리 여유를 더해 프로세스를 제한한다", (t) => {
  const box = new Box(t)
  box.fake("ego-browser")
  const cases: [string[], number][] = [
    [["waitjs", "1:p1", "true"], 15_000],
    [["waitjs", "1:p1", "true", "40000"], 45_000],
    [["ready", "1:p1"], 35_000],
    [["ready", "1:p1", "99"], 5_099],
    [["open", "about:blank", "70000"], 75_000],
    [["nav", "1:p1", "about:blank", "70000"], 75_000],
    [["js", "1:p1", "1"], 20_000],
    [["js", "1:p1", "1", "--timeout", "45000"], 50_000],
    [["waitjs", "1:p1", "true", "0"], 35_000],
    [["url", "1:p1"], 35_000],
  ]
  const source = write(join(box.root, "script.js"), "1")
  cases.push([["jsfile", "1:p1", source, "--timeout", "45000"], 50_000])
  for (const [args, timeout] of cases) {
    const calls: any[] = []
    const code = main(args, {
      env: box.childEnv({ BROWSER_DRIVER: "ego" }),
      write() {},
      spawn: ((_binary: string, _argv: string[], options: any) => {
        calls.push(options)
        return { status: 0, signal: null, stdout: Buffer.from(egoOut("1:p1\tDefault\tPersonal\twork")), stderr: Buffer.alloc(0) }
      }) as typeof spawnSync,
    })
    assert.equal(code, 0, args.join(" "))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].timeout, timeout, args.join(" "))
    assert.equal(calls[0].killSignal, "SIGKILL")
  }
})

// 시간을 넘긴 자식을 SIGKILL 로 끝내고 다른 프로세스는 건드리지 않는 것은 spawnSync 의 timeout, killSignal 동작이다.
// 드라이버가 그 옵션을 넘기는지는 위 사례가, 시간 초과 결과를 어떻게 알리는지는 아래 사례가 본다.
const timedOut = (status: number | null = null) =>
  ({ status, signal: "SIGKILL", stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: Object.assign(new Error("spawnSync ego-browser ETIMEDOUT"), { code: "ETIMEDOUT" }) }) as any

test("시간을 넘겨 끝난 자식은 걸린 시간을 담은 DriverError 가 된다", () => {
  withRuntime({ env: {}, write() {}, spawn: (() => timedOut()) as typeof spawnSync }, () => {
    assert.throws(
      () => run(["ego-browser", "nodejs"], { timeoutMs: 500 }),
      (error: unknown) => {
        assert.ok(error instanceof DriverError)
        assert.equal(error.message, "ego-browser 프로세스가 500ms 안에 끝나지 않아 실행한 자식 프로세스를 종료했다. 페이지 안에서는 계속 돌고 있을 수 있다")
        return true
      },
    )
  })
})

test("waitjs 의 내부 대기가 멈춰도 CLI 는 실패로 끝나고 실행한 ego 만 종료하라고 넘긴다", (t) => {
  const box = new Box(t)
  box.fake("ego-browser")
  const calls: any[] = []
  const errors: string[] = []
  const out: string[] = []
  const code = main(["waitjs", "1:p1", "true", "1"], {
    env: box.childEnv({ BROWSER_DRIVER: "ego" }),
    write: (fd, text) => (fd === 1 ? out : errors).push(text),
    spawn: ((_binary: string, _argv: string[], options: any) => {
      calls.push(options)
      return timedOut()
    }) as typeof spawnSync,
  })
  assert.equal(code, 1)
  assert.equal(out.join(""), "")
  assert.match(errors.join(""), /5001ms/)
  assert.deepEqual([calls.length, calls[0].timeout, calls[0].killSignal], [1, 5001, "SIGKILL"])
})

test("프로세스 오류와 정상 출력은 기존대로 전달한다", () => {
  const answer = (result: object) => ({ env: {}, write() {}, spawn: (() => result) as unknown as typeof spawnSync })
  withRuntime(answer({ status: 0, signal: null, stdout: Buffer.from("ok"), stderr: Buffer.alloc(0) }), () => {
    assert.equal(run(["fake"], { timeoutMs: 1000 }), "ok")
  })
  for (const code of ["ENOENT", "EACCES"]) {
    withRuntime(answer({ error: Object.assign(new Error(code), { code }) }), () => {
      assert.throws(() => run(["fake"], { timeoutMs: 100 }), { code })
    })
  }
})
