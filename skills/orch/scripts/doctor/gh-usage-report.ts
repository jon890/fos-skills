// `orch doctor gh-usage` 가 내는 한도 카운터 줄과, 최근 한 시간의 저장소와 명령별 표를 만든다.
// 남은 수는 실제 조회의 응답 헤더로 읽는다. `gh api rate_limit` 은 바닥난 카운터를 많이 남았다고 답할 때가 있어 쓰지 않는다(lib/github/gh-rate-limit.ts).
// 카운터 구분은 lib/github/gh-counters.ts, 호출 기록의 칸은 lib/github/gh-log.schema.ts 가 정한다.
import { basename } from "node:path"
import { oneLine } from "../lib/output.ts"
import { registeredCheckouts } from "../lib/coordinator/main-coordinator.ts"
import { parseRemote } from "../lib/distribution/multi-mac-policy.ts"
import { real, savedText } from "../lib/fs.ts"
import { git, mainCheckout } from "../lib/git.ts"
import { apiHostname, ghResource } from "../lib/github/gh.ts"
import { callKind, ghLogFile, queryKind } from "../lib/github/gh-budget.ts"
import type { GhCounter, GhCounterShare } from "../lib/github/gh-counters.schema.ts"
import { type CounterHeaders, counterHeaders, counterOf, different, noteResponse, readCounters, recordResponse, reserveFor } from "../lib/github/gh-counters.ts"
import { parseGhCall, type GhCall } from "../lib/github/gh-log.schema.ts"
import { activeMark, clockOf, machineAccountKey, machineGhDir, readMarks } from "../lib/github/gh-rate-limit.ts"
import { outside } from "../lib/github/outside.ts"

export const HOUR = 3_600_000
export const DAY = 24 * HOUR
const GITHUB = "github.com"
const UNKNOWN_HOST = "호스트-모름"
// 호스트마다 보이는 줄 수. 나머지는 줄 수와 호출 수만 낸다
const ROWS = 20
const KINDS = 6

// 최근 하루의 호출 기록. 첫 호출 전이면 비어 있다. 있는 기록을 읽지 못하면 던진다
export function readCalls(repo: string, now: number): GhCall[] {
  const calls: GhCall[] = []
  for (const date of new Set([now, now - DAY].map((time) => new Date(time).toISOString().slice(0, 10)))) {
    for (const line of (savedText(ghLogFile(repo, date)) ?? "").split("\n")) {
      try {
        const call = parseGhCall(JSON.parse(line))
        const time = Date.parse(call?.time ?? "")
        if (call && time >= now - DAY && time <= now) calls.push(call)
      } catch {
        /* 쓰는 중인 마지막 줄은 다음 실행에서 읽는다. */
      }
    }
  }
  return calls
}

// repo 는 표에 보일 이름이다. host 는 기록에 호스트가 없으면 그 저장소의 원격 호스트다
export type RepoCall = { repo: string; host: string; call: GhCall }

function remoteOf(repo: string): { host: string; slug: string } | null {
  const parsed = parseRemote(git(repo, ["remote", "get-url", "origin"]).stdout)
  return parsed && { host: apiHostname(parsed.host, repo).toLowerCase(), slug: parsed.repo }
}

const named = (calls: GhCall[], repo: string, remote: ReturnType<typeof remoteOf>): RepoCall[] =>
  calls.map((call) => ({ repo: remote?.slug ?? basename(mainCheckout(repo)), host: call.host ?? remote?.host ?? UNKNOWN_HOST, call }))

// 이 컴퓨터의 다른 저장소 기록까지 합친다. 저장소 목록이나 다른 저장소의 기록을 읽지 못하면 그 이유를 줄로 낸다
export function machineCalls(repo: string, own: GhCall[], now: number): { calls: RepoCall[]; slug: string | null; lines: string[] } {
  const remote = remoteOf(repo)
  const calls = named(own, repo, remote)
  const lines: string[] = []
  // ORCH_DIR 로 상태 폴더를 정한 실행에서는 여러 저장소가 같은 기록을 가리킨다
  const logs = new Set([String(ghLogFile(repo, "log"))])
  const listed = registeredCheckouts()
  if (!listed.ok) lines.push(`GH-USAGE-REPOS 이 저장소의 기록만 셌다. 이 컴퓨터의 다른 저장소를 찾지 못했다: ${oneLine(listed.error)}`)
  for (const other of listed.ok ? listed.repos : []) {
    try {
      const log = String(ghLogFile(other, "log"))
      if (real(other) === real(mainCheckout(repo)) || logs.has(log)) continue
      logs.add(log)
      const found = readCalls(other, now)
      if (found.length > 0) calls.push(...named(found, other, remoteOf(other)))
    } catch (error) {
      lines.push(`GH-USAGE-REPOS ${basename(other)} 의 기록을 읽지 못해 빼고 셌다: ${oneLine((error as Error).message)}`)
    }
  }
  return { calls, slug: remote?.host === GITHUB ? remote.slug : null, lines }
}

