// 조기 복구는 일반 판독과 달리 일부만 읽은 합계를 허용하지 않는다.
// 시작 지시문, 파일 목록, 사용량을 한 번에 확인하고, 구간별로 나눌 때도 그때 읽은 턴을 쓴다.
import { closeSync, lstatSync, openSync, readSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { Window } from "../../core/token-reader.ts"
import { profilesRoot } from "../accounts/claude-profile.ts"
import type { UsageTurn } from "./session-usage.ts"

export type TimedTurn = UsageTurn & { at: number }
export type Row = Record<string, any>

export function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("세션과 사용량 전체를 확인할 수 없음")
}

export function count(value: unknown): number {
  requireEvidence(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  return value
}

export function inWindow(w: Window, timestamp: unknown): number {
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN
  requireEvidence(at >= w.from && at < w.until)
  return at
}

// 머지 뒤 종료 대화도 끝까지 확인하되 합계에는 넣지 않는다.
// 한 턴의 일부가 머지 전이고 나머지가 머지 뒤라면 그 경계를 확정하지 않는다.
export function turnClock(w: Window) {
  let before: boolean | null = null
  let afterMerge = false
  return (timestamp: unknown, complete = false) => {
    const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN
    requireEvidence(at >= w.from)
    const included = at < w.until
    requireEvidence((before === null || before === included) && !(afterMerge && included))
    before = complete ? null : included
    afterMerge = !included
    return at
  }
}

export function sameWorktree(w: Window, cwd: unknown): boolean {
  if (typeof cwd !== "string" || !cwd) return false
  if (resolve(cwd) === resolve(w.worktree)) return true
  return !!statSync(w.worktree, { throwIfNoEntry: false }) && resolve(cwd) === realpathSync(w.worktree)
}

export function assignment(message: unknown): string | null {
  if (typeof message !== "string") return null
  const lines = message.trimStart().split(/\r?\n/)
  const simple = /^Dispatch ID is: ([\w.-]+)$/.exec(lines[0])
  if (simple) return simple[1]
  if (lines[0] !== "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.") return null
  // 첫 명령 예시에 쓰인 배정만 본다. 지시서의 인용문에 다른 배정이 등장할 수 있다.
  const command = lines.find((line) => line.includes("--dispatch-id"))
  return command && /\borca orchestration /.test(command) ? (/ --dispatch-id ([\w.-]+)(?:\s|$)/.exec(command)?.[1] ?? null) : null
}

function stamp(file: string) {
  const s = statSync(file, { bigint: true, throwIfNoEntry: false })
  return s ? [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join("/") : null
}

// 별칭은 실제 경로로 한 번만 읽는다. 파일이 새로 생기거나 사라져도 보류한다.
export class Evidence {
  private readonly observed = new Map<string, string | null>()

  names(dir: string) {
    const before = stamp(dir)
    if (!this.observed.has(dir)) this.observed.set(dir, before)
    if (before !== null) return readdirSync(dir)
    // 없는 날짜 폴더와 달리 끊긴 링크는 확인하지 못한 목록이다.
    requireEvidence(!lstatSync(dir, { throwIfNoEntry: false }))
    return []
  }

  homes(agent: "claude" | "codex") {
    const claude = agent === "claude"
    const root = claude ? profilesRoot() : process.env.ORCA_CODEX_ACCOUNTS || join(homedir(), "Library/Application Support/Orca/codex-accounts")
    const home = claude ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME
    return new Set([
      ...(home ? [home] : []),
      join(homedir(), "." + agent),
      ...this.names(root)
        .filter((id) => statSync(join(root, id)).isDirectory())
        .map((id) => join(root, id, "home")),
    ])
  }

  rows(file: string) {
    const before = stamp(file)
    requireEvidence(before)
    if (!this.observed.has(file)) this.observed.set(file, before)
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file))
    const rows: Row[] = text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
    requireEvidence(rows.length && rows.every((row) => typeof row?.type === "string"))
    return rows
  }

  verify() {
    for (const [file, before] of this.observed) requireEvidence(stamp(file) === before)
  }
}

// 다른 작업의 큰 rollout 전체를 읽지 않고 첫 줄로 후보를 고른다.
export function metadata(file: string): Row {
  const before = stamp(file)
  requireEvidence(before)
  const fd = openSync(file, "r")
  try {
    const parts: Buffer[] = []
    for (;;) {
      const chunk = Buffer.alloc(65536)
      const part = chunk.subarray(0, readSync(fd, chunk))
      const end = part.indexOf(10)
      parts.push(end < 0 ? part : part.subarray(0, end))
      if (end >= 0 || !part.length) break
    }
    const first = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)))
    requireEvidence(first?.type === "session_meta" && typeof first.payload?.cwd === "string" && first.payload.cwd && stamp(file) === before)
    return first
  } finally {
    closeSync(fd)
  }
}
