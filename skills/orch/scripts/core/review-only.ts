export type Repository = { host: string; slug: string }
export type Branch = Repository & { ref: string }
export type Pull = Repository & { number: number }
export type Candidate = Pull & {
  url: string
  state: string
  head: Branch
  oid: string
  labels: string[] | null
  refs?: { headId: string; baseId: string; base: string; baseOid: string; draft: boolean }
}
export type Target = { head: Branch; base?: Repository; number?: number; linked?: boolean }
export type Protection = { status: "켜짐" | "꺼짐" | "확인 불가"; url?: string; reason?: string }
export type Findings = { rows: Candidate[]; incomplete?: string }

export function sameRepo(a: Repository, b: Repository): boolean {
  return a.host.toLowerCase() === b.host.toLowerCase() && a.slug.toLowerCase() === b.slug.toLowerCase()
}

export function sameBranch(a: Branch, b: Branch): boolean {
  return sameRepo(a, b) && a.ref === b.ref
}

export function unknownProtection(reason: string, url?: string): Protection {
  return { status: "확인 불가", reason, url }
}

export function reviewOnlyLabel(name: string): boolean {
  return name.toLowerCase() === "orch:review-only"
}

export function protectedPr(row: Candidate): Protection {
  if (!row.labels) return unknownProtection("라벨을 확인하지 못했다", row.url)
  return row.labels.some(reviewOnlyLabel) ? { status: "켜짐", url: row.url, reason: "점검 전용 PR이다" } : { status: "꺼짐", url: row.url }
}

// PR의 상태와 해당 브랜치를 바꿀 수 있는지는 별개다.
export function decideBranch(target: Target, facts: Findings): { pr: Protection | null; branch: Protection } {
  const rows = facts.rows.filter((row) => sameBranch(target.head, row.head))
  const candidates = rows.filter((row) => (!target.base || sameRepo(target.base, row)) && (target.number === undefined ? row.state === "OPEN" : row.number === target.number))
  const known = rows.map(protectedPr)
  const on = known.find((p) => p.status === "켜짐")
  const missing = (target.linked && target.number === undefined) || (target.number !== undefined && !candidates.length)
  const unresolved = facts.incomplete ?? (candidates.length > 1 ? "열린 PR이 여럿이다" : missing ? "기존 PR 연결을 확인하지 못했다" : undefined)
  const direct = candidates.length === 1 ? protectedPr(candidates[0]) : null
  const pr = unresolved && !(target.number !== undefined && direct?.status === "켜짐") ? unknownProtection(unresolved) : direct
  const branch = on ?? (unresolved ? unknownProtection(unresolved) : (known.find((p) => p.status === "확인 불가") ?? { status: "꺼짐" }))
  return { pr, branch }
}
