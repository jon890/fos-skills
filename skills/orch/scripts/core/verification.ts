// 독립 검증 기록의 뜻(설계 docs/features/merge/verify-before-merge/design.md 의 "검증 기록", "상태 계산", ADR-051).
// 기록은 브랜치마다 하나인 사건 목록이다. 상태는 저장하지 않고 사건에서만 계산한다.
// 여기는 글을 해석하고 상태를 계산하는 일만 한다. 파일은 lib/verification/store.ts, git 은 lib/verification/commit.ts 가 읽는다(ADR-028).
//
// 모르는 버전이나 사건 종류는 오류다. 빈 기록으로 바꾸면 막아야 할 PR 을 머지한다.

import { isObject } from "./json.ts"

export const VERIFICATION_VERSION = 1

// 검증을 맡은 쪽. worker 면 dispatch 와 터미널, 하위 에이전트면 맡긴 코디네이터의 Run 이다
export type Assignee = { kind: "worker"; dispatch: string; terminal: string | null } | { kind: "agent"; run: string }

type Common = { id: string; at: string; pr: number | null }
type Round = Common & { round: string }
export type VerificationEvent =
  | (Round & { type: "request"; source: string; key: string; reason: string })
  | (Round & { type: "assign"; assignee: Assignee })
  | (Round & { type: "result"; commit: string; verdict: "pass" | "fail"; required: "all" | "missing"; blocking: "none" | "found"; evidence: string })
  | (Round & { type: "stopped"; assignee: Assignee; reason: string })
  | (Round & { type: "cancel"; cause: "wrong" | "unneeded"; reason: string; run: string })
  | (Common & { type: "choice"; choice: "needed" | "not-needed"; dispatch: string })
  | (Common & { type: "merge"; head: string; step: "attempt" | "done" | "failed" })

export type VerificationStatus = "none" | "waiting" | "running" | "passed" | "failed" | "stopped" | "cancelled"
// commit 은 passed 일 때 검증한 커밋이다
export type VerificationState = { status: VerificationStatus; round: string | null; assignee: Assignee | null; commit: string | null }

const text = (value: unknown): value is string => typeof value === "string" && value !== ""
const oneOf = (value: unknown, ...allowed: string[]): boolean => typeof value === "string" && allowed.includes(value)
export const isCommit = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value)

function isAssignee(value: unknown): value is Assignee {
  if (!isObject(value)) return false
  if (value.kind === "agent") return text(value.run)
  return value.kind === "worker" && text(value.dispatch) && (value.terminal === null || text(value.terminal))
}

// 사건 종류마다 꼭 있어야 하는 칸. 공통 칸(id, at, pr)과 round 는 eventProblem 이 본다
const FIELDS: Record<VerificationEvent["type"], (event: Record<string, unknown>) => boolean> = {
  request: (e) => text(e.source) && text(e.key) && text(e.reason),
  assign: (e) => isAssignee(e.assignee),
  result: (e) => isCommit(e.commit) && oneOf(e.verdict, "pass", "fail") && oneOf(e.required, "all", "missing") && oneOf(e.blocking, "none", "found") && text(e.evidence),
  stopped: (e) => isAssignee(e.assignee) && text(e.reason),
  cancel: (e) => oneOf(e.cause, "wrong", "unneeded") && text(e.reason) && text(e.run),
  choice: (e) => oneOf(e.choice, "needed", "not-needed") && text(e.dispatch),
  // head 는 GitHub 가 준 값을 큐가 그대로 적는다. 여기서 꼴을 좁히면 큐가 쓴 기록을 스스로 읽지 못한다
  merge: (e) => text(e.head) && oneOf(e.step, "attempt", "done", "failed"),
}
const WITHOUT_ROUND = ["choice", "merge"]

function eventProblem(event: unknown): string | null {
  if (!isObject(event)) return "객체가 아니다"
  const type = event.type
  if (typeof type !== "string" || !Object.hasOwn(FIELDS, type)) return `모르는 종류다(${String(type)})`
  if (!text(event.id) || !text(event.at) || !Number.isFinite(Date.parse(event.at))) return "id 나 at 이 틀렸다"
  if (event.pr !== null && !(Number.isInteger(event.pr) && (event.pr as number) > 0)) return "pr 이 번호나 null 이 아니다"
  if (!WITHOUT_ROUND.includes(type) && !text(event.round)) return "round 가 없다"
  return FIELDS[type as VerificationEvent["type"]](event) ? null : `${type} 의 칸이 틀렸다`
}

export type Parsed = { ok: true; events: VerificationEvent[] } | { ok: false; error: string }

// 기록 파일의 글을 해석한다. 하나라도 모르거나 틀리면 전체가 오류다. 오류에 파일 내용을 옮기지 않는다
export function parseVerification(raw: string, branch: string): Parsed {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return { ok: false, error: "JSON 이 아니다" }
  }
  if (!isObject(data)) return { ok: false, error: "객체가 아니다" }
  if (data.version !== VERIFICATION_VERSION) return { ok: false, error: `모르는 version 이다(${String(data.version)})` }
  if (data.branch !== branch) return { ok: false, error: "다른 브랜치의 기록이다" }
  if (!Array.isArray(data.events)) return { ok: false, error: "events 가 목록이 아니다" }
  for (const [i, event] of data.events.entries()) {
    const problem = eventProblem(event)
    if (problem) return { ok: false, error: `${i + 1}번째 사건: ${problem}` }
  }
  return { ok: true, events: data.events as VerificationEvent[] }
}

