// lib/orca-rejected-flags.ts 의 기록과, proc.ts 가 실패한 호출을 넘기는 자리(reportFailure)를 자식 프로세스 없이 본다.
// lib/orca.ts 를 불러오면 기록 함수가 등록된다. 응답은 Orca 1.4.321 에서 없는 옵션을 붙여 받은 그대로다.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { orca, orcaBin } from "./orca.ts"
import { dropRejectedFlags, noteRejection, readRejectedFlags, rejectionOf } from "./orca-rejected-flags.ts"
import { reportFailure, watchFailures, withRun, type RunResult } from "./proc.ts"

let dir: string
let file: string
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  saved = { ...process.env }
  dir = tempDir("orca-rejected-")
  file = join(dir, "orca-rejected-flags.json")
  process.env.ORCH_MACHINE_DIR = dir
  process.env.ORCA_APP_VERSION = "1.4.321"
  delete process.env.ORCA
})
afterEach(() => {
  process.env = saved
  watchFailures({ bin: orcaBin, seen: noteRejection })
})

const failed = (stdout: string, stderr = ""): RunResult => ({ code: 1, stdout, stderr, timedOut: false })
const rejected = (message: string, code = "invalid_argument") => failed(`${JSON.stringify({ ok: false, error: { code, message } })}\n`, `error: ${code}: ${message}\n`)
const UNKNOWN_FROM = rejected("Unknown flag --from for command: orchestration run-list")
const RUN_LIST = ["orchestration", "run-list", "--from", "term_secret", "--json"]
const later = () => performance.now() + 60_000

describe("거절 알아보기", () => {
  test("모르는 옵션이라는 거절에서 명령과 옵션 이름을 읽는다", () => {
    const want = { command: "orchestration run-list", flag: "--from", extra: false, remote: false, passed: false }
    assert.deepEqual(rejectionOf(RUN_LIST, UNKNOWN_FROM), want)
    assert.deepEqual(rejectionOf(["orchestration", "run-list", "--from=term_secret"], UNKNOWN_FROM), want)
    // --json 없이 부르면 stderr 에만 있다
    const plain = failed("", "Next step: Valid flags: --cursor\nerror: invalid_argument: Unknown flag --from for command: orchestration run-list\n")
    assert.deepEqual(rejectionOf(RUN_LIST, plain), want)
    // --full 을 붙이면 앞의 오류 코드가 없다
    assert.deepEqual(rejectionOf(RUN_LIST, failed("", "Unknown flag --from for command: orchestration run-list\nNext step: Valid flags: --cursor\n")), want)
  })

  test("모르는 명령이라는 거절에서는 앞 두 낱말만 읽고 뒤에 붙은 값은 읽지 않는다", () => {
    assert.deepEqual(rejectionOf(["orchestration", "nosuch", "hunter", "--json"], rejected("Unknown command: orchestration nosuch hunter")), {
      command: "orchestration nosuch",
      flag: null,
      extra: true,
      remote: false,
      passed: false,
    })
    assert.deepEqual(rejectionOf(["nosuch", "pa55word"], rejected("Unknown command: nosuch pa55word")), { command: "nosuch", flag: null, extra: true, remote: false, passed: false })
  })

  test("있는 명령 뒤에 인자가 남아 거절되면 그렇다고만 표시하고 남은 인자는 적지 않는다", () => {
    const args = ["orchestration", "worker-list", "--limit", "100"]
    const want = { command: "orchestration worker-list", flag: null, extra: true, remote: false, passed: false }
    assert.deepEqual(rejectionOf(args, rejected("Unknown command: orchestration worker-list 100")), want)
    // 남은 인자가 비었거나 줄바꿈으로 시작한다
    assert.deepEqual(rejectionOf(args, rejected("Unknown command: orchestration worker-list ")), want)
    assert.deepEqual(rejectionOf(args, rejected("Unknown command: orchestration worker-list \nabc")), want)
    assert.deepEqual(rejectionOf(args, rejected("Unknown command: orchestration worker-list")), { ...want, extra: false })
  })

  test("출력의 JSON 응답이 다른 오류면 stderr 에 같은 문구가 있어도 기록 대상이 아니다", () => {
    const { stdout } = rejected("연결이 끊겼다", "runtime_error")
    for (const line of ["Unknown command: foo", "Unknown flag --from for command: orchestration run-list"])
      assert.equal(rejectionOf(["foo", "--from", "x"], failed(stdout, `error: runtime_error: 연결이 끊겼다\n${line}\n`)), null, line)
  })

  test("값이 틀리거나 빠진 거절과 다른 실패는 기록 대상이 아니다", () => {
    for (const message of ["Invalid positive safe integer for --limit: abc", "Missing value for --limit.", "Missing required --repo"])
      assert.equal(rejectionOf(RUN_LIST, rejected(message)), null, message)
    assert.equal(rejectionOf(RUN_LIST, rejected("Unknown flag --from for command: orchestration run-list", "runtime_error")), null)
    assert.equal(rejectionOf(RUN_LIST, failed("깨진 출력 invalid_argument", "")), null)
  })

  test("보낸 글이 옵션처럼 읽혀 거절되면 그 글을 적지 않는다", () => {
    const text = "--비밀 값은 abc"
    assert.equal(rejectionOf(["terminal", "send", "--text", text], rejected(`Unknown flag ${text} for command: terminal send`)), null)
  })

  test("-- 뒤로 받아 worker-start 에 넘긴 옵션의 거절은 오타일 수 있다고 표시하되 빼지 않는다", () => {
    const argv = process.argv
    const start = ["orchestration", "worker-start", "--title", "x", "--model", "opus"]
    const passed = (args: string[], command: string, flag: string) => rejectionOf(args, rejected(`Unknown flag ${flag} for command: ${command}`))?.passed
    try {
      for (const given of [["--title", "x"], ["--title=x"]]) {
        process.argv = [...argv.slice(0, 2), "--spec", "a.md", "--", ...given]
        assert.equal(passed(start, "orchestration worker-start", "--title"), true, given[0])
        // orch 가 스스로 채운 옵션
        assert.equal(passed(start, "orchestration worker-start", "--model"), false)
        // -- 뒤의 글은 worker-start 에만 넘어간다
        assert.equal(passed(["terminal", "read", "--title", "x"], "terminal read", "--title"), false)
      }
      // -- 앞의 옵션은 orch 의 것이다
      process.argv = [...argv.slice(0, 2), "--title", "x"]
      assert.equal(passed(start, "orchestration worker-start", "--title"), false)
    } finally {
      process.argv = argv
    }
  })

  test("다른 Orca 로 보내는 호출의 거절은 따로 표시한다", () => {
    for (const remote of [["--on", "peer"], ["--on=peer"], ["--environment", "peer"], ["--pairing-code", "x"]])
      assert.equal(rejectionOf([...RUN_LIST, ...remote], UNKNOWN_FROM)?.remote, true, remote[0])
  })
})

