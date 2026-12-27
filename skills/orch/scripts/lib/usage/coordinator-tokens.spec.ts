// 저장소마다 코디네이터 세션의 턴 토큰(model-measurement 스펙 REQ9, DECISION20). 임시 홈에 세 제공자의 세션 파일을 만든다.
import assert from "node:assert/strict"
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { createCoordinatorReader } from "./coordinator-tokens.ts"
import { claudeProjectName } from "./tokens-claude.ts"
import { codexUsage } from "./tokens-codex.ts"

const KEYS = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ORCA_CLAUDE_PROFILES", "ORCA_CODEX_ACCOUNTS", "GROK_HOME"]
let dir: string, checkout: string, saved: Record<string, string | undefined>
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "coordinator-tokens-")))
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  process.env.HOME = join(dir, "home")
  process.env.ORCA_CLAUDE_PROFILES = join(dir, "profiles")
  process.env.ORCA_CODEX_ACCOUNTS = join(dir, "codex-accounts")
  process.env.GROK_HOME = join(dir, "grok")
  checkout = join(dir, "repo")
  mkdirSync(checkout, { recursive: true })
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  rmSync(dir, { recursive: true, force: true })
})

const T0 = Date.parse("2026-12-10T00:00:00Z")
const at = (min: number) => new Date(T0 + min * 60_000).toISOString()

const assistant = (id: string, min: number, input: number, tool?: string) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(min),
    message: {
      id,
      model: "claude-opus-5-5",
      usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 2 },
      content: tool ? [{ type: "tool_use", name: "Bash", input: { command: tool } }] : [],
    },
  })

function claudeProject(): string {
  const project = join(dir, "home", ".claude", "projects", claudeProjectName(checkout))
  mkdirSync(project, { recursive: true })
  return project
}

const sum = (turns: Array<{ tokens: { input: number | null } }>) => turns.reduce((a, t) => a + (t.tokens.input ?? 0), 0)

test("Claude 는 orca orchestration 을 부른 세션의 기간 안 턴과 그 세션 하위 에이전트 턴만 센다", () => {
  const project = claudeProject()
  writeFileSync(
    join(project, "coord.jsonl"),
    [assistant("m1", 1, 100, "orca orchestration check --terminal x"), assistant("m2", 2, 200), assistant("m2", 2, 200), assistant("late", 600, 999)].join("\n") + "\n",
  )
  writeFileSync(join(project, "other.jsonl"), assistant("q1", 3, 5000) + "\n")
  mkdirSync(join(project, "coord", "subagents"), { recursive: true })
  writeFileSync(join(project, "coord", "subagents", "agent-a.jsonl"), assistant("s1", 4, 40) + "\n")
  const got = createCoordinatorReader().turns(checkout, T0, T0 + 60 * 60_000)
  assert.ok("turns" in got)
  assert.equal(got.turns.length, 3)
  assert.equal(sum(got.turns), 340)
  assert.equal(got.sessions, 1)
})

test("링크로 겹친 Claude 홈은 한 번만 세고 덧붙인 줄만 다시 읽으며 쓰는 중인 마지막 줄은 다음에 읽는다", () => {
  const project = claudeProject()
  const profile = join(dir, "profiles", "p1", "home")
  mkdirSync(profile, { recursive: true })
  symlinkSync(join(dir, "home", ".claude", "projects"), join(profile, "projects"))
  const file = join(project, "coord.jsonl")
  writeFileSync(file, assistant("m1", 1, 100, "orca orchestration ask") + "\n" + assistant("m2", 2, 200).slice(0, 20))
  const reader = createCoordinatorReader()
  const first = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in first)
  assert.equal(sum(first.turns), 100)
  appendFileSync(file, assistant("m2", 2, 200).slice(20) + "\n")
  const second = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in second)
  assert.equal(sum(second.turns), 300)
  // 읽은 뒤에 덧붙인 미완성 줄도 위치를 두고, 줄이 끝난 다음 읽기에서 센다
  appendFileSync(file, assistant("m3", 3, 400).slice(0, 30))
  const third = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in third)
  assert.equal(sum(third.turns), 300)
  appendFileSync(file, assistant("m3", 3, 400).slice(30) + "\n")
  const fourth = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in fourth)
  assert.equal(sum(fourth.turns), 700)
})

