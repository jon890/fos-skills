// 정리(cleanup-sweep.ts)와 보드 맞추기(board/board-sync.ts)의 PR 조회를 저장소마다 묶는 한 벌이다.
//
// 예전에는 브랜치마다 이름 변형까지 `gh pr list --head` 를 부르고, 열린 PR 의 base 인지 `gh pr list --base` 로 따로 물었다.
// 워크트리 10 개, 로컬 브랜치 22 개인 저장소에서 정리 한 번이 gh 를 69 번 불러 90 초 넘게 걸렸다(2026-11-04 실측).
//
//   이름별 PR    headRefName 마다 GraphQL `pullRequests(headRefName:)` 를 별칭으로 묶어 BATCH 개씩 한 번에 읽는다.
//                `gh pr list --head <이름> --state all --limit 5` 와 같은 조건(만든 시각 역순 5 개)이다.
//                묶음 조회가 실패하거나 저장소 주소를 읽지 못하면 그 이름은 list 가 이름마다 `gh pr list --head` 로 읽는다.
//                보드 맞추기는 이름의 PR 을 모두 읽었다고 확인된 때만 묶음 결과를 쓴다(complete). 5 개가 찼으면 더 있을 수 있어 부르는 쪽이 다시 읽는다
//   번호별 상태  번호마다 GraphQL `pullRequest(number:)` 를 별칭으로 묶는다. 정리는 새로 읽고(details), 보드 맞추기는 isDraft 도 함께 읽는다(snapshots)
//                정할 것 조사(orch board audit)는 PR 과 이슈가 섞인 번호를 새로 읽는다(refs)
//   열린 PR base `gh pr list --state open --limit 1000` 한 번이다. 실패하거나 1000 개가 다 찼으면 null 이고, 부르는 쪽이 이름마다 묻는다
//   머지된 PR    로컬 브랜치 끝 커밋이 그 PR 의 것으로 확인된 MERGED PR 을 남긴다(rememberMerged, 형식은 merged-prs.schema.ts).
//                MERGED 는 다시 바뀌지 않는다. 같은 브랜치의 끝 커밋이 그대로면 다음 실행은 gh 를 부르지 않는다(cachedMerged).
//                끝 커밋이 바뀌면 쓰지 않는다. 같은 이름으로 새로 만든 브랜치를 옛 PR 로 읽지 않으려는 것이다.
//                로컬 브랜치가 사라진 항목은 pruneMerged 가 지운다
//
// 조회 결과의 PR 은 `gh pr list --json` 과 같은 꼴(author 는 { login })이다. 판정은 부르는 쪽이 한다.

import { github, jsonResult } from "../github/port.ts"
import type { Got, PrNode, RepoRef } from "../github/types.ts"
import { isObject } from "../../core/json.ts"
import { apiTarget } from "../github/gh.ts"
import { HEADS_PAGE, parseNumbers, PR_STATES, validPrs } from "../github/pr-queries.ts"
import { jsonOf, saveText } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseMergedPrs, type MergedPrs } from "./merged-prs.schema.ts"

export type Pr = Record<string, unknown> & { number: number; state: string }
export type Listed = { ok: boolean; prs: Pr[] }
// 번호 하나가 가리키는 것. 이슈의 draft 는 거짓이고 head 는 빈 글이다
export type NumberRef = { kind: "pr" | "issue"; state: string; draft: boolean; head: string }

export const BATCH = 40
export const OPEN_LIMIT = 1000
// GraphQL Int 의 끝. 이보다 큰 번호가 하나라도 들면 묶음 전체가 거절된다. 보드 글의 #<긴 숫자> 가 그런 경우다
const MAX_NUMBER = 2 ** 31 - 1
const MERGED_FILE = "merged-prs.json"