export function renderVerification(branch: string, events: readonly VerificationEvent[]): string {
  return `${JSON.stringify({ version: VERIFICATION_VERSION, branch, events }, null, 2)}\n`
}

const sameAssignee = (a: Assignee, b: Assignee | null): boolean => (a.kind === "worker" ? b?.kind === "worker" && a.dispatch === b.dispatch : b?.kind === "agent" && a.run === b.run)

export const isPass = (event: { verdict: string; required: string; blocking: string }): boolean => event.verdict === "pass" && event.required === "all" && event.blocking === "none"

// PR 하나의 검증 상태. 그 PR 번호가 든 사건만 순서대로 읽고, 마지막에 시작한 round 의 상태를 낸다.
// 막는 지적은 round 를 넘어 남는다. 마지막 통과 뒤에 막는 지적이 있으면 새 round 의 취소도 받지 않는다
export function verificationState(events: readonly VerificationEvent[], pr: number): VerificationState {
  const rounds = new Map<string, VerificationState>()
  let blocked = false
  for (const event of events) {
    if (event.pr !== pr || event.type === "choice" || event.type === "merge") continue
    let state = rounds.get(event.round)
    if (!state) {
      state = { status: "waiting", round: event.round, assignee: null, commit: null }
      rounds.set(event.round, state)
    }
    if (event.type === "assign" && (state.status === "waiting" || state.status === "running")) {
      state.status = "running"
      state.assignee = event.assignee
    } else if (event.type === "result") {
      if (isPass(event)) {
        // 끝난 검증에 늦게 온 통과는 받지 않는다. 새 검증을 열어야 한다
        if (state.status !== "running") continue
        state.status = "passed"
        state.commit = event.commit
        blocked = false
        continue
      }
      if (event.blocking === "found") blocked = true
      // 취소한 검증은 막는 지적이 나왔을 때만 되살아난다
      if (state.status !== "cancelled" || event.blocking === "found") state.status = "failed"
    } else if (event.type === "stopped") {
      // 교체된 담당자가 끝난 것은 지금 담당자의 검증을 바꾸지 않는다
      if (state.status === "running" && sameAssignee(event.assignee, state.assignee)) state.status = "stopped"
    } else if (event.type === "cancel" && !blocked) {
      state.status = "cancelled"
    }
  }
  return [...rounds.values()].at(-1) ?? { status: "none", round: null, assignee: null, commit: null }
}

// PR 번호에 아직 연결하지 않은 사건이 있는가. 어느 PR 의 검증인지 몰라 그 브랜치의 PR 을 막는다
export const hasUnlinked = (events: readonly VerificationEvent[]): boolean => events.some((event) => event.pr === null)

// 통과한 검증의 커밋. 통과가 아니면 null 이다. 커밋 판정(lib/verification/commit.ts)은 이 값이 있을 때만 한다
export function verifiedCommit(events: readonly VerificationEvent[] | null, pr: number): string | null {
  if (events === null || hasUnlinked(events)) return null
  const state = verificationState(events, pr)
  return state.status === "passed" ? state.commit : null
}

export type VerificationHold = { code: string; text: string }

const HOLD_TEXTS: Partial<Record<VerificationStatus, string>> = {
  waiting: "독립 검증을 기다린다. 맡은 담당자가 아직 없다",
  running: "독립 검증이 진행 중이다",
  failed: "독립 검증을 통과하지 못했다. 고친 뒤 다시 검증해야 한다",
  stopped: "독립 검증이 결과 없이 끝났다. 다시 검증해야 한다",
}

// 사건만으로 정해지는 보류 이유. 통과면 null 이고, 그 커밋이 지금도 유효한지는 커밋 판정이 정한다
export function verificationHold(events: readonly VerificationEvent[] | null, pr: number): VerificationHold | null {
  if (events === null) return null
  if (hasUnlinked(events)) return { code: "verification-unlinked", text: "독립 검증 기록이 아직 PR 에 연결되지 않았다" }
  const { status } = verificationState(events, pr)
  const found = HOLD_TEXTS[status]
  return found ? { code: `verification-${status}`, text: found } : null
}

// 머지 직전에 다시 읽은 기록이 판정에 쓴 것과 같은가. 사건은 끝에만 붙고 번호를 채우는 것만 예외라 id 와 pr 을 본다
export function sameEvents(a: readonly VerificationEvent[] | null, b: readonly VerificationEvent[] | null): boolean {
  const key = (events: readonly VerificationEvent[] | null) => JSON.stringify((events ?? []).map((event) => [event.id, event.pr]))
  return key(a) === key(b)
}

export function lastMerge(events: readonly VerificationEvent[], pr: number): (VerificationEvent & { type: "merge" }) | null {
  return events.findLast((event): event is VerificationEvent & { type: "merge" } => event.type === "merge" && event.pr === pr) ?? null
}
