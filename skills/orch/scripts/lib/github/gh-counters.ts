// GitHub 한도 카운터를 응답 헤더로 구분해 기억하고, 자동 조회가 다른 서비스의 몫을 남기고 쉬게 한다.
//
// 카운터: 한 계정의 REST(core)가 카운터 둘로 세어진다(2026-12-28 실측 두 번. GitHub 문서에는 없다). PR 목록과 단건이 한쪽이고 바뀐 파일, 실행 목록, 체크 실행은
// 다른 쪽이다. 어느 조회가 어느 쪽인지 코드에 적지 않는다. 조회 종류(queryKind)마다 마지막 응답의 카운터를 기억한다(머신 폴더의 github/counters.json. 형식은 gh-counters.schema.ts).
// 같은 카운터로 보는 조건은 셋이다(sameCounter).
//   자원이 같다. 초기화 시각이 RESET_JITTER_SEC 안이다(같은 카운터도 응답마다 1초쯤 다르다).
//   REST 는 사용 수가 앞 응답에서 이어진 값이다. 오래 쉰 뒤에는 두 카운터의 창이 같은 때 시작해 초기화 시각만으로는 나뉘지 않는다.
//   같은 조회 종류의 앞 카운터면 얼마나 늘었든 이어진 것으로 본다. 다른 서비스가 몰아 쓰는 때 카운터가 없는 둘로 갈리면 몫을 지키지 못한다.
//   카운터가 둘인 것을 본 자원은 REST 뿐이라, 나머지는 자원과 초기화 시각만 본다.
// 초기화 시각이 지난 카운터는 쓰지 않는다. 그 뒤의 첫 조회는 나가고, 그 응답이 새 창을 알려 준다.
//
// 남길 몫(reserveHold): 머신 설정 limits.github_rest_reserve, limits.github_graphql_reserve 가 있으면, 카운터의 남은 수가 그보다 적은 동안 자동 조회를
// 초기화 시각까지 보내지 않는다. 자동 조회인지는 부른 곳의 이름으로 정한다(gh-caller.ts 의 automaticCaller). 쓰기와 사람이 부른 명령은 멈추지 않는다.
//   카운터를 모르면 멈추지 않는다. 헤더를 볼 수 있는 조회는 같은 종류의 응답에서 모자란 것을 본 뒤에 멈춘다. 헤더를 볼 수 없는 조회(gh pr list 등)는 그 자원에서 아는 카운터가 모두 모자랄 때만 멈춘다.
//   github.com 만 본다. 회사용 서버의 한도는 다른 서비스와 나눠 쓰는 것이 아니다.
//   쉬라고 알린 조회는 알려 준 시각 뒤에 한 번 보낸다. 풀린 카운터의 새 값을 모르는 채 다른 카운터만 보고 끝없이 쉬지 않게 하려는 것이다.
// 남은 수는 한 창에서 줄기만 하므로 오래전에 받은 값이라도 몫보다 적었으면 지금도 적다. 그래서 받은 지 얼마나 됐는지는 보지 않는다.
//
// 멈춘 조회의 결과는 종료 코드 1 과 `GH-RESERVED <초기화 시각>` 줄이다. 한도 초과(`RATE-LIMITED`)와 같은 자리를 지나 부르는 쪽이 읽지 못한 것으로 다룬다.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject } from "../../core/json.ts"
import { machineSectionProblems } from "../../core/machine-config.ts"
import { automaticCaller, ghCaller } from "./gh-caller.ts"
import { type GhCounter, type GhCounterShare, parseCounterShares } from "./gh-counters.schema.ts"
import { MAX_MARK_MS, type RateLimitedResult, type ReserveHold, reservedLine } from "./gh-rate-limit.ts"

// 같은 카운터의 초기화 시각이 응답마다 다른 폭(초). 1초 차이를 보았고(2026-12-28) 넉넉히 둔다
export const RESET_JITTER_SEC = 5
// 사용 수가 이만큼 작아도 늦게 도착한 같은 카운터의 응답으로 본다
const LATE_USED = 100
// 앞 응답 뒤로 늘 수 있는 사용 수(초마다). 두 컴퓨터가 가장 빨리 쓴 때가 초당 3 쯤이었다(27분에 5,000)
const USED_PER_SEC = 10

// 쉬라고 알린 시각이 지난 뒤 그 조회를 기억하는 시간(ms). 이보다 드물게 묻는 조회는 새로 묻는 것으로 본다
const TOLD_MS = 24 * 3_600_000

const FILE = "counters.json"

