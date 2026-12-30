import type { Span, Window } from "../../core/token-reader.ts"

export type { Span }

export function activeMinutes(groups: Span[][]): number | null {
  if (groups.some((g) => !g.length || g.some((span) => span[2] === "unknown"))) return null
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
  for (const [from, until, unknown] of spans) {
    if (!Number.isFinite(from) || !Number.isFinite(until)) continue
    const start = Math.max(from, w.from),
      end = Math.min(until, w.until)
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) w.activity.push(unknown ? [start, end, unknown] : [start, end])
  }
}

// 대기를 위한 도구나 명령은 실행 시간이 길어도 작업 시간에 넣지 않는다.
export function execution(name: string, command?: string): "wait" | "work" | "unknown" {
  if (/^(?:AskUserQuestion|Sleep|Wait|TaskOutput|Agent|Task|wait_agent|request_user_input|get_command_or_subagent_output|CollabAgentToolCall)$/i.test(name)) return "wait"
  if (typeof command !== "string") return "work"
  // 인용한 메시지 안의 명령 예시는 제외하고 실제 실행할 각 명령의 첫 낱말부터 본다.
  const commands = command
    .replace(/'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\./g, " ARG ")
    .split(/[;&|\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const waits = commands.filter((c) => /^(?:\S*\/)?(?:sleep\s|orch\s+queue\s+gate\b.*\s--wait(?:\s|$)|gh\s+(?:pr\s+checks\b.*\s--watch(?:\s|$)|run\s+watch\b)|orch\s+worker\s+ask\b)/.test(c))
  return !waits.length ? "work" : waits.length === commands.length ? "wait" : "unknown"
}

export function claudeActivity(text: string): Span[] {
  const uncertain = new Set<string>()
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
    if (row.type === "call-started" && row.toolUseId) {
      const kind = execution(row.name, row.input?.command)
      if (kind !== "wait") starts.set(row.toolUseId, at)
      if (kind === "unknown") uncertain.add(row.toolUseId)
    }
    if (row.type === "assistant" && starts.has(row.requestRef)) spans.push([starts.get(row.requestRef)!, at])
    if (row.type === "user" && Array.isArray(row.message?.content))
      for (const block of row.message.content)
        if (block?.type === "tool_result" && starts.has(block.tool_use_id)) spans.push([starts.get(block.tool_use_id)!, at, uncertain.has(block.tool_use_id) ? "unknown" : undefined])
  }
  return spans
}
