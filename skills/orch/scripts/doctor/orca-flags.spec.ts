// orch doctor 의 Orca 거절 판정(doctor/orca-flags.ts). 실제 orca 와 머신 폴더는 쓰지 않는다.
import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withProbe } from "../lib/distribution/multi-mac-policy.ts"
import { doctorNext } from "../lib/help/doctor.ts"
import { noteRejection, readRejectedFlags } from "../lib/orca-rejected-flags.ts"
import { reportFailure, withRun, type RunResult } from "../lib/proc.ts"
import { checkOrcaFlags } from "./orca-flags.ts"
import { main } from "./orch-doctor.ts"

const DAY = 24 * 60 * 60 * 1000
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  saved = { ...process.env }
  process.env.ORCH_MACHINE_DIR = tempDir("orca-flags-")
  process.env.ORCA_APP_VERSION = "1.4.321"
  delete process.env.ORCA
})
afterEach(() => {
  process.env = saved
})

// 실제로 띄운 orca 가 거절한 것과 같은 길로 기록한다
function reject(args: string[], message: string): void {
  const stdout = JSON.stringify({ ok: false, error: { code: "invalid_argument", message } })
  reportFailure(["orca", ...args], { code: 1, stdout, stderr: "", timedOut: false }, performance.now() + 60_000)
}

const rejectFrom = () => reject(["orchestration", "run-list", "--from", "term_secret"], "Unknown flag --from for command: orchestration run-list")

type Command = { path: string[]; aliases: string[][]; flags: string[] }
const runList = (...flags: string[]): Command => ({ path: ["orchestration", "run-list"], aliases: [], flags: ["help", "json", ...flags] })

// 설치된 Orca 가 commands 를 받는다고 답할 때의 판정. null 이면 agent-context 를 읽지 못한다. 줄이 다 나간 것으로 보고 기록도 지운다. unsent 면 지우지 않는다
function lines(commands: Command[] | null, { now, unsent = false }: { now?: number; unsent?: boolean } = {}): { out: string[]; calls: string[][] } {
  const calls: string[][] = []
  const answer = (argv: string[]): RunResult => {
    calls.push(argv)
    return commands ? { code: 0, stdout: JSON.stringify({ schemaVersion: 1, commands }), stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false }
  }
  const found = withRun(answer, () => checkOrcaFlags(now))
  if (!unsent) found.forget()
  return { out: found.lines, calls }
}

test("Orca 가 옵션을 거절한 호출이 있으면 명령, 옵션, 시각, 버전과 할 일을 한 줄로 알린다", () => {
  rejectFrom()
  reject(["orchestration", "nosuch"], "Unknown command: orchestration nosuch")
  const { out } = lines([runList("limit")])
  assert.equal(out.length, 1)
  const when = String.raw`\d{4}-\d\d-\d\d \d\d:\d\d 부터, 마지막 \d{4}-\d\d-\d\d \d\d:\d\d, Orca 1\.4\.321`
  assert.match(out[0], new RegExp(`^ORCA-FLAG-REJECTED orchestration run-list --from ${when}; orchestration nosuch \\(명령\\) ${when}$`))
  assert.doesNotMatch(out[0], /term_secret/)
  assert.match(doctorNext(out)[0], /다음: .*orch 를 갱신한다/)
})

test("설치된 Orca 를 조회하는 동안 새로 기록된 거절은 지우지 않고 함께 알린다", () => {
  rejectFrom()
  const answer = (): RunResult => {
    reject(["terminal", "list", "--limit", "1"], "Unknown flag --limit for command: terminal list")
    return { code: 0, stdout: JSON.stringify({ commands: [runList("from")] }), stderr: "", timedOut: false }
  }
  const found = withRun(answer, () => checkOrcaFlags())
  found.forget()
  assert.match(found.lines.join("\n"), /^ORCA-FLAG-REJECTED terminal list --limit [^;]*$/)
  assert.deepEqual(
    readRejectedFlags().map((row) => row.flag),
    ["--limit"],
  )
})

test("다른 Orca 로 보낸 호출에서만 거절됐으면 그렇다고 함께 알린다", () => {
  reject(["orchestration", "send", "--on", "peer"], "Unknown flag --on for command: orchestration send")
  assert.match(lines([]).out[0], /orchestration send --on \(다른 Orca 로 보낸 호출\) /)
})

test("-- 뒤로 받은 옵션의 거절은 오타일 수 있다고 함께 알리고, orch 가 채워 거절되면 그 말을 뺀다", () => {
  const argv = process.argv
  const start = () => reject(["orchestration", "worker-start", "--effort", "high"], "Unknown flag --effort for command: orchestration worker-start")
  try {
    process.argv = [...argv.slice(0, 2), "--", "--effort", "high"]
    start()
    assert.match(lines([]).out[0], /worker-start --effort \(`--` 뒤로 받은 옵션이라 오타일 수 있다\) /)
  } finally {
    process.argv = argv
  }
  start()
  assert.match(lines([]).out[0], /worker-start --effort \d{4}-/)
})

test("거절된 기록이 없으면 orca 를 부르지 않고 아무 줄도 내지 않는다", () => {
  assert.deepEqual(lines([]), { out: [], calls: [] })
})