export type CounterHeaders = Pick<GhCounter, "resource" | "limit" | "used" | "remaining" | "reset">

// `gh api -i` 출력의 X-RateLimit-* 헤더. 하나라도 없으면 null 이다. 본문은 보지 않는다
export function counterHeaders(text: string): CounterHeaders | null {
  if (!/^HTTP\/[\d.]+ \d{3}/.test(text)) return null
  const head = text.split(/\r?\n\r?\n/, 1)[0]
  const read = (name: string) => head.match(new RegExp(`^x-ratelimit-${name}: *([^\\r\\n]+?)\\s*$`, "im"))?.[1]
  const number = (name: string) => (/^\d+$/.test(read(name) ?? "") ? Number(read(name)) : Number.NaN)
  const found = { resource: read("resource") ?? "", limit: number("limit"), used: number("used"), remaining: number("remaining"), reset: number("reset") }
  return found.resource && [found.limit, found.used, found.remaining, found.reset].every(Number.isFinite) ? found : null
}

const live = (counter: GhCounter, now: number) => counter.reset * 1000 > now

// own 은 같은 조회 종류가 마지막으로 든 카운터거나, 어느 종류의 것인지 잊어 주인을 기다리는 카운터인가
function sameCounter(counter: GhCounter, own: boolean, seen: CounterHeaders, now: number): boolean {
  if (counter.resource !== seen.resource || Math.abs(counter.reset - seen.reset) > RESET_JITTER_SEC) return false
  if (counter.resource !== "core") return true
  const grown = LATE_USED + (Math.max(0, now - counter.at) / 1000) * USED_PER_SEC
  return seen.used >= counter.used - LATE_USED && (own || seen.used <= counter.used + grown)
}

// 응답 하나를 더한 기록. 풀린 카운터는 거기 들던 조회 종류의 새 응답이 와 새 값을 알 때까지 한 창 동안 남긴다. 그동안은 모자란 다른 카운터가 전부라고 보지 않는다(reserveHold)
export function noteResponse(share: GhCounterShare, kind: string, seen: CounterHeaders, now: number): GhCounterShare {
  const ended = share.counters.filter((counter) => !live(counter, now) && counter.id !== share.kinds[kind]?.id && counter.reset * 1000 > now - MAX_MARK_MS)
  const endedKinds = Object.entries(share.kinds).filter(([, last]) => ended.some((counter) => counter.id === last.id))
  const next = noteLive(share, kind, seen, now)
  return { ...next, counters: [...ended, ...next.counters], kinds: { ...Object.fromEntries(endedKinds), ...next.kinds } }
}

// 아직 초기화되지 않은 카운터만 본다. 맞는 카운터가 여럿이면 사용 수가 가까운 쪽이다
function noteLive(share: GhCounterShare, kind: string, seen: CounterHeaders, now: number): GhCounterShare {
  const counters = share.counters.filter((counter) => live(counter, now))
  const kinds = Object.fromEntries(Object.entries(share.kinds).filter(([, last]) => counters.some((counter) => counter.id === last.id)))
  if (seen.reset * 1000 <= now) return { ...share, counters, kinds }
  const held = new Set(Object.values(kinds).map((last) => last.id))
  const own = (counter: GhCounter) => counter.id === kinds[kind]?.id || !held.has(counter.id)
  const [match] = counters.filter((counter) => sameCounter(counter, own(counter), seen, now)).toSorted((a, b) => Math.abs(a.used - seen.used) - Math.abs(b.used - seen.used))
  if (match) {
    const next = { ...match, limit: seen.limit, used: Math.max(match.used, seen.used), remaining: Math.min(match.remaining, seen.remaining), at: now }
    const before = kinds[kind]?.id === match.id ? kinds[kind].remaining : seen.remaining
    const moved = { ...kinds, [kind]: { id: match.id, remaining: Math.min(before, seen.remaining) } }
    // 이 창에서 처음 묻는 종류가 빨리 는 값을 받으면 같은 카운터가 새 카운터로 적힌다. 앞 종류가 그리로 옮겨 아무도 가리키지 않게 된 카운터는 버린다.
    // 남은 수가 많은 채로 두면 헤더를 볼 수 없는 조회가 초기화 시각까지 쉬지 않는다
    const left = kinds[kind]?.id
    const stale = (counter: GhCounter) => counter.id === left && counter.used < seen.used && !Object.values(moved).some((last) => last.id === left)
    return { ...share, counters: counters.filter((counter) => !stale(counter)).map((counter) => (counter === match ? next : counter)), kinds: moved }
  }
  // 사용 수가 훨씬 적은 응답이 와 초기화 시각이 같은 카운터가 이제야 둘로 갈렸으면, 하나로 보던 동안 적은 조회 종류는 어느 쪽인지 모른다. 잊고 다음 응답에서 다시 배운다
  // 훨씬 많은 응답이면 갈린 것이 아니라 그사이 빨리 는 것일 수 있다. 그때 잊으면 서로 앞 카운터를 잃어 카운터가 계속 늘어난다
  const twins = counters.filter((counter) => counter.resource === seen.resource && counter.used > seen.used && Math.abs(counter.reset - seen.reset) <= RESET_JITTER_SEC).map((counter) => counter.id)
  const kept = Object.fromEntries(Object.entries(kinds).filter(([, last]) => !twins.includes(last.id)))
  const id = `${seen.resource}-${seen.reset}-${now}-${seen.used}`
  return { ...share, counters: [...counters, { id, ...seen, at: now }], kinds: { ...kept, [kind]: { id, remaining: seen.remaining } } }
}

