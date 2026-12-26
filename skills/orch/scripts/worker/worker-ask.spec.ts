// worker-ask.ts 를 가짜 orca 로 본다. ask 의 성공, 시간 제한, 실패 뒤 대신 보내기, 결정 질문 형식 검사를 다룬다.
// 프로세스를 띄우지 않는다. main 을 tests/helpers/in-process.ts 의 inProcess 로 부르고, lib/proc.ts 의 run 과 runAsync 로 가는
// orca 호출은 아래 orcaFake 가 받는다. 진입점이 `orch worker ask` 를 이 스크립트로 푸는지는 맨 아래 throughEntry 테스트가 본다.
// ask 를 끊는 시간 제한은 runAsync 의 timedOut 결과로 꾸민다. TERM 을 무시하는 자식을 KILL 로 끝내는 동작은 lib/proc.spec.ts 가 본다.

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { main } from "./worker-ask.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { readOrcaArgs } from "../../tests/fixtures/orca-args.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { DECISION_ACK } from "../core/decisions.ts"
import { withFollowUpTurn } from "../core/follow-up-turn.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"

const ORCA = "orca-fake"

// 가짜 orca. ask 는 n 번째 호출에 askN.out 이 있으면 그것을 내고 askN.rc(없으면 0)로 끝난다. 없으면 ask.out 을 내고 FAKE_ASK_RC 로 끝난다.
// FAKE_ASK_SLEEP 초가 ask 의 시간 제한보다 길면 runAsync 가 끊은 것처럼 124 와 timedOut 을 낸다.
// check 는 n 번째 호출에 checkN.json, 없으면 check.json 을 내고 FAKE_CHECK_RC(없으면 0)로 끝난다. send 는 FAKE_SEND_OUT(없으면 메시지 ID 하나)을 내고 FAKE_SEND_RC 로 끝난다.
// 받은 인자는 [인자] 를 이어 한 줄로 기록한다. 여러 줄 인자는 로그에서 줄이 나뉜다.
// orca 가 아닌 명령은 저장소 위치만 답하는 가짜 git(repoGit)으로 넘긴다. 테스트 폴더는 저장소가 아니라 git 은 128 이다
function orcaFake(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
  const args = argv.slice(1)
  received.push(args)
  const { refusal } = readOrcaArgs(args)
  if ((args[1] === "ask" || args[1] === "send") && refusal) return done(1, `${refusal}\n`)
  log.push(
    ...args
      .map((a) => `[${a}]`)
      .join("")
      .split("\n"),
  )
  const file = (name: string) => (existsSync(join(tmp, name)) ? readFileSync(join(tmp, name), "utf8") : undefined)
  const done = (code: number, stdout: string, stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
  if (args[1] === "ask") {
    const n = ++counts.ask
    const out = file(`ask${n}.out`)
    if (out !== undefined) return done(Number(file(`ask${n}.rc`) ?? 0), `${out}\n`)
    const sleep = Number(env.FAKE_ASK_SLEEP ?? 0) * 1000
    if (opts.timeoutMs !== undefined && sleep > opts.timeoutMs) return { code: 124, stdout: "", stderr: "", timedOut: true }
    return done(Number(env.FAKE_ASK_RC), `${file("ask.out")}\n`, `${env.FAKE_ASK_STDERR ?? ""}\n`)
  }
  if (args[1] === "check") {
    const n = ++counts.check
    return done(Number(env.FAKE_CHECK_RC ?? 0), `${file(`check${n}.json`) ?? file("check.json")}\n`)
  }
  if (args[1] === "send") return done(Number(env.FAKE_SEND_RC), `${env.FAKE_SEND_OUT ?? '{"ok":true,"result":{"message":{"id":"msg_sent"}}}'}\n`, `${env.FAKE_SEND_STDERR ?? ""}\n`)
  return done(0, "")
}

const DECISION = "결정: 저장 형식을 바꿀까요\n배경: 마이그레이션이 필요하다\n선택지:\n- 바꾼다: 빠르다\n- 둔다: 안전하다\n권장: 둔다. 사용자 데이터가 있다"

let tmp: string
let log: string[]
// 가짜 orca 가 받은 인자 배열. 여러 줄 질문을 원문 그대로 비교한다
let received: string[][]
let counts: { ask: number; check: number }
let env: Record<string, string | undefined>

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "worker-ask-")))
  log = []
  received = []
  counts = { ask: 0, check: 0 }
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

type Json = Record<string, unknown>

// checks 를 주면 n 번째 check 가 그 n 번째 출력을 낸다. 다 쓰면 checkOut 을 낸다.
// env 의 FAKE_ 칸은 가짜 orca 가 읽고, 나머지는 main 을 부르는 동안의 환경 변수다
function fake(askOut: string, askRc: number, opts: { checkOut?: string; sendRc?: number; checks?: Json[] } = {}): void {
  writeFileSync(join(tmp, "check.json"), opts.checkOut ?? '{"result":{"runId":"run_x"}}')
  writeFileSync(join(tmp, "ask.out"), askOut)
  opts.checks?.forEach((out, i) => writeFileSync(join(tmp, `check${i + 1}.json`), JSON.stringify(out)))
  env = {
    ORCA,
    ORCH_ASK_SEEN: join(tmp, "seen"),
    FAKE_ASK_RC: String(askRc),
    FAKE_SEND_RC: String(opts.sendRc ?? 0),
    // --from 을 빼면 이 값으로 채운다. 테스트를 띄운 터미널의 값이 섞이지 않게 뺀다
    ORCA_TERMINAL_HANDLE: undefined,
    ORCH_OUTPUT: undefined,
  }
}

function inbox(...messages: Json[]): Json {
  return { result: { runId: "run_x", dispatchId: "ctx_1", messages } }
}

function message(over: { type?: string; body?: string; who?: string; thread?: string | null; to?: string } = {}): Json {
  return {
    id: "msg_c",
    type: over.type ?? "status",
    subject: "s",
    body: over.body ?? "본문",
    from_handle: over.who ?? "term_c",
    to_handle: over.to ?? "dispatch:ctx_1",
    thread_id: over.thread ?? null,
    created_at: "2026-10-19T10:00:00Z",
  }
}

type Result = { code: number | null; stdout: string; stderr: string; calls: string[] }

function calls(): string[] {
  return log.filter((line) => line)
}

async function ask(...args: string[]): Promise<Result> {
  const fakeEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("FAKE_")))
  const done = await inProcess(() => main(args), { env: fakeEnv, cwd: tmp, runner: orcaFake })
  assert.deepEqual(done.spawned, [], "orca 밖의 명령을 부르지 않는다")
  return { code: done.code, stdout: done.stdout, stderr: done.stderr, calls: calls() }
}

function firstLine(text: string): string {
  return text.split("\n")[0]
}

