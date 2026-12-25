import { workerRows } from "./worker/workers.ts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe } from "node:test"
import { fakeCommand, test } from "../../tests/helpers/command-test.ts"
import { unknownFlag } from "../../tests/helpers/orca-flags.ts"
import { orca, orcaBin, orcaJson, orcaJsonOrThrow, closeTerminal, repoVisibility, repoVisibilityActions, withFull } from "./orca.ts"
import { fakeCommandRules } from "../../tests/fixtures/fake-bin.ts"
import type { FakeBin } from "../../tests/fixtures/fake-bin.ts"

let dir: string
let fake: FakeBin
const saved = {
  ORCA: process.env.ORCA,
  ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND,
  ORCA_PANE_KEY: process.env.ORCA_PANE_KEY,
  ORCA_AGENT_PANE: process.env.ORCA_AGENT_PANE,
  ORCH_LOOP_BOUND: process.env.ORCH_LOOP_BOUND,
  CLAUDE_ENV_FILE: process.env.CLAUDE_ENV_FILE,
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "lib-orca-"))
  fake = fakeCommandRules(dir, "orca", [
    { args: ["good"], stdout: JSON.stringify({ ok: true, result: { workers: [{ id: "w1" }] } }) },
    { args: ["broken"], stdout: "{not json" },
    { args: ["fail"], stdout: "", stderr: "boom", code: 3 },
    { args: ["stale-only"], stdout: "stdout 오류", stderr: "STALE-BUNDLE orch: 옛 설치본", code: 1 },
    { args: ["stale-and-error"], stdout: "stdout 오류", stderr: "STALE-BUNDLE orch: 옛 설치본\nstderr 오류", code: 1 },
    { args: ["notok"], stdout: JSON.stringify({ ok: false, error: { code: "nope", message: "거부" } }) },
    { args: ["noresult"], stdout: JSON.stringify({ ok: true }) },
    { args: ["refused"], stdout: JSON.stringify({ ok: false, error: { code: "invalid_argument", message: "Unknown flag --long" } }, null, 2), code: 1 },
    { args: ["pretty"], stdout: JSON.stringify({ ok: true, result: { a: 1 } }, null, 2) },
  ])
  process.env.ORCA = fake.path
  delete process.env.ORCA_PANE_KEY
  delete process.env.ORCA_AGENT_PANE
  delete process.env.ORCH_LOOP_BOUND
  delete process.env.CLAUDE_ENV_FILE
  // ORCA_CLI_COMMAND 는 읽지 않는다. 엉뚱한 값을 두어 이 값이 쓰이지 않음을 본다.
  process.env.ORCA_CLI_COMMAND = join(dir, "must-not-run")
})

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(dir, { recursive: true, force: true })
})

describe("orcaBin", () => {
  test("ORCA 가 있으면 그 값이고 없으면 orca 다", () => {
    assert.equal(orcaBin(), fake.path)
    delete process.env.ORCA
    try {
      assert.equal(orcaBin(), "orca")
    } finally {
      process.env.ORCA = fake.path
    }
  })
})

describe("orca", () => {
  test("ORCA 의 실행 파일을 받은 인자 그대로 부른다", () => {
    const before = fake.calls().length
    const r = orca(["terminal", "list"])
    assert.equal(r.code, 0)
    assert.deepEqual(
      fake
        .calls()
        .slice(before)
        .map((c) => c.argv),
      [["terminal", "list"]],
    )
  })
})

describe("거절된 호출을 살아 있는 터미널로 다시 보내기", () => {
  for (const [verb, extra] of [
    ["check", ["--run", "run_a", "--peek"]],
    ["worker-list", []],
    ["worker-show", ["--dispatch", "ctx_a"]],
  ] as const) {
    test(`--from 을 받지 않는 ${verb} 는 옵션 없이 그 터미널 명의로 다시 보내 성공하고, Run 목록도 그 명의로 묻는다`, () => {
      const previous = process.env.ORCA_TERMINAL_HANDLE
      const at = join(dir, `rebind-${verb}`)
      const seen: (string | undefined)[] = []
      const listed: (string | undefined)[] = []
      const terminals = [{ handle: "live", connected: true, worktreePath: at }]
      process.env.ORCA = fakeCommand(join(at, "orca"), (args, opts) => {
        if (args[0] === "terminal") return { stdout: JSON.stringify({ ok: true, result: { terminals } }) }
        const handle = opts?.env?.ORCA_TERMINAL_HANDLE ?? process.env.ORCA_TERMINAL_HANDLE
        if (args[1] === "run-list") {
          listed.push(handle)
          return { stdout: JSON.stringify({ ok: true, result: { runs: [] } }) }
        }
        seen.push(handle)
        const refused = unknownFlag(args)
        if (refused) return refused
        return handle === "live" ? { stdout: JSON.stringify({ ok: true, result: { read: verb } }) } : { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "no_active_sender_terminal" } }) }
      })
      process.env.ORCA_TERMINAL_HANDLE = "dead"
      try {
        assert.deepEqual(orcaJson(["orchestration", verb, ...extra], { cwd: at }), { ok: true, data: { read: verb } })
        assert.deepEqual(seen, ["dead", "live"])
        assert.deepEqual(listed, ["live"])
      } finally {
        process.env.ORCA = fake.path
        if (previous === undefined) delete process.env.ORCA_TERMINAL_HANDLE
        else process.env.ORCA_TERMINAL_HANDLE = previous
      }
    })
  }
})

