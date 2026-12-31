import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { earlySessionUsage } from "./session-tokens.ts"
import { Evidence } from "./session-evidence.ts"
import { claudeProjectDir } from "../launch/resume.ts"

const from = Date.parse("2026-11-06T01:00:00Z")
const at = (minutes: number) => new Date(from + minutes * 60000).toISOString()
const dispatch = "ctx_one"
const instruction = `You are working inside Orca, a multi-agent IDE. You are a dispatched worker.
Your coordinator receives mail you send with no recipient.
Your task ID is: task_test
/Applications/Orca.app/Contents/Resources/bin/orca orchestration send --from term_abc --type escalation --task-id task_test --dispatch-id ${dispatch}`
let home: string
let w: { worktree: string; from: number; until: number }
let saved: NodeJS.ProcessEnv
let project: string
let day: string

beforeEach(() => {
  saved = process.env
  home = realpathSync(mkdtempSync(join(tmpdir(), "early-session-")))
  process.env = {
    ...saved,
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    ORCA_CODEX_ACCOUNTS: join(home, "accounts"),
    ORCA_CLAUDE_PROFILES: join(home, "profiles"),
  }
  w = { worktree: join(home, "worktree"), from, until: Date.parse(at(60)) }
  mkdirSync(w.worktree)
  project = claudeProjectDir(join(home, ".claude"), w.worktree)
  day = join(home, ".codex", "sessions", "2026", "11", "06")
})
afterEach(() => {
  process.env = saved
  rmSync(home, { recursive: true, force: true })
})

function write(file: string, rows: unknown[]) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
  return file
}

const start = (content = instruction, sessionId = "s") => ({ type: "user", cwd: w.worktree, sessionId, timestamp: at(1), message: { content } })