describe("`-` 로 시작하는 질문", () => {
  const sentBy = (action: string) => readOrcaArgs(received.find((args) => args[1] === action)!).flags

  for (const question of ["--long 을 기본으로 할까\n둘째 줄", "-x 를 켤까"]) {
    test(`질문이 ${JSON.stringify(question.split(" ")[0])} 로 시작해도 ask 에 질문과 선택지가 원문 그대로 간다`, async () => {
      fake('{"result":{"messageId":"m1"}}', 0)
      const r = await ask("--from", "term_w", "--question", question, "--options", "--on,--off")
      assert.equal(r.code, 0, r.stderr)
      assert.equal(sentBy("ask").get("question"), question)
      assert.equal(sentBy("ask").get("options"), "--on,--off")
    })

    test(`${JSON.stringify(question.split(" ")[0])} 로 시작하는 질문을 Run 메일함으로 대신 보내도 본문이 원문 그대로 간다`, async () => {
      fake('{"ok":false,"error":{"code":"dispatch_inactive","message":"ended"}}', 1)
      const r = await ask("--from", "term_w", "--question", question)
      assert.equal(r.code, 3, r.stderr)
      assert.equal(sentBy("send").get("body"), question)
    })
  }

  test("대신 보내기까지 실패하면 Orca 가 낸 오류 코드를 마지막 줄에 보인다(짧은 출력 포함)", async () => {
    fake('{"ok":false,"error":{"code":"dispatch_inactive","message":"ended"}}', 1, { sendRc: 1 })
    env.FAKE_SEND_OUT = '{"ok":false,"error":{"code":"run_not_found","message":"Run run_x was not found."}}'
    env.ORCH_OUTPUT = "short"
    const r = await ask("--from", "term_w", "--question", "이대로 갈까")
    assert.equal(r.code, 2, r.stderr)
    assert.equal(r.stderr.trim().split("\n").at(-1), "worker-ask: 대신 보내기도 실패했다: run_not_found: Run run_x was not found.")
  })

  test("ask 가 거절되면 Orca 가 낸 이유를 함께 보인다", async () => {
    fake('{"ok":false,"error":{"code":"invalid_argument","message":"Question is too long."}}', 1)
    const r = await ask("--from", "term_w", "--question", "이대로 갈까")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /ask 가 invalid_argument 로 실패했다.*Question is too long\./)
  })
})

describe("묻고 답 받기", () => {
  test("답이 첫 줄 answer: 이고 그 뒤에 ask 출력이 온다", async () => {
    fake('{"result":{"answer":"그렇게 한다","messageId":"m1"}}', 0)
    const r = await ask("--from", "term_w", "--question", "두 단어 질문", "--options", "a,b")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(firstLine(r.stdout), "answer: 그렇게 한다")
    assert.match(r.stdout, /"messageId":"m1"/)
    assert.ok(r.calls[0].includes("[check][--terminal][term_w][--peek]"), r.calls[0])
    assert.ok(r.calls[1].includes("[--question][두 단어 질문]"), r.calls[1])
    assert.ok(r.calls[1].includes("[--options][a,b]"), r.calls[1])
  })

  test("reply 객체의 body 를 답으로 읽는다", async () => {
    fake('{"result":{"reply":{"body":"B 로 간다"}}}', 0)
    assert.equal(firstLine((await ask("--from", "term_w", "--question", "q")).stdout), "answer: B 로 간다")
  })

  test("출력 앞뒤에 다른 줄이 섞여도 마지막 JSON 객체에서 답을 읽는다", async () => {
    fake('경고 한 줄\n{"result":{"answer":"섞여도 읽는다"}}', 0)
    assert.equal(firstLine((await ask("--from", "term_w", "--question", "q")).stdout), "answer: 섞여도 읽는다")
  })

  test("- 로 시작하는 질문도 본문으로 보낸다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const r = await ask("--from", "term_w", "--question", "-x 를 켤까")
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.calls[1].includes("[--question=-x 를 켤까]"), r.calls[1])
  })

  test("--decision 이 없는 짧은 질문은 형식 없이 묻는다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const r = await ask("--from", "term_w", "--question", "이 경로가 맞나")
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.calls[1].includes("[ask]"), r.calls[1])
  })
})

describe("질문만 보내고 끝나기", () => {
  const askCalls = (r: Result) => r.calls.filter((c) => c.includes("[ask]"))

  test("옛 설치본 경고가 stderr 에 섞이고 JSON 이 여러 줄이어도 질문 ID 를 읽어 ASKED 와 0 이고 ask 를 한 번만 부른다", async () => {
    fake(JSON.stringify({ ok: true, result: { messageId: "msg_q", pending: true } }, null, 2), 0)
    env.FAKE_ASK_STDERR = "STALE-BUNDLE orch: /cache/0.201.0 는 현재 설치본과 다르다. 현재 진입점: /cache/0.218.0/skills/orch/bin/orch.ts"
    const r = await ask("--from", "term_w", "--question", "이대로 갈까")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(firstLine(r.stdout), "ASKED msg_q")
    assert.equal(askCalls(r).length, 1)
  })

  test("옛 설치본 경고가 stderr 에 섞여도 여러 줄 JSON 의 답을 읽는다", async () => {
    fake(JSON.stringify({ result: { answer: "경고가 있어도 읽는다" } }, null, 2), 0)
    env.FAKE_ASK_STDERR = "STALE-BUNDLE orch: /cache/0.201.0 는 현재 설치본과 다르다"
    assert.equal(firstLine((await ask("--from", "term_w", "--question", "q")).stdout), "answer: 경고가 있어도 읽는다")
  })

  test("pending 과 질문 ID 를 내면 ASKED 와 0 이고 ask 를 한 번만 부른다", async () => {
    fake('{"ok":true,"result":{"messageId":"msg_q","pending":true,"next":"End your turn"}}', 0)
    const r = await ask("--from", "term_w", "--question", "이대로 갈까")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(firstLine(r.stdout), "ASKED msg_q")
    assert.match(r.stdout, /"pending":true/)
    assert.equal(askCalls(r).length, 1)
    assert.ok(askCalls(r)[0].includes("[--question][이대로 갈까]"), askCalls(r)[0])
    assert.ok(askCalls(r)[0].includes("[--timeout-ms][5000]"), askCalls(r)[0])
    assert.ok(!askCalls(r)[0].includes("[--wait]"), askCalls(r)[0])
    assert.match(r.stderr, /질문 msg_q 를 보냈다. 턴을 끝낸다/)
  })

  test("시간 초과여도 질문 ID 가 있으면 ASKED 와 0 이다", async () => {
    fake('{"result":{"timedOut":true,"messageId":"m1"}}', 0)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.deepEqual([r.code, firstLine(r.stdout), askCalls(r).length], [0, "ASKED m1", 1])
  })

  test("0 으로 끝났는데 답도 질문 ID 도 없으면 닿았는지 몰라 2 다", async () => {
    fake('{"ok":true,"result":{}}', 0)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.doesNotMatch(r.stdout, /^answer: /)
    assert.match(r.stderr, /답도 질문 ID 도 내지 않았다/)
  })

  test("시간 초과인데 질문 ID 가 없으면 NO-ANSWER 와 2 이고 대신 보내지 않는다", async () => {
    fake('{"result":{"timedOut":true}}', 0)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.ok(!r.calls.some((c) => c.includes("[send]")), r.calls.join("\n"))
    assert.match(r.stderr, /닿았는지 알 수 없다/)
  })

  test("orca 명령에 --full 을 붙인다", async () => {
    fake('{"result":{"answer":"x","messageId":"m1"}}', 0)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.ok(
      r.calls.every((c) => c.includes("[--full]")),
      r.calls.join("\n"),
    )
  })
})

