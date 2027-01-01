import { AsyncLocalStorage } from "node:async_hooks"
import { isDeepStrictEqual } from "node:util"
import { isObject } from "../../core/json.ts"
import { decideBranch, protectedPr, reviewOnlyLabel, sameBranch, sameRepo, unknownProtection } from "../../core/review-only.ts"
import type { Branch, Candidate, Findings, Protection, Pull, Repository, Target } from "../../core/review-only.ts"
import { GhOffline, GhRateLimit } from "../github/gh-call.ts"
import { github } from "../github/port.ts"
import type { ProtectionQuery } from "../github/port.ts"
import { PR_STATES } from "../github/pr-queries.ts"
import { validBranch } from "../spec/spec-frontmatter.ts"
import { parseRemote } from "../distribution/multi-mac-policy.ts"
import { run } from "../proc.ts"

type Row = Record<string, unknown>
type Repo = Repository & { id?: string }

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("보호 대상이나 조회 범위를 확인하지 못했다")
}

function object(value: unknown): Row {
  check(isObject(value))
  return value
}

function string(value: unknown): string {
  check(typeof value === "string" && value.length > 0)
  return value
}

function valid(repo: Repository): boolean {
  return /^[a-z0-9][a-z0-9.-]*$/i.test(repo.host) && /^[\w-]+\/[\w.-]+$/.test(repo.slug) && !/\/\.{1,2}$/.test(repo.slug)
}

function validNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= 2147483647
}

