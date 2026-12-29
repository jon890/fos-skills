// 보드 항목의 GitHub 이슈를 만들고, 붙이고, 닫는다. 설계: docs/features/orch/issue-tracking/design.md. 판단은 core/issue-text.ts 가 한다.
// 맡음은 lib/distribution/claims.ts, 보드 쓰기는 work-board 의 board.ts set --issue, 요청 기록은 lib/coordinator/requests.ts 를 부른다.
//
// 기록: 상태 파일 issues.json. 형식과 칸의 뜻은 lib/board/issues.schema.ts 가 정의한다.
// 잠금: 기록 하나를 읽고 판단하고 GitHub 를 부르는 동안 lib/distribution/handoff-records.ts 의 lockFile 을 lib/flock.ts 의 locked 로 잡는다.
//   보드 쓰기는 이 잠금 안에서 board.ts 가 자기 잠금을 잡는다. 기록 파일은 옆 파일에 쓰고 이름을 바꾼다.
//
// 출력 줄(코디네이터에게 보내는 알림. 첫 낱말이 종류다):
//   ISSUE-CREATED <항목> <주소>          ISSUE-ATTACHED <항목> <주소>         ISSUE-SKIP <항목>: <이유>
//   ISSUE-LEAK <항목>: <위치>(낱말은 쓰지 않는다)  ISSUE-ATTACH-REFUSED <항목>: <이유>  CLAIM-REFUSED <항목> <이유>
//   ISSUE-PROJECT-ADDED <항목>  ISSUE-PROJECT-FAIL <항목>: <이유>  ISSUE-BASELINE <저장소>: <안내>
//   ISSUE-CLOSED <항목> <주소> <completed|not-planned>  ISSUE-CLOSE-HOLD <항목>: <맡은 쪽>  ISSUE-ORPHAN <주소>: <안내>
//   ISSUE-DETACHED <항목>: <안내>(연결한 이슈를 보드에서 바꾸거나 비웠다. 이 항목 때문에 옛 이슈를 닫지 않는다)
//   ISSUE-REUSED <항목>: <안내>(닫힌 이슈로 띄운다. 그 이슈로 끝낸 항목인지 구분하지 못했다)
//   ISSUE-ERROR <항목>: <이유>(닫기, 연결의 GitHub 오류. 다음 틱에 다시 한다)
// GitHub 호출: 만들기는 gh issue create, 닫기는 gh issue close, Project 는 gh project item-add, 나머지는 gh api 다.
//   저장소 사실(lib/github/gh.ts 의 ghRepoFacts)만 공유 캐시를 쓰고 이슈 목록, 상태, 스펙 내용은 캐시 없이 읽는다.

import { parseChecks, type Checks } from "./issue-check.schema.ts"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { isFeatureItem } from "../../core/feature-stages.ts"
import { stepChecksOf } from "../../core/step-check.ts"
import {
  closeDecision,
  closeStamp,
  issueBody,
  issueKey,
  issueRef,
  issueToken,
  leakText,
  mergedComment,
  mergedPrNumbers,
  publicText,
  repoAllowed,
  sharedCloseDecision,
  specGoal,
  specIssueLine,
  specTaskRefs,
  specTitle,
  specUrl,
  taskIssueRef,
  taskRepoAllowed,
  type PublicText,
} from "../../core/issue-text.ts"
import { emptyIssues, parseIssues, type IssueRecord, type IssuesData, type IssueText, type Reason } from "./issues.schema.ts"
import { boardPath, writeBoard } from "./board-file.ts"
import { boardSteps, readBoard, specItemId } from "./board.ts"
import { claimIssue, ClaimError, claimText, currentLogin, failLine, parseIssueUrl, permissionReader, readClaims, sameSide, syncClaim, TIMED_OUT, type ClaimContext } from "../distribution/claims.ts"
import { ConfigError, loadConfig } from "../config.ts"
import { loadMachineSection } from "../machine/machine-config.ts"
import { reviewPrOfSpec } from "../review/review.ts"
import { locked } from "../flock.ts"
import { realPath, savedText, saveText } from "../fs.ts"
import { ghRepoFacts } from "../github/gh.ts"
import { github } from "../github/port.ts"
import type { GhFailure } from "../github/port.ts"
import { outside } from "../github/outside.ts"
import { git, mainCheckout } from "../git.ts"
import { lockFile, readRecords, recordedAtOf, type HandoffRecord } from "../distribution/handoff-records.ts"
import type { SelfMac } from "../distribution/machine-policy.schema.ts"
import { loadMachinePolicy, repoIdentity } from "../distribution/multi-mac-policy.ts"
import { readListedWords, readPrivateWords, textFindings } from "../private-words.ts"
import { NO_LIMIT_MS } from "../proc.ts"
import { linkRequestIssue, requestOfItem } from "../coordinator/requests.ts"
import { boardNoneOf, featureFolderOf } from "../spec/spec.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { existsMoved, fileKey } from "../folder-paths.ts"

// failure 는 이슈 붙이기와 맡음이 GitHub 호출의 실패로 멈췄을 때의 실패 종류다. 띄우기가 다시 시도할지 정할 때 쓴다(lib/launch/launch-retry.ts)
// refused 는 다른 쪽이 맡아 거절된 것이고, stopped 는 맡기 전에 끝나 기록을 바꾸지 않은 것이다
export type Outcome = { ok: boolean; lines: string[]; issue: string | null; failure?: GhFailure["kind"]; refused?: true; stopped?: true }

const ORPHAN_MS = 24 * 60 * 60 * 1000

// ---- 기록 ----

export const issuesFile = (repo: string): StateFile => stateFile(repo, "issues.json")

export function readIssues(repo: string): IssuesData {
  const file = issuesFile(repo)
  const text = savedText(file)
  if (text === null) return emptyIssues()
  const data = parseIssues(JSON.parse(text))
  if (!data) throw new Error(`이슈 기록이 객체가 아니다: ${file}`)
  return data
}

export function writeIssues(repo: string, data: IssuesData): void {
  saveText(issuesFile(repo), JSON.stringify(data, null, 1) + "\n")
}

export function withIssueLock<T>(repo: string, fn: () => T): Promise<T> {
  return locked(lockFile(repo), fn)
}

export const repoKey = (repo: string): string => realPath(mainCheckout(repo))
export const featureKey = (featureRepo: string, folder: string): string => `feature:${repoKey(featureRepo)}#${folder.replace(/\/+$/, "")}`

function freshRecord(item: string | null, feature: IssueRecord["feature"]): IssueRecord {
  const now = new Date().toISOString()
  return {
    item,
    feature,
    issue: null,
    token: null,
    state: "creating",
    reason: null,
    specSha: null,
    lastStatus: null,
    mergedPrs: null,
    finalPr: null,
    missing: 0,
    project: null,
    request: null,
    linkedAt: null,
    createdAt: now,
    updatedAt: now,
  }
}

function save(repo: string, data: IssuesData, key: string, rec: IssueRecord): void {
  if (rec.issue) rec.source ??= "explicit"
  rec.updatedAt = new Date().toISOString()
  data.items[key] = rec
  writeIssues(repo, data)
}

// ---- 설정과 보드 ----

export type IssuesConfig = { enabled: boolean; scope: "feature" | "all"; linkFromTask: boolean; project: { owner: string; number: string } | null }

export function issuesConfig(featureRepo: string): IssuesConfig {
  let section: Record<string, unknown> | undefined
  try {
    section = loadConfig(featureRepo).issues
  } catch (e) {
    if (e instanceof ConfigError) return { enabled: false, scope: "feature", linkFromTask: false, project: null }
    throw e
  }
  const project = typeof section?.project === "string" ? /^([\w.-]+)\/([1-9]\d*)$/.exec(section.project) : null
  return {
    enabled: section?.enabled === true,
    scope: section?.scope === "all" ? "all" : "feature",
    linkFromTask: section?.link_from_task === true,
    project: project ? { owner: project[1], number: project[2] } : null,
  }
}

// 새 완료 근거로 이슈를 닫을지. 저장소 설정이 머신 설정보다 우선한다. 어느 쪽이든 읽지 못하거나 값이 틀리면 닫지 않는다
export function autoClose(featureRepo: string): boolean {
  try {
    const own = loadConfig(featureRepo).issues?.auto_close
    return own === undefined ? loadMachineSection("issues")?.auto_close === true : own === true
  } catch (e) {
    if (e instanceof ConfigError) return false
    throw e
  }
}

// 이슈의 끝나는 조건으로 닫을 목록을 만들지. 저장소 설정에서만 읽고 issues.auto_close 와 서로 읽지 않는다.
// 읽지 못했거나 값이 틀리면 unread 다. 꺼진 것과 나눠, 읽지 못한 회차가 앞서 만든 목록을 지우지 않게 한다
export function closeByConditions(featureRepo: string): "on" | "off" | "unread" {
  try {
    const own = loadConfig(featureRepo).issues?.close_by_conditions
    return own === true ? "on" : own === undefined || own === false ? "off" : "unread"
  } catch (e) {
    if (e instanceof ConfigError) return "unread"
    throw e
  }
}

export function readChecks(repo: string): Checks {
  const text = savedText(stateFile(repo, "issue-conditions.json"))
  return text === null ? { records: [], claims: {}, told: {}, restored: [] } : parseChecks(JSON.parse(text))
}

// 답을 잃었을 때 앞선 완료 닫기가 남은 조건을 지나치지 않게 한다
export function conditionMode(repo: string): "old" | "started" | "blocked" {
  const setting = closeByConditions(repo)
  if (setting === "off") return "old"
  if (setting === "unread") return "blocked"
  try {
    const marker = readIssues(repo).conditionsStarted
    const { start } = readChecks(repo)
    if (marker && marker !== start?.list) return "blocked"
    return start ? "started" : "old"
  } catch {
    return "blocked"
  }
}

// repo 에서 띄우는 worker 에게 끝낸 조건을 PR 에 적으라고 안내할지. 표식은 이슈와 같은 저장소의 PR 만 근거라, 다른 저장소의 이슈면 안내하지 않는다
export function tellsConditions(repo: string, issue: string): boolean {
  return parseIssueUrl(issue)?.repo.toLowerCase() === repoIdentity(repo)?.toLowerCase() && closeByConditions(repo) === "on"
}

type BoardRead = { ok: true; items: Record<string, unknown>[] } | { ok: false; error: string }

