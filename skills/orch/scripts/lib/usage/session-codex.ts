import { join } from "node:path"
import { realpathSync } from "node:fs"
import type { Window } from "../../core/token-reader.ts"
import { codexCounts, codexTokenDelta, ZERO_CODEX_COUNTS } from "./tokens-codex.ts"
import { assignment, count, inWindow, turnClock, metadata, requireEvidence, sameWorktree, type Evidence, type Row, type TimedTurn } from "./session-evidence.ts"

function rollouts(files: Evidence, w: Window) {
  const paths = new Set<string>()
  const day = 86400000
  // 로컬 날짜와 UTC 날짜가 다른 경우까지 포함한다.
  const last = Math.min(Date.now(), w.until)
  for (const home of files.homes("codex")) {
    for (let t = w.from - day; t < last + 2 * day; t += day) {
      const dir = join(home, "sessions", new Date(t).toISOString().slice(0, 10).replaceAll("-", "/"))
      for (const name of files.names(dir)) if (name.startsWith("rollout-") && name.endsWith(".jsonl")) paths.add(realpathSync(join(dir, name)))
    }
  }
  return paths
}

function readTurns(rows: Row[], w: Window, sub: boolean) {
  const turns: TimedTurn[] = []
  let model: string | null = null
  let previous = ZERO_CODEX_COUNTS
  let finished = false
  let counted = false
  let prompted = false
  const tick = turnClock(w)
  for (const row of rows.slice(1)) {
    const p = row.payload
    requireEvidence(row.type !== "session_meta")
    if (row.type === "turn_context") {
      if (row.timestamp !== undefined) tick(row.timestamp)
      model = typeof p.model === "string" ? p.model : null
      finished = false
      counted = false
    }
    if (row.type === "response_item") {
      tick(row.timestamp)
      finished = false
      counted = false
    }
    if (row.type !== "event_msg") continue
    if (p.type === "user_message") {
      if (prompted && !sub) requireEvidence(!assignment(p.message))
      prompted = true
    }
    if (["task_started", "user_message", "agent_message", "turn_aborted"].includes(p.type)) {
      tick(row.timestamp)
      finished = false
      counted = false
    }
    if (p.type === "task_complete") {
      requireEvidence(counted)
      tick(row.timestamp, true)
      finished = true
    }
    if (p.type !== "token_count") continue
    requireEvidence(sub || prompted)
    // 첫 한도 알림에는 누적값이 없다. 사용량이 나오기 전에는 완료로 보지 않는다.
    if (p.info === null && !turns.length) continue
    const total = p.info.total_token_usage
    requireEvidence(count(total.input_tokens) >= count(total.cached_input_tokens))
    count(total.output_tokens)
    const current = codexCounts(total)
    turns.push({ at: tick(row.timestamp), model, sub, tokens: codexTokenDelta(previous, current) })
    previous = current
    finished = false
    counted = true
  }
  requireEvidence(finished)
  return turns
}

export function codexTurns(files: Evidence, w: Window, dispatch: string) {
  const sessions = new Map<string, { parent: string | null; rows: Row[] }>()
  let root: string | null = null
  for (const file of rollouts(files, w)) {
    const meta = metadata(file)
    if (!sameWorktree(w, meta.payload.cwd)) continue
    const start = Date.parse(meta.payload.timestamp ?? meta.timestamp)
    requireEvidence(Number.isFinite(start))
    if (start < w.from || start >= w.until) continue
    const rows = files.rows(file)
    requireEvidence(JSON.stringify(meta) === JSON.stringify(rows[0]))
    const { id, source } = meta.payload
    requireEvidence(typeof id === "string" && id && !sessions.has(id))
    const parent = source?.subagent?.thread_spawn?.parent_thread_id
    if (typeof source === "object") requireEvidence(typeof parent === "string" && parent)
    else {
      requireEvidence(typeof source === "string" && source)
      const first = rows.find((row) => row.type === "event_msg" && row.payload?.type === "user_message")
      if (assignment(first?.payload.message) === dispatch) {
        requireEvidence(!root)
        inWindow(w, first?.timestamp)
        root = id
      }
    }
    sessions.set(id, { parent: parent ?? null, rows })
  }
  if (!root) return null
  const turns: TimedTurn[] = []
  for (const [id, session] of sessions) {
    let ancestor = id
    const visited = new Set<string>()
    while (ancestor !== root) {
      requireEvidence(!visited.has(ancestor))
      visited.add(ancestor)
      const current = sessions.get(ancestor)
      requireEvidence(current)
      if (!current.parent) break
      ancestor = current.parent
    }
    if (ancestor !== root) continue
    for (const row of session.rows) {
      const p = row.payload
      if (row.type === "event_msg" && p.type === "collab_agent_spawn_end" && p.new_thread_id) requireEvidence(sessions.get(p.new_thread_id)?.parent === id)
    }
    turns.push(...readTurns(session.rows, w, id !== root))
  }
  return turns
}
