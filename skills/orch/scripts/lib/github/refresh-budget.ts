import { parseLedger, type Ledger, type Entry, type Observation } from "./refresh-budget.schema.ts"
// 새로 고침 전용 장부다. 일반 머지와 CI 감시는 이 잠금을 잡지 않는다.
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { locked } from "../flock.ts"
import { outside } from "./outside.ts"
import { splitHeaders } from "./gh-etag.ts"
import { activeMark, headerResetAt, HEADER_SHARE, leastRemaining, machineAccountKey, machineGhDir, markUntil, rateLimitOutput, readBudget, readMarks } from "./gh-rate-limit.ts"

export const HOUR = 3600000
// 호출 한도를 끈 GitHub Enterprise 서버에서 자체 상한(1%)을 셈하는 기준이다. github.com 의 기본 GraphQL 한도와 같게 둔다
const UNLIMITED_BASE = 5000

export type Page = { data?: Record<string, unknown>; errors?: { path?: unknown[]; type?: string; message?: string }[] }

export class Deferred extends Error {}

// GitHub 가 조회를 거절했다. 회차를 모두 멈춘다
export class Refused extends Error {}

// 다른 회차가 쓰는 중이라 부르지 못했다. 차례를 지키려면 가까운 틱에서 다시 시도해야 한다
export class Busy extends Deferred {}

// 자동 실행이 Busy 로 끝났음을 부모에게 알리는 종료 코드
export const BUSY_EXIT = 75

// 회차 잠금과 호출 잠금을 기다린 시간도 시한에 포함한다.
export function lockBefore<T>(file: string, deadline: number, fn: () => T, clock = Date.now) {
  const ms = deadline - clock()
  if (ms <= 0) throw new Deferred("실행 시한")
  let timer: ReturnType<typeof setTimeout> | undefined
  return locked(file, fn, {
    stopped: () => false,
    add: (wake) => {
      timer = setTimeout(wake, ms)
    },
    remove: () => clearTimeout(timer),
    error: () => new Busy("잠금 대기 시한"),
  })
}

export function canReserve(entries: Entry[], budget: Observation, account: string, now: number, points: number) {
  const recent = entries.filter((e) => now - e.at < HOUR)
  const limit = recent.reduce((v, e) => Math.min(v, e.limit), budget.limit)
  const spent = recent.reduce((v, e) => v + e.points, 0)
  // 공유 관측값이 최대 5분 전이므로 그 뒤 예약을 모두 차감한다.
  const pending = recent.filter((e) => e.account === account && now - e.at <= HEADER_SHARE.ms).reduce((v, e) => v + e.points, 0)
  return budget.reset * 1000 > now && limit > 0 && spent + points <= Math.floor(limit / 100) && budget.remaining - pending - points >= budget.limit / 10
}

