// 이슈의 맡음, 놓음, 넘김 댓글로 지금 맡은 쪽을 판정한다. 설계: docs/features/orch/multi-mac/design.md 「맡음 판정」,
// 규칙의 원본: docs/features/orch/issue-tracking/spec.md 「맡음 규칙」.
//
// 댓글 꼴: 첫 줄 `<!-- orch-claim v1 {"kind":"claim","mac":"<맥 id>","name":"<맥 이름>"} -->` 와 사람이 읽는 한 줄.
//   kind 는 claim(맡음), release(놓음), handoff(넘김)다. 넘김은 to(받는 맥 id), toName, handoff(인계 번호)를 더한다.
//   맡음은 넘김을 받을 때 handoff(인계 번호)를 더한다. 진 맡음은 yield: true 를 더해 판정에서 빠진다.
//   short 는 보드 새로 고침이 이슈를 고치는 동안만 맡는 짧은 맡음이고 값은 그 기록의 표지다(lib/board/issue-check.ts). 이 칸을 모르는 옛 버전은 보통 맡음으로 읽고 양보한다.
//   이 컴퓨터의 짧은 맡음은 맡음으로 세지 않는다(formalClaims). 죽은 회차가 남긴 댓글을 믿고 일을 시작하지 않게 한다. 다른 컴퓨터의 짧은 맡음은 맡음으로 센다.
// 맡는 쪽: 댓글 작성자의 GitHub 계정과 표시의 mac 의 짝. 이 맥의 값은 머신 정책의 self 다(lib/distribution/multi-mac-policy.ts).
// 판정: 쓰기 권한(admin, maintain, write)이 있는 작성자의 꼴이 맞는 댓글만 댓글 id 순서로 읽는다.
//   맡은 쪽이 없을 때 처음 맡음이 맡은 쪽이 된다. 맡은 쪽의 놓음은 맡은 쪽을 비우고, 맡은 쪽의 넘김은 넘기는 중을 만든다.
//   넘기는 중에는 받는 맥의 맡음(인계 번호가 있으면 같아야 한다)만 유효하다. 그 밖의 맡음은 진 맡음(lost)이다.
// GitHub 호출은 lib/github/gh.ts 의 gh 를 캐시 없이 쓴다. GH 환경 변수로 대역 실행 파일을 준다.

import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { issueKey } from "../../core/issue-text.ts"
import { writeBoard } from "../board/board-file.ts"
import { locked } from "../flock.ts"
import { github } from "../github/port.ts"
import { machineDir } from "../machine/machine.ts"
import type { GhFailure, Got } from "../github/port.ts"
import { readRecords, reclaimVerification, writeRecord, type HandoffRecord } from "./handoff-records.ts"
import type { SelfMac } from "./machine-policy.schema.ts"
import { loadMachinePolicy } from "./multi-mac-policy.ts"

export type ClaimKind = "claim" | "release" | "handoff"
export type Marker = { kind: ClaimKind; mac: string; name?: string; to?: string; toName?: string; handoff?: string; yield?: boolean; short?: string }
export type Side = { login: string; mac: string; name: string }
export type IssueComment = { id: number; login: string; body: string }
export type Pending = { from: Side; to: string; toName: string; handoff: string; comment: number }
// short 는 지금 맡은 쪽의 맡음이 짧은 맡음일 때의 표지다
export type ClaimState = { holder: Side | null; holderComment: number | null; pending: Pending | null; lost: Array<{ comment: number; side: Side }>; short?: string }
export type IssueRef = { repo: string; number: number; url: string }

const MARK = /^<!-- orch-claim v1 (\{.*?\}) -->/
const KINDS: readonly string[] = ["claim", "release", "handoff"]
const WRITE: readonly string[] = ["admin", "maintain", "write"]

export function parseIssueUrl(url: unknown): IssueRef | null {
  if (typeof url !== "string") return null
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/.exec(url.trim())
  return m ? { repo: m[1], number: Number(m[2]), url: url.trim() } : null
}

