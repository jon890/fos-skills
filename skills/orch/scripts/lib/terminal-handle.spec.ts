import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../tests/helpers/command-test.ts"
import { orca, orcaJson } from "./orca.ts"
import { fakeCommandRules } from "../../tests/fixtures/fake-bin.ts"

let dir: string
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  saved = { ...process.env }
  dir = mkdtempSync(join(tmpdir(), "terminal-handle-"))
  process.env.ORCA_TERMINAL_HANDLE = "old"
  process.env.ORCA_PANE_KEY = "tab:leaf"
  process.env.ORCH_DIR = join(dir, "orch-root")
  delete process.env.ORCA_AGENT_PANE
  delete process.env.ORCH_LOOP_BOUND
  delete process.env.CLAUDE_ENV_FILE
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(dir, { recursive: true, force: true })
})
const row = (handle: string, tabId = "tab", leafId = "leaf") => ({ handle, tabId, leafId, worktreePath: dir, connected: true })

function setup(rows: unknown[], truncated = false) {
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["terminal", "list"], stdout: JSON.stringify({ ok: true, result: { terminals: rows, truncated } }) },
    { args: ["orchestration", "run-current"], stdout: JSON.stringify({ ok: true, result: { run: { id: "wrong-run" } } }) },
    { args: ["orchestration", "send"], code: 1, stdout: JSON.stringify({ ok: false, error: { code: "consumer_fenced", message: "bound to Run other" } }) },
  ])
  process.env.ORCA = fake.path
  return fake
}

test("실제 pane 과 다른 핸들이면 run-current 를 그 창의 핸들로 부른다", () => {
  const fake = setup([row("old", "other"), row("correct")])
  assert.deepEqual(orcaJson(["orchestration", "run-current"], { cwd: dir }), { ok: true, data: { run: { id: "wrong-run" } } })
  assert.ok(fake.calls().some((call) => call.argv[1] === "run-current" && call.argv.includes("--from") && call.argv.includes("correct")))
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
  assert.equal(process.env.ORCA_TERMINAL_HANDLE, "correct")
})
test("같은 pane 이면 다른 폴더 대상 호출도 원래 Run 을 읽는다", () => {
  setup([row("old")])
  assert.deepEqual(orcaJson(["orchestration", "run-current"], { cwd: dir }), { ok: true, data: { run: { id: "wrong-run" } } })
})
test("거절된 쓰기는 이 저장소의 터미널이 하나면 그 핸들로 한 번만 다시 보낸다", () => {
  const fake = setup([row("correct")])
  const done = orca(["orchestration", "send"], { cwd: dir })
  assert.equal(done.code, 1)
  assert.doesNotMatch(done.stderr, /TERMINAL-HANDLE-MISMATCH/)
  const sends = fake.calls().filter((call) => call.argv[1] === "send")
  assert.equal(sends.length, 2)
  assert.ok(sends.some((call) => call.argv.includes("--from") && call.argv.includes("correct")))
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
  assert.equal(process.env.ORCA_TERMINAL_HANDLE, "correct")
})
test("pane 근거가 없으면 후보라고 알리고 현재 창이라고 단정하지 않는다", () => {
  delete process.env.ORCA_PANE_KEY
  setup([row("candidate"), row("other")])
  const done = orca(["orchestration", "send"], { cwd: dir })
  assert.match(done.stderr, /TERMINAL-HANDLE-CHECK.*후보: candidate, other/)
  assert.doesNotMatch(done.stderr, /TERMINAL-HANDLE-MISMATCH/)
})
test("목록이 잘리거나 pane 이 여러 개면 Run 연결을 추측해 바꾸지 않는다", () => {
  setup([row("correct")], true)
  assert.equal(orcaJson(["orchestration", "run-current"]).ok, true)
})

