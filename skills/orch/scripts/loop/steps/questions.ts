// 질문 확인(틱 1): Run 마다, Run id 가 있을 때만. lib/coordinator/questions.ts 의 poll(재알림 600초)을 부르고
//     알릴 줄마다 QUESTION 이나 REMINDER 줄을 로그에 쓴다. 기술 질문의 REMINDER 는 worker-question 이벤트를 내고, Run 메시지는 미답변 질문 묶음의 UNANSWERED 가 맡는다.
//     사용자 결정 재알림은 로그만 남기고 decision-pending 의 중복 억제를 따른다.
//     새 질문(QUESTION)은 루프가 별도 메시지로 보내지 않는다. Orca 가 원래 question 메시지로 코디네이터를 깨운다
//     답변 여부를 확인하지 못한 질문은 QUESTION-UNVERIFIED 로 한 번 알리고 정체 확인에서도 기다리는 worker 로 본다.
//     틱의 worker 목록과 완료 보고를 먼저 읽는다. 끝난 dispatch 의 질문은 답변 메일함 조회와 재알림에서 뺀다.
//     닫힌 질문(lib/coordinator/questions.ts 의 「닫힌 질문」)의 REMINDER 는 내지 않고, 처음 닫힌 것으로 판정한 틱에 `REMINDER-SKIP <id>: <근거>` 를 로그에 한 번 쓴다
//     한도 기록이 살아 있는 dispatch 의 Orca 멈춤 경보(lib/coordinator/questions.ts 의 「한도에 걸린 dispatch」)는 질문에서 빠지고,
//     루프 프로세스마다 경보 하나에 `LIMIT-SKIP <id> dispatch=<id> until=<시각 또는 limit-clear>` 를 로그에 한 번 쓰고, 시각을 알면 머신 한도 기록에 적어 그때까지 LIMIT-CHECK 를 미룬다
//     질문 조회가 consumer_fenced 로 거절되면 처음 실패한 틱에 LOOP-QUESTION-FENCED 를 보내고, 조회가 성공할 때까지 같은 알림을 되풀이하지 않는다.
//     미답변 질문을 보낸 worker(waiting)와 닫히지 않은 미답변 질문(pending)을 뒤 단계에 넘긴다. 질문을 읽지 못한 Run 은 waiting 이 null 이고 pending 이 없다.

import { recordLimitReset } from "../../lib/worker/worker-limited.ts"
import { senderOf } from "../../core/message-fields.ts"
import { orchWord } from "../../lib/commands.ts"
import { context as questionContext } from "../../lib/spec/completion.ts"
import { isUserDecision } from "../../lib/coordinator/decisions.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { shQuote } from "../../lib/py.ts"
import { closedReason, notifyQuestion, poll, pruneSharedClosed, readClosed, shareClosedQuestion, writeClosed } from "../../lib/coordinator/questions.ts"
import type { ClosedLookup, QuestionLookup } from "../../lib/coordinator/questions.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { completionMessages } from "../completion-watch.ts"
import { log, oneLine, rowsOf } from "./shared.ts"
import type { Waiting } from "./shared.ts"

export const REMIND_AFTER_SEC = 600

// 같은 경보를 틱마다 다시 적지 않는다
const limitSkipLogged = new Set<string>()

// 느린 틱(orch-loop.ts 머리 주석의 「느린 단계」)은 질문 확인을 돌지 않는다. 보드 동기화가 쓸 완료 보고만 Run 마다 읽는다. 읽지 못한 Run 은 빈 목록이다
export function loadCompletions(ctx: StepContext): void {
  for (const { run } of ctx.runs) {
    if (!run) continue
    try {
      ctx.completions.set(run, completionMessages(run))
    } catch (e) {
      log(`orch-loop: 느린 틱에서 완료 보고를 읽지 못했다: ${oneLine(e)}`)
    }
  }
}

function askers(pending: Record<string, unknown>[]): Waiting {
  const dispatches = new Set<string>()
  const terminals = new Set<string>()
  for (const message of pending) {
    const dispatch = questionContext(message)[1]
    if (dispatch) dispatches.add(String(dispatch))
    if (senderOf(message)) terminals.add(senderOf(message))
  }
  return { dispatches, terminals }
}