describe("없어진 옵션", () => {
  test("--resume 은 orca 를 부르지 않고 안내 한 줄과 2 다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const r = await ask("--from", "term_w", "--resume", "m1")
    assert.equal(r.code, 2, r.stderr)
    assert.deepEqual(r.calls, [])
    assert.match(r.stderr.trim(), /^worker-ask: --resume 은 없어졌다\.[^\n]*orch worker ask --help[^\n]*$/)
  })

  test("--timeout-ms 와 --max-wait 는 안내 한 줄만 내고 값과 상관없이 묻는다", async () => {
    fake('{"result":{"messageId":"m1","pending":true}}', 0)
    for (const args of [
      ["--timeout-ms", "600000", "--max-wait", "3600000"],
      ["--timeout-ms", "abc"],
      ["--max-wait", "0"],
    ]) {
      const r = await ask("--from", "term_w", "--question", "q", ...args)
      assert.deepEqual([r.code, firstLine(r.stdout)], [0, "ASKED m1"])
      assert.match(r.stderr, /worker-ask: --timeout-ms, --max-wait 는 없어진 옵션이라 무시했다/)
      // 받은 값을 orca 에 넘기지 않는다
      assert.ok(r.calls.find((c) => c.includes("[ask]"))!.includes("[--timeout-ms][5000]"))
    }
  })
})

describe("결정 질문 형식", () => {
  test("화면 표지가 없는 결정은 시안 없이도 본문 전체를 묻는다", async () => {
    fake('{"result":{"answer":"둔다"}}', 0)
    const r = await ask("--from", "term_w", "--question", DECISION, "--decision")
    assert.deepEqual([r.code, firstLine(r.stdout)], [0, "answer: 둔다"])
    // 로그는 줄 단위라 여러 줄 본문이 나뉜다. 이어 붙여 본문 전체가 ask 로 갔는지 본다
    assert.ok(r.calls.join("\n").includes(`[--question][${DECISION}]`), r.calls.join("\n"))
  })

  const screenDecision = "결정: 배지 위치\n종류: 화면\n- 제목 옆\n- 오른쪽 끝\n권장: 제목 옆"

  test("화면 결정은 실제 시안의 절대경로를 질문과 함께 보낸다", async () => {
    fake('{"result":{"answer":"제목 옆"}}', 0)
    const preview = join(tmp, "badge preview.html")
    writeFileSync(preview, '<!doctype html><meta charset="utf-8"><title>배지 시안</title>')
    // 테스트 시안은 임시 폴더에 만들고, 여기서는 시안 검사만 본다
    const question = `${screenDecision}\n시안: ${preview}`
    const r = await ask("--from", "term_w", "--question", question, "--decision", "--temp-ok")
    assert.deepEqual([r.code, firstLine(r.stdout)], [0, "answer: 제목 옆"])
    assert.ok(r.calls.join("\n").includes(`[--question][${question}]`))
  })

  test("앞 결정의 시안 경로가 있어도 시안이 빠진 화면 결정은 막는다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const question = `${DECISION}\n시안: /handoff/other.html\n${screenDecision}`
    const r = await ask("--from", "term_w", "--question", question, "--decision")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /결정 블록 2: 화면 결정에는 HTML 파일의 절대경로를 담은/)
    assert.deepEqual(r.calls, [])
  })

  test("화면 결정의 시안 경로가 비었거나 상대경로면 질문을 막는다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    for (const preview of ["", "handoff/preview.html"]) {
      const r = await ask("--from", "term_w", "--question", `${screenDecision}\n시안: ${preview}`, "--decision")
      assert.equal(r.code, 2, r.stderr)
      assert.match(r.stderr, /HTML 파일의 절대경로/)
      assert.deepEqual(r.calls, [])
    }
  })

  test("화면 결정의 시안 경로가 없는 파일이나 폴더를 가리키면 질문을 막는다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    for (const preview of [join(tmp, "missing.html"), tmp]) {
      const r = await ask("--from", "term_w", "--question", `${screenDecision}\n시안: ${preview}`, "--decision", "--temp-ok")
      assert.equal(r.code, 2, r.stderr)
      assert.ok(r.stderr.includes(`시안 파일을 찾을 수 없다: ${preview}`), r.stderr)
      assert.deepEqual(r.calls, [])
    }
  })

  test("권장 줄이 없으면 묻지 않고 2 다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const r = await ask("--from", "term_w", "--question", DECISION.slice(0, DECISION.lastIndexOf("\n")), "--decision")
    assert.equal(r.code, 2, r.stderr)
    assert.ok(r.stderr.includes("`권장:` 줄이 정확히 하나여야 한다(지금 0개)"), r.stderr)
    assert.deepEqual(r.calls, [], "형식이 어긋난 질문은 orca 를 부르지 않는다")
  })

  test("결정: 뒤 제목이 비면 고칠 줄과 질문 예시를 알리고 2 다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const r = await ask("--from", "term_w", "--question", DECISION.replace("결정: 저장 형식을 바꿀까요", "결정:   "), "--decision")
    assert.equal(r.code, 2, r.stderr)
    assert.equal(firstLine(r.stderr), "worker-ask: --decision 형식 위반: `결정:` 뒤에 무엇을 정하는지 제목이 있어야 한다")
    assert.match(r.stderr, /결정: 무엇을 정하는지 한 줄\n *배경: 왜 지금 정해야 하는지/)
    assert.deepEqual(r.calls, [], "제목이 빈 질문은 orca 를 부르지 않는다")
  })

  test("어긋난 규칙을 모두 한 줄씩 알린다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const r = await ask("--from", "term_w", "--question", "결정: 저장 형식\n- 하나\n권장: a\n권장: b", "--decision")
    assert.equal(r.code, 2, r.stderr)
    assert.deepEqual(
      r.stderr.split("\n").filter((line) => line.startsWith("worker-ask: --decision 형식 위반:")),
      ["worker-ask: --decision 형식 위반: `- ` 로 시작하는 선택지 줄이 둘 이상이어야 한다(지금 1개)", "worker-ask: --decision 형식 위반: `권장:` 줄이 정확히 하나여야 한다(지금 2개)"],
    )
  })

  test("결정 블록 여러 개를 한 질문으로 보낸다", async () => {
    fake('{"result":{"answer":"D1 둔다, D2 A"}}', 0)
    const body = `${DECISION}\n\n결정: 응답 형식\n선택지:\n- A: 짧다\n- B: 길다\n권장: A. 소비자가 하나다\n스펙 초안: docs/features/x/spec.md`
    const r = await ask("--from", "term_w", "--question", body, "--decision")
    assert.deepEqual([r.code, firstLine(r.stdout)], [0, "answer: D1 둔다, D2 A"])
  })

  test("여러 블록이면 어긋난 블록 번호를 붙여 알린다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const body = `${DECISION}\n결정: 응답 형식\n- A: 짧다\n권장: A\n권장: B`
    const r = await ask("--from", "term_w", "--question", body, "--decision")
    assert.equal(r.code, 2, r.stderr)
    assert.deepEqual(
      r.stderr.split("\n").filter((line) => line.startsWith("worker-ask: --decision 형식 위반:")),
      [
        "worker-ask: --decision 형식 위반: 결정 블록 2: `- ` 로 시작하는 선택지 줄이 둘 이상이어야 한다(지금 1개)",
        "worker-ask: --decision 형식 위반: 결정 블록 2: `권장:` 줄이 정확히 하나여야 한다(지금 2개)",
      ],
    )
    assert.deepEqual(r.calls, [])
  })

  const block = (n: number) => `결정: 결정 ${n}\n- A: 하나\n- B: 둘\n권장: A`
  const blocks = (n: number) => Array.from({ length: n }, (_, i) => block(i + 1)).join("\n\n")

  test("결정 블록이 4개면 보내고 5개면 4개씩 나눠 보내라고 알리며 묻지 않는다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const four = await ask("--from", "term_w", "--question", blocks(4), "--decision")
    assert.equal(four.code, 0, four.stderr)
    log.length = 0
    fake('{"result":{"answer":"x"}}', 0)
    const five = await ask("--from", "term_w", "--question", blocks(5), "--decision")
    assert.equal(five.code, 2, five.stderr)
    assert.ok(five.stderr.includes("결정 블록이 5개다. 한 질문에는 4개까지 담는다. 4개씩 나눠 질문마다 보내고"), five.stderr)
    assert.deepEqual(five.calls, [], "4개를 넘는 질문은 orca 를 부르지 않는다")
  })

  test("--decision 이 없으면 블록 수를 세지 않는다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    assert.equal((await ask("--from", "term_w", "--question", blocks(6))).code, 0)
  })

  test("바로 받은 답에 빠진 결정이 있으면 stderr 로 알리고 0 으로 끝난다", async () => {
    fake('{"result":{"answer":"D1=A\\nD3=B"}}', 0)
    const r = await ask("--from", "term_w", "--question", blocks(4), "--decision")
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.stderr.includes("답에 빠진 결정이 있다(D2, D4)"), r.stderr)
    fake('{"result":{"answer":"D1=A\\nD2=B"}}', 0)
    assert.ok(!(await ask("--from", "term_w", "--question", blocks(2), "--decision")).stderr.includes("빠진 결정"))
  })

  test("사용자에게 올렸다는 수락 답을 바로 받으면 빠진 결정을 다시 물으라고 알리지 않는다", async () => {
    // 사용자의 답은 같은 질문에 나중에 온다. 다시 물으면 같은 결정이 사용자에게 두 번 간다
    fake(JSON.stringify({ result: { answer: DECISION_ACK } }), 0)
    const r = await ask("--from", "term_w", "--question", blocks(2), "--decision")
    assert.deepEqual([r.code, firstLine(r.stdout)], [0, `answer: ${DECISION_ACK}`])
    assert.doesNotMatch(r.stderr, /빠진 결정/)
  })
})