// 한도를 쓴 호출인가. 캐시 답, 304, 거절, 보내지 않은 것은 한도를 쓰지 않는다
const spent = (call: GhCall) => !call.cacheHit && !call.notModified && !call.refused && !call.rateLimited && !call.reserved

// 기록 한 줄의 한도 자원. 기록에는 인자가 없어 명령과 REST 종류로 정한다
const resourceOf = (call: GhCall) => ghResource(call.command === "api" ? ["api", call.endpoint ?? ""] : call.command.split(" "))

// PR 목록, 실행 목록, GraphQL 을 하나씩 묻는다. 앞의 둘은 서로 다른 카운터였다(2026-12-28 실측). 앞 응답으로 같은 카운터라고 짐작해 하나만 묻지 않는다.
// 창이 같은 때 시작한 두 카운터는 하나로 적혀 있을 수 있어, 묻지 않은 쪽의 바닥난 한도가 보이지 않는다
function probe(repo: string, slug: string | null, share: GhCounterShare, now: number): { share: GhCounterShare; read: Set<string>; asked: Map<string, number>; lines: string[] } {
  const queries = [...(slug ? [[`repos/${slug}/pulls?per_page=1`], [`repos/${slug}/actions/runs?per_page=1`]] : [["user"]]), ["graphql", "-f", "query=query{viewer{login}}"]]
  const answers: { kind: string; seen: CounterHeaders }[] = []
  const lines: string[] = []
  for (const query of queries) {
    const kind = queryKind(["api", ...query])
    const done = outside().counterHead(query, repo)
    const seen = counterHeaders(done.stdout)
    if (!seen || seen.reset * 1000 <= now) {
      lines.push(`GH-COUNTER-UNREAD ${GITHUB} ${kind} 응답에서 한도 헤더를 읽지 못했다: ${oneLine(done.stderr.trim() || `종료 코드 ${done.code}`).slice(0, 200)}`)
      continue
    }
    answers.push({ kind, seen })
    if (process.env.ORCH_GH_CACHE !== "0") recordResponse(machineGhDir(), share.account, share.host, kind, done.stdout, now)
  }
  // 적은 쪽부터 적는다. 많은 쪽을 먼저 적으면 적은 응답이 앞 종류를 잊게 한다
  const noted = (from: GhCounterShare) => answers.toSorted((a, b) => a.seen.used - b.seen.used).reduce((next, { kind, seen }) => noteResponse(next, kind, seen, now), from)
  const before = share
  share = noted(before)
  // 다른 카운터인 두 응답이 앞 기록 때문에 하나로 적혔으면, 두 조회가 든 카운터와 아무도 가리키지 않던 카운터의 기록을 버리고 이번 응답으로 다시 적는다
  const pair = answers.slice(0, 2)
  if (pair.length === 2 && different(pair[0].seen, pair[1].seen) && pair.some(({ kind, seen }) => counterOf(share, kind)?.used !== seen.used)) {
    const wrong = new Set(pair.flatMap(({ kind }) => [before.kinds[kind]?.id, share.kinds[kind]?.id]))
    const kinds = Object.fromEntries(Object.entries(before.kinds).filter(([, last]) => !wrong.has(last.id)))
    const owned = new Set(Object.values(kinds).map((last) => last.id))
    share = noted({ ...before, kinds, counters: before.counters.filter((counter) => counter.resource !== pair[0].seen.resource || owned.has(counter.id)) })
  }
  const asked = new Map<string, number>()
  for (const { kind } of answers) {
    const { id } = counterOf(share, kind)!
    asked.set(id, (asked.get(id) ?? 0) + 1)
  }
  return { share, read: new Set(asked.keys()), asked, lines }
}

// 카운터의 지금 상태. 자동 조회만 쉬는 것과 모두 막힌 것을 가린다
function blockedBy(counter: GhCounter, share: GhCounterShare, now: number): "rate-limit" | "reserve" | "no" {
  // 거절된 조회가 다른 카운터의 것이면 이 카운터를 막지 않는다
  const passes = (refused: string) => share.kinds[refused] !== undefined && share.kinds[refused].id !== counter.id
  if (counter.remaining === 0 || activeMark(readMarks(machineGhDir()), share.account, share.host, counter.resource, now, passes)) return "rate-limit"
  const reserve = reserveFor(share.host, counter.resource)
  return reserve !== undefined && counter.remaining < reserve ? "reserve" : "no"
}

