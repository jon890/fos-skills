// 머신 폴더의 disk-notice.json 의 형식. 읽고 쓰는 곳은 loop/steps/disk-notice.ts 다.
// 지워져도 알림이 한 번 더 갈 뿐이라 머신 폴더에 둔다. 파일 옆 잠금(disk-notice.json.lock)을 잡은 루프만 읽고 옆 파일에 쓴 뒤 rename 한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/disk-notice.json",
  summary: "디스크 알림을 보낸 시각과 컨테이너 디스크 회수 상태를 머신 공용으로 기록한다.",
  cleanup: "지우지 않는다. 여유가 기준 위로 올라도 마지막 알림과 회수 기록은 남긴다.",
}

export const RECLAIM_OUTCOMES = ["done", "no-runtime", "failed", "timeout"] as const
export type ReclaimOutcome = (typeof RECLAIM_OUTCOMES)[number]
export type ReclaimResult = { outcome: ReclaimOutcome; detail: string }
export type ReclaimJob = {
  id: string
  pid: number
  started_at: number
  before_bytes: number
  finished?: ReclaimResult & { at: number }
}

export type DiskNotice = {
  // 알림을 보내거나 모음에 쌓은 시각(ms). 성공한 뒤에만 적는다.
  sent_at?: number
  reclaim?: ReclaimJob
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

function parseJob(value: unknown): ReclaimJob | undefined {
  if (!isObject(value)) return undefined
  const { id, pid, started_at, before_bytes, finished } = value
  if (typeof id !== "string" || !finite(pid) || !Number.isSafeInteger(pid) || pid <= 1 || !finite(started_at) || !finite(before_bytes)) return undefined
  const job: ReclaimJob = { id, pid, started_at, before_bytes }
  if (isObject(finished) && finite(finished.at) && typeof finished.detail === "string") {
    const outcome = RECLAIM_OUTCOMES.find((candidate) => candidate === finished.outcome)
    if (outcome) job.finished = { outcome, at: finished.at, detail: finished.detail }
  }
  return job
}

export function parseDiskNotice(value: unknown): DiskNotice | null {
  if (!isObject(value)) return null
  const sent_at = finite(value.sent_at) ? value.sent_at : undefined
  const reclaim = parseJob(value.reclaim)
  if (sent_at === undefined && !reclaim) return null
  return { ...(sent_at === undefined ? {} : { sent_at }), ...(reclaim ? { reclaim } : {}) }
}
