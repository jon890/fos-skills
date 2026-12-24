// REST 의 PR 응답을 gh 의 이름과 값으로 읽는다. gh pr view 와 gh pr list 는 GraphQL 한도를 쓰고, 이 한도는 루프와 worker 가 함께 써 먼저 바닥난다.
//
// 쓰는 곳은 둘이다.
//   머지 큐(queue/steps/rest.ts)   findRepo, parsePr, pickFields. 계산이 끝나지 않은 mergeable 처럼 확실하지 않은 값도 큐가 정한 뜻으로 읽는다
//   gh() 한 벌(gh-rest.ts)          ghFields. gh 가 낼 값과 같다고 확신할 수 없는 값이 하나라도 있으면 null 이고 원래 gh pr 조회로 이어 간다
import { isObject } from "../../core/json.ts"
import type { RunResult } from "../proc.ts"
import { apiHostname, remoteHost } from "./gh-host.ts"

type Json = Record<string, unknown>
export type RestRepo = { host: string; slug: string }

const str = (value: unknown): string => (typeof value === "string" ? value : "")

// `gh pr view <번호>` 가 고를 저장소. gh 는 GH_REPO, gh repo set-default 로 고른 원격, upstream, github, origin 차례로 고른다.
// origin 이 아닐 수 있으면 같은 번호의 다른 PR 을 읽지 않게 null 이다.
// repoFromCwd 는 GH_REPO 를 지우고 부르는 호출, host 는 GH_HOST 로 넘기는 호스트, cwd 는 SSH 별칭을 풀 폴더다
export function findRepo(git: (...args: string[]) => RunResult, read: { repoFromCwd?: boolean; host?: string; cwd?: string } = {}): RestRepo | null {
  if (process.env.GH_REPO && !read.repoFromCwd) return null
  const origin = git("remote", "get-url", "origin")
  const url = origin.code === 0 ? origin.stdout.trim() : ""
  const host = remoteHost(url)
  const slug = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(url)?.[1]
  if (!host || !slug) return null
  const chosen = git("config", "--get-regexp", "^remote\\..*\\.gh-resolved$").stdout.trim()
  if (chosen ? chosen !== "remote.origin.gh-resolved base" : /^(?:upstream|github)$/m.test(git("remote").stdout)) return null
  const api = apiHostname(host, read.cwd)
  const wanted = read.host ?? process.env.GH_HOST
  return wanted && wanted !== api ? null : { host: api, slug }
}

// PR 하나의 값. 이름은 gh pr view --json 의 필드와 같다. reviewComments 는 코드 줄 댓글 수, commitCount 는 커밋 수다
export type RestPr = {
  number: number
  state: string
  headRefOid: string
  headRefName: string
  baseRefName: string
  isCrossRepository: boolean
  url: string
  title: string
  author: { login: string; is_bot: boolean } | null
  isDraft: boolean
  mergeable: string
  mergeStateStatus: string
  mergeCommit: { oid: string } | null
  body: string
  labels: unknown[]
  createdAt: string
  updatedAt: string
  closedAt: string | null
  mergedAt: string | null
  additions: number | null
  deletions: number | null
  changedFiles: number | null
  reviewComments: number | null
  commitCount: number | null
}

// gh 는 GitHub App 작성자를 `app/<이름>` 으로 낸다
export function authorOf(user: unknown): RestPr["author"] {
  if (!isObject(user) || !str(user.login)) return null
  const bot = user.type === "Bot"
  return { login: bot ? `app/${str(user.login).replace(/\[bot\]$/, "")}` : str(user.login), is_bot: bot }
}

// 계산이 끝나지 않았으면 mergeable 이 null 이거나 mergeable_state 가 unknown 이다. 둘 중 하나라도 그러면 UNKNOWN 으로 두고 다시 읽게 한다.
// mergeable 이 true 인데 mergeable_state 만 unknown 일 때도 막는다. 풀리면 머지되므로 안전한 쪽을 고른다
function mergeableOf(value: unknown, mergeState: string): string {
  if (value === false || mergeState === "dirty") return "CONFLICTING"
  return value === true && mergeState !== "" && mergeState !== "unknown" ? "MERGEABLE" : "UNKNOWN"
}

export function parsePr(data: unknown, n: string): RestPr | null {
  if (!isObject(data) || !isObject(data.head) || !isObject(data.base)) return null
  const { head, base } = data
  if (String(data.number) !== n || !["open", "closed"].includes(str(data.state)) || typeof data.draft !== "boolean" || typeof data.merged !== "boolean") return null
  if (![head.sha, head.ref, base.ref, data.html_url].every((value) => str(value))) return null
  const headRepo = isObject(head.repo) ? str(head.repo.full_name) : ""
  const baseRepo = isObject(base.repo) ? str(base.repo.full_name) : ""
  if (!baseRepo) return null
  const mergeState = str(data.mergeable_state)
  const count = (value: unknown) => (typeof value === "number" ? value : null)
  return {
    number: Number(n),
    state: data.merged ? "MERGED" : str(data.state).toUpperCase(),
    headRefOid: str(head.sha),
    headRefName: str(head.ref),
    baseRefName: str(base.ref),
    isCrossRepository: headRepo !== baseRepo,
    url: str(data.html_url),
    title: str(data.title),
    author: authorOf(data.user),
    isDraft: data.draft,
    mergeable: mergeableOf(data.mergeable, mergeState),
    mergeStateStatus: (mergeState || "unknown").toUpperCase(),
    // 머지하지 않은 PR 의 merge_commit_sha 는 GitHub 가 시험 삼아 만든 커밋이다
    mergeCommit: data.merged && str(data.merge_commit_sha) ? { oid: str(data.merge_commit_sha) } : null,
    body: str(data.body),
    labels: Array.isArray(data.labels) ? data.labels : [],
    createdAt: str(data.created_at),
    updatedAt: str(data.updated_at),
    closedAt: str(data.closed_at) || null,
    mergedAt: str(data.merged_at) || null,
    additions: count(data.additions),
    deletions: count(data.deletions),
    changedFiles: count(data.changed_files),
    reviewComments: count(data.review_comments),
    commitCount: count(data.commits),
  }
}