describe("orcaJson 의 실패 이유", () => {
  test("Orca 의 오류 코드와 이유를 맨 앞에 두어 여러 줄 본문 뒤에서 잘리지 않고, 보낸 글도 그대로 남는다", () => {
    const got = orcaJson(["refused", "--body", "첫 줄\n둘째 줄"])
    assert.equal(got.ok, false)
    const error = got.ok ? "" : got.error
    assert.equal(error.split("\n")[0], "invalid_argument: Unknown flag --long. orca refused --body 첫 줄")
    assert.match(error, /둘째 줄 가 종료 코드 1 로 끝났다: /)
  })
})

describe("withFull", () => {
  test("orchestration 명령에만 --full 을 한 번 붙인다", () => {
    assert.deepEqual(withFull(["orchestration", "worker-show", "--dispatch", "d"]), ["orchestration", "worker-show", "--dispatch", "d", "--full"])
    assert.deepEqual(withFull(["orchestration", "check", "--full", "--json"]), ["orchestration", "check", "--full", "--json"])
    assert.deepEqual(withFull(["terminal", "list"]), ["terminal", "list"])
    assert.deepEqual(withFull([]), [])
  })

  test("`-` 로 시작하는 제목, 본문, 질문, 선택지는 `--이름=값` 한 인자로 합친다", () => {
    assert.deepEqual(withFull(["orchestration", "send", "--subject", "--long 은", "--body", "- 첫 항목", "--to", "run:r"]), [
      "orchestration",
      "send",
      "--subject=--long 은",
      "--body=- 첫 항목",
      "--to",
      "run:r",
      "--full",
    ])
    assert.deepEqual(withFull(["orchestration", "ask", "--question", "-x 를 켤까", "--options", "--on,--off", "--full"]), [
      "orchestration",
      "ask",
      "--question=-x 를 켤까",
      "--options=--on,--off",
      "--full",
    ])
  })

  test("본문이 `--full` 이어도 본문으로 남고 --full 옵션을 따로 붙인다", () => {
    assert.deepEqual(withFull(["orchestration", "reply", "--id", "m", "--body", "--full"]), ["orchestration", "reply", "--id", "m", "--body=--full", "--full"])
  })

  test("`-` 로 시작하지 않는 글은 두 인자 그대로 둔다", () => {
    assert.deepEqual(withFull(["orchestration", "send", "--body", "본문 --long", "--full"]), ["orchestration", "send", "--body", "본문 --long", "--full"])
  })

  test("orca 도 orchestration 명령에 --full 을 붙인다", () => {
    const before = fake.calls().length
    orca(["orchestration", "run-current"])
    assert.deepEqual(
      fake
        .calls()
        .slice(before)
        .map((c) => c.argv),
      [["orchestration", "run-current", "--full"]],
    )
  })
})

describe("orcaJson", () => {
  test("--json 을 붙여 부르고 봉투의 result 를 data 로 낸다. orchestration 명령에는 --full 도 붙인다", () => {
    const before = fake.calls().length
    const r = orcaJson<{ workers: { id: string }[] }>(["orchestration", "worker-list", "good"])
    assert.deepEqual(r, { ok: true, data: { workers: [{ id: "w1" }] } })
    assert.deepEqual(
      fake
        .calls()
        .slice(before)
        .map((c) => c.argv),
      [["orchestration", "worker-list", "good", "--json", "--full"]],
    )
  })

  test("여러 줄로 들여 쓴 --full 의 JSON 도 읽는다", () => {
    assert.deepEqual(orcaJson(["orchestration", "pretty"]), { ok: true, data: { a: 1 } })
  })

  test("깨진 JSON 은 ok: false 다", () => {
    const r = orcaJson(["broken"])
    assert.equal(r.ok, false)
    assert.match(!r.ok ? r.error : "", /JSON/)
  })

  test("0 이 아닌 종료 코드는 ok: false 와 stderr 다", () => {
    const r = orcaJson(["fail"])
    assert.equal(r.ok, false)
    assert.match(!r.ok ? r.error : "", /3.*boom/)
  })

  test("stderr 에 STALE 안내만 있으면 stdout 오류를 보여 준다", () => {
    assert.deepEqual(orcaJson(["stale-only"]), {
      ok: false,
      error: "orca stale-only 가 종료 코드 1 로 끝났다: stdout 오류",
    })
  })

  test("STALE 안내를 빼고 표준 출력과 표준 오류의 오류를 함께 보여 준다", () => {
    assert.deepEqual(orcaJson(["stale-and-error"]), {
      ok: false,
      error: "orca stale-and-error 가 종료 코드 1 로 끝났다: stdout 오류 stderr 오류",
    })
  })

  test("봉투의 ok: false 는 ok: false 다", () => {
    const r = orcaJson(["notok"])
    assert.equal(r.ok, false)
    assert.match(!r.ok ? r.error : "", /거부/)
  })

  test("봉투에 result 가 없으면 ok: false 다", () => {
    const r = orcaJson(["noresult"])
    assert.equal(r.ok, false)
    assert.match(!r.ok ? r.error : "", /result/)
  })
})

