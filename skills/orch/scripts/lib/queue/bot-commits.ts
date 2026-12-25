// 봇 PR 의 커밋이 모두 그 봇의 것인지 본다. 규칙은 docs/features/merge/unread-commits/design.md 의 「봇이 스스로 올린 커밋」 이다.
// 부르는 곳은 둘이다.
//   봇 PR 단계(loop/steps/bot-prs.ts)      읽지 않은 커밋으로 보류한 봇 PR 을 다시 걸어도 되는지 정한다
//   머지 전 조건(lib/pr/merge-readiness.ts)  queue.auto_review.skip_authors 의 봇 PR 에서 건너뛴 리뷰를 인정할지 정한다
//
// 버전 봇은 제 PR 을 스스로 새로 올리거나 force-push 한다. 기준 브랜치에 없는 커밋이 모두 그 봇의 것이면 사람이나 worker 의 커밋이 섞이지 않았다.
// 작성자는 GitHub 가 커밋에 연결한 계정(REST 의 author, committer)으로 본다. 커밋에 적힌 git 이름과 메일은 읽지 않는다.
// amend 나 rebase 로 봇의 커밋을 고쳐 쓰면 author 는 봇으로 남고 committer 만 바뀐다. 그래서 committer 도 그 봇이거나 web-flow 여야 한다.
// 기준 브랜치만 합친 커밋은 빼고 본다. 내용이 git 의 자동 합치기와 같아야 한다(lib/pr/feature-evidence.ts 의 baseMergesOnly)

import { isObject } from "../../core/json.ts"
import { oneLine } from "../output.ts"
import { github, jsonResult } from "../github/port.ts"
import { authorOf } from "../github/rest-pr.ts"
import { git } from "../git.ts"
import { baseMergesOnly } from "../pr/feature-evidence.ts"

// GitHub 는 PR 의 커밋을 이 수까지만 준다. 다 찬 목록은 빠진 커밋이 있을 수 있다
const COMMITS_MAX = 250

type BotPr = { number: number; author: string; head: string; base: string; host: string; slug: string }

// 웹 화면과 API 로 만든 커밋의 committer 계정이다
const WEB_FLOW = "web-flow"

// 그 봇의 커밋뿐이면 ok 다. 아니면 이유다.
// error 는 읽지 못한 것이라 다음 틱에 다시 본다. 없으면 같은 HEAD 에서 바뀌지 않는 결과라 부르는 쪽이 적어 두고 다시 묻지 않는다.
// unsure 는 누구의 커밋인지 확인하지 못했다는 뜻이고, mergedHead 는 HEAD 가 합치기 커밋이라는 뜻이다. fetchRefs 는 기준 브랜치와 PR HEAD 를 받고 성공했는지 돌려준다. 합치기 커밋을 볼 때 한 번만 부른다
export function botCommitsOnly(repo: string, pr: BotPr, fetchRefs: () => boolean): { ok: true } | { ok: false; reason: string; unsure?: true; error?: true; mergedHead?: boolean } {
  const unsure = (reason: string) => ({ ok: false as const, reason: `커밋 작성자를 확인하지 못했다: ${reason}`, unsure: true as const })
  const failed = (reason: string) => ({ ...unsure(reason), error: true as const })
  // gh 와 authorOf 는 봇 계정만 `app/<이름>` 으로 낸다
  if (!pr.author.startsWith("app/")) return { ok: false, reason: `PR 을 연 계정(${pr.author})이 봇이 아니다` }
  const got = jsonResult<unknown>(github().repos.rest(pr.host, `repos/${pr.slug}/pulls/${pr.number}/commits?per_page=100`, { cwd: repo, cache: false }, true))
  if (!got.ok) return failed(oneLine(got.error))
  const rows = Array.isArray(got.data) ? got.data.flat() : []
  if (!rows.some((row) => isObject(row) && row.sha === pr.head)) {
    return rows.length >= COMMITS_MAX ? unsure(`커밋이 ${COMMITS_MAX}개 이상이다`) : failed(`커밋 목록에 HEAD ${pr.head.slice(0, 8)} 가 없다`)
  }
  if (rows.length >= COMMITS_MAX) return unsure(`커밋이 ${COMMITS_MAX}개 이상이다`)
  const parentsOf = (row: unknown): string[] =>
    isObject(row) && Array.isArray(row.parents) ? row.parents.flatMap((parent) => (isObject(parent) && typeof parent.sha === "string" ? [parent.sha] : [])) : []
  const mergedHead = rows.some((row) => isObject(row) && row.sha === pr.head && parentsOf(row).length === 2)
  let fetched: boolean | null = null
  for (const row of rows) {
    if (!isObject(row) || typeof row.sha !== "string") return failed("커밋 목록의 행을 읽지 못했다")
    const sha = row.sha.slice(0, 8)
    const author = authorOf(row.author)?.login
    const committer = authorOf(row.committer)?.login
    if (author === pr.author && (committer === pr.author || committer === WEB_FLOW)) continue
    const parents = parentsOf(row)
    if (parents.length === 2) {
      fetched ??= fetchRefs()
      if (!fetched) return failed(`합치기 커밋 ${sha} 를 받지 못했다`)
      if (baseMergesOnly(repo, row.sha, parents[0], pr.base)) continue
    }
    if (author && author !== pr.author) return { ok: false, reason: `다른 작성자(${author})의 커밋 ${sha} 이 섞였다`, mergedHead }
    if (author && committer) return { ok: false, reason: `봇의 커밋을 다른 계정(${committer})이 고쳐 쓴 커밋 ${sha} 이 섞였다`, mergedHead }
    return { ...unsure(`커밋 ${sha} 의 ${author ? "committer" : "author"} 에 연결된 GitHub 계정이 없다`), mergedHead }
  }
  return { ok: true }
}

// 지금 HEAD 와, 그 위에 기준 브랜치만 합쳤으면 합치기 전 커밋들. 이 가운데 하나를 확인한 리뷰 뒤에는 새로 읽을 커밋이 없다.
// 기준 브랜치와 HEAD 를 받은 뒤에 부른다
export function headsBeforeBaseMerges(repo: string, head: string, base: string): string[] {
  const heads = [head]
  for (;;) {
    const at = heads[heads.length - 1]
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", at]).stdout.trim().split(/\s+/).slice(1)
    if (parents.length !== 2 || !baseMergesOnly(repo, at, parents[0], base)) return heads
    heads.push(parents[0])
  }
}
