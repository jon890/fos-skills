// PR 하나의 값과 체크를 REST 로 한 번에 읽는다. GraphQL 한도는 루프와 worker 가 함께 써 먼저 바닥나므로,
// REST 로 읽을 수 있는 값은 REST 로 읽고 GraphQL 은 REST 에 없는 값(리뷰 스레드 해결 여부, 봇 리뷰 기록)과 쓰기(머지, base 옮기기)에 남긴다.
//
// 여기 함수가 null 이면 REST 로 읽지 못한 것이다(저장소를 정하지 못함, 조회 실패, 쪽을 다 읽지 못함, REST 한도).
// 부르는 쪽은 예전처럼 GraphQL 로 다시 읽는다. null 을 통과나 빈 값으로 읽지 않는다.
// 이름과 값은 여기서 gh pr view 의 것으로 맞춘다. 판정하는 코드는 어디서 읽었는지 모른다.

import { autoMergeConfig } from "../../core/auto-merge.ts"
import { actionsIds, allowedFailures, checkName, currentChecks, FAILED_CONCLUSIONS, supersedeCancelled } from "../../core/checks.ts"
import { isObject } from "../../core/json.ts"
import { reviewCheckName } from "../../core/merge-readiness.ts"
import { loadConfig } from "../../lib/config.ts"
import type { CheckSnapshot } from "../../lib/github/gh.ts"
import { apiHostname, checkSnapshot, GhRateLimit, readHeadRuns, remoteHost } from "../../lib/github/gh.ts"
import type { CallRead } from "../../lib/github/types.ts"
import { github } from "../../lib/github/port.ts"
import type { ReadOptions } from "../../lib/pr/merge-readiness.ts"
import { GITHUB_PR_FILES_MAX } from "../../lib/pr/pr-files.ts"
import { pullRequestFiles } from "../../lib/pr/reservations.ts"
import type { GhPr, StepState } from "./model.ts"
import { git } from "./runtime.ts"

type Json = Record<string, unknown>

// 한 쪽의 행 수(GitHub 의 최대)와 읽을 쪽 수의 상한. 상한을 넘으면 다 읽지 못한 것이다
const PER_PAGE = 100
const MAX_PAGES = 30
// 공유 캐시에 두는 초. 체크 롤업의 공유 캐시(lib/github/gh-port.ts 의 rollupTtl)와 같다. 모두 끝난 체크만 길게 둔다
const TTL_PENDING = 60
const TTL_DONE = 300
// 롤업을 읽지 못했거나 필수 체크가 롤업에 아직 없을 때, 기다리는 폴링에서 롤업을 다시 읽기까지의 시간
const ROLLUP_RETRY_MS = 5 * 60_000
// gh 가 아직 없는 시각 자리에 내는 값
const NO_TIME = "0001-01-01T00:00:00Z"

const str = (value: unknown): string => (typeof value === "string" ? value : "")

// `gh pr view <번호>` 가 고를 저장소. gh 는 GH_REPO, gh repo set-default 로 고른 원격, upstream, github, origin 차례로 고른다.
// origin 이 아닐 수 있으면 같은 번호의 다른 PR 을 읽지 않게 null 이다
function findRepo(): { host: string; slug: string } | null {
  if (process.env.GH_REPO) return null
  const origin = git("remote", "get-url", "origin")
  const url = origin.code === 0 ? origin.stdout.trim() : ""
  const host = remoteHost(url)
  const slug = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(url)?.[1]
  if (!host || !slug) return null
  const chosen = git("config", "--get-regexp", "^remote\\..*\\.gh-resolved$").stdout.trim()
  if (chosen ? chosen !== "remote.origin.gh-resolved base" : /^(?:upstream|github)$/m.test(git("remote").stdout)) return null
  const api = apiHostname(host)
  return process.env.GH_HOST && process.env.GH_HOST !== api ? null : { host: api, slug }
}

export function restRepo(state: StepState): { host: string; slug: string } | null {
  if (state.restRepo === undefined) state.restRepo = findRepo()
  return state.restRepo
}

