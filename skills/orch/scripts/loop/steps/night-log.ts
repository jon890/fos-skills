// 밤사이 기록 알림: 06시 뒤 처리할 밤사이 기록(lib/records/night-log.ts)이 있으면 이 틱의 주 Run 에 NIGHT-LOG 를 날짜(nightDate)마다 한 번 바로 보낸다.
//     사용자 없이 이어진 코디네이터 세션은 입력이 오지 않아 훅(hooks/night-log-morning.ts)만으로는 아침 처리가 시작되지 않는다. 이 알림이 깨운다(스펙 DECISION18).
//     보낸 날짜는 state/night-log.json 의 loopNotifiedOn 에 적는다. 보내지 못하면 적지 않아 다음 틱이 다시 보낸다.
//     처리할 기록이 없어도 지식 묶음 단계가 할 일이 있으면(lib/records/knowledge-due.ts 의 bundleDue) 같은 규칙으로 알린다.
//     깨진 기록만 남았어도 같은 규칙으로 한 번 알린다. 사람 없는 원격 인스턴스(machine.unattended)에서는 아무것도 하지 않는다(instance-distribution 설계 DECISION29).
//     로그: 보낸 날은 `NIGHT-LOG <날짜들>`, 보내지 못하면 `NOTICE-FAIL NIGHT-LOG <이유>`. 실패 이유는 errors 의 night_log 에 둔다.

import { unattended } from "../../lib/machine/machine-config.ts"
import { bundleDue } from "../../lib/records/knowledge-due.ts"
import { dueRecords, nightDate, nightDir, withProgress } from "../../lib/records/night-log.ts"
import { notifyRun } from "../../lib/coordinator/run-notice.ts"
import { existsSync } from "node:fs"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine } from "./shared.ts"

export const NIGHT_LOG_TEXT = "처리하지 않은 밤사이 기록이 있다. orch night morning 을 돌리고 skills/orch/references/night-log.md 대로 보고한다"
export const KNOWLEDGE_TEXT = "아침 지식 묶음 할 일이 있다. orch night morning 을 돌리고 skills/orch/references/knowledge-candidates.md 대로 보고한다"

type Send = (run: string, text: string) => { ok: true } | { ok: false; error: string }

export function nightLogTick(repo: string, run: string, now: Date, send: Send): { sent: boolean; error?: string } {
  if (unattended()) return { sent: false }
  const due = existsSync(nightDir(repo)) ? dueRecords(repo, now) : { ok: [], broken: [] }
  const knowledge = bundleDue(repo, now)
  if (!due.ok.length && !due.broken.length && !knowledge) return { sent: false }
  const today = nightDate(now)
  return withProgress(
    repo,
    (io) => {
      const progress = io.read()
      if (progress.loopNotifiedOn === today) return { sent: false }
      const lines = due.ok.length || due.broken.length ? [NIGHT_LOG_TEXT] : []
      if (due.ok.length) lines.push(`처리할 기록 날짜: ${due.ok.map((r) => r.date).join(", ")}`)
      if (knowledge) lines.push(KNOWLEDGE_TEXT)
      for (const b of due.broken) lines.push(`읽지 못한 기록: ${b.path} ${b.reason}`)
      const sent = send(run, lines.join("\n"))
      if (!sent.ok) return { sent: false, error: sent.error }
      io.write({ ...progress, loopNotifiedOn: today })
      return { sent: true }
    },
    3_000,
  )
}

export async function notifyNightLog(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const errors: Record<string, string | null> = {}
  if (!ctx.primary) return { errors }
  try {
    const got = nightLogTick(ctx.repo, ctx.primary, new Date(), (run, text) => {
      const sent = notifyRun(run, "NIGHT-LOG", text, null, { repo: ctx.repo, subject: "NIGHT-LOG 밤사이 기록" })
      return sent.ok ? { ok: true } : { ok: false, error: sent.error }
    })
    if (got.sent) log(`NIGHT-LOG ${ctx.primary}`)
    if (got.error) {
      log(`NOTICE-FAIL NIGHT-LOG ${oneLine(got.error)}`)
      errors.night_log = oneLine(got.error)
    } else if (typeof ctx.previous?.night_log === "string") errors.night_log = null
  } catch (e) {
    log(`orch-loop: 밤사이 기록을 확인하지 못했다: ${oneLine(e)}`)
    errors.night_log = oneLine(e)
  }
  return { errors }
}
