import { queryQuestions, queryWorkers, workerRowsFor } from "../../../../../extensions/work-board/hooks/register.js"
import { answeringDispatches } from "../../../../../modules/work-board/activity.ts"
import type { Item } from "../../../../../modules/work-board/store.ts"
import { isUserDecision } from "../../core/decisions.ts"
import { isExpired } from "../../core/questions.ts"
import { run } from "../../lib/proc.ts"
import { Denied } from "./plan.ts"

export type Target = { root: string; runs: readonly string[] }
export type Active = Awaited<ReturnType<typeof queryWorkers>>[number]
type Question = { id: string; type: string; text: string; dispatch: string; run: string }
type WorkerRow = {
  worktree: string
  status: string
  role: string
  pr?: number
  at?: string
  endedAt?: string
  live: Active | null
  dispatch?: string
  legacy?: boolean
}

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

export async function activity(target: Target, options: { questions: true } | { openApprovals: readonly { id: string; run: string }[] | null }) {
  const active: Active[] = []
  const pending: Question[] = []
  const answering = new Set<string>()
  let limited = false
  let partial = false,
    success = false
  const adapter = {
    session: { root: () => target.root },
    process: {
      run: (args: string[]) => {
        // 창의 check는 호출 터미널이 필요하다. 서버에서는 해당 실행의 수신함과
        // 최근 이력 밖의 미답변 질문을 읽고 답변 대조는 queryQuestions에 맡긴다.
        const command =
          args[2] === "check"
            ? [
                "orca",
                "orchestration",
                "inbox",
                "--terminal",
                "run:" + args[args.indexOf("--run") + 1],
                "--limit",
                "100",
                ...(args.includes("--peek") ? ["--pending-questions"] : []),
                "--full",
                "--json",
              ]
            : args
        const result = run(command, { cwd: target.root, timeoutMs: 10000 })
        if (result.code !== 0) failed(result.stderr)
        return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
      },
    },
  }
  for (const id of new Set(target.runs)) {
    try {
      const workers: Active[] = await queryWorkers(adapter, id)
      success = true
      if ("questions" in options) {
        active.push(...workers)
        const read = await queryQuestions(adapter, id, workers)
        partial ||= read.unverified > 0
        limited ||= read.limited
        pending.push(...read.questions.map((question) => ({ ...question, run: id })))
        continue
      }
      let confirmed = false
      if (workers.length && options.openApprovals) {
        try {
          const read = await queryQuestions(adapter, id, workers)
          for (const dispatch of answeringDispatches(id, read.questionDispatches, read.askingDispatches, options.openApprovals)) answering.add(dispatch)
          confirmed = !read.unverified && !read.limited
          partial ||= !confirmed
        } catch (error) {
          failed(error)
          partial = true
        }
      }
      active.push(...workers.map((w) => (w.activity === "working" && (!confirmed || !w.host || !w.terminal) ? { ...w, activity: undefined } : w)))
    } catch (error) {
      failed(error)
      partial = true
    }
  }
  if (!success && partial) throw new Error()
  return {
    active,
    pending,
    answering,
    limited,
    partial,
    show: display(
      target,
      active.flatMap((w) => [w.id, w.terminal, w.host ?? ""]),
    ),
  }
}

export function liveView(items: Item[], live: Awaited<ReturnType<typeof activity>>, hidden: (question: Question) => boolean) {
  const { active, pending, show } = live
  const assigned = new Map<Active, string>()
  for (const item of items)
    for (const row of rows(item, active)) {
      if (row.status === "working" && row.live && (!row.dispatch || row.dispatch === row.live.id)) assigned.set(row.live, show(item.id))
    }
  const now = Date.now() / 1000
  const questions = pending.flatMap((q) => {
    const message = { body: q.text }
    if (!isUserDecision(message) || isExpired(message, now) || hidden(q)) return []
    const text = q.text.trim().slice("결정:".length).trimStart()
    const [heading] = text.split(/\r?\n/, 1)
    const title = show(heading.trim())
    const body = show(text.slice(heading.length).trim())
    return title ? [{ title, body, kind: q.type === "escalation" ? ("blocker" as const) : ("decision" as const) }] : []
  })
  return {
    workers: active.map((w) => ({ name: show(w.worktree) || "담당자", status: show(w.state), itemId: assigned.get(w) })),
    questions,
  }
}
