// 기준 브랜치의 커밋을 정한 봇의 PR 이 넣었는지 본다(설계 docs/features/merge/verify-before-merge/design.md 의 "봇만 바꾼 겹침").
// 계정은 GitHub 가 PR 과 커밋에 연결한 것이다. 커밋에 적힌 git 이름과 메일은 읽지 않는다.
// 같은 커밋의 답은 바뀌지 않아 landed-commits.json 에 적어 두고 다시 묻지 않는다. 읽지 못한 답은 적지 않는다.
// "머지된 PR 이 없다" 는 답은 나중에 바뀔 수 있어 저장소 gh 캐시에만 NONE_SEC 동안 둔다. orch 가 PR 을 머지하면 그 캐시는 바로 풀린다(lib/github/gh-scope.ts 의 any 범위). github.com 에서만 기억한다.
// 옛 답이 남아도 봇만 바꾼 겹침을 확인하지 못한 것으로 보아 기준 브랜치를 합치거나 다시 검증할 뿐이고, 통과로 바뀌지는 않는다.

import { isObject } from "../../core/json.ts"
import type { Fact } from "../../core/merge-readiness.ts"
import { jsonOf, saveText } from "../fs.ts"
import { github, jsonResult } from "../github/port.ts"
import type { CallRead } from "../github/types.ts"
import { authorOf } from "../github/rest-pr.ts"
import { oneLine } from "../output.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { stateFile } from "../state-layout.ts"
import { parseLandedCommits, type LandedCommit } from "./landed-commits.schema.ts"

const KEEP = 500
// 이 컴퓨터 밖에서 한 머지는 캐시를 풀지 못한다. GitHub 가 머지 직후 커밋과 PR 을 잇기까지의 짧은 틈도 지나가야 하므로 오래 두지 않는다.
// 판정이 1~5분마다 되풀이되므로 10분이면 되풀이 조회의 대부분이 빠진다
const NONE_SEC = 10 * 60
// 웹 화면과 API 로 만든 커밋의 committer 계정이다
const WEB_FLOW = "web-flow"

type Source = { repo: string; host: string; slug: string; base: string }

const landedFile = (repo: string) => stateFile(repo, "landed-commits.json")

function remember(repo: string, key: string, value: LandedCommit): void {
  try {
    withOwnerLock(landedFile(repo).beside(".lock"), () => {
      const known = Object.entries(parseLandedCommits(jsonOf(landedFile(repo)))).filter(([name]) => name !== key)
      saveText(landedFile(repo), `${JSON.stringify(Object.fromEntries([...known, [key, value]].slice(-KEEP)))}\n`)
    })
  } catch {
    // 적지 못하면 다음에 다시 물을 뿐이다
  }
}

// 커밋이 속한 PR 목록에서 그 커밋을 base 에 넣은 PR
function mergedInto(data: unknown, { slug, base }: Source, sha: string): Record<string, unknown>[] {
  return (Array.isArray(data) ? data.flat() : []).filter(
    (pr: unknown): pr is Record<string, unknown> =>
      isObject(pr) &&
      typeof pr.number === "number" &&
      typeof pr.merged_at === "string" &&
      pr.merge_commit_sha === sha &&
      isObject(pr.base) &&
      pr.base.ref === base &&
      isObject(pr.base.repo) &&
      String(pr.base.repo.full_name).toLowerCase() === slug.toLowerCase(),
  )
}

// sha 를 기준 브랜치에 넣은 PR. 머지된 PR 하나로 정해지지 않거나 계정을 읽지 못하면 ok: false 다. fresh 면 기억한 "PR 없음" 을 쓰지 않고 새로 읽는다
export function landedCommit(source: Source, sha: string, fresh = false): Fact<LandedCommit> {
  const { repo, host, slug, base } = source
  const key = `${host}/${slug} ${base} ${sha}`.toLowerCase()
  const known = parseLandedCommits(jsonOf(landedFile(repo)))
  if (Object.hasOwn(known, key)) return { ok: true, value: known[key] }
  const fail = (error: string) => ({ ok: false as const, error })
  const read = (path: string, how: CallRead = { cache: false }) => jsonResult<unknown>(github().repos.rest(host, `repos/${slug}/${path}?per_page=100`, { cwd: repo, ...how }, true))
  const noneSec = ({ stdout }: { stdout: string }): number => {
    try {
      const pages: unknown = JSON.parse(stdout)
      return Array.isArray(pages) && pages.every(Array.isArray) && mergedInto(pages, source, sha).length === 0 ? NONE_SEC : 0
    } catch {
      return 0
    }
  }

  const pulls = read(`commits/${sha}/pulls`, host === "github.com" ? { cacheKey: `landed:${base}`, ttlSeconds: noneSec, refresh: fresh } : undefined)
  if (!pulls.ok) return fail(oneLine(pulls.error))
  const merged = mergedInto(pulls.data, source, sha)
  if (merged.length !== 1) return fail(merged.length === 0 ? "머지된 PR 이 없다" : "머지된 PR 이 여럿이다")
  const pr = merged[0] as { number: number; user?: unknown; head?: unknown }
  const opener = authorOf(pr.user)?.login
  const head = isObject(pr.head) && typeof pr.head.sha === "string" ? pr.head.sha : ""
  if (!opener || !head) return fail(`PR #${pr.number} 을 연 계정이나 HEAD 를 읽지 못했다`)

  const rows = read(`pulls/${pr.number}/commits`)
  if (!rows.ok) return fail(oneLine(rows.error))
  const commits: LandedCommit["commits"] = []
  for (const row of (Array.isArray(rows.data) ? rows.data.flat() : []).slice(0, 2) as unknown[]) {
    const author = isObject(row) ? authorOf(row.author)?.login : undefined
    const committer = isObject(row) ? authorOf(row.committer)?.login : undefined
    if (!isObject(row) || typeof row.sha !== "string" || !author || !committer) return fail(`PR #${pr.number} 의 커밋에 연결된 GitHub 계정을 읽지 못했다`)
    commits.push({ sha: row.sha, author, committer })
  }
  if (commits.length === 0) return fail(`PR #${pr.number} 의 커밋을 읽지 못했다`)
  const value = { pr: pr.number, head, opener, commits }
  remember(repo, key, value)
  return { ok: true, value }
}

// 정한 봇이 열고 그 봇의 커밋 하나만 든 PR 이면 null, 아니면 이유다. bots 는 소문자 `app/<이름>` 이다
export function notByBot({ pr, head, opener, commits }: LandedCommit, bots: readonly string[]): string | null {
  if (!bots.includes(opener.toLowerCase())) return `PR #${pr} 을 연 계정(${opener})이 정한 봇이 아니다`
  if (commits.length !== 1) return `PR #${pr} 에 커밋이 여럿이다`
  const [commit] = commits
  if (commit.sha !== head) return `PR #${pr} 의 커밋과 HEAD 가 다르다`
  if (commit.author !== opener) return `PR #${pr} 의 커밋을 다른 계정(${commit.author})이 만들었다`
  if (commit.committer !== opener && commit.committer !== WEB_FLOW) return `PR #${pr} 의 커밋을 다른 계정(${commit.committer})이 고쳐 썼다`
  return null
}
