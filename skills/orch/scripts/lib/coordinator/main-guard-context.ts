// 루프 한 틱이 띄우는 자식에게 저장소와 등록 Run 을 넘긴다. 닫힌 터미널의 run-current 에 기대지 않는다.
// 자식은 같은 저장소의 아직 등록된 Run 만 믿는다. 틱 밖에서는 이전 환경을 복구한다.
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import { handOverStatePath, stateFile, StateUnavailable, type StateFile } from "../state-layout.ts"
import { mainCheckout } from "../git.ts"
import { readLoop, registeredRuns } from "./loop.ts"
import { run as execute } from "../proc.ts"
import { sameIdentity } from "../process.ts"

export const LOOP_CALLER_ENV = "ORCH_LOOP_CALLER"

// 틱과 자식의 TZ 가 달라도 같은 값으로 읽게 부르는 쪽의 TZ 는 물려주지 않는다(lib/process.ts 의 identity 와 같다)
// identity 는 앞뒤 공백 없는 `<lstart> <command>` 로, 그 identity 와 형식이 같다. 틱 사이에 시스템 시간대가 바뀔 수 있어 sameIdentity 로 비교한다
function processInfo(pid: number): { parent: number; identity: string } | null {
  if (!Number.isInteger(pid) || pid < 1) return null
  const got = execute(["ps", "-p", String(pid), "-o", "ppid=", "-o", "lstart=", "-o", "command="], { env: { LC_ALL: "C", TZ: undefined } })
  const row = got.code === 0 ? got.stdout.trim().match(/^(\d+)\s+(.+)$/) : null
  return row ? { parent: Number(row[1]), identity: row[2] } : null
}

// 이 프로세스를 pid 의 루프가 띄웠는지. identity 를 주면 그 pid 를 다른 프로세스가 다시 받지 않았는지도 본다
export function loopAncestor(pid: number, identity?: string): boolean {
  const seen = new Set<number>()
  for (let current = process.pid; current > 1 && !seen.has(current);) {
    seen.add(current)
    const info = processInfo(current)
    if (!info) return false
    if (current === pid) return (identity === undefined || sameIdentity(identity, info.identity)) && /orch-loop/.test(info.identity)
    current = info.parent
  }
  return false
}

export function loopCaller(repo: string): string | null {
  try {
    const value = JSON.parse(process.env[LOOP_CALLER_ENV] ?? "")
    const state = readLoop(repo)
    return value &&
      typeof value.repo === "string" &&
      typeof value.run === "string" &&
      typeof value.identity === "string" &&
      mainCheckout(value.repo) === mainCheckout(repo) &&
      registeredRuns(repo)[0]?.run === value.run &&
      state !== null &&
      state.run === value.run &&
      state.pid === value.pid &&
      loopAncestor(value.pid, value.identity)
      ? value.run
      : null
  } catch {
    return null
  }
}

export async function withLoopCaller<T>(repo: string, run: string | null, action: () => Promise<T>): Promise<T> {
  const previous = process.env[LOOP_CALLER_ENV]
  const state = readLoop(repo)
  const identity = state ? processInfo(state.pid)?.identity : null
  if (run && state?.run === run && registeredRuns(repo)[0]?.run === run && identity && loopAncestor(state.pid, identity)) {
    process.env[LOOP_CALLER_ENV] = JSON.stringify({ repo: mainCheckout(repo), run, pid: state.pid, identity })
  } else delete process.env[LOOP_CALLER_ENV]
  try {
    return await action()
  } finally {
    if (previous === undefined) delete process.env[LOOP_CALLER_ENV]
    else process.env[LOOP_CALLER_ENV] = previous
  }
}

// 성공한 우회의 자식 프로세스만 같은 저장소의 기록과 알림을 재사용한다.
export const RECEIPT_ENV = "ORCH_MAIN_GUARD_RECEIPT"
const TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  "queue merge": ["queue run", "queue finish"],
  "queue run": ["cleanup sweep"],
  "queue finish": ["cleanup sweep"],
  "cleanup sweep": ["cleanup worktree"],
  "worker continue": ["worker send"],
  "worker send": ["worker launch"],
  "worker launch": ["worker worktree"],
}
// 자식 프로세스로 띄우던 명령을 같은 프로세스의 함수로 부르는 경계(worker/send-to-worker.ts 의 sendToWorker)다.
// 그 흐름에서는 같은 pid 가 남긴 영수증도 자식이 받던 것처럼 승계한다. 토큰, 전이, 기록 파일 확인은 그대로 한다
const inProcess = new AsyncLocalStorage<true>()
export const withInProcessChild = <T>(action: () => T): T => inProcess.run(true, action)

export const newOverrideToken = (): string => randomBytes(32).toString("hex")
export const overrideHash = (token: string): string => createHash("sha256").update(token).digest("hex")

const RECEIPT_DIR = ["launched-workers", "not-main"] as const
export const receiptFile = (repo: string, name: string): StateFile => stateFile(repo, ...RECEIPT_DIR, name)

export function inheritOverride(repo: string, command: string, reason: unknown): { main: string; reason: string } | null {
  try {
    const marker = JSON.parse(process.env[RECEIPT_ENV] ?? "")
    if (
      typeof marker.pid !== "number" ||
      (marker.pid === process.pid && !inProcess.getStore()) ||
      typeof marker.token !== "string" ||
      !/^[a-f0-9]{64}$/.test(marker.token) ||
      !TRANSITIONS[marker.command]?.includes(command)
    )
      return null
    // 부모가 적은 뒤 상태가 옮겨졌을 수 있어 경로 대신 이름으로 찾는다. 이름을 넘기지 않던 버전의 부모면 절대경로의 마지막 이름이다
    const name = typeof marker.name === "string" ? marker.name : typeof marker.file === "string" ? basename(marker.file) : ""
    if (!/^\w[\w.-]*\.json$/.test(name)) return null
    const row = JSON.parse(receiptFile(repo, name).read((file) => readFileSync(file, "utf8")))
    if (row.repo !== mainCheckout(repo) || row.notified !== true || typeof row.main_run !== "string" || typeof row.caller_run !== "string" || typeof row.reason !== "string" || !row.reason.trim())
      return null
    if (overrideHash(marker.token) !== row.receipt_hash) return null
    if (reason !== undefined && reason !== row.reason) return null
    shareOverride(repo, name, marker.token, command)
    return { main: row.main_run, reason: row.reason }
  } catch (error) {
    if (error instanceof StateUnavailable) throw error
    return null
  }
}

// file 은 이름을 모르는 옛 버전의 자식이 읽는다
export function shareOverride(repo: string, name: string, token: string, command: string): void {
  process.env[RECEIPT_ENV] = JSON.stringify({ file: handOverStatePath(repo, ...RECEIPT_DIR, name), name, token, command, pid: process.pid })
}
