// 클라우드 작업의 PR 을 찾는다. PR 본문의 표시가 먼저고, 없으면 지시서의 브랜치와 같고 시작한 뒤에 만든 PR 이다.
// 브랜치 이름으로 찾은 PR 은 남의 것일 수 있어, 이미 적은 번호는 loop/steps/cloud-prs.ts 가 surePrOf 로 다시 본다. 그때는 이 작업을 인용만 한 PR 로 바꾸지 않게 더 엄격한 근거만 쓴다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「PR 찾기와 알림」.
//
// 세션 주소  클라우드 환경이 PR 본문 끝에 세션 주소를 붙인다. 공개 저장소에 남지 않게 본문에서 지운다(hideSession).
//            주소는 이 작업의 PR 이라는 근거(prBasis)이기도 하다. 부르는 쪽은 번호와 근거를 기록에 적은 뒤에 지운다. 먼저 지우면 기록하지 못했을 때 근거를 잃는다.
//            목록에서 이미 읽은 본문에 주소가 있을 때만 그 PR 의 본문을 캐시 없이 다시 읽어 주소를 뺀다. 목록의 본문은 옛것일 수 있어 그대로 쓰면 그 사이 고친 글을 덮어쓴다.
//            읽거나 고치지 못해도 PR 추적은 그대로 하고, 열린 PR 이면 다음 틱에 다시 지운다. 브랜치 이름으로만 찾은 PR 은 상대의 것일 수 있어 지우지 않는다. 그 주소가 상대의 근거다.
import { isObject } from "../../core/json.ts"
import { apiTarget, isOwnPr, readOwnAuthors } from "../github/gh.ts"
import { limitText } from "../github/gh-budget.ts"
import { github } from "../github/port.ts"
import { cloudMark } from "./prompt.ts"
import type { CloudRecord, PrBasis } from "./records.ts"

type Pr = { number: number; body: string; branch: string; createdAt?: string; url: string }

// 한 줄을 통째로 쓴 작업 표시(prompt.ts 의 cloudMark). 글 안에 인용한 것은 세지 않는다
const ANY_MARK = /^[ \t]*<!-- orch-cloud [\w-]+ -->[ \t\r]*$/m
const MARKS = /<!-- orch-cloud [\w-]+ -->/g
const ADDRESS = /https:\/\/claude\.ai\/code\/session_[\w-]+(?:\?[^\s)>\]"'`]*)?/
const LINKED = new RegExp(`\\[([^\\]]*)\\]\\(${ADDRESS.source}\\)`, "g")
const BARE = new RegExp(ADDRESS.source, "g")
const SESSION_ID = /session_[\w-]+/
// 주소를 빼면 남는 것이 세션 표시 문구와 기호뿐인 줄
const ONLY_ADDRESS = /^[\s\p{P}\p{S}]*(?:Claude-Session|Generated (?:by|with) \[?Claude Code\]?)?[\s\p{P}\p{S}]*$/iu

const withoutAddress = (line: string): string => line.replace(LINKED, "$1").replace(BARE, "")

// 세션 주소만 있는 줄은 지우고, 다른 글이 함께 있는 줄에서는 주소만 뺀다
export function withoutSessionAddress(body: string): string {
  return body
    .split("\n")
    .flatMap((line) => {
      if (!ADDRESS.test(line)) return [line]
      const rest = withoutAddress(line)
      return ONLY_ADDRESS.test(rest) ? [] : [rest]
    })
    .join("\n")
}

// by 는 이 PR 을 작업의 것으로 본 근거다
export function hideSession(by: PrBasis | undefined, pr: Pick<Pr, "number" | "body" | "url">): void {
  const slug = apiTarget(pr.url)?.slug
  if (by === undefined || by === "branch" || !slug || !ADDRESS.test(pr.body)) return
  const now = github().issues.view(slug, pr.number, { cache: false })
  const text = now.ok && isObject(now.value) ? (now.value.body ?? "") : undefined
  const body = typeof text === "string" ? withoutSessionAddress(text) : undefined
  if (body !== undefined && body === text) return
  if (body === undefined || !github().issues.editBody(slug, pr.number, body, { cache: false }).ok)
    process.stderr.write(`cloud: PR #${pr.number} 본문의 세션 주소를 지우지 못했다. 열린 PR 이면 다음 틱에 다시 지우고, 닫힌 PR 이면 직접 지운다\n`)
}

// 부르는 쪽은 아직 PR 을 모르는 작업에만 부른다. 찾기만 하고 본문은 고치지 않는다(머리 주석의 「세션 주소」)
export function cloudPrOf<T extends Pr>(row: CloudRecord, prs: T[]): T | undefined {
  if (row.codex) return undefined
  const mark = cloudMark(row.id)
  // GitHub 의 시각은 초 단위다. 시작한 초에 만든 PR 을 놓치지 않는다
  const after = Math.floor((row.launchedAt ?? row.startedAt) / 1000) * 1000
  // 브랜치가 같아도 다른 작업의 표시가 있으면 그 작업의 PR 이다
  const sameBranch = (pr: T) => pr.branch === row.branch && Date.parse(pr.createdAt ?? "") >= after && !ANY_MARK.test(pr.body)
  // 자기 표시가 한 줄로 있는 PR 이 먼저다. 줄 안에 든 표시는 다른 작업의 PR 이 인용한 것이 아닐 때만 받는다
  const ownLine = (pr: T) => pr.body.split("\n").some((line) => line.trim() === mark)
  return prs.find(ownLine) ?? prs.find((pr) => pr.body.includes(mark) && !ANY_MARK.test(pr.body)) ?? prs.find(sameBranch)
}

