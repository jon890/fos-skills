import { parseLedger, type Ledger, type Entry, type Observation, type Waiting } from "./refresh-budget.schema.ts"
// 새로 고침 전용 장부다. 일반 머지와 CI 감시는 이 잠금을 잡지 않는다.
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { locked } from "../flock.ts"
import { outside } from "./outside.ts"
import type { RunResult } from "../proc.ts"
import { splitHeaders } from "./gh-etag.ts"
import { queryKind, readOnly } from "./gh-budget.ts"
import { recordResponse, reserveHold } from "./gh-counters.ts"
import { activeMark, headerResetAt, HEADER_SHARE, leastRemaining, machineAccountKey, machineGhDir, markUntil, rateLimitOutput, readBudget, readMarks, reservedLine } from "./gh-rate-limit.ts"
import { storedGitHubLogin } from "./gh-options.ts"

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

type Resource = "graphql" | "core"

// 이슈의 조건을 읽는 조회(lib/board/issue-conditions.ts)는 시간당 예산의 절반까지만 쓴다. 보드와 PR 을 맞추는 조회의 몫을 남긴다
export function shareLeft(entries: Entry[], share: Entry["share"], limit: number, now: number, points: number): boolean {
  if (!share) return true
  const spent = entries.filter((e) => e.share === share && now - e.at < HOUR).reduce((v, e) => v + e.points, 0)
  return spent + points <= Math.floor(limit / 200)
}

const tag = (resource: Resource) => (resource === "core" ? { resource } : {})
const resourceOf = (e: Entry): Resource => e.resource ?? "graphql"

// uncounted 면 시간당 1% 의 상한은 보지 않고, 실제로 남은 한도만 본다
export function canReserve(entries: Entry[], budget: Observation, account: string, now: number, points: number, resource: Resource = "graphql", uncounted = false) {
  const recent = entries.filter((e) => now - e.at < HOUR && resourceOf(e) === resource)
  const limit = recent.reduce((v, e) => Math.min(v, e.limit), budget.limit)
  const spent = recent.reduce((v, e) => v + (e.uncounted ? 0 : e.points), 0)
  // 공유 관측값이 최대 5분 전이므로 그 뒤 예약을 모두 차감한다.
  const pending = recent.filter((e) => e.account === account && now - e.at <= HEADER_SHARE.ms).reduce((v, e) => v + e.points, 0)
  return budget.reset * 1000 > now && limit > 0 && (uncounted || spent + points <= Math.floor(limit / 100)) && budget.remaining - pending - points >= budget.limit / 10
}

// 사람이 부른 회차가 차례를 다시 묻는 간격과, 묻지 않은 지 이만큼 지나면 끝난 것으로 보는 시간
const MANUAL_POLL_MS = 500
const MANUAL_GONE_MS = 5000

// 지금 기다리는 사람의 회차가 있으면 그 가운데 먼저 온 쪽이, 없으면 맨 앞의 회차가 차례다.
// 자동 회차는 다음 틱에야 다시 묻는다. 사람이 그 틱까지 기다리면 시한을 넘기므로 먼저 보낸다. 자동 회차의 순서는 그대로 남는다
const turn = (queue: Waiting[], now: number) => (queue.find((e) => e.manual && now - e.at < MANUAL_GONE_MS) ?? queue.find((e) => !e.manual))?.id

// 몫을 남기려고 쉴 수 있는 조회. asked 는 같은 조회를 알아보는 값이다(gh-counters.ts 의 ReserveQuery)
type Read = { kind: string; asked: unknown }
const GRAPHQL_KIND = "api graphql"

export type RestAnswer = { status: number; body: unknown }

// 쓰기를 보내기 직전에 장부 잠금 안에서 보는 것. after 는 보낸 뒤 이어서 할 호출이고, 그만큼의 시간과 몫이 없으면 보내지 않는다.
// ready 는 맨 나중에 부르고, 던지면 보내지 않는다. 잠금을 기다리는 사이 바뀐 설정을 본다
export type Gate = { after?: { ms: number; shape: string; points: number; rest: number; share?: Entry["share"] }; ready?: () => void }

