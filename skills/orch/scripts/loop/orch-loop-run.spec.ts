import assert from "node:assert/strict"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fakeBin, linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { createStatefulRun } from "../../tests/fixtures/stateful-run.ts"
import { loopFakeCommands } from "../../tests/helpers/loop-fake-commands.ts"
import { testReport } from "../../tests/helpers/in-process.ts"
import { loopCall } from "../../tests/helpers/loop-inproc.ts"
import { main, reportError } from "./orch-loop.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"

const result = (code: number, stdout = "", stderr = "", timedOut = false): RunResult => ({ code, stdout, stderr, timedOut })
const statefulRun = createStatefulRun(loopFakeCommands, (argv) => {
  assert.fail(`가짜 실행기로 평가할 수 없는 명령: ${argv.join(" ")}`)
})

test("gh 함수는 규칙에 따라 출력·종료하고 환경과 cwd를 기록한다", (t) => {
  const dir = tempDir("loop-run-gh-", t)
  const gh = fakeBin(dir, "gh", [{ args: ["fail"], code: 7, stdout: "out\n", stderr: "err\n" }], { recordEnv: ["LOOP_TEST", "LOOP_MISSING"] })
  const opts = { cwd: dir, env: { GH: gh.path, LOOP_TEST: "value", LOOP_MISSING: undefined } }
  assert.deepEqual(statefulRun([gh.path, "pr", "list"], opts), result(0))
  assert.deepEqual(statefulRun([gh.path, "fail"], opts), result(7, "out\n", "err\n"))
  assert.deepEqual(gh.calls(), [
    { argv: ["pr", "list"], cwd: dir, env: { LOOP_TEST: "value", LOOP_MISSING: null } },
    { argv: ["fail"], cwd: dir, env: { LOOP_TEST: "value", LOOP_MISSING: null } },
  ])
})

test("orca와 ps는 인자를 받고 상태를 갱신하며 성공·실패를 반환한다", (t) => {
  const dir = tempDir("loop-run-state-", t)
  const file = join(dir, "state.json")
  for (const command of ["ORCA", "PS"]) {
    const bin = linkBin(
      dir,
      command.toLowerCase(),
      `
      const fs = require('node:fs')
      const file = process.env.FAKE_DIR + '/state.json'
      const state = JSON.parse(fs.readFileSync(file, 'utf8'))
      fs.writeFileSync(file, JSON.stringify({ ...state, calls: state.calls + 1 }))
      process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\\n')
      process.stderr.write(state.code ? 'offline\\n' : '')
      process.exit(state.code)
    `,
    )
    const opts = { cwd: dir, env: { [command]: bin, FAKE_DIR: dir } }
    for (const code of [0, 1]) {
      writeFileSync(file, JSON.stringify({ code, calls: 0 }))
      assert.deepEqual(statefulRun([bin, "check"], opts), result(code, '["check"]\n', code ? "offline\n" : ""))
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { code, calls: 1 })
    }
  }
})

test("가짜 본문 예외는 명령 실패로 돌려준다", (t) => {
  const dir = tempDir("loop-run-error-", t)
  const gh = linkBin(dir, "gh", "throw new Error('broken fake')")
  const done = statefulRun([gh], { env: { GH: gh } })
  assert.equal(done.code, 1)
  assert.match(done.stderr, /broken fake/)
  assert.equal(done.timedOut, false)
})

test("대상 밖의 명령이나 지연된 Orca는 인자와 시간 제한을 실행 함수에 넘긴다", (t) => {
  const dir = tempDir("loop-run-fallback-", t)
  const orca = linkBin(dir, "orca", 'throw new Error("직접 평가되면 안 된다")')
  const opts = { cwd: dir, env: { ORCA: orca, FAKE_DIR: dir }, timeoutMs: 30 }
  const seen: { argv: string[]; opts: RunOptions | undefined }[] = []
  const run = createStatefulRun(loopFakeCommands, (argv, opts) => {
    seen.push({ argv, opts })
    return result(124, "", "", true)
  })
  const states = ['{"sleep": 1}', '{"slow_run_current": true}', "{"]
  for (const state of states) {
    writeFileSync(join(dir, "orca.json"), state)
    assert.deepEqual(run([orca, "check"], opts), result(124, "", "", true))
  }
  assert.deepEqual(run(["other"], opts), result(124, "", "", true))
  assert.deepEqual(seen, [...states.map(() => ({ argv: [orca, "check"], opts })), { argv: ["other"], opts }])
})

