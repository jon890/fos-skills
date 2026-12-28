// 홈 폴더 여유가 기준 아래면 먼저 회수를 시작하고, 뒤의 틱에서 다시 재서 알린다.
// DISK-RECOVERED 는 모아 보내고 DISK-LOW 는 바로 보낸다. 두 알림은 머신 공용 24시간 간격을 쓴다.

import { statfsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { ConfigError } from "../../core/config.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { diskFreeGb } from "../../lib/machine/machine-config.ts"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import type { DiskNotice } from "./disk-notice.schema.ts"
import { advanceDiskReclaim, readDiskNotice, reclaimUnreported, writeDiskNotice, type ReclaimStatus } from "../disk-reclaim.ts"
import { log, oneLine } from "./shared.ts"

const DAY_MS = 24 * 60 * 60 * 1000
const GIB = 1024 ** 3
// withFileLock 이 EEXIST 와 ENOENT 가 아닌 오류는 그대로 던진다. 디스크가 가득 차면 ENOSPC 다.
const DISK_IO_CODES = new Set(["ENOSPC", "ENOTDIR", "EACCES", "EPERM", "EROFS", "EIO", "ENOENT", "ENFILE", "EMFILE"])

function isDiskIoError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === "string" && DISK_IO_CODES.has(code)
}

export type DiskNoticeDeps = {
  freeBytes: () => number
  thresholdGb: number
  nowMs: number
  readNotice: () => DiskNotice | null
  writeNotice: (notice: DiskNotice) => void
  reclaim: (notice: DiskNotice, freeBytes: number, now: number) => ReclaimStatus
  primary: string | null
  repo: string
  sendNotice: (kind: string, pr: null, text: string, run: string, repo: string) => void
  log: (line: string) => void
}

export type DiskNoticeIo = Omit<DiskNoticeDeps, "thresholdGb" | "nowMs"> & {
  thresholdGb: () => number
  lock: <T>(work: () => T) => T
  nowMs: () => number
}

export function notifyDiskLow(deps: DiskNoticeDeps): { sent: boolean } {
  if (!Number.isFinite(deps.thresholdGb) || deps.thresholdGb < 0) {
    deps.log("DISK-NOTICE-SKIP config")
    return { sent: false }
  }
  if (deps.thresholdGb === 0) return { sent: false }
  let notice: DiskNotice
  try {
    notice = deps.readNotice() ?? {}
  } catch {
    notice = {}
  }
  const sentAt = notice.sent_at
  if (typeof sentAt === "number" && deps.nowMs - sentAt < DAY_MS) return { sent: false }
  let freeBytes: number
  try {
    freeBytes = deps.freeBytes()
  } catch (error) {
    deps.log(`DISK-NOTICE-SKIP statfs ${oneLine(error)}`)
    return { sent: false }
  }
  const low = freeBytes < deps.thresholdGb * GIB
  if (!low && !reclaimUnreported(notice)) return { sent: false }
  if (!deps.primary) {
    deps.log("DISK-NOTICE-SKIP no-run")
    return { sent: false }
  }
  let status: ReclaimStatus
  try {
    status = deps.reclaim(notice, freeBytes, deps.nowMs)
  } catch (error) {
    deps.log(`DISK-NOTICE-FAIL reclaim ${oneLine(error)}`)
    status = { kind: "result", beforeBytes: freeBytes, result: { outcome: "failed", detail: "회수를 시작하거나 결과를 기록하지 못했다" } }
  }
  if (status.kind === "pending") return { sent: false }
  const gb = (bytes: number) => Math.floor(bytes / GIB)
  const recovered = !low && status.result.outcome === "done"
  const change = `홈 폴더 디스크 여유 ${gb(status.beforeBytes)}GB → ${gb(freeBytes)}GB`
  const text = recovered ? `${change}. 기준 ${deps.thresholdGb}GB를 충족했다.` : `${change} (기준 ${deps.thresholdGb}GB). ${status.result.detail}. ${low ? "machine-cleanup 을 돌린다." : ""}`.trimEnd()
  try {
    deps.sendNotice(recovered ? "DISK-RECOVERED" : "DISK-LOW", null, text, deps.primary, deps.repo)
  } catch (error) {
    deps.log(`DISK-NOTICE-FAIL ${oneLine(error)}`)
    return { sent: false }
  }
  try {
    deps.writeNotice({ ...notice, sent_at: deps.nowMs })
  } catch (error) {
    // 알림은 이미 갔다. 시각이 없으면 다음 틱이 다시 보내고, 이 틱의 다음 단계는 계속한다.
    deps.log(`DISK-NOTICE-FAIL write ${oneLine(error)}`)
    return { sent: true }
  }
  return { sent: true }
}

export function runDiskNotice(io: DiskNoticeIo): StepResult {
  let thresholdGb: number
  try {
    thresholdGb = io.thresholdGb()
  } catch (error) {
    if (error instanceof ConfigError) {
      io.log(`DISK-NOTICE-SKIP config ${oneLine(error)}`)
      return {}
    }
    throw error
  }
  try {
    if (thresholdGb === 0) return {}
    io.lock(() => notifyDiskLow({ ...io, thresholdGb, nowMs: io.nowMs() }))
  } catch (error) {
    // 잠금을 못 잡거나 잠금 파일 입출력이 실패하면 알림만 건너뛴다. 그 틱의 다른 단계는 계속한다.
    if (error instanceof LockTimeout || isDiskIoError(error)) {
      io.log("DISK-NOTICE-SKIP lock")
      return {}
    }
    throw error
  }
  return {}
}

export function notifyDiskLowStep(ctx: StepContext, _state: StepState): StepResult {
  const file = join(machineDir(), "disk-notice.json")
  return runDiskNotice({
    thresholdGb: () => diskFreeGb(),
    lock: (work) => withFileLock(file, () => work(), { waitMs: 0 }),
    freeBytes: () => {
      const stats = statfsSync(homedir())
      return stats.bavail * stats.bsize
    },
    nowMs: () => Date.now(),
    readNotice: () => readDiskNotice(file),
    writeNotice: (notice) => writeDiskNotice(file, notice),
    reclaim: (notice, freeBytes, now) => advanceDiskReclaim(file, notice, freeBytes, now),
    primary: ctx.primary,
    repo: ctx.repo,
    sendNotice,
    log,
  })
}
