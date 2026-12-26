// 카드를 올린 Run의 코디네이터가 거절을 확인하고 확인된 범위만 마무리한다.
import { declineClosesItem, find, hasHandledDecline, itemFingerprint, uniqueStep, type BoardOp } from "../../../../../modules/work-board/ops.ts"
import { readBoardOrEmpty } from "../../../../../modules/work-board/store.ts"
import { isDeclined, isPending, KEEP_DAYS, latest, type Approval } from "../../core/approvals.ts"
import { callerRun, readRebindRun } from "../coordinator/main-guard.ts"
import { readApprovals, readDeclineSignal, signalWorkers, updateApprovals } from "./approvals.ts"
import { boardPath, writeBoard } from "./board-file.ts"

const RETAIN_MS = KEEP_DAYS * 86_400_000

export class DeclineUsageError extends Error {}

type DeclineRequest = {
  id: string
  version: number
  messageId: string
  finish: boolean
  stepText?: string
  fingerprint?: string
  closeItem: boolean
}

function validateEntry(entry: Approval | null, version: number, run: string, now: Date) {
  if (!isDeclined(entry) || entry.version !== version || entry.run !== run) {
    throw new Error("이 Run의 현재 거절 기록과 일치하지 않아요")
  }
  if (now.getTime() - Date.parse(entry.closedAt) > RETAIN_MS) throw new Error("거절 기록의 보관 기간이 지났어요")
  return entry
}

function connectionOf(file: string | null, entry: Approval) {
  if (!file || !entry.item) return null
  const item = find(readBoardOrEmpty(file), entry.item)
  if (!item) return null
  const step = uniqueStep(item, entry.step)
  return { itemFingerprint: itemFingerprint(item), itemDone: item.status === "done", stepText: step?.text ?? null, stepDone: step?.done ?? null }
}

export async function checkDecline(repo: string, request: DeclineRequest) {
  const terminal = process.env.ORCA_TERMINAL_HANDLE
  if (!terminal) throw new Error("호출한 Orca 터미널을 확인하지 못했어요")
  const caller = callerRun()
  if (caller.kind !== "caller" || !caller.run) throw new Error("호출한 Run을 확인하지 못했어요")
  const run = caller.run
  const entry = validateEntry(latest(readApprovals(repo), request.id), request.version, run, new Date())
  const owner = readRebindRun(run, 15_000)
  if (owner.kind !== "exists" || owner.coordinator !== terminal) throw new Error("카드를 올린 Run의 코디네이터 창에서 확인하세요")
  const message = readDeclineSignal(entry, request.messageId)
  if (!message) throw new Error("일치하는 거절 메시지를 코디네이터 메일함에서 확인하지 못했어요")
  const handles = [terminal, message.sender, entry.press.terminal ?? "", entry.terminal ?? ""]
  const workers = await signalWorkers(handles)
  if (!workers.ok) throw new Error("worker 터미널인지 확인하지 못했어요")
  if (handles.some((handle) => workers.workerHandles.has(handle))) throw new Error("worker 터미널이 보낸 거절은 처리할 수 없어요")

  const board = entry.item ? boardPath(repo) : null
  const currentEntry = (current: Approval | null, now: Date) => {
    const checked = validateEntry(current, entry.version, run, now)
    if (checked.press.nonce !== entry.press.nonce || checked.press.terminal !== entry.press.terminal || checked.terminal !== entry.terminal) {
      throw new Error("거절 기록이 바뀌었어요. 다시 확인하세요")
    }
    return checked
  }
  const result = (current: Approval) => ({
    id: current.id,
    version: current.version,
    item: current.item,
    step: current.step,
    title: current.title,
    then: current.then,
    links: current.links,
    handled: Boolean(current.declineHandledAt),
    connection: connectionOf(board, current),
  })
  if (!request.finish) return result(currentEntry(latest(readApprovals(repo), request.id), new Date()))

  return updateApprovals(repo, (file, now) => {
    const stored = latest(file, request.id)
    const current = currentEntry(stored, now)
    if (current.declineHandledAt) return { file, result: result(current) }
    if (request.closeItem || request.stepText !== undefined) {
      if (!board || !current.item || !request.fingerprint) throw new Error("보드 연결을 확인하지 못했어요. 게시 대기만 마무리할 수 있어요")
      if (request.stepText === undefined && current.step !== null) throw new DeclineUsageError("연결된 단계를 닫으려면 --step-text로 확인한 원문을 주세요")
      if (request.stepText !== undefined && current.step === null) throw new Error("이 카드에는 연결된 단계가 없어요")
      const op: Extract<BoardOp, { kind: "approval-decline" }> = {
        kind: "approval-decline",
        id: current.item,
        approvalId: current.id,
        version: current.version,
        closedAt: current.closedAt,
        itemFingerprint: request.fingerprint,
        step: current.step,
        stepText: request.stepText ?? null,
        closeItem: request.closeItem,
        retainMs: RETAIN_MS,
      }
      // 승인했지만 쓰지 않은 카드와 고치기로 한 카드도 남은 일이다. 같은 id 로 다시 올리면 옛 버전이 그 상태로 남으므로 최신 버전만 본다
      const otherOpen = file.entries.some((card) => card.item === current.item && isPending(card) && latest(file, card.id) === card)
      const applied = writeBoard(board, (snapshot) => {
        const item = find(snapshot, op.id)
        if (item && !hasHandledDecline(item, op, now) && otherOpen && declineClosesItem(item, op)) {
          return { refuse: { kind: "condition", message: "이 요청에 열린 승인 대기가 있어요. 요청을 열어 두세요" } }
        }
        return [op]
      }).result
      if (!applied.ok) throw new Error(applied.refusal.message)
    }
    const handled = { ...current, declineHandledAt: now.toISOString() }
    return { file: { ...file, entries: file.entries.map((card) => (card === stored ? handled : card)) }, result: result(handled) }
  })
}
