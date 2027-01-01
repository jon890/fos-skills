import type { LookupGap } from "../../../../../modules/work-board/view/index.ts"
import { existsSync } from "node:fs"
import { isAbsolute } from "node:path"
import { worktreeOf } from "../../core/movement.ts"
import { ownWorktree } from "../../lib/worker/worktree-scope.ts"
import { readBoardQuestions } from "../../lib/board-queries/board-questions.ts"
import { readBoardWorkers } from "../../lib/board-queries/board-worker-list.ts"
import { observedWorkers, workerRowsFor } from "../../../../../modules/work-board/workers.ts"
import { answeringDispatches } from "../../../../../modules/work-board/activity.ts"
import type { Item } from "../../../../../modules/work-board/store.ts"
import { userDecision } from "../../../../../modules/work-board/attention.ts"
import { run } from "../../lib/proc.ts"
import { Denied } from "./plan.ts"

export type Target = { root: string; runs: readonly string[] }
export type Active = Awaited<ReturnType<typeof readBoardWorkers>>[number]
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

export async function activity(target: Target, options: { questions: true } | { openApprovals: readonly { id: string; run: string }[] | null; includeQuestions?: boolean }) {
  const gaps: LookupGap[] = []
  const active: Active[] = []
  const pending: Question[] = []
  const answering = new Set<string>()
  let limited = false
  let partial = false,
    success = false
  const readCommand = async (args: string[]) => {
    // 창의 check는 호출 터미널이 필요하다. 서버에서는 해당 실행의 수신함과
    // 최근 이력 밖의 미답변 질문을 읽고 답변 대조는 readBoardQuestions에 맡긴다.
    const command =
      args[2] === "check"
        ? ["orca", "orchestration", "inbox", "--terminal", "run:" + args[args.indexOf("--run") + 1], "--limit", "100", ...(args.includes("--peek") ? ["--pending-questions"] : []), "--full", "--json"]
        : args
    const result = run(command, { cwd: target.root, timeoutMs: 10000 })
    if (result.code !== 0) {
      failed(result.stderr)
      failed(result.stdout)
      throw new Error("조회 실패")
    }
    return result.stdout
  }
  for (const id of new Set(target.runs)) {
    let stage: LookupGap["cause"] = "workers"
    try {
      const workers: Active[] = await readBoardWorkers(
        id,
        readCommand,
        "includeQuestions" in options && options.includeQuestions
          ? (row) => {
              stage = "membership"
              const dir = worktreeOf(row)
              return !!dir && isAbsolute(dir) && existsSync(dir) && ownWorktree(target.root, row)
            }
          : undefined,
      )
      success = true
      stage = "questions"
      if ("questions" in options) {
        active.push(...workers)
        const read = await readBoardQuestions(readCommand, id, workers, failed)
        partial ||= read.unverified > 0
        limited ||= read.limited
        pending.push(...read.questions.map((question) => ({ ...question, run: id })))
        continue
      }
      let confirmed = false
      if (workers.length && options.openApprovals) {
        try {
          const read = await readBoardQuestions(readCommand, id, workers, failed)
          if (options.includeQuestions) {
            pending.push(...read.questions.map((question) => ({ ...question, run: id })))
            limited ||= read.limited
            if (read.limited) gaps.push({ run: id, cause: "history", diagnosis: "limit" })
            if (read.unverified) gaps.push({ run: id, cause: "questions" })
          }
          for (const dispatch of answeringDispatches(id, read.questionDispatches, read.askingDispatches, options.openApprovals)) answering.add(dispatch)
          confirmed = !read.unverified && !read.limited
          partial ||= !confirmed
        } catch (error) {
          failed(error)
          gaps.push({ run: id, cause: "questions" })
          partial = true
        }
      }
      active.push(...observedWorkers(workers, confirmed))
    } catch (error) {
      failed(error)
      gaps.push({ run: id, cause: stage })
      partial = true
    }
  }
  if (!success && partial && !("includeQuestions" in options && options.includeQuestions)) throw new Error()
  return {
    gaps,
    active,
    pending,
    answering,
    limited,
    partial,
    show: display(
      target,
      active.flatMap((w) => [w.id ?? "", w.terminal, w.host ?? ""]),
    ),
  }
}

export function liveView(items: Item[], live: Awaited<ReturnType<typeof activity>>, hidden: (question: Question) => boolean, now: number, visible?: (question: Question) => void) {
  const { active, pending, show } = live
  const assigned = new Map<Active, string>()
  for (const item of items)
    for (const row of rows(item, active)) {
      if (row.status === "working" && row.live && (!row.dispatch || row.dispatch === row.live.id)) assigned.set(row.live, show(item.id))
    }
  const questions = pending.flatMap((q) => {
    const decision = userDecision(q.text, now)
    if (!decision || hidden(q)) return []
    const title = show(decision.title)
    const body = show(decision.body)
    if (title) visible?.(q)
    return title ? [{ title, body, kind: q.type === "escalation" ? ("blocker" as const) : ("decision" as const) }] : []
  })
  return {
    workers: active.map((w) => ({ name: show(w.worktree) || "담당자", status: show(w.state), itemId: assigned.get(w) })),
    questions,
  }
}