export function parseMarker(body: string): Marker | null {
  const m = MARK.exec(body.trimStart())
  if (!m) return null
  let data: unknown
  try {
    data = JSON.parse(m[1])
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null) return null
  const v = data as Record<string, unknown>
  const text = (x: unknown) => typeof x === "string" && x.trim() !== ""
  if (!KINDS.includes(v.kind as string) || !text(v.mac)) return null
  if (v.kind === "handoff" && (!text(v.to) || !text(v.handoff))) return null
  if (v.short !== undefined && (v.kind !== "claim" || !text(v.short))) return null
  return v as Marker
}

const sideText = (side: Pick<Side, "login" | "name">) => `${side.login} / ${side.name}`

export function claimBody(marker: Marker, login: string): string {
  const name = marker.name ?? marker.mac
  const line =
    marker.kind === "claim"
      ? `**맡음** ${sideText({ login, name })}${marker.handoff ? ` (인계 ${marker.handoff})` : ""}`
      : marker.kind === "release"
        ? `**놓음** ${sideText({ login, name })}`
        : `**넘김** ${sideText({ login, name })} → ${marker.toName ?? marker.to} (인계 ${marker.handoff})`
  const brief = marker.short ? "\n\n끝난 조건에 체크를 넣거나 빼는 동안만 맡는다. 마치면 이 댓글을 지운다." : ""
  const tail = marker.yield ? "\n\n먼저 맡은 쪽이 있어 양보한다. 이 댓글은 맡음으로 세지 않는다." : ""
  return `<!-- orch-claim v1 ${JSON.stringify(marker)} -->\n${line}${brief}${tail}`
}

export const sameSide = (a: Pick<Side, "login" | "mac"> | null, b: Pick<Side, "login" | "mac"> | null): boolean => Boolean(a && b && a.login.toLowerCase() === b.login.toLowerCase() && a.mac === b.mac)

export function judgeClaims(comments: IssueComment[], canWrite: (login: string) => boolean): ClaimState {
  const state: ClaimState = { holder: null, holderComment: null, pending: null, lost: [] }
  for (const c of [...comments].sort((a, b) => a.id - b.id)) {
    const marker = parseMarker(c.body)
    if (!marker || marker.yield || !canWrite(c.login)) continue
    const side: Side = { login: c.login, mac: marker.mac, name: marker.name ?? marker.mac }
    if (marker.kind === "claim") {
      if (state.pending) {
        // 넘기는 중인 이슈를 짧은 맡음이 받지 않는다
        if (!marker.short && marker.mac === state.pending.to && (!marker.handoff || marker.handoff === state.pending.handoff)) {
          state.holder = side
          state.holderComment = c.id
          state.pending = null
          delete state.short
        } else state.lost.push({ comment: c.id, side })
      } else if (!state.holder) {
        state.holder = side
        state.holderComment = c.id
        if (marker.short) state.short = marker.short
      } else if (!sameSide(state.holder, side)) state.lost.push({ comment: c.id, side })
      else if (state.short && !marker.short) {
        // 짧은 맡음 뒤에 같은 쪽이 정식으로 맡았다. 짧은 맡음을 지워도 남는 댓글을 맡음으로 본다
        state.holderComment = c.id
        delete state.short
      }
    } else if (marker.kind === "release") {
      if (sameSide(state.holder, side) && !state.pending) {
        state.holder = null
        state.holderComment = null
        delete state.short
      }
    } else if (sameSide(state.holder, side) && !state.pending) {
      state.pending = { from: side, to: marker.to!, toName: marker.toName ?? marker.to!, handoff: marker.handoff!, comment: c.id }
    }
  }
  return state
}