// missingOk 가 거짓이면 보드 파일이 없는 것도 읽기 실패로 본다. 닫기는 파일이 사라진 보드를 빈 보드로 읽지 않는다
function readBoardItems(repo: string, missingOk = true): BoardRead {
  const file = boardPath(repo)
  if (!existsMoved(file)) return missingOk ? { ok: true, items: [] } : { ok: false, error: `보드 파일이 없다: ${file}` }
  try {
    return { ok: true, items: readBoard(file) }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

function boardItem(repo: string, id: string): Record<string, unknown> | undefined {
  const read = readBoardItems(repo)
  return read.ok ? read.items.find((row) => row.id === id) : undefined
}

function boardSetIssue(repo: string, id: string, url: string): void {
  const done = writeBoard(boardPath(repo), [{ kind: "set", id, fields: { issue: url } }])
  if (done.code !== 0) throw new Error(`보드 ${id} 에 이슈를 적지 못했다: ${firstLine(done.stderr || done.stdout)}`)
}

// 항목의 기능 폴더 저장소. feature-repo 칸, 없으면 보드의 저장소다
export function featureRepoOf(repo: string, item: Record<string, unknown>): string {
  return typeof item["feature-repo"] === "string" && item["feature-repo"] ? item["feature-repo"] : mainCheckout(repo)
}

export function issueCreationBlockedByStatus(status: unknown): boolean {
  return status === "done" || status === "decide"
}

// 그 저장소의 기능 항목 id. 다른 저장소의 기능 폴더 항목은 뺀다
export function featureItemIds(items: Record<string, unknown>[], featureRepo: string): string[] {
  const key = repoKey(featureRepo)
  return items.filter((item) => typeof item.id === "string" && isFeatureItem(item) && (!item["feature-repo"] || repoKey(String(item["feature-repo"])) === key)).map((item) => String(item.id))
}

// ---- 기존 항목 목록(baseline) ----

function baselineKey(featureRepo: string, scope: IssuesConfig["scope"]): string {
  const key = repoKey(featureRepo)
  return scope === "all" ? `all:${key}` : key
}

function baselineIds(repo: string, items: Record<string, unknown>[], featureRepo: string, scope: IssuesConfig["scope"]): string[] {
  if (scope === "feature") return featureItemIds(items, featureRepo)
  const key = repoKey(featureRepo)
  return items.flatMap((item) => (typeof item.id === "string" && repoKey(featureRepoOf(repo, item)) === key ? [item.id] : []))
}

// orch config set issues.enabled true --json 가 부른다. 그 순간의 항목을 기존 항목으로 남긴다
export async function recordBaseline(repo: string): Promise<number> {
  return withIssueLock(repo, () => {
    const read = readBoardItems(repo)
    if (!read.ok) throw new Error(`보드를 읽지 못해 기존 기능 항목을 남기지 못했다: ${read.error}`)
    const data = readIssues(repo)
    const scope = issuesConfig(repo).scope
    const ids = baselineIds(repo, read.items, repo, scope)
    data.baseline[baselineKey(repo, scope)] = ids
    if (scope === "all") data.baseline[repoKey(repo)] = featureItemIds(read.items, repo)
    writeIssues(repo, data)
    return ids.length
  })
}

export async function dropBaseline(repo: string): Promise<void> {
  await withIssueLock(repo, () => {
    const data = readIssues(repo)
    const feature = baselineKey(repo, "feature")
    const all = baselineKey(repo, "all")
    if (!(feature in data.baseline) && !(all in data.baseline)) return
    delete data.baseline[feature]
    delete data.baseline[all]
    writeIssues(repo, data)
  })
}

// 설정을 명령 밖에서 켜 baseline 이 없으면 지금 목록을 남기고 안내 줄을 낸다. 잠금 안에서 부른다
function baselineOf(repo: string, data: IssuesData, featureRepo: string, scope: IssuesConfig["scope"]): { list: string[] | null; line: string | null } {
  const key = baselineKey(featureRepo, scope)
  if (data.baseline[key]) return { list: data.baseline[key], line: null }
  // 보드를 읽지 못하면 남기지 않는다. 빈 목록을 남기면 기존 항목이 모두 새 항목이 된다
  const read = readBoardItems(repo)
  if (!read.ok) return { list: null, line: null }
  const list = baselineIds(repo, read.items, featureRepo, scope)
  data.baseline[key] = list
  writeIssues(repo, data)
  return {
    list,
    line: `ISSUE-BASELINE ${key}: 설정을 명령 밖에서 켜서 지금 있는 ${scope === "feature" ? "기능 " : ""}항목 ${list.length}개를 기존 항목으로 본다. 빠진 새 항목은 orch board issue 로 만든다`,
  }
}

// ---- GitHub ----

type Machine = { ok: true; owner: string; self: SelfMac } | { ok: false; reason: string }

function machine(): Machine {
  const policy = loadMachinePolicy()
  if (!policy.ok) return { ok: false, reason: `${policy.error}. 이슈 기능은 머신 정책의 owner 와 self 가 필요하다(orch distribute --help)` }
  if (!policy.value.self) return { ok: false, reason: "머신 정책에 self 칸이 없다. 이슈 기능은 머신 정책의 owner 와 self 가 필요하다(orch distribute --help)" }
  return { ok: true, owner: policy.value.owner, self: policy.value.self }
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? ""

type Spec = { status: "ok"; text: string; sha: string } | { status: "missing" } | { status: "error"; reason: string }

function readSpec(cwd: string, slug: string, branch: string, folder: string): Spec {
  const path = `${folder.replace(/\/+$/, "")}/spec.md`
  const done = github().issues.file(slug, path, branch, { cwd, cache: false })
  if (!done.ok) {
    if (done.failure.kind === "parse") return { status: "error", reason: "스펙 내용 응답이 JSON 이 아니다" }
    if (/\b404\b|Not Found/i.test(done.failure.stderr + done.failure.stdout)) return { status: "missing" }
    return { status: "error", reason: `스펙을 읽지 못했다: ${failLine(done.failure)}` }
  }
  const data = done.value
  // 옛 호출부는 null 응답에서 칸을 읽다 던져 JSON 이 아닌 응답으로 다뤘다
  if (data === null) return { status: "error", reason: "스펙 내용 응답이 JSON 이 아니다" }
  if (typeof data.content !== "string" || typeof data.sha !== "string") return { status: "error", reason: "스펙 내용 응답에 content 나 sha 가 없다" }
  return { status: "ok", text: Buffer.from(data.content, "base64").toString("utf8"), sha: data.sha }
}

function findByToken(cwd: string, slug: string, login: string, since: string, token: string): string | null | "error" {
  const done = github().issues.byCreator(slug, login, since, { cwd, cache: false })
  if (!done.ok) return "error"
  for (const row of done.value) {
    if (issueToken(row.body) === token && typeof row.url === "string") return row.url
  }
  return null
}

function createIssue(cwd: string, slug: string, title: string, body: string): { ok: true; url: string } | { ok: false; reason: string } {
  const done = github().issues.create(slug, title, body, { cwd, cache: false, timeoutMs: NO_LIMIT_MS })
  const out = done.ok ? { stdout: done.value, stderr: "" } : done.failure
  const url = out.stdout
    .trim()
    .split("\n")
    .reverse()
    .find((line) => parseIssueUrl(line.trim()))
    ?.trim()
  if (!done.ok || !url) return { ok: false, reason: `이슈를 만들지 못했다: ${firstLine(out.stderr || out.stdout) || "주소를 읽지 못했다"}` }
  return { ok: true, url }
}

function issueState(cwd: string, slug: string, number: number): { ok: true; state: string; author?: string } | { ok: false; reason: string; failure?: GhFailure["kind"] } {
  const done = github().issues.view(slug, number, { cwd, cache: false })
  if (!done.ok) {
    if (done.failure.kind === "parse") return { ok: false, reason: "이슈 응답이 JSON 이 아니다" }
    return { ok: false, reason: `이슈를 읽지 못했다: ${failLine(done.failure)}`, failure: done.failure.kind }
  }
  const data = done.value as { state?: unknown; user?: { login?: string }; pull_request?: unknown } | null
  if (data === null) return { ok: false, reason: "이슈 응답이 JSON 이 아니다" }
  if (data.pull_request) return { ok: false, reason: "이슈가 아니라 PR 이다" }
  return data.state === "open" || data.state === "closed" ? { ok: true, state: data.state, author: data.user?.login } : { ok: false, reason: "이슈 상태를 읽지 못했다" }
}

function addToProject(cwd: string, project: NonNullable<IssuesConfig["project"]>, url: string): string | null {
  const done = outside().projectItemAdd(project, url, { cwd })
  return done.code === 0 ? null : firstLine(done.stderr || done.stdout) || `종료 코드 ${done.code}`
}

// ---- 만들기와 붙이기 ----

function directiveIssueText(text: string): IssueText | undefined {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return undefined
  const title = spec.format === "frontmatter" ? spec.title : specTitle(text)
  return title ? { title } : undefined
}

// 지시서 머리의 공개용 칸. 칸이 없으면 undefined, 칸은 있는데 채운 글이 없으면 null 이다.
// 분배는 등록한 뒤에 고친 지시서를 형식이 틀려도 읽는다. 칸이 있는데 읽지 못하면 비운 것으로 보아, 지우려던 앞 글을 공개하지 않는다
export function directivePublicText(text: string): PublicText | null | undefined {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return /^["']?public["']?\s*:/m.test(text) ? null : undefined
  return spec.format === "frontmatter" && spec.meta.public ? publicText(spec.meta.public) : undefined
}

const TEMPLATE_DIR = ".github/ISSUE_TEMPLATE"

// 기본 브랜치의 Markdown 이슈 양식을 파일 이름순으로 읽는다. YAML 양식은 읽지 않는다. 받아 둔 origin 이 조금 낡아도 절 제목만 옛것이라 GitHub 를 부르지 않는다.
// 읽지 못하면 양식이 없는 것으로 본다. 이슈는 기본 모양으로 만든다
function issueTemplates(repo: string, branch: string): string[] {
  const ref = `origin/${branch}`
  const listed = git(repo, ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", ref, "--", TEMPLATE_DIR])
  if (listed.code !== 0) return []
  return listed.stdout
    .split("\n")
    .filter((file) => /^\.github\/ISSUE_TEMPLATE\/[^/]+\.md$/i.test(file))
    .flatMap((file) => {
      const shown = git(repo, ["show", `${ref}:${file}`])
      return shown.code === 0 ? [shown.stdout] : []
    })
}

// 만들 이슈의 본문. 지시서의 공개용 칸이 스펙의 목표보다 앞선다. 둘 다 없으면 지시서의 다른 글로 채우지 않고 비운다
function composeBody(featureRepo: string, branch: string | null, rec: IssueRecord, goal: string | null, link: string, token: string): string {
  const text: PublicText = { summary: rec.publicText?.summary || goal || "", done: rec.publicText?.done ?? [] }
  return issueBody(text, link, token, branch && (text.summary || text.done.length > 0) ? issueTemplates(featureRepo, branch) : [])
}

// 이번에 받은 공개용 글로 앞 글을 통째로 바꾸고, 달라졌으면 참이다. null 은 칸을 비운 지시서라 앞 글을 지운다. 공개하면 안 될 글을 알아채고 비웠을 수 있다.
// undefined 는 칸이 없는 지시서나 지시서 없이 부른 틱이라 앞 글을 둔다. 같은 항목의 리뷰 지시서를 띄웠다고 구현 지시서의 글을 잃지 않게 한다
function notePublicText(rec: IssueRecord, given: PublicText | null | undefined): boolean {
  if (given === undefined || JSON.stringify(given) === JSON.stringify(rec.publicText ?? null)) return false
  if (given) rec.publicText = given
  else delete rec.publicText
  return true
}

function boardIssueText(item?: Record<string, unknown>): IssueText | undefined {
  const title = typeof item?.title === "string" ? item.title.trim() : ""
  return title ? { title } : undefined
}

export type EnsureInput = { item: string | null; featureRepo: string; folder?: string; force?: boolean; board?: boolean; key?: string; text?: IssueText; publicText?: PublicText | null }
type Ctx = { repo: string; data: IssuesData; key: string; label: string; featureRepo: string; board: boolean; lines: string[]; before?: { rec: IssueRecord; closure?: IssuesData["closures"][string] } }

function skip(ctx: Ctx, rec: IssueRecord, reason: Reason, line: string, force: boolean): Outcome {
  const changed = rec.reason?.text !== reason.text
  rec.reason = reason
  // 만들기를 부른 뒤(creating 과 토큰)에는 상태를 남겨 다음 시도가 같은 토큰으로 먼저 찾는다
  if (!rec.issue && !(rec.state === "creating" && rec.token)) rec.state = "skipped"
  save(ctx.repo, ctx.data, ctx.key, rec)
  if (changed || force) ctx.lines.push(line)
  return { ok: false, lines: ctx.lines, issue: rec.issue }
}

const skipLine = (label: string, text: string): string => `ISSUE-SKIP ${label}: ${text}`

// 닫은 기록이 있는 이슈인가. 새 일을 이 이슈로 시작하지 않는다
const isClosed = (data: IssuesData, url: unknown): boolean => data.closures[issueKey(url) ?? ""]?.closed === true
const closedText = (url: string): string => `이슈 ${url} 가 이미 닫혔다. 새 일이면 다른 항목 id 로 올린다`
const boardUnread = (error: string): string => `보드를 읽지 못해 이 이슈를 쓰던 항목이 남아 있는지 확인하지 못했다: ${error}`
const reopenUnknown = (url: string): string => `이슈 ${url} 가 다시 열렸는지 확인하지 못했다`

// 이 기록이 지금 보드에 있는 그 항목(id 가 같은 줄)의 것인가. 띄우기 준비와 틱이 모두 이 답만 쓴다. 따로 판단하면 띄우기가 준 이슈를 틱이 닫는다.
//   yes      이슈를 연결한 그 항목이다. 이슈 칸이 다르면 사람이 바꾼 것이다
//   no       그 항목이 보드에 없다. 같은 id 의 항목이 있어도 새로 올린 것이다
//   unknown  itemCreatedAt 이 없는 옛 기록이거나 만든 시각이 없는 항목이라 구분하지 못한다. 틱은 닫지 않고, 띄우기는 막지 않는다
function ownedBy(rec: IssueRecord, item: Record<string, unknown> | undefined): "yes" | "no" | "unknown" {
  if (!item) return "no"
  const created = String(item.createdAt ?? "")
  if (created && rec.itemCreatedAt !== undefined) return created === rec.itemCreatedAt ? "yes" : "no"
  // 옛 기록이라도 연결하기 전에 만든 항목이면 그 항목이다
  return Date.parse(created) <= Date.parse(rec.linkedAt ?? "") ? "yes" : "unknown"
}

// 이슈 칸에 이 이슈가 있는 항목을 기록의 주인으로 적는다. 닫힌 이슈를 새 항목에 적은 것은 그 항목이 끝낸 이슈가 아니라서 적지 않는다
function keepOwner(data: IssuesData, rec: IssueRecord, item: Record<string, unknown>): void {
  if (isClosed(data, rec.issue) && ownedBy(rec, item) !== "yes") return
  rec.itemCreatedAt = String(item.createdAt ?? "")
  delete rec.refused
}

// 기록이 가리키는 보드 항목. 새로 올린 같은 id 의 항목이 이 이슈를 쓰지 않으면 옛 항목은 없어진 것이다
function itemOfRecord(items: Map<unknown, Record<string, unknown>>, rec: IssueRecord): Record<string, unknown> | undefined {
  const item = items.get(rec.item)
  return item && (issueKey(item.issue) === issueKey(rec.issue) || ownedBy(rec, item) !== "no") ? item : undefined
}

// 옛 항목이 없어진 기록의 열린 이슈를 같은 id 의 새 항목에 연결할 수 있게 준비 상태로 돌린다. 닫은 기록이 있으면 지운다(사람이 다시 열었다).
// 준비 상태인 동안에는 틱이 닫지 않는다. 여기서는 저장하지 않는다. finish 가 이슈를 맡은 뒤에 저장하고, 다른 쪽이 맡아 거절되면 before 에 표시만 더해 저장한다
function reuseRecord(ctx: Ctx, rec: IssueRecord, before: IssueRecord = structuredClone(rec)): void {
  const { closures } = ctx.data
  const key = issueKey(rec.issue)!
  ctx.before = { rec: before, closure: closures[key] }
  if (closures[key]?.closed) delete closures[key]
  Object.assign(rec, { state: "prepared", reason: null, missing: 0, mergedPrs: null, finalPr: null, createdAt: new Date().toISOString() })
  delete rec.orphanNotified
  delete rec.refused
}

// 거절된 기록이 연결을 기다리는 보드 항목. 이슈 칸에 열린 이슈가 있는 항목은 이미 연결된 것이라(인계로 되돌아온 항목 등) adoptLinkedIssue 가 받아들인다
function waitingItem(data: IssuesData, items: Map<unknown, Record<string, unknown>>, rec: IssueRecord): Record<string, unknown> | undefined {
  const item = rec.refused ? items.get(rec.item) : undefined
  return item && (!item.issue || (issueKey(item.issue) === issueKey(rec.issue) && isClosed(data, rec.issue))) ? item : undefined
}

// 이슈에 맡음 댓글과 담당자를 쓰지 못하는 이유. 연결한 뒤에도 저장소와 권한이 바뀔 수 있어 쓰기 전에 매번 본다
function writeProblem(featureRepo: string, url: string, source: IssueRecord["source"], owner: string): { reason: string; failure?: GhFailure["kind"] } | null {
  const slug = repoIdentity(featureRepo)
  if (!slug) return { reason: "origin 이 GitHub 저장소가 아니다" }
  const issue = parseIssueUrl(url)!
  if (issue.repo.toLowerCase() !== slug.toLowerCase()) return { reason: `이슈 저장소(${issue.repo})가 기능 폴더 저장소(${slug})와 다르다` }
  const facts = ghRepoFacts(featureRepo, slug)
  const allowed = source === "task" ? taskRepoAllowed(facts, owner) : repoAllowed(facts, owner)
  if (!allowed.ok) return { reason: facts.failure === "timeout" ? `${allowed.reason}: ${TIMED_OUT}` : allowed.reason, failure: facts.failure }
  try {
    return permissionReader({ cwd: featureRepo, issue })(currentLogin(featureRepo)) ? null : { reason: "이슈를 쓸 권한이 없다" }
  } catch (e) {
    return { reason: `이슈를 쓸 권한을 확인하지 못했다: ${(e as Error).message}`, failure: e instanceof ClaimError ? e.failure : undefined }
  }
}

// 만든 뒤 또는 붙인 뒤의 남은 단계. 맡음, 보드 칸, Project, 요청 연결. 각 단계는 다시 불러도 같은 결과다. checked 는 부른 쪽이 writeProblem 을 이미 보았다는 뜻이다
async function finish(ctx: Ctx, rec: IssueRecord, m: Extract<Machine, { ok: true }>, cfg: IssuesConfig, force: boolean, checked = false): Promise<Outcome> {
  const url = rec.issue!
  const issue = parseIssueUrl(url)!
  const { before } = ctx
  const failed = (text: string, reason: string, failure?: GhFailure["kind"]): Outcome => {
    const kind = failure ? { failure } : {}
    if (!before || boardItem(ctx.repo, rec.item ?? "")) return { ...skip(ctx, rec, { text, reason, kind: "temporary" }, skipLine(ctx.label, text), force), ...kind }
    // 틱이 다시 연결해 볼 항목이 보드에 없다. 준비 상태로 남기면 일이 끝나도 닫지 못하므로 저장하지 않는다
    return { ok: false, lines: [...ctx.lines, skipLine(ctx.label, text)], issue: null, ...kind }
  }
  const problem = checked ? null : writeProblem(ctx.featureRepo, url, rec.source, m.owner)
  if (problem) return failed(problem.reason, problem.reason, problem.failure)
  let claim
  try {
    const cc: ClaimContext = { cwd: ctx.featureRepo, issue, self: m.self, login: currentLogin(ctx.featureRepo) }
    claim = await claimIssue(cc)
  } catch (e) {
    const reason = (e as Error).message
    return failed(`맡음을 확인하지 못했다: ${reason}`, reason, e instanceof ClaimError ? e.failure : undefined)
  }
  if (!claim.ok) {
    const task = rec.source === "task"
    // 거절됐다는 표시와 방금 확인한 저장소만 남겨 틱이 옛 항목이 없어졌다는 이유로 이슈를 닫지 않게 한다
    if (before) {
      if (before.closure) ctx.data.closures[issueKey(url)!] = before.closure
      rec = { ...before.rec, repo: rec.repo, itemCreatedAt: before.rec.itemCreatedAt ?? "", refused: true }
    }
    const line = task ? skipLine(ctx.label, claim.reason) : `CLAIM-REFUSED ${ctx.label} ${claim.reason}`
    return { ...skip(ctx, rec, { text: claim.reason, reason: claim.reason, kind: "temporary" }, line, !task), refused: true }
  }
  const item = ctx.board && rec.item ? boardItem(ctx.repo, rec.item) : undefined
  if (!item) {
    rec.state = "prepared"
    rec.reason = null
    save(ctx.repo, ctx.data, ctx.key, rec)
    return { ok: true, lines: ctx.lines, issue: url }
  }
  if (item.issue && issueKey(item.issue) !== issueKey(url)) {
    return skip(ctx, rec, { text: "보드에 다른 이슈가 연결돼 있다", reason: "", kind: "temporary" }, skipLine(ctx.label, "보드에 다른 이슈가 연결돼 있다"), force)
  }
  const id = String(item.id)
  rec.state = "prepared"
  save(ctx.repo, ctx.data, ctx.key, rec)
  try {
    if (!item.issue) boardSetIssue(ctx.repo, id, url)
    syncClaim(boardPath(ctx.repo), id, { ...item, issue: url }, claim.state)
  } catch (e) {
    return skip(ctx, rec, { text: (e as Error).message, reason: (e as Error).message, kind: "temporary" }, `ISSUE-ERROR ${ctx.label}: ${(e as Error).message}`, force)
  }
  rec.state = "linked"
  delete rec.launchText
  delete rec.publicText
  delete rec.taskRef
  delete rec.detached
  rec.reason = null
  rec.linkedAt ??= new Date().toISOString()
  keepOwner(ctx.data, rec, item)
  rec.lastStatus = typeof item.status === "string" ? item.status : null
  if (rec.project === null || (force && rec.project === "failed")) projectStep(ctx, rec, cfg)
  linkRequest(ctx, rec)
  save(ctx.repo, ctx.data, ctx.key, rec)
  return { ok: true, lines: ctx.lines, issue: url }
}

function projectStep(ctx: Ctx, rec: IssueRecord, cfg: IssuesConfig): void {
  if (!cfg.project) {
    rec.project = "none"
    return
  }
  const failed = addToProject(ctx.featureRepo, cfg.project, rec.issue!)
  const retried = rec.project === "failed"
  rec.project = failed === null ? "added" : "failed"
  if (failed !== null)
    ctx.lines.push(`ISSUE-PROJECT-FAIL ${ctx.label}: ${cfg.project.owner}/${cfg.project.number} 에 넣지 못했다(${failed}). gh 의 project 권한을 고친 뒤 orch board issue ${ctx.label} 로 다시 넣는다`)
  else if (retried) ctx.lines.push(`ISSUE-PROJECT-ADDED ${ctx.label}`)
}

// 요청으로 올린 기능 항목이면 요청 기록에 이슈를 적는다. 실패는 다음 호출이 다시 한다
function linkRequest(ctx: Ctx, rec: IssueRecord): void {
  if (rec.request !== null || !rec.item) return
  try {
    const record = requestOfItem(ctx.repo, rec.item)
    if (!record) return
    linkRequestIssue(ctx.repo, record.number, rec.issue!)
    rec.request = record.number
  } catch (e) {
    ctx.lines.push(`ISSUE-ERROR ${ctx.label}: ${REQUEST_FAIL}: ${(e as Error).message}`)
  }
}

// 기능 항목에 이슈가 없으면 만든다(설계 "이슈를 만드는 때"). force 는 orch board issue 로, 건너뜀 기록과 baseline 을 보지 않는다
export async function ensureIssue(repo: string, input: EnsureInput): Promise<Outcome> {
  const cfg = issuesConfig(input.featureRepo)
  const label = input.item ?? input.key ?? input.folder
  if (!label) return { ok: false, lines: [], issue: null }
  if (!cfg.enabled && !input.force) return { ok: false, lines: [], issue: null }
  return withIssueLock(repo, () => ensureLocked(repo, input, cfg, label))
}

function takeRecord(data: IssuesData, key: string, input: EnsureInput): IssueRecord | undefined {
  if (data.items[key] || !input.item || !input.folder) return data.items[key]
  const from = featureKey(input.featureRepo, input.folder)
  const found = data.items[from]
  // 공개용 글이 있으면 건너뛴 기록도 잇는다. 낱말 검사에 걸린 글을 잃으면 다음 틱이 스펙의 목표로 만든다
  if (!found || (!["creating", "prepared"].includes(found.state) && !found.publicText)) return undefined
  delete data.items[from]
  return { ...found, item: input.item }
}

async function ensureLocked(repo: string, input: EnsureInput, cfg: IssuesConfig, label: string): Promise<Outcome> {
  const data = readIssues(repo)
  const key = input.key ?? input.item ?? featureKey(input.featureRepo, input.folder!)
  const force = input.force === true
  const ctx: Ctx = { repo, data, key, label, featureRepo: input.featureRepo, board: input.board !== false, lines: [] }
  const row = input.item ? boardItem(repo, input.item) : undefined
  if (cfg.scope === "all" && ((ctx.board && !row) || (row && repoKey(featureRepoOf(repo, row)) !== repoKey(input.featureRepo)))) {
    return { ok: false, lines: [], issue: null }
  }
  const found = takeRecord(data, key, input)
  if (typeof row?.issue === "string" && row.issue && issueKey(found?.issue) !== issueKey(row.issue)) {
    return { ok: true, lines: [], issue: row.issue }
  }
  // 새로 올린 항목의 id 에 옛 항목의 이슈가 남아 있다. 틱은 닫힌 이슈만 다시 열렸는지 보고(열린 이슈는 옛 항목이 없어진 것으로 세어 닫는다), 사람이 명령을 부르면 열린 이슈도 연결한다
  if (row && found?.issue && !row.issue && (force || isClosed(data, found.issue)) && ownedBy(found, row) === "no") {
    const issue = parseIssueUrl(found.issue)
    const state = issue && issueState(input.featureRepo, issue.repo, issue.number)
    if (state && !state.ok) {
      const text = `${reopenUnknown(found.issue)}: ${state.reason}`
      return { ...skip(ctx, found, { text, reason: text, kind: "temporary" }, skipLine(label, text), force), issue: null, ...(state.failure ? { failure: state.failure } : {}) }
    }
    const text = closedText(found.issue)
    if (state?.state === "open") reuseRecord(ctx, found)
    else return { ...skip(ctx, found, { text, reason: text, kind: "permanent", retry: "never" }, skipLine(label, text), force), issue: null }
  }
  if (found && found.issue && ["linked", "closed", "handed-off"].includes(found.state)) {
    if (force && found.state === "linked" && found.project === "failed") projectStep(ctx, found, cfg)
    // 요청 기록 쓰기가 앞서 실패했으면 다시 한다
    if (found.state === "linked") linkRequest(ctx, found)
    save(repo, data, key, found)
    return { ok: true, lines: ctx.lines, issue: found.issue }
  }
  const rec = found ?? freshRecord(input.item, input.folder ? { repo: repoKey(input.featureRepo), folder: input.folder } : null)
  let text = cfg.scope === "all" ? (input.text ?? rec.launchText) : undefined
  if (cfg.scope === "all") {
    rec.repo = repoKey(input.featureRepo)
    if (input.text) rec.launchText = input.text
  }
  const rewritten = notePublicText(rec, input.publicText)
  // 아래에서 판단하지 않고 끝나도 나중에 옛 글로 만들지 않는다
  if (rewritten && found) save(repo, data, key, rec)
  if (rec.source === "task" && rec.state === "prepared" && rec.issue) {
    return { ok: false, lines: [], issue: null }
  }
  if (!cfg.enabled)
    return skip(
      ctx,
      rec,
      { text: "설정 issues.enabled 가 꺼져 있다", reason: "", kind: "permanent", retry: "never" },
      skipLine(label, "설정 issues.enabled 가 꺼져 있다. orch config set issues.enabled true --json 로 켠다"),
      force,
    )
  if (cfg.scope === "all" && !rec.issue && issueCreationBlockedByStatus(row?.status)) return { ok: false, lines: [], issue: null }
  if (!force && !rec.issue && (input.item || cfg.scope === "all")) {
    const base = baselineOf(repo, data, input.featureRepo, cfg.scope)
    if (base.line) ctx.lines.push(base.line)
    if (!base.list || (input.item && base.list.includes(input.item))) return { ok: false, lines: ctx.lines, issue: null }
  }
  if (cfg.scope === "all" && !text && row && !row["request-from"] && !row["request-to"] && !requestOfItem(repo, String(row.id))) {
    text = boardIssueText(row)
  }
  if (!text && !input.folder && !rec.issue) return { ok: false, lines: ctx.lines, issue: null }
  const m = machine()
  if (!m.ok) return skip(ctx, rec, { text: m.reason, reason: m.reason, kind: "temporary" }, skipLine(label, m.reason), force)
  // 이미 만든 이슈가 있으면(creating 응답을 받았거나 prepared) 남은 단계만 한다
  if (rec.issue && rec.state === "skipped")
    return skip(
      ctx,
      rec,
      rec.reason ?? { text: "대상이 아닌 이슈다", reason: "", kind: "permanent", retry: "never" },
      skipLine(label, `이슈 ${rec.issue} 는 대상에서 뺐다(${rec.reason?.text ?? "대상이 아닌 이슈"}). 같은 저장소의 이슈를 --attach 로 붙인다`),
      force,
    )
  if (rec.issue) return finish(ctx, rec, m, cfg, force)
  const permanent = rec.state === "skipped" && rec.reason?.kind === "permanent" && !force
  if (permanent && rec.reason?.retry === "never") return { ok: false, lines: ctx.lines, issue: null }
  const words = readPrivateWords()
  if (permanent && rec.reason?.retry === "words" && !hasWordList()) return { ok: false, lines: ctx.lines, issue: null }
  const slug = repoIdentity(input.featureRepo)
  if (!slug) return skip(ctx, rec, { text: "origin 이 GitHub 저장소가 아니다", reason: "", kind: "permanent", retry: "never" }, skipLine(label, "origin 이 GitHub 저장소가 아니다"), force)
  const facts = ghRepoFacts(input.featureRepo, slug)
  const allowed = repoAllowed(facts, m.owner)
  if (!allowed.ok) return skip(ctx, rec, { ...allowed, text: allowed.reason, retry: "never" }, skipLine(label, allowed.reason), force)
  if (!hasWordList())
    return skip(
      ctx,
      rec,
      { text: "비공개 낱말 목록이 없다", reason: "", kind: "permanent", retry: "words" },
      skipLine(label, "비공개 낱말 목록이 없다. ~/.config/orch/private-words.txt 를 채운 뒤 orch board issue 로 만든다"),
      force,
    )
  if (!facts.defaultBranch) return skip(ctx, rec, { text: "기본 브랜치를 읽지 못했다", reason: "", kind: "temporary" }, skipLine(label, "기본 브랜치를 읽지 못했다"), force)
  const spec = input.folder ? readSpec(input.featureRepo, slug, facts.defaultBranch, input.folder) : { status: "missing" as const }
  if (!text && spec.status === "missing") {
    // 스펙이 머지된 뒤의 틱이 이 글로 만든다
    if (rewritten) save(repo, data, key, rec)
    if (force) ctx.lines.push(skipLine(label, `스펙이 기본 브랜치(${facts.defaultBranch})에 없다. 스펙 PR 이 머지된 뒤 만든다`))
    return { ok: false, lines: ctx.lines, issue: null }
  }
  // 제목만 정해졌고 공개용 글이 없으면, 읽지 못한 목표가 빠진 이슈를 만들지 않고 다음 틱에 다시 읽는다
  if (spec.status === "error" && (!text || !rec.publicText?.summary)) return skip(ctx, rec, { text: spec.reason, reason: spec.reason, kind: "temporary" }, skipLine(label, spec.reason), force)
  if (!text && spec.status === "ok" && permanent && rec.reason?.retry === "spec" && rec.specSha === spec.sha && !rewritten) return { ok: false, lines: ctx.lines, issue: null }
  if (spec.status === "ok") rec.specSha = spec.sha
  const title = text?.title ?? (spec.status === "ok" ? specTitle(spec.text) : null)
  const goal = spec.status === "ok" ? specGoal(spec.text) : null
  if (!title || (!text && !goal && !rec.publicText?.summary))
    return skip(ctx, rec, { text: "스펙에 제목이나 목표 절이 없다", reason: "", kind: "permanent", retry: "spec" }, skipLine(label, "스펙에 제목이나 목표 절이 없다"), force)
  const token = rec.state === "creating" && rec.token ? rec.token : randomUUID().slice(0, 12)
  const link = spec.status === "ok" && input.folder ? specUrl(slug, facts.defaultBranch, input.folder) : ""
  const body = composeBody(input.featureRepo, facts.defaultBranch, rec, goal, link, token)
  // 응답을 놓친 재시도에서도 이미 만든 이슈의 스펙 링크를 나중에 확인한다.
  if (text && (!link || rec.token)) rec.pendingSpecLink = true
  const leaks = textFindings(title, words, "제목").length > 0
  const bodyLines = textFindings(body, words, "본문").map((f) => Number(/(\d+)번째/.exec(f.where)?.[1]))
  if (leaks || bodyLines.length > 0) {
    const where = leakText(leaks, bodyLines)
    return skip(ctx, rec, { text: `비공개 낱말: ${where}`, reason: "", kind: "permanent", retry: "spec" }, `ISSUE-LEAK ${label}: ${where}`, force)
  }
  let login: string
  try {
    login = currentLogin(input.featureRepo)
  } catch (e) {
    return skip(ctx, rec, { text: (e as Error).message, reason: "", kind: "temporary" }, skipLine(label, (e as Error).message), force)
  }
  // 응답을 놓친 앞 시도가 있으면 토큰으로 먼저 찾는다
  if (rec.state === "creating" && rec.token) {
    const existing = findByToken(input.featureRepo, slug, login, rec.createdAt, rec.token)
    if (existing === "error") return skip(ctx, rec, { text: "앞서 만든 이슈를 찾지 못했다", reason: "", kind: "temporary" }, skipLine(label, "앞서 만든 이슈를 찾지 못했다. 다음에 다시 찾는다"), force)
    if (existing) {
      rec.issue = existing
      rec.state = "prepared"
      save(repo, data, key, rec)
      ctx.lines.push(`ISSUE-CREATED ${label} ${existing}`)
      return finish(ctx, rec, m, cfg, force)
    }
  }
  rec.state = "creating"
  rec.token = token
  rec.reason = null
  save(repo, data, key, rec)
  const created = createIssue(input.featureRepo, slug, title, body)
  if (!created.ok) {
    rec.reason = { text: created.reason, reason: created.reason, kind: "temporary" }
    save(repo, data, key, rec)
    ctx.lines.push(skipLine(label, created.reason))
    return { ok: false, lines: ctx.lines, issue: null }
  }
  rec.issue = created.url
  rec.state = "prepared"
  save(repo, data, key, rec)
  ctx.lines.push(`ISSUE-CREATED ${label} ${created.url}`)
  return finish(ctx, rec, m, cfg, force)
}

// 사용자가 채운 비공개 낱말 목록이 있는가. 머신 정책의 장치 이름은 검사에는 쓰지만 목록을 대신하지 않는다
function hasWordList(): boolean {
  return readListedWords().length > 0
}

// 분배용 진입점(docs/features/orch/instance-distribution/design.md 「이슈 자동 만들기」). 상주 루프가 기능을 다른 인스턴스로 넘기기 전에 부른다.
// ensureIssue 와 다른 점: issues.enabled 와 켜기 전 항목(baseline)을 보지 않고, 제목은 보드 항목 제목이며, 스펙이나 목표 절이 없으면 제목만으로 만든다.
// 공개 저장소이거나 소유자 저장소인지, 비공개 낱말 검사, 맡음 댓글, 보드 issue 칸, 이슈 기록은 같다. 이미 이슈가 있는 항목은 맡음과 연결만 맞춘다.
// 건너뜀 이유는 기록에 남기지 않는다. 같은 이유를 다시 알리지 않는 일은 부르는 쪽(lib/distribution/distribute.ts)이 대기 항목의 distributeNote 로 한다
// given 은 함께 넘길 지시서의 공개용 칸이다(directivePublicText)
export async function ensureIssueForDistribution(repo: string, itemId: string, given?: PublicText | null): Promise<Outcome> {
  return withIssueLock(repo, () => distributionLocked(repo, itemId, given))
}

async function distributionLocked(repo: string, itemId: string, given?: PublicText | null): Promise<Outcome> {
  const fail = (line: string): Outcome => ({ ok: false, lines: [line], issue: null })
  const item = boardItem(repo, itemId)
  if (!item) return fail(skipLine(itemId, "보드에 항목이 없다"))
  const data = readIssues(repo)
  const featureRepo = featureRepoOf(repo, item)
  const folder = typeof item.feature === "string" ? item.feature.replace(/\/+$/, "") : ""
  const cfg = issuesConfig(featureRepo)
  const ctx: Ctx = { repo, data, key: itemId, label: itemId, featureRepo, board: true, lines: [] }
  const m = machine()
  if (!m.ok) return fail(skipLine(itemId, m.reason))
  const found = takeRecord(data, itemId, { item: itemId, featureRepo, folder })
  const boardIssue = typeof item.issue === "string" && item.issue ? item.issue : null
  if (found?.issue && isClosed(data, found.issue)) return fail(skipLine(itemId, `이슈 ${found.issue} 가 이미 닫혔다`))
  // 사람이 비운 이슈 칸을 되돌리지 않는다. 그 이슈로 넘길지는 사람이 칸에 다시 적어 정한다
  if (!boardIssue && found?.issue && found.state === "linked") return fail(skipLine(itemId, `연결했던 이슈 ${found.issue} 가 보드의 이슈 칸에 없다. 넘길 이슈를 이슈 칸에 적은 뒤 다시 넘긴다`))
  // 이미 이슈가 있으면 맡음, 보드 칸, 기록만 맞춘다
  const known = boardIssue ?? found?.issue ?? null
  // 첫 틱 전에는 업무 참조가 기록에 없으므로 보드의 업무 칸도 본다
  if (!boardIssue && (found?.source === "task" || found?.taskRef || (!known && hasTaskWork(featureRepo, item, found)))) {
    const linked = await attachFromTask(repo, { item: itemId, featureRepo, folder: folder || undefined })
    if (linked && (linked.ok || linked.lines.length)) return linked
    // 앞서 알린 이유로 또 붙이지 못하면 줄이 없다. 부르는 쪽이 거절한 이유를 알 수 있게 기록의 이유를 붙인다
    const reason = readIssues(repo).items[itemId]?.reason?.text
    return fail(skipLine(itemId, `업무의 이슈 연결을 먼저 확인한다${reason ? `(${reason})` : ""}`))
  }
  if (known) {
    const target = parseIssueUrl(known)
    if (!target) return fail(skipLine(itemId, `이슈 주소가 틀렸다: ${known}`))
    const problem = writeProblem(featureRepo, known, found?.source, m.owner)
    if (problem) return fail(skipLine(itemId, problem.reason))
    const rec: IssueRecord = { ...(found ?? freshRecord(itemId, folder ? { repo: repoKey(featureRepo), folder } : null)), issue: known }
    if (rec.state === "creating" || rec.state === "skipped") rec.state = "prepared"
    return finish(ctx, rec, m, cfg, true, true)
  }
  if (cfg.enabled && cfg.scope === "all") {
    return ensureLocked(repo, { item: itemId, featureRepo, folder: folder || undefined, force: true, publicText: given }, cfg, itemId)
  }
  const title = typeof item.title === "string" ? item.title.trim() : ""
  if (!title) return fail(skipLine(itemId, "보드 항목에 제목이 없다"))
  const slug = repoIdentity(featureRepo)
  if (!slug) return fail(skipLine(itemId, "origin 이 GitHub 저장소가 아니다"))
  const facts = ghRepoFacts(featureRepo, slug)
  const allowed = repoAllowed(facts, m.owner)
  if (!allowed.ok) return fail(skipLine(itemId, allowed.reason))
  const words = readPrivateWords()
  if (!hasWordList()) return fail(skipLine(itemId, "비공개 낱말 목록이 없다. ~/.config/orch/private-words.txt 를 채운 뒤 다시 넘긴다"))
  const rec = found ?? freshRecord(itemId, folder ? { repo: repoKey(featureRepo), folder } : null)
  const token = rec.state === "creating" && rec.token ? rec.token : randomUUID().slice(0, 12)
  // 공개용 칸이나 스펙의 목표 절이 있으면 이슈 추적과 같은 본문, 없으면 제목만이다
  // 아래에서 만들지 못하고 끝나도 다음 틱이 앞 글로 만들지 않게 먼저 적는다
  if (notePublicText(rec, given) && found) save(repo, data, itemId, rec)
  let goal: string | null = null
  let link = ""
  if (folder && facts.defaultBranch) {
    const spec = readSpec(featureRepo, slug, facts.defaultBranch, folder)
    if (spec.status === "error") return fail(skipLine(itemId, spec.reason))
    if (spec.status === "ok") {
      rec.specSha = spec.sha
      goal = specGoal(spec.text)
      if (goal || rec.publicText) link = specUrl(slug, facts.defaultBranch, folder)
    }
  }
  const body = composeBody(featureRepo, facts.defaultBranch, rec, goal, link, token)
  const leaks = textFindings(title, words, "제목").length > 0
  const bodyLines = textFindings(body, words, "본문").map((f) => Number(/(\d+)번째/.exec(f.where)?.[1]))
  if (leaks || bodyLines.length > 0) return fail(`ISSUE-LEAK ${itemId}: ${leakText(leaks, bodyLines)}`)
  let login: string
  try {
    login = currentLogin(featureRepo)
  } catch (e) {
    return fail(skipLine(itemId, (e as Error).message))
  }
  // 응답을 놓친 앞 시도가 있으면 토큰으로 먼저 찾는다
  if (rec.state === "creating" && rec.token) {
    const existing = findByToken(featureRepo, slug, login, rec.createdAt, rec.token)
    if (existing === "error") return fail(skipLine(itemId, "앞서 만든 이슈를 찾지 못했다. 다음에 다시 찾는다"))
    if (existing) {
      rec.issue = existing
      rec.state = "prepared"
      save(repo, data, itemId, rec)
      ctx.lines.push(`ISSUE-CREATED ${itemId} ${existing}`)
      return finish(ctx, rec, m, cfg, true)
    }
  }
  rec.state = "creating"
  rec.token = token
  rec.reason = null
  save(repo, data, itemId, rec)
  const created = createIssue(featureRepo, slug, title, body)
  if (!created.ok) return fail(skipLine(itemId, created.reason))
  rec.issue = created.url
  rec.state = "prepared"
  save(repo, data, itemId, rec)
  ctx.lines.push(`ISSUE-CREATED ${itemId} ${created.url}`)
  return finish(ctx, rec, m, cfg, true)
}

export type AttachInput = { item: string | null; featureRepo: string; ref: string; board?: boolean; key?: string; folder?: string; source?: "task"; taskRef?: string[] }

// 이미 있는 이슈를 붙인다(설계 "이미 있는 이슈 붙이기"). issues.enabled 는 보지 않는다
export async function attachIssue(repo: string, input: AttachInput): Promise<Outcome> {
  return withIssueLock(repo, () => attachLocked(repo, input))
}

async function attachLocked(repo: string, input: AttachInput): Promise<Outcome> {
  const data = readIssues(repo)
  const key = input.key ?? input.item ?? featureKey(input.featureRepo, input.folder ?? "")
  const label = input.item ?? key
  const ctx: Ctx = { repo, data, key, label, featureRepo: input.featureRepo, board: input.board !== false, lines: [] }
  const refuse = (reason: string, failure?: GhFailure["kind"]): Outcome => ({ ok: false, lines: [`ISSUE-ATTACH-REFUSED ${label}: ${reason}`], issue: null, ...(failure ? { failure } : {}) })
  const cfg = issuesConfig(input.featureRepo)
  if (input.source === "task" && !cfg.linkFromTask) return refuse("설정 issues.link_from_task 가 꺼져 있다")
  const m = machine()
  if (!m.ok) return refuse(m.reason)
  const slug = repoIdentity(input.featureRepo)
  if (!slug) return refuse("origin 이 GitHub 저장소가 아니다")
  const target = issueRef(input.ref, slug)
  if (!target) return refuse(`이슈 번호나 주소를 읽지 못했다: ${input.ref}`)
  const problem = writeProblem(input.featureRepo, target.url, input.source, m.owner)
  if (problem) return refuse(problem.reason, problem.failure)
  if (ctx.board && input.item) {
    const item = boardItem(repo, input.item)
    if (!item) return refuse(`보드에 항목이 없다: ${input.item}`)
    if (typeof item.issue === "string" && item.issue && item.issue.toLowerCase() !== target.url.toLowerCase()) return refuse(`이미 다른 이슈(${item.issue})가 적힌 항목이다`)
  }
  const state = issueState(input.featureRepo, slug, target.number)
  if (!state.ok) return refuse(state.reason, state.failure)
  if (state.state !== "open") return refuse(`이슈 ${target.url} 가 닫혀 있다`)
  const old = takeRecord(data, key, { item: input.item, featureRepo: input.featureRepo, folder: input.folder ?? "" })
  const overridesPendingTask = !input.source && old?.source === "task" && !old.linkedAt
  if (old?.issue && issueKey(old.issue) !== issueKey(target.url) && old.state !== "skipped" && !overridesPendingTask) return refuse(`이미 다른 이슈(${old.issue})를 기록한 항목이다`)
  const board = input.item && old?.linkedAt ? readBoardItems(repo, false) : null
  if (board && !board.ok && old!.state !== "prepared") return refuse(boardUnread(board.error))
  const before = structuredClone(old)
  const rec = old ?? freshRecord(input.item, input.folder ? { repo: repoKey(input.featureRepo), folder: input.folder } : null)
  if (!rec.pendingSpecLink || issueKey(rec.issue) !== issueKey(target.url)) {
    delete rec.pendingSpecLink
    rec.token = null
  }
  rec.issue = target.url
  rec.repo = repoKey(input.featureRepo)
  // 떼어 낸 표시가 남으면 연결하기 전에 이 이슈를 함께 쓰던 다른 항목이 끝날 때 닫는다
  delete rec.detached
  // 연결했던 항목이 없어졌으면 새 항목의 기록으로 돌린다. 옛 출처가 task 로 남으면 `이슈:` 줄로 붙인 이슈를 보드에 연결하지 못한다
  const row = board?.ok ? board.items.find((item) => item.id === input.item) : undefined
  const gone = board?.ok === true && ownedBy(rec, row) === "no"
  rec.source = rec.linkedAt && (!gone || input.source) ? (rec.source ?? "explicit") : (input.source ?? "explicit")
  if (gone && rec.state !== "prepared") reuseRecord(ctx, rec, before)
  // 사람이 다시 연 이슈다. 닫은 기록이 남으면 이 항목이 끝나도 닫지 않는다
  else if (isClosed(data, target.url)) delete data.closures[issueKey(target.url)!]
  if (input.taskRef) rec.taskRef = input.taskRef
  if (rec.source === "explicit") delete rec.taskRef
  rec.state = "prepared"
  const result = await finish(ctx, rec, m, cfg, input.source !== "task", true)
  if (result.ok) result.lines.unshift(`ISSUE-ATTACHED ${label} ${target.url}`)
  return result
}

function hasTaskWork(featureRepo: string, item: Record<string, unknown> | undefined, old: IssueRecord | undefined, refs?: string[]): boolean {
  if (old?.taskRef || (old?.source === "task" && old.state === "prepared")) return true
  return taskIssueRef(item?.task, refs ?? [], "") !== null && issuesConfig(featureRepo).linkFromTask
}

// null 은 업무 참조가 없어서 기존 생성 경로를 계속 쓸 수 있다는 뜻이다.
async function attachFromTask(repo: string, input: Omit<AttachInput, "ref">, refs?: string[]): Promise<Outcome | null> {
  const data = readIssues(repo)
  const key = input.key ?? input.item!
  const old = data.items[key]
  const board = input.item ? readBoardItems(repo) : null
  const item = board?.ok ? board.items.find((row) => row.id === input.item) : undefined
  // 연결했던 항목이 없어졌으면 새 항목에 다시 붙인다
  if (item?.issue || (old?.issue && old.state === "linked" && ownedBy(old, item) !== "no")) return null
  const taskRef = refs ?? old?.taskRef ?? []
  const featureRepo = item ? featureRepoOf(repo, item) : input.featureRepo
  const cfg = issuesConfig(featureRepo)
  if (!cfg.linkFromTask) {
    // 꺼진 동안에는 이미 남긴 업무 연결 준비도 생성으로 바꾸지 않는다.
    return old?.source === "task" || old?.taskRef ? { ok: false, lines: [], issue: null } : null
  }
  if (!taskIssueRef(item?.task, taskRef, "")) {
    if (old?.taskRef) {
      delete old.taskRef
      save(repo, data, key, old)
    }
    return old?.source === "task" && old.issue ? { ok: false, lines: [], issue: null } : null
  }
  const slug = repoIdentity(featureRepo)
  const candidate = taskIssueRef(item?.task, taskRef, slug ?? "")!
  const previous = old?.reason?.text
  // 항목이 보드에 없는 연결된 기록은 맡은 뒤에만 저장한다(finish). 업무 참조가 다른 이슈를 가리키면 이 이슈를 맡는 일이 아니라서 전처럼 이유를 남긴다
  const linked = !item && ["linked", "handed-off"].includes(old?.state ?? "") ? parseIssueUrl(old?.issue) : null
  const other = linked && slug?.toLowerCase() === linked.repo.toLowerCase() && candidate.target?.number !== linked.number
  const keep = linked !== null && !other
  if (!keep) hold(old ?? freshRecord(input.item, input.folder ? { repo: repoKey(featureRepo), folder: input.folder } : null), data)
  const reason = board && !board.ok ? "보드 업무 칸을 확인하지 못했다" : slug ? candidate.reason : "origin 이 GitHub 저장소가 아니다"
  if (!reason && candidate.target) {
    const outcome = await attachLocked(repo, { ...input, featureRepo, key, ref: candidate.target.url, source: "task", taskRef })
    if (outcome.ok) return outcome
    if (keep && !outcome.refused) return { ...outcome, stopped: true }
    const line = outcome.lines[0]?.replace(/^(?:ISSUE-(?:ATTACH-REFUSED|SKIP|ERROR) .*?: |CLAIM-REFUSED \S+ )/, "")
    if (!line) return { ok: false, lines: [], issue: null }
    return taskHold(line)
  }
  if (keep) return { ok: false, lines: [skipLine(input.item ?? key, reason!)], issue: null, stopped: true }
  return taskHold(reason ?? "업무의 이슈 번호나 주소를 읽지 못했다")

  function hold(record: IssueRecord, into: IssuesData): void {
    record.repo = repoKey(featureRepo)
    record.taskRef = taskRef
    save(repo, into, key, record)
  }
  function taskHold(reason: string): Outcome {
    const fresh = readIssues(repo)
    const record = fresh.items[key]
    record.reason = { text: reason, reason, kind: "temporary" }
    if (!record.issue) record.state = "skipped"
    hold(record, fresh)
    return { ok: false, lines: previous === reason ? [] : [skipLine(input.item ?? key, reason)], issue: null }
  }
}

// ---- 띄우기 ----

// item 은 준비가 정한 보드 항목 id 다(지시서의 id 나 같은 기능 폴더로 찾은 항목). 띄우기가 시작 전 맡음 검사에 쓴다
export type Prepared = { ok: boolean; lines: string[]; issue: string | null; key: string | null; item?: string | null; failure?: Outcome["failure"] }

export type LaunchInput = {
  item: string | null
  featureRepo: string
  folder: string | null
  ref: string | null
  taskRef?: string[]
  specFile?: string
  text?: IssueText
  publicText?: PublicText | null
  noBoard?: boolean
  review?: boolean
}

// 띄우는 지시서에서 이슈 준비의 입력을 읽는다. 기능 폴더는 확인한 스펙으로 시작하는 루프(`루프를 쓴다(스펙: <경로>)`)일 때만 있다
export function launchIssueInput(repo: string, text: string, specFile?: string): LaunchInput {
  const featureRepo = mainCheckout(repo)
  const taskRef = specTaskRefs(text)
  return {
    item: specItemId(repo, text),
    featureRepo,
    folder: featureFolderOf(text, featureRepo),
    ref: specIssueLine(text),
    ...(taskRef.length ? { taskRef } : {}),
    specFile,
    text: directiveIssueText(text),
    publicText: directivePublicText(text),
    noBoard: !!boardNoneOf(text),
    ...(reviewPrOfSpec(text) !== null ? { review: true } : {}),
  }
}

// 지시서가 항목 id 를 정하지 않았으면 같은 기능 폴더의 열린 항목으로 본다. 설정을 켜기 전부터 있던 항목을 새 항목으로 보지 않게 하고, 이슈가 있으면 그 이슈를 다시 쓴다
function launchItem(repo: string, input: LaunchInput): Record<string, unknown> | undefined {
  if (input.item) return boardItem(repo, input.item)
  if (!input.folder) return undefined
  const read = readBoardItems(repo)
  const folder = input.folder.replace(/\/+$/, "")
  const key = repoKey(input.featureRepo)
  return read.ok ? read.items.find((row) => typeof row.id === "string" && !issueCreationBlockedByStatus(row.status) && row.feature === folder && repoKey(featureRepoOf(repo, row)) === key) : undefined
}

// 이 지시서를 띄우면 새 이슈를 만들 수 있는가. `orch spec lint` 가 공개용 칸을 보기 전에 묻는다. 설정과 보드만 읽고 GitHub 를 부르지 않아,
// 저장소의 공개 여부와 켜기 전 항목(baseline)처럼 만들기 직전에 정해지는 조건은 보지 않는다
export function launchMayCreateIssue(repo: string, text: string, specFile: string): boolean {
  const input = launchIssueInput(repo, text, specFile)
  const item = launchItem(repo, input)
  const cfg = issuesConfig(item ? featureRepoOf(repo, item) : input.featureRepo)
  if (!cfg.enabled || input.ref || input.review || item?.issue || issueCreationBlockedByStatus(item?.status)) return false
  if (cfg.linkFromTask && taskIssueRef(item?.task, input.taskRef ?? [], "")) return false
  return cfg.scope === "all" ? !input.noBoard : input.folder !== null
}

// 이슈 기록이 있는 항목 id 로 시작할 때 worker 에게 줄 이슈를 정한다. 이슈 잠금 안에서 부른다. null 이면 이 기록과 상관없이 준비를 이어 간다.
// 주는 이슈는 이슈 칸에 이미 있거나, key 를 함께 주어 시작한 뒤 연결까지 끝낼 이슈다. 틱은 두 경우 모두 옛 항목이 없어졌다고 닫지 않는다
async function startRecorded(repo: string, input: LaunchInput, id: string): Promise<Prepared | null> {
  const data = readIssues(repo)
  const rec = data.items[id]
  if (!rec?.issue || !["prepared", "linked", "handed-off"].includes(rec.state)) return null
  const url = rec.issue
  const board = readBoardItems(repo, false)
  const item = board.ok ? board.items.find((row) => row.id === id) : undefined
  // 이 기록의 이슈가 아니라 사람이 이슈 칸에 새로 적은 이슈로 시작한다
  if (item?.issue && issueKey(item.issue) !== issueKey(url)) return null
  // 준비 상태는 아직 연결하지 못한 기록이다. 만든 뒤 시작하지 못했다
  const prepared = rec.state === "prepared"
  if (prepared && rec.source === "task" && !item?.issue) return null
  const give = (issue: string | null, lines: string[] = [], key: string | null = null): Prepared => ({ ok: true, lines, issue, key, item: id })
  const refuse = (lines: string[], failure?: Outcome["failure"]): Prepared => ({ ok: false, lines, issue: null, key: null, item: id, ...(failure ? { failure } : {}) })
  const closed = isClosed(data, url)
  const stop = (lines: string[], failure?: Outcome["failure"]): Prepared =>
    refuse([...lines, `CLAIM-REFUSED ${id} 이슈 ${url} 를 다시 맡을 수 있는지 확인하지 못해 시작하지 않는다. 이유를 푼 뒤 다시 띄운다`], failure)
  const owned = board.ok ? ownedBy(rec, item) : "unknown"
  if (item?.issue && (input.review || (!closed && !prepared))) return give(url)
  // `리뷰 PR:` 줄이 있는 지시서는 이미 한 일을 보는 것이라 새 일이 아니다. 없어진 항목의 이슈를 새 항목에 잇지 않고 시작한다
  if (input.review && rec.linkedAt && owned === "no") return give(null)
  if (!prepared) {
    if (!item?.issue && (rec.detached || (item && owned !== "no")))
      return give(null, [skipLine(id, `연결했던 이슈 ${url} 가 보드의 이슈 칸에 없어 worker 에게 주지 않는다. 그 이슈로 할 일이면 이슈 칸에 적은 뒤 다시 띄운다`)])
    if (closed && owned === "yes") return give(url)
    if (closed && owned === "unknown") return give(url, [`ISSUE-REUSED ${id}: 이슈 ${url} 가 이미 닫혔다. 그 이슈로 끝낸 항목인지 구분하지 못해 그대로 시작한다. 새 일이면 다른 항목 id 로 올린다`])
  }
  if (!prepared && !board.ok) return stop([skipLine(id, boardUnread(board.error))])
  const issue = parseIssueUrl(url)
  // 보드에 항목이 없으면 부른 쪽은 기능 저장소를 모른다. 이슈를 연결할 때 적은 저장소를 쓴다
  const recorded = featureRepoOfRecord(repo, rec)
  if (existsSync(recorded)) {
    if (!item) input = { ...input, featureRepo: recorded }
  } else if (issue && repoIdentity(input.featureRepo)?.toLowerCase() === issue.repo.toLowerCase()) {
    // 체크아웃을 옮겼다. 이슈를 맡은 뒤 새 경로가 저장된다
    rec.repo = repoKey(input.featureRepo)
    if (rec.feature) rec.feature.repo = rec.repo
  } else if (!prepared && !item) return stop([skipLine(id, `기록한 기능 저장소 ${recorded} 가 없다. 저장소를 옮겼으면 feature-repo 칸에 새 경로를 적은 항목 ${id} 를 보드에 올리고 다시 띄운다`)])
  if (!prepared || !input.review) {
    const state = issue && issueState(input.featureRepo, issue.repo, issue.number)
    // 띄우기는 ISSUE- 줄과 failure 로 다시 시도할 실패인지 판단한다
    if (state && !state.ok)
      return refuse([`ISSUE-ERROR ${id}: ${reopenUnknown(url)}: ${state.reason}`, `CLAIM-REFUSED ${id} 이슈 ${url} 의 상태를 조회하지 못해 시작하지 않는다. 다시 띄운다`], state.failure)
    if (state?.state !== "open") return refuse([`CLAIM-REFUSED ${id} ${closedText(url)}`])
  }
  const ctx: Ctx = { repo, data, key: id, label: id, featureRepo: input.featureRepo, board: !!item?.issue, lines: [] }
  const m = machine()
  if (!prepared) {
    if (rec.source === "task" && !item?.issue) {
      // 업무 참조로 이은 이슈는 그 출처와 설정을 지키도록 업무 연결로 다시 붙인다. 이슈 칸에 이미 적혀 있으면 붙일 것이 없어 아래에서 연결한다
      const task = await attachFromTask(repo, { item: id, featureRepo: input.featureRepo, board: false, key: id, folder: input.folder ?? undefined }, input.taskRef ?? (item?.task ? [] : [url]))
      if (task?.stopped) return stop(task.lines, task.failure)
      return task ? { ...task, ok: true, key: id, item: id } : give(null)
    }
    if (!m.ok && !item) return stop([skipLine(id, m.reason)])
    reuseRecord(ctx, rec)
  }
  if (!m.ok) {
    save(repo, data, id, rec)
    return give(url, [skipLine(id, m.reason)], id)
  }
  const { ok, lines, failure, refused } = await finish(ctx, rec, m, issuesConfig(input.featureRepo), false)
  // 업무 이슈가 이슈 칸에 있으면 띄우기의 시작 전 맡음 확인이 거절한다
  if (refused && rec.source !== "task") return input.review ? give(null) : refuse(lines)
  return ok || prepared || item ? give(url, lines, id) : stop(lines, failure)
}

// worker 시작 전. 지시서 머리의 이슈 줄이 있으면 붙이고, 없으면 만든다. 보드에는 적지 않는다(설계 "띄우기의 순서")
export async function prepareIssue(repo: string, input: LaunchInput): Promise<Prepared> {
  const item = launchItem(repo, input)
  if (typeof item?.id === "string") input = { ...input, item: item.id }
  if (item) input = { ...input, featureRepo: featureRepoOf(repo, item) }
  const cfg = issuesConfig(input.featureRepo)
  const all = cfg.enabled && cfg.scope === "all" && !input.noBoard && existsMoved(boardPath(repo))
  const key =
    input.item ??
    ((input.taskRef?.length || (all && !input.ref)) && input.specFile
      ? JSON.stringify(["spec", repoKey(input.featureRepo), fileKey(input.specFile)])
      : input.folder
        ? featureKey(input.featureRepo, input.folder)
        : `issue:${repoKey(input.featureRepo)}#${input.ref}`)
  if (input.item && typeof item?.issue === "string" && item.issue) {
    // 지시서가 다른 이슈를 적었으면 기존 연결을 바꾸지 않고 시작을 거절한다
    const slug = input.ref ? repoIdentity(input.featureRepo) : null
    const wanted = input.ref && slug ? issueRef(input.ref, slug) : null
    if (input.ref && wanted?.url.toLowerCase() !== item.issue.toLowerCase()) {
      return {
        ok: false,
        lines: [`ISSUE-ATTACH-REFUSED ${input.item}: 항목에 이미 다른 이슈(${item.issue})가 연결돼 있어 지시서의 이슈(${input.ref})를 붙이지 않는다`],
        issue: null,
        key: null,
        item: input.item,
      }
    }
  }
  const known = readIssues(repo).items[key]
  if (input.item && known?.issue && (item?.issue || !input.ref)) {
    const id = input.item
    const started = await withIssueLock(repo, () => startRecorded(repo, input, id))
    if (started) return started
  }
  if (typeof item?.issue === "string" && item.issue) return { ok: true, lines: [], issue: item.issue, key: null, item: input.item }
  if (input.ref) {
    const done = await attachIssue(repo, { item: input.item, featureRepo: input.featureRepo, ref: input.ref, board: false, key, folder: input.folder ?? undefined })
    return { ...done, key, item: input.item }
  }
  if (hasTaskWork(input.featureRepo, item, known, input.taskRef)) {
    const task = await withIssueLock(repo, () =>
      attachFromTask(
        repo,
        {
          item: input.item,
          featureRepo: input.featureRepo,
          board: false,
          key,
          folder: input.folder ?? undefined,
        },
        input.taskRef,
      ),
    )
    if (task) return { ...task, ok: true, key, item: input.item }
  }
  if (cfg.scope === "all" && !all) return { ok: true, lines: [], issue: null, key: null, item: input.item }
  if (!input.folder && (!all || !input.text || (!input.item && !input.specFile))) {
    return { ok: true, lines: [], issue: null, key: null, item: input.item }
  }
  const done = await ensureIssue(repo, {
    item: input.item,
    featureRepo: input.featureRepo,
    folder: input.folder ?? undefined,
    board: false,
    key,
    text: all ? input.text : undefined,
    publicText: input.publicText,
  })
  // 자동 만들기의 실패와 건너뜀은 띄우기를 막지 않는다. 맡음 거절만 막는다
  const refused = done.lines.some((line) => line.startsWith("CLAIM-REFUSED "))
  return { ok: !refused, lines: done.lines, issue: done.issue, key, item: input.item }
}

// worker 시작과 보드 연결 뒤. prepared 기록을 항목 id 로 옮기고 보드 칸을 적는다
export async function linkPreparedIssue(repo: string, item: string, key: string | null): Promise<string[]> {
  if (!key) return []
  return withIssueLock(repo, async () => {
    const data = readIssues(repo)
    const rec = data.items[key]
    if (!rec || (rec.state !== "prepared" && !rec.taskRef && !rec.launchText)) return []
    if (key !== item) {
      if (data.items[item] && (data.items[item].issue || data.items[item].token) && issueKey(data.items[item].issue) !== issueKey(rec.issue))
        return [`ISSUE-ERROR ${item}: 이미 다른 이슈를 기록한 항목이라 ${rec.issue} 를 연결하지 않았다`]
      delete data.items[key]
    }
    rec.item = item
    const featureRepo = rec.repo ?? rec.feature?.repo ?? mainCheckout(repo)
    if (rec.taskRef || rec.source === "task") {
      save(repo, data, item, rec)
      return (await attachFromTask(repo, { item, featureRepo, folder: rec.feature?.folder }))?.lines ?? []
    }
    if (!rec.issue) {
      save(repo, data, item, rec)
      return []
    }
    const m = machine()
    const ctx: Ctx = { repo, data, key: item, label: item, featureRepo, board: true, lines: [] }
    if (!m.ok) {
      save(repo, data, item, rec)
      return [skipLine(item, m.reason)]
    }
    return (await finish(ctx, rec, m, issuesConfig(featureRepo), false)).lines
  })
}

// 직접 올린 항목은 보드를 쓰기 전에 기존 항목을 읽어야 첫 항목도 대상으로 남는다.
export async function noteBeforeBoardCreate(repo: string, id: string): Promise<boolean> {
  const featureRepo = mainCheckout(repo)
  const cfg = issuesConfig(featureRepo)
  if (!cfg.enabled || cfg.scope !== "all") return false
  return withIssueLock(repo, () => {
    const read = readBoardItems(repo)
    if (!read.ok || read.items.some((row) => row.id === id)) return false
    return baselineOf(repo, readIssues(repo), featureRepo, cfg.scope).list !== null
  })
}

export async function createBoardIssue(repo: string, id: string): Promise<string[]> {
  return withIssueLock(repo, async () => {
    const row = boardItem(repo, id)
    if (!row || row.issue || issueCreationBlockedByStatus(row.status)) return []
    const featureRepo = featureRepoOf(repo, row)
    const cfg = issuesConfig(featureRepo)
    if (!cfg.enabled || cfg.scope !== "all") return []
    const input = { item: id, featureRepo, folder: typeof row.feature === "string" ? row.feature : undefined }
    const known = readIssues(repo).items[id]
    const linked = hasTaskWork(featureRepo, row, known) ? await attachFromTask(repo, input) : null
    return (linked ?? (await ensureLocked(repo, input, cfg, id))).lines
  })
}

// ---- 상주 루프 ----

function featureRepoOfRecord(repo: string, rec: IssueRecord, item?: Record<string, unknown>): string {
  return rec.repo ?? rec.feature?.repo ?? (item ? featureRepoOf(repo, item) : mainCheckout(repo))
}

const REQUEST_FAIL = "요청 기록에 이슈를 적지 못했다"

// 연결된 기록에 남은 실패를 적고, 앞서 알린 줄과 다르면 참이다. 스펙 링크와 요청 연결은 같은 틱에 함께 실패할 수 있어 reason 에 한 줄씩 따로 둔다.
// 한 칸을 서로 덮으면 두 줄이 틱마다 새 이유로 보인다. line 이 null 이면 그 실패가 풀린 것이다
function noteFailure(rec: IssueRecord, kind: "spec" | "request", line: string | null): boolean {
  const old = rec.reason?.text.split("\n") ?? []
  const own = (text: string) => text.includes(REQUEST_FAIL) === (kind === "request")
  const now = line?.replace(/\s+/g, " ") ?? null
  if (now !== null && old.some((text) => own(text) && text === now)) return false
  const text = [...old.filter((one) => !own(one)), ...(now === null ? [] : [now])].join("\n")
  rec.reason = text ? { text, reason: text, kind: "temporary" } : null
  return now !== null
}

// 보드의 기능 폴더는 스펙 머지를 반영할 때도 채워진다. 본문을 읽어 기존 글과 만들기 표지를 보존한다.
// 링크를 달지 못한 이유가 앞 틱과 같으면 다시 알리지 않는다. 다시 해 보기는 틱마다 한다.
function addSpecLink(repo: string, id: string): string[] {
  const data = readIssues(repo)
  const rec = data.items[id]
  const row = boardItem(repo, id)
  if (!rec?.pendingSpecLink || rec.state !== "linked" || !rec.token || !row || typeof row.feature !== "string") return []
  const issue = parseIssueUrl(rec.issue)
  if (!issue || issueKey(row.issue) !== issueKey(rec.issue)) return []
  const cwd = featureRepoOf(repo, row)
  const m = machine()
  if (!m.ok || repoKey(cwd) !== rec.repo || repoIdentity(cwd)?.toLowerCase() !== issue.repo.toLowerCase()) return []
  const facts = ghRepoFacts(cwd, issue.repo)
  if (!repoAllowed(facts, m.owner).ok || !facts.defaultBranch) return []
  const spec = readSpec(cwd, issue.repo, facts.defaultBranch, row.feature)
  const failed = (text: string): string[] => {
    if (!noteFailure(rec, "spec", text)) return []
    save(repo, data, id, rec)
    return [text]
  }
  if (spec.status !== "ok") return spec.status === "error" ? failed(`ISSUE-ERROR ${id}: ${spec.reason}`) : []
  const line = `스펙: ${specUrl(issue.repo, facts.defaultBranch, row.feature)}`
  const words = readPrivateWords()
  if (!hasWordList()) return failed(skipLine(id, "비공개 낱말 목록이 없다"))
  if (textFindings(line, words, "본문").length) return failed(`ISSUE-LEAK ${id}: 스펙 링크`)
  const opts = { cwd, cache: false, timeoutMs: NO_LIMIT_MS } as const
  const got = github().issues.view(issue.repo, issue.number, opts)
  if (!got.ok) return failed(got.failure.kind === "parse" ? `ISSUE-ERROR ${id}: 이슈 본문 응답이 JSON 이 아니다` : `ISSUE-ERROR ${id}: 이슈 본문을 읽지 못했다`)
  const body = (got.value as { body?: unknown } | null)?.body
  if (typeof body !== "string" || issueToken(body) !== rec.token) return failed(`ISSUE-ERROR ${id}: 이슈 본문에서 만들기 표지를 확인하지 못했다`)
  if (!body.split(/\r?\n/).includes(line)) {
    const stamp = `<!-- orch-issue ${rec.token} -->`
    const next = body.replace(stamp, () => `${line}\n\n${stamp}`)
    const updated = github().issues.editBody(issue.repo, issue.number, next, opts)
    if (!updated.ok) return failed(`ISSUE-ERROR ${id}: 이슈 본문에 스펙 링크를 적지 못했다`)
  }
  rec.specSha = spec.sha
  rec.feature = { repo: rec.repo, folder: row.feature }
  delete rec.pendingSpecLink
  noteFailure(rec, "spec", null)
  save(repo, data, id, rec)
  return []
}

// 연결을 모두 확인한 뒤에 닫기를 판단한다. 먼저 끝난 항목이 같은 이슈의 새 연결을 앞지르지 않는다.
export async function syncIssues(repo: string): Promise<string[]> {
  const board = readBoardItems(repo, false)
  if (!board.ok) return []
  const lines: string[] = []
  const home = mainCheckout(repo)
  const cfg = issuesConfig(home)
  if (cfg.enabled && cfg.scope === "all") {
    const line = await withIssueLock(repo, () => baselineOf(repo, readIssues(repo), home, cfg.scope).line)
    if (line) lines.push(line)
  }
  for (const [key, rec] of Object.entries(readIssues(repo).items)) {
    if (!rec.issue || (rec.state !== "prepared" && rec.state !== "creating" && !rec.refused)) continue
    lines.push(...(await withIssueLock(repo, () => syncPrepared(repo, key))))
  }
  const known = readIssues(repo)
  for (const item of board.items) {
    if (typeof item.id !== "string") continue
    const id = item.id
    const featureRepo = featureRepoOf(repo, item)
    const folder = typeof item.feature === "string" ? item.feature : undefined
    if (item.issue) {
      lines.push(
        ...(await withIssueLock(repo, () => {
          const fresh = boardItem(repo, id)
          if (!fresh?.issue) return []
          try {
            const fromTask = readRecords(repo).some((record) => record.role === "receive" && record.issueSource === "task" && record.item === id && issueKey(record.issue) === issueKey(fresh.issue))
            return adoptLinkedIssue(repo, fresh, fromTask ? "task" : undefined)
          } catch {
            return [`ISSUE-ERROR ${id}: 이슈 연결 기록이나 인계 기록을 확인하지 못했다`]
          }
        })),
      )
      if (folder && known.items[id]?.pendingSpecLink) lines.push(...(await withIssueLock(repo, () => addSpecLink(repo, id))))
      continue
    }
    // 준비 상태이거나 거절된 이슈는 위에서 이미 연결해 보았다. 이슈 칸이 빈 업무 연결만 여기서 한다
    const rec = known.items[id]
    if (rec?.issue && (rec.state === "prepared" || rec.refused) && rec.source !== "task") continue
    const cfg = issuesConfig(featureRepo)
    if (cfg.enabled && cfg.scope === "all" && !issueCreationBlockedByStatus(item.status)) {
      lines.push(...(await createBoardIssue(repo, id)))
      continue
    }
    const linked = hasTaskWork(featureRepo, item, known.items[id]) ? await withIssueLock(repo, () => attachFromTask(repo, { item: id, featureRepo, folder })) : null
    if (linked) lines.push(...linked.lines)
    else if (folder && !issueCreationBlockedByStatus(item.status) && cfg.enabled) {
      lines.push(...(await ensureIssue(repo, { item: id, featureRepo, folder })).lines)
    }
  }

  if (!Object.values(readIssues(repo).items).some((rec) => rec.state === "linked" || rec.state === "handed-off")) return lines
  const observed = await withIssueLock(repo, () => observeItems(repo))
  lines.push(...observed.lines)
  for (const key of observed.keys) lines.push(...(await withIssueLock(repo, () => closeSharedIssue(repo, key))))
  return lines
}

// 이슈 잠금 안에서 부른다. 인계에서 건너온 업무 참조는 보드에 이미 있더라도 그 출처를 보존한다.
export function adoptLinkedIssue(repo: string, item: Record<string, unknown>, source?: "task"): string[] {
  const id = String(item.id)
  const url = String(item.issue)
  const featureRepo = featureRepoOf(repo, item)
  const data = readIssues(repo)
  const old = data.items[id]
  if (old?.issue) {
    if (issueKey(old.issue) !== issueKey(url)) return []
    const before = JSON.stringify(old)
    // 넘겼던 항목을 다시 받았다
    if (old.state === "handed-off") old.state = "linked"
    if (old.state === "linked") keepOwner(data, old, item)
    if (source === "task") old.source = "task"
    if (JSON.stringify(old) !== before) save(repo, data, id, old)
    return []
  }
  const rec = freshRecord(id, typeof item.feature === "string" ? { repo: repoKey(featureRepo), folder: item.feature } : null)
  rec.issue = url
  rec.repo = repoKey(featureRepo)
  rec.source = source ?? "explicit"
  const slug = repoIdentity(featureRepo)
  const target = parseIssueUrl(url)
  const m = machine()
  if (!m.ok) return []
  let problem: string | null = null
  if (!slug || !target || target.repo.toLowerCase() !== slug.toLowerCase()) problem = "이슈 저장소가 기능 폴더 저장소와 다르다"
  else {
    const allowed = repoAllowed(ghRepoFacts(featureRepo, slug), m.owner)
    if (!allowed.ok && allowed.kind === "temporary") return []
    if (!allowed.ok) problem = allowed.reason
  }
  if (problem) {
    rec.state = "skipped"
    rec.reason = { text: problem, reason: problem, kind: "permanent", retry: "never" }
    save(repo, data, id, rec)
    return [`ISSUE-SKIP ${id}: 보드의 이슈 ${url} 를 닫기와 댓글 대상에서 뺀다(${problem})`]
  }
  rec.state = "linked"
  rec.linkedAt = new Date().toISOString()
  keepOwner(data, rec, item)
  rec.lastStatus = typeof item.status === "string" ? item.status : null
  rec.project = "none"
  save(repo, data, id, rec)
  return []
}

async function syncPrepared(repo: string, key: string): Promise<string[]> {
  const data = readIssues(repo)
  const rec = data.items[key]
  if (!rec?.issue || (rec.state !== "prepared" && rec.state !== "creating" && !rec.refused)) return []
  const board = readBoardItems(repo, false)
  if (!board.ok) return []
  if (rec.refused && !waitingItem(data, recordsOf(board.items), rec)) return []
  const item = rec.item ? board.items.find((row) => row.id === rec.item) : key.startsWith('["spec",') ? undefined : findFeatureItem(repo, board.items, rec)
  if (item) {
    // 이슈 칸이 빈 업무 연결은 아래 보드 순회에서 지시서 후보와 현재 업무를 다시 비교한다.
    const id = String(item.id)
    if (key !== id) {
      if (data.items[id]) return []
      delete data.items[key]
    }
    rec.item = id
    const featureRepo = featureRepoOfRecord(repo, rec, item)
    if (rec.source === "task" && issueKey(item.issue) !== issueKey(rec.issue)) {
      save(repo, data, id, rec)
      return []
    }
    const m = machine()
    const ctx: Ctx = { repo, data, key: id, label: id, featureRepo, board: true, lines: [] }
    if (!m.ok) return skip(ctx, rec, { text: m.reason, reason: m.reason, kind: "temporary" }, skipLine(id, m.reason), false).lines
    // 연결하지 못한 이유는 기록에 남는다. 다음 틱에 다시 해 보되 같은 이유는 다시 알리지 않는다
    const issue = parseIssueUrl(rec.issue)!
    const state = issueState(featureRepo, issue.repo, issue.number)
    const problem = !state.ok ? state.reason : state.state !== "open" ? `이슈 ${rec.issue} 가 닫혀 있다` : writeProblem(featureRepo, rec.issue, rec.source, m.owner)?.reason
    if (problem) return skip(ctx, rec, { text: problem, reason: problem, kind: "temporary" }, `ISSUE-ATTACH-REFUSED ${id}: ${problem}`, false).lines
    const previous = rec.reason?.text
    if (rec.refused) reuseRecord(ctx, rec)
    const done = await finish(ctx, rec, m, issuesConfig(featureRepo), false, true)
    return !done.ok && data.items[id].reason?.text === previous ? [] : done.lines
  }
  if (!rec.orphanNotified && Date.now() - Date.parse(rec.createdAt) > ORPHAN_MS) {
    rec.orphanNotified = true
    save(repo, data, key, rec)
    return [`ISSUE-ORPHAN ${rec.issue}: 연결할 보드 항목이 없다. 다시 띄우거나 orch board issue <항목> --attach 로 붙인다`]
  }
  return []
}

function recordsOf(board: Record<string, unknown>[]): Map<unknown, Record<string, unknown>> {
  return new Map(board.map((row) => [row.id, row]))
}

function closeBoardSnapshot(items: Record<string, unknown>[]): string {
  return JSON.stringify(
    items.map((item) => [
      item.id,
      item.issue,
      item.task,
      item.status,
      item["feature-repo"],
      item["merged-pr"],
      item["feature-final-pr"],
      ...(stepChecksOf(item).length ? [item.checks, item.details, item.next] : []),
    ]),
  )
}

function field(value: unknown): string | null {
  return value === undefined || value === null || value === "" ? null : String(value)
}

// 연결한 이슈를 사람이 보드에서 바꾸거나 비운 것을 기록에 남긴다. 처음 볼 때만 알림 줄을 돌려준다. 이미 닫힌 이슈는 지킬 것이 없어 보지 않는다
function noteDetached(data: IssuesData, rec: IssueRecord, item: Record<string, unknown>): string[] {
  if (rec.state !== "linked" || rec.detached || isClosed(data, rec.issue)) return []
  rec.detached = true
  const now = field(item.issue)
  return [
    `ISSUE-DETACHED ${rec.item}: 보드의 이슈가 ${rec.issue} 에서 ${now ? `${now} 로` : "빈 칸으로"} 바뀌었다. 이 항목이 끝나거나 사라져도 ${now ? "두 이슈를" : "이 이슈를"} 자동으로 닫지 않는다. 옛 이슈를 함께 쓰는 다른 항목이 있으면 그 항목이 끝날 때 닫는다. 원래 이슈로 되돌리면 완료 때 닫는다`,
  ]
}

function observeItems(repo: string): { keys: string[]; lines: string[] } {
  const board = readBoardItems(repo, false)
  if (!board.ok) return { keys: [], lines: [] }
  let handoffs: ReturnType<typeof readRecords>
  try {
    handoffs = readRecords(repo)
  } catch {
    return { keys: [], lines: [] }
  }
  const items = recordsOf(board.items)
  const data = readIssues(repo)
  const keys = new Set<string>()
  const lines: string[] = []
  for (const [key, rec] of Object.entries(data.items)) {
    const issue = issueKey(rec.issue)
    if (!issue || (rec.state !== "linked" && rec.state !== "handed-off")) continue
    if (!data.closures[issue]?.closed) keys.add(issue)
    const item = itemOfRecord(items, rec)
    if (item && issueKey(item.issue) === issue) {
      const featureRepo = featureRepoOfRecord(repo, rec, item)
      if (!rec.repo && repoIdentity(featureRepo)?.toLowerCase() === parseIssueUrl(rec.issue)?.repo.toLowerCase()) rec.repo = repoKey(featureRepo)
      Object.assign(rec, { lastStatus: field(item.status), mergedPrs: field(item["merged-pr"]), finalPr: field(item["feature-final-pr"]), missing: 0, state: "linked" })
      delete rec.detached
      if (rec.request === null && rec.item) {
        const ctx: Ctx = { repo, data, key, label: rec.item, featureRepo, board: true, lines: [] }
        linkRequest(ctx, rec)
        if (ctx.lines.length && noteFailure(rec, "request", ctx.lines[0])) lines.push(...ctx.lines)
      }
    } else if (item) {
      lines.push(...noteDetached(data, rec, item))
    } else {
      // 넘긴 뒤 같은 항목으로 되돌려 받았으면 이 맥이 다시 맡은 것이라, 그 뒤에 사라진 것은 인계로 내린 것이 아니다
      const same = handoffs.filter((r) => r.state !== "preparing" && r.item === rec.item && issueKey(r.issue) === issue)
      if (same.some((sent) => sent.role === "send" && !same.some((got) => got.role === "receive" && recordedAtOf(got) > recordedAtOf(sent)))) {
        rec.state = "handed-off"
      } else {
        rec.missing = Math.min(rec.missing + 1, 2)
      }
    }
  }
  if (Object.values(data.items).some((rec) => rec.state === "linked" || rec.state === "handed-off")) writeIssues(repo, data)
  return { keys: [...keys], lines }
}

function returnedItems(handoffs: HandoffRecord[], records: IssueRecord[], key: string): Set<string> {
  const sameIssue = handoffs.filter((record) => issueKey(record.issue) === key)
  const sends = sameIssue.filter((record) => record.role === "send" && record.state !== "preparing").sort((a, b) => recordedAtOf(b) - recordedAtOf(a))
  const returned = new Set<string>()
  for (const receive of sameIssue) {
    if (receive.role !== "receive" || !receive.returned || !["claimed", "replied"].includes(receive.state)) continue
    if (!records.some((rec) => rec.item === receive.item)) continue
    // 다른 맥을 거쳐 돌아올 수도 있다. 받은 시각 직전 같은 이슈의 송신을 찾는다.
    const send = sends.find((record) => recordedAtOf(record) < recordedAtOf(receive))
    if (send?.state === "done" && sends.find((record) => record.item === send.item) === send) returned.add(send.item)
  }
  return returned
}

// 관찰 횟수와 닫기 기록을 건드리지 않는다. 새로 고침과 실제 닫기가 같은 연결을 판정한다.
// reopened 를 주면 이미 닫은 기록이 있는 이슈의 연결을 본다. 사람이 다시 연 이슈에 새 근거가 생겼을 때만 준다
export function issueAssessment(repo: string, key: string, data = readIssues(repo), reopened = false) {
  if (!!data.closures[key]?.closed !== reopened) return null
  const board = readBoardItems(repo, false)
  if (!board.ok) return null
  const items = recordsOf(board.items)
  // 거절된 기록은 옛 항목이 끝나지 않고 없어졌어도 계획 안 함으로 세지 않는다. 다른 쪽이 그 이슈로 일하고 있었다
  const abandoned = (rec: IssueRecord) => rec.refused && rec.state === "linked" && closeDecision({ ...rec, boardOk: true, item: null, missing: 2, handedOff: false }).action === "close-not-planned"
  // 사람이 떼어 낸 항목은 빼고 남은 연결만 본다. 남은 연결이 없으면 닫지 않는다
  const linked = Object.values(data.items).filter((rec) => issueKey(rec.issue) === key && !rec.detached)
  if (linked.some((rec) => (rec.state !== "linked" && rec.state !== "handed-off") || waitingItem(data, items, rec))) return null
  const records = linked.filter((rec) => !abandoned(rec))
  if (records.length === 0) return null
  let returned = new Set<string>()
  if (records.some((rec) => rec.state === "handed-off")) {
    try {
      returned = returnedItems(readRecords(repo), records, key)
    } catch {
      return null
    }
  }
  // 보드에만 남은 연결과, 아직 붙이지 못했지만 대상을 알 수 있는 업무 참조도 함께 기다린다.
  for (const row of board.items) {
    const rec = typeof row.id === "string" ? data.items[row.id] : undefined
    if (row.issue) {
      if (issueKey(row.issue) === key && (!rec || issueKey(rec.issue) !== key)) return null
      continue
    }
    // 이슈를 떼어 낸 항목은 업무 칸에 같은 이슈가 남아 있어도 다시 연결하지 않는다
    if (rec?.detached && issueKey(rec.issue) === key) continue
    const featureRepo = featureRepoOf(repo, row)
    if (taskIssueRef(row.task, rec?.taskRef ?? [], "") && issuesConfig(featureRepo).linkFromTask) {
      const slug = repoIdentity(featureRepo) ?? ""
      if (taskIssueRef(row.task, rec?.taskRef ?? [], slug)?.candidates.some((candidate) => issueKey(candidate.url) === key)) return null
    }
  }
  for (const rec of Object.values(data.items)) {
    if (!rec.item && rec.taskRef && rec.repo && issuesConfig(rec.repo).linkFromTask) {
      const slug = repoIdentity(rec.repo)
      if (slug && taskIssueRef(null, rec.taskRef, slug)?.candidates.some((candidate) => issueKey(candidate.url) === key)) return null
    }
  }
  const decision = sharedCloseDecision(
    records.map((rec) => {
      const item = itemOfRecord(items, rec) ?? null
      if (rec.state === "handed-off") return !item && rec.item && returned.has(rec.item) ? { action: "close-completed", prs: mergedPrNumbers(rec.mergedPrs) } : { action: "none" }
      if ((item && issueKey(item.issue) !== key) || (!item && rec.missing < 2)) return { action: "none" }
      if (item?.status === "done" && rec.item) {
        const checks = stepChecksOf(item)
        if (checks.length) {
          const steps = boardSteps(rec.item, boardPath(repo))
          if (!steps || checks.some((check) => steps.some((step) => step.number === check.step && !step.done))) return { action: "none" }
        }
      }
      return closeDecision({
        boardOk: true,
        item,
        missing: rec.missing,
        lastStatus: rec.lastStatus,
        mergedPrs: rec.mergedPrs,
        finalPr: rec.finalPr,
        handedOff: false,
      })
    }),
  )
  return { decision, board, items, records }
}

// 닫을 이슈의 연결과 설정을 확인한다. 연결 항목이 남아 있으면 null, 연결은 끝났지만 닫을 수 없으면 problem 이 있다. GitHub 를 부르지 않는다.
// 상주 루프의 닫기와 새 완료 근거의 닫기가 함께 쓴다
export function closeTarget(repo: string, key: string, data: IssuesData, reopened = false) {
  const assessment = issueAssessment(repo, key, data, reopened)
  if (!assessment?.decision) return null
  const { decision, board, items, records } = assessment
  const url = records[0].issue!
  const issue = parseIssueUrl(url)!
  const m = machine()
  const taskRepos = new Set<string>()
  let mismatch = false
  for (const rec of records) {
    const item = itemOfRecord(items, rec)
    const rowRepo = featureRepoOfRecord(repo, rec, item)
    if (repoIdentity(rowRepo)?.toLowerCase() !== issue.repo.toLowerCase() || (item && repoKey(featureRepoOf(repo, item)) !== repoKey(rowRepo))) mismatch = true
    if (rec.source === "task") taskRepos.add(rowRepo)
  }
  const taskLinkProblem = () => ([...taskRepos].some((one) => !issuesConfig(one).linkFromTask) ? "설정 issues.link_from_task 가 꺼져 있다" : null)
  const featureRepo = featureRepoOfRecord(repo, records[0], itemOfRecord(items, records[0]))
  const mode = () => conditionMode(featureRepo)
  const transition = () => {
    const state = mode()
    if (decision.reason !== "completed") return null
    if (state === "blocked") return "설정이나 조건으로 닫기의 첫 답을 확인하지 못했다"
    return state === "started" ? "조건으로 닫기를 시작한 저장소다" : null
  }
  const linkProblem = !m.ok ? m.reason : mismatch ? "이슈에 연결한 항목의 저장소를 확인하지 못했다" : taskLinkProblem()
  const snapshot = closeBoardSnapshot(board.items)
  return {
    decision,
    label: records[0].item ?? key,
    url,
    issue,
    featureRepo,
    mode,
    machine: m,
    linkProblem,
    problem: transition() ?? linkProblem,
    taskLinkProblem: () => transition() ?? taskLinkProblem(),
    allowed: (facts: Parameters<typeof taskRepoAllowed>[0], owner: string) => (taskRepos.size ? taskRepoAllowed(facts, owner) : repoAllowed(facts, owner)),
    boardUnchanged: () => {
      const fresh = readBoardItems(repo, false)
      return fresh.ok && closeBoardSnapshot(fresh.items) === snapshot
    },
  }
}

// 이슈가 이 보드의 항목과 어떻게 이어져 있는가.
//   none 연결 없음, preparing 붙이는 중이거나 업무 참조와 인계 기록에만 있음, detached 사람이 떼어 냄, unread 보드나 기록을 읽지 못함.
//   linked 의 hold 는 연결 항목 때문에 닫지 못하는 이유이고, 모두 끝났으면 null 이다
export type IssueLink = { kind: "none" | "preparing" | "detached" | "unread" } | { kind: "linked"; hold: string | null }

// 기록과 보드 어디에도 없을 때만 none 이다. issueAssessment 의 null 은 네 경우를 나누지 않아 여기서 따로 본다. GitHub 를 부르지 않는다
export function issueLinks(repo: string, keys: string[]): Map<string, IssueLink> {
  const board = readBoardItems(repo, false)
  let data: IssuesData
  let handoffs: HandoffRecord[]
  try {
    data = readIssues(repo)
    handoffs = readRecords(repo)
  } catch {
    return new Map(keys.map((key) => [key, { kind: "unread" }]))
  }
  if (!board.ok) return new Map(keys.map((key) => [key, { kind: "unread" }]))
  const items = recordsOf(board.items)
  // 이슈 칸이 비었지만 업무 칸이나 지시서가 가리키는 이슈. 설정 issues.link_from_task 가 꺼져 있어도 연결 없음으로 보지 않는다
  const tasks = new Set<string | null>()
  const note = (task: unknown, refs: string[], from: string) => {
    if (typeof task !== "string" && !refs.length) return
    for (const one of taskIssueRef(task, refs, repoIdentity(from) ?? "")?.candidates ?? []) tasks.add(issueKey(one.url))
  }
  for (const row of board.items) {
    const rec = typeof row.id === "string" ? data.items[row.id] : undefined
    if (!row.issue && !rec?.detached) note(row.task, rec?.taskRef ?? [], featureRepoOf(repo, row))
  }
  for (const rec of Object.values(data.items)) if (!rec.item && rec.taskRef) note(null, rec.taskRef, rec.repo ?? repo)

  const linkOf = (key: string): IssueLink => {
    const records = Object.values(data.items).filter((rec) => issueKey(rec.issue) === key)
    const active = records.filter((rec) => !rec.detached)
    if (tasks.has(key) || active.some((rec) => (rec.state !== "linked" && rec.state !== "handed-off") || waitingItem(data, items, rec))) return { kind: "preparing" }
    if (active.length || board.items.some((row) => issueKey(row.issue) === key)) {
      const target = closeTarget(repo, key, data, !!data.closures[key]?.closed)
      const hold = !target
        ? "연결한 보드 항목이 끝나지 않았거나 확인하지 못했다"
        : (target.linkProblem ?? (target.decision.reason === "completed" ? null : "완료 없이 지운 보드 항목이 있어 기존 판정은 계획 안 함이다"))
      return { kind: "linked", hold }
    }
    if (records.length) return { kind: "detached" }
    return { kind: handoffs.some((one) => issueKey(one.issue) === key) ? "preparing" : "none" }
  }
  return new Map(keys.map((key) => [key, linkOf(key)]))
}

function closeSharedIssue(repo: string, key: string): string[] {
  const data = readIssues(repo)
  const closure = (data.closures[key] ??= {})
  const target = closeTarget(repo, key, data)
  if (!target) return []
  const { decision, label, url, issue, featureRepo, machine: m, taskLinkProblem, boardUnchanged } = target
  const hold = (reason: string, kind = "ISSUE-CLOSE-HOLD"): string[] => {
    const line = `${kind} ${label}: ${reason}`
    if (closure.hold === line) return []
    closure.hold = line
    writeIssues(repo, data)
    return [line]
  }
  if (!m.ok) return hold(m.reason)
  if (target.linkProblem) return hold(target.linkProblem)
  const allowed = target.allowed(ghRepoFacts(featureRepo, issue.repo), m.owner)
  if (!allowed.ok) return hold(allowed.reason)
  const state = issueState(featureRepo, issue.repo, issue.number)
  if (!state.ok) return hold(state.reason, "ISSUE-ERROR")
  if (state.state === "closed") {
    closure.closed = true
    delete closure.hold
    writeIssues(repo, data)
    return []
  }

  if (target.problem) return hold(target.problem)
  const cwd = featureRepo
  const context = { cwd, issue }
  const apiOptions = { cwd, cache: false, timeoutMs: NO_LIMIT_MS } as const
  const disabled = () => {
    const reason = taskLinkProblem()
    return reason ? hold(reason) : null
  }
  try {
    const login = currentLogin(cwd)
    if (decision.reason !== "completed" && target.mode() !== "old" && state.author?.toLowerCase() !== login.toLowerCase()) return hold("지금 계정이 만든 이슈인지 확인하지 못했다")
    if (!permissionReader(context)(login)) return hold("이슈를 쓸 권한이 없다")
    const { state: ownership, comments } = readClaims(context)
    if (ownership.pending || (ownership.holder && !sameSide(ownership.holder, { login, mac: m.self.id }))) return hold(claimText(ownership))
    const early = disabled()
    if (early) return early
    const previous = closure.comment
    if (decision.reason === "completed") {
      const body = mergedComment(decision.prs)
      const marker = previous ?? { token: randomUUID(), login }
      const stamp = closeStamp(marker.token)
      const desired = `${body}\n\n${stamp}`
      if (marker.login.toLowerCase() !== login.toLowerCase()) return hold("완료 댓글을 쓴 계정과 지금 계정이 다르다")
      const authored = comments.filter((comment) => comment.login.toLowerCase() === login.toLowerCase())
      const found = authored.filter((comment) => (closure.legacyComment ? comment.body === body || closure.legacyBodies?.includes(comment.body) : comment.body.split("\n").at(-1) === stamp))
      if ((previous || closure.legacyComment) && found.length !== 1) return hold("기존 완료 댓글을 한 건으로 확인하지 못했다")
      if (!boardUnchanged()) return []
      if (found.length === 1) {
        marker.id = found[0].id
        if (found[0].body !== desired) {
          const updated = github().issues.editComment(issue.repo, marker.id, desired, apiOptions)
          if (!updated.ok) return hold("완료 댓글을 고치지 못했다", "ISSUE-ERROR")
        }
      } else {
        closure.comment = marker
        writeIssues(repo, data)
        const posted = github().issues.comment(issue.repo, issue.number, desired, apiOptions)
        const id = posted.ok ? Number(posted.value.trim()) : NaN
        if (!posted.ok || !Number.isSafeInteger(id) || id <= 0) return hold("완료 댓글의 작성 결과를 확인하지 못했다", "ISSUE-ERROR")
        marker.id = id
      }
      closure.comment = marker
      delete closure.legacyComment
      delete closure.legacyBodies
      writeIssues(repo, data)
    } else if (previous && !previous.id) {
      const stamp = closeStamp(previous.token)
      const found = comments.filter((comment) => comment.login.toLowerCase() === previous.login.toLowerCase() && comment.body.split("\n").at(-1) === stamp)
      if (found.length !== 1) return hold("기존 완료 댓글을 한 건으로 확인하지 못했다")
      previous.id = found[0].id
    }
    if (!boardUnchanged()) return []
    const late = disabled()
    if (late) return late
    closure.reason = decision.reason
    writeIssues(repo, data)
    const done = github().issues.close(url, decision.reason, apiOptions)
    if (!done.ok) return hold(`이슈를 닫지 못했다: ${failLine(done.failure)}`, "ISSUE-ERROR")
    closure.closed = true
    delete closure.hold
    writeIssues(repo, data)
    return [`ISSUE-CLOSED ${label} ${url} ${decision.reason.replace(" ", "-")}`]
  } catch (e) {
    return hold(`이슈를 닫을 수 있는지 확인하지 못했다: ${(e as Error).message}`, "ISSUE-ERROR")
  }
}

function findFeatureItem(repo: string, items: Record<string, unknown>[], rec: IssueRecord): Record<string, unknown> | undefined {
  if (!rec.feature) return undefined
  return items.find(
    (item) => item.feature === rec.feature!.folder && repoKey(featureRepoOf(repo, item)) === rec.feature!.repo && (item.issue === undefined || item.issue === "" || item.issue === rec.issue),
  )
}

// orch board del 이 지우기 전에 부른다. 인계와 정리의 고르기는 잠금을 이미 잡고 있어 noteDeletingLocked 를 부른다. 틱 사이에 done 이 되고 바로 지운 항목도 완료로 닫게 하고, 틱 사이에 이슈를 바꾸고 지운 항목의 옛 이슈는 닫지 않게 한다
export async function noteDeleting(repo: string, item: Record<string, unknown>): Promise<string[]> {
  const id = item.id
  // 이슈 기록이 없는 항목은 잠그지 않는다
  if (typeof id !== "string" || !readIssues(repo).items[id]?.issue) return []
  return withIssueLock(repo, () => noteDeletingLocked(repo, id, item))
}

// 항목을 합쳐 없앨 수 있는 정리가 시작하기 전에 부른다. 틱 사이에 이슈 칸이 바뀐 항목만 기록한다
export async function noteChangedIssues(repo: string): Promise<string[]> {
  const read = readBoardItems(repo)
  if (!read.ok) return []
  const known = readIssues(repo).items
  const changed = read.items.filter((item) => {
    const rec = known[String(item.id)]
    return rec?.state === "linked" && !rec.detached && issueKey(rec.issue) !== issueKey(item.issue)
  })
  return changed.length ? withIssueLock(repo, () => changed.flatMap((item) => noteDeletingLocked(repo, String(item.id), item))) : []
}

export function noteDeletingLocked(repo: string, id: string, item: Record<string, unknown>): string[] {
  const data = readIssues(repo)
  const rec = data.items[id]
  if (!rec?.issue) return []
  if (issueKey(rec.issue) !== issueKey(item.issue)) {
    // --board 로 다른 보드 파일의 항목을 지울 수 있다. 이 저장소 보드의 항목이 바뀌었을 때만 남긴다
    const own = boardItem(repo, id)
    if (!own || issueKey(own.issue) === issueKey(rec.issue) || ownedBy(rec, own) === "no") return []
    const lines = noteDetached(data, rec, own)
    if (lines.length) save(repo, data, id, rec)
    return lines
  }
  rec.lastStatus = typeof item.status === "string" ? item.status : rec.lastStatus
  rec.mergedPrs = field(item["merged-pr"])
  rec.finalPr = field(item["feature-final-pr"])
  delete rec.detached
  keepOwner(data, rec, item)
  save(repo, data, id, rec)
  return []
}