test("Codex 는 주 checkout 에서 orca orchestration 을 부른 rollout 의 누적값 증가분을 턴으로 세고 같은 누적값은 다시 세지 않는다", () => {
  const day = join(dir, "home", ".codex", "sessions", "2026", "12", "10")
  mkdirSync(day, { recursive: true })
  const count = (min: number, input: number, cached: number, output: number) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: at(min),
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } },
    })
  writeFileSync(
    join(day, "rollout-a.jsonl"),
    [
      JSON.stringify({ type: "session_meta", timestamp: at(0), payload: { cwd: checkout } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: '{"cmd":"orca orchestration check"}' } }),
      count(1, 100, 40, 10),
      count(2, 100, 40, 10),
      count(3, 300, 140, 30),
    ].join("\n") + "\n",
  )
  writeFileSync(join(day, "rollout-b.jsonl"), [JSON.stringify({ type: "session_meta", payload: { cwd: join(dir, "elsewhere") } }), count(1, 999, 0, 0)].join("\n") + "\n")
  // 같은 판독기로 다른 저장소를 먼저 물어도 이 저장소의 rollout 을 놓치지 않는다
  const reader = createCoordinatorReader()
  mkdirSync(join(dir, "elsewhere"), { recursive: true })
  assert.deepEqual(reader.turns(join(dir, "elsewhere"), T0, T0 + 3600_000), { reason: "기록 없음" })
  const got = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in got)
  assert.equal(got.turns.length, 2)
  assert.deepEqual(got.turns[1].tokens, { input: 100, output: 20, cache_read: 100, cache_write: 0 })
  assert.equal(got.turns[0].model, "gpt-6.2-sol")
})

test("크기를 유지한 채 세션 기록을 고치면 코디네이터 세션을 다시 읽는다", () => {
  const file = join(claudeProject(), "coord.jsonl")
  writeFileSync(file, assistant("m1", 1, 100, "orca orchestration check") + "\n")
  const reader = createCoordinatorReader()
  const total = () => {
    const got = reader.turns(checkout, T0, T0 + 3600_000)
    assert.ok("turns" in got)
    return sum(got.turns)
  }
  assert.equal(total(), 100)
  writeFileSync(file, assistant("m1", 1, 500, "orca orchestration check") + "\n")
  utimesSync(file, new Date(), new Date(Date.now() + 1000))
  assert.equal(total(), 500)
})

test("Grok 은 chat_history 에 orca orchestration 이 있는 세션의 usage.json 턴을 센다", () => {
  const session = join(dir, "grok", "sessions", encodeURIComponent(checkout), "s1")
  mkdirSync(session, { recursive: true })
  writeFileSync(join(session, "chat_history.jsonl"), JSON.stringify({ tool: "shell", command: "orca orchestration check" }) + "\n")
  writeFileSync(join(session, "usage.json"), JSON.stringify({ turns: [{ endedAt: at(5), model: "grok-4.7-build", inputTokens: 50, cachedReadTokens: 20, outputTokens: 3 }] }))
  const got = createCoordinatorReader().turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in got)
  assert.deepEqual(got.turns[0].tokens, { input: 30, output: 3, cache_read: 20, cache_write: null })
})

test("코디네이터 세션이 없으면 기록 없음이고 읽기 시간 상한을 넘기면 읽는 중이다", () => {
  writeFileSync(join(claudeProject(), "other.jsonl"), assistant("q1", 3, 5000) + "\n")
  assert.deepEqual(createCoordinatorReader().turns(checkout, T0, T0 + 3600_000), { reason: "기록 없음" })
  assert.deepEqual(createCoordinatorReader().turns(checkout, T0, T0 + 3600_000, Date.now() - 1), { reason: "읽는 중" })
})

test("Codex 누적값이 세션 도중 0 으로 돌아가도 그 뒤 턴을 센다", () => {
  const day = join(dir, "home", ".codex", "sessions", "2026", "12", "10")
  mkdirSync(day, { recursive: true })
  const count = (min: number, input: number, cached: number, output: number) =>
    JSON.stringify({ type: "event_msg", timestamp: at(min), payload: { info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } })
  writeFileSync(
    join(day, "rollout-a.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: checkout } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: '{"cmd":"orca orchestration check"}' } }),
      count(1, 1000, 600, 100),
      count(2, 0, 0, 0),
      count(3, 50, 20, 5),
      count(4, 150, 60, 15),
    ].join("\n") + "\n",
  )
  const got = createCoordinatorReader().turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in got)
  assert.deepEqual(
    got.turns.map((turn) => [turn.tokens.input, turn.tokens.output, turn.tokens.cache_read]),
    [
      [400, 100, 600],
      [30, 5, 20],
      [60, 10, 40],
    ],
  )
})

