// gh pr view 와 gh pr list 가운데 REST 한 번으로 같은 답을 낼 수 있는 조회를 REST(core 한도)로 먼저 읽는다. 부르는 쪽은 어디서 읽었는지 모른다.
// 여기서 null 이면 REST 로 답하지 못한 것이고 gh() 가 원래 인자로 이어 간다. 빈 값이나 통과로 넘기지 않는다. 값 맞추기는 rest-pr.ts 가 한다.
//
// REST 로 읽지 않는 조회
//   statusCheckRollup, commits, 리뷰처럼 REST 응답 하나에 없는 칸을 묻는 것
//   번호나 PR 주소 없이 브랜치에서 PR 을 추론하는 것, 저장소를 하나로 정하지 못하는 것
//   --search, --author 를 쓰는 목록
//   닫힌 PR 을 head 이름으로 찾는 목록. REST 의 head 는 저장소 주인까지 정해야 해 fork 의 같은 이름 PR 이 빠진다
import { isObject } from "../../core/json.ts"
import { git } from "../git.ts"
import type { RunResult } from "../proc.ts"
import { readTtl } from "./gh-budget.ts"
import { apiHostname } from "./gh-host.ts"
import type { SnapshotUse } from "./gh-open-prs.ts"
import type { GhOptions, GhResult } from "./gh-options.ts"
import { findRepo, ghFields, ghRow, restCanList, restCanView, type RestRepo } from "./rest-pr.ts"

type Json = Record<string, unknown>
type Call = (args: string[], opts: GhOptions) => GhResult | null

// 한 쪽의 행 수(GitHub 의 최대). 목록은 첫 쪽만 읽는다. 쪽을 이어 읽으면 그 사이 닫힌 PR 때문에 행이 밀려 빠질 수 있다
const PER_PAGE = 100
// 닫힌 PR 목록은 이보다 많이 물으면 첫 쪽으로 채우기 어려워 REST 로 묻지 않는다
const CLOSED_LIMIT = PER_PAGE / 2

export function restRead(args: string[], opts: GhOptions, use: SnapshotUse | null, call: Call): GhResult | null {
  if (args[0] !== "pr") return null
  return args[1] === "view" ? restView(args, opts, call) : args[1] === "list" ? restList(args, opts, use, call) : null
}

// `--이름 값` 짝만 읽는다. 모르는 옵션이 있으면 null 이다
function flagsOf(args: string[], known: readonly string[]): Map<string, string> | null {
  const found = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]]
    if (!known.includes(flag) || found.has(flag) || !value || value.startsWith("-")) return null
    found.set(flag, value)
  }
  return found
}

function parsed(stdout: string): unknown {
  try {
    return JSON.parse(stdout)
  } catch {
    return undefined
  }
}

const cwdRepo = (opts: GhOptions): RestRepo | null => {
  const cwd = opts.cwd ?? process.cwd()
  return findRepo((...rest) => git(cwd, rest), { repoFromCwd: opts.repoFromCwd, host: opts.host, cwd: opts.cwd })
}

// 조회가 가리키는 저장소와 번호. PR 주소는 --repo 와 GH_REPO 보다 앞선다
function targetOf(target: string, repo: string | undefined, opts: GhOptions): (RestRepo & { number: string }) | null {
  const link = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/.exec(target)
  if (link) return link[1].startsWith("www.") ? null : { host: link[1], slug: link[2], number: link[3] }
  if (!/^[1-9]\d*$/.test(target)) return null
  if (repo === undefined) {
    const found = cwdRepo(opts)
    return found && { ...found, number: target }
  }
  const parts = repo.split("/")
  const host = parts.length === 3 ? parts.shift() : (opts.host ?? process.env.GH_HOST)
  return host && parts.length === 2 && parts.every(Boolean) ? { host: apiHostname(host, opts.cwd), slug: parts.join("/"), number: target } : null
}

// 포트가 쓰는 --jq 꼴만 만든다(gh-port.ts 의 parseShape 와 짝). 모르는 꼴이면 undefined 다
const SUMMARY = "{title, author: .author.login, isDraft} | tojson"