// 이 컴퓨터의 짧은 맡음을 맡은 쪽 없음으로 바꾼 판정. 짧은 맡음인지는 여기서만 가린다.
// 일을 시작하거나, 놓거나, 넘기거나, 이 컴퓨터가 맡았는지 볼 때 이 판정을 쓴다. login 을 모르면 mac 만 견준다
export function formalClaims(state: ClaimState, self: { login?: string; mac: string }): ClaimState {
  const { holder } = state
  const mine = holder?.mac === self.mac && (self.login === undefined || sameSide(holder, { login: self.login, mac: self.mac }))
  if (!state.short || !mine) return state
  const { short: _, ...rest } = state
  return { ...rest, holder: null, holderComment: null }
}

// 보드 claim 칸과 명령 출력에 쓰는 표시 글
export function claimText(state: Pick<ClaimState, "holder" | "pending">): string {
  if (state.pending) return `넘기는 중: ${state.pending.from.name} → ${state.pending.toName}`
  if (state.holder) return `맡음: ${sideText(state.holder)}`
  return "맡은 쪽 없음"
}

// ---- 맡음 잠금 ----

// 이슈 하나의 맡음, 체크, 닫기, 놓음, 넘김을 이 컴퓨터에서 차례로 하는 잠금. 저장소의 인계 잠금(lockFile)을 함께 잡으면 그 안에서 잡는다. key 는 issueKey 다.
// 다시 들어갈 수 없는 잠금이다. 쥔 채로 claimIssue 를 부르면 스스로를 기다린다
export function issueClaimLock(key: string): string {
  const dir = join(machineDir(), "issue-claims")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, createHash("sha256").update(key).digest("hex") + ".lock")
}

// 이슈 주소가 없거나 틀렸으면 잠그지 않는다. 부른 함수가 스스로 거절한다
export async function withClaimLock<T>(url: unknown, fn: () => T | Promise<T>): Promise<T> {
  const key = issueKey(url)
  return key ? locked(issueClaimLock(key), fn) : fn()
}

// ---- GitHub ----

// failure 는 GitHub 호출이 실패해 던졌을 때의 실패 종류다. 띄우기가 다시 시도할지 정할 때 쓴다(lib/launch/launch-retry.ts)
export class ClaimError extends Error {
  readonly failure?: GhFailure["kind"]

  constructor(message: string, failure?: GhFailure["kind"]) {
    super(message)
    this.failure = failure
  }
}

// 맡음의 GitHub 호출 옵션. 30초 안에 캐시 없이 읽는다
const read = (cwd: string) => ({ cwd, cache: false, timeoutMs: 30_000 }) as const

// 실패면 ClaimError 다. 글의 명령줄은 댓글 본문(body= 값)을 뺀 gh 인자다
function need<T>(got: Got<T>): T {
  if (got.ok) return got.value
  throw new ClaimError(`${withoutBody(got.failure.command)} 가 실패했다: ${failLine(got.failure)}`, got.failure.kind)
}

// 맡음의 gh 인자에서 body= 값을 뺀다. 본문은 늘 --jq 앞에 온다
function withoutBody(command: string): string {
  return command.replace(/ body=[\s\S]*?(?= --jq |$)/u, "")
}

export const TIMED_OUT = "제한 시간 안에 답하지 않았다"

// 실패한 gh 의 첫 줄. 시간을 넘긴 호출은 출력이 비거나 받다 만 응답이라 원인을 적고 stderr 만 덧붙인다
export function failLine(f: GhFailure): string {
  const first = (text: string) => text.trim().split("\n")[0]
  if (f.kind !== "timeout") return first(f.stderr || f.stdout)
  const line = first(f.stderr)
  return `${TIMED_OUT}${line ? `: ${line}` : ""}`
}

export type ClaimContext = { cwd: string; issue: IssueRef; self: SelfMac; login: string }

export function currentLogin(cwd: string): string {
  const login = need(github().repos.currentUser(undefined, read(cwd))).trim()
  if (!login) throw new ClaimError("gh 로그인 계정을 읽지 못했다")
  return login
}

export function selfMac(): SelfMac {
  const policy = loadMachinePolicy()
  if (!policy.ok) throw new ClaimError(`${policy.error}. 맡음과 인계는 머신 정책의 self 칸이 필요하다(orch distribute --help)`)
  if (!policy.value.self) throw new ClaimError("머신 정책에 self 칸(이 인스턴스의 id, name)이 없다. orch distribute --help 의 상대 등록을 따라 더한다")
  return policy.value.self
}

