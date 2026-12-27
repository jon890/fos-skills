// 코디네이터가 아직 답하지 않은 질문을 Orca 에서 읽고, 알릴 줄과 알린 기록을 정한다. delivery 를 소비하지 않는다.
// 사용처: watch-questions.ts(Monitor 의 이벤트 소스), orch-loop.ts(상주 루프의 틱), orch-doctor.ts(snapshot, ageSeconds).
// lib/coordinator/decisions.ts 와 handlers/decision-pending.ts 는 questionLocations 로 질문 위치를 표시한다.
//
// 이 Run 의 질문(question, escalation)을 읽고, 그다음 질문을 보낸 쪽마다 받은 답을 읽는다. 전역 inbox 는 읽지 않는다.
// 전역 기록은 수십 MB 까지 커져 조회가 느려지고 출력 한도에 닿는다.
// 루프가 이번 틱의 worker 행과 worker_done 을 주면 끝나거나 해제된 dispatch 의 질문은 답변 메일함을 읽기 전에 뺀다.
// Task 가 있는 후보가 남으면 task-list --run 으로 종료 상태를 확인해 끝난 Task 의 질문도 뺀다. 조회 실패는 stderr 에 알리고 질문을 남긴다.
// PR 이 열려 있어도 끝난 dispatch 에는 답을 전달할 수 없다. 후속 dispatch 의 질문은 별도 id 로 계속 확인한다.
//
// 조회 범위: Orca 는 check 의 기록과 --peek 을 100건까지 낸다. 그 한도에 닿으면 stderr 에 조회 범위를 알린다.
// 그 Run 에서는 조회마다 나오는 안내라 stdout 으로 내지 않는다(watch-questions 가 Monitor 를 깨우지 않게).
// Orca 가 worker 대신 보낸 턴만 끝낸 멈춤 보고(core/stop-reports.ts 의 quiet)는 escalation 이어도 질문으로 세지 않는다.
// 한도에 걸린 dispatch: orch 가 한도로 기록한 dispatch(lib/worker/worker-limited.ts 의 limitedDispatches)의 Orca 멈춤 보고도 질문으로 세지 않는다.
//     권한 요청(core/questions.ts 의 approvalOf)은 예외다. 한도로 멈췄다는 보고가 아니라 답을 기다리는 요청이라 한도 기록이 있어도 미답변으로 남긴다.
//     기록은 limit-clear 나 24시간 만료로 풀린다. 그 dispatch 의 사용 한도 경보가 알린 resetsAt 가운데 가장 늦은 시각이 지나도 다시 센다.
//     경보에 답하면 답이 worker 를 깨우고, 한도에 다시 걸린 worker 가 새 경보를 내 같은 답이 되풀이됐다(2026-12-01, 한 dispatch 에서 23건).
//     뺀 경보는 snapshot 의 limited 로 내고, 상주 루프가 로그에 LIMIT-SKIP 으로 한 번 남긴다.
// 답 판정: 질문의 스레드에 worker 쪽으로 간 메시지(받는 쪽이 있고 Run 이 아닌 것)가 있으면 답한 것이다(docs/features/board/board-decision-box/spec.md 의 「결정 필요 수를 세는 기준」).
// 코디네이터 Run 이 보낸 Orca 자동 안내 세 본문은 예외다. 본문은 core/questions.ts 가 갖는다.
// 아래 「닫은 질문」 에 적힌 질문도 미답변에서 뺀다.
// 권한 요청 escalation 은 approve, deny 로 답해 스레드 답이 없다. 같은 approvalId 의 결과 status 가 있으면 뺀다(core/questions.ts 의 settledApprovals).
// 안내 세 본문 외에는 보낸 쪽이 Run 인지 코디네이터 터미널인지는 보지 않는다. Orca 터미널에서는 `--from run:<run>` 이 거부돼 답의 보낸 쪽이 term_* 다.
// 질문을 ack 했는지는 보지 않는다. worker 의 후속 메시지는 Run 으로 가서 답이 아니다.
// 답은 질문을 보낸 쪽과 그 질문의 dispatch(`dispatch:<id>`)의 inbox 에서 각각 200건까지 읽는다.
// 코디네이터 터미널의 답은 `dispatch:<id>` 로 가서 보낸 터미널의 inbox 에 나오지 않는다.
// 한도에 닿으면 가장 오래된 메시지가 질문보다 이른지 본다. 그래도 답을 확인할 수 없을 때만 해당 메일함을 한 번 더 읽는다.
// 끝까지 모르는 질문은 unverified 에 남겨 한 번 알린다. 답을 기다리는 worker 로 보호하지만 미답변 재알림은 보내지 않는다.
//
// 알린 기록(poll 의 state, 보통 <orch 작업 폴더>/state/questions-seen.json)의 형식은 questions-seen.schema.ts 가 정한다.
//
// 질문 터미널이 사라진 질문: 보낸 터미널이 Orca 터미널 목록에 없거나 끝났으면 알림 줄 끝에 닫는 명령을 안내한다(core/questions.ts 의 senderGone).
// 목록은 이 맥의 터미널이 보낸 질문을 알릴 때만 한 번 읽는다(liveTerminalHandles). 읽지 못하면 안내를 붙이지 않는다.
//
// 질문이나 첫 답변 조회가 실패하면 Error 를 던진다. 부르는 쪽이 조회 실패로 다룬다.