function shaped(pr: Json, shape: string | undefined): string | undefined {
  if (shape === undefined || shape === ".") return JSON.stringify(pr)
  if (shape === SUMMARY) return JSON.stringify({ title: pr.title, author: (pr.author as Json).login, isDraft: pr.isDraft })
  const commit = shape === ".mergeCommit.oid" || shape === '.mergeCommit.oid // ""'
  const value = commit ? (pr.mergeCommit as Json | null)?.oid : pr[shape.slice(1)]
  return value === null || value === undefined ? "" : String(value)
}

function shapeFits(shape: string | undefined, names: readonly string[]): boolean {
  if (shape === undefined || shape === ".") return true
  if (shape === SUMMARY) return ["title", "author", "isDraft"].every((name) => names.includes(name))
  if (shape === ".mergeCommit.oid" || shape === '.mergeCommit.oid // ""') return names.includes("mergeCommit")
  const name = /^\.([A-Za-z]\w*)$/.exec(shape)?.[1]
  return name !== undefined && names.includes(name) && !["author", "labels", "files", "mergeCommit"].includes(name)
}

const answer = (from: GhResult, stdout: string): GhResult => ({ ...from, stdout: `${stdout}\n` })

function restView(args: string[], opts: GhOptions, call: Call): GhResult | null {
  // 캐시 열쇠나 기억할 시간을 직접 준 조회(체크 롤업)는 그 열쇠가 원래 응답의 것이다
  if (!args[2] || args[2].startsWith("-") || opts.cacheKey || opts.ttlSeconds) return null
  const flags = flagsOf(args.slice(3), ["--json", "--jq", "--repo"])
  const names = flags?.get("--json")?.split(",")
  const shape = flags?.get("--jq")
  if (!flags || !names || !restCanView(names.filter((name) => name !== "files")) || !shapeFits(shape, names)) return null
  const target = targetOf(args[2], flags.get("--repo"), opts)
  if (!target) return null
  const path = `repos/${target.slug}/pulls/${target.number}`
  // 묻는 칸이 달라도 요청이 같아 캐시 하나를 나눠 쓴다
  const done = call(["api", "--hostname", target.host, path], opts)
  if (!done || done.code !== 0) return done
  const data = parsed(done.stdout)
  const pr = ghFields(
    data,
    target.number,
    names.filter((name) => name !== "files"),
  )
  if (!pr) return null
  if (names.includes("files")) {
    const listed = call(["api", "--hostname", target.host, `${path}/files?per_page=${PER_PAGE}`], opts)
    if (!listed || listed.code !== 0) return listed
    pr.files = filesOf(parsed(listed.stdout), data as Json)
    if (pr.files === null) return null
  }
  const text = shaped(Object.fromEntries(names.map((name) => [name, pr[name]])), shape)
  return text === undefined ? null : answer(done, text)
}

const CHANGES: Record<string, string> = { added: "ADDED", removed: "DELETED", modified: "MODIFIED", renamed: "RENAMED", copied: "COPIED", changed: "CHANGED" }

// 바뀐 파일. PR 이 말하는 수와 같고 같은 HEAD 의 것일 때만 끝까지 읽은 것이다. 지운 파일의 주소는 HEAD 가 아니라 파일이 있던 커밋을 가리켜 HEAD 확인에 쓰지 않는다.
// 지운 파일뿐이면 어느 HEAD 의 목록인지 알 수 없어 읽지 않는다
function filesOf(rows: unknown, pr: Json): Json[] | null {
  const head = (pr.head as Json).sha
  if (!Array.isArray(rows) || rows.length > PER_PAGE || rows.length !== pr.changed_files) return null
  const found: Json[] = []
  for (const row of rows) {
    if (!isObject(row) || typeof row.filename !== "string" || typeof row.additions !== "number" || typeof row.deletions !== "number") return null
    const changeType = CHANGES[String(row.status)]
    if (!changeType) return null
    if (changeType !== "DELETED" && /[?&]ref=([0-9a-f]+)$/.exec(String(row.contents_url))?.[1] !== head) return null
    found.push({ path: row.filename, additions: row.additions, deletions: row.deletions, changeType })
  }
  return found.length === 0 || found.some((row) => row.changeType !== "DELETED") ? found : null
}

