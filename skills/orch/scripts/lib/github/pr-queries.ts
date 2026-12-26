// 포트의 묶음 GraphQL 질의 글과 응답 읽기. 정리의 이름별 PR 묶음(lib/pr/pr-lookup.ts)과 번호별 상태, 대시보드 제목(lib/usage/dashboard-pr-titles.ts)에서 옮겨 왔다.
// 질의 글이 캐시 열쇠가 되므로 옮기기 전과 한 글자도 다르지 않게 둔다.

import { isObject } from "../../core/json.ts"
import type { PrRow, TitleKey } from "./types.ts"

export const PR_STATES = new Set(["MERGED", "OPEN", "CLOSED"])
// GraphQL 로 읽는 필드. gh pr list 의 --json 이름과 같고 author 만 { login } 으로 고쳐 읽는다
const NODE_FIELDS = "number state headRefOid headRefName baseRefName isCrossRepository title author { login } isDraft url body"

export function validPrs(value: unknown): PrRow[] | null {
  if (!Array.isArray(value)) return null
  for (const pr of value) if (!isObject(pr) || !PR_STATES.has(pr.state as string) || !Number.isInteger(pr.number)) return null
  return value as PrRow[]
}

// 묶음 조회가 이름마다 읽는 최근 PR 수. 이만큼 찼으면 더 있을 수 있다
export const HEADS_PAGE = 5

// 이름 목록으로 GraphQL 질의 하나를 만든다. 이름은 JSON 문자열로 넣는다. GraphQL 문자열의 탈출 규칙이 JSON 과 같다
export function headsQuery(owner: string, name: string, heads: readonly string[]): string {
  const parts = heads.map(
    (head, i) =>
      `h${i}: pullRequests(headRefName: ${JSON.stringify(head)}, first: ${HEADS_PAGE}, states: [OPEN, CLOSED, MERGED], orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${NODE_FIELDS} } }`,
  )
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${parts.join(" ")} } }`
}

// 처리 기록 훑기(lib/usage/closed-prs.ts)가 브랜치마다 읽는 닫힌 PR 의 칸과 한 별칭의 쪽 크기다
export const CLOSED_FIELDS = "number,url,headRefName,headRefOid,createdAt,closedAt,mergedAt,state"
export const CLOSED_PAGE = 100

// 브랜치 목록으로 닫힌 PR 질의 하나를 만든다. `gh pr list --head <브랜치> --state closed` 와 같은 조건과 순서(만든 시각 역순)다
export function closedQuery(owner: string, name: string, branches: readonly string[]): string {
  const parts = branches.map(
    (branch, i) =>
      `h${i}: pullRequests(headRefName: ${JSON.stringify(branch)}, first: ${CLOSED_PAGE}, states: [CLOSED, MERGED], orderBy: {field: CREATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { ${CLOSED_FIELDS.replaceAll(",", " ")} } }`,
  )
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${parts.join(" ")} } }`
}

// headsQuery 의 응답에서 이름마다 PR 목록. 그 이름의 별칭이 없거나 꼴이 다르면 그 이름은 담지 않는다
export function parseHeads(data: unknown, heads: readonly string[]): Map<string, PrRow[]> {
  const found = new Map<string, PrRow[]>()
  const repo = isObject(data) && isObject(data.data) && isObject(data.data.repository) ? data.data.repository : null
  if (!repo) return found
  heads.forEach((head, i) => {
    const field = repo[`h${i}`]
    if (!isObject(field)) return
    const prs = validPrs(field.nodes)
    if (prs) found.set(head, prs)
  })
  return found
}

export function numbersQuery(owner: string, name: string, numbers: readonly number[], withHead: boolean, withDraft = false): string {
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${numbers.map((n, i) => `n${i}: pullRequest(number: ${n}) { state${withHead ? " headRefName" : ""}${withDraft ? " isDraft" : ""} }`).join(" ")} } }`
}

// 번호가 PR 인지 이슈인지 모를 때 쓰는 질의(orch board audit). 두 state 는 타입이 달라 한 이름으로 묻지 못해 이슈 쪽에 별칭을 붙인다
export function refsQuery(owner: string, name: string, numbers: readonly number[]): string {
  const fields = "__typename ... on PullRequest { state isDraft headRefName } ... on Issue { issueState: state }"
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${numbers.map((n, i) => `n${i}: issueOrPullRequest(number: ${n}) { ${fields} }`).join(" ")} } }`
}

// numbersQuery 와 refsQuery 의 응답에서 번호마다 노드. 별칭이 객체가 아니면 그 번호는 담지 않는다
export function parseNumbers(data: unknown, numbers: readonly number[]): Map<number, Record<string, unknown>> {
  const found = new Map<number, Record<string, unknown>>()
  const repo = isObject(data) && isObject(data.data) && isObject(data.data.repository) ? data.data.repository : null
  numbers.forEach((n, i) => {
    const node = repo?.[`n${i}`]
    if (isObject(node)) found.set(n, node)
  })
  return found
}

export function titlesQuery(keys: readonly TitleKey[]): string {
  const fields = keys.map((key, i) =>
    typeof key === "number"
      ? `p${i}:pullRequest(number:${key}){number title}`
      : `p${i}:pullRequests(headRefName:${JSON.stringify(key)},states:OPEN,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title}}`,
  )
  return `query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){${fields.join(" ")}}}`
}

// titlesQuery 의 응답에서 열쇠마다 노드. 번호는 그 별칭, 브랜치는 첫 노드다
export function parseTitles(data: unknown, keys: readonly TitleKey[]): (Record<string, unknown> | null)[] {
  const repo = (data as { data?: { repository?: Record<string, { nodes?: unknown[] } | undefined> } } | null)?.data?.repository
  return keys.map((key, i) => {
    const field = repo?.[`p${i}`]
    const node = typeof key === "number" ? field : field?.nodes?.[0]
    return isObject(node) ? node : null
  })
}