export function claimContext(cwd: string, issueUrl: unknown): ClaimContext {
  const issue = parseIssueUrl(issueUrl)
  if (!issue) throw new ClaimError(`보드 항목에 이슈 링크가 없거나 꼴이 틀렸다: ${String(issueUrl ?? "없음")}`)
  return { cwd, issue, self: selfMac(), login: currentLogin(cwd) }
}

export function readComments(ctx: Pick<ClaimContext, "cwd" | "issue">): IssueComment[] {
  const got = github().issues.comments(ctx.issue.repo, ctx.issue.number, read(ctx.cwd))
  // 옛 호출부는 꼴이 틀린 줄에서 JSON.parse 의 예외를 그대로 던졌다
  if (!got.ok && got.failure.kind === "parse") throw got.failure.error
  return need(got)
}

// 작성자마다 한 번만 묻는다. 협업자가 아니라는 응답(404)과 읽기 권한은 세지 않는다.
// 그 밖의 조회 실패(네트워크, 요청 한도)는 판정을 멈춘다. 지금 맡은 쪽을 없는 것으로 잘못 보면 두 쪽이 함께 맡았다고 믿게 된다
export function permissionReader(ctx: Pick<ClaimContext, "cwd" | "issue">): (login: string) => boolean {
  const known = new Map<string, boolean>()
  return (login) => {
    if (!known.has(login)) {
      const done = github().repos.permissionText(ctx.issue.repo, login, read(ctx.cwd))
      if (!done.ok && !/\b404\b|Not Found|is not a user/i.test(done.failure.stderr + done.failure.stdout)) {
        throw new ClaimError(`${login} 의 저장소 권한을 확인하지 못했다: ${failLine(done.failure)}`, done.failure.kind)
      }
      known.set(login, done.ok && WRITE.includes(done.value.trim()))
    }
    return known.get(login)!
  }
}

export function readClaims(ctx: Pick<ClaimContext, "cwd" | "issue">): { state: ClaimState; comments: IssueComment[] } {
  const comments = readComments(ctx)
  return { state: judgeClaims(comments, permissionReader(ctx)), comments }
}

function post(ctx: ClaimContext, marker: Marker): number {
  const id = Number(need(github().issues.comment(ctx.issue.repo, ctx.issue.number, claimBody(marker, ctx.login), read(ctx.cwd))).trim())
  if (!Number.isSafeInteger(id)) throw new ClaimError("댓글을 달았지만 댓글 id 를 읽지 못했다")
  return id
}

export function assignee(ctx: ClaimContext, add: boolean): void {
  need(github().issues.assign(ctx.issue.repo, ctx.issue.number, ctx.login, add, read(ctx.cwd)))
}

const me = (ctx: ClaimContext): Side => ({ login: ctx.login, mac: ctx.self.id, name: ctx.self.name })

export type ClaimResult = { ok: true; state: ClaimState; posted: boolean; note?: string } | { ok: false; state: ClaimState; reason: string }

// 상대가 놓은 기능을 되돌림 메시지 없이 다시 맡았을 수 있다. 앞 인계가 막던 독립 검증 기록을 이 맥이 다시 적게 한다
function reclaimSends(ctx: ClaimContext, which: (record: HandoffRecord) => boolean): void {
  for (const record of readRecords(ctx.cwd)) {
    const issue = record.role === "send" && which(record) ? parseIssueUrl(record.issue) : null
    if (issue && issue.repo === ctx.issue.repo && issue.number === ctx.issue.number && reclaimVerification(record)) writeRecord(ctx.cwd, record)
  }
}