// 없는 PR 번호가 하나 섞이면 gh 는 나머지 PR 의 상태를 출력하고도 실패로 끝난다. 그 출력에서 읽은 PR 만 살린다.
// 버리면 그 번호가 든 묶음은 다음 실행에서도 통째로 실패한다
function partialNumbers(stdout: string, numbers: readonly number[]): ReturnType<typeof parseNumbers> {
  try {
    return parseNumbers(JSON.parse(stdout), numbers)
  } catch {
    return new Map()
  }
}

function inBatches(target: RepoRef, numbers: readonly number[], ask: (target: RepoRef, chunk: readonly number[]) => Got<Map<number, PrNode>>): Map<number, PrNode> {
  const found = new Map<number, PrNode>()
  const todo = numbers.filter((n) => n <= MAX_NUMBER)
  for (let at = 0; at < todo.length; at += BATCH) {
    const chunk = todo.slice(at, at + BATCH)
    const done = ask(target, chunk)
    for (const [n, node] of done.ok ? done.value : partialNumbers(done.failure.stdout, chunk)) found.set(n, node)
  }
  return found
}

// 정한 저장소의 PR 번호마다 state. GH_REPO 나 origin 이 가리키는 저장소는 보지 않는다. 묶음 조회만 하고 읽지 못한 번호는 담지 않는다
export function statesIn(ref: RepoRef, numbers: readonly number[], cwd: string): Map<number, string> {
  const nodes = inBatches(ref, [...new Set(numbers)], (target, chunk) => github().pulls.byNumbers(target, chunk, false, { cwd, lookup: "numbers-batch" }))
  return new Map([...nodes].flatMap(([n, { state }]) => (PR_STATES.has(state as string) ? [[n, state as string] as const] : [])))
}

// 정한 저장소의 번호마다 PR 이나 이슈의 상태. statesIn 처럼 그 저장소에만 묶어 묻는다
export function refsIn(ref: RepoRef, numbers: readonly number[], cwd: string): Map<number, NumberRef> {
  return numberRefs(inBatches(ref, [...new Set(numbers)], (target, chunk) => github().pulls.refsByNumbers(target, chunk, { cwd, lookup: "numbers-batch" })))
}

function numberRefs(nodes: Map<number, PrNode>): Map<number, NumberRef> {
  const found = new Map<number, NumberRef>()
  for (const [n, { __typename: type, state, issueState, isDraft, headRefName }] of nodes) {
    if (type === "PullRequest" && PR_STATES.has(state as string)) found.set(n, { kind: "pr", state: state as string, draft: isDraft === true, head: String(headRefName ?? "") })
    if (type === "Issue" && (issueState === "OPEN" || issueState === "CLOSED")) found.set(n, { kind: "issue", state: issueState, draft: false, head: "" })
  }
  return found
}

export class PrLookup {
  private readonly heads = new Map<string, Listed>()
  private open: { baseRefName: string; headRefName?: string; headRefOid?: string }[] | null | undefined
  private target: { host: string; owner: string; name: string } | null | undefined

  private readonly repo: string
  // 이름마다 다시 읽을 때 쓰는 `gh pr list --json` 필드
  private readonly fields: string

  constructor(repo: string, fields: string) {
    this.repo = repo
    this.fields = fields
  }

  private repoTarget(): { host: string; owner: string; name: string } | null {
    if (this.target !== undefined) return this.target
    const found = this.givenRepo() ?? this.viewedRepo()
    const [owner, name] = found ? found.slug.split("/") : []
    this.target = found && owner && name ? { host: found.host, owner, name } : null
    return this.target
  }

  // GH_REPO 가 있으면 pr view 와 pr list 는 그 저장소를 보고 repo view 는 무시한다. 묶음도 같은 저장소를 읽는다.
  // gh 와 같은 저장소로 읽는 것이 확실한 `호스트/주인/이름` 과, GH_HOST 가 있는 `주인/이름` 만 묶는다. GH_HOST 가 없으면 gh 는 로그인한 호스트를 고르고,
  // 주소나 `www.` 가 붙은 값은 gh 가 다듬어 읽는다. 그런 값은 null 이고 하나씩 읽는다
  private givenRepo(): { host: string; slug: string } | null {
    const given = process.env.GH_REPO ?? ""
    const full = given.split("/").length === 2 && process.env.GH_HOST ? `${process.env.GH_HOST}/${given}` : given
    return /^(?!www\.)[\w.-]+\/[\w.-]+\/[\w.-]+$/i.test(full) && !/\.git$/i.test(full) ? apiTarget(full) : null
  }

