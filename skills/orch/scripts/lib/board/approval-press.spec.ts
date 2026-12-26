// 보드 창이 사람이 누른 버튼을 기록하는 규칙(core)과 기록·신호 보내기(lib)를 본다.
// 프로세스를 띄우지 않는다. orca 는 아래 규칙 가짜가, 저장소 위치를 묻는 git 은 repoGit 이 lib/proc 의 run 과 runAsync 자리에서 답한다
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { applyAdd, applyPress, emptyFile, revertPress } from "../../core/approvals.ts"
import type { AddInput, ApprovalFile } from "../../core/approvals.ts"
import { recordPress as realRecordPress } from "./approvals.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun, withRunAsync, type RunOptions, type RunResult, type Runner } from "../proc.ts"

const T0 = new Date("2026-11-10T03:00:00.000Z")

const base = (over: Partial<AddInput> = {}): AddInput => ({
  id: "demo",
  title: "제목",
  kind: "post",
  run: "R",
  terminal: "term_c",
  preview: { path: "/p.html", sha256: "x" },
  item: null,
  step: null,
  then: "두레이 등록",
  real: null,
  command: null,
  ...over,
})

const press = (version: number, action: "approve" | "revise" = "approve", note: string | null = null) => ({ id: "demo", version, action, terminal: "term_c", origin: "person", nonce: "n1", note })

function withOpen(): ApprovalFile {
  return applyAdd(emptyFile(), base(), T0).file
}

test("열린 지금 버전에 승인을 누르면 승인 상태와 누름 기록을 쓴다", () => {
  const result = applyPress(withOpen(), press(1), T0)
  assert.ok("entry" in result)
  assert.equal(result.entry.state, "approved")
  assert.deepEqual(result.entry.press, { action: "approve", terminal: "term_c", origin: "person", at: T0.toISOString(), nonce: "n1" })
  assert.equal(result.entry.closedAt, T0.toISOString())
  assert.equal(result.entry.note, null)
})

test("고쳐 달라는 글을 trim 해 남기고 공백뿐인 글은 거절한다", () => {
  const done = applyPress(withOpen(), press(1, "revise", "  제목을 짧게  "), T0)
  assert.ok("entry" in done)
  assert.equal(done.entry.state, "revise")
  assert.equal(done.entry.note, "제목을 짧게")
  for (const note of ["", "   \n", null]) assert.deepEqual(applyPress(withOpen(), press(1, "revise", note), T0), { refusal: "고칠 내용이 비었어요" })
})

test("지금 버전이 아닌 누름은 이유를 돌려주고 파일을 바꾸지 않는다(예전 화면의 버튼)", () => {
  const file = applyAdd(withOpen(), { ...base({ title: "바뀐 제목" }), replace: true }, T0).file
  assert.deepEqual(applyPress(file, press(1), T0), { refusal: "내용이 바뀌었어요" })
  assert.deepEqual(applyPress(file, { ...press(2), id: "none" }, T0), { refusal: "대기가 없어요" })
})

test("이미 눌렸거나 거둔 대기와 직접 실행 대기는 거절한다", () => {
  const approved = applyPress(withOpen(), press(1), T0)
  assert.ok("file" in approved)
  assert.deepEqual(applyPress(approved.file, press(1), T0), { refusal: "다른 창에서 이미 눌렀어요" })
  const cancelled: ApprovalFile = { ...withOpen(), entries: withOpen().entries.map((e) => ({ ...e, state: "cancelled" as const })) }
  assert.deepEqual(applyPress(cancelled, press(1), T0), { refusal: "코디네이터가 거뒀어요" })
  const command = applyAdd(emptyFile(), base({ kind: "command", preview: null, command: "echo ok" }), T0).file
  assert.deepEqual(applyPress(command, press(1), T0), { refusal: "직접 실행하는 대기예요" })
})

test("revertPress 는 같은 nonce 일 때만 열림으로 되돌린다", () => {
  const pressed = applyPress(withOpen(), press(1, "revise", "고쳐"), T0)
  assert.ok("file" in pressed)
  const back = revertPress(pressed.file, "demo", 1, "n1")
  assert.ok("file" in back)
  assert.deepEqual({ ...back.file.entries[0] }, { ...withOpen().entries[0] })
  assert.deepEqual(revertPress(pressed.file, "demo", 1, "other"), { skipped: true })
  assert.deepEqual(revertPress(pressed.file, "demo", 2, "n1"), { skipped: true })
  assert.deepEqual(revertPress(withOpen(), "demo", 1, "n1"), { skipped: true })
  const used = { ...pressed.file, entries: pressed.file.entries.map((e) => ({ ...e, state: "used" as const })) }
  assert.deepEqual(revertPress(used, "demo", 1, "n1"), { skipped: true })
})

