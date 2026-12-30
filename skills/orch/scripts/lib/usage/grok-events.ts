import { join } from "node:path"
import type { SessionFileReader } from "./session-files.ts"
import { execution, type Span } from "./activity.ts"

export type Inference = { at: number; duration: number; input: number; cached: number; output: number }

function requests(text: string) {
  const sessions = new Map<string, Inference[]>()
  for (const line of text.split("\n")) {
    if (!line.includes("shell.turn.inference_done")) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row?.msg !== "shell.turn.inference_done" || !row.ctx) continue
    const c = row.ctx
    const list = sessions.get(row.sid) ?? []
    list.push({ at: Date.parse(row.ts), duration: c.model_elapsed_ms, input: c.prompt_tokens, cached: c.cached_prompt_tokens, output: c.completion_tokens })
    sessions.set(row.sid, list)
  }
  return sessions
}

export function grokRequests(home: string, read: SessionFileReader) {
  try {
    return read(join(home, "logs", "unified.jsonl"), requests)
  } catch {
    return new Map<string, Inference[]>()
  }
}

function waitingCommands(text: string) {
  const ids = new Map<string, "unknown" | "wait">()
  for (const line of text.split("\n")) {
    if (!line.includes("tool_call")) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const tool = row?.params?.update
    const kind = execution("", tool?.rawInput?.command)
    if (tool?.toolCallId && kind !== "work") ids.set(tool.toolCallId, kind)
  }
  return ids
}

function tools(text: string) {
  const spans: Array<{ id: string; span: Span }> = []
  for (const line of text.split("\n")) {
    if (!line.includes("tool_completed")) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row?.type !== "tool_completed" || execution(row.tool_name) === "wait" || !Number.isFinite(row.duration_ms)) continue
    const at = Date.parse(row.ts)
    spans.push({ id: row.tool_call_id, span: [at - row.duration_ms, at] })
  }
  return spans
}

export function grokActivity(dir: string, calls: Inference[], read: SessionFileReader): Span[] {
  const spans = calls.filter((c) => Number.isFinite(c.duration) && c.duration > 0).map(({ at, duration }): Span => [at - duration, at])
  let waits = new Map<string, "unknown" | "wait">()
  try {
    waits = read(join(dir, "updates.jsonl"), waitingCommands)
  } catch {
    /* 옛 세션에는 명령이 없다 */
  }
  try {
    for (const tool of read(join(dir, "events.jsonl"), tools)) {
      const kind = waits.get(tool.id)
      if (kind !== "wait") spans.push(kind === "unknown" ? [tool.span[0], tool.span[1], "unknown"] : tool.span)
    }
  } catch {
    /* 모델 기록만 남았다 */
  }
  return spans
}
