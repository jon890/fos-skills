// 시작 전에 잠깐의 문제로 거절된 띄우기를 대기열에 남기는 규칙이다.
// 결과 줄  띄우기(worker/launch-worker.ts)가 대기열이 다시 부른 실행에서만 stderr 에 `LAUNCH-RETRY <JSON>` 을 낸다. worker-start 를 부르기 전에만 낸다.
//          이유를 아는 쪽이 원인을 가른다. 대기열(loop/steps/launch-queue.ts)은 이 줄만 읽고 사람이 읽는 오류 문장은 해석하지 않는다.
// 대상     network 는 연결 거절, 시간 초과, 이름 찾기 실패, GitHub 나 git 원격의 5xx 다. busy 는 요청이 잦다는 거절, limit 은 초기화 시각을 아는 사용 한도다.
// 간격     RETRY_DELAYS_MS 의 수만큼만 다시 시도한다. 초기화 시각(resetAt)을 알면 그때까지 기다리고 횟수로 세지 않는다.
//          맥 계정의 사용 한도는 초기화권이나 계정 전환으로 먼저 풀릴 수 있어 LIMIT_RECHECK_MS 마다 다시 본다.
// 이어 띄우기  새 워크트리를 만든 뒤 거절됐으면 같은 --name 으로 다시 만들 수 없다. args 와 worktree 가 있으면 대기 항목을 그 값으로 바꾼다.
import { isObject } from "../../core/json.ts"
import { rateLimitedAt, rateLimitOutput, UNKNOWN_RESET_MS } from "../github/gh-rate-limit.ts"
import { ghTransportError } from "../github/gh-tick.ts"
import type { GhFailure } from "../github/port.ts"
import type { RunResult } from "../proc.ts"
import type { RetryWait } from "./launch-wait-row.ts"

export const LAUNCH_RETRY = "LAUNCH-RETRY"
export const RETRY_DELAYS_MS = [1, 2, 5, 10, 20].map((minutes) => minutes * 60_000)

export const LIMIT_RECHECK_MS = 15 * 60_000

export type LaunchRetry = { cause: "network" | "busy" | "limit"; reason: string; resetAt?: number; args?: string[]; worktree?: string }

const REASON_MAX = 300
const NETWORK =
  /Could not resolve host|Temporary failure in name resolution|Name or service not known|nodename nor servname|Connection refused|(?:Connection|Operation) timed out|Connection (?:closed|reset) by |SSL_ERROR_SYSCALL|Network is unreachable|No route to host|Failed to connect to|Couldn't connect to server/i
// SSH 인증 거절. 뒤따르는 `Connection closed by …` 는 끊김이 아니라 거절의 결과다
const DENIED = /Permission denied/i
const SERVER_ERROR = /\bHTTP(?:\/[\d.]+)?\s+5\d\d\b|returned error: 5\d\d\b/i
const TOO_MANY = /returned error: 429\b/i

// git 이나 gh 의 실패 글에서 잠깐의 문제를 가린다. 아니면 null 이다
export function transientOf(text: string, now = Date.now()): LaunchRetry | null {
  const lines = text.split("\n").map((line) => line.trim())
  const reasonOf = (test: (line: string) => boolean) => (lines.find(test) ?? text.trim()).slice(0, REASON_MAX)
  const limited = (line: string) => rateLimitOutput(line) !== null || rateLimitedAt(line) !== undefined || TOO_MANY.test(line)
  if (limited(text)) {
    const until = rateLimitedAt(text)
    // 초기화 시각을 모르면 gh 호출이 UNKNOWN_RESET_MS 뒤를 적는다. 그 짐작은 아는 시각으로 치지 않아야 끝없이 다시 시도하지 않는다
    return { cause: "busy", reason: reasonOf(limited), ...(until !== undefined && until - now > UNKNOWN_RESET_MS ? { resetAt: until } : {}) }
  }
  if (DENIED.test(text)) return null
  const network = (line: string) => SERVER_ERROR.test(line) || NETWORK.test(line) || ghTransportError(line)
  return lines.some(network) ? { cause: "network", reason: reasonOf(network) } : null
}