function get(state: StepState, path: string, read: CallRead): unknown {
  const repo = restRepo(state)
  if (!repo) return null
  try {
    const got = github().repos.rest(repo.host, `repos/${repo.slug}/${path}`, { cwd: state.o.repo, ...read }, false)
    return got.ok ? got.value : null
  } catch (error) {
    // REST 한도면 GraphQL 로 읽는다. 둘 다 걸리면 GraphQL 쪽의 한도로 기다린다
    if (error instanceof GhRateLimit) return null
    throw error
  }
}

// PR 하나의 값. 이름은 gh pr view --json 의 필드와 같다. reviewComments 는 코드 줄 댓글 수, commitCount 는 커밋 수다
export type RestPr = {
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
  reviewComments: number | null
  commitCount: number | null
}

// gh 는 GitHub App 작성자를 `app/<이름>` 으로 낸다
function authorOf(user: unknown): RestPr["author"] {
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

function parsePr(data: unknown, n: string): RestPr | null {
  if (!isObject(data) || !isObject(data.head) || !isObject(data.base)) return null
  const { head, base } = data
  if (String(data.number) !== n || !["open", "closed"].includes(str(data.state)) || typeof data.draft !== "boolean" || typeof data.merged !== "boolean") return null
  if (![head.sha, head.ref, base.ref, data.html_url].every((value) => str(value))) return null
  const headRepo = isObject(head.repo) ? str(head.repo.full_name) : ""
  const baseRepo = isObject(base.repo) ? str(base.repo.full_name) : ""
  if (!baseRepo) return null
  const mergeState = str(data.mergeable_state)
  return {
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
    mergeCommit: data.merged && str(data.merge_commit_sha) ? { oid: str(data.merge_commit_sha) } : null,
    body: str(data.body),
    labels: Array.isArray(data.labels) ? data.labels : [],
    createdAt: str(data.created_at),
    reviewComments: typeof data.review_comments === "number" ? data.review_comments : null,
    commitCount: typeof data.commits === "number" ? data.commits : null,
  }
}

// PR 의 지금 값. 공유 캐시는 쓰지 않는다
export function restPr(state: StepState, n: string): RestPr | null {
  return parsePr(get(state, `pulls/${n}`, { cache: false }), n)
}

const FIELDS = new Set("state headRefOid headRefName baseRefName isCrossRepository url title author isDraft mergeable mergeStateStatus mergeCommit body labels createdAt".split(" "))

// 쉼표로 이은 gh 필드를 REST 응답 하나에서 골라 낸다. REST 로 읽지 못하는 필드가 들었으면 null 이다
export function restFields(state: StepState, n: string, fields: string): Json | null {
  const names = fields.split(",")
  if (!names.every((name) => FIELDS.has(name))) return null
  const pr = restPr(state, n) as Json | null
  return pr && Object.fromEntries(names.map((name) => [name, pr[name]]))
}

// 총수(total_count)만큼 쪽을 이어 읽는다. 다 읽지 못했으면 null 이다. 읽는 사이 행이 밀려 빠진 것도 총수로 알아챈다
function pages(state: StepState, path: string, list: string, read: CallRead, name: string): Json[] | null {
  const rows = new Map<unknown, Json>()
  for (let page = 1; page <= MAX_PAGES; page++) {
    const cacheKey = read.cache === false ? undefined : JSON.stringify([name, page])
    const body = get(state, `${path}?per_page=${PER_PAGE}${page > 1 ? `&page=${page}` : ""}`, { ...read, ...(cacheKey ? { cacheKey } : {}) })
    if (!isObject(body) || !Array.isArray(body[list]) || !body[list].every(isObject) || typeof body.total_count !== "number") return null
    const found = body[list] as Json[]
    for (const [i, row] of found.entries()) rows.set(row.id ?? `${page}:${i}`, row)
    if (rows.size >= body.total_count) return [...rows.values()]
    if (found.length < PER_PAGE) return null
  }
  return null
}

const at = (value: unknown): string => str(value) || NO_TIME

function checkRunRow(run: Json): Json {
  return {
    __typename: "CheckRun",
    name: str(run.name),
    status: str(run.status).toUpperCase(),
    conclusion: str(run.conclusion).toUpperCase(),
    detailsUrl: str(run.details_url) || str(run.html_url),
    startedAt: at(run.started_at),
    completedAt: at(run.completed_at),
  }
}

function statusRow(status: Json): Json {
  return { __typename: "StatusContext", context: str(status.context), state: str(status.state).toUpperCase(), targetUrl: str(status.target_url), startedAt: at(status.created_at) }
}

// 이름이 같은 Actions 체크가 여럿이면 어느 워크플로의 것인지 실행 목록에서 찾아 붙인다. 판정은 같은 워크플로의 더 새 실행만 옛 실행을 대신하게 한다
// (core/checks.ts 의 currentChecks). REST 의 체크 실행에는 워크플로가 없다. 실행 목록이나 그 실행을 찾지 못하면 null 이다. 그대로 두면 재실행으로 통과한 체크의 옛 실패를 세기 때문이다
function withWorkflows(state: StepState, rows: Json[], head: string, fresh: boolean): Json[] | null {
  const names = rows.map((row) => row.name)
  const twice = rows.filter((row) => actionsIds(str(row.detailsUrl)) && names.indexOf(row.name) !== names.lastIndexOf(row.name))
  if (twice.length === 0) return rows
  const repo = restRepo(state)
  const runs = repo && headRuns(state, repo, head, fresh)
  if (!runs) return null
  const found: Json[] = []
  for (const row of rows) {
    const id = twice.includes(row) ? actionsIds(str(row.detailsUrl))?.run : undefined
    const workflow = runs.find((run) => run.id === id)?.workflowId
    if (id !== undefined && workflow === undefined) return null
    found.push(id === undefined ? row : { ...row, workflowName: `workflow:${workflow}` })
  }
  return found
}

function headRuns(state: StepState, repo: { host: string; slug: string }, head: string, fresh: boolean): ReturnType<typeof readHeadRuns> {
  try {
    return readHeadRuns(state.o.repo, repo.host, repo.slug, head, fresh)
  } catch (error) {
    if (error instanceof GhRateLimit) return null
    throw error
  }
}

// 체크를 가리키는 값. 롤업과 REST 에서 같다
const checkKey = (row: Json): string => JSON.stringify([checkName(row), actionsIds(str(row.detailsUrl))?.job ?? null])
// 롤업에 없던 체크는 결론까지 함께 적는다. 진행 중이던 체크가 실패로 끝나면 다시 맞춰 본다
const extraKey = (row: Json): string => `${checkKey(row)} ${str(row.conclusion)}`

// REST 의 체크 실행에는 GitHub 가 체크 롤업에서 빼는 것(Copilot 리뷰처럼 GitHub 가 띄운 실행)도 있다. 그것이 실패했거나 도는 중이라고 막지 않게 롤업과 맞춰 본다.
// 통과는 REST 전체에 막는 것이 없거나, 이 판정에서 방금 읽은 롤업에 막는 것이 없을 때만 난다. 그래서 REST 전체나 방금 읽은 롤업만 그대로 낸다.
// 앞 조회에서 기억한 값(state.restProof)은 롤업을 다시 읽지 않고 막을 때와, 필수 체크가 롤업에 드는지 알 때만 쓴다. 막을 때 확인하지 못한 체크는 빼지 않고 진행 중으로 바꿔 두어(held) 통과가 날 수 없다.
// 필수 체크가 REST 에 없거나 롤업에 없는 것을 이미 확인했으면, held 는 롤업에 없다고 확인한 행만 뺀다. 필수 체크가 없어 통과가 날 수 없고, 나타나지 않은 시간은 이어서 센다.
// REST 를 그대로 내는 것은 뒤의 판정이 빼지 않을 체크(stays)가 막고 있거나 숨은 필수 체크가 없을 때뿐이다.
// 한도로 롤업을 읽지 못하면 GhRateLimit 을 그대로 던져 한도가 풀리기를 기다리게 한다. 롤업에 있는 체크가 이미 막고 있으면 기다리지 않고 그것으로 판정한다.
// null 이면 롤업을 읽지 못한 것이고 부르는 쪽이 GraphQL 로 다시 읽는다
function confirmed(state: StepState, n: string, snapshot: CheckSnapshot, fresh: boolean, required: readonly string[]): CheckSnapshot | null {
  const head = snapshot.headRefOid
  const rows = snapshot.statusCheckRollup as Json[]
  const allowed = allowedFailures(state.o.allowFail, required)
  const pending = (row: Json) => (row.__typename === "StatusContext" ? ["PENDING", "EXPECTED"].includes(str(row.state)) : row.status !== "COMPLETED")
  const failed = (row: Json) => (FAILED_CONCLUSIONS.includes(str(row.conclusion)) || ["FAILURE", "ERROR"].includes(str(row.state))) && !allowed.includes(checkName(row) ?? "")
  const blocking = currentChecks(rows, head).filter((row) => pending(row) || failed(row))
  let proof = state.restProof.get(n)
  if (proof?.head !== head) state.restProof.set(n, (proof = { head, counted: new Set(), extra: new Set(), retryAt: 0 }))
  const { counted, extra } = proof
  // 커밋 상태는 모두 롤업에 든다
  const real = (row: Json) => row.__typename === "StatusContext" || counted.has(checkKey(row))
  const known = blocking.every(real)
  const stays = (row: Json, workflows?: Workflows) => !(failed(row) && reviewCheckName(checkName(row) ?? "", reviewChecks(state))) && !replaceable(row, rows, workflows)
  // 숨은 필수 체크. 뒤의 판정이 빼지 않을 체크가 막고 있으면 더 조회하지 않고 빈 목록이다. 체크 행만으로 알 수 없을 때만 실행 목록을 본다.
  // 막는 체크를 기다리는 동안은 폴링마다 부르므로, 앞 조회의 롤업에 있던 필수 체크는 실행 목록에서 다시 찾지 않는다
  const findHidden = (): Json[] => {
    if (blocking.some((row) => stays(row))) return []
    const unsure = unsureRequired(rows, required).filter((named) => blocking.length === 0 || !named.some(real))
    if (unsure.length === 0) return []
    const runs = runFacts(state, head)
    if (blocking.some((row) => stays(row, runs))) return []
    return unsure.filter((named) => !named.some((row) => (runs.get(runOf(row) ?? 0)?.event ?? "dynamic") !== "dynamic")).flat()
  }
  const has = (list: Json[], name: string) => list.some((row) => checkName(row) === name)
  const waiting = required.some((name) => !has(rows, name)) || blocking.some((row) => pending(row) && real(row))
  // 롤업을 바로 읽을 것이면 숨은 필수 체크를 미리 찾지 않는다. REST 를 그대로 내거나 held 를 낼 때는 반드시 찾는다
  const suspects = [...new Set([...blocking.filter((row) => failed(row) && !real(row)), ...(known || waiting ? findHidden() : [])])]
  if ((known || waiting) && suspects.length === 0) return snapshot
  // REST 에 아직 없거나, 앞 조회의 롤업에 없던 행뿐인 필수 체크
  const absent = required.filter((name) => rows.every((row) => checkName(row) !== name || extra.has(extraKey(row))))
  const held = (): CheckSnapshot => {
    const unsure = known || waiting ? suspects : [...suspects, ...findHidden()]
    const kept = rows.filter((row) => absent.length === 0 || !extra.has(extraKey(row)))
    return { headRefOid: head, statusCheckRollup: kept.map((row) => (unsure.includes(row) ? { ...row, status: "IN_PROGRESS", conclusion: "" } : row)) }
  }
  if (!fresh && (Date.now() < proof.retryAt || (waiting && suspects.every((row) => extra.has(extraKey(row)))))) return held()

  const rollup = readRollup(state, n, head, required)
  if (!rollup || rollup instanceof GhRateLimit) {
    // 취소는 새 실행에 밀린 것일 수 있어 확실한 실패로 보지 않는다
    if (waiting || blocking.some((row) => failed(row) && real(row) && row.conclusion !== "CANCELLED")) {
      proof.retryAt = rollup?.resetAt ?? Date.now() + ROLLUP_RETRY_MS
      return held()
    }
    if (rollup) throw rollup
    return null
  }
  if (rollup.headRefOid !== head) return rollup
  const counts = rollup.statusCheckRollup as Json[]
  const found = new Set(counts.map(checkKey))
  const wanted = rows.filter((row) => required.includes(checkName(row) ?? "") && found.has(checkKey(row)))
  for (const row of new Set([...blocking, ...suspects, ...wanted])) {
    if (row.__typename === "StatusContext") continue
    if (found.has(checkKey(row))) {
      counted.add(checkKey(row))
      extra.delete(extraKey(row))
    } else extra.add(extraKey(row))
  }
  // 필수 체크가 롤업에 없으면 나타날 때까지 기다린다. 그동안 폴링마다 다시 읽지 않는다
  proof.retryAt = suspects.some((row) => required.includes(checkName(row) ?? "") && !has(counts, checkName(row) ?? "")) ? Date.now() + ROLLUP_RETRY_MS : 0
  return rollup
}

// 리뷰 체크의 설정 이름. 사용 한도로 실패한 리뷰 체크를 고르는 판정(steps/checks.ts 의 reviewQuota)과 함께 쓴다
export function reviewChecks(state: StepState): string[] {
  return (state.reviewChecks ??= autoMergeConfig(loadConfig(state.repoDir || state.o.repo)).review?.checks ?? [])
}

const runOf = (row: Json): number | undefined => actionsIds(str(row.detailsUrl))?.run

// 실행 번호에서 바뀌지 않는 값(event 와 워크플로). 바뀌지 않으므로 공유 캐시(30초)를 쓴다. 읽지 못한 실행은 결과에 없다
type Workflows = ReadonlyMap<number, { event: string; workflow: number }>
function runFacts(state: StepState, head: string): Workflows {
  const facts = new Map<number, { event: string; workflow: number }>()
  for (const run of eventRuns(state, head)) if (typeof run.id === "number" && typeof run.workflow_id === "number") facts.set(run.id, { event: str(run.event), workflow: run.workflow_id })
  return facts
}

// 실행 목록이 어떻게 바뀌든 supersedeCancelled 가 이 체크를 뺄 수 있는가. 실행의 상태와 결론은 다음 조회에서 바뀔 수 있어,
// 체크가 보이는 실행이 모두 취소로 끝난 것으로 두고 그 함수에 묻는다. 워크플로를 모르는 실행이 있으면 모두 같은 워크플로로 본다
function replaceable(row: Json, rows: Json[], workflows?: Workflows): boolean {
  const ids = [...new Set(rows.map(runOf))].filter((id) => id !== undefined)
  const all = ids.every((id) => workflows?.has(id))
  const runs = ids.map((id) => ({ id, workflowId: all ? (workflows?.get(id)?.workflow ?? 0) : 0, status: "completed", conclusion: "cancelled" }))
  return supersedeCancelled([row], runs, rows).length === 0
}

// 롤업에 없는 실행에만 있을 수 있는 필수 체크의 행을 이름마다 묶은 것. GitHub 가 띄운 실행은 event 가 dynamic 이다. 실행을 찾지 못한 것도 넣어 롤업과 맞춰 보게 한다.
// Actions 밖의 체크와 커밋 상태는 롤업에 든다
function unsureRequired(rows: Json[], required: readonly string[]): Json[][] {
  return required.map((name) => rows.filter((row) => checkName(row) === name)).filter((named) => named.length > 0 && named.every((row) => runOf(row) !== undefined))
}

function eventRuns(state: StepState, head: string): Json[] {
  const repo = restRepo(state)
  if (!repo) return []
  try {
    const got = github().checks.headRuns(repo, head, { cwd: state.o.repo })
    const body = got.ok ? got.value : null
    return isObject(body) && Array.isArray(body.workflow_runs) ? body.workflow_runs.filter(isObject) : []
  } catch (error) {
    if (error instanceof GhRateLimit) return []
    throw error
  }
}

function readRollup(state: StepState, n: string, head: string, required: readonly string[]): CheckSnapshot | GhRateLimit | null {
  try {
    const got = checkSnapshot(state.o.repo, n, head, true, required)
    return got.ok && got.data?.headRefOid && Array.isArray(got.data.statusCheckRollup) ? got.data : null
  } catch (error) {
    if (error instanceof GhRateLimit) return error
    throw error
  }
}

// 끝난 체크만 길게 공유한다. 필수 체크가 이 쪽에 없으면 아직 나타나지 않은 것일 수 있어 짧게 둔다
function runsTtl(stdout: string, required: readonly string[]): number {
  try {
    const body = JSON.parse(stdout) as { total_count?: number; check_runs: Json[] }
    const names = body.check_runs.map((run) => run.name)
    const done = names.length > 0 && body.total_count === names.length && body.check_runs.every((run) => run.status === "completed")
    return done && required.every((name) => names.includes(name)) ? TTL_DONE : TTL_PENDING
  } catch {
    return 0
  }
}

function headTtl(stdout: string, head: string): number {
  try {
    return (JSON.parse(stdout) as { head: { sha: string } }).head.sha === head ? TTL_PENDING : 0
  } catch {
    return 0
  }
}

// head 의 체크 실행과 커밋 상태 전부를 gh 의 체크 롤업 꼴로 읽고, 그 뒤에 읽은 PR 의 HEAD 를 붙인다.
// fresh 가 아니면 같은 저장소의 다른 큐와 머지 전 검사(gate --wait)가 읽은 결과를 나눠 쓴다. 두 시간은 체크 롤업의 공유 캐시와 같다.
// headNow 를 주면 그것으로 HEAD 를 읽는다. 같은 판정에서 PR 을 이미 읽었거나 곧 읽을 때 조회를 합친다
export function restRollup(state: StepState, n: string, head: string, fresh: boolean, required: readonly string[], headNow?: () => string | null): CheckSnapshot | null {
  if (!restRepo(state)) return null
  const runs = pages(state, `commits/${head}/check-runs`, "check_runs", { refresh: fresh, ttlSeconds: (result) => runsTtl(result.stdout, required) }, `rest-check-runs:${head}:${required.join(",")}`)
  if (!runs) return null
  const statuses = pages(state, `commits/${head}/status`, "statuses", { refresh: fresh, ttlSeconds: () => TTL_PENDING }, `rest-statuses:${head}`)
  if (!statuses) return null
  const read: CallRead = { refresh: fresh, cacheKey: `rest-head:${n}:${head}`, ttlSeconds: (result) => headTtl(result.stdout, head) }
  const now = headNow ? headNow() : (parsePr(get(state, `pulls/${n}`, read), n)?.headRefOid ?? null)
  if (!now) return null
  const checks = withWorkflows(state, runs.map(checkRunRow), head, fresh)
  if (!checks) return null
  const snapshot = { headRefOid: now, statusCheckRollup: [...checks, ...statuses.map(statusRow)] }
  return now === head ? confirmed(state, n, snapshot, fresh, required) : snapshot
}

// 최근 커밋 count 개(옛 것부터). 마지막 커밋이 PR 의 HEAD 가 아니면 읽는 사이 바뀐 것이라 null 이다. GitHub 는 이 목록을 250개까지만 준다
const COMMITS_MAX = 250
function restCommits(state: StepState, n: string, pr: RestPr, count: number): { headRefOid: string; commits: { oid: string }[] } | null {
  const total = pr.commitCount ?? 0
  if (total < 1 || total > COMMITS_MAX) return null
  const last = Math.ceil(total / PER_PAGE)
  const first = Math.max(1, Math.ceil((total - count + 1) / PER_PAGE))
  const oids: string[] = []
  for (let page = first; page <= last; page++) {
    const rows = get(state, `pulls/${n}/commits?per_page=${PER_PAGE}&page=${page}`, { cache: false })
    if (!Array.isArray(rows)) return null
    oids.push(...rows.map((row) => (isObject(row) ? str(row.sha) : "")))
  }
  return oids.at(-1) === pr.headRefOid && oids.every(Boolean) ? { headRefOid: pr.headRefOid, commits: oids.map((oid) => ({ oid })) } : null
}

// 부르는 쪽이 방금 읽은 값. 체크 롤업은 캐시를 건너뛰는 조회(refresh)에는 쓰지 않는다
export type Seen = { pr?: RestPr; rollup?: CheckSnapshot }

// 판정 한 번에 쓸 값. PR 은 처음 필요할 때 한 번 읽어 여러 칸이 나눠 쓰고, 모든 값에 읽은 HEAD 를 붙인다.
// 판정하는 HEAD 와 다르면 core 가 head 이유를 내고 부르는 쪽은 이 값을 버린 뒤 다시 읽는다.
// 읽지 못한 칸은 undefined 나 null 이고 lib/pr/merge-readiness.ts 가 GraphQL 로 읽는다. countsThreads 는 스레드 명령이 기본값인가다
export function restReads(state: StepState, wait: (seconds: number) => Promise<void>, countsThreads: boolean, seen: Seen = {}): Pick<ReadOptions, "known" | "rest"> {
  if (!restRepo(state)) return {}
  const { n, ph } = state.p
  let pr: RestPr | null | undefined = seen.pr
  let rollup: CheckSnapshot | null = null
  const current = () => (pr === undefined ? (pr = restPr(state, n)) : pr)
  const again = () => (pr = restPr(state, n))
  const fact = <T>(pick: (pr: RestPr) => T | undefined) => {
    const found = current()
    const value = found ? pick(found) : undefined
    return found && value !== undefined ? { ok: true as const, value, head: found.headRefOid } : undefined
  }
  return {
    known: {
      labels: () => fact((one) => one.labels.flatMap((label) => (isObject(label) && typeof label.name === "string" ? [label.name] : []))),
      // 코드 줄 댓글이 하나도 없으면 리뷰 스레드도 없다. 하나라도 있으면 해결 여부가 REST 에 없어 GraphQL 로 센다
      threads: () => fact((one) => (countsThreads && one.reviewComments === 0 ? "0" : undefined)),
      // 계산 중이면 20초 간격으로 네 번까지 다시 읽는다. 그래도 모르면 UNKNOWN 이고 판정이 막는다
      mergeable: async () => {
        for (let i = 0; i < 4 && current()?.mergeable === "UNKNOWN"; i++) {
          await wait(20)
          again()
        }
        return fact((one) => one.mergeable)
      },
      author: () => fact((one) => (one.author ? { login: one.author.login, bot: one.author.is_bot } : undefined)),
      body: () => fact((one) => one.body),
    },
    rest: {
      rollup: (refresh, required) => {
        if (refresh && rollup) return rollup
        if (!refresh && seen.rollup?.headRefOid === ph) return seen.rollup
        const got = restRollup(state, n, ph, refresh, required, () => current()?.headRefOid ?? null)
        if (refresh) rollup = got
        return got
      },
      headNow: () => again()?.headRefOid ?? null,
      createdAt: () => current()?.createdAt || null,
      commits: (count) => {
        const found = current()
        return found && restCommits(state, n, found, count)
      },
    },
  }
}

// PR 이 바꾼 파일 전부. 다 읽지 못했거나 GitHub 가 자르는 개수에 닿았으면 null 이다
function fileRows(state: StepState, n: string): unknown[] | null {
  const repo = restRepo(state)
  if (!repo) return null
  try {
    const got = github().pulls.files(repo, Number(n), "all", { cwd: state.o.repo })
    return got.ok && Array.isArray(got.value) && got.value.length > 0 && got.value.length < GITHUB_PR_FILES_MAX ? got.value : null
  } catch (error) {
    if (error instanceof GhRateLimit) return null
    throw error
  }
}

export function restFiles(state: StepState, n: string): ReturnType<typeof pullRequestFiles> | null {
  const rows = fileRows(state, n)
  return rows && pullRequestFiles(rows)
}

// 겹침을 볼 경로. 이름을 바꾼 파일은 옛 경로도 넣는다. 읽지 못한 행이 있으면 null 이다
export function restPaths(state: StepState, n: string): string[] | null {
  const rows = fileRows(state, n)
  if (!rows?.every((row) => isObject(row) && str(row.filename))) return null
  return (rows as Json[]).flatMap((row) => [str(row.filename), str(row.previous_filename)]).filter(Boolean)
}

// 이 브랜치를 base 로 둔 열린 PR. 다른 base 의 PR 이 섞여 오면 거르지 못한 응답이라 null 이다. 브랜치를 지워도 되는지 정하는 값이다
export function restBasedOn(state: StepState, branch: string): GhPr[] | null {
  const found: GhPr[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = get(state, `pulls?state=open&base=${encodeURIComponent(branch)}&per_page=${PER_PAGE}&page=${page}`, { cache: false })
    if (!Array.isArray(rows)) return null
    for (const row of rows) {
      if (!isObject(row) || !isObject(row.base) || row.base.ref !== branch || typeof row.number !== "number" || !str(row.html_url)) return null
      const author = authorOf(row.user)
      found.push({ number: row.number, author: author && { login: author.login }, url: str(row.html_url) })
    }
    if (rows.length < PER_PAGE) return found
  }
  return null
}
