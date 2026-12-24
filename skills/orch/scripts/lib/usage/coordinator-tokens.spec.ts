// 저장소마다 코디네이터 세션의 턴 토큰(model-measurement 스펙 REQ9, DECISION20). 임시 홈에 세 제공자의 세션 파일을 만든다.
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { createCoordinatorReader } from "./coordinator-tokens.ts"
import { claudeProjectName } from "./tokens-claude.ts"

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
