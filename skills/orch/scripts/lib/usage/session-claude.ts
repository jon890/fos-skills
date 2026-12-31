import { basename, dirname, join } from "node:path"
import { realpathSync } from "node:fs"
import type { Window } from "../../core/token-reader.ts"
import { claudeProjectDir } from "../launch/resume.ts"
import { claudeProjectName } from "./tokens-claude.ts"
import { assignment, count, inWindow, turnClock, requireEvidence, sameWorktree, type Evidence, type Row, type TimedTurn } from "./session-evidence.ts"

function dispatchOf(row: Row) {
  const content = row.message?.content
  return assignment(Array.isArray(content) ? content[0]?.text : content)
}

function readTurns(rows: Row[], w: Window, sub: boolean, seen: Set<string>): TimedTurn[] {
  const responses = new Map<string, TimedTurn>()
  let finished = false
  let previous: string | null = null
  let prompted = false
  const tick = turnClock(w)
  for (const row of rows) {
    if (row.type === "user") {
      tick(row.timestamp)
      finished = false
      previous = null
      if (!sub && prompted) requireEvidence(!dispatchOf(row))
      prompted = true
    }
    if (row.type !== "assistant") continue
    const { id, model, usage, stop_reason } = row.message
    requireEvidence(typeof id === "string" && id && (id === previous || !seen.has(id)))
    seen.add(id)
    previous = id
    finished = stop_reason === "end_turn" || stop_reason === "stop_sequence"
    const at = tick(row.timestamp, finished)
    responses.set(id, {
      at: responses.get(id)?.at ?? at,
      model: typeof model === "string" && model !== "<synthetic>" ? model : null,
      sub,
      tokens: { input: count(usage.input_tokens), output: count(usage.output_tokens), cache_read: count(usage.cache_read_input_tokens), cache_write: count(usage.cache_creation_input_tokens) },
    })
  }
  requireEvidence(finished)
  return [...responses.values()]
}

export function claudeTurns(files: Evidence, w: Window, dispatch: string) {
  const roots = new Set<string>()
  for (const home of files.homes("claude")) {
    for (const dir of new Set([claudeProjectDir(home, w.worktree), join(home, "projects", claudeProjectName(w.worktree))])) {
      for (const name of files.names(dir)) if (name.endsWith(".jsonl")) roots.add(realpathSync(join(dir, name)))
    }
  }
  let result: TimedTurn[] | null = null
  for (const file of roots) {
    const rows = files.rows(file)
    const first = rows.find((row) => row.type === "user" || row.type === "assistant")
    if (!first || first.type !== "user" || dispatchOf(first) !== dispatch || !sameWorktree(w, first.cwd)) continue
    inWindow(w, first.timestamp)
    const id = basename(file, ".jsonl")
    requireEvidence(!result && first.sessionId === id && id && id !== "." && id !== "..")
    requireEvidence(rows.every((row) => row.sessionId === undefined || row.sessionId === id))
    const seen = new Set<string>()
    result = readTurns(rows, w, false, seen)
    const subdir = join(dirname(file), id, "subagents")
    const children = new Set(
      files
        .names(subdir)
        .filter((name) => name.startsWith("agent-") && name.endsWith(".jsonl"))
        .map((name) => realpathSync(join(subdir, name))),
    )
    // 도구 결과가 가리키는 하위 세션이 통째로 빠진 경우도 일부 합산이다.
    const childIds = new Set([...children].map((child) => basename(child, ".jsonl").slice("agent-".length)))
    for (const row of rows) if (row.toolUseResult?.agentId) requireEvidence(childIds.has(row.toolUseResult.agentId))
    for (const child of children) {
      const sub = files.rows(child)
      requireEvidence(sub.every((row) => row.sessionId === undefined || row.sessionId === id))
      result.push(...readTurns(sub, w, true, seen))
    }
  }
  return result
}