import { withFileLock } from "../../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject, objectOr } from "../../core/json.ts"
import { isDecisionAck, isUserDecision } from "../../core/decisions.ts"
import {
  approvalOf,
  closedNotice,
  closeHint,
  isDeliveryNotice,
  isQuestionCandidate,
  isRemoteQuestion,
  settledApprovals,
  unanswered,
  ageSeconds,
  brief,
  dispatchOf,
  EXPIRED_MARK,
  isExpired,
} from "../../core/questions.ts"
import { limitResetsAt, stopDispatch, stopReason } from "../../core/stop-reports.ts"
import { limitedDispatches } from "../worker/worker-limited.ts"
import type { Message, Notice } from "../../core/questions.ts"
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { context, isReport, readyOf, REPORT_TYPES } from "../spec/completion.ts"
import { envMs } from "../env.ts"
import { fire } from "./events.ts"
import { parseSharedClosed, type SharedClosed } from "./questions-closed-shared.schema.ts"
import { parseQuestionsClosed, type QuestionsClosed } from "./questions-closed.schema.ts"
import { parseDismissed, type DismissedQuestions } from "./questions-dismissed.schema.ts"
import { parseQuestionsSeen, parseSeenAt } from "./questions-seen.schema.ts"
import { github, jsonResult } from "../github/port.ts"
import { defaultBase, mainCheckout } from "../git.ts"
import { orcaJson } from "../orca.ts"
import { readLaunch } from "../launch/launched.ts"
import type { Launch } from "../launch/launched-workers.schema.ts"
import { machineDir } from "../machine/machine.ts"
import { jsonOf, saveText, savedText, type StateFile } from "../fs.ts"
import { pyJson, pyStr as text, shQuote } from "../py.ts"
import { workerRows, worktreePaths } from "../worker/workers.ts"
import { recipientOf, senderOf, threadOf } from "../../core/message-fields.ts"

export const HISTORY_LIMIT = 100
export const REPLY_LIMIT = 200
// Orca 1.4.323 에서 최신순으로 반환한다. 같은 메일함에서 500건 요청은 286건을 45~59ms 에 읽어 재조회 상한으로 잡았다.
const EXTENDED_REPLY_LIMIT = 500

function orca(args: string[]): Record<string, unknown> {
  const got = orcaJson<unknown>(["orchestration", ...args], { timeoutMs: envMs("ORCH_QUESTIONS_TIMEOUT_SEC", 30) })
  if (!got.ok) throw new Error(got.error)
  if (typeof got.data !== "object" || got.data === null || Array.isArray(got.data)) throw new Error("Orca result 가 객체가 아니다")
  return got.data as Record<string, unknown>
}

function messages(data: Record<string, unknown>): Message[] {
  const rows = data.messages
  if (!Array.isArray(rows) || !rows.every((m) => typeof m === "object" && m !== null && !Array.isArray(m))) {
    throw new Error("질문 기록을 읽지 못했다")
  }
  return rows as Message[]
}

// cache 는 호출자가 틱마다 새로 만들고 Run 별 성공·실패 결과를 함께 보관한다. 넘기지 않으면 매 호출이 새로 읽는다.
// task-list 는 필드 선택 옵션이 없어 --brief 로 spec 과 result 를 줄이고 id/status 만 보관한다.
export type TaskStates = ReadonlyMap<string, string>