const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const workers = (handles: string[] = []) => envelope({ workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "d" })), scope: { source: "all" }, page: {} })
const SENT = envelope({ message: { id: "msg_abc123" } })

const ORCA = "orca-fake"
// 규칙은 위에서부터 보고, args 에 적은 문자열이 argv 에 모두 든 첫 규칙의 출력과 종료 코드를 낸다. args 가 없는 규칙은 늘 맞는다
type Rule = { args?: string[]; stdout?: string | (() => string); stderr?: string; code?: number; timedOut?: boolean }
let current: { rules: Rule[]; calls: { argv: string[] }[] } | null = null

const refuse: Runner = (argv) => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const answerGit = repoGit(refuse)

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] !== ORCA || !current) return answerGit(argv, opts)
  const args = argv.slice(1)
  current.calls.push({ argv: args })
  const rule = current.rules.find((r) => !r.args || r.args.every((a) => args.includes(a))) ?? {}
  return { code: rule.code ?? 0, stdout: typeof rule.stdout === "function" ? rule.stdout() : (rule.stdout ?? ""), stderr: rule.stderr ?? "", timedOut: rule.timedOut ?? false }
}

const recordPress = (...args: Parameters<typeof realRecordPress>) =>
  withGitExec(
    (gitArgs, opts) => answerGit(["git", ...gitArgs], { cwd: opts.cwd }),
    () =>
      withRun(runner, () =>
        withRunAsync(
          async (argv, opts) => runner(argv, opts),
          () => realRecordPress(...args),
        ),
      ),
  )

async function withRepo<T>(
  terminal: string | undefined,
  rules: ReturnType<typeof rulesFor>,
  body: (f: { root: string; file: string; calls: () => { argv: string[] }[]; read: () => ApprovalFile }) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "approval-press-"))
  // git init 대신 .git 폴더 하나로 저장소를 만든다
  mkdirSync(join(root, ".git"))
  current = { rules, calls: [] }
  const fake = current
  const keep = { ...process.env }
  Object.assign(process.env, { ORCH_DIR: join(root, ".orch"), ORCA })
  if (terminal === undefined) delete process.env.ORCA_TERMINAL_HANDLE
  else process.env.ORCA_TERMINAL_HANDLE = terminal
  const file = join(root, ".orch/state/approvals.json")
  try {
    mkdirSync(join(root, ".orch/state"), { recursive: true })
    writeFileSync(file, JSON.stringify(withOpen()))
    return await body({ root, file, calls: () => fake.calls, read: () => JSON.parse(readFileSync(file, "utf8")) as ApprovalFile })
  } finally {
    current = null
    for (const key of ["ORCH_DIR", "ORCA", "ORCA_TERMINAL_HANDLE"]) {
      if (keep[key] === undefined) delete process.env[key]
      else process.env[key] = keep[key]
    }
    rmSync(root, { recursive: true, force: true })
  }
}

function rulesFor(send: { stdout?: string; code?: number; stderr?: string }, handles: string[] = []): Rule[] {
  return [{ args: ["send"], ...send }, { stdout: workers(handles) }]
}

const sends = (calls: { argv: string[] }[]) => calls.filter((c) => c.argv.includes("send"))
const decline = { id: "demo", version: 1, action: "decline" as const, note: null, origin: "person" }
const refused = JSON.stringify({ ok: false, error: { code: "rejected" } })

test("거절은 올린 Run으로 제목과 선택 이유만 보내고 동시 승인에 신호를 더 보내지 않는다", async () => {
  await withRepo("term_person", rulesFor({ stdout: SENT }), async (f) => {
    const results = await Promise.all([recordPress(f.root, { ...decline, note: "  게시 보류  " }), recordPress(f.root, { ...decline, action: "approve" })])
    assert.equal(results.filter((result) => result.ok).length, 1)
    assert.equal(sends(f.calls()).length, 1)
    const [call] = sends(f.calls())
    const arg = (name: string) => call.argv[call.argv.indexOf(name) + 1]
    assert.equal(arg("--to"), "run:R")
    assert.equal(arg("--type"), "question")
    assert.equal(arg("--subject"), "DECLINED demo 1")
    assert.equal(arg("--body"), "제목\n게시 보류")
    assert.deepEqual(JSON.parse(arg("--payload")), { source: "board-approval", action: "decline", id: "demo", version: 1, nonce: f.read().entries[0].press?.nonce })
  })
})

