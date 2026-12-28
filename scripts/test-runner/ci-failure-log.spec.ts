// CI 에서 실패한 실행의 job 로그에 테스트 이름과 오류 내용이 나오고, 그것이 `orch ci log` 의 줄 고르기에도 남는지 본다.
// 실행기 main 을 직접 부르고 Node 테스트 결과는 가짜 프로세스가 낸다. node.log 표본은 실제 실패 테스트로 받은 spec 출력을 줄인 것이다.

import assert from "node:assert/strict"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { after, describe, test } from "node:test"
import { cleanLog, pickLines } from "../../skills/orch/scripts/core/ci-log.ts"
import { useSpawn } from "../lib/spawn.ts"
import { main } from "../run-tests.ts"
import { ciFailureLog } from "./ci-failure-log.ts"

const PASSED_OUTPUT = "통과한 테스트의 출력\n✔ 통과하는 테스트 (0.7ms)\n"
const FAILED_OUTPUT = `${PASSED_OUTPUT}▶ 묶음
  ✖ 값이 다르면 실패한다 (1.2ms)
✖ 묶음 (55.2ms)
ℹ pass 1
ℹ fail 2

✖ failing tests:

test at t/a.spec.ts:5:3
✖ 값이 다르면 실패한다 (1.2ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  1 !== 2

      at TestContext.<anonymous> (file:///w/t/a.spec.ts:5:38)
      at Test.run (node:internal/test_runner/test:1402:25) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 1,
    expected: 2,
  }

test at t/a.spec.ts:8:3
✖ 던진 오류 (0.1ms)
  Error: 파일이 없다
      at TestContext.<anonymous> (file:///w/t/a.spec.ts:8:31) {
    [cause]: TypeError [Error]: 원인
        at TestContext.<anonymous> (file:///w/t/a.spec.ts:8:60)
  }

test at t/a.spec.ts:10:3
✖ 문자열 던짐 (0.1ms)
  '그냥 문자열'
`

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "ci-failure-log-"))
  roots.push(root)
  return root
}

// 파일 하나를 돌린 실행기의 표준 출력. passed 는 그 파일의 결과, spec 은 node 가 node.log 에 쓰는 글이다
async function jobLog(passed: boolean, spec: string, env: Record<string, string | undefined>): Promise<string[]> {
  const root = temp()
  mkdirSync(join(root, "t"))
  writeFileSync(join(root, "t/a.spec.ts"), "")
  const launch = ((_command: string, _args: string[], options: SpawnOptions) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), pid: undefined })
    queueMicrotask(() => {
      writeSync((options.stdio as number[])[2], spec)
      child.stdout.end(`${JSON.stringify({ file: "t/a.spec.ts", passed, ms: 10, failureType: passed ? null : "subtestsFailed" })}\n`)
      child.emit("exit", passed ? 0 : 1, null)
    })
    return child as unknown as ChildProcess
  }) as unknown as NonNullable<Parameters<typeof main>[1]>["launch"]
  const lines: string[] = []
  const savedEnv = process.env
  const savedLog = console.log
  const savedSpawn = useSpawn((() => ({ status: 128, stdout: "", stderr: "" })) as never)
  process.env = { ...savedEnv, HEAVY_SLOT_HELD: undefined, GITHUB_ACTIONS: undefined, RUN_TESTS_NO_RECORD: "1", ...env }
  console.log = (line: string) => lines.push(...line.split("\n"))
  try {
    assert.equal(await main(["t/a.spec.ts", "--out", join(root, "out")], { cwd: root, launch, loadPerCpu: 0 }), passed ? 0 : 1)
  } finally {
    useSpawn(savedSpawn)
    console.log = savedLog
    process.env = savedEnv
  }
  return lines
}