test("설치된 Orca 가 그 옵션이나 명령을 다시 받으면 알리지 않고 기록을 지운다", () => {
  rejectFrom()
  reject(["account", "remove"], "Unknown command: account remove")
  const accepted = [runList("from"), { path: ["account", "rm"], aliases: [["account", "remove"]], flags: ["help"] }]
  assert.deepEqual(lines(accepted).out, [])
  assert.deepEqual(readRejectedFlags(), [])
})

test("값을 받던 옵션이 스위치로 바뀌어 인자가 남은 거절은 명령이 있어도 지우지 않고 그 뜻을 알린다", () => {
  reject(["orchestration", "worker-list", "--limit", "100"], "Unknown command: orchestration worker-list 100")
  const { out } = lines([{ path: ["orchestration", "worker-list"], aliases: [], flags: ["limit"] }])
  assert.match(out[0], /^ORCA-FLAG-REJECTED orchestration worker-list \(명령\) \(뒤에 인자가 남아 거절됐다\. 값을 받던 옵션이 스위치로 바뀌었을 수 있다\) \d{4}-/)
  assert.doesNotMatch(out[0], /100/)
  assert.equal(readRejectedFlags().length, 1)
})

test("agent-context 를 읽지 못해도 알리고, 이틀이 지나지 않은 거절은 지우지 않는다", () => {
  rejectFrom()
  assert.equal(lines(null, { now: Date.now() + 2 * DAY - 60_000 }).out.length, 1)
  assert.equal(readRejectedFlags().length, 1)
})

test("이틀이 지난 거절은 한 번 알린 뒤 지워 다음 doctor 에는 나오지 않는다", () => {
  rejectFrom()
  const now = Date.now() + 3 * DAY
  // 출력이 끊겼거나 --dry-run 이면 지우지 않아 다음에 다시 알린다
  assert.match(lines([runList()], { now, unsent: true }).out[0], /run-list --from/)
  assert.match(lines([runList()], { now }).out[0], /run-list --from/)
  assert.deepEqual(readRejectedFlags(), [])
  assert.deepEqual(lines([runList()], { now }).out, [])
})

test("이틀이 지났어도 설치된 Orca 가 다시 받는 옵션은 알리지 않고 지운다", () => {
  rejectFrom()
  assert.deepEqual(lines([runList("from")], { now: Date.now() + 3 * DAY }).out, [])
  assert.deepEqual(readRejectedFlags(), [])
})

test("알림이 나가는 사이 다시 거절된 오래된 기록은 지우지 않는다", () => {
  rejectFrom()
  const found = withRun(
    () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    () => checkOrcaFlags(Date.now() + 3 * DAY),
  )
  assert.equal(found.lines.length, 1)
  noteRejection(["orchestration", "run-list", "--from", "x"], { code: 1, stdout: "", stderr: "Unknown flag --from for command: orchestration run-list", timedOut: false }, Date.now() + 3 * DAY)
  found.forget()
  assert.equal(readRejectedFlags().length, 1)
})

test("고쳐진 기록도 출력이 끊겼거나 --dry-run 이면 지우지 않는다", () => {
  rejectFrom()
  assert.deepEqual(lines([runList("from")], { unsent: true }).out, [])
  assert.equal(readRejectedFlags().length, 1)
})

test("orch doctor 는 오래된 거절을 화면에 낸 뒤에 지우고, --dry-run 이면 남긴다", async () => {
  const HOUR = 60 * 60 * 1000
  noteRejection(["orchestration", "run-list", "--from", "x"], { code: 1, stdout: "", stderr: "Unknown flag --from for command: orchestration run-list", timedOut: false }, Date.now() - 2 * DAY - HOUR)
  const home = tempDir("orca-flags-home-")
  const env = { HOME: home, CLAUDE_CONFIG_DIR: `${home}/claude`, ORCA_USER_DATA_PATH: `${home}/orca`, PATH: home, ORCH_MACHINE_DIR: process.env.ORCH_MACHINE_DIR }
  const told = /^ORCA-FLAG-REJECTED orchestration run-list --from /m
  // 알림이 나가는 순간 남아 있던 기록의 수. 지운 뒤에 내면 그 사이 끊겼을 때 알림 없이 사라진다
  let kept = -1
  const doctor = (...args: string[]) =>
    inProcess(
      () => {
        const write = process.stdout.write.bind(process.stdout) as (...rest: unknown[]) => boolean
        process.stdout.write = ((...rest: unknown[]) => {
          if (told.test(String(rest[0]))) kept = readRejectedFlags().length
          return write(...rest)
        }) as typeof process.stdout.write
        return withProbe(
          () => ({ status: 127, stdout: "" }),
          () => main(["--skip-version", "--skip-questions", "--repo", home, ...args]),
        )
      },
      { env, cwd: home },
    )
  assert.match((await doctor("--dry-run")).stdout, told)
  assert.equal(readRejectedFlags().length, 1)
  kept = -1
  assert.match((await doctor()).stdout, told)
  assert.equal(kept, 1)
  assert.deepEqual(readRejectedFlags(), [])
  assert.doesNotMatch((await doctor()).stdout, told)
})