describe("repoVisibility", () => {
  test("orca repo show 의 externalWorktreeVisibility 를 낸다", () => {
    fake.setRules([{ args: ["repo", "show"], stdout: JSON.stringify({ ok: true, result: { repo: { externalWorktreeVisibility: "hide" } } }) }])
    const before = fake.calls().length
    assert.equal(repoVisibility("/r/proj"), "hide")
    assert.deepEqual(
      fake
        .calls()
        .slice(before)
        .map((c) => c.argv),
      [["repo", "show", "--repo", "path:/r/proj", "--json"]],
    )
  })

  test("조회 실패, 깨진 JSON, 값이 없거나 문자열이 아니면 빈 문자열이다", () => {
    for (const rule of [
      { stdout: "", code: 1 },
      { stdout: "{not json" },
      { stdout: JSON.stringify({ ok: true, result: { repo: {} } }) },
      { stdout: JSON.stringify({ ok: true, result: null }) },
      { stdout: JSON.stringify({ ok: true, result: { repo: { externalWorktreeVisibility: 1 } } }) },
    ]) {
      fake.setRules([rule])
      assert.equal(repoVisibility("/r/proj"), "", JSON.stringify(rule))
    }
  })
})

describe("repoVisibilityActions", () => {
  test("사용자가 고를 두 조치에 저장소 경로를 넣는다", () => {
    const text = repoVisibilityActions("/r/proj")
    assert.match(text, /Orca 화면에서 그 워크트리를 등록한다/)
    assert.match(text, /orca repo set --repo path:\/r\/proj --external-worktree-visibility show/)
  })
})

test("예외형 JSON 읽기는 stdout 과 stderr 및 구조화된 오류 여부를 보존한다", () => {
  fake.setRules([{ stdout: '{"ok":false,"error":{"code":"answer_conflict"}}', stderr: "already has a different answer", code: 1 }])
  let structured: boolean | undefined
  assert.throws(
    () =>
      orcaJsonOrThrow(["orchestration", "reply"], {
        failure: (message, coded) => {
          structured = coded
          return new Error(message)
        },
      }),
    /orca orchestration reply 실패: .*answer_conflict.*already has a different answer/,
  )
  assert.equal(structured, true)
  fake.setRules([{ stdout: '{"ok":true}' }])
  assert.deepEqual(orcaJsonOrThrow(["good"]), {})
  fake.setRules([{ stdout: '{"result":{}}' }])
  assert.throws(() => orcaJsonOrThrow(["missing-ok"]), /실패/)
})
test("실패 출력은 Orca 오류의 code 와 message 를 한 줄로 만든다", () => {
  const pretty = JSON.stringify({ ok: false, error: { code: "consumer_fenced", message: "not bound\nto Run run_x" } }, null, 2)
  fake.setRules([{ stdout: pretty, stderr: "error: consumer_fenced: not bound\nto Run run_x", code: 1 }])
  assert.throws(
    () => orcaJsonOrThrow(["orchestration", "check"]),
    (e: Error) => e.message === "orca orchestration check 실패: consumer_fenced: not bound to Run run_x",
  )
  fake.setRules([{ stdout: '{\n  "ok": false', code: 1 }])
  assert.throws(
    () => orcaJsonOrThrow(["orchestration", "check"]),
    (e: Error) => e.message === 'orca orchestration check 실패: { "ok": false',
  )
})
test("터미널 닫기는 호출자가 쓰던 응답 검사 기준을 유지한다", () => {
  fake.setRules([{ stdout: "broken", code: 0 }])
  assert.equal(closeTerminal("t"), false)
  assert.equal(closeTerminal("t", { checkResponse: false }), true)
  assert.equal(closeTerminal("t", { mode: "result" }).ok, false)
  assert.throws(() => closeTerminal("t", { mode: "throw" }), /실패/)
  fake.setRules([{ code: 1 }])
  assert.equal(closeTerminal("t", { checkResponse: false }), false)
})
test("worker 목록의 잘못된 행 처리와 잘못된 응답 처리는 기존 호출자별로 유지한다", () => {
  fake.setRules([{ stdout: '{"ok":true,"result":{"workers":[null,{"dispatchId":"d"}],"page":{}}}' }])
  assert.deepEqual(workerRows("r"), { ok: true, rows: [{}, { dispatchId: "d" }] })
  assert.deepEqual(workerRows("r", undefined, { strict: true }), { ok: true, rows: [{ dispatchId: "d" }] })
  fake.setRules([{ stdout: '{"ok":true,"result":null}' }])
  assert.equal(workerRows("r").ok, true)
  assert.equal(workerRows("r", undefined, { strict: true }).ok, false)
})
