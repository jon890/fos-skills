// 열린 PR 조회(틱 2): gh pr list 한 번으로 읽어 보드, CI, tick, 자동 머지, 충돌 처리, 최신화가 함께 쓴다. 내 PR 은 lib/github/gh.ts 의 ownAuthors 와 isOwnPr 로 가린다.
// 내 PR 이 아닌 PR 은 others 에 두고 봇 PR 단계(bot-prs.ts)와 외부 PR 감시(external-prs.ts)만 읽는다
// 묶음 머지의 임시 브랜치(orch/batch/)에서 연 내 PR 은 어디에도 넣지 않는다. 묶음을 처리하는 머지 큐가 CI, 머지, 닫기를 모두 맡으므로
// 다른 단계가 봇 리뷰를 부르거나 보드에 잇거나 멈췄다고 알리거나 최신화하지 않게 한다. 남의 PR 은 이름이 같아도 others 에 둔다

import { BATCH_BRANCH_PREFIX } from "../../core/batch.ts"
import { isObject } from "../../core/json.ts"
import type { Config } from "../../lib/config.ts"
import { apiTarget, isOwnPr, readOwnAuthors } from "../../lib/github/gh.ts"
import { rateLimited } from "../../lib/github/gh-rate-limit.ts"
import { github, jsonResult } from "../../lib/github/port.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { clearLimits, reporter } from "./errors.ts"
import { oneLine } from "./shared.ts"
import type { OtherPr, OwnPr, Prs } from "./shared.ts"

// 열린 PR 공유 목록(lib/github/gh-open-prs.ts)의 필드 안에 있어야 루프 조회가 공유 목록을 나눠 쓴다
export const PR_FIELDS = "number,author,url,title,headRefName,headRefOid,isDraft,baseRefName,statusCheckRollup,body,createdAt,updatedAt"

const LIST_LIMIT = 200

export function openPrs(repo: string, foreignConfig?: Config): Prs {
  const at = Date.now()
  const got = jsonResult<unknown>(github().pulls.list({ state: "open", limit: LIST_LIMIT, fields: PR_FIELDS }, { cwd: repo, repoFromCwd: foreignConfig !== undefined }))
  if (!got.ok) return got
  if (!Array.isArray(got.data)) return { ok: false, error: "gh pr list 의 출력이 목록이 아니다" }
  const authors = new Map<string, string[]>()
  const mine: OwnPr[] = []
  const others: OtherPr[] = []
  for (const pr of got.data) {
    if (!isObject(pr) || !Number.isInteger(pr.number)) return { ok: false, error: "gh pr list 의 행을 읽지 못했다" }
    const url = typeof pr.url === "string" ? pr.url : ""
    const target = apiTarget(url)
    const host = target?.host
    if (!target || !host) return { ok: false, error: `PR #${pr.number} 의 URL 을 읽지 못했다` }
    if (!authors.has(host)) {
      const own = readOwnAuthors(repo, host, foreignConfig)
      if (!own.authors) return { ok: false, error: `내 PR 의 작성자를 정하지 못했다(${host} 의 gh api user 실패). config.json 의 pipeline.authors 로 준다`, cause: own.why }
      authors.set(host, own.authors)
    }
    const login = isObject(pr.author) && typeof pr.author.login === "string" ? pr.author.login : ""
    const text = (value: unknown) => (typeof value === "string" ? value : "")
    if (!login || !isOwnPr({ author: { login } }, authors.get(host) ?? [])) {
      if (login)
        others.push({
          number: pr.number as number,
          author: login,
          branch: text(pr.headRefName),
          base: text(pr.baseRefName),
          head: text(pr.headRefOid),
          draft: pr.isDraft === true,
          createdAt: text(pr.createdAt),
          updatedAt: text(pr.updatedAt),
          url,
        })
      continue
    }
    if (text(pr.headRefName).startsWith(BATCH_BRANCH_PREFIX)) continue
    mine.push({
      number: pr.number as number,
      title: typeof pr.title === "string" ? pr.title : null,
      body: text(pr.body),
      branch: text(pr.headRefName),
      head: text(pr.headRefOid),
      author: login,
      draft: pr.isDraft === true,
      base: text(pr.baseRefName),
      url,
      host,
      slug: target.slug,
      rollup: pr.statusCheckRollup,
      createdAt: text(pr.createdAt),
      updatedAt: text(pr.updatedAt),
    })
  }
  return { ok: true, mine, others, full: got.data.length >= LIST_LIMIT, at }
}

// 내 열린 PR 번호. 묶음 머지의 임시 PR 은 들지 않는다. 읽지 못했으면 null 이다
export function openNumbers(prs: Prs): number[] | null {
  return prs.ok ? prs.mine.map((pr) => pr.number) : null
}

export async function readOpenPrs(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  // 2. 열린 PR 은 한 번만 읽어 보드, CI 감시와 tick 이벤트가 함께 쓴다
  const startedAt = Date.now()
  let prs: Prs
  try {
    prs = openPrs(ctx.repo)
  } catch (e) {
    prs = { ok: false, error: oneLine(e) }
  }
  const error = prs.ok ? null : oneLine(prs.error)
  const cause = prs.ok || !prs.cause ? null : oneLine(prs.cause)
  const why = [error, cause].filter((text) => text !== null).join(": ")
  // 실패는 gh 호출 하나에서 오므로 한도와 다른 실패가 섞이지 않는다
  if (rateLimited(why)) report("prs", null, { limited: { why, startedAt } })
  else report("prs", error, { detail: cause })
  // 열린 PR 을 읽지 못하면 이 단계들은 이번 틱에 돌지 않는다
  if (!prs.ok) Object.assign(errors, clearLimits(ctx, ["ci", "conflicts", "external-prs"]))
  return { errors, prs }
}
