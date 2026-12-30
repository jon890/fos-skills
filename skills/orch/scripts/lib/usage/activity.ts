import type { Window } from "../../core/token-reader.ts"

export type Span = [number, number]

export function activeMinutes(groups: Span[][]): number | null {
  if (groups.some((g) => !g.length)) return null
  let last = -Infinity,
    total = 0
  for (const [start, end] of groups.flat().sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(last, start))
    last = Math.max(last, end)
  }
  return total ? total / 60000 : null
}

export function includeActivity(w: Window, spans: Span[]) {
  if (!w.activity) return
  for (const [from, until] of spans) {
    if (!Number.isFinite(from) || !Number.isFinite(until)) continue
    const start = Math.max(from, w.from),
      end = Math.min(until, w.until)
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) w.activity.push([start, end])
  }
}

// 대기를 위한 도구나 명령은 실행 시간이 길어도 작업 시간에 넣지 않는다.
export function waiting(name: string, command?: string) {
  return (
    /^(?:AskUserQuestion|Sleep|Wait|TaskOutput|Agent|Task|wait_agent|request_user_input|get_command_or_subagent_output|CollabAgentToolCall)$/i.test(name) ||
    /(?:^|[;&|\s])(?:sleep\s|orch\s+queue\s+gate\b.*--wait|gh\s+(?:pr checks\b.*--watch|run watch\b)|orch\s+worker\s+ask\b)/.test(command ?? "")
  )
}

export function claudeActivity(text: string): Span[] {
  const starts = new Map<string, number>(),
    spans: Span[] = []
  for (const line of text.split("\n")) {
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(row?.timestamp)
    if (!Number.isFinite(at)) continue
    if (row.type === "api-request" && row.id) starts.set(row.id, at)
    if (row.type === "call-started" && row.toolUseId && !waiting(row.name, row.input?.command)) starts.set(row.toolUseId, at)
    if (row.type === "assistant" && starts.has(row.requestRef)) spans.push([starts.get(row.requestRef)!, at])
    if (row.type === "user" && Array.isArray(row.message?.content))
      for (const block of row.message.content) if (block?.type === "tool_result" && starts.has(block.tool_use_id)) spans.push([starts.get(block.tool_use_id)!, at])
  }
  return spans
}
