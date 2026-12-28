// 디스크 알림의 잠금 안에서 작업을 등록하고 별도 프로세스 그룹에 넘긴다.
// 등록 파일을 쓰기 전에는 배경 프로세스에 시작 신호를 보내지 않는다.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { groupAlive, killGroup } from "../../lib/proc.ts"
import { parseDiskNotice, type DiskNotice, type ReclaimJob, type ReclaimResult } from "./disk-notice.schema.ts"

export const RECLAIM_COOLDOWN_MS = 6 * 60 * 60 * 1000
export const RECLAIM_TIMEOUT_MS = 120_000
export type ReclaimStatus = { kind: "pending" } | { kind: "result"; beforeBytes: number; result: ReclaimResult }

export function readDiskNotice(file: string): DiskNotice | null {
  try {
    return parseDiskNotice(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

export function writeDiskNotice(file: string, notice: DiskNotice): void {
  writeFileAtomic(file, JSON.stringify(notice))
}

const timeout = (): ReclaimResult => ({ outcome: "timeout", detail: "회수 시간 상한을 넘겼다" })
const failed = (detail: string): ReclaimResult => ({ outcome: "failed", detail })

export function reclaimUnreported(notice: DiskNotice): boolean {
  return !!notice.reclaim && notice.reclaim.started_at > (notice.sent_at ?? -Infinity)
}

type Launch = (file: string, id: string, register: (pid: number) => void) => void

function launch(file: string, id: string, register: (pid: number) => void): void {
  const child = spawn(process.execPath, [import.meta.filename, "--supervise", file, id], { detached: true, stdio: ["pipe", "ignore", "ignore"] })
  child.on("error", () => {})
  child.stdin?.on("error", () => {})
  try {
    if (child.pid === undefined) throw new Error("배경 프로세스를 띄우지 못했다")
    register(child.pid)
    child.stdin?.write("start")
  } finally {
    child.stdin?.end()
    child.unref()
  }
}

export function advanceDiskReclaim(
  file: string,
  notice: DiskNotice,
  freeBytes: number,
  now: number,
  deps: { launch: Launch; alive: (pid: number) => boolean } = { launch, alive: groupAlive },
): ReclaimStatus {
  const job = notice.reclaim
  if (job && reclaimUnreported(notice)) {
    if (job.finished) return { kind: "result", beforeBytes: job.before_bytes, result: job.finished }
    const expired = now >= job.started_at + RECLAIM_TIMEOUT_MS
    if (!expired && deps.alive(job.pid)) return { kind: "pending" }
    const result = expired ? timeout() : failed("회수 프로세스가 결과를 남기기 전에 종료됐다")
    job.finished = { ...result, at: now }
    writeDiskNotice(file, notice)
    return { kind: "result", beforeBytes: job.before_bytes, result }
  }
  if (job && now - (job.finished?.at ?? job.started_at) < RECLAIM_COOLDOWN_MS) {
    return { kind: "result", beforeBytes: freeBytes, result: failed("마지막 회수 뒤 6시간이 지나지 않아 건너뛰었다") }
  }
  if (job?.finished?.outcome === "timeout" && deps.alive(job.pid)) {
    return { kind: "result", beforeBytes: freeBytes, result: failed("시간을 넘긴 회수 프로세스가 아직 끝나지 않았다") }
  }
  const id = randomUUID()
  deps.launch(file, id, (pid) => {
    const reclaim: ReclaimJob = { id, pid, started_at: now, before_bytes: freeBytes }
    writeDiskNotice(file, { ...notice, reclaim })
    notice.reclaim = reclaim
  })
  return { kind: "pending" }
}

export function reclaimRunning<R extends { local: boolean; state: string; reclaim: string; label: string }>(runtimes: R[], reclaim: (runtime: R) => number): ReclaimResult {
  const eligible = runtimes.filter((runtime) => runtime.local && runtime.state === "running" && runtime.reclaim !== "none")
  if (eligible.length === 0) return { outcome: "no-runtime", detail: "회수하거나 크기를 잴 수 있는 로컬 런타임이 켜져 있지 않다" }
  let failedAny = false
  const details = eligible.map((runtime) => {
    const code = reclaim(runtime)
    if (code === 2) return `${runtime.label} 회수 뒤에도 빈 블록이 남았다`
    if (code === 0) return `${runtime.label} ${runtime.reclaim === "fstrim" ? "회수 완료" : "디스크 파일 크기 확인"}`
    failedAny = true
    return `${runtime.label} 점검 실패`
  })
  return { outcome: failedAny ? "failed" : "done", detail: details.join(", ") }
}

function publish(file: string, id: string, result: ReclaimResult): void {
  withFileLock(file, () => {
    const notice = readDiskNotice(file)
    if (notice?.reclaim?.id !== id || notice.reclaim.finished) return
    notice.reclaim.finished = { ...result, at: Date.now() }
    writeDiskNotice(file, notice)
  })
}

async function supervise(file: string, id: string): Promise<void> {
  // 루프가 등록 전에 죽으면 파이프가 닫힐 뿐이고 런타임을 조사하지 않는다.
  if (readFileSync(0, "utf8") !== "start") return
  const worker = spawn(process.execPath, [import.meta.filename, "--reclaim", file, id], { stdio: "ignore" })
  const timer = setTimeout(() => stop(timeout()), RECLAIM_TIMEOUT_MS)
  function stop(result?: ReclaimResult): void {
    clearTimeout(timer)
    try {
      if (result) publish(file, id, result)
    } finally {
      // 검사나 회수가 끝나지 않으면 같은 그룹의 docker, colima 등도 함께 끝낸다.
      killGroup(process.pid, "SIGKILL")
    }
  }
  worker.once("error", () => stop(failed("회수 프로세스를 띄우지 못했다")))
  worker.once("exit", (code) => stop(code === 0 ? undefined : failed("회수 프로세스가 결과를 남기기 전에 종료됐다")))
}

if (import.meta.main) {
  const [mode, file, id] = process.argv.slice(2)
  if (mode === "--supervise") await supervise(file, id)
  if (mode === "--reclaim") {
    const { detectRuntimes } = await import("../../../../machine-cleanup/scripts/container_runtimes.ts")
    const { reclaimRuntime } = await import("../../../../machine-cleanup/scripts/runtime_reclaim.ts")
    publish(file, id, reclaimRunning(detectRuntimes({ localOnly: true }), reclaimRuntime))
  }
}