test("셸·상대 경로·없는 파일·실행 권한이나 셰뱅이 없는 파일은 실행 함수에 맡긴다", (t) => {
  const dir = tempDir("loop-run-invalid-", t)
  const shell = join(dir, "ps")
  writeFileSync(shell, "#!/bin/sh\nexit 7\n", { mode: 0o755 })
  const notExecutable = join(dir, "not-executable")
  writeFileSync(notExecutable, "#!/usr/bin/env node\n")
  const noShebang = join(dir, "no-shebang")
  writeFileSync(noShebang, "process.exitCode = 0\n")
  chmodSync(noShebang, 0o755)
  linkBin(dir, "gh", 'throw new Error("직접 평가되면 안 된다")')
  const run = createStatefulRun(loopFakeCommands, ([bin], opts) => result(7, JSON.stringify([bin, opts?.cwd])))
  for (const bin of [shell, "./gh", join(dir, "missing"), notExecutable, noShebang]) {
    const opts = { cwd: dir, env: { GH: bin } }
    assert.deepEqual(run([bin], opts), result(7, JSON.stringify([bin, dir])), bin)
  }
})

test("인자 없는 exit은 앞서 정한 exitCode를 유지한다", (t) => {
  const dir = tempDir("loop-run-exit-", t)
  const gh = linkBin(dir, "gh", "process.exitCode = 3; process.exit()")
  assert.deepEqual(statefulRun([gh], { env: { GH: gh } }), result(3))
})

test("console의 동기 출력은 stdout과 stderr에 모인다", (t) => {
  const dir = tempDir("loop-run-console-", t)
  const gh = linkBin(dir, "gh", "console.log('value %d', 3); console.info({ ok: true }); console.warn('warn'); console.error('error')")
  assert.deepEqual(statefulRun([gh], { env: { GH: gh } }), result(0, "value 3\n{ ok: true }\n", "warn\nerror\n"))
})

test("작업 폴더를 정하지 못한 저장소에서는 짧은 출력이어도 이유를 stderr 에 내고 1로 끝낸다", async (t) => {
  const dir = tempDir("loop-folder-", t)
  mkdirSync(join(dir, ".git"))
  for (const name of [".orch", ".foreman"]) {
    mkdirSync(join(dir, name))
    writeFileSync(join(dir, name, "board.json"), "{}")
  }
  const done = await loopCall(async () => (await main(["--status", "--repo", dir]).catch(reportError)) ?? Number(process.exitCode), { env: { ORCH_OUTPUT: "short", ORCH_DIR: undefined } })
  assert.equal(done.code, 1)
  assert.match(done.stderr, /^orch-loop: STATE-FOLDER .*정할 수 없다/)
})

test("루프 진입점은 main의 예외를 stdout에 남기고 1로 끝낸다", async (t) => {
  const dir = tempDir("loop-main-error-", t)
  const done = await loopCall(
    async () => {
      const write = process.stdout.write
      let first = true
      process.stdout.write = ((...args: Parameters<typeof write>) => {
        if (first && !testReport(args[0])) {
          first = false
          throw new Error("forced-main-error")
        }
        return write.apply(process.stdout, args)
      }) as typeof write
      try {
        const code = await main(["--status", "--repo", dir]).catch(reportError)
        return code ?? Number(process.exitCode)
      } finally {
        process.stdout.write = write
      }
    },
    { env: { ORCH_OUTPUT: "full", ORCH_DIR: undefined } },
  )
  assert.deepEqual(done.spawned, [])
  assert.equal(done.code, 1, done.stderr)
  assert.match(done.stdout, /^orch-loop: Error: forced-main-error/)
  assert.equal(done.stderr, "")
})