describe("--question-file", () => {
  const file = () => join(tmp, "question.md")

  test("파일 내용을 질문으로 보내고 끝 줄바꿈 하나는 뗀다", async () => {
    fake('{"result":{"answer":"둔다"}}', 0)
    writeFileSync(file(), `${DECISION}\n`)
    const r = await ask("--from", "term_w", "--question-file", file(), "--decision")
    assert.deepEqual([r.code, firstLine(r.stdout)], [0, "answer: 둔다"])
    assert.ok(r.calls.join("\n").includes(`[--question][${DECISION}]`), r.calls.join("\n"))
  })

  test("--decision 이면 파일 내용의 첫 `결정:` 앞 줄을 검사한다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    writeFileSync(file(), `배경: 첫 줄이 다르다\n${DECISION}\n`)
    const r = await ask("--from", "term_w", "--question-file", file(), "--decision")
    assert.equal(r.code, 2, r.stderr)
    assert.ok(r.stderr.includes("첫 `결정:` 앞에 다른 줄이 있다. 지우거나 블록 안으로 옮긴다: 배경: 첫 줄이 다르다"), r.stderr)
    assert.deepEqual(r.calls, [])
  })

  test("파일이 없거나 비었거나 --question 과 함께 주면 사용법 오류 2 이고 묻지 않는다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const missing = await ask("--from", "term_w", "--question-file", join(tmp, "none.md"))
    assert.equal(missing.code, 2)
    assert.ok(missing.stderr.includes("--question-file 을 읽을 수 없다"), missing.stderr)
    writeFileSync(file(), "\n")
    const empty = await ask("--from", "term_w", "--question-file", file())
    assert.equal(empty.code, 2)
    assert.ok(empty.stderr.includes("--question-file 이 비었다"), empty.stderr)
    writeFileSync(file(), "질문")
    const both = await ask("--from", "term_w", "--question", "q", "--question-file", file())
    assert.equal(both.code, 2)
    assert.ok(both.stderr.includes("함께 줄 수 없다"), both.stderr)
    assert.deepEqual(both.calls, [])
  })

  test("빈 줄만 있는 질문 파일은 빈 질문으로 보내지 않고 2 다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    writeFileSync(file(), "\n  \n\n")
    const r = await ask("--from", "term_w", "--question-file", file())
    assert.equal(r.code, 2, r.stderr)
    assert.deepEqual(r.calls, [])
  })
})

describe("--check-answer", () => {
  const four = ["결정: a", "결정: b", "결정: c", "결정: d"].map((t) => `${t}\n- A: 1\n- B: 2\n권장: A`).join("\n")

  test("모든 블록의 답이 있으면 ANSWER-OK 와 0 이고 orca 를 부르지 않는다", async () => {
    fake("{}", 0)
    const r = await ask("--check-answer", "D1=A\nD2=B\nD3=A 그리고 덧붙임\nD4=B", "--question", four)
    assert.deepEqual([r.code, r.stdout.trim()], [0, "ANSWER-OK 4"])
    assert.deepEqual(r.calls, [])
  })

  test("빠진 번호를 MISSING 으로 알리고 2 다. 파일로 준 질문도 같다", async () => {
    fake("{}", 0)
    writeFileSync(join(tmp, "q.md"), four)
    const r = await ask("--check-answer", "D1=A\nD3=A", "--question-file", join(tmp, "q.md"))
    assert.deepEqual([r.code, r.stdout.trim()], [2, "MISSING D2,D4"])
    assert.ok(r.stderr.includes("빠진 결정만 코디네이터에게 다시 묻는다"), r.stderr)
  })

  test("값이 빈 답(D2= 뒤에 아무것도 없음)은 빠진 결정으로 센다", async () => {
    fake("{}", 0)
    for (const answer of ["D1=A\nD2=", "D1=A\nD2=  \nD3=A\nD4=B", "D1=A\nD2=\nD3=A\nD4=B"]) {
      const r = await ask("--check-answer", answer, "--question", four)
      assert.deepEqual([r.code, r.stdout.trim()].slice(0, 1), [2], answer)
      assert.ok(r.stdout.startsWith("MISSING D2"), `${answer}: ${r.stdout}`)
    }
  })

  test("대조할 답이 비었으면 질문을 새로 보내지 않고 모든 결정이 빠졌다고 알린다", async () => {
    fake('{"result":{"messageId":"m1"}}', 0)
    env.ORCA_TERMINAL_HANDLE = "term_w"
    const r = await ask("--check-answer", "", "--question", four)
    assert.deepEqual([r.code, r.stdout.trim()], [2, "MISSING D1,D2,D3,D4"])
    assert.deepEqual(r.calls, [])
  })

  test("보낸 질문 없이 주면 사용법 오류 2 다", async () => {
    fake("{}", 0)
    assert.equal((await ask("--check-answer", "D1=A")).code, 2)
  })

  // 수락 답을 진짜 답으로 읽으면 worker 가 사용자 답 없이 일을 잇거나, 이미 올린 결정을 다시 묻는다
  for (const [shape, answer] of [
    ["수락 답", DECISION_ACK],
    ["할 일 줄이 붙은 수락 답", withFollowUpTurn(DECISION_ACK)],
  ]) {
    for (const [count, question] of [
      ["하나일", DECISION],
      ["여럿일", four],
    ]) {
      test(`${shape}은 블록이 ${count} 때 ANSWER-PENDING 과 4 이고 다시 물으라고 하지 않는다`, async () => {
        fake("{}", 0)
        const r = await ask("--check-answer", answer, "--question", question)
        assert.deepEqual([r.code, r.stdout], [4, "ANSWER-PENDING\n"])
        assert.match(r.stderr, /사용자 답은 아직 오지 않았다/)
        assert.doesNotMatch(r.stderr, /빠진 결정/)
        assert.deepEqual(r.calls, [])
      })
    }
  }

  test("블록이 하나거나 형식이 없는 질문도 빈 답이면 ANSWER-OK 가 아니라 MISSING 과 2 다", async () => {
    fake("{}", 0)
    for (const question of [DECISION, "이대로 갈까"]) {
      for (const answer of ["", " \n\t\n"]) {
        const r = await ask("--check-answer", answer, "--question", question)
        assert.deepEqual([r.code, r.stdout], [2, "MISSING D1\n"], JSON.stringify([question, answer]))
        assert.match(r.stderr, /대조할 답이 비었다/)
      }
    }
  })

  test("블록이 하나면 형식 없는 답도 받은 답으로 본다", async () => {
    fake("{}", 0)
    const r = await ask("--check-answer", "둔다", "--question", DECISION)
    assert.deepEqual([r.code, r.stdout], [0, "ANSWER-OK 1\n"])
  })
})