  private viewedRepo(): { host: string; slug: string } | null {
    // 읽지 못하는 꼴의 GH_REPO 면 다른 저장소를 읽지 않게 하나씩 읽는 길로 보낸다
    if (process.env.GH_REPO) return null
    const view = jsonResult<{ url?: unknown }>(github().repos.info(null, "url", { cwd: this.repo }))
    return view.ok && isObject(view.data) && typeof view.data.url === "string" ? apiTarget(view.data.url) : null
  }

  // 이름 가운데 아직 읽지 않은 것. 빈 이름과 겹친 이름은 뺀다
  unread(names: Iterable<string>): string[] {
    return [...new Set(names)].filter((name) => name && !this.heads.has(name))
  }

  // 아직 읽지 않은 이름을 묶어 읽는다. 읽지 못한 이름은 남겨 두고 list 가 이름마다 읽는다
  prefetch(names: Iterable<string>): void {
    const todo = this.unread(names)
    if (todo.length === 0) return
    const target = this.repoTarget()
    if (!target) return
    for (let at = 0; at < todo.length; at += BATCH) {
      const chunk = todo.slice(at, at + BATCH)
      const done = github().pulls.byHeads({ host: target.host, slug: `${target.owner}/${target.name}` }, chunk, { cwd: this.repo, lookup: "heads-batch" })
      if (!done.ok) continue
      for (const [head, prs] of done.value) {
        this.heads.set(head, { ok: true, prs: prs.map((pr) => ({ ...pr, author: isObject(pr.author) ? pr.author : undefined })) })
      }
    }
  }

  // 묶음으로 읽은 그 이름의 PR 전부. 읽지 않았거나 HEADS_PAGE 개가 차서 더 있을 수 있으면 null 이다
  complete(name: string): Pr[] | null {
    const prs = this.heads.get(name)?.prs
    return prs && prs.length < HEADS_PAGE ? prs : null
  }

  // prefetch 로 읽은 그 이름의 PR 전부. 묶음의 한 쪽이 찼으면 그 이름만 목록으로 다시 읽는다. 읽지 못했으면 null 이다
  all(name: string): Pr[] | null {
    const known = this.complete(name)
    if (known || !this.heads.has(name)) return known
    const done = jsonResult<unknown>(github().pulls.list({ state: "all", head: name, limit: 100, fields: this.fields }, { cwd: this.repo, prHistory: false, lookup: "head-one" }))
    return done.ok ? validPrs(done.data) : null
  }

  // 그 이름을 head 로 둔 PR. 묶음으로 읽지 못한 이름은 `gh pr list --head` 로 읽는다.
  // 빈 목록은 ok 와 [] 다. JSON 이 아니거나 목록이 아니거나 state 가 모르는 값이면 ok 가 false 다
  list(name: string): Listed {
    const known = this.heads.get(name)
    if (known) return known
    const done = github().pulls.list({ state: "all", head: name, limit: 5, fields: this.fields, order: ["head", "state", "limit", "json"] }, { cwd: this.repo, lookup: "head-one" })
    let listed: Listed = { ok: false, prs: [] }
    // 빈 출력은 빈 목록이다. 포트는 빈 출력을 해석 실패로 돌려주므로 그 출력을 보고 가린다
    const value = done.ok ? done.value : done.failure.kind === "parse" && !done.failure.stdout.trim() ? [] : undefined
    if (value !== undefined) {
      const prs = validPrs(value)
      if (prs) listed = { ok: true, prs }
    }
    // 실패는 기억하지 않는다. 같은 실행 안에서 다시 물으면 다시 읽는다
    if (listed.ok) this.heads.set(name, listed)
    return listed
  }

