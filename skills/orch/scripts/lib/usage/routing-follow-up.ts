import { apiTarget } from "../github/gh.ts"
import { github, jsonResult } from "../github/port.ts"

export const FOLLOW_UP_MS = 14 * 86_400_000
const PAGE_SIZE = 100
const MAX_PAGES = 10
// 한 번에 PR 하나씩 따로 읽는 수. 남은 것은 다음 훑기가 이어 읽는다
const MAX_DETAILS = 50
const RECHECK_MS = 60 * 60_000
export type FollowUp = { state: "observing" | "unavailable" | "complete"; checked_at: string | null; prs: number[] }
export type OriginalMerge = { repo: string; pr: number; merged_at: string | null; merge_sha?: string; follow_up?: FollowUp }
// 머지된 PR 번호마다 수정이나 되돌림을 말한 커밋 글. 머지 뒤에는 바뀌지 않아 한 번만 읽는다
export type Corrections = Map<number, string[]>
export type FollowUpUpdate = { original: OriginalMerge; merge_sha?: string; follow_up: FollowUp }
type Target = { host: string; slug: string }
type Candidate = { pr: number; merged: number; title: string; body: string }
const sha = (input: unknown): input is string => typeof input === "string" && /^[a-f0-9]{40}$/i.test(input)
const timestamp = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN)
// 바꾸면 이미 읽은 PR 에는 적용되지 않는다. 저장 파일(routing-corrections.json)의 이름도 바꿔 다시 읽게 한다
const correction = /\b(?:revert(?:s|ed|ing)?|fix(?:es|ed|ing)?|bugfix|hotfix|regression|roll(?:s|ed|ing)? back|rollback)\b|되돌[림리렸]|롤백|결함\s*수정|오류\s*수정|버그\s*수정|회귀\s*수정/

