import { queryQuestions, queryWorkers, workerRowsFor } from "../../../../../extensions/work-board/hooks/register.js"
import type { Item } from "../../../../../modules/work-board/store.ts"
import { run } from "../../lib/proc.ts"
import { Denied } from "./plan.ts"

export type Target = { root: string; runs: readonly string[] }
export type Active = { id: string; worktree: string; terminal: string; state: string; host?: string }
type Question = { id: string; type: string; text: string; dispatch: string }
type WorkerRow = { worktree: string; status: string; role: string; pr?: number; at?: string; endedAt?: string; live: Active | null; dispatch?: string }

export function rows(item: Item, workers: Active[]): WorkerRow[] {
  return workerRowsFor(item, workers)
}

export function display(target: Target, extra: string[] = []) {
  const hidden = [target.root, ...target.runs, ...extra].filter(Boolean).sort((a, b) => b.length - a.length)
  return (value: unknown) => {
    let text = typeof value === "string" ? value : ""
    for (const id of hidden) text = text.replaceAll(id, "…")
    return text.replace(/\b(?:term|run|ctx|task|msg|dispatch|host)_[\w-]+/gi, "…").replace(/(?<![\w가-힣])(?:[A-Za-z]:[\\/]|~?\/)[^\s,)]*/g, "…")
  }
}

export function failed(error: unknown) {
  if (error instanceof Denied || /EACCES|EPERM|permission denied|access denied|forbidden|unauthorized|HTTP (401|403|404)/i.test(String(error))) throw new Denied()
}

export async function activity(target: Target, questions: boolean) {
  const active: Active[] = []
  const pending: Question[] = []
  let limited = false
  let partial = false,
    success = false
  const adapter = {
    session: { root: () => target.root },
    process: {
      run: (args: string[]) => {
        const result = run(args, { cwd: target.root, timeoutMs: 10000 })
        if (result.code !== 0) failed(result.stderr)
        return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
      },
    },
  }
  for (const id of new Set(target.runs)) {
    try {
      const workers: Active[] = await queryWorkers(adapter, id)
      active.push(...workers)
      success = true
      if (questions) {
        const result = await queryQuestions(adapter, id, workers)
        partial ||= result.unverified > 0
        limited ||= result.limited
        pending.push(...result.questions)
      }
    } catch (error) {
      failed(error)
      partial = true
    }
  }
  if (!success && partial) throw new Error()
  return {
    active,
    pending,
    limited,
    partial,
    show: display(
      target,
      active.flatMap((w) => [w.id, w.terminal, w.host ?? ""]),
    ),
  }
}

export function liveView(items: Item[], live: Awaited<ReturnType<typeof activity>>) {
  const { active, pending, show } = live
  const assigned = new Map<Active, string>()
  for (const item of items)
    for (const row of rows(item, active)) {
      if (row.status === "working" && row.live && (!row.dispatch || row.dispatch === row.live.id)) assigned.set(row.live, show(item.id))
    }
  return {
    workers: active.map((w) => ({ name: show(w.worktree) || "담당자", status: show(w.state), itemId: assigned.get(w) })),
    questions: pending.map((q) => ({
      title: show(active.find((w) => w.id === q.dispatch || w.terminal === q.dispatch)?.worktree) || (q.type === "question" ? "질문" : "도움 요청"),
      body: show(q.text),
    })),
  }
}