  // PR 번호마다 state. GraphQL `pullRequest(number:)` 를 묶어 읽고, 읽지 못한 번호는 `gh pr view` 로 하나씩 읽는다.
  // 닫힌 PR 이 다시 열릴 수 있어 보존 기한 정리에서는 캐시 대신 다시 읽는다. 끝내 읽지 못한 번호는 담지 않는다
  states(numbers: readonly number[]): Map<number, string> {
    return new Map([...this.details(numbers)].map(([number, detail]) => [number, detail.state]))
  }

  // 이 실행이 이름으로 이미 읽은 PR 의 번호와 state. 새로 조회하지 않는다. ref 의 저장소에서 읽었다고 확인되지 않으면 비어 있다
  knownStates(ref: RepoRef): Map<number, string> {
    const read = this.target && `${this.target.host}/${this.target.owner}/${this.target.name}`
    if (read?.toLowerCase() !== `${ref.host}/${ref.slug}`.toLowerCase()) return new Map()
    return new Map([...this.heads.values()].flatMap(({ prs }) => prs.map((pr) => [pr.number, pr.state] as const)))
  }

  // states 와 같지만 묶음 조회만 한다. 읽지 못한 번호를 하나씩 다시 묻지 않아 호출이 BATCH 개마다 한 번으로 정해진다.
  // 번호가 많고 다음 실행이 다시 물어도 되는 정리가 쓴다
  batchStates(numbers: readonly number[]): Map<number, string> {
    return new Map([...this.details(numbers, false, false)].map(([number, detail]) => [number, detail.state]))
  }

  details(numbers: readonly number[], includeHead = false, oneByOne = true): Map<number, { state: string; head: string | null }> {
    const found = new Map<number, { state: string; head: string | null }>()
    const save = (n: number, node: unknown) => {
      if (isObject(node) && PR_STATES.has(node.state as string)) {
        found.set(n, { state: node.state as string, head: typeof node.headRefName === "string" ? node.headRefName : null })
      }
    }
    const todo = [...new Set(numbers)].filter((n) => Number.isInteger(n) && n > 0)
    for (const [n, node] of this.batchNumbers(todo, includeHead)) save(n, node)
    for (const n of oneByOne ? todo : []) {
      if (found.has(n)) continue
      const done = jsonResult<{ state?: unknown }>(github().pulls.viewJson(String(n), includeHead ? "state,headRefName" : "state", { cwd: this.repo, refresh: true, lookup: "number-one" }))
      if (done.ok) save(n, done.data)
    }
    return found
  }

  // PR 번호마다 state 와 draft. 묶음 조회만 하고, 둘 중 하나라도 읽지 못한 번호는 담지 않는다. 부르는 쪽이 하나씩 읽는다
  snapshots(numbers: readonly number[]): Map<number, { state: string; draft: boolean }> {
    const found = new Map<number, { state: string; draft: boolean }>()
    for (const [n, { state, isDraft }] of this.batchNumbers([...new Set(numbers)], false, true)) {
      if (PR_STATES.has(state as string) && typeof isDraft === "boolean") found.set(n, { state: state as string, draft: isDraft })
    }
    return found
  }

  // 번호마다 PR 이나 이슈의 상태. 묶음 조회만 하고 읽지 못한 번호는 담지 않는다
  refs(numbers: readonly number[]): Map<number, NumberRef> {
    const read = { cwd: this.repo, lookup: "numbers-batch" as const }
    return numberRefs(this.inBatches([...new Set(numbers)], (target, chunk) => github().pulls.refsByNumbers(target, chunk, read)))
  }