// 실패한 git 호출의 판정. 시간 초과는 출력이 없어도 잠깐의 문제다
export function gitTransient(result: RunResult): LaunchRetry | null {
  if (result.code === 0) return null
  return transientOf(result.stderr) ?? (result.timedOut ? { cause: "network", reason: "git 원격이 제한 시간 안에 답하지 않았다" } : null)
}

// 실패한 gh 호출을 적은 글의 판정. failure 는 그 호출의 실패 종류다. 시간 초과는 글에 원인이 없어도 잠깐의 문제다
export function ghTransient(text: string, failure?: GhFailure["kind"]): LaunchRetry | null {
  return transientOf(text) ?? (failure === "timeout" ? { cause: "network", reason: text.trim().slice(0, REASON_MAX) } : null)
}

export const retryLine = (retry: LaunchRetry): string => `${LAUNCH_RETRY} ${JSON.stringify(retry)}`

// 실행이 낸 결과 줄. 없거나 꼴이 틀리면 null 이라 구분하지 못한 실패로 다룬다
export function readRetry(stderr: string): LaunchRetry | null {
  const line = stderr
    .split("\n")
    .filter((entry) => entry.startsWith(`${LAUNCH_RETRY} `))
    .at(-1)
  if (!line) return null
  try {
    const value: unknown = JSON.parse(line.slice(LAUNCH_RETRY.length + 1))
    if (!isObject(value) || typeof value.reason !== "string" || !["network", "busy", "limit"].includes(String(value.cause))) return null
    const reset = value.resetAt
    if (value.cause === "limit" && !Number.isFinite(reset)) return null
    const again = Array.isArray(value.args) && value.args.every((arg) => typeof arg === "string") && typeof value.worktree === "string"
    return {
      cause: value.cause as LaunchRetry["cause"],
      reason: value.reason,
      ...(Number.isFinite(reset) ? { resetAt: reset as number } : {}),
      ...(again ? { args: value.args as string[], worktree: value.worktree as string } : {}),
    }
  } catch {
    return null
  }
}

// 다음에 다시 시도할 때. 횟수를 다 썼으면 null 이다
export function nextRetry(previous: RetryWait | undefined, retry: LaunchRetry, now: number): RetryWait | null {
  const count = previous?.count ?? 0
  // 이미 지난 초기화 시각은 믿을 수 없다. 횟수로 세어 쉬지 않고 다시 시도하지 않게 한다
  if (retry.resetAt !== undefined && retry.resetAt > now) {
    const wait = { count, reason: retry.reason, reset: true as const }
    return retry.cause === "limit" ? { ...wait, at: Math.min(retry.resetAt, now + LIMIT_RECHECK_MS), limitResetAt: retry.resetAt } : { ...wait, at: retry.resetAt }
  }
  if (count >= RETRY_DELAYS_MS.length) return null
  return { count: count + 1, at: now + RETRY_DELAYS_MS[count], reason: retry.reason }
}

export const retryWaiting = (row: { retry?: RetryWait }, now: number): boolean => row.retry !== undefined && row.retry.at > now

// 맥 계정의 사용 한도가 풀리기를 기다리는 항목. 클라우드에서는 그 전에도 시작할 수 있다
export const limitWaiting = (row: { retry?: RetryWait }): boolean => row.retry?.limitResetAt !== undefined

// 30분 대기 알림의 막는 이유
export function retryText(retry: RetryWait): string {
  if (retry.limitResetAt !== undefined) {
    const every = LIMIT_RECHECK_MS / 60_000
    return `맥의 사용 한도가 풀리기를 기다린다(초기화 시각 ${new Date(retry.limitResetAt).toISOString()}, 먼저 풀릴 수 있어 ${every}분마다 확인). 마지막 이유: ${retry.reason}`
  }
  const order = retry.reset ? "초기화 시각을 기다려 횟수로 세지 않음" : `${retry.count}번째`
  return `잠깐의 문제로 다시 시도한다(${order}, 다음 시각 ${new Date(retry.at).toISOString()}). 마지막 이유: ${retry.reason}`
}