function readShares(root: string): GhCounterShare[] {
  try {
    return parseCounterShares(JSON.parse(readFileSync(join(root, FILE), "utf8")))
  } catch {
    return []
  }
}

// 이 계정과 호스트에서 아직 초기화되지 않은 카운터
export function readCounters(root: string, account: string, host: string, now: number): GhCounterShare {
  return liveOnly(readShare(root, account, host), now)
}

const liveOnly = (share: GhCounterShare, now: number): GhCounterShare => ({ ...share, counters: share.counters.filter((counter) => live(counter, now)) })

function readShare(root: string, account: string, host: string): GhCounterShare {
  const key = host.toLowerCase()
  return readShares(root).find((one) => one.account === account && one.host === key) ?? { account, host: key, counters: [], kinds: {}, told: {} }
}

function writeShare(root: string, next: GhCounterShare, now: number): void {
  const others = readShares(root).filter((share) => !(share.account === next.account && share.host === next.host) && share.counters.some((counter) => live(counter, now)))
  mkdirSync(root, { recursive: true, mode: 0o700 })
  writeFileAtomic(join(root, FILE), JSON.stringify([...others, next]) + "\n", { mode: 0o600 })
}

// 헤더가 든 gh 출력이면 적는다. 못 적어도 호출 결과는 그대로다
export function recordResponse(root: string, account: string, host: string, kind: string, output: string, now: number): void {
  const seen = counterHeaders(output)
  if (!seen) return
  try {
    writeShare(root, noteResponse(readShare(root, account, host), kind, seen, now), now)
  } catch {
    /* 다음 응답이 다시 적는다. */
  }
}

// 이 조회 종류가 마지막으로 든 카운터. 모르거나 창이 지났으면 undefined 다
export function counterOf(share: GhCounterShare, kind: string): GhCounter | undefined {
  return share.counters.find((counter) => counter.id === share.kinds[kind]?.id)
}

// 같은 때 받은 두 응답이 다른 카운터인가. 초기화 시각이 같으면 사용 수로 가린다
export function different(a: CounterHeaders, b: CounterHeaders): boolean {
  return a.resource === b.resource && (Math.abs(a.reset - b.reset) > RESET_JITTER_SEC || Math.abs(a.used - b.used) > LATE_USED)
}

// 머신 설정의 남길 몫. 읽는 규칙은 lib/machine/machine-config.ts 와 같다. github 폴더는 다른 lib 폴더를 import 하지 않아 여기서 읽는다.
// 절이 틀렸으면 몫이 없는 것으로 본다. 설정의 오타 때문에 모든 조회를 실패시키지 않으려는 것이고, 틀린 값은 orch doctor 가 INVALID-CONFIG 로 알린다
export function machineReserve(): Record<string, number | undefined> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(process.env.ORCH_MACHINE_CONFIG || join(homedir(), ".config", "orch", "config.json"), "utf8"))
    if (!isObject(parsed) || !isObject(parsed.limits) || machineSectionProblems(parsed, "limits").length > 0) return {}
    const { github_rest_reserve: core, github_graphql_reserve: graphql } = parsed.limits as Record<string, number | undefined>
    return { core, graphql }
  } catch {
    return {}
  }
}

// asked 는 조회 하나를 가리키는 값(저장소와 인자)이다. 알려 준 시각이 지난 조회를 알아보는 데만 쓴다
export type ReserveQuery = { account: string; host: string; resource: string; kind: string; showsHead: boolean; asked: unknown }