  private batchNumbers(numbers: readonly number[], includeHead: boolean, draft?: true): Map<number, Record<string, unknown>> {
    const read = { cwd: this.repo, lookup: "numbers-batch" as const, ...(draft ? { draft } : {}) }
    return this.inBatches(numbers, (target, chunk) => github().pulls.byNumbers(target, chunk, includeHead, read))
  }

  private inBatches(numbers: readonly number[], ask: (target: RepoRef, chunk: readonly number[]) => Got<Map<number, PrNode>>): Map<number, PrNode> {
    const target = numbers.some((n) => n <= MAX_NUMBER) ? this.repoTarget() : null
    return target ? inBatches({ host: target.host, slug: `${target.owner}/${target.name}` }, numbers, ask) : new Map()
  }

  // 열린 PR 의 base 와 head 를 한 번 읽는다. 읽지 못했거나 목록이 잘렸으면 null 이다
  private openPrs(refresh = false) {
    if (!refresh && this.open !== undefined) return this.open
    const done = jsonResult<unknown>(github().pulls.list({ state: "open", limit: OPEN_LIMIT, fields: "baseRefName,headRefName,headRefOid" }, { cwd: this.repo, cache: false, lookup: "open-prs" }))
    this.open = null
    if (done.ok && Array.isArray(done.data) && done.data.length < OPEN_LIMIT && done.data.every((pr) => isObject(pr) && typeof pr.baseRefName === "string")) {
      this.open = done.data
    }
    return this.open
  }

  openBases(): Set<string> | null {
    const prs = this.openPrs()
    return prs ? new Set(prs.map((pr) => pr.baseRefName)) : null
  }

  openHeads(): Set<string> | null {
    const prs = this.openPrs(true)
    return prs && prs.every((pr) => typeof pr.headRefName === "string") ? new Set(prs.map((pr) => pr.headRefName!)) : null
  }

  // 이 실행이 이미 읽은 열린 PR 의 HEAD 커밋. 새로 조회하지 않는다. 읽은 적이 없거나 읽지 못했으면 null 이다
  knownOpenOids(): Set<string> | null {
    const prs = this.open
    return prs && prs.every((pr) => typeof pr.headRefOid === "string") ? new Set(prs.map((pr) => pr.headRefOid!)) : null
  }
}

function mergedFile(repo: string): StateFile {
  return stateFile(repo, MERGED_FILE)
}

function readMerged(repo: string): MergedPrs {
  return parseMergedPrs(jsonOf(mergedFile(repo)))
}

function writeMerged(repo: string, entries: MergedPrs): void {
  try {
    saveText(mergedFile(repo), `${JSON.stringify(entries)}\n`)
  } catch {
    // 캐시를 남기지 못하면 다음 실행이 gh 로 다시 읽을 뿐이다
  }
}

// 그 브랜치의 끝 커밋이 tip 일 때 남긴 MERGED PR. 없거나 끝 커밋이 다르면 null 이다
export function cachedMerged(repo: string, branch: string, tip: string): Pr | null {
  const entry = readMerged(repo)[branch]
  if (!entry || entry.tip !== tip || !isObject(entry.pr) || entry.pr.state !== "MERGED" || !Number.isInteger(entry.pr.number)) return null
  return entry.pr
}

export function rememberMerged(repo: string, branch: string, tip: string, pr: Pr): void {
  if (pr.state !== "MERGED" || !tip) return
  const entries = readMerged(repo)
  if (entries[branch]?.tip === tip) return
  // 본문은 크고 판정에 쓰지 않는다. 필요한 쪽이 새로 읽는다
  const { body: _body, ...rest } = pr
  entries[branch] = { tip, pr: rest as Pr }
  writeMerged(repo, entries)
}

// 로컬 브랜치가 사라진 항목을 지운다
export function pruneMerged(repo: string, branches: ReadonlySet<string>): void {
  const entries = readMerged(repo)
  const kept = Object.fromEntries(Object.entries(entries).filter(([branch]) => branches.has(branch)))
  if (Object.keys(kept).length !== Object.keys(entries).length) writeMerged(repo, kept)
}
