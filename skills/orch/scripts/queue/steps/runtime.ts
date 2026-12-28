// 머지 큐의 출력과 명령 실행 도우미.

import { statSync } from "node:fs"
import type { FireResult } from "../../lib/coordinator/events.ts"
import { addNext, mergeNext } from "../../lib/help/queue.ts"
import type { Rule } from "../../lib/output.ts"
import { emit } from "../../lib/output.ts"
import type { RunResult } from "../../lib/proc.ts"
import { NO_LIMIT_MS, run, stopping } from "../../lib/proc.ts"
import { ghBudgetSlowdown } from "../../lib/github/gh.ts"
import { resumeSpread, slowdownLine } from "../../lib/github/gh-rate-limit.ts"
import { restReleasing } from "../../lib/state-layout.ts"
import type { StepContext } from "./model.ts"
import { Stop } from "./model.ts"

// 짧은 출력(진입점의 orch queue run, merge-with-finish 가 이어 준 신호)의 줄 규칙. 시각 붙은 진행 줄은 머지 결과만 남긴다.
// 상주 루프는 이 스크립트를 경로로 불러 로그 끝 줄을 읽으므로 지금 출력 그대로다(lib/output.ts 머리 주석)
const SHORT_RULES: Rule[] = [
  [/^\d\d:\d\d (QUEUE-WAIT.*)/, (m) => m[1]],
  // 체크와 봇 리뷰를 기다리는 동안의 진행 줄(steps/checks.ts 의 WAIT_NOTE_SEC). 출력 없이 오래 멈춘 것처럼 보이지 않게 남긴다
  [/^\d\d:\d\d ((?:CHECK|REVIEW)-WAIT .*)/, (m) => m[1]],
  [/^\d\d:\d\d (BOT-REVIEW-REQUEST .*)/, (m) => m[1]],
  // GitHub API 한도가 풀리기를 기다리고 다시 판정하는 줄(steps/limit.ts)
  [/^\d\d:\d\d (API-(?:WAIT|RESUME) .*)/, (m) => m[1]],
  // 남은 GitHub 한도가 낮아 대기 간격을 늘린 까닭(slowedPoll). 사람이 왜 느린지 알게 한다
  [/^\d\d:\d\d (GH-SLOWDOWN .*)/, (m) => m[1]],
  // 봇 리뷰 요청을 건너뛴 까닭(steps/review.ts). worker 가 재리뷰를 기다릴지 정하는 데 쓴다
  [/^\d\d:\d\d (REVIEW-REQUEST-SKIP .*)/, (m) => m[1]],
  [/^\d\d:\d\d (REVIEW-CAP-EXCEEDED .*)/, (m) => m[1]],
  [/^\d\d:\d\d (REVIEW-CAP-ACK .*)/, (m) => m[1]],
  [/^\d\d:\d\d (REVIEW-CAP .*)/, (m) => m[1]],
  [/^\d\d:\d\d (\d+) (?:이미 )?MERGED$/, (m) => `MERGED ${m[1]}`],
  [/^\d\d:\d\d /, () => null],
  [/^경고: (.*)/, (m) => `WARN ${m[1]}`],
]

export function now(): string {
  const d = new Date()
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

// 보류에서 멈추는 큐면 STOP 줄의 `다음:` 이 뒤 PR 까지 다시 걸라고 말한다
let stopsOnHold = false

export function stopOnHold(value: boolean): void {
  stopsOnHold = value
}

export function out(line: string): void {
  emit(addNext(line, mergeNext(stopsOnHold)), SHORT_RULES)
}

export function log(message: string): void {
  out(`${now()} ${message}`)
}

// Python 의 rstrip("\n") 과 같다. 끝의 줄바꿈만 지운다
export function chomp(text: string): string {
  return text.replace(/\n+$/, "")
}

const two = (value: number) => String(value).padStart(2, "0")

export function clock(ms: number): string {
  const at = new Date(ms)
  return `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`
}

// 한도가 풀린 뒤 더 기다릴 시간(ms). 사람이 터미널에서 직접 부른 명령은 바로 이어 간다. 가짜 시계로 도는 테스트는 stepContext.resumeSpread 로 준다
export function resumeDelay(stepContext: StepContext): number {
  if (stepContext.resumeSpread) return stepContext.resumeSpread()
  return stepContext.sleepScale === 1 && !process.stdout.isTTY && !process.stderr.isTTY ? resumeSpread() : 0
}

export async function nap(stepContext: StepContext, seconds: number): Promise<void> {
  const sleep = Math.min(seconds, stepContext.waitLeft?.() ?? Infinity)
  stepContext.slept?.(sleep)
  const clear = sleep > 0 && stepContext.sleepScale > 0 ? stepContext.recordWait?.() : undefined
  try {
    await restReleasing(sleep * stepContext.sleepScale * 1000, (ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  } finally {
    clear?.()
  }
}

// 자동 대기의 조회 간격에 남은 GitHub 한도 배수(lib/github/gh.ts 의 ghBudgetSlowdown)를 곱한다. 한도가 넉넉하면 그대로다.
// 배수가 바뀔 때만 GH-SLOWDOWN 한 줄을 낸다. 같은 줄을 대기마다 되풀이하지 않으려는 것이다
export function slowedPoll(stepContext: StepContext, cwd: string, seconds: number): number {
  const slowdown = ghBudgetSlowdown(cwd)
  if (slowdown.factor !== (stepContext.slowdown ?? 1)) log(slowdownLine(slowdown, "조회"))
  stepContext.slowdown = slowdown.factor
  return seconds * slowdown.factor
}

export function stop(message: string): never {
  throw new Stop(message)
}

// `--required A,B` 처럼 쉼표로 이은 값을 이름으로 나눈다. 쉼표가 든 이름 하나는 나누지 않는 `--required-check` 로 받는다
export function splitNames(value: string): string[] {
  return value.split(",").filter((x) => x)
}

export function isDigits(text: string): boolean {
  return /^[0-9]+$/.test(text)
}

export function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

export function git(...args: string[]): RunResult {
  return run(["git", ...args], { timeoutMs: NO_LIMIT_MS })
}

// 결과 줄과 STOP 이유에 쓰는 실패 표시. 종료 코드가 없으면 시간 초과나 잠금 실패다
export function failLabel(r: FireResult): string {
  if (r.code !== null) return String(r.code)
  return r.result === "timeout" ? "timeout" : "lock"
}

export function failed(r: FireResult): boolean {
  return r.result === "fail" || r.result === "timeout"
}

// 신호를 받아 끝내는 중이면 쓰는 호출을 하지 않고 그 PR 을 멈춘다. 처리기가 자식을 끊는 유예 동안에도 큐는 이어 돌아,
// TERM 을 받고 0 으로 끝난 핸들러 뒤에 머지가 나갈 수 있기 때문이다
export function refuseWhenStopping(n: string): void {
  const signal = stopping()
  if (signal) stop(`${n} ${signal} 를 받아 끝내는 중이라 멈춘다`)
}
