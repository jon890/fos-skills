import { isObject } from "../../core/json.ts"
import type { Batch, BatchPull } from "../../core/batches.schema.ts"
import { isDeepStrictEqual } from "node:util"
import type { Candidate, Branch, Protection, Repository, Target } from "../../core/review-only.ts"
import { github } from "../github/port.ts"
import { lookupBranch, lookupPr, openPullHeads, observeScope, type Scope } from "../pr/review-only.ts"
import { validOid } from "../pr/write-record.schema.ts"

export class WriteHeld extends Error {}

export function requireKnown(ok: unknown, reason = "변경 대상을 확인하지 못했다"): asserts ok {
  if (!ok) throw new WriteHeld(reason)
}

export function allow(p: Protection) {
  requireKnown(p.status === "꺼짐", `${p.url ?? ""} 보호 ${p.status} · ${p.reason ?? "변경 보류"}`)
}

// 한 번의 발송에서만 보존한다. 불완전한 조회가 있어도 나머지 대상의 보호 주소를 먼저 알린다.
export class WriteProof {
  readonly scopes = new Map<string, Scope>()
  readonly facts: unknown[] = []
  private invalidNetwork = false
  private unknown?: Protection
  private readonly rows = new Map<string, Candidate>()

  scope(repo: Repository) {
    return this.scopes.get((repo.host + "/" + repo.slug).toLowerCase())
  }

  allow(p: Protection) {
    if (p.status === "켜짐") allow(p)
    if (p.status === "확인 불가") this.unknown ??= p
  }

  private record(row: Candidate, base?: string, baseOid?: string) {
    const key = row.url.toLowerCase()
    const prior = this.rows.get(key)
    row.labels?.sort()
    if (
      !row.refs ||
      (row.head.slug.toLowerCase() === row.slug.toLowerCase() && row.refs.headId !== row.refs.baseId) ||
      (base && base !== row.refs.base) ||
      (baseOid && baseOid !== row.refs.baseOid) ||
      (prior && !isDeepStrictEqual(prior, row))
    )
      this.unknown ??= { status: "확인 불가", url: row.url, reason: "PR의 저장소나 브랜치, 커밋과 라벨을 다시 확인한다" }
    this.rows.set(key, row)
  }

  pr(cwd: string, repo: Repository, number: number, head?: Branch, oid?: string, openOnly = true, base?: string, baseOid?: string) {
    const result = lookupPr(cwd, { ...repo, number }, head, oid ? { oid, openOnly } : undefined, (row) => this.record(row, base, baseOid))
    this.allow(result)
    return result.url ?? null
  }

  head(url: string | null) {
    return url ? this.rows.get(url.toLowerCase())?.head : undefined
  }

  branch(cwd: string, target: Target) {
    const result = lookupBranch(cwd, target, (repos, rows) => {
      this.facts.push([target, repos])
      const parents = new Map(repos.map((r) => [r.id, this.scope(r)?.parent]))
      const root = repos[0]?.id
      for (const repo of repos) {
        const seen = new Set<string>()
        let id: unknown = repo.id
        while (typeof id === "string" && id !== root && !seen.has(id)) {
          seen.add(id)
          id = parents.get(id)
        }
        if (!root || id !== root || parents.get(root) !== null) this.invalidNetwork = true
      }
      const remote = repos.find((r) => r.slug.toLowerCase() === target.head.slug.toLowerCase())
      for (const row of rows) {
        this.record(row)
        if (row.refs?.headId !== remote?.id) this.unknown ??= { status: "확인 불가", reason: "출발 저장소가 바뀌었다" }
      }
    })
    this.allow(result.branch)
    return result.pr
  }

  finish() {
    if (this.unknown) allow(this.unknown)
    requireKnown(!this.invalidNetwork, "보호 확인 불가 · 원본과 포크의 연결을 다시 확인한다")
    return structuredClone([this.facts, this.rows])
  }
}