export function counterLines(repo: string, slug: string | null, calls: RepoCall[], now: number): string[] {
  const { share, read, asked, lines } = probe(repo, slug, readCounters(machineGhDir(), machineAccountKey(process.env), GITHUB, now), now)
  const sent = calls.filter(({ host, call }) => host === GITHUB && spent(call))
  // 이 카운터의 창(한 시간)이 시작한 뒤의 호출
  const inWindow = (counter: GhCounter) => sent.filter(({ call }) => Date.parse(call.time) >= counter.reset * 1000 - HOUR && resourceOf(call) === counter.resource)
  const unplaced = new Map<string, number>()
  const shown = share.counters.toSorted((a, b) => a.resource.localeCompare(b.resource) || a.reset - b.reset)
  const rows = shown.map((counter) => {
    const alone = share.counters.filter((one) => one.resource === counter.resource).length === 1
    let here = asked.get(counter.id) ?? 0
    let unknown = 0
    for (const { call } of inWindow(counter)) {
      const own = counterOf(share, callKind(call))
      if (own ? own.id === counter.id : alone) here++
      else if (!own) unknown++
    }
    unplaced.set(counter.resource, Math.max(unplaced.get(counter.resource) ?? 0, unknown))
    const kinds = Object.keys(share.kinds).filter((kind) => share.kinds[kind].id === counter.id)
    const more = kinds.length > KINDS ? `,외 ${kinds.length - KINDS}` : ""
    return (
      `GH-COUNTER ${share.host} ${counter.resource} used=${counter.used} remaining=${counter.remaining} limit=${counter.limit} reset=${clockOf(counter.reset * 1000)}` +
      ` blocked=${blockedBy(counter, share, now)} reserve=${reserveFor(share.host, counter.resource) ?? "off"} orch=${here} outside-orch=${Math.max(0, counter.used - here)}` +
      `${read.has(counter.id) ? "" : ` read-at=${clockOf(counter.at)}`} kinds=${kinds.slice(0, KINDS).join(",")}${more}`
    )
  })
  const unknown = [...unplaced]
    .filter(([, count]) => count > 0)
    .map(([resource, count]) => `GH-COUNTER-UNPLACED ${GITHUB} ${resource} calls=${count} 어느 카운터인지 몰라 outside-orch 에 들어 있을 수 있다`)
  return [...lines, ...rows, ...unknown]
}

type Row = { calls: number; same: number; refused: number; held: number }

export function hourTable(calls: RepoCall[], now: number): string[] {
  const hosts = new Map<string, Map<string, Row>>()
  for (const { repo, host, call } of calls) {
    if (Date.parse(call.time) < now - HOUR || call.cacheHit) continue
    const rows = hosts.get(host) ?? hosts.set(host, new Map()).get(host)!
    const name = `${repo} | ${call.caller ?? "unknown"} | ${callKind(call)}`
    const row = rows.get(name) ?? rows.set(name, { calls: 0, same: 0, refused: 0, held: 0 }).get(name)!
    if (call.rateLimited || call.reserved) row.held++
    else if (call.refused) row.refused++
    else if (call.notModified) row.same++
    else row.calls++
  }
  const text = (row: Row) => `calls=${row.calls} not-modified=${row.same} refused=${row.refused} held=${row.held}`
  const total = (rows: Row[]) =>
    rows.reduce((sum, row) => ({ calls: sum.calls + row.calls, same: sum.same + row.same, refused: sum.refused + row.refused, held: sum.held + row.held }), { calls: 0, same: 0, refused: 0, held: 0 })
  return [...hosts]
    .toSorted(([a], [b]) => Number(b === GITHUB) - Number(a === GITHUB) || a.localeCompare(b))
    .flatMap(([host, rows]) => {
      const sorted = [...rows].toSorted(([, a], [, b]) => b.calls + b.refused - (a.calls + a.refused) || b.same + b.held - (a.same + a.held))
      const rest = sorted.slice(ROWS)
      return [
        `GH-CALLS last-hour ${host} ${text(total([...rows.values()]))}`,
        ...sorted.slice(0, ROWS).map(([name, row]) => `  ${text(row)} ${name}`),
        ...(rest.length > 0 ? [`  ${text(total(rest.map(([, row]) => row)))} 그 밖 ${rest.length}줄`] : []),
      ]
    })
}