test("명시적으로 거부된 거절은 같은 버전을 다시 열고 빈 이유는 제목만 보낸다", async () => {
  let tries = 0
  await withRepo("term_person", [{ args: ["send"], stdout: () => (tries++ === 0 ? refused : SENT) }, { stdout: workers() }], async (f) => {
    assert.match(JSON.stringify(await recordPress(f.root, decline)), /다시 제출할 수 있어요/)
    assert.equal(f.read().entries[0].state, "open")
    assert.equal((await recordPress(f.root, decline)).ok, true)
    const [{ argv }] = sends(f.calls())
    assert.equal(argv[argv.indexOf("--body") + 1], "제목")
  })
})

test("영수증에서 ID가 빠져도 같은 Run의 기록을 찾으면 실제 메시지 ID로 응답한다", async () => {
  const inbox = () => {
    const [{ argv }] = sends(current!.calls)
    const payload = argv[argv.indexOf("--payload") + 1]
    const message = { id: "msg_delivered", from_handle: "term_person", to_handle: "run:R", subject: "DECLINED demo 1", type: "question", payload }
    return envelope({ messages: [{ ...message, id: "msg_other", to_handle: "run:elsewhere" }, message] })
  }
  await withRepo("term_person", [{ args: ["send"], stdout: envelope({}) }, { args: ["inbox", "--full"], stdout: inbox }, { stdout: workers() }], async (f) => {
    assert.deepEqual(await recordPress(f.root, decline), { ok: true, messageId: "msg_delivered" })
    assert.equal(f.read().entries[0].state, "declined")
    assert.equal(sends(f.calls()).length, 1)
  })
})

test("발송 시간이 지나고 메일함에서도 신호를 찾지 못하면 거절 기록을 보존한다", async () => {
  await withRepo("term_person", [{ args: ["send"], code: 1, timedOut: true, stdout: refused }, { args: ["inbox"], stdout: envelope({ messages: [] }) }, { stdout: workers() }], async (f) => {
    assert.match(JSON.stringify(await recordPress(f.root, decline)), /다시 올려 달라고/)
    assert.equal(f.read().entries[0].state, "declined")
    assert.equal((await recordPress(f.root, decline)).ok, false)
    assert.equal(sends(f.calls()).length, 1)
  })
})

test("저장 실패에는 거절 신호를 보내지 않고 복구 쓰기 실패에는 재등록을 안내한다", async () => {
  let temp = ""
  const send = () => {
    mkdirSync(temp)
    return refused
  }
  await withRepo("term_person", [{ args: ["send"], stdout: send }, { stdout: workers() }], async (f) => {
    temp = `${f.file}.${process.pid}.tmp`
    mkdirSync(temp)
    assert.match(JSON.stringify(await recordPress(f.root, decline)), /승인 파일을 쓰지 못했어요/)
    assert.equal(sends(f.calls()).length, 0)
    rmSync(temp, { recursive: true })
    assert.match(JSON.stringify(await recordPress(f.root, decline)), /되돌리지 못했어요.*다시 올려/)
    assert.equal(f.read().entries[0].state, "declined")
  })
})

test("전달 거부와 복구 사이에 올라온 새 버전은 열어 두고 이전 기록은 보존한다", async () => {
  let replace = () => {}
  await withRepo(
    "term_person",
    [
      {
        args: ["send"],
        stdout: () => {
          replace()
          return refused
        },
      },
      { stdout: workers() },
    ],
    async (f) => {
      replace = () => writeFileSync(f.file, JSON.stringify(applyAdd(f.read(), base({ title: "다시 올린 글" }), new Date()).file))
      assert.match(JSON.stringify(await recordPress(f.root, decline)), /카드가 바뀌었어요.*다시 올려/)
      assert.deepEqual(
        f.read().entries.map((entry) => [entry.state, entry.version]),
        [
          ["declined", 1],
          ["open", 2],
        ],
      )
    },
  )
})