function refersTo(text: string, original: OriginalMerge, target: Target): boolean {
  const references = text
    .replace(/https?:\/\/[^\s)>]+/gi, (url) => {
      const link = /^(https?:\/\/[^/]+)\/([^/]+\/[^/]+)\/(pull|commit)\/([\w]+)(?:[/?#]|$)/i.exec(url)
      if (!link || link[1].split("://")[1].toLowerCase() !== target.host.toLowerCase() || link[2].toLowerCase() !== target.slug.toLowerCase()) return ""
      return link[3].toLowerCase() === "pull" ? `#${link[4]}` : link[4]
    })
    .replace(/([\w.-]+\/[\w.-]+)#(\d+)/g, (_, repo: string, pr: string) => (repo.toLowerCase() === target.slug.toLowerCase() ? `#${pr}` : ""))
  return new RegExp(`(?:^|[^\\w/])#${original.pr}(?!\\d)`).test(references) || (!!original.merge_sha && new RegExp(`\\b${original.merge_sha}\\b`, "i").test(references))
}

export function followsUp(original: OriginalMerge, target: Target, candidate: Candidate, commits: string[] = []): boolean {
  const merged = timestamp(original.merged_at)
  if (candidate.pr === original.pr || candidate.merged <= merged || candidate.merged > merged + FOLLOW_UP_MS) return false
  if (original.repo.toLowerCase() !== target.slug.toLowerCase()) return false
  const parts = [candidate.title, ...candidate.body.split(/\r?\n/), ...commits]
  return (
    parts.some((part) => correction.test(part.toLowerCase()) && refersTo(part, original, target)) ||
    (correction.test(candidate.title.toLowerCase()) &&
      candidate.body.split(/\r?\n/).some((line) => /^\s*(?:[-*]\s*)?(?:original(?:\s+pr)?|reverts?|fix(?:es)?|원(?:래)?\s*pr|되돌림|수정)\s*[: ]/i.test(line) && refersTo(line, original, target)))
  )
}

const options = (repo: string) => ({ cwd: repo, timeoutMs: 10_000, cache: false as const })
function rest<T>(repo: string, target: Target, query: string, paginated: boolean): T {
  const result = jsonResult<T>(github().repos.rest(target.host, `repos/${target.slug}/${query}`, options(repo), paginated))
  if (!result.ok) throw new Error(result.error)
  return result.data
}

function listCandidates(repo: string, target: Target, oldest: number, latest: number): { candidates: Candidate[]; merges: Map<number, { at: number; oid: string }>; coveredAfter: number } {
  const candidates: Candidate[] = []
  const merges = new Map<number, { at: number; oid: string }>()
  const seen = new Set<number>()
  let updated = Infinity
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = rest<Array<Record<string, unknown>>>(repo, target, `pulls?state=closed&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`, false)
    if (!Array.isArray(rows) || rows.length > PAGE_SIZE) throw new Error("후속 PR 목록 형식 오류")
    for (const row of rows) {
      const at = timestamp(row?.updated_at)
      const merged = timestamp(row?.merged_at)
      if (!row || !Number.isSafeInteger(row.number) || seen.has(Number(row.number)) || !Number.isFinite(at) || at > updated || (row.merged_at !== null && (!Number.isFinite(merged) || merged > at)))
        throw new Error("후속 PR 목록 범위 오류")
      seen.add(Number(row.number))
      updated = at
      if (Number.isFinite(merged) && sha(row.merge_commit_sha)) merges.set(Number(row.number), { at: merged, oid: row.merge_commit_sha })
      if (merged > oldest && merged <= latest) {
        if (typeof row.title !== "string" || (row.body !== null && typeof row.body !== "string")) throw new Error("후속 PR 연결 정보 누락")
        candidates.push({ pr: Number(row.number), merged, title: row.title, body: row.body ?? "" })
      }
    }
    if (rows.length < PAGE_SIZE || updated <= oldest) return { candidates, merges, coveredAfter: -Infinity }
  }
  return { candidates, merges, coveredAfter: updated }
}

function commitMessages(repo: string, target: Target, pr: number): string[] {
  const pages = rest<Array<Array<{ commit?: { message?: unknown } }>>>(repo, target, `pulls/${pr}/commits?per_page=100`, true)
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error("후속 PR 커밋 목록 형식 오류")
  const commits = pages.flat()
  if (!commits.length || commits.length >= 250 || commits.some((row) => typeof row?.commit?.message !== "string")) throw new Error("후속 PR 커밋 조회 범위 오류")
  // 다른 글은 followsUp 의 결과를 바꾸지 않는다
  return commits.map((row) => row.commit!.message as string).filter((message) => correction.test(message.toLowerCase()))
}

function readMergeSha(repo: string, target: Target, original: OriginalMerge): string {
  const result = jsonResult<{ mergeCommit?: { oid?: unknown }; state?: string; mergedAt?: string; url?: string }>(
    github().pulls.viewJson(String(original.pr), "mergeCommit,state,mergedAt,url", options(repo)),
  )
  if (!result.ok) throw new Error(result.error)
  const { mergeCommit, state, mergedAt, url } = result.data
  const found = url && apiTarget(url)
  if (
    state !== "MERGED" ||
    timestamp(mergedAt) !== timestamp(original.merged_at) ||
    !sha(mergeCommit?.oid) ||
    !found ||
    found.host.toLowerCase() !== target.host.toLowerCase() ||
    found.slug.toLowerCase() !== target.slug.toLowerCase()
  )
    throw new Error("원 PR 머지 SHA 확인 실패")
  return mergeCommit.oid
}

export function observeFollowUps(repo: string, records: OriginalMerge[], now: number, corrections: Corrections = new Map()): FollowUpUpdate[] {
  const pending = records
    .filter((row) => {
      const merged = timestamp(row.merged_at)
      return (
        Number.isFinite(merged) &&
        merged <= now &&
        row.follow_up?.state !== "complete" &&
        (!row.follow_up?.checked_at || (row.follow_up.state === "observing" && now >= merged + FOLLOW_UP_MS) || now >= timestamp(row.follow_up.checked_at) + RECHECK_MS)
      )
    })
    .sort((a, b) => timestamp(b.merged_at) - timestamp(a.merged_at))
  if (!pending.length) return []
  const checked_at = new Date(now).toISOString()
  const unavailable = (original: OriginalMerge, merge_sha = original.merge_sha): FollowUpUpdate => ({
    original,
    ...(merge_sha ? { merge_sha } : {}),
    follow_up: { state: "unavailable", checked_at, prs: [] },
  })
  let target: Target | null
  try {
    const result = jsonResult<{ url?: string }>(github().repos.info(null, "url", options(repo)))
    target = result.ok && result.data.url ? apiTarget(result.data.url.replace(/\/?$/, "/")) : null
  } catch {
    target = null
  }
  if (!target) return pending.map((row) => unavailable(row))
  const local = pending.filter((row) => row.repo.toLowerCase() === target.slug.toLowerCase())
  if (!local.length) return []
  let batch: ReturnType<typeof listCandidates>
  try {
    batch = listCandidates(repo, target, Math.min(...local.map((row) => timestamp(row.merged_at))), Math.min(now, Math.max(...local.map((row) => timestamp(row.merged_at))) + FOLLOW_UP_MS))
  } catch {
    return local.map((row) => unavailable(row))
  }
  let details = 0
  const updates: FollowUpUpdate[] = []
  for (const original of local) {
    const merged = timestamp(original.merged_at)
    if (merged < batch.coveredAfter) {
      updates.push(unavailable(original))
      continue
    }
    const listed = batch.merges.get(original.pr)
    let oid = original.merge_sha ?? (listed?.at === merged ? listed.oid : undefined)
    try {
      if (!sha(oid)) {
        if (++details > MAX_DETAILS) return updates
        oid = readMergeSha(repo, target, original)
      }
      const withSha = { ...original, merge_sha: oid }
      const prs = new Set<number>()
      for (const candidate of batch.candidates) {
        if (candidate.pr === original.pr || candidate.merged <= merged || candidate.merged > merged + FOLLOW_UP_MS) continue
        if (followsUp(withSha, target, candidate)) {
          prs.add(candidate.pr)
          continue
        }
        if (!corrections.has(candidate.pr)) {
          if (++details > MAX_DETAILS) return updates
          corrections.set(candidate.pr, commitMessages(repo, target, candidate.pr))
        }
        if (followsUp(withSha, target, candidate, corrections.get(candidate.pr))) prs.add(candidate.pr)
      }
      updates.push({
        original,
        merge_sha: oid,
        follow_up: { state: now < merged + FOLLOW_UP_MS ? "observing" : "complete", checked_at, prs: [...prs].sort((a, b) => a - b) },
      })
    } catch {
      updates.push(unavailable(original, oid))
      // 실패한 조회는 다음 훑기에서 다시 한다. 같은 배치에서 오류나 한도를 반복 호출하지 않는다.
      break
    }
  }
  return updates
}
