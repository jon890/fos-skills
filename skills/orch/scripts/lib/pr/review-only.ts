import { isObject } from "../../core/json.ts"
import { decideBranch, protectedPr, reviewOnlyLabel, sameBranch, sameRepo, unknownProtection } from "../../core/review-only.ts"
import type { Branch, Candidate, Findings, Protection, Pull, Repository, Target } from "../../core/review-only.ts"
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

function read(cwd: string, repo: Repo, q: ProtectionQuery): Row {
  check(valid(repo))
  const got = github().pulls.protection(repo, q, cwd)
  check(got.ok)
  const raw = object(got.value)
  if (q.kind === "source") return raw
  check(!raw.errors)
  const result = object(object(raw.data).repository)
  check(string(result.nameWithOwner).toLowerCase() === repo.slug.toLowerCase() && (!repo.id || result.id === repo.id))
  return result
}

// 끝 표시와 전체 건수, 중복을 함께 본다. 앞쪽에서 이미 읽은 보호 근거는 남긴다.
function* pages(fetch: (after?: string) => unknown, key: (row: Row) => unknown): Generator<Row> {
  const seen = new Set<unknown>()
  const cursors = new Set<string>()
  let after: string | undefined
  let total: number | undefined
  for (;;) {
    const page = object(fetch(after))
    const info = object(page.pageInfo)
    check(typeof page.totalCount === "number" && Number.isSafeInteger(page.totalCount) && Array.isArray(page.nodes))
    total ??= page.totalCount
    check(total === page.totalCount)
    for (const node of page.nodes) {
      const row = object(node)
      const id = key(row)
      check(id && !seen.has(id))
      seen.add(id)
      yield row
    }
    if (info.hasNextPage === false) {
      check(seen.size === total)
      return
    }
    check(info.hasNextPage === true && page.nodes.length && seen.size < total)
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

function candidate(repo: Repository, row: Row): Candidate {
  const state = string(row.state)
  const head = { host: repo.host, slug: string(object(row.headRepository).nameWithOwner), ref: "refs/heads/" + string(row.headRefName) }
  check(valid(head) && validBranch(string(row.headRefName)) && PR_STATES.has(state))
  return { ...pull(repo, row), state, head, labels: null }
}

function labels(cwd: string, repo: Repo, pr: Candidate, first: Row): string[] {
  const names: string[] = []
  for (const label of pages(
    (after) => {
      const node = after ? object(read(cwd, repo, { kind: "labels", numbers: [pr.number], after })[`p${pr.number}`]) : first
      const current = candidate(repo, node)
      check(current.number === pr.number && sameBranch(current.head, pr.head) && current.oid === pr.oid && current.state === pr.state)
      return node.labels
    },
    (row) => string(row.name).toLowerCase(),
  )) {
    const name = string(label.name)
    names.push(name)
    if (reviewOnlyLabel(name)) break
  }
  return names
}

export function lookupPr(cwd: string, pr: Pull, expected?: Branch, match?: { oid: string; openOnly?: boolean }): Protection {
  try {
    check(validNumber(pr.number))
    const row = object(read(cwd, pr, { kind: "labels", numbers: [pr.number] })[`p${pr.number}`])
    const current = candidate(pr, row)
    check(current.number === pr.number && (!expected || sameBranch(current.head, expected)) && (!match || (current.oid === match.oid && (!match.openOnly || current.state === "OPEN"))))
    current.labels = labels(cwd, pr, current, row)
    return protectedPr(current)
  } catch {
    return unknownProtection("PR이나 라벨을 확인하지 못했다", valid(pr) && validNumber(pr.number) ? `https://${pr.host}/${pr.slug}/pull/${pr.number}` : undefined)
  }
}

function network(cwd: string, head: Branch): Repo[] {
  const remote = read(cwd, head, { kind: "source" })
  check(string(remote.full_name).toLowerCase() === head.slug.toLowerCase() && remote.private === false && remote.visibility === "public" && typeof remote.fork === "boolean")
  const source = remote.fork ? object(remote.source) : remote
  const root = { host: head.host, slug: string(source.full_name), id: string(source.node_id) }
  check(valid(root) && source.private === false && source.visibility === "public" && source.fork === false && Number.isSafeInteger(source.forks_count))
  const repos = [root]
  if (source.forks_count !== 0) {
    for (const row of pages(
      (after) => read(cwd, root, { kind: "forks", after }).forks,
      (row) => row.id,
    )) {
      const fork = { host: head.host, slug: string(row.nameWithOwner), id: string(row.id) }
      check(valid(fork) && row.visibility === "PUBLIC" && fork.id !== root.id)
      repos.push(fork)
    }
  }
  check(repos.length - 1 === source.forks_count && new Set(repos.map((r) => r.slug.toLowerCase())).size === repos.length)
  check(repos.some((repo) => sameRepo(repo, head) && repo.id === remote.node_id))
  return repos
}

function scan(cwd: string, repo: Repo, head: Branch, facts: Findings) {
  const name = head.ref.slice("refs/heads/".length)
  const matches: Candidate[] = []
  try {
    for (const row of pages(
      (after) => read(cwd, repo, { kind: "branch", name, after }).pullRequests,
      (row) => row.number,
    )) {
      const pr = candidate(repo, row)
      check(pr.head.ref === head.ref)
      if (sameBranch(head, pr.head)) matches.push(pr)
    }
  } catch {
    facts.incomplete = "브랜치의 PR 목록을 확인하지 못했다"
  }
  facts.rows.push(...matches)
  for (let i = 0; i < matches.length; i += 40) {
    const batch = matches.slice(i, i + 40)
    const result = read(cwd, repo, { kind: "labels", numbers: batch.map((pr) => pr.number) })
    for (const pr of batch) {
      try {
        pr.labels = labels(cwd, repo, pr, object(result[`p${pr.number}`]))
      } catch {
        pr.labels = null
      }
    }
  }
}

export function lookupBranch(cwd: string, target: Target) {
  const facts: Findings = { rows: [] }
  try {
    check(/^refs\/heads\/.+/.test(target.head.ref) && validBranch(target.head.ref.slice(11)) && (target.number === undefined || (target.base && validNumber(target.number))))
    const repos = network(cwd, target.head)
    const base = target.base
    if (base && !repos.some((repo) => sameRepo(repo, base))) facts.incomplete = "기준 저장소가 목록에 없다"
    for (const repo of repos) {
      try {
        scan(cwd, repo, target.head, facts)
      } catch {
        facts.incomplete = "PR 라벨 조회에 실패했다"
      }
    }
  } catch {
    facts.incomplete = "원격 저장소와 포크 범위를 확인하지 못했다"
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
