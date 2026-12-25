// orch doctor 의 Orca 거절 판정(doctor/orca-flags.ts). 실제 orca 와 머신 폴더는 쓰지 않는다.
import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { doctorNext } from "../lib/help/doctor.ts"
import { readRejectedFlags } from "../lib/orca-rejected-flags.ts"
import { reportFailure, withRun, type RunResult } from "../lib/proc.ts"
import { orcaFlagLines } from "./orca-flags.ts"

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

// 설치된 Orca 가 commands 를 받는다고 답할 때의 판정. null 이면 agent-context 를 읽지 못한다
function lines(commands: Command[] | null, options: Parameters<typeof orcaFlagLines>[0] = {}): { out: string[]; calls: string[][] } {
  const calls: string[][] = []
  const answer = (argv: string[]): RunResult => {
    calls.push(argv)
    return commands ? { code: 0, stdout: JSON.stringify({ schemaVersion: 1, commands }), stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false }
  }
  return { out: withRun(answer, () => orcaFlagLines(options)), calls }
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
  assert.match(withRun(answer, () => orcaFlagLines()).join("\n"), /^ORCA-FLAG-REJECTED terminal list --limit [^;]*$/)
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

test("이틀이 지난 거절은 한 번 알리면서 지워 다음 doctor 에는 나오지 않는다", () => {
  rejectFrom()
  const now = Date.now() + 3 * DAY
  // --dry-run 은 알리기만 한다
  assert.match(lines([runList()], { now, dryRun: true }).out[0], /run-list --from/)
  assert.match(lines([runList()], { now }).out[0], /run-list --from/)
  assert.deepEqual(readRejectedFlags(), [])
  assert.deepEqual(lines([runList()], { now }).out, [])
})

test("이틀이 지났어도 설치된 Orca 가 다시 받는 옵션은 알리지 않고 지운다", () => {
  rejectFrom()
  assert.deepEqual(lines([runList("from")], { now: Date.now() + 3 * DAY }).out, [])
  assert.deepEqual(readRejectedFlags(), [])
})

test("--dry-run 이면 고쳐진 기록을 알리지 않되 지우지도 않는다", () => {
  rejectFrom()
  assert.deepEqual(lines([runList("from")], { dryRun: true }).out, [])
  assert.equal(readRejectedFlags().length, 1)
})