function readTaskStates(run: string, cache?: Map<string, TaskStates | null>): TaskStates | null {
  if (cache?.has(run)) return cache.get(run) ?? null
  try {
    const tasks = orca(["task-list", "--run", run, "--brief"]).tasks
    if (!Array.isArray(tasks) || tasks.some((task) => typeof task !== "object" || task === null || Array.isArray(task) || typeof task.id !== "string" || typeof task.status !== "string")) {
      throw new Error("Task 종료 상태를 읽지 못했다")
    }
    const states: TaskStates = new Map(tasks.map((task) => [task.id, task.status]))
    cache?.set(run, states)
    return states
  } catch (e) {
    cache?.set(run, null)
    process.stderr.write(`Task 종료 상태를 확인하지 못해 질문을 남긴다: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ")}\n`)
    return null
  }
}

// 권한 요청의 결과 status 를 읽는다. 조회가 실패하면 stderr 에 알리고 빈 목록이다. 요청을 잃는 것보다 되풀이 알림이 낫다.
// status 는 최근 100건까지만 나와 그보다 오래된 결과는 찾지 못하고 그 요청은 계속 알린다.
function readStatuses(run: string): Message[] {
  try {
    return messages(orca(["check", "--run", run, "--all", "--types", "status"])).filter((m) => m.run_id === run)
  } catch (e) {
    process.stderr.write(`권한 요청 결과를 확인하지 못해 요청을 남긴다: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ")}\n`)
    return []
  }
}

// run 이 없으면 run-current 의 Run 이다. { run, pending } 을 낸다.
// 읽기 전용 훅은 refreshClosed: false 로 닫힌 질문 캐시의 조회 시각을 그대로 둔다.
// now 는 epoch 밀리초다. 없으면 지금이다.
export type QuestionLookup = { rows?: ReturnType<typeof workerRows>; done?: Message[]; tasks?: Map<string, TaskStates | null>; refreshClosed?: boolean; now?: number }

// 머리 주석의 「한도에 걸린 dispatch」 로 뺀 경보. until 은 한도가 풀리는 epoch 밀리초이고, 모르면 null(limit-clear 전까지)이다
export type LimitedAlert = { id: string; dispatch: string; until: number | null }

// 한도 기록을 읽지 못하면 경보를 빼지 않는다. 질문을 잃는 것보다 되풀이 알림이 낫다
function limitedAlerts(run: string, messages: Message[], now: number): (m: Message) => LimitedAlert | null {
  let limited: Set<string>
  try {
    limited = limitedDispatches(run, now)
  } catch (e) {
    process.stderr.write(`한도 기록을 읽지 못해 한도 경보를 질문으로 센다: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ")}\n`)
    return () => null
  }
  if (limited.size === 0) return () => null
  const resets = new Map<string, number>()
  for (const m of messages) {
    const at = limitResetsAt(m)
    const dispatch = stopDispatch(m)
    if (at !== null && dispatch) resets.set(dispatch, Math.max(resets.get(dispatch) ?? at, at))
  }
  return (m) => {
    if (stopReason(m) === null || approvalOf(m)) return null
    const dispatch = stopDispatch(m) || dispatchOf(m)
    if (!dispatch || !limited.has(dispatch)) return null
    const until = resets.get(dispatch) ?? null
    return until !== null && now >= until ? null : { id: String(m.id), dispatch, until }
  }
}

// 질문마다 답이 올 수 있는 handle 은 보낸 쪽과 그 질문의 dispatch 다
function replyHandles(message: Message): string[] {
  const sender = senderOf(message)
  if (!sender) throw new Error("질문 발신자가 없다")
  const dispatch = dispatchOf(message)
  return [...new Set([sender, ...(dispatch ? [`dispatch:${dispatch}`] : [])])]
}

export function unverifiedNotice(message: Message): string {
  const commands = replyHandles(message).map((handle) => `orca orchestration inbox --terminal ${shQuote(handle)} --limit 2000 --full --json`)
  return `${String(message.id)} 답변 기록을 끝까지 확인하지 못했다. 이미 답했을 수 있다. 아래 명령으로 같은 thread_id 의 답변을 찾는다.\n${commands.join("\n")}`
}

