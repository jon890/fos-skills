import { existsSync } from "node:fs"
import { worktreeOf } from "../../core/movement.ts"
import { ownWorktree } from "../worker/worktree-scope.ts"
import type { Question, Reply, Submission } from "../../../../../modules/work-board/selection.ts"
import { decisionEntries, hash } from "../../core/decisions.ts"
import { payloadOf } from "../../core/message-fields.ts"
import { approvalOf } from "../../core/questions.ts"
import { runCoordinators, terminalFacts } from "../coordinator/main-coordinator.ts"
import { validNumber } from "../coordinator/panel-replies.schema.ts"
import { deliverReply, originOf, replyHistory } from "../coordinator/panel-replies.ts"
import { snapshot, type TaskStates } from "../coordinator/questions.ts"
import { LIVE_DISPATCH, workerRows } from "../worker/workers.ts"
import type { runtimeRepos } from "./runtime-repos.ts"
import { runtimeSource } from "./runtime-source.ts"

type Ref = Pick<Submission, "key" | "version">

function sender(run: string) {
  const runs = runCoordinators(10000)
  const terminals = terminalFacts(10000)
  if (typeof runs === "string" || typeof terminals === "string") throw new Error("반장을 확인할 수 없습니다")
  const handle = runs.get(run)
  const fact = handle && terminals.get(handle)
  return fact && fact.agent && fact.connected ? handle : undefined
}

// 패널에는 실행과 터미널 이름을 내보내지 않는다. 같은 실행에서 반장이 교체돼도 예전 버튼은 무효다.
export function questions(root: string, run: string) {
  const handle = sender(run)
  if (!handle) return []
  const rows = workerRows(run)
  if (!rows.ok) throw new Error(rows.error)
  const tasks = new Map<string, TaskStates | null>()
  const { pending } = snapshot(run, { rows, tasks, refreshClosed: false })
  if (tasks.get(run) === null) throw new Error("작업 종료 여부를 확인할 수 없습니다")
  // 여러 저장소에 등록된 실행이라도 질문은 작업자의 주 저장소 한 곳에서만 잠그고 보낸다.
  const active = rows.rows.filter((row) => {
    const worktree = worktreeOf(row)
    return LIVE_DISPATCH.has(String(row.dispatchStatus)) && worktree && existsSync(worktree) && ownWorktree(root, row)
  })
  return decisionEntries(pending, [], active).flatMap(({ question }) => {
    if (!question || typeof question.id !== "string" || question.id.includes("\0")) return []
    const message = pending.find((m) => m.id === question.id)
    if (!message || approvalOf(message) || payloadOf(message).source === "board-approval") return []
    const version = Number.parseInt(hash([handle, question.dispatch, question.text]).slice(0, 13), 16)
    const card: Question = { kind: "question", origin: originOf(root, run), id: question.id, version }
    return [{ card, text: question.text, handle }]
  })
}

export function runtimeReplies(repos: ReturnType<typeof runtimeRepos>, inspect: () => ReturnType<typeof runtimeSource> = runtimeSource) {
  function list(ref: Ref) {
    return repos.query(ref, async ({ root, runs }) => runs.flatMap((run) => questions(root, run).map(({ card, text }) => ({ card, text }))))
  }

  function history(ref: Ref) {
    return repos.query(ref, async ({ root }) => replyHistory(root))
  }

  async function send(value: Reply) {
    const invalid = { ok: false, kind: "invalid" } as const
    if (!value || Object.keys(value).length !== 6 || !value.card || Object.keys(value.card).length !== 4) return invalid
    const { key, version, id, attempt, body } = value
    const { kind, origin, id: question, version: revision } = value.card
    if (
      typeof key !== "string" ||
      typeof version !== "string" ||
      typeof body !== "string" ||
      !body.trim() ||
      body.includes("\0") ||
      !validNumber(id) ||
      !validNumber(attempt) ||
      kind !== "question" ||
      typeof origin !== "string" ||
      typeof question !== "string" ||
      !question ||
      question.includes("\0") ||
      !Number.isSafeInteger(revision)
    )
      return invalid
    const card = { kind, origin, id: question, version: revision }
    const found = await repos.resolve({ key, version })
    if (!found.ok) return found
    const { root, runs, scope } = found.target
    const run = runs.find((r) => originOf(root, r) === origin)
    if (!run) return { ok: false, kind: "closed" } as const
    try {
      return deliverReply(root, run, { key, version, id, attempt, body, card }, () => {
        const match = questions(root, run).find((q) => q.card.id === question && q.card.version === revision)
        if (!match) return false
        const latest = inspect()
        const target = latest.ok && latest.repos.find((row) => row.root === root)
        return !!target && JSON.stringify(target.access) === scope && target.runs.includes(run) && sender(run) === match.handle
      })
    } catch {
      return { ok: false, kind: "unavailable" } as const
    }
  }
  return { list, history, send }
}
