// 제공자별 토큰 판독기(lib/usage/session-tokens.ts 의 READERS). 계약은 docs/features/routing/model-measurement/design.md 의 「토큰 판독기」 다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { READERS, sessionTokens } from "./session-tokens.ts"
import { claudeProjectName } from "./tokens-claude.ts"
import { codexTokenFactor, measureCodexFactor, readCodexFactor } from "./codex-token-factor.ts"

const KEYS = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ORCA_CODEX_ACCOUNTS", "ORCA_CLAUDE_PROFILES", "GROK_HOME", "ORCH_DIR", "GIT_CEILING_DIRECTORIES"]
let dir: string
let saved: Record<string, string | undefined>
const worktree = "/temp/wt-tokens"
const window = { worktree, from: Date.parse("2026-12-11T01:00:00Z"), until: Date.parse("2026-12-11T02:00:00Z") }
const lines = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
const assistant = (id: string, at: string, usage: Record<string, number>) => ({ type: "assistant", timestamp: at, message: { id, model: "claude-opus-5-5", usage } })
const u = { input_tokens: 1, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  dir = realpathSync(mkdtempSync(join(tmpdir(), "session-tokens-")))
  for (const k of KEYS) delete process.env[k]
  process.env.HOME = join(dir, "home")
  process.env.ORCA_CLAUDE_PROFILES = join(dir, "profiles")
  process.env.ORCA_CODEX_ACCOUNTS = join(dir, "codex-accounts")
  process.env.GROK_HOME = join(dir, "grok")
  process.env.ORCH_DIR = join(dir, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = dir
  mkdirSync(process.env.HOME, { recursive: true })
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  rmSync(dir, { recursive: true, force: true })
})

function claudeProject(): string {
  const folder = join(dir, "home", ".claude", "projects", claudeProjectName(worktree))
  mkdirSync(folder, { recursive: true })
  return folder
}

test("Claude 세션 본문은 바꾸기 전과 같은 값이고 하위 에이전트 파일의 기간 안 응답을 더한다", () => {
  const folder = claudeProject()
  writeFileSync(join(folder, "s1.jsonl"), lines([assistant("m1", "2026-12-11T01:05:00Z", u), assistant("m1", "2026-12-11T01:05:01Z", u), assistant("late", "2026-12-11T03:00:00Z", u)]))
  assert.deepEqual(READERS.claude.dispatch(window), { input: 1, output: 10, cache_read: 100, cache_write: 5 })
  mkdirSync(join(folder, "s1", "subagents"), { recursive: true })
  writeFileSync(join(folder, "s1", "subagents", "agent-a1.jsonl"), lines([assistant("sub1", "2026-12-11T01:10:00Z", u), assistant("sub-late", "2026-12-11T02:30:00Z", u)]))
  writeFileSync(join(folder, "s1", "subagents", "notes.jsonl"), lines([assistant("other", "2026-12-11T01:10:00Z", u)]))
  assert.deepEqual(READERS.claude.dispatch(window), { input: 2, output: 20, cache_read: 200, cache_write: 10 })
})

test("Orca 프로필의 projects 가 같은 폴더를 가리키는 링크여도 Claude 세션을 한 번만 센다", () => {
  const folder = claudeProject()
  writeFileSync(join(folder, "s1.jsonl"), lines([assistant("m1", "2026-12-11T01:05:00Z", u)]))
  for (const id of ["p1", "p2"]) {
    mkdirSync(join(dir, "profiles", id, "home"), { recursive: true })
    symlinkSync(join(dir, "home", ".claude", "projects"), join(dir, "profiles", id, "home", "projects"))
  }
  assert.deepEqual(sessionTokens("claude", window), { input: 1, output: 10, cache_read: 100, cache_write: 5 })
})

const rollout = (cwd: string, start: string, total: Record<string, number>) =>
  lines([
    { type: "session_meta", payload: { cwd, timestamp: start } },
    { type: "event_msg", timestamp: "2026-12-11T01:30:00Z", payload: { type: "token_count", info: { total_token_usage: total } } },
  ])

