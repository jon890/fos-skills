import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { main as launch, reportError as launchError } from "../../scripts/worker/launch-worker.ts"
import { main as doctor, reportError as doctorError } from "../../scripts/doctor/orch-doctor.ts"
import { launchRunner, serve as launchFixture } from "../fixtures/launch-worker-run.ts"
import { doctorRunner, serve as doctorFixture } from "../fixtures/orch-doctor-run.ts"
import { inProcess } from "../helpers/in-process.ts"

test("launch 와 doctor 의 Orca 가짜가 인자, 작업 폴더, 상태와 종료 코드를 전달한다", (t) => {
  const dir = tempDir("worker-doctor-run-", t)
  const state = join(dir, "state.json")
  const bin = linkBin(
    dir,
    "orca",
    `
const fs = require('node:fs')
const file = process.env.STATE
fs.writeFileSync(file, String(Number(fs.readFileSync(file, 'utf8')) + 1))
console.log(process.argv.slice(2).join(':'))
console.error('diagnostic')
fs.writeSync(1, process.cwd() + '\\n')
process.exitCode = process.argv.includes('fail') ? 3 : 0
process.exit()`,
  )
  for (const runner of [launchRunner, doctorRunner]) {
    const run = runner((argv) => assert.fail(argv.join(" ")))
    for (const [arg, code] of [
      ["ok", 0],
      ["fail", 3],
    ] as const) {
      writeFileSync(state, "0")
      assert.deepEqual(run([bin, arg], { cwd: dir, env: { ORCA: bin, STATE: state } }), {
        code,
        stdout: `${arg}\n${dir}\n`,
        stderr: "diagnostic\n",
        timedOut: false,
      })
      assert.equal(readFileSync(state, "utf8"), "1")
    }
  }
})

test("doctor 의 지연 응답은 실행기에 제한 시간을 전달하고 시간 초과 결과를 받는다", () => {
  const bin = "/fake/orca"
  const timedOut = { code: 124, stdout: "", stderr: "", timedOut: true }
  const run = doctorRunner((argv, opts) => {
    assert.deepEqual(argv, [bin])
    assert.equal(opts?.timeoutMs, 30)
    return timedOut
  })
  assert.deepEqual(run([bin], { env: { ORCA: bin, FAKE_SLEEP: "10" }, timeoutMs: 30 }), timedOut)
})

for (const [prefix, main, reportError, fixture] of [
  ["launch-worker", launch, launchError, launchFixture],
  ["orch-doctor", doctor, doctorError, doctorFixture],
] as const) {
  test(`${prefix} 진입점에서 출력 오류가 나면 오류 처리기가 종료 코드와 진단을 남긴다`, async () => {
    for (const call of [
      fixture,
      async (args: string[]) => {
        try {
          return await main(args)
        } catch (error) {
          reportError(error)
          return Number(process.exitCode)
        }
      },
    ]) {
      const done = await inProcess(async () => {
        const write = process.stdout.write
        process.stdout.write = () => {
          throw new Error("forced-output-error")
        }
        try {
          return await call(["--help"])
        } finally {
          process.stdout.write = write
        }
      })
      assert.equal(done.code, 1, done.stderr)
      assert.match(done.stderr, new RegExp(`${prefix}: Error: forced-output-error`))
      assert.deepEqual(done.spawned, [])
    }
  })
}
