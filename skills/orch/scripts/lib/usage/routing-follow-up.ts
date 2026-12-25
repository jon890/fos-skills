import { apiTarget } from "../github/gh.ts"
import { failureText, github, jsonResult } from "../github/port.ts"
import type { GhFailure } from "../github/types.ts"
import { ghTransportError } from "../github/gh-tick.ts"
import { rateLimited } from "./closed-prs.ts"
import type { Corrections } from "./routing-corrections.schema.ts"
import type { FollowUp } from "./routing-log.schema.ts"

export const FOLLOW_UP_MS = 14 * 86_400_000
const PAGE_SIZE = 100
const MAX_PAGES = 10
// 한 번에 PR 하나씩 따로 읽는 수. 남은 것은 다음 훑기가 이어 읽는다
const MAX_DETAILS = 50
const RECHECK_MS = 60 * 60_000
// 마지막 확인 시각(이 컴퓨터 시계)과 GitHub 의 updated_at 이 어긋나도 PR 이 빠지지 않게 겹쳐 읽는 구간
const CLOCK_MARGIN_MS = 10 * 60_000
export type OriginalMerge = { repo: string; pr: number; merged_at: string | null; merge_sha?: string; pr_title?: string | null; follow_up?: FollowUp }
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
  // 뒤에 영문자가 이어지면 16진 id 나 색 값(#49dfc2)이라 번호로 보지 않는다(core/board.ts 의 prSteps 와 같은 규칙). 한국어 조사는 이어져도 된다
  return new RegExp(`(?:^|[^\\w/])#${original.pr}(?![0-9A-Za-z])`).test(references) || (!!original.merge_sha && new RegExp(`\\b${original.merge_sha}\\b`, "i").test(references))
}

// 원 PR 자신의 커밋. 통합 브랜치의 PR 에는 원 PR 의 머지 커밋(GitHub 가 정한 첫 줄)이나 squash 커밋(PR 제목과 번호)이 그대로 들어 있다.
// 끝의 번호만 같은 커밋은 원 PR 을 고친다고 적은 것일 수 있어 뺄 수 없다. 그래서 PR 제목과 다른 제목으로 squash 한 커밋은 여전히 재수정으로 센다
function ownCommit(message: string, original: OriginalMerge): boolean {
  const first = message.split(/\r?\n/, 1)[0].trim()
  return first.startsWith(`Merge pull request #${original.pr} from `) || (!!original.pr_title && first === `${original.pr_title.trim()} (#${original.pr})`)
}

export function followsUp(original: OriginalMerge, target: Target, candidate: Candidate, commits: string[] = []): boolean {
  const merged = timestamp(original.merged_at)
  if (candidate.pr === original.pr || candidate.merged <= merged || candidate.merged > merged + FOLLOW_UP_MS) return false
  if (original.repo.toLowerCase() !== target.slug.toLowerCase()) return false
  const parts = [candidate.title, ...candidate.body.split(/\r?\n/), ...commits.filter((message) => !ownCommit(message, original))]
  return (
    parts.some((part) => correction.test(part.toLowerCase()) && refersTo(part, original, target)) ||
    (correction.test(candidate.title.toLowerCase()) &&
      candidate.body.split(/\r?\n/).some((line) => /^\s*(?:[-*]\s*)?(?:original(?:\s+pr)?|reverts?|fix(?:es)?|원(?:래)?\s*pr|되돌림|수정)\s*[: ]/i.test(line) && refersTo(line, original, target)))
  )
}

// 다음에 그대로 다시 물으면 되는 실패(시간 초과, 연결, 한도)인지 함께 던진다
class LookupFailure extends Error {
  readonly transient: boolean

  constructor(failure: GhFailure) {
    const text = failureText(failure)
    super(text)
    this.transient = failure.kind === "timeout" || failure.kind === "skipped" || rateLimited(text) || ghTransportError(failure.stderr || failure.stdout)
  }
}

const options = (repo: string) => ({ cwd: repo, timeoutMs: 10_000, cache: false as const })
function rest<T>(repo: string, target: Target, query: string, paginated: boolean): T {
  const got = github().repos.rest(target.host, `repos/${target.slug}/${query}`, options(repo), paginated)
  if (!got.ok) throw new LookupFailure(got.failure)
  return got.value as T
}