test("Codex 홈 넷의 sessions 가 같은 실제 폴더여도 같은 rollout 을 한 번만 센다", () => {
  const sessions = join(dir, "home", ".codex", "sessions")
  mkdirSync(join(sessions, "2026/12/11"), { recursive: true })
  writeFileSync(join(sessions, "2026/12/11", "rollout-a.jsonl"), rollout(worktree, "2026-12-11T01:01:00Z", { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 50 }))
  const homes = [join(dir, "shell-codex")]
  for (const id of ["a1", "a2"]) homes.push(join(dir, "codex-accounts", id, "home"))
  for (const home of homes) {
    mkdirSync(home, { recursive: true })
    symlinkSync(sessions, join(home, "sessions"))
  }
  process.env.CODEX_HOME = homes[0]
  assert.deepEqual(sessionTokens("codex", window), { input: 100, output: 50, cache_read: 900, cache_write: 0 })
  assert.equal(measureCodexFactor(), 4)
})

test("옛 Codex 기록의 보정 값은 처음 잰 값을 남기고 그 뒤 홈 수가 바뀌어도 바꾸지 않는다", () => {
  const repo = join(dir, "repo")
  mkdirSync(repo)
  const sessions = join(dir, "home", ".codex", "sessions")
  mkdirSync(sessions, { recursive: true })
  mkdirSync(join(dir, "codex-accounts", "a1", "home"), { recursive: true })
  symlinkSync(sessions, join(dir, "codex-accounts", "a1", "home", "sessions"))
  assert.equal(codexTokenFactor(repo, new Date("2026-12-12T00:00:00Z")), 2)
  assert.deepEqual(readCodexFactor(repo), { factor: 2, measured_at: "2026-12-12T00:00:00.000Z" })
  mkdirSync(join(dir, "codex-accounts", "a2", "home"), { recursive: true })
  symlinkSync(sessions, join(dir, "codex-accounts", "a2", "home", "sessions"))
  assert.equal(measureCodexFactor(), 3)
  assert.equal(codexTokenFactor(repo), 2)
})

function grokUsage(turns: unknown[], folder = encodeURIComponent(worktree), session = "sess1") {
  const path = join(dir, "grok", "sessions", folder, session)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, "usage.json"), JSON.stringify({ turns }))
}

test("Grok 은 기간 안에 끝난 턴의 입력에서 캐시 읽기를 빼고 주지 않는 항목은 0 이 아니라 null 로 둔다", () => {
  grokUsage([
    { endedAt: "2026-12-11T01:20:00Z", model: "grok-4.7-build", inputTokens: 9000, cachedReadTokens: 8000, outputTokens: 300 },
    { endedAt: "2026-12-11T01:40:00Z", inputTokens: 1000, cachedReadTokens: 500, outputTokens: 20 },
    { endedAt: "2026-12-11T02:10:00Z", inputTokens: 99999, cachedReadTokens: 0, outputTokens: 99999 },
  ])
  grokUsage([{ endedAt: "2026-12-11T01:30:00Z", inputTokens: 7, outputTokens: 7 }], encodeURIComponent("/elsewhere"))
  assert.deepEqual(sessionTokens("grok", window), { input: 1500, output: 320, cache_read: 8500, cache_write: null })
})

test("Grok 턴이 없거나 끝난 턴이 기간 밖이면 읽지 못한 것으로 null 이다", () => {
  assert.equal(sessionTokens("grok", window), null)
  grokUsage([{ endedAt: "2026-12-11T05:00:00Z", inputTokens: 10, cachedReadTokens: 0, outputTokens: 1 }])
  assert.equal(sessionTokens("grok", window), null)
})

test("등록표에 없는 제공자는 읽지 않고 다른 제공자의 판독도 바꾸지 않는다", () => {
  assert.deepEqual(Object.keys(READERS).sort(), ["claude", "codex", "grok"])
  assert.equal(sessionTokens("gemini", window), null)
  assert.equal(sessionTokens("constructor", window), null)
})

