// 빠른 틱의 디스크 알림. 홈 폴더 여유(statfs 의 bavail * bsize)가 machine.disk_free_gb 아래이고
// 마지막 전송 후 24시간이 지났으면 주 Run 에 DISK-LOW 를 바로 보낸다. DIGEST 로 모으지 않는다.
// 기준 0 이면 알림이 나가지 않는다. 전송에 성공한 뒤에만 disk-notice.json 의 sent_at 을 쓴다.
// 주 Run 이 없거나, 디스크를 못 읽거나, 잠금을 못 잡거나, 전송이 실패하면 시각을 바꾸지 않는다.
// 잠금이나 시각 파일의 입출력 실패는 로그만 남기고 그 틱의 다음 단계는 계속한다.
// 알림을 보낸 뒤 시각을 쓰지 못하면 다음 틱이 다시 보낸다.
// 기준 위로 올라도 시각은 지우지 않는다. macOS 가 나중에 비울 수 있다고 표시하는 공간은 더하지 않는다.

import { readFileSync, statfsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { ConfigError } from "../../core/config.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { diskFreeGb } from "../../lib/machine/machine-config.ts"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine } from "./shared.ts"

const DAY_MS = 24 * 60 * 60 * 1000
const GIB = 1024 ** 3
// withFileLock 이 EEXIST 와 ENOENT 가 아닌 오류는 그대로 던진다. 디스크가 가득 차면 ENOSPC 다.
const DISK_IO_CODES = new Set(["ENOSPC", "ENOTDIR", "EACCES", "EPERM", "EROFS", "EIO", "ENOENT", "ENFILE", "EMFILE"])

function isDiskIoError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === "string" && DISK_IO_CODES.has(code)
}

type NoticeFile = { sent_at?: number }

export type DiskNoticeDeps = {
  freeBytes: () => number
  thresholdGb: number
  nowMs: number
  readNotice: () => NoticeFile | null
  writeNotice: (sentAt: number) => void
  primary: string | null
  repo: string
  sendNotice: (kind: string, pr: null, text: string, run: string, repo: string) => void
  log: (line: string) => void
}

export type DiskNoticeIo = {
  thresholdGb: () => number
  lock: <T>(work: () => T) => T
  freeBytes: () => number
  nowMs: () => number
  readNotice: () => NoticeFile | null
  writeNotice: (sentAt: number) => void
  primary: string | null
  repo: string
  sendNotice: (kind: string, pr: null, text: string, run: string, repo: string) => void
  log: (line: string) => void
}

export function readDiskNotice(file: string): NoticeFile | null {
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!data || typeof data !== "object" || Array.isArray(data)) return null
    const sent = (data as { sent_at?: unknown }).sent_at
    if (typeof sent !== "number" || !Number.isFinite(sent)) return null
    return { sent_at: sent }
  } catch {
    return null
  }
}

function writeDiskNotice(file: string, sentAt: number): void {
  writeFileAtomic(file, JSON.stringify({ sent_at: sentAt }))
}

export function notifyDiskLow(deps: DiskNoticeDeps): { sent: boolean } {
  if (!Number.isFinite(deps.thresholdGb) || deps.thresholdGb < 0) {
    deps.log("DISK-NOTICE-SKIP config")
    return { sent: false }
  }
  let freeBytes: number
  try {
    freeBytes = deps.freeBytes()
  } catch (error) {
    deps.log(`DISK-NOTICE-SKIP statfs ${oneLine(error)}`)
    return { sent: false }
  }
  if (freeBytes >= deps.thresholdGb * GIB) return { sent: false }
  let notice: NoticeFile | null = null
  try {
    notice = deps.readNotice()
  } catch {
    notice = null
  }
  const sentAt = notice?.sent_at
  if (typeof sentAt === "number" && deps.nowMs - sentAt < DAY_MS) return { sent: false }
  if (!deps.primary) {
    deps.log("DISK-NOTICE-SKIP no-run")
    return { sent: false }
  }
  const gb = Math.floor(freeBytes / GIB)
  const text = `홈 폴더 디스크 여유가 ${gb}GB로 기준 ${deps.thresholdGb}GB 아래다. machine-cleanup 을 돌린다.`
  try {
    deps.sendNotice("DISK-LOW", null, text, deps.primary, deps.repo)
  } catch (error) {
    deps.log(`DISK-NOTICE-FAIL ${oneLine(error)}`)
    return { sent: false }
  }
  try {
    deps.writeNotice(deps.nowMs)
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
    io.lock(() => {
      notifyDiskLow({
        freeBytes: io.freeBytes,
        thresholdGb,
        nowMs: io.nowMs(),
        readNotice: io.readNotice,
        writeNotice: io.writeNotice,
        primary: io.primary,
        repo: io.repo,
        sendNotice: io.sendNotice,
        log: io.log,
      })
    })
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
    writeNotice: (sentAt) => writeDiskNotice(file, sentAt),
    primary: ctx.primary,
    repo: ctx.repo,
    sendNotice,
    log,
  })
}