type ListQuery = { names: string[]; state: string; limit: number; head?: string; base?: string; length: boolean }

function listQuery(args: string[]): ListQuery | null {
  const flags = flagsOf(args.slice(2), ["--state", "--limit", "--head", "--base", "--json", "--jq"])
  const names = flags?.get("--json")?.split(",")
  const state = flags?.get("--state") ?? "open"
  const limit = Number(flags?.get("--limit") ?? 30)
  const head = flags?.get("--head")
  const jq = flags?.get("--jq")
  if (!flags || !names || !restCanList(names) || (jq !== undefined && jq !== "length") || !Number.isSafeInteger(limit) || limit < 1) return null
  if (!["open", "closed", "merged", "all"].includes(state) || head?.includes(":") || (state !== "open" && (head !== undefined || limit > CLOSED_LIMIT))) return null
  return { names, state, limit, head, base: flags.get("--base"), length: jq === "length" }
}

// 첫 쪽에서 고른 결과의 글. 쪽이 찼는데 물은 수를 채우지 못했으면 뒤에 더 있을 수 있어 null 이다. 정렬은 gh 와 같이 만든 시각의 거꾸로다
function selectRows(stdout: string, query: ListQuery): string | null {
  const page = parsed(stdout)
  if (!Array.isArray(page)) return null
  const rows = page.map((row) => ({ row, facts: ghRow(row, ["state", "headRefName", "baseRefName"]) }))
  if (!rows.every(({ facts }) => facts)) return null
  const states = query.state === "closed" ? ["CLOSED", "MERGED"] : query.state === "all" ? ["OPEN", "CLOSED", "MERGED"] : [query.state.toUpperCase()]
  const matches = rows.filter(({ facts }) => states.includes(String(facts!.state)) && (!query.head || facts!.headRefName === query.head) && (!query.base || facts!.baseRefName === query.base))
  if (page.length >= PER_PAGE && matches.length < query.limit) return null
  const found = matches.slice(0, query.limit).map(({ row }) => ghRow(row, query.names))
  if (!found.every((row) => row !== null)) return null
  return query.length ? String(found.length) : JSON.stringify(found)
}

function restList(args: string[], opts: GhOptions, use: SnapshotUse | null, call: Call): GhResult | null {
  const query = listQuery(args)
  const repo = query && cwdRepo(opts)
  if (!query || !repo) return null
  const base = query.state !== "open" && query.base ? `&base=${encodeURIComponent(query.base)}` : ""
  const rest = ["api", "--hostname", repo.host, `repos/${repo.slug}/pulls?state=${query.state === "merged" ? "closed" : query.state}${base}&per_page=${PER_PAGE}`]
  const done = call(rest, listOptions(args, rest, opts, use, query))
  if (!done || done.code !== 0) return done
  const text = selectRows(done.stdout, query)
  return text === null ? null : answer(done, text)
}

// 열린 PR 은 요청이 모두 같아 공유 목록 하나가 된다. 쓰는 방식은 체크까지 든 공유 목록과 같다(gh-open-prs.ts 의 openPrSnapshotUse).
// 닫힌 PR 과 열쇠를 직접 준 조회는 원래 인자로 기억할 시간을 정한다. 종료 PR 을 찾은 목록을 오래 기억하는 규칙이 그대로 걸린다
function listOptions(args: string[], rest: string[], opts: GhOptions, use: SnapshotUse | null, query: ListQuery): GhOptions {
  if (use) return { ...opts, cache: true, ...(use.kind === "tick" ? { freshSince: use.freshSince } : {}) }
  if (query.state === "open" && !opts.cacheKey && !opts.ttlSeconds) return opts
  const ttlSeconds = (result: RunResult): number => {
    const text = selectRows(result.stdout, query)
    if (text === null) return readTtl(rest)
    const shown = { ...result, stdout: text }
    return opts.ttlSeconds?.(shown) ?? readTtl(args, shown, opts.prHistory)
  }
  return { ...opts, cacheKey: JSON.stringify(["rest-list", args, opts.cacheKey]), ttlSeconds }
}