export function snapshot(run?: string | null, lookup: QuestionLookup = {}): { run: string; pending: Message[]; unverified: Message[]; acknowledged: Set<string>; limited: LimitedAlert[] } {
  if (!run) {
    const current = (orca(["run-current"]).run ?? {}) as Record<string, unknown>
    run = typeof current.id === "string" ? current.id : ""
  }
  if (!run) throw new Error("현재 Run 이 없다. --run 으로 지정한다")
  const history = messages(orca(["check", "--run", run, "--all", "--types", "question,escalation"]))
  const unread = messages(orca(["check", "--run", run, "--peek", "--types", "question,escalation"]))
  if (history.length >= HISTORY_LIMIT || unread.length >= HISTORY_LIMIT) {
    process.stderr.write("질문 조회 범위: 최근 질문 100건과 읽지 않은 질문 최대 100건; 더 오래된 미답변은 빠질 수 있다\n")
  }
  // 같은 id 는 뒤의 것(읽지 않은 질문)으로 덮되 처음 나온 자리를 지킨다
  const candidates = new Map<unknown, Message>()
  const dismissed = readDismissed()
  const refreshClosed = lookup.refreshClosed ?? true
  const ended = new Set(
    (lookup.rows?.ok ? lookup.rows.rows : [])
      .filter(
        (row) =>
          SETTLED.has(String(row.dispatchStatus)) ||
          row.dispatchStatus === "released" ||
          row.dispatchStatus === "dispatch_inactive" ||
          row.terminalState === "released" ||
          objectOr(row.resource).ownershipState === "released" ||
          objectOr(row.resource).releaseState === "released",
      )
      .map((row) => String(row.dispatchId)),
  )
  for (const message of lookup.done ?? []) {
    if (message.type === "worker_done" && (message.run_id ?? message.runId) === run && dispatchOf(message)) ended.add(String(dispatchOf(message)))
  }
  const limitedOf = limitedAlerts(run, [...history, ...unread], lookup.now ?? Date.now())
  const limited = new Map<string, LimitedAlert>()
  for (const m of [...history, ...unread]) {
    const skipped = m.run_id === run && recipientOf(m) === `run:${run}` ? limitedOf(m) : null
    if (skipped) {
      limited.set(skipped.id, skipped)
      continue
    }
    // 턴만 끝낸 멈춤 보고(core/stop-reports.ts 의 quiet)는 답할 질문이 아니다. 답이 없어 600초마다 재알림되던 소음이었다
    if (
      m.id &&
      !Object.hasOwn(dismissed, String(m.id)) &&
      m.run_id === run &&
      isQuestionCandidate(m) &&
      recipientOf(m) === `run:${run}` &&
      !ended.has(String(dispatchOf(m))) &&
      !sharedClosedReason(run, String(m.id), refreshClosed)
    )
      candidates.set(m.id, m)
  }
  // 끝났거나 해제된 dispatch 의 전달 실패 알림(core/questions.ts 의 isDeliveryNotice)은 답할 질문이 아니다.
  // 그런 알림이 남을 때만 worker 목록을 한 번 읽는다. 읽지 못하면 알림을 남긴다
  if ([...candidates.values()].some(isDeliveryNotice)) {
    lookup.rows ??= workerRows(run)
    const rows = lookup.rows.ok ? lookup.rows.rows : []
    for (const [id, message] of candidates) if (closedNotice(message, rows)) candidates.delete(id)
  }
  // Task 종료가 dispatch 상태보다 먼저 반영될 수 있다. 남은 질문에 Task 가 있을 때만 Run 의 목록을 한 번 읽는다.
  if ([...candidates.values()].some((m) => context(m)[0])) {
    const tasks = readTaskStates(run, lookup.tasks)
    const endedTasks = new Set([...(tasks ?? [])].filter(([, status]) => SETTLED.has(status)).map(([id]) => id))
    for (const [id, message] of candidates) {
      const task = context(message)[0]
      if (task && endedTasks.has(String(task))) candidates.delete(id)
    }
  }
  // 권한 요청은 결과가 별도 status 로 온다(core/questions.ts 의 settledApprovals). 열린 요청이 남을 때만 Run 의 status 를 한 번 읽는다
  const approvals = [...candidates].filter(([, m]) => approvalOf(m))
  if (approvals.length > 0) {
    const settled = settledApprovals(approvals.map(([, m]) => m))
    if (approvals.some(([, m]) => !settled.has(approvalOf(m)!.id))) {
      for (const id of settledApprovals(readStatuses(run))) settled.add(id)
    }
    for (const [id, m] of approvals) if (settled.has(approvalOf(m)!.id)) candidates.delete(id)
  }
  // 아래 「닫은 질문」 은 답할 수 없거나 이미 답이 있어 미답변으로 세지 않는다
  const acknowledged = new Set<string>()
  const answers = new Map<unknown, Message>()
  const oldestAtLimit = new Map<string, number>()
  const readReplies = (handle: string, limit: number) => {
    const rows = messages(orca(["inbox", "--terminal", handle, "--limit", String(limit)]))
    if (rows.length >= limit) oldestAtLimit.set(handle, Date.parse(String(rows.at(-1)?.created_at ?? "")))
    else oldestAtLimit.delete(handle)
    for (const m of rows) {
      const thread = threadOf(m)
      const question = candidates.get(thread)
      if (!question) continue
      if (isUserDecision(question) && m.run_id === run && m.id !== thread && recipientOf(m) && recipientOf(m) !== `run:${run}` && isDecisionAck(m.body)) {
        acknowledged.add(thread)
      } else {
        answers.set(m.id, m)
      }
    }
  }
  const unresolved = () => withoutDismissed(unanswered([...candidates.values(), ...answers.values()], run), dismissed).filter((m) => !sharedClosedReason(run, String(m.id), refreshClosed))
  const incompleteHandles = (m: Message) => {
    const askedAt = Date.parse(String(m.created_at ?? ""))
    return replyHandles(m).filter((handle) => {
      const oldest = oldestAtLimit.get(handle)
      return oldest !== undefined && !(oldest < askedAt)
    })
  }

  for (const handle of new Set([...candidates.values()].flatMap(replyHandles))) readReplies(handle, REPLY_LIMIT)
  let remaining = unresolved()
  const retry = new Set(remaining.flatMap(incompleteHandles))
  for (const handle of retry) {
    try {
      readReplies(handle, EXTENDED_REPLY_LIMIT)
    } catch {
      // 재조회가 실패하면 첫 조회의 답과 범위를 그대로 쓴다
    }
  }
  if (retry.size > 0) remaining = unresolved()
  const pending: Message[] = []
  const unverified: Message[] = []
  for (const m of remaining) {
    if (incompleteHandles(m).length > 0) unverified.push(m)
    else pending.push(m)
  }
  return { run, pending, unverified, acknowledged, limited: [...limited.values()] }
}

