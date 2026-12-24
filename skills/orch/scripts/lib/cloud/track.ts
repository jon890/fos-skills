// 클라우드 작업의 PR 을 찾는다. PR 본문의 표시가 먼저고, 없으면 지시서의 브랜치와 같고 시작한 뒤에 만든 PR 이다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「PR 찾기와 알림」.
import { isObject } from "../../core/json.ts"
import { apiTarget, isOwnPr, ownAuthors } from "../github/gh.ts"
import { github, jsonResult } from "../github/port.ts"
import { cloudMark } from "./prompt.ts"
import type { CloudRecord } from "./records.ts"

type Pr = { number: number; body: string; branch: string; createdAt?: string }

export function cloudPrOf<T extends Pr>(row: CloudRecord, prs: T[]): T | undefined {
  const mark = cloudMark(row.id)
  // GitHub 의 시각은 초 단위다. 시작한 초에 만든 PR 을 놓치지 않는다
  const after = Math.floor((row.launchedAt ?? row.startedAt) / 1000) * 1000
  return prs.find((pr) => pr.body.includes(mark)) ?? prs.find((pr) => pr.branch === row.branch && Date.parse(pr.createdAt ?? "") >= after)
}

export type AnyPr = Pr & { open: boolean; url: string; rollup: unknown; head: string; base: string }

// 닫힌 PR 까지 든 내 PR 목록. 기한이 지난 작업을 알리기 전에만 읽는다. 읽지 못하면 null 이다
export function allOwnPrs(repo: string): AnyPr[] | null {
  const got = jsonResult<unknown>(
    github().pulls.list({ state: "all", limit: 200, fields: "number,author,url,headRefName,headRefOid,baseRefName,body,createdAt,state,statusCheckRollup" }, { cwd: repo }),
  )
  if (!got.ok || !Array.isArray(got.data)) return null
  const rows = got.data.filter(isObject)
  const host = rows.length ? apiTarget(String(rows[0].url ?? ""))?.host : null
  if (rows.length === 0) return []
  const authors = host ? ownAuthors(repo, host) : null
  if (!authors) return null
  const text = (value: unknown) => (typeof value === "string" ? value : "")
  return rows
    .filter((row) => isObject(row.author) && isOwnPr({ author: { login: text(row.author.login) } }, authors))
    .map((row) => ({
      number: Number(row.number),
      body: text(row.body),
      branch: text(row.headRefName),
      head: text(row.headRefOid),
      base: text(row.baseRefName),
      createdAt: text(row.createdAt),
      url: text(row.url),
      open: row.state === "OPEN",
      rollup: row.statusCheckRollup,
    }))
}