// sure 면 share 의 몫이 찼어도 보내고 그 몫에 센다. 시간당 1% 의 상한과 실제 남은 한도는 그대로 지킨다
type Extra = { share?: Entry["share"]; sure?: boolean; gate?: Gate }

// 접속 수로 예약하는 GraphQL 점수
export const pointsOf = (connections: number): number => Math.max(1, Math.ceil(connections / 100)) + 1

export type RefreshBudget = ReturnType<typeof refreshBudget>

// wait 이 참이면 다른 저장소가 조회하는 동안 시한까지 차례를 기다린다. 사람이 부른 회차만 준다.
// 호출 한도는 호스트마다 다르므로 장부도 host 마다 나눈다.
// uncounted 는 사람이 부른 되돌리기만 준다. 시간당 상한이 찼다고 잘못 넣은 체크를 못 빼는 일이 없게 한다. 실제 남은 한도와 중단 표시, 차례는 그대로 지킨다
export function refreshBudget(
  repo: string,
  id: string,
  deadline: number,
  begin: () => void,
  root = machineGhDir(),
  clock = Date.now,
  wait = false,
  pause: (ms: number) => Promise<unknown> = sleep,
  host = "github.com",
  uncounted = false,
  hostLoginOnly = false,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = join(root, "refresh-" + host + ".json")
  const account = machineAccountKey(hostLoginOnly ? { ...process.env, ...storedGitHubLogin } : process.env)
  const stats = { graphql: 0, points: 0, rest: 0 }
  let started = false
  let observed: Partial<Record<Resource, Observation>> = {}
  let observedAt = 0
  const left = () => {
    const ms = deadline - clock()
    if (ms <= 0) throw new Deferred("실행 시한")
    return ms
  }

  // 호출 하나를 예약하고 보낸다. send 는 장부 잠금 안에서 요청 하나를 보내고 결과를 해석한다. read 는 다른 서비스의 몫을 남기려고 쉴 수 있는 조회이고 쓰기에는 없다
  async function reserved<T>(resource: Resource, points: number, shape: string, read: Read | null, send: (book: Ledger, entry: Entry, save: () => void) => T, extra: Extra = {}): Promise<T> {
    for (;;) {
      try {
        return await lockBefore(file + ".lock", deadline, () => attempt(resource, points, shape, read, send, extra), clock)
      } catch (error) {
        if (!wait || started || !(error instanceof Busy) || clock() + MANUAL_POLL_MS >= deadline) throw error
        await pause(MANUAL_POLL_MS)
      }
    }
  }

  function attempt<T>(resource: Resource, points: number, shape: string, read: Read | null, send: (book: Ledger, entry: Entry, save: () => void) => T, { share, sure, gate }: Extra): T {
    const now = clock()
    left()
    const book: Ledger = existsSync(file) ? parseLedger(readFileSync(file, "utf8")) : { entries: [], queue: [], pause: 0, last: 0, blocked: [] }
    const save = () => writeFileAtomic(file, JSON.stringify(book), { mode: 0o600 })
    book.entries = book.entries.filter((e) => now - e.at < HOUR)
    book.queue = book.queue.filter((e) => now - e.at < (e.manual ? MANUAL_GONE_MS : 180000))
    if (book.pause > now || book.blocked.includes(shape) || ["graphql", "core"].some((r) => activeMark(readMarks(root), account, host, r, now))) throw new Deferred("GitHub 조회 중단 표시")
    if (!started) {
      const mine = book.queue.find((e) => e.id === id && !!e.manual === wait)
      if (!mine) book.queue.push({ id, at: now, ...(wait ? { manual: true as const } : {}) })
      else if (wait) mine.at = now
      if (turn(book.queue, now) !== id || (book.last > 0 && now - book.last < 1000)) {
        save()
        throw new Busy("다른 저장소 차례")
      }
      book.queue = book.queue.filter((e) => e.id !== id)
    }
    // 자동 회차의 조회만 쉰다. 사람이 부른 새로 고침과 쓰기는 보낸다
    const reserve = (sending: boolean) => read && reserveHold(root, { account, host, resource, kind: read.kind, showsHead: true, asked: [repo, read.asked] }, now, sending)
    const hold = reserve(false)
    if (hold) {
      save()
      throw new Deferred(reservedLine(hold))
    }
    const shared = leastRemaining(readBudget(root, account, host, now), readBudget(root, account, host, now, HEADER_SHARE), now)
    const limitOf = (resource: Resource): Observation => {
      const seen = observed[resource]
      if (!seen || seen.reset * 1000 <= now || now - observedAt >= 60000) {
        const known = shared[resource]
        if (known) observed = { ...observed, [resource]: { limit: Number(known.limit), remaining: Number(known.remaining), reset: Number(known.reset) } }
        else {
          // 한도 확인은 어느 한도도 쓰지 않는다
          stats.rest++
          observed = answer(book, save, () => outside().refreshPage(null, repo, left(), host, hostLoginOnly)).resources ?? {}
        }
        observedAt = now
      }
      const latest = observed[resource]
      if (!latest || ![latest.limit, latest.remaining, latest.reset].every(Number.isFinite)) throw new Deferred("남은 한도 미확인")
      return { ...latest, limit: Math.min(latest.limit, shared[resource]?.limit ?? Infinity), remaining: Math.min(latest.remaining, shared[resource]?.remaining ?? Infinity) }
    }
    const budget = limitOf(resource)
    if (!uncounted && !sure && !shareLeft(book.entries, share, budget.limit, clock(), points)) {
      save()
      throw new Deferred("이슈 조건 조회의 시간당 몫을 다 썼다")
    }
    if (!canReserve(book.entries, budget, account, clock(), points, resource, uncounted)) {
      if (budget.limit > 0 && !book.entries.some((e) => resourceOf(e) === resource && e.limit === budget.limit && e.points === 0 && e.at > now - 60000))
        book.entries.push({ at: now, account, points: 0, limit: budget.limit, ...tag(resource) })
      save()
      throw new Deferred("시간당 예산 또는 남은 한도 부족")
    }
    if (gate?.after) {
      const { ms, shape: next, points: reads, rest, share: part } = gate.after
      const graphql = limitOf("graphql")
      const room =
        left() >= ms &&
        !book.blocked.includes(next) &&
        canReserve(book.entries, budget, account, clock(), points + rest, resource, uncounted) &&
        canReserve(book.entries, graphql, account, clock(), reads, "graphql", uncounted) &&
        (uncounted || shareLeft(book.entries, part, graphql.limit, clock(), reads))
      if (!room) {
        save()
        throw new Deferred("보낸 뒤 확인할 시간이나 조회 몫이 모자라 보내지 않았다")
      }
    }
    gate?.ready?.()
    // 알려 준 시각 뒤의 한 번은 시간당 예산까지 통과해 보낼 때만 쓴다
    reserve(true)
    const entry: Entry = { at: clock(), points, account, limit: budget.limit, ...tag(resource), ...(share && !uncounted ? { share } : {}), ...(uncounted ? { uncounted: true as const } : {}) }
    book.entries.push(entry)
    return send(book, entry, save)
  }

  const counted = (kind: string, response: RunResult): RunResult => {
    recordResponse(root, account, host, kind, response.stdout, clock())
    return response
  }

  // 요청을 보내기 직전에 장부를 저장하고, 한도 거절이면 모든 회차를 멈춘다. 응답 본문의 JSON 을 돌려준다
  function sent(book: Ledger, save: () => void, request: () => RunResult, refused: (response: { head: string; body: string; stderr: string; page: Page | null }) => boolean) {
    left()
    if (!started) {
      begin()
      started = true
    }
    book.last = clock()
    save()
    const response = request()
    const { head, body } = splitHeaders(response.stdout)
    let page
    try {
      page = JSON.parse(body)
    } catch {
      page = null
    }
    if (refused({ head, body, stderr: response.stderr, page })) {
      book.pause = markUntil(headerResetAt(head, clock()), clock())
      save()
      throw new Refused("GitHub가 조회를 거절해 이번 회차를 중단했다")
    }
    return { page, head, code: response.code, stderr: response.stderr }
  }

  function answer(book: Ledger, save: () => void, request: () => RunResult) {
    const { page, head, code, stderr } = sent(
      book,
      save,
      request,
      ({ head, body, stderr, page }) =>
        !!rateLimitOutput(head + "\n" + stderr) ||
        /^HTTP\/\S+ (403|429)/.test(head) ||
        !!page?.errors?.some((e) => e.type === "RATE_LIMITED" || rateLimitOutput(e.message ?? "")) ||
        (!page?.data && !!rateLimitOutput(body)),
    )
    if (host !== "github.com" && /^HTTP\/\S+ 404/.test(head) && /rate limiting is not enabled/i.test(String((page as { message?: unknown } | null)?.message))) {
      return { resources: { graphql: { limit: UNLIMITED_BASE, remaining: UNLIMITED_BASE, reset: (clock() + HOUR) / 1000 } } }
    }
    const errors: Page["errors"] = page?.errors
    if (!page || (code !== 0 && !page.data)) {
      if (/^HTTP\/\S+ 401\b/.test(head) || /gh auth login|bad credentials|authentication required/i.test(stderr)) throw new Error(`${host} 에 로그인하지 않았거나 인증이 만료됐다`)
      const scope = errors?.some((e) => e.type === "INSUFFICIENT_SCOPES")
      throw new Error(scope ? "gh 토큰의 권한이 부족하다. Project 조회에는 read:project 가 필요하다" : "GitHub 응답을 확인하지 못했다")
    }
    return page
  }

  const query = (text: string, shape: string, connections: number, share?: Entry["share"], sure = false): Promise<Page> => {
    const points = pointsOf(connections)
    const send = (book: Ledger, entry: Entry, save: () => void) => {
      stats.graphql++
      const page = answer(book, save, () => counted(GRAPHQL_KIND, outside().refreshPage(text, repo, left(), host, hostLoginOnly)))
      const rate = page.data?.rateLimit
      // GitHub Enterprise 는 호출 한도를 끌 수 있다. 그때 rate_limit 은 404 이고 본문의 rateLimit 은 null 이라 예약한 값을 그대로 센다.
      // 헤더에는 한도 값이 남아 다른 조회가 공유하면 rate_limit 을 부르지 않으므로, null 만 보고 받는다
      if (host !== "github.com" && rate === null) {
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
        observed.graphql = { limit: rate.limit, remaining: rate.remaining, reset: Date.parse(rate.resetAt) / 1000 }
        observedAt = clock()
      }
      save()
      if (rate.cost > points) throw new Error("예약보다 큰 조회 비용")
      left()
      return page
    }
    return reserved("graphql", points, shape, { kind: GRAPHQL_KIND, asked: shape }, send, { share, sure })
  }

  // REST 한 번을 예약해 보낸다. 쓰기도 이 함수로 보낸다. 상태 코드가 없는 응답은 결과를 모르므로 던진다
  const rest = (args: readonly string[], gate?: Gate): Promise<RestAnswer> => {
    const call = ["api", ...args]
    const kind = queryKind(call)
    return reserved(
      "core",
      1,
      "rest",
      readOnly(call) ? { kind, asked: args } : null,
      (book, _entry, save) => {
        stats.rest++
        const statusOf = (head: string) => Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1])
        // 성공한 응답에는 이슈나 댓글의 글이 들어 있어 본문에서 한도 문구를 찾지 않는다. 잠긴 이슈처럼 권한 때문에 받은 403 은 그 호출만 실패다
        const { page, head } = sent(
          book,
          save,
          () => counted(kind, outside().refreshRest(args, repo, left())),
          ({ head, body, stderr }) => {
            const status = statusOf(head)
            if (status < 400) return false
            return status === 429 || !!rateLimitOutput(stderr + "\n" + body) || headerResetAt(head, clock()) !== undefined
          },
        )
        const status = statusOf(head)
        if (!status) throw new Error("GitHub 응답을 확인하지 못했다")
        return { status, body: page }
      },
      { gate },
    )
  }
  return { query, rest, stats }
}