// 살아 있는(끝나지 않은) Orca 터미널 핸들. 목록을 읽지 못하거나 잘렸으면 null 이다
export function liveTerminalHandles(): Set<string> | null {
  const got = orcaJson<{ terminals?: Record<string, unknown>[]; truncated?: boolean }>(["terminal", "list", "--limit", "10000"])
  if (!got.ok || !Array.isArray(got.data?.terminals) || got.data.truncated) return null
  return new Set(got.data.terminals.filter((row) => typeof row?.handle === "string" && row.connected !== false && row.status !== "exited").map((row) => String(row.handle)))
}

// 이 맥의 터미널이 보낸 질문이 있을 때만 터미널 목록을 읽는다
export function liveSendersFor(messages: Message[]): Set<string> | null {
  return messages.some((m) => senderOf(m).startsWith("term_") && !isRemoteQuestion(m)) ? liveTerminalHandles() : null
}

// now 는 epoch 초다. 알릴 줄을 정하고 알린 시각을 state 에 적는다.
// 처음 보는 미답변 질문은 QUESTION, 알린 뒤 remindAfter 초가 지나도 답이 없는 질문은 REMINDER 줄이다.
// 본문의 `만료:` 줄(worker-ask --expires-at) 시각이 지난 질문은 줄의 질문 앞에 「[만료됨]」 을 붙인다. 답해도 그 값은 쓸 수 없다.
// pending 은 알릴지와 무관한 미답변 질문 전부다. 상주 루프가 질문을 기다리는 worker 를 멈춘 것으로 보지 않는 데 쓴다.
export function poll(
  run: string | null,
  state: StateFile,
  now: number,
  remindAfter: number,
  lookup: QuestionLookup = {},
  sendUnverified?: (notice: string) => boolean,
): ReturnType<typeof snapshot> & { notices: Notice[]; unverifiedNotices: string[] } {
  const found = snapshot(run, { now: now * 1000, ...lookup })
  const seen = parseQuestionsSeen(JSON.parse(savedText(state) ?? "{}"), found.run, state)
  const notified = (seen[found.run] ??= {})
  const key = (m: Message): [string, string] => [String(m.created_at ?? ""), String(m.id)]
  const ordered = [...found.pending].sort((a, b) => {
    const [x, y] = [key(a), key(b)]
    return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0
  })
  const notices: Notice[] = []
  const unverifiedNotices: string[] = []
  for (const message of found.unverified) {
    // 답이 없다고 확인한 뒤에는 QUESTION 을 처음 보낼 수 있게 별도 키를 쓴다
    const key = `unverified:${String(message.id)}`
    if (parseSeenAt(notified[key], state) !== null) continue
    const notice = unverifiedNotice(message)
    unverifiedNotices.push(notice)
    if (!sendUnverified || sendUnverified(notice)) notified[key] = now
  }
  let live: Set<string> | null | undefined
  for (const message of ordered) {
    const id = String(message.id)
    const previous = parseSeenAt(notified[id], state)
    if (previous !== null && now - previous < remindAfter) continue
    const reminder = previous !== null
    if (live === undefined && senderOf(message).startsWith("term_") && !isRemoteQuestion(message)) live = liveTerminalHandles()
    notices.push({
      line: `${reminder ? "REMINDER" : "QUESTION"} ${id} ${text(message.type)} from=${text(senderOf(message))}: ${isExpired(message, now) ? `${EXPIRED_MARK} ` : ""}${brief(message.body)}${closeHint(message, live ?? null)}`,
      message,
      reminder,
    })
    notified[id] = now
  }
  saveText(state, `${pyJson(seen)}\n`)
  return { ...found, notices, unverifiedNotices }
}

