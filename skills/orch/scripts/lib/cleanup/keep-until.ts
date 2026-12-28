// 남김 표시(orch cleanup keep)가 풀리는 조건. 표시는 git worktree lock 이고 조건은 그 이유 글의 끝에 `[orch-until: <조건>]` 으로 적는다.
// 이 꼬리표는 orch 만 붙인다. 꼬리표가 없는 lock 은 조건 없는 표시이거나 다른 도구나 사람이 건 것이라 루프가 풀지 않는다.
//   조건   `PR #N 머지`, `YYYY-MM-DD HH:MM`(이 컴퓨터 시각). 보드의 [wait: ...] 와 같은 코드(core/step-ready.ts)로 읽는다
//   판정   release 는 조건이 찼다, stuck 은 저절로 풀리지 않는다, wait 는 기다리거나 PR 상태를 읽지 못했다
// 이 파일은 조회하지 않는다. lock 과 PR 상태는 cleanup/steps/keep-marks.ts 가 읽고, 알림은 lib/cleanup/orphan-notice.ts 가 보낸다.

import { mergeWaitOf, waitTimeMs } from "../../core/step-ready.ts"
import type { KeptMark, Marks } from "./orphans.schema.ts"

// 저절로 풀리지 않는 표시를 알리기까지의 시간. 표시한 때부터 센다
export const MARK_NOTICE_MS = 7 * 24 * 60 * 60 * 1000

export type Until = { pr: number } | { at: string }
export type MarkState = { kind: "release" | "stuck"; why: string } | { kind: "wait" }

const TAG = "[orch-until: "
const TAGGED = /^([\s\S]*?)\s*\[orch-until: ([^\]\n]+)\]$/

export function parseUntil(text: string): Until | null {
  const pr = mergeWaitOf(text)
  if (pr !== null) return { pr: Number(pr) }
  return waitTimeMs(text) === null ? null : { at: text }
}

export function untilText(until: Until): string {
  return "pr" in until ? `PR #${until.pr} 머지` : until.at
}

// 사람이 준 이유에 꼬리표가 섞이면 orch 가 붙인 것과 가릴 수 없다
export function hasTag(reason: string): boolean {
  return reason.includes(TAG.trimEnd())
}

export function lockText(reason: string, until: Until | null): string {
  return until ? `${reason} ${TAG}${untilText(until)}]` : reason
}

// lock 의 이유 글을 사람이 준 이유와 조건으로 나눈다. broken 은 꼬리표는 있는데 조건을 읽지 못했다는 뜻이다
export function readLock(lock: string): { reason: string; until: Until | null; broken: boolean } {
  const found = TAGGED.exec(lock)
  if (!found) return { reason: lock, until: null, broken: false }
  const until = parseUntil(found[2])
  return { reason: found[1], until, broken: until === null }
}

// states 는 GitHub 에서 읽은 PR 번호마다의 state 다. 읽지 못한 번호는 들지 않는다
export function judgeMark(lock: string, states: ReadonlyMap<number, string>, now: number): MarkState {
  const { until, broken } = readLock(lock)
  if (!until) return { kind: "stuck", why: broken ? "풀리는 조건을 읽지 못했다" : "풀리는 조건이 없다" }
  if ("at" in until) return waitTimeMs(until.at)! <= now ? { kind: "release", why: until.at } : { kind: "wait" }
  const state = states.get(until.pr)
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