// 갱신 시각이 need 에 이를 때까지 읽는다. 후보는 earliest 뒤 latest 까지 머지된 PR 이다
function listCandidates(
  repo: string,
  target: Target,
  need: number,
  earliest: number,
  latest: number,
): { candidates: Candidate[]; merges: Map<number, { at: number; oid: string }>; coveredAfter: number } {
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
      if (merged > earliest && merged <= latest) {
        if (typeof row.title !== "string" || (row.body !== null && typeof row.body !== "string")) throw new Error("후속 PR 연결 정보 누락")
        candidates.push({ pr: Number(row.number), merged, title: row.title, body: row.body ?? "" })
      }
    }
    if (rows.length < PAGE_SIZE || updated <= need) return { candidates, merges, coveredAfter: -Infinity }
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
  const got = github().pulls.viewJson(String(original.pr), "mergeCommit,state,mergedAt,url", options(repo))
  if (!got.ok) throw new LookupFailure(got.failure)
  const { mergeCommit, state, mergedAt, url } = got.value as { mergeCommit?: { oid?: unknown }; state?: string; mergedAt?: string; url?: string }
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

// 앞 확인이 끝까지 읽은 기록(observing)은 그 뒤에 바뀐 PR 만 다시 보면 된다. 이런 기록은 목록 조회나 한도, 연결 실패에는
// 고쳐 쓰지 않는다. 확인 시각과 찾은 PR 이 남아 다음 훑기가 이어 읽고, 페이지 한도 때문에 잃지 않는다
function readFrom(row: OriginalMerge): number {
  const merged = timestamp(row.merged_at)
  const checked = timestamp(row.follow_up?.checked_at)
  return row.follow_up?.state === "observing" && Number.isFinite(checked) ? Math.max(merged, checked - CLOCK_MARGIN_MS) : merged
}

export function observeFollowUps(repo: string, records: OriginalMerge[], now: number, corrections: Corrections = new Map()): FollowUpUpdate[] {
  const pending = records
    .filter((row) => {
      const merged = timestamp(row.merged_at)
      return (
        Number.isFinite(merged) &&
        merged <= now &&
        row.follow_up?.state !== "complete" &&
        !row.follow_up?.final_reason &&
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
  // 저장소나 목록을 읽지 못하면 앞 확인이 성공한 기록은 그대로 둔다
  const allUnavailable = (rows: OriginalMerge[]) => rows.filter((row) => readFrom(row) === timestamp(row.merged_at)).map((row) => unavailable(row))
  let target: Target | null
  try {
    const result = jsonResult<{ url?: string }>(github().repos.info(null, "url", options(repo)))
    target = result.ok && result.data.url ? apiTarget(result.data.url.replace(/\/?$/, "/")) : null
  } catch {
    target = null
  }
  if (!target) return allUnavailable(pending)
  const local = pending.filter((row) => row.repo.toLowerCase() === target.slug.toLowerCase())
  if (!local.length) return []
  let batch: ReturnType<typeof listCandidates>
  try {
    const merges = local.map((row) => timestamp(row.merged_at))
    batch = listCandidates(repo, target, Math.min(...local.map(readFrom)), Math.min(...merges), Math.min(now, Math.max(...merges) + FOLLOW_UP_MS))
  } catch {
    return allUnavailable(local)
  }
  let details = 0
  const updates: FollowUpUpdate[] = []
  for (const original of local) {
    const merged = timestamp(original.merged_at)
    const from = readFrom(original)
    if (from < batch.coveredAfter) {
      const update = unavailable(original)
      // 머지 시각부터 읽어야 하는데 이르지 못하고 관찰 기간도 끝났을 때만 끝낸다. 조회 실패는 여기 오지 않는다
      if (from === merged && now > merged + FOLLOW_UP_MS) update.follow_up.final_reason = "listing_range"
      updates.push(update)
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
      // 머지 시각 뒤부터 읽지 않았으면 앞 확인에서 찾은 PR 을 이어 받는다
      const prs = new Set<number>(from > merged ? original.follow_up?.prs : [])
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
    } catch (e) {
      // 그 밖의 실패는 unavailable 로 적어 한 시간 뒤에 다시 읽는다. 남겨 두면 같은 기록이 매번 뒤의 기록을 막는다
      if (from === merged || !(e instanceof LookupFailure && e.transient)) updates.push(unavailable(original, oid))
      // 실패한 조회는 다음 훑기에서 다시 한다. 같은 배치에서 오류나 한도를 반복 호출하지 않는다.
      break
    }
  }
  return updates
}