describe("CI job 로그의 실패 내용", () => {
  test("CI 에서 실패하면 테스트 이름과 오류 내용이 job 로그에 나오고 orch ci log 가 고른 줄에도 남는다", async () => {
    const log = await jobLog(false, FAILED_OUTPUT, { GITHUB_ACTIONS: "true" })
    assert.ok(log.includes("✖ 값이 다르면 실패한다 (1.2ms)"))
    assert.ok(log.includes("  1 !== 2"))
    assert.ok(!log.some((line) => line.includes("통과한 테스트의 출력") || line.includes("✔")), log.join("\n"))
    assert.match(log.at(-1) ?? "", /^결과: 통과 0, 실패 1,/)

    const raw = [...log, "##[error]Process completed with exit code 1."].map((line) => `2026-12-06T01:02:03.1234567Z ${line}`).join("\n")
    const picked = pickLines(cleanLog(raw))
    assert.equal(picked.tail, false)
    const from = picked.lines.indexOf("✖ failing tests:")
    assert.deepEqual(picked.lines.slice(from + 1, -2), [
      "test at t/a.spec.ts:5:3",
      "✖ 값이 다르면 실패한다 (1.2ms)",
      "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
      "  1 !== 2",
      "test at t/a.spec.ts:8:3",
      "✖ 던진 오류 (0.1ms)",
      "  Error: 파일이 없다",
      "    [cause]: TypeError [Error]: 원인",
      "test at t/a.spec.ts:10:3",
      "✖ 문자열 던짐 (0.1ms)",
      "  '그냥 문자열'",
    ])
    assert.match(picked.lines[from - 1], /^실패 로그 node\.log: /)
  })

  test("CI 에서 모두 통과하면 job 로그에 실패 로그나 테스트 출력이 붙지 않는다", async () => {
    const log = await jobLog(true, PASSED_OUTPUT, { GITHUB_ACTIONS: "true" })
    assert.deepEqual(
      log.map((line) => line.split(" ")[0]),
      ["결과", "통과", "자식", "결과:"],
    )
  })

  test("로컬에서 실패하면 지금처럼 로그 경로만 내고 실패 내용을 붙이지 않는다", async () => {
    const log = await jobLog(false, FAILED_OUTPUT, {})
    assert.deepEqual(
      log.map((line) => line.split(" ")[0]),
      ["결과", "실패", "자식", "결과:"],
    )
  })
})

describe("ciFailureLog", () => {
  function file(name: string, body: string): string {
    const path = join(temp(), name)
    writeFileSync(path, body)
    return path
  }

  test("상한을 넘으면 첫 실패가 든 앞부분을 남기고 전체가 있는 산출물 이름을 알린다", () => {
    const got = ciFailureLog(file("node.log", FAILED_OUTPUT), "run-tests-logs-2", 4)
    assert.match(got[0], /^실패 로그 node\.log: \d+줄 가운데 앞 4줄만 낸다\. 전체는 산출물 run-tests-logs-2 에 있다$/)
    assert.deepEqual(got.slice(1), ["✖ failing tests:", "", "test at t/a.spec.ts:5:3", "✖ 값이 다르면 실패한다 (1.2ms)"])
  })

  test("실행이 끊겨 실패 모음이 없으면 통과한 테스트의 출력을 빼고 실패 표시 줄만 낸다", () => {
    const got = ciFailureLog(file("node.log", `${PASSED_OUTPUT}✖ 끊기기 전 실패 (1ms)\n`), "run-tests-logs-1")
    assert.deepEqual(got.slice(1), ["✖ 끊기기 전 실패 (1ms)"])
    assert.deepEqual(ciFailureLog(file("node.log", PASSED_OUTPUT), "run-tests-logs-1"), ["실패 로그 node.log: 실패 내용을 찾지 못했다. 전체는 산출물 run-tests-logs-1 에 있다"])
  })

  test("테스트를 시작하지 못하고 죽었으면 node 가 남긴 오류를 그대로 낸다", () => {
    assert.deepEqual(ciFailureLog(file("node.log", "node: bad option: --x\n"), null).slice(1), ["node: bad option: --x"])
  })

  test("타입 검사 로그는 오류 줄을 그대로 내고, 로그를 읽지 못하면 이유를 낸다", () => {
    assert.deepEqual(ciFailureLog(file("tsc.log", "a.ts(1,1): error TS2345: 다르다\n"), "run-tests-logs-checks").slice(1), ["a.ts(1,1): error TS2345: 다르다"])
    assert.match(ciFailureLog(join(temp(), "node.log"), null)[0], /^실패 로그 node\.log: 읽지 못했다/)
  })
})