export function recheck(work: (proof: WriteProof) => void) {
  const read = () => {
    const proof = new WriteProof()
    const scopes = proof.scopes
    let viewer: unknown
    let incomplete = false
    observeScope(
      (repo, scope) => {
        const key = (repo.host + "/" + repo.slug).toLowerCase()
        viewer ??= scope.viewer
        if (
          typeof viewer !== "string" ||
          !viewer ||
          viewer !== scope.viewer ||
          typeof scope.id !== "string" ||
          !scope.id ||
          typeof scope.permission !== "string" ||
          !scope.permission ||
          !((scope.fork === false && scope.parent === null) || (scope.fork === true && typeof scope.parent === "string" && scope.parent)) ||
          (scopes.has(key) && !isDeepStrictEqual(scopes.get(key), scope))
        )
          incomplete = true
        scopes.set(key, scope)
      },
      () => work(proof),
    )
    if (incomplete) proof.allow({ status: "확인 불가", reason: "조회 계정과 저장소 권한, 원본과 포크의 관계를 다시 확인한다" })
    proof.facts.push(scopes)
    return proof.finish()
  }
  requireKnown(isDeepStrictEqual(read(), read()), "보호 확인 불가 · 조회 중 권한이나 대상이 바뀌었다. 처음부터 다시 확인한다")
}

export function checkGroup(cwd: string, repo: Repository, batch: Batch, pull: BatchPull, proof: WriteProof) {
  requireKnown(batch.repository === `${repo.host}/${repo.slug}`.toLowerCase() && pull.prs.length > 0)
  proof.facts.push([batch.id, batch.base, pull.prs, pull.branch, pull.head, pull.baseCommit])
  for (const number of pull.prs) {
    const member = batch.members.find((m) => m.pr === number)
    requireKnown(member && !member.removed)
    proof.pr(cwd, repo, number, { ...repo, ref: "refs/heads/" + member.branch }, member.head, true, batch.base)
  }
  if (pull.pr !== null) proof.pr(cwd, repo, pull.pr, { ...repo, ref: "refs/heads/" + pull.branch }, pull.head, true, batch.base)
}

// 비교 응답의 페이지 수만으로 완전성을 판정하지 않는다. 커밋 중복과 누락도 보류한다.
function incoming(cwd: string, repo: Repository, base: string, oid: string) {
  const got = github().repos.rest(repo.host, `repos/${repo.slug}/compare/${base}...${oid}?per_page=100`, { cwd, cache: false }, true)
  requireKnown(got.ok && Array.isArray(got.value) && got.value.length)
  const commits = new Set<string>()
  let count: unknown
  for (const page of got.value) {
    requireKnown(isObject(page) && isObject(page.base_commit) && page.base_commit.sha === base && Array.isArray(page.commits) && Number.isSafeInteger(page.total_commits))
    count ??= page.total_commits
    requireKnown(page.total_commits === count)
    for (const commit of page.commits) {
      requireKnown(isObject(commit) && validOid(commit.sha) && !commits.has(commit.sha))
      commits.add(commit.sha)
    }
  }
  requireKnown(commits.size === count && commits.has(oid), "새 커밋 목록을 확인하지 못했다")
  return commits
}

export function checkMerge(cwd: string, repo: Repository, number: number, oid: string, method: string, base: string, proof: WriteProof) {
  const read = () => {
    const result = github().repos.rest(repo.host, `repos/${repo.slug}/pulls/${number}`, { cwd, cache: false }, false)
    requireKnown(result.ok && isObject(result.value))
    const p = result.value
    requireKnown(p.number === number && p.state === "open" && p.draft === false && isObject(p.head) && p.head.sha === oid && isObject(p.base) && p.base.ref === base && validOid(p.base.sha))
    return p.base.sha
  }
  proof.branch(cwd, { head: { ...repo, ref: "refs/heads/" + base }, base: repo })
  // 비교가 실패해도 호출자가 구성원과 직접 머지할 PR의 보호를 따로 확인한다.
  let sha: string
  let indirect: NonNullable<ReturnType<typeof openPullHeads>> = []
  try {
    sha = read()
    proof.facts.push(sha)
    if (method === "merge") {
      const commits = incoming(cwd, repo, sha, oid)
      proof.facts.push(commits)
      const heads = openPullHeads(cwd, repo)
      requireKnown(heads?.some((p) => p.number === number && p.oid === oid) && heads, "열린 PR 목록을 확인하지 못했다")
      indirect = heads.filter((pr) => pr.number !== number && commits.has(pr.oid))
      proof.facts.push(new Set(indirect.map((pr) => pr.number)))
    }
  } catch (error) {
    proof.allow({ status: "확인 불가", reason: error instanceof WriteHeld ? error.message : "머지 기준과 간접 머지 대상을 다시 확인한다" })
    return undefined
  }
  for (const pr of indirect) proof.pr(cwd, repo, pr.number, undefined, pr.oid)
  try {
    requireKnown(read() === sha, "머지 기준이 바뀌었다")
  } catch {
    proof.allow({ status: "확인 불가", reason: "머지 기준이 바뀌었거나 확인할 수 없다" })
  }
  return sha
}