// 호출자가 실제 푸시 URL과 지시서, 배정에서 읽은 단서를 모두 넘긴다.
export function branchTarget(cwd: string, remote: string, ref: string, hints: Partial<Target>[]): Target | null {
  const parsed = parseRemote(remote)
  if (!parsed || !ref.startsWith("refs/heads/") || !validBranch(ref.slice(11)) || /^\w+:\/\/[^/]+:\d+\//.test(remote.trim())) return null
  const ssh = !/^(?:https?|git):\/\//.test(remote.trim())
  let host = parsed.host
  if (ssh) {
    if (!/^[a-z0-9][\w.-]*$/i.test(host)) return null
    // SSH 설정의 Match user 조건도 실제 푸시와 같아야 한다.
    const user = remote.trim().match(/^(?:ssh:\/\/)?([^@/]+)@/)?.[1]
    if (user && !/^[\w.-]+$/.test(user)) return null
    const result = run(["ssh", "-G", ...(user ? ["-l", user] : []), host], { cwd, timeoutMs: 3000 })
    const resolved = result.stdout.match(/^hostname (\S+)$/m)?.[1]
    if (result.code !== 0 || result.timedOut || !resolved) return null
    host = resolved.toLowerCase()
  }
  const head = { host, slug: parsed.repo, ref }
  const result: Target = { head }
  for (const hint of hints) {
    if (hint.head && !sameBranch(head, hint.head)) return null
    if (hint.base && result.base && !sameRepo(result.base, hint.base)) return null
    if (hint.number !== undefined && result.number !== undefined && result.number !== hint.number) return null
    result.base ??= hint.base
    result.number ??= hint.number
    result.linked ||= hint.linked
  }
  return result
}

class LookupFailure extends Error {}

function action(error: unknown): string {
  if (error instanceof LookupFailure) return error.message
  if (error instanceof GhRateLimit) return "호출 한도를 확인하고 다시 조회한다"
  if (error instanceof GhOffline) return "서버 연결을 확인하고 다시 조회한다"
  return "응답 누락이나 변경이 없는지 전체 목록을 다시 확인한다"
}

function failure(detail: string) {
  if (/rate.?limit|429/i.test(detail)) return new LookupFailure("호출 한도를 확인하고 다시 조회한다")
  if (/forbidden|unauthorized|401|403|permission|access denied/i.test(detail)) return new LookupFailure("저장소와 PR 읽기 권한을 확인한다")
  if (/undefinedfield|unknown field|doesn't exist|not supported/i.test(detail)) return new LookupFailure("서버 버전이 이 조회를 지원하는지 확인한다")
  return new LookupFailure("서버 연결과 읽기 권한, 호출 한도를 확인한다")
}

type Report = (error: unknown) => void

// 쓰기 검사 안에서만 페이지별 조회 주체와 저장소의 관계를 대조한다.
export type Scope = { viewer: unknown; id: unknown; permission: unknown; fork: unknown; parent: unknown }
const observation = new AsyncLocalStorage<(repo: Repository, scope: Scope) => void>()

export function observeScope(observe: (repo: Repository, scope: Scope) => void, work: () => void) {
  observation.run(observe, work)
}

function read(cwd: string, repo: Repo, q: ProtectionQuery, partial?: Report): Row {
  check(valid(repo))
  const got = github().pulls.protection(repo, q, cwd)
  let raw: Row
  if (!got.ok) {
    const { stdout, stderr, kind } = got.failure
    if (kind === "parse") throw new LookupFailure("응답 형식과 누락된 항목을 확인한다")
    const error = failure(stderr + stdout)
    // gh는 GraphQL 일부 오류에도 실패 코드와 함께 data를 돌려준다.
    if (!partial || !stdout.trim().startsWith("{")) throw error
    partial(error)
    raw = object(JSON.parse(stdout))
  } else raw = object(got.value)
  if (q.kind === "source") return raw
  if (raw.errors) {
    const error = failure(JSON.stringify(raw.errors))
    if (!partial) throw error
    partial(error)
  }
  const data = object(raw.data)
  const result = object(data.repository)
  observation.getStore()?.(repo, {
    viewer: isObject(data.viewer) ? data.viewer.id : undefined,
    id: result.id,
    permission: result.viewerPermission,
    fork: result.isFork,
    parent: isObject(result.parent) ? result.parent.id : result.parent,
  })
  string(result.id)
  check(string(result.nameWithOwner).toLowerCase() === repo.slug.toLowerCase() && (!repo.id || result.id === repo.id))
  return result
}

// 끝 표시와 전체 건수, 중복을 함께 본다. 앞쪽에서 이미 읽은 보호 근거는 남긴다.
function* pages(fetch: (after?: string) => unknown, key: (row: Row) => unknown, partial?: Report): Generator<Row> {
  const seen = new Set<unknown>()
  const cursors = new Set<string>()
  let after: string | undefined
  let total: number | undefined
  for (;;) {
    const page = object(fetch(after))
    check(Array.isArray(page.nodes))
    const info = partial && !isObject(page.pageInfo) ? {} : object(page.pageInfo)
    if (typeof page.totalCount === "number" && Number.isSafeInteger(page.totalCount)) total ??= page.totalCount
    if (total === undefined || total !== page.totalCount) {
      check(partial)
      partial(null)
    }
    for (const node of page.nodes) {
      try {
        const row = object(node)
        const id = key(row)
        check(id && !seen.has(id))
        seen.add(id)
        yield row
      } catch (error) {
        if (!partial) throw error
        partial(error)
      }
    }
    if (info.hasNextPage === false) {
      check(seen.size === total)
      return
    }
    check(info.hasNextPage === true && page.nodes.length)
    if (total !== undefined && seen.size >= total) {
      check(partial)
      partial(null)
    }
    after = string(info.endCursor)
    check(!cursors.has(after))
    cursors.add(after)
  }
}

function pull(repo: Repository, row: Row) {
  const n = row.number
  check(validNumber(n) && string(row.url).toLowerCase() === `https://${repo.host}/${repo.slug}/pull/${n}`.toLowerCase())
  const oid = string(row.headRefOid)
  check(/^[a-f0-9]{40}$/.test(oid))
  return { host: repo.host, slug: repo.slug, number: n, url: string(row.url), oid }
}

function candidate(repo: Repo, row: Row): Candidate {
  const state = string(row.state)
  const head = { host: repo.host, slug: string(object(row.headRepository).nameWithOwner), ref: "refs/heads/" + string(row.headRefName) }
  check(valid(head) && validBranch(string(row.headRefName)) && PR_STATES.has(state))
  const headId = object(row.headRepository).id
  const refs =
    typeof headId === "string" &&
    headId &&
    repo.id &&
    typeof row.baseRefName === "string" &&
    validBranch(row.baseRefName) &&
    typeof row.baseRefOid === "string" &&
    /^[a-f0-9]{40}$/.test(row.baseRefOid) &&
    typeof row.isDraft === "boolean"
      ? { headId, baseId: repo.id, base: row.baseRefName, baseOid: row.baseRefOid, draft: row.isDraft }
      : undefined
  return { ...pull(repo, row), state, head, labels: null, refs }
}

function labels(cwd: string, repo: Repo, pr: Candidate, first: Row): string[] {
  const names: string[] = []
  let incomplete: unknown
  const missing: Report = (error) => {
    incomplete ??= error ?? new LookupFailure("누락된 라벨을 다시 확인한다")
  }
  for (const label of pages(
    (after) => {
      const node = after ? object(read(cwd, repo, { kind: "labels", numbers: [pr.number], after }, missing)[`p${pr.number}`]) : first
      const current = candidate(repo, node)
      check(current.number === pr.number && sameBranch(current.head, pr.head) && current.oid === pr.oid)
      // 상태 변경은 해제 근거를 무효로 하지만 같은 커밋의 보호는 유지한다.
      if (current.state !== pr.state || !isDeepStrictEqual(current.refs, pr.refs)) missing(new LookupFailure("PR 상태가 바뀌었다. PR과 라벨을 다시 확인한다"))
      return node.labels
    },
    (row) => string(row.name).toLowerCase(),
    missing,
  )) {
    const name = string(label.name)
    names.push(name)
    if (reviewOnlyLabel(name)) return names
  }
  if (incomplete) throw incomplete
  return names
}

function byNumber(cwd: string, repo: Repo, number: number) {
  check(validNumber(number))
  let error: unknown
  try {
    const result = read(cwd, repo, { kind: "labels", numbers: [number] }, (e) => {
      error = e
    })
    const row = object(result[`p${number}`])
    const current = candidate({ ...repo, id: string(result.id) }, row)
    check(current.number === number)
    current.labels = labels(cwd, { ...repo, id: string(result.id) }, current, row)
    if (error && !current.labels.some(reviewOnlyLabel)) throw error
    return current
  } catch (e) {
    throw error ?? e
  }
}

export function lookupPr(cwd: string, pr: Pull, expected?: Branch, match?: { oid: string; openOnly?: boolean }, observe?: (row: Candidate) => void): Protection {
  try {
    const current = byNumber(cwd, pr, pr.number)
    observe?.(current)
    if (observe && current.labels?.some(reviewOnlyLabel)) return protectedPr(current)
    check((!expected || sameBranch(current.head, expected)) && (!match || (current.oid === match.oid && (!match.openOnly || current.state === "OPEN"))))
    return protectedPr(current)
  } catch (error) {
    return unknownProtection("PR 라벨 조회 실패. " + action(error), valid(pr) && validNumber(pr.number) ? `https://${pr.host}/${pr.slug}/pull/${pr.number}` : undefined)
  }
}

function report(facts: Findings, subject: string): Report {
  return (error) => {
    const reason = subject + " 조회 실패. " + action(error)
    if (!facts.incomplete) facts.incomplete = reason
    else if (!facts.incomplete.includes(" · ") && !facts.incomplete.includes(reason)) facts.incomplete += " · " + reason
  }
}

function network(cwd: string, { head, base }: Target, facts: Findings): Repo[] {
  const repos: Repo[] = []
  const ids = new Set<string>()
  const names = new Set<string>()
  function add(repo: Repo) {
    const name = repo.slug.toLowerCase()
    check(valid(repo) && repo.id && !ids.has(repo.id) && !names.has(name))
    ids.add(repo.id)
    names.add(name)
    repos.push(repo)
  }
  let remote: Row | undefined
  let unsupported: string | undefined
  let count: number | undefined
  try {
    remote = read(cwd, head, { kind: "source" })
    check(string(remote.full_name).toLowerCase() === head.slug.toLowerCase() && typeof remote.fork === "boolean")
    const source = remote.fork ? object(remote.source) : remote
    add({ host: head.host, slug: string(source.full_name), id: string(source.node_id) })
    if (remote.private !== false || remote.visibility !== "public" || source.private !== false || source.visibility !== "public")
      unsupported = head.slug + "의 서버 버전과 읽기 권한으로 권한 밖 저장소를 포함한 전체 포크 수를 확인할 수 있는지 점검한다"
    check(source.fork === false && typeof source.forks_count === "number" && Number.isSafeInteger(source.forks_count))
    count = source.forks_count
  } catch (error) {
    report(facts, head.slug + " 원본")(error)
  }
  function forks(parent: Repo) {
    const failed = report(facts, parent.slug + " 포크 목록")
    try {
      for (const row of pages(
        (after) => read(cwd, parent, { kind: "forks", after }, failed).forks,
        (row) => row.id,
        failed,
      )) {
        try {
          add({ host: head.host, slug: string(row.nameWithOwner), id: string(row.id) })
          check(row.visibility === "PUBLIC" || (unsupported && (row.visibility === "PRIVATE" || row.visibility === "INTERNAL")))
        } catch (error) {
          failed(error)
        }
      }
    } catch (error) {
      failed(error)
    }
  }
  const root = repos[0]
  if (root && (count !== 0 || facts.incomplete || unsupported)) forks(root)
  if (repos.length - 1 !== count || !repos.some((r) => sameRepo(r, head) && r.id === remote?.node_id)) facts.incomplete ??= head.slug + "의 원격 저장소 ID와 포크 목록 누락 여부를 확인한다"
  for (const repo of [head, base]) {
    if (!repo || (names.has(repo.slug.toLowerCase()) && repo.host.toLowerCase() === head.host.toLowerCase())) continue
    facts.incomplete ??= "기준 저장소가 누락됐다. 원본과 기준 저장소의 연결을 확인한다"
    if (valid(repo) && repo.host.toLowerCase() === head.host.toLowerCase()) {
      names.add(repo.slug.toLowerCase())
      repos.push({ host: repo.host, slug: repo.slug, id: sameRepo(repo, head) && typeof remote?.node_id === "string" ? remote.node_id : undefined })
    }
  }
  // 불완전한 범위에서 더 찾은 포크는 보호 안내에만 쓴다.
  if (facts.incomplete || unsupported) for (const repo of repos) if (repo !== root) forks(repo)
  facts.incomplete ??= unsupported
  return repos
}

function scan(cwd: string, repo: Repo, target: Target, facts: Findings) {
  const { head, base, number } = target
  const name = head.ref.slice(11)
  const matches: Candidate[] = []
  const missing = new Map<number, unknown>()
  const failed = report(facts, repo.slug + " 브랜치 PR 목록")
  try {
    for (const row of pages(
      (after) => {
        const result = read(cwd, repo, { kind: "branch", name, after }, failed)
        repo.id ??= string(result.id)
        return result.pullRequests
      },
      (row) => row.number,
      failed,
    )) {
      try {
        const pr = candidate(repo, row)
        check(pr.head.ref === head.ref)
        if (sameBranch(head, pr.head)) matches.push(pr)
      } catch (error) {
        failed(error)
        if (validNumber(row.number)) missing.set(row.number, row.headRefOid)
      }
    }
  } catch (error) {
    failed(error)
  }
  facts.rows.push(...matches)
  scanLabels(cwd, repo, head, matches, facts)
  if (base && sameRepo(repo, base) && number !== undefined && !matches.some((pr) => pr.number === number)) {
    facts.incomplete ??= repo.slug + " PR #" + number + "이 목록에 없다. 브랜치 연결과 누락 여부를 확인한다"
    if (!missing.has(number)) missing.set(number, undefined)
  }
  for (const [n, oid] of missing) {
    try {
      const current = byNumber(cwd, repo, n)
      check((oid == null || oid === current.oid) && sameBranch(head, current.head))
      if (current.labels?.some(reviewOnlyLabel)) facts.rows.push(current)
    } catch (error) {
      report(facts, repo.slug + " PR #" + n)(error)
    }
  }
}

function scanLabels(cwd: string, repo: Repo, head: Branch, matches: Candidate[], facts: Findings) {
  for (let i = 0; i < matches.length; i += 40) {
    const batch = matches.slice(i, i + 40)
    let result: Row | undefined
    let retryBatch = false
    try {
      result = read(cwd, repo, { kind: "labels", numbers: batch.map((pr) => pr.number) }, (error) => {
        retryBatch = true
        report(facts, repo.slug + " PR 라벨")(error)
      })
    } catch (error) {
      report(facts, repo.slug + " PR 라벨")(error)
    }
    for (const pr of batch) {
      try {
        const names = labels(cwd, repo, pr, object(result?.[`p${pr.number}`]))
        if (!retryBatch || names.some(reviewOnlyLabel)) {
          pr.labels = names
          continue
        }
      } catch (error) {
        report(facts, pr.url + " 라벨")(error)
      }
      // 재조회가 성공해도 처음 실패한 조회를 해제 근거로 쓰지 않는다.
      try {
        const current = byNumber(cwd, repo, pr.number)
        check(current.oid === pr.oid && sameBranch(current.head, head))
        if (current.labels?.some(reviewOnlyLabel)) pr.labels = current.labels
      } catch (error) {
        report(facts, pr.url + " 라벨 재조회")(error)
      }
    }
  }
}

export function lookupBranch(cwd: string, target: Target, observe?: (repos: Repo[], rows: Candidate[]) => void) {
  const facts: Findings = { rows: [] }
  try {
    check(valid(target.head) && /^refs\/heads\/.+/.test(target.head.ref) && validBranch(target.head.ref.slice(11)) && (target.number === undefined || (target.base && validNumber(target.number))))
    const repos = network(cwd, target, facts)
    for (const repo of repos) scan(cwd, repo, target, facts)
    observe?.(repos, facts.rows)
  } catch (error) {
    report(facts, "브랜치와 PR 연결")(error)
  }
  return decideBranch(target, facts)
}

// 큐가 새로 들어가는 커밋과 대조한다. 일부만 읽었으면 빈 목록과 구분한다.
export function openPullHeads(cwd: string, repo: Repository) {
  try {
    const rows: ReturnType<typeof pull>[] = []
    for (const row of pages(
      (after) => read(cwd, repo, { kind: "open", after }).pullRequests,
      (row) => row.number,
    )) {
      check(row.state === "OPEN")
      rows.push(pull(repo, row))
    }
    return rows
  } catch {
    return null
  }
}
