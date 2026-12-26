// lib/queue/finish-launch.ts 의 keepFinish: 묶음을 다시 만들거나 이어받을 때 PR 하나의 마무리가 머지를 이어 기다리게 한다.
// 프로세스를 띄우지 않는다. 마무리의 실행권은 이 프로세스가 쥐어 도는 마무리를 흉내 내고, 띄우기는 withLaunch 로 바꾼다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import type { RunResult } from "../proc.ts"
import { finishBaseArgs, finishOutFile, finishPidFile, keepFinish, withLaunch } from "./finish-launch.ts"
import { beginFinish, rerunFile } from "./finish-claim.ts"

const PS: RunResult = { code: 0, stdout: "Mon Dec 15 10:00:00 2026 node --test\n", stderr: "", timedOut: false }

// keepFinish 를 한 번 부른다. running 이면 마무리가 도는 중이다
async function keep(t: TestContext, given: { running?: boolean; merged?: boolean; args?: string[]; script?: boolean; fails?: string } = {}) {
  const repo = tempDir("finish-launch-", t)
  mkdirSync(join(repo, ".git"))
  const queue = join(repo, ".orch", "queue")
  mkdirSync(queue, { recursive: true })
  mkdirSync(join(repo, ".orch", "state", "merged-at"), { recursive: true })
  const script = join(repo, "finish.ts")
  if (given.script !== false) writeFileSync(script, "")
  if (given.merged) writeFileSync(join(repo, ".orch", "state", "merged-at", "7"), "2026-12-14T00:00:00Z\n")
  const out = finishOutFile(queue, 7)
  writeFileSync(out, "앞 실행의 출력\n")
  const args = given.args ?? [...finishBaseArgs(repo, queue, 7), "--run", "run_x"]
  const launched: string[][] = []
  const launch = async (command: string[]) => {
    launched.push(command.slice(command.indexOf(script) + 1))
    return given.fails ?? ({} as never)
  }
  let reason: string | null = null
  let marked = false
  const done = await inProcess(
    async () => {
      if (given.running) assert.equal(beginFinish(repo, 7, finishPidFile(queue, 7)).kind, "run")
      reason = await withLaunch({ launch }, () => keepFinish(repo, "7", args))
      marked = rerunFile(repo, 7).read(existsSync)
      return 0
    },
    { env: { ORCH_DIR: undefined, FINISH_PR: script }, runner: (argv, opts, refuse) => (argv.includes("lstart=") || argv[0] === "ps" ? PS : repoRunner(argv, opts, refuse)) },
  )
  assert.equal(done.code, 0, done.stderr)
  return { reason, launched, marked, args, out: readFileSync(out, "utf8") }
}

test("도는 마무리는 다시 띄우지 않고 머지 대기 기한만 늘린다", async (t) => {
  const r = await keep(t, { running: true })
  assert.deepEqual([r.reason, r.launched, r.marked], [null, [], true])
})

test("머지를 보지 못한 채 끝난 마무리는 같은 인자로 다시 띄우고 앞 출력을 남긴다", async (t) => {
  const r = await keep(t)
  assert.deepEqual([r.reason, r.launched, r.marked], [null, [r.args], false])
  assert.equal(r.out, "앞 실행의 출력\n")
})

test("머지를 확인하고 끝난 마무리는 다시 띄우지 않는다", async (t) => {
  const r = await keep(t, { merged: true })
  assert.deepEqual([r.reason, r.launched], [null, []])
})

test("다시 띄우지 못하면 이유를 준다", async (t) => {
  assert.match((await keep(t, { script: false })).reason ?? "", /^마무리 스크립트가 없다: /)
  assert.equal((await keep(t, { fails: "node 를 실행하지 못했다" })).reason, "node 를 실행하지 못했다")
  assert.match((await keep(t, { args: ["7"] })).reason ?? "", /pid 파일이 없다/)
})