test("Claude Code 가 지어낸 <synthetic> 응답은 모델의 턴으로 세지 않는다", () => {
  const synthetic = assistant("s1", 2, 0).replace("claude-opus-5-5", "<synthetic>")
  writeFileSync(join(claudeProject(), "coord.jsonl"), [assistant("m1", 1, 100, "orca orchestration check"), synthetic].join("\n") + "\n")
  const got = createCoordinatorReader().turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in got)
  assert.deepEqual(
    got.turns.map((turn) => turn.model),
    ["claude-opus-5-5"],
  )
})

const CALL = "orca orchestration check"
const lines = (...rows: string[]) => rows.join("\n") + "\n"
const codexRow = (type: string, payload: unknown, min = 0) => JSON.stringify({ type, timestamp: at(min), payload })
const codexMeta = (cwd = checkout) => codexRow("session_meta", { cwd })
const codexCall = (command = CALL) => codexRow("response_item", { type: "function_call", arguments: JSON.stringify({ cmd: command }) })

const codexCount = (min: number, input: number, cached: number, output: number) =>
  codexRow("event_msg", { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } }, min)

function codexDay(): string {
  const day = join(dir, "home", ".codex", "sessions", "2026", "12", "10")
  mkdirSync(day, { recursive: true })
  return day
}

function grokSession(history: string, input: number): void {
  const session = join(dir, "grok", "sessions", encodeURIComponent(checkout), "s1")
  mkdirSync(session, { recursive: true })
  writeFileSync(join(session, "chat_history.jsonl"), history + "\n")
  writeFileSync(join(session, "usage.json"), JSON.stringify({ turns: [{ endedAt: at(5), inputTokens: input, cachedReadTokens: 0, outputTokens: 3 }] }))
}

function inputs(reader = createCoordinatorReader()): Array<number | null> {
  const got = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in got, JSON.stringify(got))
  return got.turns.map((turn) => turn.tokens.input)
}

test("Codex 명령 출력에 orca orchestration 이 있어도 코디네이터로 세지 않는다", () => {
  const outputs = ["function_call_output", "custom_tool_call_output", "local_shell_call_output"].map((type) => codexRow("response_item", { type, output: CALL }))
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall("cat README.md"), ...outputs, codexCount(1, 100, 0, 1)))
  assert.deepEqual(createCoordinatorReader().turns(checkout, T0, T0 + 3600_000), { reason: "기록 없음" })
})

test("Codex 로컬 셸 호출에서 orca orchestration 을 실행한 세션을 코디네이터로 센다", () => {
  const call = codexRow("response_item", { type: "local_shell_call", action: { type: "exec", command: ["/bin/zsh", "-lc", CALL] } })
  writeFileSync(join(codexDay(), "rollout-shell.jsonl"), lines(codexMeta(), call, codexCount(1, 100, 0, 1)))
  assert.deepEqual(inputs(), [100])
})

test("Codex rollout 하나를 열 수 없어도 읽을 수 있는 세션의 토큰은 합산한다", { skip: process.getuid?.() === 0 }, () => {
  const day = codexDay()
  const unreadable = join(day, "rollout-a.jsonl")
  writeFileSync(unreadable, lines(codexMeta(), codexCall(), codexCount(1, 100, 0, 1)))
  writeFileSync(join(day, "rollout-b.jsonl"), lines(codexMeta(), codexCall(), codexCount(2, 200, 0, 1)))
  chmodSync(unreadable, 0)
  const reader = createCoordinatorReader()
  assert.deepEqual(inputs(reader), [200])
  assert.equal(reader.turns(checkout, T0, T0 + 3600_000).missing, 1)
  chmodSync(unreadable, 0o600)
  assert.deepEqual(inputs(reader), [100, 200])
  assert.equal(reader.turns(checkout, T0, T0 + 3600_000).missing, undefined)
})

test("Grok 사용량 파일을 읽지 못하면 다른 세션의 토큰과 누락 건수를 함께 낸다", { skip: process.getuid?.() === 0 }, () => {
  grokSession(CALL, 300)
  const usage = join(dir, "grok", "sessions", encodeURIComponent(checkout), "s1", "usage.json")
  chmodSync(usage, 0)
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(1, 100, 0, 1)))
  const reader = createCoordinatorReader()
  const got = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in got)
  assert.deepEqual([sum(got.turns), got.sessions, got.missing], [100, 1, 1])
  chmodSync(usage, 0o600)
  assert.deepEqual(inputs(reader), [100, 300])
  rmSync(usage)
  const removed = reader.turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in removed)
  assert.deepEqual([sum(removed.turns), removed.sessions, removed.missing], [100, 2, undefined])
})