// 지금 부른 곳이 남길 몫을 지켜야 하는가. 그런 조회만 헤더를 받으려고 `-i` 를 붙인다. 설정이 없으면 늘 undefined 다
export function reserveFor(host: string, resource: string): number | undefined {
  if (host.toLowerCase() !== "github.com") return undefined
  return machineReserve()[resource]
}

// 자동 조회를 쉬어야 하면 그 까닭. 보내도 되면 null 이다. 쉬라고 알린 조회는 알려 준 시각이 지나면 카운터를 어떻게 알든 한 번 보낸다.
// 먼저 풀린 카운터의 새 값을 모르면 남은 카운터만 보고 다시 쉬게 되고, 헤더를 볼 수 없는 조회는 그 값을 스스로 알 길이 없다.
// sending 이 거짓이면 그 한 번을 쓴 것으로 적지 않는다. 뒤의 다른 검사가 막을 수 있는 곳이 먼저 묻고, 보내기 직전에 다시 부른다
export function reserveHold(root: string, query: ReserveQuery, now = Date.now(), sending = true): ReserveHold | null {
  if (!automaticCaller(ghCaller())) return null
  const reserve = reserveFor(query.host, query.resource)
  if (reserve === undefined) return null
  const share = readShare(root, query.account, query.host)
  const hold = shortOf(liveOnly(share, now), query, reserve, now)
  const id = createHash("sha256")
    .update(JSON.stringify([ghCaller(), query.kind, query.asked]))
    .digest("hex")
    .slice(0, 16)
  const told = share.told[id]
  // 풀린 카운터의 새 값을 아직 모르면, 헤더를 볼 수 없는 조회는 처음 묻는 것도 한 번 보낸다
  const unread = !query.showsHead && share.counters.some((counter) => counter.resource === query.resource && !live(counter, now))
  const due = told === undefined ? unread : told <= now
  // 이미 알린 조회에는 더 이른 시각을 알릴 때만 고쳐 적는다. 뒤로 미루면 끝없이 밀릴 수 있다
  const next = !hold ? (due ? undefined : told) : due || told === undefined ? hold.until : Math.min(told, hold.until)
  if (next !== told && (sending || !due)) {
    const kept = Object.fromEntries(Object.entries(share.told).filter(([one, until]) => one !== id && until > now - TOLD_MS))
    try {
      writeShare(root, { ...share, told: next === undefined ? kept : { ...kept, [id]: next } }, now)
    } catch {
      /* 적지 못하면 알려 준 시각 뒤의 조회를 쉬게 하지 않을 뿐이다. */
    }
  }
  return due ? null : hold
}

// 이 조회가 드는 카운터가 모자라면 그 까닭
function shortOf(share: GhCounterShare, query: ReserveQuery, reserve: number, now: number): ReserveHold | null {
  const own = counterOf(share, query.kind)
  // 헤더를 볼 수 있는 조회는 제 응답으로 모자란 것을 본 뒤에 쉰다. 창이 같은 때 시작한 카운터 둘은 하나로 묶여 있을 수 있어, 다른 종류의 응답만 보고 쉬면
  // 넉넉한 쪽도 응답을 받지 못해 초기화 시각까지 갈라지지 않는다. 대신 종류마다 한 번은 더 나간다
  if (own && query.showsHead && share.kinds[query.kind].remaining >= reserve) return null
  // 볼 수 없는 조회는 끝내 모르므로 그 자원의 카운터를 모두 본다. 어느 조회도 가리키지 않는 것은 갈리며 남은 옛 값일 수 있어 뺀다
  const owned = new Set(Object.values(share.kinds).map((last) => last.id))
  const counters = own ? [own] : query.showsHead ? [] : share.counters.filter((counter) => counter.resource === query.resource && owned.has(counter.id))
  if (counters.length === 0 || counters.some((counter) => counter.remaining >= reserve)) return null
  const first = counters.toSorted((a, b) => a.reset - b.reset)[0]
  const { resource, remaining, limit, reset } = first
  // 시계가 어긋나 초기화 시각이 먼 앞날로 보여도 한 창보다 오래 쉬지 않는다
  const until = Math.min(reset * 1000, first.at + MAX_MARK_MS)
  return until > now ? { resource, remaining, limit, reset, reserve, until } : null
}

// 쉬느라 보내지 않은 조회의 결과
export function reservedResult(hold: ReserveHold): RateLimitedResult {
  return { code: 1, stdout: "", timedOut: false, rateLimitedUntil: hold.until, reserved: hold, stderr: `${reservedLine(hold)}\n` }
}