// 응답 하나로 답할 수 있는 gh 필드. 목록의 행에는 아래 VIEW_ONLY 가 없다
const VIEW_ONLY = ["mergeable", "mergeStateStatus", "additions", "deletions", "changedFiles"]
const LIST_FIELDS = new Set("number state headRefOid headRefName baseRefName isCrossRepository url title author isDraft mergeCommit body labels createdAt updatedAt closedAt mergedAt".split(" "))
const FIELDS = new Set([...LIST_FIELDS, ...VIEW_ONLY])

export const restCanView = (names: readonly string[]): boolean => names.every((name) => FIELDS.has(name))
export const restCanList = (names: readonly string[]): boolean => names.every((name) => LIST_FIELDS.has(name))

const pick = (pr: Json, names: readonly string[]): Json => Object.fromEntries(names.map((name) => [name, pr[name]]))

// 쉼표로 이은 gh 필드를 읽은 PR 에서 골라 낸다. REST 로 읽지 못하는 필드가 들었으면 읽지 않고 null 이다
export function pickFields(fields: string, read: () => RestPr | null): Json | null {
  const names = fields.split(",")
  const pr = restCanView(names) ? read() : null
  return pr && pick(pr, names)
}

// gh 가 낼 이름을 아는 작성자인가. 지워진 계정(ghost)과 REST 가 [bot] 없이 내는 App(Copilot)은 GraphQL 의 이름이 다르다
function sureAuthor(user: unknown): boolean {
  if (!isObject(user)) return false
  const login = str(user.login)
  return user.type === "User" ? login !== "" && login !== "ghost" : user.type === "Bot" && /.\[bot\]$/.test(login)
}

// 머지 가능 여부의 두 값이 서로 맞고 GraphQL 에 같은 이름이 있는가. 머지 없이 닫힌 PR 은 GraphQL 이 무엇을 내는지 확인하지 못해 읽지 않는다
function sureMergeable(data: Json): boolean {
  const state = str(data.mergeable_state)
  if (data.mergeable === null) return state === "unknown" && (data.state === "open" || data.merged === true)
  if (data.state !== "open") return false
  return data.mergeable === false ? state === "dirty" : data.mergeable === true && ["clean", "unstable", "blocked", "behind", "has_hooks"].includes(state)
}

function ghLabels(labels: unknown): Json[] | null {
  if (!Array.isArray(labels) || !labels.every((one) => isObject(one) && str(one.node_id) && str(one.name) && typeof one.color === "string")) return null
  return (labels as Json[]).map((one) => ({ id: one.node_id, name: one.name, description: str(one.description), color: one.color }))
}

// gh pr view, gh pr list 가 내는 값. gh 와 다를 수 있는 값이 하나라도 있으면 null 이다.
// author 는 login 과 is_bot 만 낸다. gh 가 사용자에게 붙이는 id 와 name 은 쓰는 곳이 없고 name 은 REST 응답에 없다
export function ghFields(data: unknown, n: string, names: readonly string[]): Json | null {
  const pr = parsePr(data, n)
  if (!pr || !isObject(data)) return null
  const has = (...wanted: string[]) => wanted.some((name) => names.includes(name))
  if (has("author") && !sureAuthor(data.user)) return null
  if (has("mergeable", "mergeStateStatus") && !sureMergeable(data)) return null
  if (has("mergeCommit") && data.merged && !pr.mergeCommit) return null
  if (has("mergedAt") && Boolean(data.merged) !== Boolean(pr.mergedAt)) return null
  if (has("closedAt") && (data.state === "closed") !== Boolean(pr.closedAt)) return null
  if (["title", "createdAt", "updatedAt", "additions", "deletions", "changedFiles"].some((name) => has(name) && ["", null].includes((pr as Json)[name] as string | null))) return null
  const labels = has("labels") ? ghLabels(data.labels) : []
  return labels && pick({ ...pr, labels }, names)
}

// 목록의 행에는 merged 가 없다. merged_at 으로 정한다
export function ghRow(row: unknown, names: readonly string[]): Json | null {
  if (!isObject(row) || !Number.isSafeInteger(row.number) || (row.merged_at !== null && !str(row.merged_at))) return null
  return ghFields({ ...row, merged: row.merged_at !== null }, String(row.number), names)
}