describe("읽지 않은 메시지", () => {
  test("읽지 않은 코디네이터 메시지가 있으면 묻지 않고 5 다", async () => {
    fake('{"result":{"answer":"x"}}', 0, { checks: [inbox(message({ body: "이미 정했다: A" }))] })
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 5, r.stderr)
    assert.match(r.stdout, /이미 정했다: A/)
    assert.ok(!r.calls.some((c) => c.includes("[ask]")))
  })

  test("한 번 보인 메시지로 다음 호출을 막지 않는다", async () => {
    // worker 가 check 로 읽어도 ack 하지 않으면 --peek 에 남는다. 같은 메시지로 두 번 막지 않는다
    const unread = inbox(message({ body: "이미 정했다: A" }))
    fake('{"result":{"answer":"x"}}', 0, { checks: [unread, unread] })
    const first = await ask("--from", "term_w", "--question", "q")
    const second = await ask("--from", "term_w", "--question", "q")
    assert.deepEqual([first.code, second.code], [5, 0])
    assert.equal(firstLine(second.stdout), "answer: x")
  })

  const arrived = (id: string, body: string): Json => ({ ...message({ body }), id })

  test("이미 본 메시지 옆에 새 메시지가 오면 새 것만 보이고 5 다", async () => {
    const first = arrived("msg_1", "먼저 온 지시")
    fake('{"result":{"answer":"x"}}', 0, { checks: [inbox(first), inbox(arrived("msg_2", "나중에 온 답"), first)] })
    assert.equal((await ask("--from", "term_w", "--question", "q")).code, 5)
    const second = await ask("--from", "term_w", "--question", "q")
    assert.equal(second.code, 5, second.stderr)
    assert.match(second.stdout, /나중에 온 답/)
    assert.doesNotMatch(second.stdout, /먼저 온 지시/)
  })

  test("메시지가 하나씩 늘어도 전에 본 메시지로 다시 막지 않는다", async () => {
    const first = arrived("msg_1", "먼저 온 지시")
    const both = inbox(first, arrived("msg_2", "나중에 온 답"))
    fake('{"result":{"answer":"x"}}', 0, { checks: [inbox(first), both, both] })
    const codes: (number | null)[] = []
    for (let i = 0; i < 3; i++) codes.push((await ask("--from", "term_w", "--question", "q")).code)
    assert.deepEqual(codes, [5, 5, 0])
  })

  test("읽지 않은 메시지가 여럿이면 한 번에 모두 보인다", async () => {
    // 보이지 않은 메시지까지 본 것으로 적으면 worker 가 그 지시를 모른 채 묻는다
    const all = inbox(arrived("msg_1", "먼저 온 지시"), arrived("msg_2", "나중에 온 답"))
    fake('{"result":{"answer":"x"}}', 0, { checks: [all, all] })
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 5, r.stderr)
    assert.match(r.stdout, /먼저 온 지시/)
    assert.match(r.stdout, /나중에 온 답/)
  })

  test("본 메시지를 기록하지 못해도 메시지를 보이고 5 다", async () => {
    fake('{"result":{"answer":"x"}}', 0, { checks: [inbox(arrived("msg_1", "먼저 온 지시"))] })
    env.ORCH_ASK_SEEN = join(tmp, "missing", "seen")
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 5, r.stderr)
    assert.match(r.stdout, /먼저 온 지시/)
  })

  test("--force 면 읽지 않은 메시지가 있어도 묻는다", async () => {
    fake('{"result":{"answer":"x"}}', 0, { checks: [inbox(message())] })
    const r = await ask("--from", "term_w", "--question", "q", "--force")
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.calls[1].includes("[ask]"), r.calls[1])
  })

  // 메시지가 없다고 보고 조용히 물으면 이미 온 지시나 답을 놓친 흔적이 남지 않는다
  const UNAVAILABLE = '{"ok":false,"error":{"code":"runtime_unavailable","message":"Runtime is not reachable."}}'
  for (const [shape, rc, out, reason] of [
    ["오류 코드로 끝나면", 1, UNAVAILABLE, /runtime_unavailable: Runtime is not reachable\./],
    ["0 이어도 ok 가 false 면", 0, UNAVAILABLE, /runtime_unavailable/],
    ["0 이어도 JSON 이 없으면", 0, "Orca is starting", /Orca is starting/],
  ] as const) {
    test(`조회가 ${shape} 이유를 알리고 묻는다`, async () => {
      fake('{"result":{"messageId":"m1"}}', 0, { checkOut: out })
      env.FAKE_CHECK_RC = String(rc)
      const r = await ask("--from", "term_w", "--question", "q")
      assert.deepEqual([r.code, firstLine(r.stdout)], [0, "ASKED m1"], r.stderr)
      const notice = r.stderr.split("\n").find((line) => line.includes("읽지 않은 메시지를 조회하지 못했다")) ?? ""
      assert.match(notice, reason)
      assert.match(notice, /orca orchestration check/)
    })
  }

  test("조회에 성공했으면 조회하지 못했다고 알리지 않는다", async () => {
    fake('{"result":{"messageId":"m1"}}', 0)
    assert.doesNotMatch((await ask("--from", "term_w", "--question", "q")).stderr, /조회하지 못했다/)
  })

  test("자기 메시지와 heartbeat 는 묻기를 막지 않는다", async () => {
    fake('{"result":{"answer":"x"}}', 0, { checks: [inbox(message({ who: "term_w" }), message({ type: "heartbeat" }))] })
    assert.equal((await ask("--from", "term_w", "--question", "q")).code, 0)
  })
})

