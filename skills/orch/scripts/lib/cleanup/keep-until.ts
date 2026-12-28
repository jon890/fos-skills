// 남김 표시(orch cleanup keep)가 풀리는 조건. 표시는 git worktree lock 이고, 조건은 관리 기록(keep-records.ts)에 적는다.
// lock 의 이유 글 끝에도 `[orch-until: <조건>]` 을 붙이지만 사람이 보라는 것이다. 누구나 적을 수 있는 글이라 판정에 쓰지 않는다.
//   끝 없음  `--forever` 로 표시한 것. 풀지도 알리지도 않는다. 이유 글에는 아무것도 붙이지 않고 관리 기록에만 적는다
//   조건   `PR #N 머지`, `YYYY-MM-DD HH:MM`(이 컴퓨터 시각). 보드의 [wait: ...] 와 같은 코드(core/step-ready.ts)로 읽는다
//   판정   release 는 조건이 찼다, stuck 은 저절로 풀리지 않는다, wait 는 기다리거나 PR 상태를 읽지 못했다
// 조건 없는 표시의 이유에서 읽은 PR 번호(prsIn)는 알릴 때만 쓴다. 누구나 적는 글이라 푸는 근거가 되지 않는다.
// 이 파일은 조회하지 않는다. lock 과 PR 상태는 cleanup/steps/keep-marks.ts 가 읽고, 알림은 lib/cleanup/orphan-notice.ts 가 보낸다.

import { mergeWaitOf, waitTimeMs } from "../../core/step-ready.ts"
import type { KeepUntil } from "./keep-records.schema.ts"
import type { KeptMark, Marks } from "./orphans.schema.ts"

// 저절로 풀리지 않는 표시를 알리기까지의 시간. 표시한 때부터 센다
export const MARK_NOTICE_MS = 7 * 24 * 60 * 60 * 1000

export type Until = { pr: number } | { at: string } | { forever: true }
export type MarkState = { kind: "release" | "stuck"; why: string } | { kind: "wait" }

const TAG = "[orch-until: "

export function parseUntil(text: string): Until | null {
  const pr = mergeWaitOf(text)
  if (pr !== null) return { pr: Number(pr) }
  return waitTimeMs(text) === null ? null : { at: text }
}

export function untilText(until: Until): string {
  if ("forever" in until) return "없음(--forever)"
  return "pr" in until ? `PR #${until.pr} 머지` : until.at
}

// 이유 글에 조건 꼬리표가 있는지
export function hasTag(reason: string): boolean {
  return reason.includes(TAG.trimEnd())
}

export function lockText(reason: string, until: Until | null): string {
  return until && !("forever" in until) ? `${reason} ${TAG}${untilText(until)}]` : reason
}

// lock 의 이유 글에서 끝의 꼬리표를 뺀 것. 다시 표시하는 명령의 --reason 에 넣는다
export function reasonOf(lock: string): string {
  return lock.replace(/\s*\[orch-until: [^\]]*\]$/, "")
}

// 이유 글에 적힌 이 저장소의 PR 이나 이슈 번호. 번호가 PR 인지는 부르는 쪽이 조회해서 가린다.
// `#12` 는 이 저장소의 것으로 읽는다. `주인/이름#12` 와 PR 주소는 origin 의 주소와 같은 저장소일 때만 센다
export function prsIn(reason: string, origin: string): number[] {
  const home = origin
    .trim()
    .replace(/(?:\.git)?\/?$/, "")
    .replace(/:(?!\/\/)/, "/")
    .toLowerCase()
  const own = (place: string) => new RegExp(`[/@]${place.toLowerCase().replace(/[.+]/g, "\\$&")}$`).test(home)
  const numbers = [
    ...[...reason.matchAll(/(?:\bPR|(?<![\w/&#.-]))#([1-9]\d{0,8})(?![\w-])/gi)].map((m) => m[1]),
    ...[...reason.matchAll(/([\w.-]+\/[\w.-]+)#([1-9]\d{0,8})(?![\w-])/g)].filter((m) => own(m[1])).map((m) => m[2]),
    ...[...reason.matchAll(/https?:\/\/([\w.-]+\/[\w.-]+\/[\w.-]+)\/pull\/([1-9]\d{0,8})(?!\w)/g)].filter((m) => own(m[1])).map((m) => m[2]),
  ]
  return [...new Set(numbers.map(Number))]
}

// until 은 지금 잠금에 맞는 관리 기록의 조건이고, 없으면 null 이다. state 는 기록에 적힌 저장소에서 읽은 PR 의 상태다. 읽지 못했으면 없다
export function judgeMark(lock: string, until: KeepUntil | null, state: string | undefined, now: number): MarkState {
  if (!until) return { kind: "stuck", why: hasTag(lock) ? "이유에 적힌 조건의 관리 기록이 없거나 지금 표시의 것이 아니다" : "풀리는 조건이 없다" }
  if ("forever" in until) return { kind: "wait" }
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
        ...(state.kind === "stuck" && same && old.ended && { ended: old.ended }),
        ...(same && old.notified_at && { notified_at: old.notified_at }),
        ...(same && old.ended_notified_at && { ended_notified_at: old.ended_notified_at }),
      }
      return [path, mark]
    }),
  )
}

// 이유의 PR 이 모두 끝난 것은 7일을 기다리지 않는다. 그 전에 오래 남았다고 알렸어도 새로 알게 된 것이라 한 번 더 알린다
export function markDue(mark: KeptMark, now: number): boolean {
  if (mark.stuck === undefined) return false
  if (mark.ended && !mark.ended_notified_at) return true
  return !mark.notified_at && now - Date.parse(mark.since) >= MARK_NOTICE_MS
}