// 호출 한도는 호스트마다 다르므로 장부도 호스트마다 나눈다
export function refreshBudget(repo: string, id: string, deadline: number, begin: () => void, root = machineGhDir(), clock = Date.now, host = "github.com") {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = join(root, "refresh-" + host + ".json")
  const account = machineAccountKey(process.env)
  const stats = { graphql: 0, points: 0, rest: 0 }
  let started = false
  // GitHub Enterprise 는 호출 한도를 끌 수 있다. 그때 rate_limit 은 404 이고 GraphQL 의 rateLimit 은 null 이다
  let unlimited = false
  let observed: Observation | undefined
  let observedAt = 0
  const left = () => {
    const ms = deadline - clock()
    if (ms <= 0) throw new Deferred("실행 시한")
    return ms
  }
  async function query(text: string, shape: string, connections: number): Promise<Page> {
    return lockBefore(
      file + ".lock",
      deadline,
      () => {
        const now = clock()
        left()
        const book: Ledger = existsSync(file) ? parseLedger(readFileSync(file, "utf8")) : { entries: [], queue: [], pause: 0, last: 0, blocked: [] }
        const save = () => writeFileAtomic(file, JSON.stringify(book), { mode: 0o600 })
        book.entries = book.entries.filter((e) => now - e.at < HOUR)
        book.queue = book.queue.filter((e) => now - e.at < 180000)
        if (book.pause > now || book.blocked.includes(shape) || ["graphql", "core"].some((r) => activeMark(readMarks(root), account, host, r, now))) throw new Deferred("GitHub 조회 중단 표시")
        if (!started && !book.queue.some((e) => e.id === id)) book.queue.push({ id, at: now })
        if ((!started && book.queue[0].id !== id) || (book.last > 0 && now - book.last < 1000 && !started)) {
          save()
          throw new Busy("다른 저장소 차례")
        }
        if (!started) book.queue.shift()
        function call(q: string | null) {
          left()
          if (!started) {
            begin()
            started = true
          }
          book.last = clock()
          save()
          if (q === null) stats.rest++
          else stats.graphql++
          const response = outside().refreshPage(q, repo, left(), host)
          const { head, body } = splitHeaders(response.stdout)
          const failure = head + "\n" + response.stderr
          let page
          try {
            page = JSON.parse(body)
          } catch {
            page = null
          }
          const errors: Page["errors"] = page?.errors
          if (
            rateLimitOutput(failure) ||
            /^HTTP\/\S+ (403|429)/.test(head) ||
            errors?.some((e) => e.type === "RATE_LIMITED" || rateLimitOutput(e.message ?? "")) ||
            (!page?.data && rateLimitOutput(body))
          ) {
            book.pause = markUntil(headerResetAt(head, clock()), clock())
            save()
            throw new Refused("GitHub가 조회를 거절해 이번 회차를 중단했다")
          }
          if (q === null && host !== "github.com" && /^HTTP\/\S+ 404/.test(head) && /rate limiting is not enabled/i.test(String(page?.message))) {
            unlimited = true
            return { resources: { graphql: { limit: UNLIMITED_BASE, remaining: UNLIMITED_BASE, reset: (clock() + HOUR) / 1000 } } }
          }
          if (!page || (response.code !== 0 && !page.data)) {
            const scope = errors?.some((e) => e.type === "INSUFFICIENT_SCOPES")
            throw new Error(scope ? "gh 토큰의 권한이 부족하다. Project 조회에는 read:project 가 필요하다" : "GitHub 응답을 확인하지 못했다")
          }
          return page
        }
        const shared = leastRemaining(readBudget(root, account, host, now), readBudget(root, account, host, now, HEADER_SHARE), now).graphql
        if (!observed || observed.reset * 1000 <= now || now - observedAt >= 60000) {
          observed = shared ? { limit: Number(shared.limit), remaining: Number(shared.remaining), reset: Number(shared.reset) } : call(null).resources?.graphql
          observedAt = now
        }
        if (!observed || ![observed.limit, observed.remaining, observed.reset].every(Number.isFinite)) throw new Deferred("남은 한도 미확인")
        const budget = { ...observed, limit: Math.min(observed.limit, shared?.limit ?? Infinity), remaining: Math.min(observed.remaining, shared?.remaining ?? Infinity) }
        const points = Math.max(1, Math.ceil(connections / 100)) + 1
        if (!canReserve(book.entries, budget, account, clock(), points)) {
          if (budget.limit > 0 && !book.entries.some((e) => e.limit === budget.limit && e.points === 0 && e.at > now - 60000)) book.entries.push({ at: now, account, points: 0, limit: budget.limit })
          save()
          throw new Deferred("시간당 예산 또는 남은 한도 부족")
        }
        const entry = { at: clock(), points, account, limit: budget.limit }
        book.entries.push(entry)
        const page = call(text)
        const rate = page.data?.rateLimit
        // 한도가 없는 서버는 비용을 알려주지 않는다. 예약한 값을 그대로 센다
        if (unlimited && rate === null) {
          stats.points += points
          save()
          left()
          return page
        }
        if (!Number.isSafeInteger(rate?.cost) || rate.cost < 0) throw new Error("GitHub 조회 비용 미확인")
        entry.points = rate.cost
        stats.points += rate.cost
        if (rate.cost > points) book.blocked.push(shape)
        if (rate.limit > 0 && Number.isFinite(rate.remaining) && Number.isFinite(Date.parse(rate.resetAt))) {
          entry.limit = Math.min(entry.limit, rate.limit)
          observed = { limit: rate.limit, remaining: rate.remaining, reset: Date.parse(rate.resetAt) / 1000 }
          observedAt = clock()
        }
        save()
        if (rate.cost > points) throw new Error("예약보다 큰 조회 비용")
        left()
        return page
      },
      clock,
    )
  }
  return { query, stats }
}