describe("시간 제한", () => {
  test("ask 가 제한 시간 안에 끝나지 않아 끊으면 2 이고 대신 보내지 않는다", async () => {
    fake("", 1)
    env.FAKE_ASK_SLEEP = "5"
    env.ORCH_ASK_SLACK_MS = "300"
    env.ORCH_ASK_RETURN_MS = "1"
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /ask 가 301ms 안에 끝나지 않아 끊었다/)
    assert.ok(!r.calls.some((c) => c.includes("[send]")), r.calls.join("\n"))
    assert.doesNotMatch(r.stdout, /^answer:/m)
  })

  test("끊은 ask 가 질문 ID 를 이미 냈으면 같은 질문을 다시 보내지 않게 ASKED 와 0 이다", async () => {
    fake("", 0)
    const r = await inProcess(() => main(["--from", "term_w", "--question", "q"]), {
      cwd: tmp,
      env: { ORCA, ORCH_ASK_SEEN: join(tmp, "seen"), ORCA_TERMINAL_HANDLE: undefined, ORCH_OUTPUT: undefined },
      runner: (argv, opts, refuse) => {
        const done = orcaFake(argv, opts, refuse)
        return argv.includes("ask") ? { code: 124, stdout: '{"ok":true,"result":{"messageId":"msg_q"}}\n', stderr: "", timedOut: true } : done
      },
    })
    assert.deepEqual([r.code, firstLine(r.stdout)], [0, "ASKED msg_q"], r.stderr)
    assert.ok(!calls().some((c) => c.includes("[send]")))
  })

  test("ask 가 JSON 없이 timed out 글로 실패하면 이미 닿았을 수 있어 Run 메일함으로 또 보내지 않는다", async () => {
    fake("Request timed out waiting for the runtime", 1)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /닿았는지 알 수 없다/)
    assert.ok(!r.calls.some((c) => c.includes("[send]")), r.calls.join("\n"))
  })

  test("사용법 문구의 timeout 은 시간 초과가 아니다", async () => {
    fake("Usage: ask [--timeout-ms <n>]", 1)
    assert.equal((await ask("--from", "term_w", "--question", "q", "--run", "run_y")).code, 3)
  })
})

describe("ask 실패 뒤 대신 보내기", () => {
  test("Run 메일함으로 question 을 보내고 3 이다", async () => {
    fake("dispatch is not active", 1)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 3, r.stderr)
    const last = r.calls.at(-1) ?? ""
    assert.ok(last.includes("[send]") && last.includes("[--to][run:run_x]") && last.includes("[--type][question]"), last)
  })

  test("대신 보내는 본문에 선택지를 붙인다", async () => {
    fake("dispatch is not active", 1)
    const r = await ask("--from", "term_w", "--question", "q", "--options", "a,b")
    assert.equal(r.code, 3, r.stderr)
    // 여러 줄 본문은 로그에서 줄이 나뉘어 이어 붙여 본다
    const sent = r.calls.join("\n")
    assert.ok(sent.includes("[send]") && sent.includes("[--body][q\n선택지: a,b]"), sent)
  })

  test("--run 을 주면 Run 을 찾지 않는다", async () => {
    fake("dispatch is not active", 1)
    const r = await ask("--from", "term_w", "--question", "q", "--run", "run_y")
    assert.equal(r.code, 3, r.stderr)
    // check 는 묻기 전의 읽지 않은 메시지 확인 한 번뿐이다
    assert.equal(r.calls.filter((c) => c.includes("[check]")).length, 1)
    assert.ok(r.calls.at(-1)?.includes("[--to][run:run_y]"), r.calls.at(-1))
  })

  test("Run 을 찾지 못하면 2 다", async () => {
    fake("dispatch is not active", 1, { checkOut: '{"result":{}}' })
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /--run 으로 준다/)
    assert.ok(!r.calls.some((c) => c.includes("[send]")))
  })

  for (const [sendRc, expected] of [
    [0, 3],
    [1, 2],
  ]) {
    test(`대신 보내기의 종료 코드가 ${sendRc} 면 ${expected} 이고 send 의 stderr 를 남긴다`, async () => {
      fake("dispatch is not active", 1, { sendRc })
      env.FAKE_SEND_STDERR = "send diagnostic"
      const r = await ask("--from", "term_w", "--question", "q")
      assert.equal(r.code, expected, r.stderr)
      assert.match(r.stderr, /send diagnostic/)
    })
  }

  test("대신 보낸 send 가 메시지 ID 를 내지 않으면 닿았는지 몰라 2 다", async () => {
    fake("dispatch is not active", 1)
    env.FAKE_SEND_OUT = '{"ok":true,"result":{}}'
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /메시지 ID 를 내지 않았다/)
  })

  test("끝난 dispatch 코드(dispatch_inactive)로 실패하면 대신 보낸다", async () => {
    fake('{"ok":false,"error":{"code":"dispatch_inactive","message":"Dispatch ctx_1 is completed"}}', 1)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 3, r.stderr)
    assert.ok(r.calls.at(-1)?.includes("[--to][run:run_x]"), r.calls.at(-1))
  })

  test("dispatch 를 찾지 못한 코드(dispatch_not_found)로 실패해도 질문을 버리지 않고 대신 보낸다", async () => {
    fake('{"ok":false,"error":{"code":"dispatch_not_found","message":"Dispatch ctx_1 was not found"}}', 1)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 3, r.stderr)
    assert.ok(r.calls.at(-1)?.includes("[--to][run:run_x]"), r.calls.at(-1))
  })

  test("끝난 dispatch 가 아닌 코드로 실패하면 대신 보내지 않고 2 다", async () => {
    fake('{"ok":false,"error":{"code":"invalid_argument","message":"bad"}}', 1)
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /invalid_argument 로 실패했다/)
    assert.ok(!r.calls.some((c) => c.includes("[send]")))
  })
})

describe("바쁜 Orca", () => {
  const BUSY = '{"ok":false,"error":{"code":"runtime_busy","message":"Remote runtime subscription request capacity reached."}}'

  // 바쁨을 놓치면 살아 있는 dispatch 의 질문이 Run 메일함으로 가고, 답이 ask 스레드로 오지 않는다
  for (const code of ["remote_runtime_busy", "runtime_rpc_queue_overloaded"]) {
    for (const [shape, out] of [
      ["JSON 오류 코드", JSON.stringify({ ok: false, error: { code, message: "capacity reached" } })],
      ["글", `error: ${code}: capacity reached`],
    ]) {
      test(`${shape}로 온 ${code} 도 바쁨으로 보고 메일함 대신 같은 질문을 다시 묻는다`, async () => {
        fake('{"result":{"answer":"됐다"}}', 0)
        writeFileSync(join(tmp, "ask1.out"), out)
        writeFileSync(join(tmp, "ask1.rc"), "1")
        env.ORCH_ASK_BUSY_MS = "1"
        const r = await ask("--from", "term_w", "--question", "q")
        assert.deepEqual([r.code, firstLine(r.stdout)], [0, "answer: 됐다"], r.stderr)
        assert.ok(!r.calls.some((c) => c.includes("[send]")))
      })
    }
  }

  test("runtime_busy 면 기다렸다 같은 질문을 다시 묻고 메일함으로 보내지 않는다", async () => {
    fake('{"result":{"answer":"됐다"}}', 0)
    writeFileSync(join(tmp, "ask1.out"), BUSY)
    writeFileSync(join(tmp, "ask1.rc"), "1")
    env.ORCH_ASK_BUSY_MS = "10"
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(firstLine(r.stdout), "answer: 됐다")
    const asked = r.calls.filter((c) => c.includes("[ask]"))
    assert.equal(asked.length, 2)
    for (const call of asked) assert.match(call, /\[--question\]\[q\]/)
    assert.match(r.stderr, /바빠\(runtime_busy\)/)
    assert.ok(!r.calls.some((c) => c.includes("[send]")))
  })

  test("코드 없이 retry with backoff 만 있어도 바쁨으로 본다", async () => {
    fake('{"result":{"answer":"됐다"}}', 0)
    writeFileSync(join(tmp, "ask1.out"), "error: capacity reached; retry with backoff")
    writeFileSync(join(tmp, "ask1.rc"), "1")
    env.ORCH_ASK_BUSY_MS = "10"
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 0, r.stderr)
    assert.ok(!r.calls.some((c) => c.includes("[send]")))
  })

  test("다시 불러도 계속 바쁘면 2 이고 메일함으로 보내지 않는다", async () => {
    fake(BUSY, 1)
    env.ORCH_ASK_BUSY_MS = "1"
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 2, r.stderr)
    // 처음 한 번과 다시 부른 5 번
    assert.equal(r.calls.filter((c) => c.includes("[ask]")).length, 6)
    assert.match(r.stderr, /메일함으로 보내지 않는다/)
    assert.ok(!r.calls.some((c) => c.includes("[send]")))
  })
})