describe("거절 기록", () => {
  test("같은 명령과 옵션은 한 줄로 두고 처음 시각을 지키며 값은 적지 않는다", () => {
    noteRejection(RUN_LIST, UNKNOWN_FROM, 1_000)
    noteRejection(RUN_LIST, UNKNOWN_FROM, 5_000)
    noteRejection(["orchestration", "nosuch"], rejected("Unknown command: orchestration nosuch"), 6_000)
    assert.deepEqual(readRejectedFlags(), [
      { command: "orchestration run-list", flag: "--from", extra: false, version: "1.4.321", remote: false, passed: false, first: 1_000, last: 5_000 },
      { command: "orchestration nosuch", flag: null, extra: false, version: "1.4.321", remote: false, passed: false, first: 6_000, last: 6_000 },
    ])
    assert.doesNotMatch(readFileSync(file, "utf8"), /term_secret/)
  })

  test("명령이 없다는 거절과 인자가 남았다는 거절은 따로 남긴다", () => {
    noteRejection(["orchestration", "worker-list"], rejected("Unknown command: orchestration worker-list"))
    noteRejection(["orchestration", "worker-list", "--limit", "100"], rejected("Unknown command: orchestration worker-list 100"))
    assert.deepEqual(
      readRejectedFlags().map((row) => row.extra),
      [false, true],
    )
    assert.doesNotMatch(readFileSync(file, "utf8"), /"100"| 100/)
  })

  test("이 컴퓨터의 Orca 로 보낸 호출에서 한 번이라도 거절되면 다른 Orca 로 보낸 호출로 표시하지 않는다", () => {
    const remote = () => readRejectedFlags().map((row) => row.remote)
    noteRejection([...RUN_LIST, "--on", "peer"], UNKNOWN_FROM)
    assert.deepEqual(remote(), [true])
    noteRejection(RUN_LIST, UNKNOWN_FROM)
    noteRejection([...RUN_LIST, "--on", "peer"], UNKNOWN_FROM)
    assert.deepEqual(remote(), [false])
  })

  test("다른 프로세스가 쓰는 중이면 기다리지 않고, 원래 결과도 그대로 돌려준다", () => {
    writeFileSync(`${file}.lock`, "1-other")
    const started = performance.now()
    assert.equal(reportFailure(["orca", ...RUN_LIST], UNKNOWN_FROM, later()), UNKNOWN_FROM)
    // 잠금의 기본 대기는 5초다
    assert.ok(performance.now() - started < 1_000)
    assert.deepEqual(readRejectedFlags(), [])
  })

  test("깨진 기록 파일은 빈 기록으로 읽고 다음 거절이 새로 쓴다", () => {
    writeFileSync(file, "{")
    assert.deepEqual(readRejectedFlags(), [])
    noteRejection(RUN_LIST, UNKNOWN_FROM, 1_000)
    assert.equal(readRejectedFlags().length, 1)
  })

  test("지울 때는 고른 줄만 지운다", () => {
    noteRejection(RUN_LIST, UNKNOWN_FROM, 1_000)
    noteRejection(["orchestration", "nosuch"], rejected("Unknown command: orchestration nosuch"), 2_000)
    dropRejectedFlags((row) => row.flag === "--from")
    assert.deepEqual(
      readRejectedFlags().map((row) => row.command),
      ["orchestration nosuch"],
    )
  })
})

