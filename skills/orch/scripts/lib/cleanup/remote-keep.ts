import { isObject } from "../../core/json.ts"
import { waitTimeMs } from "../../core/step-ready.ts"
import { github } from "../github/port.ts"
import { parseUntil } from "./keep-until.ts"

const TAG = "orch-keep-branch"
const PREFIX = `<!-- ${TAG} `

export type RemoteKeepUntil = { forever: true } | { at: string } | { prs: number[] }
type Mark = { reason: string; until: RemoteKeepUntil }

function validPr(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0
}

export function parseRemoteUntil(text: string): RemoteKeepUntil | null {
  const condition = parseUntil(text)
  if (condition && "at" in condition) return { at: new Date(waitTimeMs(condition.at)!).toISOString() }
  const parts = text.split(",").map((part) => parseUntil(part.trim()))
  const prs = parts.flatMap((part) => (part && "pr" in part && validPr(part.pr) ? [part.pr] : []))
  return prs.length === parts.length ? { prs: [...new Set(prs)] } : null
}

function isUntil(value: unknown): value is RemoteKeepUntil {
  if (!isObject(value) || Object.keys(value).length !== 1) return false
  if (value.forever === true) return true
  if (typeof value.at === "string") {
    const time = Date.parse(value.at)
    return Number.isFinite(time) && new Date(time).toISOString() === value.at
  }
  return Array.isArray(value.prs) && value.prs.length > 0 && value.prs.every(validPr)
}

export function readRemoteKeep(body: string): { line: string; mark: Mark } | { error: string } | null {
  const markStart = /<!--\s*orch-keep-branch\b/
  if (!markStart.test(body)) return null
  const found = body.split("\n").filter((line) => markStart.test(line))
  if (found.length !== 1) return { error: "브랜치 남김 표시 형식을 읽지 못했다" }
  const line = found[0]
  const tag = line.trim()
  if (tag.startsWith(PREFIX) && tag.endsWith(" -->")) {
    try {
      const mark: unknown = JSON.parse(tag.slice(PREFIX.length, -4))
      if (isObject(mark) && typeof mark.reason === "string" && mark.reason.trim() && !/[\r\n]/.test(mark.reason) && isUntil(mark.until)) {
        return { line, mark: { reason: mark.reason, until: mark.until } }
      }
    } catch {
      // 해석하지 못한 표시도 정리에서는 남긴다.
    }
  }
  return { error: "브랜치 남김 표시 형식을 읽지 못했다" }
}

export function editRemoteKeep(body: string, current: { line: string } | null, next: Mark | null): string {
  const encoded = next ? JSON.stringify(next).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e") : ""
  const line = next ? `${PREFIX}${encoded} -->` : ""
  if (!current) return body ? `${body}\n${line}` : line
  const rows = body.split("\n")
  rows.splice(rows.indexOf(current.line), 1, ...(next ? [line] : []))
  return rows.join("\n")
}

export function remoteKeepReason(body: unknown, stateOf: (n: number) => string | undefined, now: number): string | null {
  if (typeof body !== "string") return "PR 본문을 읽지 못해 브랜치 남김 표시를 확인할 수 없다"
  const seen = readRemoteKeep(body)
  if (!seen) return null
  if ("error" in seen) return seen.error
  const { reason, until } = seen.mark
  if ("forever" in until) return `PR 에 남김 표시가 있다 (${reason}, 직접 풀 때까지)`
  if ("at" in until) {
    const time = Date.parse(until.at)
    if (time <= now) return null
    const kst = new Date(time).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })
    return `PR 에 남김 표시가 있다 (${reason}, ${kst} KST까지)`
  }
  const states = until.prs.map((n) => ({ n, state: stateOf(n) }))
  const unread = states.find(({ state }) => state !== "OPEN" && state !== "MERGED" && state !== "CLOSED")
  if (unread) return `PR 에 남김 표시가 있다 (${reason}). 기다리는 PR #${unread.n} 상태를 읽지 못했다`
  const closed = states.find(({ state }) => state === "CLOSED")
  if (closed) return `PR 에 남김 표시가 있다 (${reason}). 기다리는 PR #${closed.n} 이 머지 없이 닫혔다`
  const waiting = states.filter(({ state }) => state === "OPEN").map(({ n }) => `#${n}`)
  return waiting.length ? `PR 에 남김 표시가 있다 (${reason}, PR ${waiting.join(", ")} 머지까지)` : null
}

export function remotePrState(repo: string, n: number): string | undefined {
  try {
    const got = github().pulls.viewJson(n, "state", { cwd: repo, repoFromCwd: true, refresh: true, cache: false, lookup: "number-one" })
    return got.ok && typeof got.value?.state === "string" ? got.value.state : undefined
  } catch {
    return undefined
  }
}
