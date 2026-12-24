// GitHub API 한도로 조회하지 못했을 때의 대기(merge_queue.ts 머리 주석의 「한도 대기」).
// 여기는 기다리기만 한다. 다 기다린 뒤 무엇을 다시 판정할지는 부른 쪽(merge.ts, setup.ts)이 정한다.

import { apiHostname, GhRateLimit, rateLimitReset } from "../../lib/github/gh.ts"
import { github } from "../../lib/github/port.ts"
import { API_RESUME, API_WAIT } from "../../lib/queue/limit-wait.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import type { StepContext, StepState } from "./model.ts"
import { Stop } from "./model.ts"
import { turn } from "./pr.ts"
import { log, nap, refuseWhenStopping } from "./runtime.ts"

// 대기 하나의 상한. GitHub 의 기본 한도는 1시간마다 풀린다
const MAX_WAIT_MS = 60 * 60_000
// 초기화 시각을 모르거나 풀린 뒤에도 거절됐을 때 기다리는 초. 차례로 늘린다. 이 수만큼만 기다리고 포기한다
const BACKOFF_SEC = [60, 120, 240]
export const LIMIT_WAITS = BACKOFF_SEC.length
// 한 번에 자는 초. 자는 사이 받은 신호를 늦지 않게 보고, 컴퓨터가 잠들었다 깨면 시계로 남은 시간을 다시 잰다
const NAP_SEC = 60

// 기다려도 계속 거절돼 포기했다
export class LimitStop extends Stop {}

const two = (value: number) => String(value).padStart(2, "0")
function clock(ms: number): string {
  const at = new Date(ms)
  return `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`
}

function resetOf(error: GhRateLimit, cwd: string, now: number): number | undefined {
  try {
    return rateLimitReset(error, cwd, now)
  } catch (failure) {
    // 한도 조회까지 거절되면 시각을 모르는 것으로 본다
    if (failure instanceof GhRateLimit) return undefined
    throw failure
  }
}

// 기다린 뒤에도 한도가 0 일 때 응답 헤더의 초기화 시각(ms). 한도가 남았거나 모르면 undefined 다.
// gh pr view 의 거절에는 헤더가 없고 gh api rate_limit 은 한도가 남았다고 답할 때가 있어, 첫 시각이 60초 뒤로 짐작한 값일 수 있다.
// 짧은 시간에 몰린 요청의 한도(secondary)는 이 헤더에 나오지 않는다
function stillLimitedUntil(error: GhRateLimit, cwd: string): number | undefined {
  const { resource } = error
  if (error.secondary || (resource !== "graphql" && resource !== "core")) return undefined
  try {
    const got = github().checks.rateLimitHeaders(apiHostname(error.host, cwd), resource, { cwd })
    return got.ok && got.value?.remaining === 0 ? got.value.reset * 1000 : undefined
  } catch (failure) {
    if (failure instanceof GhRateLimit) return failure.resetAt
    throw failure
  }
}

export class LimitWaits {
  private count = 0
  private readonly stepContext: StepContext
  private readonly state: StepState
  // STOP 줄의 PR 번호. 큐의 시작 준비에서는 `시작 준비` 다
  private readonly n: string
  // 머지 요청을 보낸 뒤의 확인이다. 앞 PR 이 포기했어도 기다린다
  private readonly asked: boolean

  constructor(stepContext: StepContext, state: StepState, n: string, asked = false) {
    this.stepContext = stepContext
    this.state = state
    this.n = n
    this.asked = asked
  }

  // 대기 한 번을 센다. 상한을 넘었거나, 앞 PR 이 끝까지 기다려도 풀리지 않았고 그 뒤로 성공한 판정이 없으면 LimitStop 을 던진다
  spend(what: string): number {
    if (this.count >= LIMIT_WAITS || (this.state.limitGaveUp && !this.asked)) {
      const waited = this.count > 0 ? `${this.count}번 기다렸지만` : "앞 PR 에서 기다렸지만"
      this.state.limitGaveUp = true
      throw new LimitStop(`${this.n} GitHub API 한도로 ${what}하지 못했다. ${waited} 계속 거절됐다`)
    }
    return this.count++
  }

  // 한도가 풀리는 시각까지 기다린다. what 은 거절된 일이다
  async wait(error: GhRateLimit, what: string): Promise<void> {
    const { stepContext, state, n } = this
    const step = this.spend(what)
    const now = Date.now()
    const reset = resetOf(error, state.repoDir, now)
    // 풀린다던 시각이 지나고도 거절됐으면 그 시각만 믿지 않고 더 기다린다
    const least = now + (reset !== undefined && step === 0 ? 1 : BACKOFF_SEC[step]) * 1000
    const latest = now + MAX_WAIT_MS
    let until = Math.min(Math.max(least, (reset ?? 0) + 1000), latest)
    // 머지를 요청한 것은 차례 PR 하나다. 뒤 PR 은 아직 판정하지 않았다
    const next = (pr: number) => (this.asked && pr === Number(n) ? "머지 요청은 이미 보냈다. PR 상태를 먼저 확인한다" : "자동 머지를 켰으면 상주 루프가 다시 걸고, 아니면 이 PR 을 직접 다시 건다")
    for (let from = now, unknown = reset === undefined; ; unknown = false) {
      const at = clock(until)
      log(`${API_WAIT} ${n} GitHub API 한도(${error.resource})로 ${what}하지 못했다. ${unknown ? "초기화 시각을 몰라 " : ""}${at} 까지 기다린다(${step + 1}/${LIMIT_WAITS})`)
      state.waiting = state.remaining.map((pr) => ({ pr, reason: `GitHub API 한도가 ${at} 에 풀리기를 기다리다 머지 큐가 끝났다. ${next(pr)}` }))
      turn(stepContext, state, TURN_PHASES.limit)
      for (let left = Math.ceil((until - from) / 1000); left > 0 && Date.now() < until; left -= NAP_SEC) {
        await nap(stepContext, Math.min(left, NAP_SEC, Math.max(0, until - Date.now()) / 1000))
        refuseWhenStopping(n)
      }
      // 아직 풀리지 않았으면 횟수를 더 쓰지 않고 새로 안 시각까지 이어 기다린다. 다른 프로세스가 짐작해 적은 시각일 수도 있어 그 뒤에 다시 본다
      const later = until < latest ? stillLimitedUntil(error, state.repoDir) : undefined
      if (later === undefined || later <= until) break
      from = until
      until = Math.min(later + 1000, latest)
    }
    state.waiting = []
    turn(stepContext, state, this.asked ? TURN_PHASES.merge : TURN_PHASES.start)
    log(`${API_RESUME} ${n} ${this.asked ? "머지됐는지 확인한다" : "처음부터 다시 판정한다"}`)
  }
}
