// GitHub API 한도로 조회하지 못했을 때의 대기(merge_queue.ts 머리 주석의 「한도 대기」).
// 여기는 기다리기만 한다. 다 기다린 뒤 무엇을 다시 판정할지는 부른 쪽(merge.ts, setup.ts)이 정한다.

import { GhRateLimit, rateLimitReset, withGhRateLimitErrors } from "../../lib/github/gh.ts"
import { reservedWhy } from "../../lib/github/gh-rate-limit.ts"
import { API_RESUME, API_WAIT } from "../../lib/queue/limit-wait.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import type { StepContext, StepState } from "./model.ts"
import { Stop } from "./model.ts"
import { turn } from "./pr.ts"
import { log, nap, refuseWhenStopping, resumeDelay } from "./runtime.ts"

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

export class LimitWaits {
  private count = 0
  // 늦게 풀리는 쪽의 시각(ms). 이 전의 거절은 count 로 세지 않는다. 풀릴 때마다 뒤로 밀려도 첫 대기에서 MAX_WAIT_MS 를 넘지 않는다
  private freeUntil = 0
  private freeLimit: number | undefined
  private uncounted = 0
  // 지금까지 들은 늦은 쪽 시각(ms) 가운데 가장 늦은 것
  private announced = 0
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

  // REST 와 GraphQL 이 모두 막혀 먼저 풀린다던 쪽만 다시 거절한 것이면, 늦은 쪽이 풀리기 전까지는 포기할 까닭이 없다
  private isFree(error: GhRateLimit, now: number): boolean {
    const later = error.laterResetAt
    if (later !== undefined && later > now) {
      this.freeLimit ??= now + MAX_WAIT_MS
      this.freeUntil = Math.max(this.freeUntil, Math.min(later, this.freeLimit))
    }
    return now < this.freeUntil && (this.asked || !this.state.limitGaveUp)
  }

  // 횟수로 세는 대기에서 한 번에 기다릴 늦은 쪽의 시각. 먼저 풀리는 쪽만 보면 그쪽의 되풀이 거절로 횟수를 다 쓴다.
  // 앞서 들은 시각이 오기도 전에 더 뒤로 밀렸으면 믿을 수 없는 시각이라 따라가지 않는다
  private laterReset(error: GhRateLimit, now: number): number | undefined {
    const later = error.laterResetAt
    if (later === undefined || later <= now) return undefined
    const slid = now < this.announced && later > this.announced
    this.announced = Math.max(this.announced, later)
    return slid ? undefined : later
  }

  // action 이 한도에 걸리면 풀리기를 기다렸다가 처음부터 다시 부른다. 다시 불러도 되는 일에만 쓴다. again 은 기다린 뒤에 다시 부른 것인지다
  async through<T>(what: string, action: (again: boolean) => T | Promise<T>): Promise<T> {
    for (let again = false; ; again = true) {
      try {
        const done = await withGhRateLimitErrors(async () => action(again))
        this.state.limitGaveUp = false
        return done
      } catch (error) {
        if (!(error instanceof GhRateLimit)) throw error
        await this.wait(error, what)
      }
    }
  }

  // 한도가 풀리는 시각까지 기다린다. what 은 거절된 일이다. 대기 횟수로 셌으면 참이다
  async wait(error: GhRateLimit, what: string): Promise<boolean> {
    const { stepContext, state, n } = this
    const now = Date.now()
    // 다른 서비스의 몫을 남기려고 쉰 조회는 GitHub 이 거절한 것이 아니다. 초기화 시각이 정해져 있어 포기할 까닭이 없으므로 횟수로 세지 않는다
    const early = this.isFree(error, now)
    const free = early || error.reserved !== undefined
    const step = free ? Math.min(this.uncounted++, BACKOFF_SEC.length - 1) : this.spend(what)
    const later = this.laterReset(error, now)
    const reset = (free ? undefined : later) ?? (error.reserved ? error.resetAt : resetOf(error, state.repoDir, now))
    // 풀린다던 시각이 지나고도 거절됐으면 그 시각만 믿지 않고 더 기다린다
    const backoff = now + (reset !== undefined && step === 0 ? 1 : BACKOFF_SEC[step]) * 1000
    // 늦은 쪽이 풀리면 그쪽으로 읽을 수 있으므로 그보다 오래 자지 않는다
    const least = early ? Math.min(backoff, this.freeUntil + 1000) : backoff
    // 같은 한도를 기다린 다른 큐와 한꺼번에 다시 시작하지 않게 풀리는 시각 뒤를 흩는다. 이미 요청한 머지의 확인과 뒤처리는 늦추지 않는다
    const opens = reset === undefined || reset <= now ? 0 : reset + 1000 + (this.asked ? 0 : resumeDelay(stepContext))
    const until = Math.min(Math.max(least, opens), now + MAX_WAIT_MS)
    const at = clock(until)
    // 한도 초과가 아니라 다른 서비스의 몫을 남기려고 쉬는 것이면 그렇게 알린다
    const cause = error.reserved ? `${reservedWhy(error.reserved)}(${error.resource}). 그래서` : `GitHub API 한도(${error.resource})로`
    log(
      `${API_WAIT} ${n} ${cause} ${what}하지 못했다. ${reset === undefined ? "초기화 시각을 몰라 " : ""}${at} 까지 기다린다(${early ? `${clock(this.freeUntil)} 전이라 횟수로 세지 않는다` : free ? "한도 초과가 아니라 횟수로 세지 않는다" : `${step + 1}/${LIMIT_WAITS}`})`,
    )
    // 머지를 요청한 것은 차례 PR 하나다. 뒤 PR 은 아직 판정하지 않았다. 묶음이면 묶음 PR 에 든 구성 PR 을 모두 요청한 것이다
    const requested = (pr: number) => pr === Number(n) || state.batching?.prs?.includes(pr) === true
    const next = (pr: number) => (this.asked && requested(pr) ? "머지 요청은 이미 보냈다. PR 상태를 먼저 확인한다" : "자동 머지를 켰으면 상주 루프가 다시 걸고, 아니면 이 PR 을 직접 다시 건다")
    state.waiting = state.remaining.map((pr) => ({
      pr,
      reason: `${error.reserved ? `다른 서비스의 GitHub 몫을 남기려고 ${at} 까지` : `GitHub API 한도가 ${at} 에 풀리기를`} 기다리다 머지 큐가 끝났다. ${next(pr)}`,
    }))
    turn(stepContext, state, TURN_PHASES.limit)
    for (let left = Math.ceil((until - now) / 1000); left > 0 && Date.now() < until; left -= NAP_SEC) {
      await nap(stepContext, Math.min(left, NAP_SEC, Math.max(0, until - Date.now()) / 1000))
      refuseWhenStopping(n)
    }
    state.waiting = []
    stepContext.limited?.()
    turn(stepContext, state, this.asked ? TURN_PHASES.merge : TURN_PHASES.start)
    log(`${API_RESUME} ${n} ${this.asked ? "머지됐는지 확인한다" : "처음부터 다시 판정한다"}`)
    return !free
  }
}