export async function checkQuestions(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { runs } = ctx
  const { report, errors } = reporter(ctx)
  // 1. 질문 확인. Run 마다. 미답변 질문을 보낸 worker 는 멈춤 확인이 idle 로 보지 않는다
  // 닫힌 질문(끝난 dispatch 의 질문이고 그 PR 이 머지되거나 닫혔다)은 재알림하지 않는다(lib/coordinator/questions.ts 의 「닫힌 질문」)
  const waiting = new Map<string, Waiting>()
  const pendingDecisions = new Map<string, ReturnType<typeof poll>["pending"]>()
  const acknowledged = new Map<string, Set<string>>()
  const closedFile = stateFile(ctx.repo, "questions-closed.json")
  const closed = readClosed(closedFile)
  const share = (run: string, id: string, reason: string) => {
    try {
      shareClosedQuestion(run, id, reason)
    } catch (e) {
      log(`orch-loop: 공유 닫힌 질문 기록을 쓰지 못했다: ${oneLine(e)}`)
    }
  }
  const tasks: QuestionLookup["tasks"] = new Map()
  let closedChanged = false
  for (const { run } of runs) {
    if (!run) {
      report("questions", null, { run })
      continue
    }
    let notices: ReturnType<typeof poll>["notices"] = []
    let unverified: ReturnType<typeof poll>["unverified"] = []
    const rows = rowsOf(run, ctx.lookup)
    try {
      for (const [id, reason] of Object.entries(closed[run] ?? {})) share(run, id, reason)
      let done: ReturnType<typeof completionMessages> = []
      try {
        done = completionMessages(run)
        ctx.completions.set(run, done)
      } catch (e) {
        // 완료 조회 실패로 질문 확인까지 멈추지 않는다. 완료 보고 단계가 자기 오류를 기록한다.
        log(`orch-loop: 질문에서 완료 보고를 읽지 못했다: ${oneLine(e)}`)
      }
      const polled = poll(run, stateFile(ctx.repo, "questions-seen.json"), Date.now() / 1000, REMIND_AFTER_SEC, { rows, done, tasks }, (notice) => {
        try {
          sendNotice("QUESTION-UNVERIFIED", null, notice, run, ctx.repo)
          log(`QUESTION-UNVERIFIED ${notice}`)
          return true
        } catch (e) {
          log(`orch-loop: 답변 여부를 확인하지 못했다는 알림을 보내지 못했다: ${oneLine(e)}`)
          return false
        }
      })
      notices = polled.notices
      unverified = polled.unverified
      for (const skipped of polled.limited) {
        if (skipped.until !== null) {
          try {
            recordLimitReset(run, skipped.dispatch, skipped.until, Date.now())
          } catch (e) {
            log(`orch-loop: 한도 초기화 시각을 적지 못했다: ${oneLine(e)}`)
          }
        }
        if (limitSkipLogged.has(skipped.id)) continue
        limitSkipLogged.add(skipped.id)
        log(`LIMIT-SKIP ${skipped.id} dispatch=${skipped.dispatch} until=${skipped.until === null ? "limit-clear" : new Date(skipped.until).toISOString()}`)
      }
      pendingDecisions.set(run, polled.pending)
      acknowledged.set(run, polled.acknowledged)
      report("questions", null, { run })
      // 미답변 목록에서 빠진 질문의 기록은 지운다
      const pendingIds = new Set(polled.pending.map((m) => String(m.id)))
      for (const id of Object.keys(closed[run] ?? {})) {
        if (!pendingIds.has(id)) {
          delete closed[run][id]
          closedChanged = true
        }
      }
    } catch (e) {
      waiting.set(run, null)
      const reason = oneLine(e)
      if (/\bconsumer_fenced\b/.test(reason)) {
        const args = `--repo ${shQuote(ctx.repo)} --run ${shQuote(run)}`
        const orch = orchWord()
        const start = `${orch} loop start ${args}`
        const restart = runs.length > 1 ? start : `${orch} loop stop ${args} && ${start}`
        report("questions", "consumer_fenced", {
          run,
          kind: "LOOP-QUESTION-FENCED",
          text: `Run ${run} 의 질문 조회가 거절됐다(consumer_fenced). 현재 코디네이터 터미널에서 루프를 다시 띄운다.\n${restart}`,
        })
      } else report("questions", reason, { run })
    }
    const lookup: ClosedLookup = { rows }
    for (const notice of notices) {
      if (notice.reminder) {
        const id = String(notice.message.id)
        if (closed[run]?.[id]) continue
        const reason = closedReason(notice.message, run, ctx.repo, lookup)
        if (reason) {
          share(run, id, reason)
          ;(closed[run] ??= {})[id] = reason
          closedChanged = true
          log(`REMINDER-SKIP ${id}: ${reason}`)
          continue
        }
      }
      log(notice.line)
      // 사용자 결정은 decision-pending 만 깨운다. 600초 재알림이 중복 억제를 우회하지 않게 한다.
      if (notice.reminder && isUserDecision(notice.message)) continue
      await notifyQuestion(notice, ctx.repo, run, "orch-loop")
    }
    const pending = pendingDecisions.get(run)
    if (pending) {
      const open = pending.filter((message) => !closed[run]?.[String(message.id)])
      pendingDecisions.set(run, open)
      waiting.set(run, askers([...open, ...unverified]))
    }
  }
  try {
    pruneSharedClosed()
  } catch (e) {
    log(`orch-loop: 오래된 공유 닫힌 질문 기록을 지우지 못했다: ${oneLine(e)}`)
  }
  if (closedChanged) {
    try {
      writeClosed(closedFile, closed)
    } catch (e) {
      log(`orch-loop: 닫힌 질문 기록을 쓰지 못했다: ${oneLine(e)}`)
    }
  }
  return { errors, waiting, pending: pendingDecisions, acknowledged }
}