const total = (at: string, input: number, cached: number, output: number) => ({
  type: "event_msg",
  timestamp: at,
  payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } },
})

test("Codex 누적값이 세션 도중 0 으로 돌아가도 앞뒤 토큰을 모두 센다", () => {
  const day = join(dir, "home", ".codex", "sessions", "2026/12/11")
  mkdirSync(day, { recursive: true })
  writeFileSync(
    join(day, "rollout-a.jsonl"),
    lines([
      { type: "session_meta", payload: { cwd: worktree, timestamp: "2026-12-11T01:01:00Z" } },
      total("2026-12-11T01:10:00Z", 1000, 600, 100),
      total("2026-12-11T01:20:00Z", 0, 0, 0),
      total("2026-12-11T01:30:00Z", 50, 20, 5),
      total("2026-12-11T01:40:00Z", 150, 60, 15),
    ]),
  )
  assert.deepEqual(sessionTokens("codex", window), { input: 490, output: 115, cache_read: 660, cache_write: 0 })
})

test("Codex 누적값이 0 이 아닌 값으로 줄면 다시 쌓은 것으로 보지 않는다", () => {
  // 한 세션을 두 터미널이 돌면 두 프로세스의 누적값이 번갈아 적힐 수 있다. 줄 때마다 누적값 전체를 다시 더하면 몇 배가 된다
  const day = join(dir, "home", ".codex", "sessions", "2026/12/11")
  mkdirSync(day, { recursive: true })
  const inputs = [1000, 1100, 1050, 1200, 1100, 1300]
  writeFileSync(
    join(day, "rollout-a.jsonl"),
    lines([{ type: "session_meta", payload: { cwd: worktree, timestamp: "2026-12-11T01:01:00Z" } }, ...inputs.map((input, i) => total(`2026-12-11T01:1${i}:00Z`, input, 0, 0))]),
  )
  assert.deepEqual(sessionTokens("codex", window), { input: 1300, output: 0, cache_read: 0, cache_write: 0 })
})

test("기간의 끝 다음 날짜 폴더에 적힌 Codex rollout 도 읽는다", () => {
  // 로컬 날짜 폴더(UTC+9)다. 기간의 끝은 12-11T15:30Z 라 로컬로는 12-12 다
  const day = join(dir, "home", ".codex", "sessions", "2026/12/12")
  mkdirSync(day, { recursive: true })
  writeFileSync(join(day, "rollout-a.jsonl"), lines([{ type: "session_meta", payload: { cwd: worktree, timestamp: "2026-12-11T15:10:00Z" } }, total("2026-12-11T15:20:00Z", 5000, 0, 500)]))
  const got = sessionTokens("codex", { worktree, from: Date.parse("2026-12-10T16:00:00Z"), until: Date.parse("2026-12-11T15:30:00Z") })
  assert.deepEqual(got, { input: 5000, output: 500, cache_read: 0, cache_write: 0 })
})

test("한 응답의 스트리밍 줄이 기간 경계에 걸쳐도 이어진 두 기간 가운데 한쪽에서만 센다", () => {
  writeFileSync(
    join(claudeProject(), "s1.jsonl"),
    lines([assistant("m1", "2026-12-11T01:59:59Z", { ...u, output_tokens: 1 }), assistant("m1", "2026-12-11T02:00:01Z", u), assistant("m2", "2026-12-11T02:30:00Z", u)]),
  )
  assert.deepEqual(sessionTokens("claude", window), { input: 1, output: 10, cache_read: 100, cache_write: 5 })
  assert.deepEqual(sessionTokens("claude", { worktree, from: window.until, until: Date.parse("2026-12-11T03:00:00Z") }), { input: 1, output: 10, cache_read: 100, cache_write: 5 })
})