// 이미 적은 번호를 바꿀 만큼 이 작업의 것으로 확실한 PR 과 그 근거. 작업 표시가 세션 주소보다 먼저고, 근거가 같으면 목록의 앞엣것이다
export function surePrOf<T extends Pr>(row: CloudRecord, prs: T[]): { pr: T; by: PrBasis } | undefined {
  if (row.codex) return undefined
  for (const by of ["mark", "address"] as const) {
    const pr = prs.find((one) => strictBasis(row, one.body) === by)
    if (pr) return { pr, by }
  }
  return undefined
}

// 코드 블록과 인용문을 뺀 줄. 닫지 않은 코드 블록은 끝까지 코드다
export function writtenLines(body: string): string[] {
  let fence: string | null = null
  return body.split(/\r?\n/).filter((line) => {
    const [, mark, rest] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? []
    if (fence !== null) {
      if (mark?.startsWith(fence) && !rest.trim()) fence = null
      return false
    }
    // 백틱 뒤에 백틱이 또 있으면 한 줄짜리 인라인 코드다
    if (mark && !(mark[0] === "`" && rest.includes("`"))) fence = mark
    return !mark && !/^(?: {4}|\t| {0,3}>)/.test(line)
  })
}

// 번호를 바꿀 때만 쓰는 근거. 다른 작업의 표시나 다른 세션의 주소가 함께 있으면 그쪽의 PR 이 이 작업을 인용한 것으로 본다.
// 표시는 코드 블록 밖에서 한 줄을 통째로 써야 하고, 주소는 그 줄에 주소와 꼬리말만 있어야 한다
function strictBasis(row: CloudRecord, body: string): "mark" | "address" | null {
  const mark = cloudMark(row.id)
  if ([...body.matchAll(MARKS)].some(([one]) => one !== mark)) return null
  const lines = writtenLines(body)
  if (lines.some((line) => line.trim() === mark)) return "mark"
  const sessions = [...body.matchAll(BARE)].map(([address]) => SESSION_ID.exec(address)?.[0])
  const own = SESSION_ID.exec(row.url ?? "")?.[0]
  if (own === undefined || sessions.some((one) => one !== own)) return null
  return lines.some((line) => ADDRESS.test(line) && ONLY_ADDRESS.test(withoutAddress(line))) ? "address" : null
}

// 본문에 이 세션의 주소가 있는지
function hasOwnSession(row: CloudRecord, body: string): boolean {
  const session = SESSION_ID.exec(row.url ?? "")?.[0]
  return session !== undefined && [...body.matchAll(BARE)].some(([address]) => SESSION_ID.exec(address)?.[0] === session)
}

// 이 PR 을 이 작업의 것으로 볼 근거. 주소를 지우기 전에 읽은 본문으로 본다.
// 글 안에 든 표시는 다른 PR 이 인용한 것일 수 있고, 다른 작업의 표시가 한 줄로 있으면 이 세션의 주소도 인용한 것으로 본다
export function prBasis(row: CloudRecord, body: string): PrBasis {
  if (body.split("\n").some((line) => line.trim() === cloudMark(row.id))) return "mark"
  return hasOwnSession(row, body) && !ANY_MARK.test(body) ? "address" : "branch"
}

// merged 는 머지 시각이 있거나 머지한 상태면 true, 머지하지 않고 닫혔으면 false, 열렸거나 모르는 상태 값이면 null 이다
export type AnyPr = Pr & { open: boolean; merged: boolean | null; url: string; rollup: unknown; head: string; base: string }

// 닫힌 PR 까지 든 내 PR 목록. 기한이 지난 작업을 알리기 전과, 머지한 PR 의 후보가 있을 때만 읽는다. 읽지 못하면 null 이고, onFailure 가 조회 한도인지 가릴 gh 의 실패 글을 받는다. 응답에 든 PR 본문은 주지 않는다(gh-budget.ts 의 limitText).
// cacheKey 를 주면 같은 열쇠의 응답만 다시 쓴다. 후보가 머지되기 전에 받은 목록을 읽지 않게 한다
export function allOwnPrs(repo: string, cacheKey?: string, onFailure?: (why: string) => void): AnyPr[] | null {
  const got = github().pulls.list(
    { state: "all", limit: 200, fields: "number,author,url,headRefName,headRefOid,baseRefName,body,createdAt,state,mergedAt,statusCheckRollup" },
    { cwd: repo, ...(cacheKey ? { cacheKey } : {}) },
  )
  if (!got.ok) onFailure?.(limitText(got.failure))
  if (!got.ok || !Array.isArray(got.value)) return null
  const rows = got.value.filter(isObject)
  const host = rows.length ? apiTarget(String(rows[0].url ?? ""))?.host : null
  if (rows.length === 0) return []
  const own = host ? readOwnAuthors(repo, host) : null
  if (!own?.authors) {
    if (own) onFailure?.(own.why)
    return null
  }
  const { authors } = own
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
      merged: text(row.mergedAt) || row.state === "MERGED" ? true : row.state === "CLOSED" ? false : null,
      rollup: row.statusCheckRollup,
    }))
}
