// 남김 표시(orch cleanup keep)가 풀리는 조건. 표시는 git worktree lock 이고, 조건은 관리 기록(keep-records.ts)에 적는다.
// lock 의 이유 글 끝에도 `[orch-until: <조건>]` 을 붙이지만 사람이 보라는 것이다. 누구나 적을 수 있는 글이라 판정에 쓰지 않는다.
//   조건   `PR #N 머지`, `YYYY-MM-DD HH:MM`(이 컴퓨터 시각). 보드의 [wait: ...] 와 같은 코드(core/step-ready.ts)로 읽는다
//   판정   release 는 조건이 찼다, stuck 은 저절로 풀리지 않는다, wait 는 기다리거나 PR 상태를 읽지 못했다
// 이 파일은 조회하지 않는다. lock 과 PR 상태는 cleanup/steps/keep-marks.ts 가 읽고, 알림은 lib/cleanup/orphan-notice.ts 가 보낸다.

import { mergeWaitOf, waitTimeMs } from "../../core/step-ready.ts"
import type { KeepUntil } from "./keep-records.schema.ts"
import type { KeptMark, Marks } from "./orphans.schema.ts"

// 저절로 풀리지 않는 표시를 알리기까지의 시간. 표시한 때부터 센다
export const MARK_NOTICE_MS = 7 * 24 * 60 * 60 * 1000

export type Until = { pr: number } | { at: string }
export type MarkState = { kind: "release" | "stuck"; why: string } | { kind: "wait" }

const TAG = "[orch-until: "

export function parseUntil(text: string): Until | null {
  const pr = mergeWaitOf(text)
  if (pr !== null) return { pr: Number(pr) }
  return waitTimeMs(text) === null ? null : { at: text }
}

export function untilText(until: Until): string {
  return "pr" in until ? `PR #${until.pr} 머지` : until.at
}

// 이유 글에 조건 꼬리표가 있는지
export function hasTag(reason: string): boolean {
  return reason.includes(TAG.trimEnd())
}

export function lockText(reason: string, until: Until | null): string {
  return until ? `${reason} ${TAG}${untilText(until)}]` : reason
}

// until 은 지금 잠금에 맞는 관리 기록의 조건이고, 없으면 null 이다. state 는 기록에 적힌 저장소에서 읽은 PR 의 상태다. 읽지 못했으면 없다
export function judgeMark(lock: string, until: KeepUntil | null, state: string | undefined, now: number): MarkState {
  if (!until) return { kind: "stuck", why: hasTag(lock) ? "이유에 적힌 조건의 관리 기록이 없거나 지금 표시의 것이 아니다" : "풀리는 조건이 없다" }
  if ("at" in until) return waitTimeMs(until.at)! <= now ? { kind: "release", why: until.at } : { kind: "wait" }
  if (state === "MERGED") return { kind: "release", why: untilText(until) }
  return state === "CLOSED" ? { kind: "stuck", why: `PR #${until.pr} 이 머지하지 않고 닫혔다` } : { kind: "wait" }
}

// 지금 있는 표시의 기록. 같은 표시면 표시한 때와 알린 시각을 이어 둔다.
// lockedAt 은 git 이 적은 lock 파일의 시각이다. 앞에 적은 것보다 늦으면 풀었다 다시 표시한 것이다
export function updateMarks(before: Marks, found: readonly { path: string; lock: string; lockedAt: number | null; state: MarkState }[], now: number): Marks {
  return Object.fromEntries(
    found.map(({ path, lock, lockedAt, state }) => {
      const old = before[path]
      const same = old !== undefined && old.lock === lock && !(lockedAt !== null && lockedAt > Date.parse(old.since))
      const mark: KeptMark = {
        lock,
        since: same ? old.since : new Date(lockedAt ?? now).toISOString(),
        ...(state.kind === "stuck" && { stuck: state.why }),
        ...(same && old.notified_at && { notified_at: old.notified_at }),
      }
      return [path, mark]
    }),
  )
}

export function markDue(mark: KeptMark, now: number): boolean {
  return mark.stuck !== undefined && !mark.notified_at && now - Date.parse(mark.since) >= MARK_NOTICE_MS
}
