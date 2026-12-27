// 빠른 틱의 출근 모드 정리. 꺼질 시각이 지난 상태 파일을 지우고, 루프가 도는 저장소의 메인마다 WORK-MODE-OFF 를 한 번 알린다.
// 모드가 꺼졌는지는 읽는 쪽이 시각으로 이미 판단한다(lib/machine/work-mode.ts). 이 단계가 돌지 않아도 다음 날까지 켜져 있지 않는다.
// 여러 저장소의 루프가 함께 보므로, 잠금 안에서 파일을 지운 루프 하나만 알린다. 메인 세션의 목록을 읽지 못하면 지우지 않고 다음 틱에 다시 본다.
import { LockTimeout } from "../../../../../modules/file-lock.ts"
import type { NoticeResult } from "../../lib/coordinator/notice-transport.ts"
import { offText, settingsForOff, tellListeners, WORK_OFF, workListeners } from "../../lib/coordinator/work-notice.ts"
import { changeWorkMode, clockText, savedWorkMode, type SavedMode } from "../../lib/machine/work-mode.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log } from "./shared.ts"

export type WorkModeDeps = { now?: number; listeners?: typeof workListeners; send?: (run: string, kind: string, text: string) => NoticeResult }

export function endWorkMode(ctx: Pick<StepContext, "repo">, _state?: StepState, { now = Date.now(), listeners = workListeners, send }: WorkModeDeps = {}): StepResult {
  const over = (saved: SavedMode) => (saved.kind === "saved" && saved.mode.until <= now ? saved.mode : null)
  if (!over(savedWorkMode())) return {}
  try {
    const settings = settingsForOff()
    // 회사 저장소의 목록이 없으면 켤 때도 달라진 것이 없어 알리지 않는다
    const found = settings.split ? listeners(ctx.repo, settings, now) : { listeners: [], failures: [] }
    if ("error" in found) {
      log(`WORK-MODE-SKIP ${found.error}`)
      return {}
    }
    const ended = changeWorkMode((saved) => ({ mode: over(saved) ? null : undefined, result: over(saved) }))
    if (!ended) return {}
    const { told, failed } = tellListeners(found, WORK_OFF, () => offText(`${clockText(ended.until)} 이 지났다`), { send })
    log(`WORK-MODE-OFF ${told.length}개 메인 세션에 알렸다`)
    for (const line of failed) log(`WORK-NOTICE-FAIL ${line}`)
  } catch (error) {
    if (!(error instanceof LockTimeout)) throw error
    log(`WORK-MODE-SKIP ${error.message}`)
  }
  return {}
}