// 맡음. handoff 는 넘김을 받을 때의 인계 번호다. 이미 맡았으면 댓글 없이 성공한다.
// 단 뒤 다시 읽어 이기지 못했으면 자기 댓글에 양보를 적고 실패한다.
// 이슈의 맡음 잠금을 스스로 잡는다. 새로 고침이 짧은 맡음을 지우는 사이에 정식 맡음으로 바꾸지 않게 한다
export async function claimIssue(ctx: ClaimContext, handoff?: string): Promise<ClaimResult> {
  return await withClaimLock(ctx.issue.url, () => claimLocked(ctx, handoff))
}

// 새로 고침이 남긴 이 컴퓨터의 짧은 맡음을 정식 맡음으로 바꾼다. 새로 고침은 짧은 맡음 표시가 없는 댓글을 지우지 않는다
function takeShort(ctx: ClaimContext, comment: number, handoff?: string): ClaimResult {
  const marker: Marker = { kind: "claim", mac: ctx.self.id, name: ctx.self.name, ...(handoff ? { handoff } : {}) }
  need(github().issues.editComment(ctx.issue.repo, comment, claimBody(marker, ctx.login), read(ctx.cwd), true))
  const { state } = readClaims(ctx)
  if (!sameSide(state.holder, me(ctx)) || state.pending || state.short) return { ok: false, state, reason: `짧은 맡음을 정식 맡음으로 바꾸지 못했다(${claimText(state)})` }
  assignee(ctx, true)
  reclaimSends(ctx, () => true)
  return { ok: true, state, posted: true }
}

function claimLocked(ctx: ClaimContext, handoff?: string): ClaimResult {
  const self = me(ctx)
  const before = readClaims(ctx).state
  if (before.short && sameSide(before.holder, self) && !before.pending) return takeShort(ctx, before.holderComment!, handoff)
  if (sameSide(before.holder, self) && !before.pending) {
    // 앞 호출이 맡음 댓글을 단 뒤 실패했을 수 있다. 회신까지 끝난 인계만 푼다. 그 전의 인계는 넘김 댓글을 달기 전일 수 있다
    reclaimSends(ctx, (record) => record.state === "done")
    // 담당자를 넣다 실패했을 수도 있다. 이미 담당자면 바뀌지 않는다
    assignee(ctx, true)
    return { ok: true, state: before, posted: false, note: "이미 맡았다" }
  }
  if (before.pending) {
    if (before.pending.to !== ctx.self.id) return { ok: false, state: before, reason: `${claimText(before)}. 받는 쪽만 맡을 수 있다` }
    if (handoff && before.pending.handoff !== handoff) return { ok: false, state: before, reason: `넘기는 중인 인계 번호가 ${before.pending.handoff} 라 ${handoff} 로 맡지 않는다` }
  } else if (before.holder) return { ok: false, state: before, reason: `이미 맡은 쪽이 있다(${claimText(before)})` }
  const marker: Marker = { kind: "claim", mac: ctx.self.id, name: ctx.self.name, ...(handoff ? { handoff } : {}) }
  const comment = post(ctx, marker)
  const after = readClaims(ctx).state
  if (sameSide(after.holder, self) && !after.pending) {
    assignee(ctx, true)
    reclaimSends(ctx, () => true)
    return { ok: true, state: after, posted: true }
  }
  need(github().issues.editComment(ctx.issue.repo, comment, claimBody({ ...marker, yield: true }, ctx.login), read(ctx.cwd), true))
  return { ok: false, state: after, reason: `먼저 맡은 쪽이 있어 양보했다(${claimText(after)})` }
}

export function releaseIssue(ctx: ClaimContext): ClaimResult {
  const state = formalClaims(readClaims(ctx).state, me(ctx))
  if (state.pending) return { ok: false, state, reason: `${claimText(state)}. 넘기는 중에는 놓지 않는다` }
  if (!sameSide(state.holder, me(ctx))) return { ok: false, state, reason: `이 맥이 맡은 이슈가 아니다(${claimText(state)})` }
  // 담당자를 먼저 뺀다. 놓음 댓글을 먼저 달면 담당자를 빼다 실패한 뒤 다시 불러도 맡은 쪽이 아니라서 거절한다
  assignee(ctx, false)
  post(ctx, { kind: "release", mac: ctx.self.id, name: ctx.self.name })
  return { ok: true, state: readClaims(ctx).state, posted: true }
}