describe("사용법", () => {
  test("--question 이 없으면 orca 를 부르지 않고 2 다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    const r = await ask("--from", "term_w")
    assert.equal(r.code, 2, r.stderr)
    assert.deepEqual(r.calls, [])
  })

  test("공백만 있는 --question 은 빈 파일처럼 orca 를 부르지 않고 2 다", async () => {
    fake('{"result":{"messageId":"m1"}}', 0)
    for (const question of ["   ", "\n \t\n", "\u3000"]) {
      for (const args of [[], ["--expires-at", "2099-01-01T00:00:00Z"], ["--check-answer", "D1=A"]]) {
        const r = await ask("--from", "term_w", "--question", question, ...args)
        assert.deepEqual([r.code, r.stdout], [2, ""], JSON.stringify([question, ...args]))
        assert.match(r.stderr, /--question 이 비었다/)
        assert.deepEqual(r.calls, [])
      }
    }
  })

  test("--from 이 없거나 모르는 옵션이면 2 다", async () => {
    fake('{"result":{"answer":"x"}}', 0)
    assert.equal((await ask("--question", "q")).code, 2)
    assert.equal((await ask("--from", "term_w", "--question", "q", "--bogus")).code, 2)
  })
})

describe("보내는 터미널", () => {
  test("--from 이 환경의 터미널과 다르면 확인, 질문, 대신 보내기가 모두 --from 의 명의로 간다", async () => {
    // 명의가 섞이면 답이 이 worker 가 아닌 다른 터미널로 간다
    fake("dispatch is not active", 1)
    env.ORCA_TERMINAL_HANDLE = "term_other"
    const r = await ask("--from", "term_w", "--question", "q")
    assert.equal(r.code, 3, r.stderr)
    const handles = received.map((args) => (args[1] === "check" ? args[args.indexOf("--terminal") + 1] : readOrcaArgs(args).flags.get("from")))
    assert.deepEqual([...new Set(handles)], ["term_w"])
  })

  test("환경의 터미널 값이 비었으면 보낸 이 없는 질문을 보내지 않고 2 다", async () => {
    fake('{"result":{"messageId":"m1"}}', 0)
    env.ORCA_TERMINAL_HANDLE = ""
    const r = await ask("--question", "q")
    assert.equal(r.code, 2, r.stderr)
    assert.deepEqual(r.calls, [])
  })
})

describe("짧은 출력", () => {
  // fake() 가 env 를 새로 만들므로 부르기 직전에 신호를 넣는다
  const shortAsk = async (...args: string[]) => {
    env.ORCH_OUTPUT = "short"
    return await ask(...args)
  }

  test("답이 있으면 answer: 한 줄만 낸다", async () => {
    fake('{"result":{"answer":"그렇게 한다","messageId":"m1"}}', 0)
    const r = await shortAsk("--from", "term_w", "--question", "q")
    assert.deepEqual([r.code, r.stdout], [0, "answer: 그렇게 한다\n"])
  })

  test("답 글에 timed out 이 들어 있어도 받은 답을 낸다", async () => {
    fake('{"result":{"answer":"돌린다. 앞 실행은 timed out 이었다","messageId":"m1"}}', 0)
    const r = await shortAsk("--from", "term_w", "--question", "q")
    assert.deepEqual([r.code, r.stdout], [0, "answer: 돌린다. 앞 실행은 timed out 이었다\n"])
  })

  test("여러 줄 답은 모든 줄을 남기고 ask JSON 만 뺀다", async () => {
    fake('{"result":{"answer":"첫 줄\\n둘째 줄","messageId":"m1"}}', 0)
    const r = await shortAsk("--from", "term_w", "--question", "q")
    assert.deepEqual([r.code, r.stdout], [0, "answer: 첫 줄\n둘째 줄\n"])
  })

  test("질문만 보내면 ASKED 한 줄만 낸다", async () => {
    fake('{"result":{"messageId":"m1","pending":true}}', 0)
    const r = await shortAsk("--from", "term_w", "--question", "q")
    assert.deepEqual([r.code, r.stdout], [0, "ASKED m1\n"])
  })

  test("시간 초과에 질문 id 가 없으면 NO-ANSWER - 한 줄이다", async () => {
    fake('{"result":{"timedOut":true}}', 0)
    const r = await shortAsk("--from", "term_w", "--question", "q")
    assert.deepEqual([r.code, r.stdout], [2, "NO-ANSWER -\n"])
  })

  test("Run 메일함으로 대신 보내면 SENT-RUN 과 보낸 id 다", async () => {
    fake("dispatch is not active", 1)
    const r = await shortAsk("--from", "term_w", "--question", "q")
    assert.equal(r.code, 3, r.stderr)
    assert.match(r.stdout, /^SENT-RUN \S+\n$/)
  })
})

describe("세션 임시 폴더 경로가 든 질문", () => {
  const OK = '{"result":{"answer":"받았다","messageId":"m1"}}'

  function rejected(r: Result, path: string): void {
    assert.equal(r.code, 2, r.stderr)
    assert.equal(r.stdout, "")
    assert.ok(r.stderr.includes(path), r.stderr)
    assert.match(r.stderr, /orch paths root/)
    assert.equal(r.calls.length, 0, "orca 를 부르지 않는다")
  }

  test("TMPDIR 값 아래 경로는 보내지 않고 2 로 끝난다", async () => {
    fake(OK, 0)
    env.TMPDIR = join(tmp, "session-tmp")
    const path = join(env.TMPDIR, "evalrun-base.json")
    rejected(await ask("--from", "term_w", "--question", `본문은 ${path} 에 있다`), path)
  })

  test("/var/folders, /private/tmp/claude-, /tmp/claude- 경로는 거절한다", async () => {
    fake(OK, 0)
    for (const path of ["/var/folders/ab/cd/T/x.json", "/private/tmp/claude-501/scratchpad/x.md", "/tmp/claude-501/x.md"]) {
      rejected(await ask("--from", "term_w", "--question", `파일: ${path}`), path)
    }
  })

  test("글자 그대로의 $TMPDIR/ 경로도 거절한다", async () => {
    fake(OK, 0)
    rejected(await ask("--from", "term_w", "--question", "파일 $TMPDIR/evalrun462-base.json 을 본다"), "$TMPDIR/evalrun462-base.json")
  })

  test("--question-file 본문의 경로도 거절한다", async () => {
    fake(OK, 0)
    const file = join(tmp, "q.txt")
    writeFileSync(file, "평가 요청 본문: /var/folders/ab/cd/T/body.json\n")
    rejected(await ask("--from", "term_w", "--question-file", file), "/var/folders/ab/cd/T/body.json")
  })

  test("--temp-ok 면 기록용 임시 경로가 있어도 보낸다", async () => {
    fake(OK, 0)
    const r = await ask("--from", "term_w", "--temp-ok", "--question", "PR 은 열었고 본문 초안은 /var/folders/ab/cd/T/pr-body-x.md 에 있다. 다음 단계를 정해 달라")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(firstLine(r.stdout), "answer: 받았다")
    assert.doesNotMatch(r.stderr, /세션 임시 폴더 경로/)
  })

  test("거절 안내는 from-workers 자리와 --temp-ok 를 함께 알린다", async () => {
    fake(OK, 0)
    const r = await ask("--from", "term_w", "--question", "파일: /tmp/claude-501/x.md")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /--temp-ok/)
    assert.match(r.stderr, /from-workers\//)
  })

  test("공유 자리 경로와 경로 없는 본문은 그대로 보낸다", async () => {
    fake(OK, 0)
    env.TMPDIR = join(tmp, "session-tmp")
    for (const question of ["요청 본문: /Users/me/personal/repo/.orch/from-workers/pending/wt/req.json", "경로 없는 질문"]) {
      const r = await ask("--from", "term_w", "--question", question)
      assert.equal(r.code, 0, r.stderr)
      assert.equal(firstLine(r.stdout), "answer: 받았다")
    }
  })
})