test("Codex는 긴 명령을 그대로 세고 CI 대기와 재개 전 공백은 세지 않는다", () => {
  const dirName = join(dir, "home", ".codex", "sessions", "2026/12/11")
  mkdirSync(dirName, { recursive: true })
  const event = (type: string, start: number, end: number, command?: string) => ({
    type: "event_msg",
    payload: { type: "item_completed", item: { type, command }, started_at_ms: window.from + start, completed_at_ms: window.from + end },
  })
  writeFileSync(
    join(dirName, "rollout-test.jsonl"),
    lines([
      { type: "session_meta", payload: { cwd: worktree, timestamp: new Date(window.from).toISOString() } },
      event("Reasoning", 0, 3000),
      event("CommandExecution", 3000, 1800000, "npm test"),
      event("CommandExecution", 1800000, 3000000, "orch queue gate 3 --wait"),
      event("AgentMessage", 3500000, 3800000),
    ]),
  )
  const activity: [number, number][] = []
  sessionTokens("codex", { ...window, activity })
  assert.deepEqual(
    activity.map(([a, b]) => b - a),
    [3000, 1797000, 100000],
  )
})

test("Grok은 상위 턴에 포함된 중첩 세션을 빼고 독립 세션과 상위 기록 뒤에 끝난 하위 턴은 남긴다", () => {
  const turn = (minutes: number, inputTokens: number) => ({ endedAt: window.from + minutes * 60000, inputTokens, cachedReadTokens: 0, outputTokens: 1 })
  const folder = encodeURIComponent(worktree)
  const root = join(dir, "grok", "sessions", folder)
  grokUsage([turn(30, 100)], folder, "parent")
  grokUsage([turn(20, 40), turn(40, 8)], folder, "child")
  grokUsage([turn(10, 10)], folder, "nested")
  grokUsage([turn(15, 7)], folder, "independent")
  mkdirSync(join(root, "parent", "subagents", "child"), { recursive: true })
  mkdirSync(join(root, "child", "subagents", "nested"), { recursive: true })
  assert.equal(sessionTokens("grok", window)?.input, 115)
  rmSync(join(root, "parent", "usage.json"))
  assert.equal(sessionTokens("grok", window)?.input, 55)
})

test("인용한 대기 문구는 명령으로 보지 않고 실행과 대기를 구분할 수 없는 구간은 미확인이다", async () => {
  const { activeMinutes, claudeActivity } = await import("./activity.ts")
  const measure = (command: string) =>
    activeMinutes([
      claudeActivity(
        lines([
          { type: "api-request", id: "req", timestamp: new Date(window.from) },
          { type: "assistant", requestRef: "req", timestamp: new Date(window.from + 60000) },
          { type: "call-started", name: "Bash", input: { command }, toolUseId: "id", timestamp: new Date(window.from + 60000) },
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "id" }] }, timestamp: new Date(window.from + 120000) },
        ]),
      ),
    ])
  assert.equal(measure("git commit -m 'fix gh pr checks --watch'"), 2)
  assert.equal(measure("gh pr checks 22 --watch"), 1)
  assert.equal(measure("npm test && sleep 1"), null)
  assert.equal(measure("npm test && GH_PAGER=cat gh pr checks 22 --watch"), null)
  assert.equal(measure("npm test && timeout 300 gh pr checks 22 --watch"), null)
  assert.equal(measure('GH_PAGER="cat" timeout 300 gh -R demo/repo pr checks 22 --watch=true'), 1)
  assert.equal(measure("timeout 300 orch queue gate 27 --wait"), 1)
  assert.equal(measure("timeout --signal TERM -k 5 300 orch queue gate 27 --wait --no-review-request"), 1)
  assert.equal(measure("gh pr checks 27 --watch=true --interval 120"), 1)
  assert.equal(measure("gh pr checks 27 --watch=false"), 2)
  assert.equal(measure("git commit -m 'timeout 300 orch queue gate 27 --wait'"), 2)
  assert.equal(measure("npm test && timeout 300 gh pr checks 27 --watch=true"), null)
})