test("현재 창 핸들이 맞으면 consumer_fenced 를 창 불일치로 바꾸지 않는다", () => {
  setup([row("old")])
  const done = orca(["orchestration", "send"])
  assert.match(done.stdout, /consumer_fenced/)
  assert.equal(done.stderr, "")
})
test("동일 pane 후보가 여러 개면 어느 핸들도 확정하지 않는다", () => {
  setup([row("a"), row("b")])
  assert.equal(orcaJson(["orchestration", "run-current"]).ok, true)
})

test("성공한 응답 본문의 consumer_fenced 낱말은 오류로 다루지 않는다", () => {
  const fake = fakeCommandRules(dir, "orca", [{ args: ["orchestration", "send"], stdout: JSON.stringify({ ok: true, result: { body: "consumer_fenced 설명" } }) }])
  process.env.ORCA = fake.path
  assert.deepEqual(orcaJson(["orchestration", "send"]), { ok: true, data: { body: "consumer_fenced 설명" } })
  assert.equal(fake.calls().length, 1)
})
test("종료 코드가 0 이어도 실패 봉투면 한 번 다시 보내고 그 실패를 JSON 호출자에게 돌려준다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["orchestration", "send"], stdout: JSON.stringify({ ok: false, error: { code: "consumer_fenced" } }) },
    { args: ["terminal", "list"], stdout: JSON.stringify({ ok: true, result: { terminals: [row("correct")] } }) },
  ])
  process.env.ORCA = fake.path
  const got = orcaJson(["orchestration", "send"], { cwd: dir })
  assert.equal(got.ok, false)
  if (!got.ok) {
    assert.match(got.error, /consumer_fenced/)
    assert.doesNotMatch(got.error, /TERMINAL-HANDLE-MISMATCH/)
  }
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 2)
})

const fenced = (code: string) => JSON.stringify({ ok: false, error: { code, message: code } })
const listed = (runs: unknown[]) => JSON.stringify({ ok: true, result: { runs } })
const terminals = (rows: unknown[]) => JSON.stringify({ ok: true, result: { terminals: rows } })
const unbound = [
  { args: ["run-current"], stdout: JSON.stringify({ ok: true, result: { run: null } }) },
  { args: ["check", "--peek"], stdout: JSON.stringify({ ok: true, result: { dispatchId: null, runId: null } }) },
  { args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {} } }) },
]

test("보내는 쪽 터미널이 없다는 거절은 맞는 핸들로 한 번 다시 보내 성공한다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["send", "--from", "correct"], stdout: JSON.stringify({ ok: true, result: { sent: true } }) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  assert.deepEqual(orcaJson(["orchestration", "send"], { cwd: dir }), { ok: true, data: { sent: true } })
  assert.equal(process.env.ORCA_TERMINAL_HANDLE, "correct")
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 2)
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
})

test("상주 루프는 거절돼도 핸들을 바꾸거나 다시 보내지 않는다", () => {
  process.env.ORCH_LOOP_BOUND = '{"run":"r"}'
  const fake = setup([row("correct")])
  const done = orca(["orchestration", "send"], { cwd: dir })
  assert.equal(done.code, 1)
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 1)
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
  assert.equal(process.env.ORCA_TERMINAL_HANDLE, "old")
})

test("다른 살아 있는 터미널이 Run 을 맡고 있으면 다시 묶지 않고 쓰기만 한 번 더 보낸다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["run-list"], stdout: listed([{ id: "run_a", coordinator_handle: "other" }]) },
    { args: ["send"], code: 1, stdout: fenced("consumer_fenced") },
    { args: ["terminal", "list"], stdout: terminals([row("correct"), row("other", "other-tab", "leaf")]) },
  ])
  process.env.ORCA = fake.path
  const done = orca(["orchestration", "send"], { cwd: dir })
  assert.equal(done.code, 1)
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 2)
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
})