describe("테스트와 실제 머신 폴더", () => {
  test("테스트 프로세스가 임시 머신 폴더를 받지 않았으면 읽지도 쓰지도 않는다", () => {
    delete process.env.ORCH_MACHINE_DIR
    // 막지 못하면 이 임시 홈의 .cache/orch 에 쓴다
    process.env.HOME = dir
    noteRejection(RUN_LIST, UNKNOWN_FROM)
    dropRejectedFlags(() => true)
    assert.deepEqual(readRejectedFlags(), [])
    assert.equal(existsSync(join(dir, ".cache")), false)
  })

  test("주입한 가짜 실행 함수가 답한 거절은 머신 폴더를 받았어도 기록하지 않는다", () => {
    const done = withRun(
      () => UNKNOWN_FROM,
      () => orca(RUN_LIST, { asTerminal: "term_a" }),
    )
    assert.equal(done.code, 1)
    assert.equal(existsSync(file), false)
  })
})

describe("실패한 호출을 넘기는 자리", () => {
  test("실제로 띄운 orca 의 거절은 orca() 를 거치지 않은 호출이어도 기록된다", () => {
    reportFailure([orcaBin(), ...RUN_LIST], UNKNOWN_FROM, later())
    assert.equal(readRejectedFlags()[0]?.flag, "--from")
  })

  test("다른 프로그램, 성공한 호출, 시간을 넘긴 호출, 제한까지 남은 시간이 없는 호출은 넘기지 않는다", () => {
    let seen = 0
    watchFailures({ bin: orcaBin, seen: () => void seen++ })
    reportFailure(["git", "status"], UNKNOWN_FROM, later())
    reportFailure(["orca", "status"], { ...UNKNOWN_FROM, code: 0 }, later())
    reportFailure(["orca", "status"], { ...UNKNOWN_FROM, code: 124, timedOut: true }, later())
    reportFailure(["orca", "status"], UNKNOWN_FROM, performance.now() + 50)
    assert.equal(seen, 0)
    reportFailure(["orca", "status"], UNKNOWN_FROM, later())
    assert.equal(seen, 1)
  })

  test("보는 함수가 던지거나 받은 결과를 고쳐도 원래 결과는 그대로다", () => {
    const before = { ...UNKNOWN_FROM }
    watchFailures({
      bin: orcaBin,
      seen: (_args, result) => {
        Object.assign(result, { code: 0, stdout: "", stderr: "" })
        throw new Error("기록 실패")
      },
    })
    assert.equal(reportFailure(["orca", "status"], UNKNOWN_FROM, later()), UNKNOWN_FROM)
    assert.deepEqual(UNKNOWN_FROM, before)
  })
})
