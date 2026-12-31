import { isObject } from "../../core/json.ts"
import type { Batch, BatchPull } from "../../core/batches.schema.ts"
import type { Protection, Repository } from "../../core/review-only.ts"
import { github } from "../github/port.ts"
import { lookupBranch, lookupPr, openPullHeads } from "../pr/review-only.ts"
import { validOid } from "../pr/write-record.schema.ts"

export class WriteHeld extends Error {}

export function requireKnown(ok: unknown, reason = "변경 대상을 확인하지 못했다"): asserts ok {
  if (!ok) throw new WriteHeld(reason)
}

export function allow(p: Protection) {
  requireKnown(p.status === "꺼짐", `${p.url ?? ""} 보호 ${p.status} · ${p.reason ?? "변경 보류"}`)
}

export function checkGroup(cwd: string, repo: Repository, batch: Batch, pull: BatchPull) {
  requireKnown(batch.repository === `${repo.host}/${repo.slug}`.toLowerCase() && pull.prs.length > 0)
  for (const number of pull.prs) {
    const member = batch.members.find((m) => m.pr === number)
    requireKnown(member && !member.removed)
    allow(lookupPr(cwd, { ...repo, number }, undefined, { oid: member.head, openOnly: true }))
  }
  if (pull.pr !== null) allow(lookupPr(cwd, { ...repo, number: pull.pr }, { ...repo, ref: "refs/heads/" + pull.branch }, { oid: pull.head, openOnly: true }))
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

export function checkMerge(cwd: string, repo: Repository, number: number, oid: string, method: string, base: string) {
  const read = () => {
    const result = github().repos.rest(repo.host, `repos/${repo.slug}/pulls/${number}`, { cwd, cache: false }, false)
    requireKnown(result.ok && isObject(result.value))
    const p = result.value
    requireKnown(p.number === number && p.state === "open" && p.draft === false && isObject(p.head) && p.head.sha === oid && isObject(p.base) && p.base.ref === base && validOid(p.base.sha))
    return p.base.sha
  }
  const sha = read()
  allow(lookupBranch(cwd, { head: { ...repo, ref: "refs/heads/" + base }, base: repo }).branch)
  if (method === "merge") {
    const commits = incoming(cwd, repo, sha, oid)
    const heads = openPullHeads(cwd, repo)
    requireKnown(heads?.some((p) => p.number === number && p.oid === oid) && heads, "열린 PR 목록을 확인하지 못했다")
    for (const pr of heads) if (pr.number !== number && commits.has(pr.oid)) allow(lookupPr(cwd, pr, undefined, { oid: pr.oid, openOnly: true }))
  }
  requireKnown(read() === sha, "머지 기준이 바뀌었다")
}