test("Grok 사용량 파일이 아직 없으면 세션은 세고 읽기 누락은 표시하지 않는다", () => {
  grokSession(CALL, 300)
  rmSync(join(dir, "grok", "sessions", encodeURIComponent(checkout), "s1", "usage.json"))
  assert.deepEqual(createCoordinatorReader().turns(checkout, T0, T0 + 3600_000), { turns: [], sessions: 1 })
})

test("Codex 누적값 일부가 줄었다가 회복하면 worker 판독기와 같은 토큰 수를 낸다", () => {
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(1, 1000, 0, 100), codexCount(2, 500, 0, 120), codexCount(3, 1100, 0, 130), codexCount(4, 900, 0, 130)))
  const reader = createCoordinatorReader()
  for (const [until, expected] of [
    [Date.parse(at(4)), 1100],
    [T0 + 3600_000, 900],
  ]) {
    const got = reader.turns(checkout, T0, until)
    assert.ok("turns" in got)
    const worker = codexUsage({ worktree: checkout, from: T0, until })
    assert.equal(worker?.tokens.input, expected)
    assert.equal(sum(got.turns), worker.tokens.input)
  }
})

test("주 checkout 에서 다른 명령만 돌린 세션은 글에 orca orchestration 이 나와도 코디네이터로 세지 않는다", () => {
  const none = { reason: "기록 없음" }
  const read = () => createCoordinatorReader().turns(checkout, T0, T0 + 3600_000)
  const claude = JSON.parse(assistant("m1", 1, 100, "ls"))
  claude.message.content.push({ type: "text", text: `${CALL} 를 부를까요` })
  writeFileSync(join(claudeProject(), "plain.jsonl"), JSON.stringify(claude) + "\n")
  assert.deepEqual(read(), none, "Claude")
  const said = codexRow("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `규칙: ${CALL}` }] })
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), said, codexCall("ls"), codexCount(1, 100, 0, 1)))
  assert.deepEqual(read(), none, "Codex")
  grokSession(JSON.stringify({ tool: "shell", command: "ls" }), 100)
  assert.deepEqual(read(), none, "Grok")
})

test("하위 에이전트가 orca orchestration 을 불렀어도 부모 세션이 부르지 않았으면 세지 않는다", () => {
  const project = claudeProject()
  writeFileSync(join(project, "plain.jsonl"), assistant("m1", 1, 100) + "\n")
  mkdirSync(join(project, "plain", "subagents"), { recursive: true })
  writeFileSync(join(project, "plain", "subagents", "agent-a.jsonl"), assistant("s1", 2, 40, CALL) + "\n")
  assert.deepEqual(createCoordinatorReader().turns(checkout, T0, T0 + 3600_000), { reason: "기록 없음" })
})

test("세 제공자의 코디네이터 세션이 함께 있으면 모두 더한다", () => {
  writeFileSync(join(claudeProject(), "coord.jsonl"), assistant("m1", 1, 100, CALL) + "\n")
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(2, 20, 0, 1)))
  grokSession(CALL, 3)
  assert.deepEqual(inputs(), [100, 20, 3])
})

test("이어 연 Claude 세션이 앞 세션의 응답을 그대로 담고 있어도 그 응답은 한 번만 센다", () => {
  const project = claudeProject()
  const first = assistant("m1", 1, 100, CALL)
  writeFileSync(join(project, "first.jsonl"), first + "\n")
  writeFileSync(join(project, "resumed.jsonl"), lines(first, assistant("m2", 2, 200)))
  assert.deepEqual(inputs(), [100, 200])
})

test("Codex 계정의 홈 여럿이 같은 sessions 폴더를 가리켜도 코디네이터 rollout 을 한 번만 센다", () => {
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(1, 100, 0, 10)))
  for (const id of ["a1", "a2"]) {
    mkdirSync(join(dir, "codex-accounts", id, "home"), { recursive: true })
    symlinkSync(join(dir, "home", ".codex", "sessions"), join(dir, "codex-accounts", id, "home", "sessions"))
  }
  assert.deepEqual(inputs(), [100])
})

test("링크 경로에서 연 Codex 코디네이터도 그 저장소의 세션으로 센다", () => {
  const link = join(dir, "link")
  symlinkSync(checkout, link)
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(link), codexCall(), codexCount(1, 100, 0, 10)))
  assert.deepEqual(inputs(), [100])
})

