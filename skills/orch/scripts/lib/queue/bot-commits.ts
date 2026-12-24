// 읽지 않은 커밋으로 보류한 봇 PR 을 상주 루프가 다시 걸어도 되는지 본다. 규칙은 docs/features/merge/unread-commits/design.md 의 「봇이 스스로 올린 커밋」 이다.
//
// 버전 봇은 제 PR 을 스스로 새로 올리거나 force-push 한다. 기준 브랜치에 없는 커밋이 모두 그 봇의 것이면 사람이나 worker 의 커밋이 섞이지 않았다.
// 작성자는 GitHub 가 커밋에 이은 계정(REST 의 author)으로 본다. 커밋에 적힌 git 이름과 메일은 읽지 않는다.
// 기준 브랜치만 합친 커밋은 빼고 본다. 내용이 git 의 자동 합치기와 같아야 한다(lib/pr/feature-evidence.ts 의 baseMergesOnly)

import { isObject } from "../../core/json.ts"
import { oneLine } from "../output.ts"
import { github, jsonResult } from "../github/port.ts"
import { authorOf } from "../github/rest-pr.ts"
import { baseHead, fetchPrHead } from "../pr/conflicts.ts"
import { baseMergesOnly } from "../pr/feature-evidence.ts"

// GitHub 는 PR 의 커밋을 이 수까지만 준다. 다 찬 목록은 빠진 커밋이 있을 수 있다
const COMMITS_MAX = 250

type BotPr = { number: number; author: string; branch: string; head: string; base: string; host: string; slug: string }

// 그 봇의 커밋뿐이면 ok 다. 아니면 이유다. error 는 작성자를 확인하지 못한 것이다
export function botCommitsOnly(repo: string, pr: BotPr): { ok: true } | { ok: false; reason: string; error?: true } {
  const unknown = (reason: string) => ({ ok: false as const, reason: `커밋 작성자를 확인하지 못했다: ${reason}`, error: true as const })
  // gh 와 authorOf 는 봇 계정만 `app/<이름>` 으로 낸다
  if (!pr.author.startsWith("app/")) return { ok: false, reason: `PR 을 연 계정(${pr.author})이 봇이 아니다` }
  const got = jsonResult<unknown>(github().repos.rest(pr.host, `repos/${pr.slug}/pulls/${pr.number}/commits?per_page=100`, { cwd: repo, cache: false }, true))
  if (!got.ok) return unknown(oneLine(got.error))
  const rows = Array.isArray(got.data) ? got.data.flat() : []
  if (rows.length >= COMMITS_MAX) return unknown(`커밋이 ${COMMITS_MAX}개 이상이다`)
  if (!rows.some((row) => isObject(row) && row.sha === pr.head)) return unknown(`커밋 목록에 HEAD ${pr.head.slice(0, 8)} 가 없다`)
  let fetched: boolean | null = null
  for (const row of rows) {
    if (!isObject(row) || typeof row.sha !== "string") return unknown("커밋 목록의 행을 읽지 못했다")
    const author = authorOf(row.author)
    if (author?.login === pr.author) continue
    const parents = Array.isArray(row.parents) ? row.parents.flatMap((parent) => (isObject(parent) && typeof parent.sha === "string" ? [parent.sha] : [])) : []
    if (parents.length === 2) {
      fetched ??= baseHead(repo, pr.base).ok && fetchPrHead(repo, { number: pr.number, headRefName: pr.branch, headRefOid: pr.head, isCrossRepository: false }).ok
      if (fetched && baseMergesOnly(repo, row.sha, parents[0], pr.base)) continue
    }
    if (!author) return unknown(`커밋 ${row.sha.slice(0, 8)} 에 이어진 GitHub 계정이 없다`)
    return { ok: false, reason: `다른 작성자(${author.login})의 커밋 ${row.sha.slice(0, 8)} 이 섞였다` }
  }
  return { ok: true }
}