test("recordPress: 승인을 기록하고 올린 Run 으로 APPROVED 신호를 보낸다", async () => {
  await withRepo("term_coord", rulesFor({ stdout: SENT }), async (f) => {
    const out = await recordPress(f.root, { id: "demo", version: 1, action: "approve", note: null, origin: "person" })
    assert.deepEqual(out, { ok: true, messageId: "msg_abc123" })
    const entry = f.read().entries[0]
    assert.equal(entry.state, "approved")
    assert.equal(entry.press?.terminal, "term_coord")
    const [call] = sends(f.calls())
    const arg = (name: string) => call.argv[call.argv.indexOf(name) + 1]
    assert.equal(arg("--to"), "run:R")
    assert.equal(arg("--type"), "status")
    assert.equal(arg("--subject"), "APPROVED demo 1")
    assert.ok(!call.argv.includes("--from"))
    assert.deepEqual(JSON.parse(arg("--payload")), { source: "board-approval", action: "approve", id: "demo", version: 1, nonce: entry.press?.nonce })
  })
})

test("recordPress: 고쳐 달라는 REVISE 제목과 글을 본문으로 보낸다", async () => {
  await withRepo("term_coord", rulesFor({ stdout: SENT }), async (f) => {
    const out = await recordPress(f.root, { id: "demo", version: 1, action: "revise", note: "제목을 짧게", origin: "person" })
    assert.equal(out.ok, true)
    const [call] = sends(f.calls())
    assert.equal(call.argv[call.argv.indexOf("--subject") + 1], "REVISE demo 1")
    assert.match(call.argv[call.argv.indexOf("--body") + 1], /제목을 짧게/)
    assert.equal(f.read().entries[0].state, "revise")
  })
})

test("recordPress: 신호를 보내지 못하면 기록을 열림으로 되돌린다", async () => {
  await withRepo("term_coord", rulesFor({ code: 1, stderr: "boom" }), async (f) => {
    const out = await recordPress(f.root, { id: "demo", version: 1, action: "approve", note: null, origin: "person" })
    assert.equal(out.ok, false)
    assert.match(out.ok ? "" : out.reason, /신호를 보내지 못했어요/)
    const entry = f.read().entries[0]
    assert.equal(entry.state, "open")
    assert.equal(entry.press, null)
  })
})

// 보냈는지 모르는 전송 셋. 시간 초과, 응답을 읽지 못한 실패, 메시지 id 가 없는 영수증이다
const unsure: Record<string, Rule> = { "시간 초과": { code: 1, timedOut: true }, "읽지 못한 실패": { code: 1, stderr: "boom" }, "id 없는 영수증": { stdout: envelope({}) } }

const signalOf = (over: Record<string, unknown> = {}) => {
  const [{ argv }] = sends(current!.calls)
  const arg = (name: string) => argv[argv.indexOf(name) + 1]
  return { id: "msg_delivered", from_handle: "term_coord", to_handle: arg("--to"), subject: arg("--subject"), type: arg("--type"), payload: arg("--payload"), ...over }
}

for (const [name, send] of Object.entries(unsure)) {
  for (const action of ["approve", "revise"] as const) {
    const request = { id: "demo", version: 1, action, note: action === "revise" ? "제목을 짧게" : null, origin: "person" }
    test(`recordPress: ${action} 전송이 ${name}여도 메일함에 신호가 있으면 보낸 것으로 보고 기록을 둔다`, async () => {
      const inbox = () => envelope({ messages: [signalOf({ id: "msg_other", to_handle: "run:elsewhere" }), signalOf()] })
      await withRepo("term_coord", [{ args: ["send"], ...send }, { args: ["inbox", "--full"], stdout: inbox }, { stdout: workers() }], async (f) => {
        assert.deepEqual(await recordPress(f.root, request), { ok: true, messageId: "msg_delivered" })
        assert.equal(f.read().entries[0].state, action === "approve" ? "approved" : "revise")
        assert.equal(sends(f.calls()).length, 1)
      })
    })
    test(`recordPress: ${action} 전송이 ${name}이고 이 누름의 신호가 메일함에 없으면 열림으로 되돌린다`, async () => {
      // 앞서 누른 같은 카드의 신호는 nonce 가 달라 이 누름의 신호로 보지 않는다
      const inbox = () => envelope({ messages: [signalOf({ payload: JSON.stringify({ ...JSON.parse(String(signalOf().payload)), nonce: "old" }) })] })
      await withRepo("term_coord", [{ args: ["send"], ...send }, { args: ["inbox", "--full"], stdout: inbox }, { stdout: workers() }], async (f) => {
        const out = await recordPress(f.root, request)
        assert.match(out.ok ? "" : out.reason, /신호를 보내지 못했어요/)
        assert.equal(f.read().entries[0].state, "open")
        assert.equal(f.read().entries[0].press, null)
      })
    })
  }
}