// 알릴 줄 하나에 worker-question 이벤트를 낸다(lib/coordinator/events.ts 머리 주석의 「이벤트별 필드」).
// worker.task, worker.dispatch 는 질문 메시지에서, worker.terminal 은 보낸 쪽이다.
// command 는 stderr 줄의 접두로 쓰는 부른 명령 이름이다(watch-questions, orch-loop).
export async function notifyQuestion(notice: Notice, repo: string, run: string | null, command: string): Promise<void> {
  const { message } = notice
  const [task, dispatch] = context(message)
  const root = mainCheckout(repo)
  try {
    await fire(
      "worker-question",
      {
        worker: { task, dispatch, terminal: senderOf(message) || null, worktree: null, spec: null },
        message: { id: message.id ?? null, type: message.type ?? null, subject: message.subject ?? null, body: message.body ?? null },
        reminder: notice.reminder,
        age_sec: Math.trunc(ageSeconds(message, Date.now() / 1000)),
      },
      { repo: root, base: defaultBase(root) ?? "", run },
    )
  } catch (e) {
    // 질문 줄은 이미 냈다. 이벤트 실행기의 오류(설정 파일 오류 포함)로 감시를 멈추면 다음 질문을 알리지 못한다
    process.stderr.write(`${command}: worker-question 을 내지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
  }
}

// 닫힌 질문 ------------------------------------------------------------------
// 끝난 dispatch 가 남긴 질문은 답할 곳이 없다. Orca 는 닫힌 dispatch 에 보낸 답을 전하지 않는다.
// 그 dispatch 가 끝났고(SETTLED) 같은 Task 의 dispatch 가 알린 PR(status 의 `준비됨 #<PR>, head <SHA>`)이 모두 머지되거나 닫혔으면 닫힌 질문이다.
// PR 은 부른 쪽 저장소에서 `gh pr view` 로 읽고, 준비 상태의 head 가 그 PR 의 커밋에 있을 때만 그 PR 로 본다.
// 다른 저장소에서 번호만 같은 PR 을 닫힌 것으로 읽지 않으려는 것이다.
// 준비 상태를 읽지 못했으면 닫지 않는다. 읽었는데 없으면 그 dispatch 의 워크트리에 해당하는 git 브랜치의 PR 을 조회한다. Task 가 달라도 브랜치가 같고 PR 이 모두 끝났으면 닫는다.
// git 목록에 워크트리가 없으면 띄우기 기록의 branch 를 쓴다. 브랜치 없는 옛 기록은 끝난 dispatch 의 워크트리 경로가 기록과 같고 ENOENT 일 때 닫는다.
// 어느 경로에서도 종료 근거가 확인되지 않으면 재알림을 계속한다.
// 준비 상태는 그 Run 의 status 를 100건까지 읽는다. 그보다 오래된 준비 상태는 찾지 못해 재알림이 남는다.
//
// 닫힌 기록(보통 <orch 작업 폴더>/state/questions-closed.json)의 형식은 questions-closed.schema.ts 가 정한다.
// 종료 근거는 머신 폴더 questions-closed/ 에 질문별로 공유한다(형식은 questions-closed-shared.schema.ts). snapshot 이 다른 저장소에서도 미답변에서 뺀다.
// 저장소의 옛 기록은 읽을 때 공유 기록으로 옮긴다. 미답변 목록에서 빠진 옛 기록은 지운다.

export const SETTLED = new Set(["completed", "failed", "abandoned", "canceled", "cancelled"])
const CLOSED_PR = new Set(["MERGED", "CLOSED"])

// 틱 안에서 Run 마다 한 번만 읽는 worker 행과 status 메시지
export type ClosedLookup = { rows?: ReturnType<typeof workerRows>; reports?: Message[] | null; branches?: Map<string, string>; launches?: Map<string, Launch | null> }

// 닫힌 질문이면 판정 근거, 아니면 null 이다
export function closedReason(message: Message, run: string, repo: string, lookup: ClosedLookup): string | null {
  const dispatch = dispatchOf(message)
  if (!dispatch) return null
  lookup.rows ??= workerRows(run)
  if (!lookup.rows.ok) return null
  const row = lookup.rows.rows.find((r) => r.dispatchId === dispatch)
  const status = String(row?.dispatchStatus ?? "")
  if (!SETTLED.has(status)) return null
  if (lookup.reports === undefined) {
    try {
      lookup.reports = messages(orca(["check", "--run", run, "--all", "--types", [...REPORT_TYPES].join(",")]))
    } catch {
      lookup.reports = null
    }
  }
  // 읽지 못한 것은 「보고가 없다」 가 아니다. 브랜치 조회로 넘어가면 다시 맡은 dispatch 의 열린 PR 을 놓치고 닫는다
  if (lookup.reports === null) return null
  const task = context(message)[0] || row?.taskId
  const heads = new Map<number, string>()
  for (const report of lookup.reports) {
    const [reportTask, reportDispatch] = context(report)
    const sameWork = reportDispatch === dispatch || (task && reportTask === task && reportDispatch)
    const ready = isReport(report) && sameWork ? readyOf(report) : null
    if (ready) heads.set(ready.pr, ready.head)
  }
  if (heads.size === 0) {
    // Task 를 새로 만든 재시작도 있다. worker 의 worktreeId 와 git 의 브랜치 관계를 대조한다.
    const resource = row?.resource as { worktreeId?: unknown } | undefined
    const id = typeof resource?.worktreeId === "string" ? resource.worktreeId : ""
    const at = id.indexOf("::")
    let worktree = at >= 0 && id.slice(at + 2) ? resolve(id.slice(at + 2)) : ""
    lookup.branches ??= worktreePaths(repo)
    let branch = worktree ? [...lookup.branches].find(([, directory]) => resolve(directory) === worktree)?.[0] : undefined
    if (!branch) {
      lookup.launches ??= new Map()
      if (!lookup.launches.has(dispatch)) lookup.launches.set(dispatch, readLaunch(repo, dispatch))
      const launch = lookup.launches.get(dispatch)
      if (!worktree && launch?.worktree) worktree = resolve(launch.worktree)
      const recorded = launch && resolve(launch.worktree) === worktree && (!launch.run || launch.run === run)
      if (recorded) branch = launch.branch || undefined
      // 브랜치를 저장하지 않던 옛 기록의 복구다. 끝난 dispatch 의 기록과 같은 경로가 실제로 사라진 경우에 한한다.
      if (!branch && recorded) {
        try {
          statSync(worktree)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return `dispatch ${dispatch} ${status}, recorded worktree removed ${worktree}`
        }
      }
    }
    if (!branch) return null
    const got = jsonResult<{ number: number; state: string; headRefName: string }[]>(
      github().pulls.list({ state: "all", head: branch, fields: "number,state,headRefName", limit: 100, order: ["state", "head", "json", "limit"] }, { cwd: repo }),
    )
    if (!got.ok || !Array.isArray(got.data) || got.data.length === 0 || got.data.length >= 100) return null
    if (!got.data.every((pr) => pr.headRefName === branch && CLOSED_PR.has(pr.state))) return null
    return `dispatch ${dispatch} ${status}, branch ${branch}, PR ${got.data.map((pr) => `#${pr.number} ${pr.state}`).join(", ")}`
  }
  const states: string[] = []
  for (const [pr, head] of heads) {
    const got = jsonResult<{ state?: unknown; headRefOid?: unknown; commits?: { oid?: unknown }[] }>(github().pulls.viewJson(String(pr), "state,headRefOid,commits", { cwd: repo }))
    if (!got.ok) return null
    const state = String(got.data.state ?? "")
    const ours = String(got.data.headRefOid ?? "").toLowerCase() === head || (got.data.commits ?? []).some((c) => String(c.oid ?? "").toLowerCase() === head)
    if (!CLOSED_PR.has(state) || !ours) return null
    states.push(`#${pr} ${state}`)
  }
  return `dispatch ${dispatch} ${status}, PR ${states.join(", ")}`
}

// 질문별 파일로 써서 다른 저장소 루프의 동시 쓰기가 다른 질문의 종료 근거를 덮지 않게 한다.
function sharedClosedFile(run: string, id: string): string {
  const key = createHash("sha256")
    .update(JSON.stringify([run, id]))
    .digest("hex")
  return join(machineDir(), "questions-closed", `${key}.json`)
}

export function sharedClosedReason(run: string, id: string, refresh = false): string | null {
  try {
    const file = sharedClosedFile(run, id)
    const data = parseSharedClosed(JSON.parse(readFileSync(file, "utf8")))
    if (data === null || data.run !== run || data.id !== id) return null
    if (refresh) {
      try {
        const now = new Date()
        utimesSync(file, now, now)
      } catch {
        // 조회한 근거는 유효하다. 갱신 실패 때문에 그 질문을 다시 알리지 않는다.
      }
    }
    return data.reason
  } catch {
    return null
  }
}

// 마지막 조회나 저장 뒤 30일이 지난 캐시만 회수한다. 계속 관측되는 질문은 snapshot 이 시각을 갱신한다.
export function pruneSharedClosed(now = Date.now()): void {
  const directory = join(machineDir(), "questions-closed")
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return
    throw e
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(json|tmp)$/.test(entry.name)) continue
    const file = join(directory, entry.name)
    try {
      if (now - statSync(file).mtimeMs > 30 * 24 * 60 * 60 * 1000) rmSync(file, { force: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
  }
}

export function shareClosedQuestion(run: string, id: string, reason: string): void {
  const file = sharedClosedFile(run, id)
  mkdirSync(dirname(file), { recursive: true })
  const closed: SharedClosed = { run, id, reason }
  writeFileAtomic(file, `${JSON.stringify(closed)}\n`)
}

// 닫힌 기록을 읽는다. 없거나 형식이 다르면 빈 기록이다. 잘못 지워져도 다시 판정할 뿐이다
export function readClosed(file: StateFile): QuestionsClosed {
  return parseQuestionsClosed(jsonOf(file))
}

export function writeClosed(file: StateFile, closed: QuestionsClosed): void {
  saveText(file, `${JSON.stringify(closed)}\n`)
}

// 닫은 질문 ------------------------------------------------------------------
// 답할 수 없거나 이미 답이 있는 질문이다. send-to-worker 가 reply 를 dispatch_inactive(끝난 dispatch)나
// answer_conflict(Orca 에 다른 답이 이미 있다)로 거절받으면 적는다. 그 질문은 아무리 다시 답해도 닫히지 않아,
// 루프를 다시 띄울 때마다 10월 질문 28건이 재알림됐다(2026-11-03).
// 기록은 머신 폴더(lib/machine/machine.ts)의 questions-dismissed.json 이고 형식은 questions-dismissed.schema.ts 가 정의한다.
// 루프와 doctor 가 미답변 질문에서 뺀다. 루프는 이 파일을 쓰지 않는다(위 닫힌 기록은 루프가 틱마다 다시 쓴다).

export function dismissedFile(): string {
  return join(machineDir(), "questions-dismissed.json")
}

export function readDismissed(): DismissedQuestions {
  try {
    return parseDismissed(JSON.parse(readFileSync(dismissedFile(), "utf8")))
  } catch {
    return {}
  }
}

// 기록에 더하려고 읽는다. 파일이 없을 때만 빈 기록이다. 읽지 못했거나 깨졌는데 빈 기록에서 시작하면 앞 기록을 모두 덮으므로 오류를 던진다
function dismissedToUpdate(file: string): DismissedQuestions {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!isObject(value)) throw new Error("JSON 객체가 아니다")
    return parseDismissed(value)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw new Error(`닫은 질문 기록을 읽지 못해 적지 않았다(${file}): ${(e as Error).message}`, { cause: e })
  }
}

// 적지 못하면 던진다. 부르는 쪽은 닫았다고 답하지 않는다
export function dismissQuestion(id: string, reason: string): void {
  const file = dismissedFile()
  mkdirSync(dirname(file), { recursive: true })
  // 저장소마다 도는 명령이 함께 쓰는 머신 파일이다. 잠금 안에서 다시 읽어 다른 질문의 기록을 덮지 않는다
  withFileLock(file, () => {
    const all: DismissedQuestions = { ...dismissedToUpdate(file), [id]: reason }
    writeFileAtomic(file, `${JSON.stringify(all)}\n`)
  })
}

// 닫은 질문을 뺀 미답변 질문
export function withoutDismissed(pending: Message[], dismissed = readDismissed()): Message[] {
  return pending.filter((m) => !Object.hasOwn(dismissed, String(m.id)))
}

export { KINDS, unanswered, ageSeconds, brief, questionLocations, dispatchOf } from "../../core/questions.ts"
export type { Message, Notice } from "../../core/questions.ts"