test("코디네이터가 죽은 핸들인 Run 이 하나면 그 Run 을 지금 터미널에 묶고 쓰기를 다시 보낸다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    ...unbound,
    { args: ["run-list"], stdout: listed([{ id: "run_a", coordinator_handle: "old" }]) },
    { args: ["send", "--from", "correct"], stdout: JSON.stringify({ ok: true, result: { sent: true } }) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  assert.deepEqual(orcaJson(["orchestration", "send"], { cwd: dir }), { ok: true, data: { sent: true } })
  const rebound = fake.calls().filter((call) => call.argv.includes("run-use"))
  assert.equal(rebound.length, 1)
  assert.ok(rebound[0].argv.includes("--id") && rebound[0].argv.includes("run_a") && rebound[0].argv.includes("--from") && rebound[0].argv.includes("correct"))
})

test("교체할 터미널이 이미 다른 Run 의 코디네이터면 죽은 Run 을 그 터미널로 묶지 않는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    {
      args: ["run-list"],
      stdout: listed([
        { id: "run_b", coordinator_handle: "correct" },
        { id: "run_a", coordinator_handle: "old" },
      ]),
    },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  const done = orca(["orchestration", "send"], { cwd: dir })
  assert.equal(done.code, 1)
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 2)
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
})

test("교체할 터미널의 현재 Run 이 다른 Run 이면 죽은 코디네이터 Run 을 묶지 않는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["run-current"], stdout: JSON.stringify({ ok: true, result: { run: { id: "run_b" } } }) },
    {
      args: ["run-list"],
      stdout: listed([
        { id: "run_a", coordinator_handle: "old" },
        { id: "run_b", coordinator_handle: "someone" },
      ]),
    },
    { args: ["send"], code: 1, stdout: fenced("consumer_fenced") },
    { args: ["terminal", "list"], stdout: terminals([row("correct"), row("someone", "other-tab", "other-leaf")]) },
  ])
  process.env.ORCA = fake.path
  orca(["orchestration", "send"], { cwd: dir })
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 2)
})

test("교체할 터미널에 dispatch 가 있으면 빈 코디네이터 Run 을 묶지 않는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["run-current"], stdout: JSON.stringify({ ok: true, result: { run: null } }) },
    { args: ["check", "--peek"], stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_live", runId: "run_b" } }) },
    { args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {} } }) },
    { args: ["run-list"], stdout: listed([{ id: "run_a", coordinator_handle: "old" }]) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  orca(["orchestration", "send"], { cwd: dir })
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
})

test("교체할 터미널이 그 Run 의 worker 이면 코디네이터로 묶지 않는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    { args: ["run-current"], stdout: JSON.stringify({ ok: true, result: { run: null } }) },
    { args: ["check", "--peek"], stdout: JSON.stringify({ ok: true, result: { dispatchId: null, runId: null } }) },
    { args: ["worker-list"], stdout: JSON.stringify({ ok: true, result: { workers: [{ agentTerminalHandle: "correct" }], page: {} } }) },
    { args: ["run-list"], stdout: listed([{ id: "run_a", coordinator_handle: "old" }]) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  orca(["orchestration", "send"], { cwd: dir })
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
})

function registerRunFile(run: string) {
  const folder = join(dir, "orch-root", "state", "loop-runs")
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${run}.json`), `${JSON.stringify({ run })}\n`)
}

test("Run 을 지정하지 않았고 복구 가능한 Run 이 이 저장소 등록도 옛 핸들도 아니면 묶지 않는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    ...unbound,
    { args: ["run-list"], stdout: listed([{ id: "run_other", coordinator_handle: "dead-other" }]) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  const done = orca(["orchestration", "send"], { cwd: dir })
  assert.equal(done.code, 1)
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 2)
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
})

test("워크트리에서 연 세션도 주 checkout 에 등록된 죽은 Run 을 묶는다", () => {
  const main = join(dir, "main")
  const wt = join(dir, "wt")
  mkdirSync(join(main, ".git"), { recursive: true })
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`)
  const folder = join(main, ".orch", "state", "loop-runs")
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, "run_here.json"), `${JSON.stringify({ run: "run_here" })}\n`)
  delete process.env.ORCH_DIR
  const fake = fakeCommandRules(dir, "orca", [
    ...unbound,
    { args: ["run-list"], stdout: listed([{ id: "run_here", coordinator_handle: "dead-other" }]) },
    { args: ["send", "--from", "correct"], stdout: JSON.stringify({ ok: true, result: { sent: true } }) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct", "tab", "leaf")]) },
  ])
  process.env.ORCA = fake.path
  assert.deepEqual(orcaJson(["orchestration", "send"], { cwd: wt }), { ok: true, data: { sent: true } })
  const rebound = fake.calls().filter((call) => call.argv.includes("run-use"))
  assert.equal(rebound.length, 1)
  assert.ok(rebound[0].argv.includes("--id") && rebound[0].argv.includes("run_here"))
})