const assistant = (id: string, n: number, stop_reason: string | null = "end_turn") => ({
  type: "assistant",
  timestamp: at(n),
  message: { id, model: id, stop_reason, usage: { input_tokens: n, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
})

const claude = () => earlySessionUsage("claude", w, dispatch)
const codex = () => earlySessionUsage("codex", w, dispatch)

test("Claude는 배정된 상위 세션과 그 하위 응답만 세고 구간 경계는 첫 스트리밍 시각을 쓴다", () => {
  const root = write(join(project, "s.jsonl"), [start(), assistant("main", 2, null), assistant("main", 4)])
  write(join(project, "s", "subagents", "agent-child.jsonl"), [assistant("child", 5)])
  write(join(project, "other.jsonl"), [start("인용\n" + instruction, "other"), assistant("other", 6)])
  const result = claude()
  assert.deepEqual(result?.tokens, { input: 9, output: 2, cache_read: 0, cache_write: 0 })
  assert.deepEqual(result.models, ["main"])
  assert.equal(result.model_tokens?.child.input, 5)
  appendFileSync(root, "{")
  assert.equal(result.tokensUntil(Date.parse(at(3)))?.input, 4)
  assert.equal(claude(), null)
})

test("Claude는 같은 배정의 여러 세션이나 같은 응답 ID를 가진 하위 기록을 보류한다", () => {
  write(join(project, "s.jsonl"), [start(), assistant("main", 2)])
  const second = write(join(project, "t.jsonl"), [start(instruction, "t"), assistant("second", 3)])
  assert.equal(claude(), null)
  write(second, [start("다른 작업", "t"), assistant("second", 3)])
  const child = write(join(project, "s", "subagents", "agent-child.jsonl"), [assistant("main", 4)])
  assert.equal(claude(), null)
  write(child, [assistant("child", 5)])
  appendFileSync(child, "{")
  assert.equal(claude(), null)
})

test("Claude는 인용문이나 다른 배정, 작업 폴더 불일치, 마지막 턴 미완료를 증거로 쓰지 않는다", () => {
  for (const rows of [
    [start("인용\n" + instruction), assistant("main", 2)],
    [start(instruction + "2\n" + instruction), assistant("main", 2)],
    [{ ...start(), cwd: home }, assistant("main", 2)],
    [start(), assistant("main", 2, null)],
    [start(), assistant("main", 2), start("후속")],
    [start(), assistant("main", 2), start(instruction, "s"), assistant("next", 3)],
    [start(), assistant("main", 61)],
  ]) {
    write(join(project, "s.jsonl"), rows)
    assert.equal(claude(), null)
  }
})

const event = (type: string, n: number, extra = {}) => ({ type: "event_msg", timestamp: at(n), payload: { type, ...extra } })

const total = (n: number, input_tokens: number, cached_input_tokens: number | undefined = 1) =>
  event("token_count", n, { info: { total_token_usage: { input_tokens, cached_input_tokens, output_tokens: n } } })

const rollout = (id: string, parent?: string, prompt = instruction) => [
  { type: "session_meta", payload: { id, cwd: w.worktree, timestamp: at(1), source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : "cli" } },
  event("user_message", 1, { message: prompt }),
  { type: "turn_context", payload: { model: id } },
  total(2, 5),
  total(3, 8),
  event("task_complete", 4),
]

test("Codex는 상위 스레드를 따라 하위 사용량을 연결하고 같은 파일의 별칭과 다른 배정을 제외한다", () => {
  const main = write(join(day, "rollout-main.jsonl"), rollout("main"))
  symlinkSync(main, join(day, "rollout-alias.jsonl"))
  write(join(day, "rollout-child.jsonl"), rollout("child", "main"))
  write(join(day, "rollout-other.jsonl"), rollout("other", undefined, "인용\n" + instruction))
  write(join(day, "rollout-other-child.jsonl"), rollout("otherChild", "other"))
  const result = codex()
  assert.deepEqual(result?.tokens, { input: 14, output: 6, cache_read: 2, cache_write: 0 })
  assert.deepEqual(result.models, ["main"])
  assert.equal(result.model_tokens?.child.input, 7)
  assert.equal(result.tokensUntil(Date.parse(at(3)))?.input, 8)
})

test("Codex는 마지막 턴이나 필수 누적값이 없거나 하위 세션의 연결을 확인하지 못하면 보류한다", () => {
  write(join(day, "rollout-main.jsonl"), rollout("main"))
  for (const rows of [
    rollout("child", "missing"),
    rollout("child", "main").slice(0, -1),
    [...rollout("child", "main"), event("task_started", 6)],
    [...rollout("child", "main"), event("agent_message", 6), event("task_complete", 7)],
    [...rollout("child", "main").slice(0, -2), event("token_count", 3, { info: { total_token_usage: { input_tokens: 2, output_tokens: 3 } } }), event("task_complete", 4)],
    rollout("main"),
    rollout("second"),
  ]) {
    write(join(day, "rollout-child.jsonl"), rows)
    assert.equal(codex(), null)
  }
})

test("목록을 열 수 없거나 읽던 파일과 목록이 바뀌면 앞서 얻은 값도 버린다", () => {
  const file = write(join(project, "s.jsonl"), [start(), assistant("main", 2)])
  const files = new Evidence()
  files.rows(file)
  appendFileSync(file, "\n")
  assert.throws(() => files.verify())
  const dirs = new Evidence()
  dirs.names(project)
  write(join(project, "s", "subagents"), [])
  assert.throws(() => dirs.verify())
  assert.equal(claude(), null)
  assert.equal(earlySessionUsage("grok", w, dispatch), null)
})

test("머지 뒤 종료 대화는 마지막 응답까지 확인하고 머지 전의 완결된 턴만 센다", () => {
  const end = { ...start("종료"), timestamp: at(61) }
  const rows = [start(), assistant("main", 2), end, assistant("post", 62)]
  const file = write(join(project, "s.jsonl"), rows)
  assert.equal(claude()?.tokens.input, 2)
  write(file, rows.slice(0, -1))
  assert.equal(claude(), null)
  write(file, [start(), assistant("main", 2), { ...end, timestamp: at(59) }, assistant("post", 62)])
  assert.equal(claude(), null)
  const after = [...rollout("main"), event("task_started", 61), event("user_message", 61, { message: "종료" }), total(62, 50), event("task_complete", 63)]
  const main = write(join(day, "rollout-main.jsonl"), after)
  assert.equal(codex()?.tokens.input, 7)
  write(main, after.slice(0, -1))
  assert.equal(codex(), null)
  write(main, [...rollout("main"), event("task_started", 59), total(62, 50), event("task_complete", 63)])
  assert.equal(codex(), null)
})

test("하위 세션을 띄운 기록이 있는데 그 파일이 없으면 남은 상위 응답만으로 확정하지 않는다", () => {
  write(join(project, "s.jsonl"), [start(), { type: "user", timestamp: at(2), toolUseResult: { agentId: "missing" } }, assistant("main", 3)])
  assert.equal(claude(), null)
  write(join(day, "rollout-main.jsonl"), [...rollout("main"), event("collab_agent_spawn_end", 5, { new_thread_id: "missing" })])
  assert.equal(codex(), null)
})