test("입력이 모두 캐시에서 온 Codex 턴과 캐시를 쓰지 않은 Codex 턴을 빠뜨리지 않는다", () => {
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(1, 100, 0, 10), codexCount(2, 200, 100, 20)))
  const got = createCoordinatorReader().turns(checkout, T0, T0 + 3600_000)
  assert.ok("turns" in got)
  assert.deepEqual(
    got.turns.map((turn) => turn.tokens),
    [
      { input: 100, output: 10, cache_read: 0, cache_write: 0 },
      { input: 0, output: 10, cache_read: 100, cache_write: 0 },
    ],
  )
})

test("깨진 줄이나 사용량이 빈 token_count 가 끼어 있어도 앞뒤 턴을 모두 센다", () => {
  writeFileSync(join(claudeProject(), "coord.jsonl"), lines(assistant("m1", 1, 100, CALL), assistant("cut", 2, 999).slice(0, 60), assistant("m2", 3, 200)))
  const empty = codexRow("event_msg", { type: "token_count", info: null }, 5)
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(4, 10, 0, 1), empty, codexCount(5, 999, 0, 1).slice(0, 60), codexCount(6, 30, 0, 2)))
  assert.deepEqual(inputs(), [100, 200, 10, 20])
})

test("화면을 켜 둔 동안 새로 연 Codex 코디네이터도 목록을 다시 훑으면 센다", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 })
  const day = codexDay()
  writeFileSync(join(day, "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(1, 100, 0, 10)))
  const reader = createCoordinatorReader()
  assert.deepEqual(inputs(reader), [100])
  writeFileSync(join(day, "rollout-b.jsonl"), lines(codexMeta(), codexCall(), codexCount(2, 20, 0, 1)))
  t.mock.timers.tick(60_000)
  assert.deepEqual(inputs(reader), [100, 20])
})

test("목록을 훑은 뒤 지워진 Codex rollout 이 있어도 남은 코디네이터 세션을 센다", () => {
  const day = codexDay()
  writeFileSync(join(day, "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(1, 100, 0, 10)))
  writeFileSync(join(day, "rollout-b.jsonl"), lines(codexMeta(), codexCall(), codexCount(2, 20, 0, 1)))
  const reader = createCoordinatorReader()
  assert.deepEqual(inputs(reader), [100, 20])
  rmSync(join(day, "rollout-b.jsonl"))
  assert.ok(inputs(reader).includes(100))
})

test("Codex 를 읽다가 시간을 넘기면 기록 없음이 아니라 읽는 중이고 다음 부름에서 채운다", () => {
  writeFileSync(join(codexDay(), "rollout-a.jsonl"), lines(codexMeta(), codexCall(), codexCount(1, 100, 0, 10)))
  const reader = createCoordinatorReader()
  assert.deepEqual(reader.turns(checkout, T0, T0 + 3600_000, Date.now() - 1), { reason: "읽는 중" })
  assert.deepEqual(inputs(reader), [100])
})

test("세션 기록이 더 짧게 다시 쓰이거나 다른 파일로 바뀌면 앞에 읽은 턴을 버린다", () => {
  const claude = join(claudeProject(), "coord.jsonl")
  writeFileSync(claude, lines(assistant("m1", 1, 100, CALL), assistant("m2", 2, 200)))
  const reader = createCoordinatorReader()
  assert.deepEqual(inputs(reader), [100, 200])
  writeFileSync(claude, assistant("m3", 1, 50, CALL) + "\n")
  assert.deepEqual(inputs(reader), [50])

  const day = codexDay()
  const rollout = join(day, "rollout-a.jsonl")
  writeFileSync(rollout, lines(codexMeta(), codexCall(), codexCount(3, 10, 0, 1)))
  const next = createCoordinatorReader()
  assert.deepEqual(inputs(next), [50, 10])
  writeFileSync(join(day, "next"), lines(codexMeta(), codexCall(), codexCount(3, 1000, 0, 1), codexCount(4, 1500, 0, 2)))
  renameSync(join(day, "next"), rollout)
  assert.deepEqual(inputs(next), [50, 1000, 500])
})

test("한 번에 읽는 16MB 의 경계에 걸친 턴과 16MB 보다 긴 줄 뒤의 턴을 한 번씩 센다", () => {
  const chunk = 16 * 1024 * 1024
  const first = assistant("m1", 1, 100, CALL)
  const edge = "x".repeat(chunk - first.length - 60)
  writeFileSync(join(claudeProject(), "coord.jsonl"), lines(first, edge, assistant("m2", 2, 200), "x".repeat(chunk + 1000), assistant("m3", 3, 400)))
  assert.deepEqual(inputs(), [100, 200, 400])
})