// 넘김. 같은 인계 번호의 넘김이 이미 있으면 다시 달지 않는다
export function handOverIssue(ctx: ClaimContext, to: { id: string; name: string }, handoff: string): ClaimResult {
  const state = formalClaims(readClaims(ctx).state, me(ctx))
  if (state.pending) {
    if (sameSide(state.pending.from, me(ctx)) && state.pending.handoff === handoff && state.pending.to === to.id) return { ok: true, state, posted: false, note: "같은 인계의 넘김 댓글이 이미 있다" }
    return { ok: false, state, reason: claimText(state) }
  }
  if (!sameSide(state.holder, me(ctx))) return { ok: false, state, reason: `이 맥이 맡은 이슈가 아니다(${claimText(state)})` }
  post(ctx, { kind: "handoff", mac: ctx.self.id, name: ctx.self.name, to: to.id, toName: to.name, handoff })
  return { ok: true, state: readClaims(ctx).state, posted: true }
}

export function issueTitle(cwd: string, issue: IssueRef): string {
  return String(need(github().issues.view(issue.repo, issue.number, read(cwd), "title"))).trim()
}

// ---- worker 시작 전 확인 ----

// failure 는 이슈를 읽지 못해 거절했을 때의 GitHub 실패 종류다
export type StartVerdict = ({ ok: true; skipped?: string } | { ok: false; reason: string; failure?: GhFailure["kind"] }) & { state?: ClaimState }

// 이슈를 연결한 항목은 이 맥이 맡았고 넘기는 중이 아닐 때만 시작한다. activeHandoff 는 끝나지 않은 이 항목의 인계 기록이다
export function startCheck(cwd: string, item: Record<string, unknown> | undefined, activeHandoff: string | null = null): StartVerdict {
  if (!item || item.issue === undefined || item.issue === "") return { ok: true, skipped: "이슈를 연결하지 않은 항목이다" }
  const id = String(item.id)
  if (activeHandoff) return { ok: false, reason: `${id} 는 맥 사이 인계(${activeHandoff})가 끝나지 않아 새 작업을 보류한다. orch board handoff --sync 로 이어 간다` }
  try {
    const ctx = claimContext(cwd, item.issue)
    const state = formalClaims(readClaims(ctx).state, me(ctx))
    if (sameSide(state.holder, me(ctx)) && !state.pending) return { ok: true, state }
    const next = state.pending || state.holder ? "맡은 쪽과 정한 뒤 다시 띄운다" : `orch board claim ${id} 로 맡겠다고 알린 뒤 다시 띄운다`
    return { ok: false, state, reason: `${id} 의 이슈 ${ctx.issue.url} 를 이 맥(${ctx.self.name})이 맡지 않았다(${claimText(state)}). ${next}` }
  } catch (e) {
    return { ok: false, reason: `${id} 의 맡음을 확인하지 못해 시작하지 않는다: ${(e as Error).message}`, ...(e instanceof ClaimError && e.failure ? { failure: e.failure } : {}) }
  }
}

// ---- 보드 표시 ----

// 보드의 claim 칸을 판정 글로 맞춘다. 보드 값이 있었고 달랐으면 CLAIM-DIFF 줄을 돌려준다
export function syncClaim(board: string, id: string, item: Record<string, unknown>, state: Pick<ClaimState, "holder" | "pending">): string[] {
  const text = claimText(state)
  const old = typeof item.claim === "string" ? item.claim : ""
  if (old === text) return []
  const done = writeBoard(board, [{ kind: "set", id, fields: { claim: text } }])
  if (done.code !== 0) throw new ClaimError(`보드 표시를 고치지 못했다: ${done.stderr.trim()}`)
  return old ? [`CLAIM-DIFF ${id} 보드 "${old}" → 이슈 "${text}"`] : []
}