// nonce 가 같아도 다른 카드, 다른 버전, 다른 누름의 신호와 다른 곳에서 온 글은 이번 신호로 보지 않는다
const payloadWith = (over: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(String(signalOf().payload)), ...over })
const notThisPress: Record<string, () => string> = {
  "다른 버전의 신호만 있으면": () => envelope({ messages: [signalOf({ payload: payloadWith({ version: 2 }) }), signalOf({ subject: "APPROVED demo 2" })] }),
  "다른 대기의 신호만 있으면": () => envelope({ messages: [signalOf({ payload: payloadWith({ id: "other" }) }), signalOf({ subject: "APPROVED other 1" })] }),
  "다른 누름의 신호만 있으면": () => envelope({ messages: [signalOf({ payload: payloadWith({ action: "revise" }) }), signalOf({ subject: "REVISE demo 1" })] }),
  "보드가 보내지 않은 글만 있으면": () => envelope({ messages: [signalOf({ payload: payloadWith({ source: "worker" }) }), signalOf({ payload: null })] }),
  "메일함을 읽지 못하면": () => JSON.stringify({ ok: false, error: { code: "runtime_unavailable" } }),
}
for (const [name, inbox] of Object.entries(notThisPress)) {
  test(`recordPress: 승인 전송이 시간 초과하고 ${name} 승인으로 남기지 않고 다시 연다`, async () => {
    await withRepo("term_coord", [{ args: ["send"], code: 1, timedOut: true }, { args: ["inbox", "--full"], stdout: inbox }, { stdout: workers() }], async (f) => {
      const out = await recordPress(f.root, { id: "demo", version: 1, action: "approve", note: null, origin: "person" })
      assert.match(out.ok ? "" : out.reason, /신호를 보내지 못했어요/)
      assert.deepEqual([f.read().entries[0].state, f.read().entries[0].press], ["open", null])
    })
  })
}

test("recordPress: Orca 가 거부한 승인은 메일함을 찾지 않고 되돌린다", async () => {
  await withRepo("term_coord", rulesFor({ stdout: refused }), async (f) => {
    const out = await recordPress(f.root, { id: "demo", version: 1, action: "approve", note: null, origin: "person" })
    assert.equal(out.ok, false)
    assert.equal(f.read().entries[0].state, "open")
    assert.equal(f.calls().filter((c) => c.argv.includes("inbox")).length, 0)
  })
})

test("recordPress: worker 터미널은 거절하고 기록도 신호도 없다", async () => {
  await withRepo("term_w", rulesFor({ stdout: SENT }, ["term_w"]), async (f) => {
    const out = await recordPress(f.root, { id: "demo", version: 1, action: "approve", note: null, origin: "person" })
    assert.deepEqual(out, { ok: false, reason: "worker 터미널에서는 누를 수 없어요" })
    assert.equal(f.read().entries[0].state, "open")
    assert.equal(sends(f.calls()).length, 0)
  })
})

test("recordPress: worker 목록을 읽지 못하면 거절한다", async () => {
  await withRepo("term_x", [{ code: 1 }] as Rule[], async (f) => {
    const out = await recordPress(f.root, { id: "demo", version: 1, action: "approve", note: null, origin: "person" })
    assert.deepEqual(out, { ok: false, reason: "worker 터미널인지 확인하지 못했어요" })
    assert.equal(f.read().entries[0].state, "open")
  })
})

test("recordPress: 지금 버전이 아니면 신호를 한 번도 보내지 않는다", async () => {
  await withRepo("term_coord", rulesFor({ stdout: SENT }), async (f) => {
    const out = await recordPress(f.root, { id: "demo", version: 9, action: "approve", note: null, origin: "person" })
    assert.deepEqual(out, { ok: false, reason: "내용이 바뀌었어요" })
    assert.equal(sends(f.calls()).length, 0)
    assert.equal(f.read().entries[0].state, "open")
  })
})

test("recordPress: Orca 터미널 변수가 없는 창은 판정 없이 누르고 터미널은 null 로 남긴다", async () => {
  await withRepo(undefined, rulesFor({ stdout: SENT }), async (f) => {
    assert.equal((await recordPress(f.root, { id: "demo", version: 1, action: "approve", note: null, origin: "none" })).ok, true)
    assert.equal(f.read().entries[0].press?.terminal, null)
    assert.equal(f.read().entries[0].press?.origin, "none")
  })
})