describe("시간 제한이 있는 값(--expires-at)", () => {
  const OK = '{"result":{"messageId":"msg_q","pending":true}}'
  const later = () => new Date(Date.now() + 15 * 60_000).toISOString()

  test("질문 끝에 UTC 만료 줄을 붙여 보낸다", async () => {
    fake(OK, 0)
    const at = later()
    const r = await ask("--from", "term_w", "--question", "코드 ABCD-1234 를 입력하고 답해 달라", "--expires-at", at.replace("Z", "+00:00"))
    assert.equal(r.code, 0, r.stderr)
    assert.equal(firstLine(r.stdout), "ASKED msg_q")
    // 여러 줄 인자는 로그에서 줄이 나뉜다. ask 줄 다음 줄이 만료 줄이다
    const i = r.calls.findIndex((c) => c.includes("[ask]"))
    assert.ok(r.calls[i].includes("[--question][코드 ABCD-1234 를 입력하고 답해 달라"), r.calls[i])
    assert.ok(r.calls[i + 1].startsWith(`만료: ${at}]`), r.calls[i + 1])
  })

  test("결정 질문에도 형식 검사 뒤 만료 줄을 붙인다", async () => {
    fake(OK, 0)
    const r = await ask("--from", "term_w", "--decision", "--question", DECISION, "--expires-at", later())
    assert.equal(r.code, 0, r.stderr)
  })

  test("이미 지난 시각이면 보내지 않고 준비 신호를 먼저 물으라고 알리며 2 다", async () => {
    fake(OK, 0)
    const r = await ask("--from", "term_w", "--question", "코드 입력", "--expires-at", "2026-01-01T00:00:00Z")
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /이미 지나/)
    assert.match(r.stderr, /준비 신호/)
    assert.equal(r.calls.length, 0, "orca 를 부르지 않는다")
  })

  test("시간대가 없거나 읽지 못하는 시각은 사용법 오류 2 다", async () => {
    fake(OK, 0)
    for (const value of ["2099-01-01T00:00:00", "15분 뒤", ""]) {
      const r = await ask("--from", "term_w", "--question", "코드 입력", "--expires-at", value)
      assert.equal(r.code, 2, `${value}: ${r.stderr}`)
      assert.match(r.stderr, /--expires-at 을 시각으로 읽지 못했다/)
      assert.equal(r.calls.length, 0)
    }
  })

  test("바쁨 재시도를 기다리는 동안 만료되면 다시 보내지 않고 2 다", async () => {
    fake(OK, 0)
    writeFileSync(join(tmp, "ask1.out"), '{"ok":false,"error":{"code":"runtime_busy"}}')
    writeFileSync(join(tmp, "ask1.rc"), "1")
    env.ORCH_ASK_BUSY_MS = "1"
    // 첫 ask 에서 시계를 만료 시각 뒤로 옮긴다. 기다리는 동안 시간이 지난 것과 같다. inProcess 가 호출 뒤 시계를 되돌린다
    const expires = Date.now() + 60_000
    const realNow = Date.now
    const r = await inProcess(() => main(["--from", "term_w", "--question", "코드 입력", "--expires-at", new Date(expires).toISOString()]), {
      cwd: tmp,
      env: { ORCA, ORCH_ASK_SEEN: join(tmp, "seen"), ORCH_ASK_BUSY_MS: "1", ORCA_TERMINAL_HANDLE: undefined, ORCH_OUTPUT: undefined },
      runner: (argv, opts, refuse) => {
        if (argv.includes("ask")) Date.now = () => realNow() + 120_000
        return orcaFake(argv, opts, refuse)
      },
    })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /보내기 전에 지나/)
    assert.equal(calls().filter((c) => c.includes("[ask]")).length, 1)
    assert.ok(!calls().some((c) => c.includes("[send]")))
  })

  test("끝난 dispatch 라 대신 보내기 전에 만료되면 Run 메일함으로도 보내지 않고 2 다", async () => {
    fake('{"ok":false,"error":{"code":"dispatch_inactive"}}', 1)
    const expires = Date.now() + 60_000
    const realNow = Date.now
    const r = await inProcess(() => main(["--from", "term_w", "--question", "코드 입력", "--expires-at", new Date(expires).toISOString()]), {
      cwd: tmp,
      env: { ORCA, ORCH_ASK_SEEN: join(tmp, "seen"), ORCA_TERMINAL_HANDLE: undefined, ORCH_OUTPUT: undefined },
      runner: (argv, opts, refuse) => {
        if (argv.includes("ask")) Date.now = () => realNow() + 120_000
        return orcaFake(argv, opts, refuse)
      },
    })
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /보내기 전에 지나/)
    assert.ok(!calls().some((c) => c.includes("[send]")))
  })

  test("사용법이 준비 신호를 먼저 묻는 꼴을 알린다", async () => {
    fake(OK, 0)
    const r = await ask("--help")
    assert.equal(r.code, 0)
    assert.match(r.stdout, /준비 신호/)
    assert.match(r.stdout, /--expires-at/)
  })

  test("질문에 옛 handoff/ 의 절대경로가 있으면 보내지 않고 새 폴더를 알리며 2 로 끝난다", async () => {
    fake(OK, 0)
    env.ORCH_DIR = join(tmp, "orch")
    const old = join(tmp, "orch", "handoff", "pending", "wt", "body.md")
    // 테스트 폴더가 세션 임시 폴더 아래라 그 검사는 끈다
    const r = await ask("--from", "term_w", "--temp-ok", "--question", `본문 확인: ${old}`)
    assert.equal(r.code, 2, r.stderr)
    assert.match(r.stderr, /옛 handoff\/ 는 더 읽지 않는다/)
    assert.match(r.stderr, /from-workers\/ 아래를 쓴다/)
    assert.equal(calls().length, 0, "질문을 보내지 않는다")
  })
})

describe("진입점", () => {
  test("진입점은 orch worker ask 를 worker-ask.ts 에 같은 인자와 짧은 출력으로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["worker", "ask", "--from", "term_w", "--question", "q"], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args, s.env.ORCH_OUTPUT]),
      [["worker/worker-ask.ts", ["--from", "term_w", "--question", "q"], "short"]],
    )
  })
})