test("이 저장소 루프에 등록된 죽은 Run 이 하나면 옛 핸들이 아니어도 그 Run 을 묶는다", () => {
  registerRunFile("run_here")
  const fake = fakeCommandRules(dir, "orca", [
    ...unbound,
    { args: ["run-list"], stdout: listed([{ id: "run_here", coordinator_handle: "dead-other" }]) },
    { args: ["send", "--from", "correct"], stdout: JSON.stringify({ ok: true, result: { sent: true } }) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  assert.deepEqual(orcaJson(["orchestration", "send"], { cwd: dir }), { ok: true, data: { sent: true } })
  const rebound = fake.calls().filter((call) => call.argv.includes("run-use"))
  assert.equal(rebound.length, 1)
  assert.ok(rebound[0].argv.includes("--id") && rebound[0].argv.includes("run_here"))
})

test("옛 핸들이 맡던 Run 과 다른 저장소의 죽은 Run 이 함께 있으면 옛 핸들 Run 만 묶는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    ...unbound,
    {
      args: ["run-list"],
      stdout: listed([
        { id: "run_old", coordinator_handle: "old" },
        { id: "run_other", coordinator_handle: "dead-other" },
      ]),
    },
    { args: ["send", "--from", "correct"], stdout: JSON.stringify({ ok: true, result: { sent: true } }) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  assert.deepEqual(orcaJson(["orchestration", "send"], { cwd: dir }), { ok: true, data: { sent: true } })
  const rebound = fake.calls().filter((call) => call.argv.includes("run-use"))
  assert.equal(rebound.length, 1)
  assert.ok(rebound[0].argv.includes("--id") && rebound[0].argv.includes("run_old"))
})

test("명령이 Run 을 가리키면 이 저장소에 등록되지 않은 죽은 Run 도 그 Run 만 묶는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    ...unbound,
    { args: ["run-list"], stdout: listed([{ id: "run_named", coordinator_handle: "dead-other" }]) },
    { args: ["send", "--from", "correct"], stdout: JSON.stringify({ ok: true, result: { sent: true } }) },
    { args: ["send"], code: 1, stdout: fenced("no_active_sender_terminal") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  assert.deepEqual(orcaJson(["orchestration", "send", "--run", "run_named"], { cwd: dir }), { ok: true, data: { sent: true } })
  const rebound = fake.calls().filter((call) => call.argv.includes("run-use"))
  assert.equal(rebound.length, 1)
  assert.ok(rebound[0].argv.includes("--id") && rebound[0].argv.includes("run_named"))
})

test("죽은 코디네이터 Run 이 둘이고 명령이 Run 을 가리키지 않으면 묶지 않는다", () => {
  const fake = fakeCommandRules(dir, "orca", [
    {
      args: ["run-list"],
      stdout: listed([
        { id: "run_a", coordinator_handle: "dead-a" },
        { id: "run_b", coordinator_handle: "dead-b" },
      ]),
    },
    { args: ["send"], code: 1, stdout: fenced("consumer_fenced") },
    { args: ["terminal", "list"], stdout: terminals([row("correct")]) },
  ])
  process.env.ORCA = fake.path
  orca(["orchestration", "send"], { cwd: dir })
  assert.equal(
    fake.calls().some((call) => call.argv.includes("run-use")),
    false,
  )
  assert.equal(fake.calls().filter((call) => call.argv[1] === "send").length, 2)
})
