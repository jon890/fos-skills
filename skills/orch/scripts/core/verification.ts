// 독립 검증 기록의 뜻(설계 docs/features/merge/verify-before-merge/design.md 의 "검증 기록", "상태 계산", ADR-051).
// 기록은 브랜치마다 하나인 사건 목록이다. 상태는 저장하지 않고 사건에서만 계산한다.
// 여기는 글을 해석하고 상태를 계산하는 일만 한다. 파일은 lib/verification/store.ts, git 은 lib/verification/commit.ts 가 읽는다(ADR-028).
//
// 모르는 버전이나 사건 종류는 오류다. 빈 기록으로 바꾸면 막아야 할 PR 을 머지한다.

import { isObject } from "./json.ts"

export const VERIFICATION_VERSION = 1

// 검증을 맡은 쪽. worker 면 dispatch 와 터미널, 하위 에이전트면 맡긴 코디네이터의 Run 이다
export type Assignee = { kind: "worker"; dispatch: string; terminal: string | null } | { kind: "agent"; run: string }

// 사건을 적은 쪽. 이 칸이 없는 사건도 읽는다
export type VerificationActor = { kind: "coordinator"; run: string } | { kind: "worker"; dispatch: string }

type Common = { id: string; at: string; pr: number | null; by?: VerificationActor }
type Round = Common & { round: string }
export type VerificationEvent =
  | (Round & { type: "request"; source: string; key: string; reason: string })
  // ended 는 Orca 에서 이미 끝난 dispatch 의 터미널에 다시 맡긴 것이다. 그 dispatch 가 끝나 있다고 중단으로 보지 않는다
  | (Round & { type: "assign"; assignee: Assignee; ended?: true })
  | (Round & { type: "result"; commit: string; verdict: "pass" | "fail"; required: "all" | "missing"; blocking: "none" | "found"; evidence: string })
  | (Round & { type: "stopped"; assignee: Assignee; reason: string })
  | (Round & { type: "cancel"; cause: "wrong" | "unneeded"; reason: string; run: string })
  | (Common & { type: "choice"; choice: "needed" | "not-needed"; dispatch: string })
  | (Common & { type: "merge"; head: string; step: "attempt" | "done" | "failed"; carried?: string })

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

function isActor(value: unknown): value is VerificationActor {
  if (!isObject(value)) return false
  return value.kind === "coordinator" ? text(value.run) : value.kind === "worker" && text(value.dispatch)
}

// 사건 종류마다 꼭 있어야 하는 칸. 공통 칸(id, at, pr)과 round 는 eventProblem 이 본다
const FIELDS: Record<VerificationEvent["type"], (event: Record<string, unknown>) => boolean> = {
  request: (e) => text(e.source) && text(e.key) && text(e.reason),
  assign: (e) => isAssignee(e.assignee),
  result: (e) => isCommit(e.commit) && oneOf(e.verdict, "pass", "fail") && oneOf(e.required, "all", "missing") && oneOf(e.blocking, "none", "found") && text(e.evidence),
  stopped: (e) => isAssignee(e.assignee) && text(e.reason),
  cancel: (e) => oneOf(e.cause, "wrong", "unneeded") && text(e.reason) && text(e.run),
  choice: (e) => oneOf(e.choice, "needed", "not-needed") && text(e.dispatch),
  // carried 는 기준 브랜치와 겹쳤지만 앞 통과를 이어 쓴 이유다. 옛 버전은 이 칸을 무시하고 읽는다.
  // head 는 GitHub 가 준 값을 큐가 그대로 적는다. 여기서 꼴을 좁히면 큐가 쓴 기록을 스스로 읽지 못한다
  merge: (e) => text(e.head) && oneOf(e.step, "attempt", "done", "failed") && (e.carried === undefined || text(e.carried)),
}
const WITHOUT_ROUND = ["choice", "merge"]

function eventProblem(event: unknown): string | null {
  if (!isObject(event)) return "객체가 아니다"
  const type = event.type
  if (typeof type !== "string" || !Object.hasOwn(FIELDS, type)) return `모르는 종류다(${String(type)})`
  if (!text(event.id) || !text(event.at) || !Number.isFinite(Date.parse(event.at))) return "id 나 at 이 틀렸다"
  if (event.pr !== null && !(Number.isInteger(event.pr) && (event.pr as number) > 0)) return "pr 이 번호나 null 이 아니다"
  if (event.by !== undefined && !isActor(event.by)) return "by 가 틀렸다"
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

export const sameAssignee = (a: Assignee, b: Assignee | null): boolean => (a.kind === "worker" ? b?.kind === "worker" && a.dispatch === b.dispatch : b?.kind === "agent" && a.run === b.run)

export const isPass = (event: { verdict: string; required: string; blocking: string }): boolean => event.verdict === "pass" && event.required === "all" && event.blocking === "none"

// PR 하나의 검증 상태(pr 이 null 이면 아직 연결하지 않은 사건의 상태). 그 PR 번호가 든 사건만 순서대로 읽고, 마지막에 시작한 round 의 상태를 낸다.
// 막는 지적은 round 를 넘어 남는다. 마지막 통과 뒤에 막는 지적이 있으면 새 round 의 취소도 받지 않는다
export const verificationState = (events: readonly VerificationEvent[], pr: number | null): VerificationState => replay(events, pr).state

// 마지막 통과 뒤에 막는 지적이 남아 있는가
export const hasOpenBlocking = (events: readonly VerificationEvent[], pr: number | null): boolean => replay(events, pr).blocked

function replay(events: readonly VerificationEvent[], pr: number | null): { state: VerificationState; blocked: boolean } {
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
  return { state: [...rounds.values()].at(-1) ?? { status: "none", round: null, assignee: null, commit: null }, blocked }
}

// PR 번호에 아직 연결하지 않은 사건이 있는가. 어느 PR 의 검증인지 몰라 그 브랜치의 PR 을 막는다
export const hasUnlinked = (events: readonly VerificationEvent[]): boolean => events.some((event) => event.pr === null)

// 그 브랜치에서 마지막으로 검증을 적은 PR. 아직 연결하지 않았으면 null 이다
export const lastPull = (events: readonly VerificationEvent[]): number | null => events.findLast((event) => "round" in event)?.pr ?? null

// 그 브랜치를 head 로 둔 PR 하나. closedAt 은 머지됐거나 닫힌 시각이고 열려 있으면 null 이다
export type BranchPull = { number: number; open: boolean; closedAt: string | null; fork: boolean }

// 검증 한 번(round)이 연결된 PR. 번호가 든 첫 사건을 따른다
function roundPulls(events: readonly VerificationEvent[]): Map<string, number> {
  const found = new Map<string, number>()
  for (const event of events) if ("round" in event && event.pr !== null && !found.has(event.round)) found.set(event.round, event.pr)
  return found
}

// 번호가 없는 사건을 그 브랜치에서 처음 연 PR 에 연결한다. 포크에서 온 PR 과 사건 시각에 이미 닫혀 있던 PR 은 뺀다.
// 같은 round 의 사건은 한 PR 에만 연결한다. 사건마다 고르면 첫 PR 이 닫힌 뒤 온 결과가 요청 없이 새 PR 에 붙어 그 PR 을 막는다.
// ids 는 PR 목록을 읽기 전에 본 사건이다. 그 뒤에 붙은 사건은 목록이 낡았을 수 있어 그대로 둔다
export function linkEvents(events: readonly VerificationEvent[], pulls: readonly BranchPull[], ids: ReadonlySet<string>): VerificationEvent[] {
  const rounds = roundPulls(events)
  return events.map((event) => {
    if (event.pr !== null || !ids.has(event.id)) return event
    const round = "round" in event ? event.round : null
    const at = Date.parse(event.at)
    const candidates = pulls.filter((pull) => !pull.fork && (pull.closedAt === null || Date.parse(pull.closedAt) > at)).map((pull) => pull.number)
    const pr = (round === null ? undefined : rounds.get(round)) ?? (candidates.length > 0 ? Math.min(...candidates) : null)
    if (pr === null) return event
    if (round !== null) rounds.set(round, pr)
    return { ...event, pr }
  })
}

// 브랜치 하나의 기록. 맥 사이 인계 메시지에 넣는 단위다
export type BranchRecord = { branch: string; events: VerificationEvent[] }

// 다른 맥에 넘길 검증이 있는가. 머지 큐는 검증을 맡기지 않은 PR 에도 merge 사건을 적으므로 그 사건만 있는 기록은 세지 않는다
export const hasVerification = (events: readonly VerificationEvent[]): boolean => events.some((event) => event.type !== "merge")

// 다른 맥에서 받은 사건을 이 맥의 사건에 합친다. 이 맥의 순서를 지키고 처음 보는 id 만 뒤에 붙인다. 이 맥에서 연결하지 못한 사건은 받은 번호로 채운다.
// 이번에 처음 합친 담당자가 진행 중인 검증을 맡고 있으면 중단을 적는다. 그 담당자는 이 맥에 없다. 같은 사건을 다시 받으면 이 맥에서 띄운 담당자를 멈추지 않는다
export function receiveEvents(mine: readonly VerificationEvent[], incoming: readonly VerificationEvent[], stamp: { at: string; newId: () => string }): VerificationEvent[] {
  const known = new Set(mine.map((event) => event.id))
  const numbers = new Map(incoming.map((event) => [event.id, event.pr]))
  const events = mine.map((event) => (event.pr === null ? { ...event, pr: numbers.get(event.id) ?? null } : event))
  const added = incoming.filter((event) => !known.has(event.id))
  events.push(...added)
  for (const pr of new Set(events.map((event) => event.pr))) {
    const { status, round, assignee } = verificationState(events, pr)
    if (status !== "running" || round === null || assignee === null) continue
    const last = events.findLast((event) => event.type === "assign" && event.pr === pr && event.round === round)
    if (last && !known.has(last.id)) events.push({ id: stamp.newId(), at: stamp.at, type: "stopped", pr, round, assignee, reason: "기능을 다른 맥에서 넘겨받아 담당자가 이 맥에 없다" })
  }
  return events
}

// 통과한 검증의 커밋. 통과가 아니면 null 이다. 커밋 판정(lib/verification/commit.ts)은 이 값이 있을 때만 한다
export function verifiedCommit(events: readonly VerificationEvent[] | null, pr: number): string | null {
  if (events === null || hasUnlinked(events)) return null
  const state = verificationState(events, pr)
  return state.status === "passed" ? state.commit : null
}

// ---- 명령 ----

// 명령의 대상 인자. 글은 `7` 이나 `--branch feat/x` 다. 셸 인용은 부르는 쪽이 한다
const RESULT_FORM = "--commit <40자리 SHA> --verdict pass|fail --required all|missing --blocking none|found --evidence <근거>"
export const VERIFICATION_COMMANDS = {
  request: (target: string) => `orch verification request ${target} --reason <이유>`,
  assign: (target: string) => `orch verification request ${target} --reason <이유> --assign <검증 dispatch>`,
  assignSelf: (target: string) => `orch verification request ${target} --reason <이유> --assign-self`,
  status: (target: string) => `orch verification status ${target}`,
  result: (target: string) => `orch verification result ${target} ${RESULT_FORM}`,
  cancel: (target: string) => `orch verification cancel ${target} --cause wrong|unneeded --reason <이유>`,
}
// worker 에게 안내하는 준비됨 보고. 안내하는 글은 모두 이 함수로 만든다. 선택은 자리표시라 하나로 바꿔 실행한다
export const readyCommand = (pr: string | number = "<PR 번호>"): string => `orch worker report --ready ${pr} --verification <needed 또는 not-needed>`
const code = (command: string): string => `\`${command}\``

// 상태마다 이어서 할 일. 막지 않는 상태(none, cancelled)와 통과는 null 이다
export function verificationNext(state: VerificationState, target: string): string | null {
  const c = VERIFICATION_COMMANDS
  if (state.status === "waiting") return `검증 worker 를 띄웠으면 ${code(c.assign(target))}, 하위 에이전트로 검증하면 ${code(c.assignSelf(target))}`
  if (state.status === "running") return state.assignee?.kind === "agent" ? `${code(c.status(target))} 로 보고, 검증이 끝나면 ${code(c.result(target))}` : code(c.status(target))
  if (state.status === "failed") return `지적을 고친 뒤 ${code(c.request(target))}`
  if (state.status === "stopped") return code(c.request(target))
  return null
}

// 명령을 부른 쪽. worker 면 그 터미널이 맡은 dispatch 전부와, 대상 브랜치의 구현에 쓰였는지다. 확인하지 못한 호출자는 여기 오기 전에 거절한다(lib/verification/caller.ts)
export type VerificationCaller = { kind: "coordinator"; run: string } | { kind: "worker"; dispatches: readonly string[]; implementer: boolean }
export type VerificationRole = "coordinator" | "implementer" | "assignee" | "replaced" | "other"
export type Refusal = { text: string; next: string }

// 구현에 쓰인 세션은 담당자로 적혀 있어도 구현 worker 다. replaced 는 마지막 검증의 담당자였다가 바뀐 worker 다
export function callerRole(events: readonly VerificationEvent[], pr: number | null, caller: VerificationCaller): VerificationRole {
  if (caller.kind === "coordinator") return "coordinator"
  if (caller.implementer) return "implementer"
  const mine = (assignee: Assignee | null): boolean => assignee?.kind === "worker" && caller.dispatches.includes(assignee.dispatch)
  const { round, assignee } = verificationState(events, pr)
  if (mine(assignee)) return "assignee"
  return events.some((event) => event.type === "assign" && event.pr === pr && event.round === round && mine(event.assignee)) ? "replaced" : "other"
}

const byCoordinator = (command: string): string => `메인 코디네이터에게 맡긴다. 코디네이터 터미널에서 ${code(command)}`

export function refuseRequest(role: VerificationRole, assigns: boolean, target: string): Refusal | null {
  if (role === "replaced" || role === "other") return { text: "이 PR 의 구현이나 지금 검증을 맡은 worker 가 아니라 검증을 요청하지 못한다", next: byCoordinator(VERIFICATION_COMMANDS.request(target)) }
  if (role === "implementer" && assigns) return { text: "구현 worker 는 자기 PR 의 검증 담당자를 정하지 못한다", next: `담당자 없이 ${code(VERIFICATION_COMMANDS.request(target))}` }
  return null
}

export type ResultAnswers = { verdict: "pass" | "fail"; required: "all" | "missing"; blocking: "none" | "found" }

export function refuseResult(events: readonly VerificationEvent[], pr: number | null, caller: VerificationCaller, answers: ResultAnswers, target: string): Refusal | null {
  const c = VERIFICATION_COMMANDS
  const role = callerRole(events, pr, caller)
  if (role === "implementer") return { text: "구현 worker 는 자기 PR 의 검증 결과를 기록하지 못한다", next: byCoordinator(c.request(target)) }
  if (role === "other") return { text: "이 PR 의 검증을 맡은 worker 가 아니다", next: byCoordinator(c.assign(target)) }
  const state = verificationState(events, pr)
  if (state.status === "none") return { text: "등록한 검증이 없다", next: code(c.request(target)) }
  if (answers.verdict === "fail") {
    if (state.status === "cancelled" && answers.blocking === "none") return { text: "취소한 검증에는 막는 지적만 기록한다", next: `다시 검증하려면 ${code(c.request(target))}` }
    return null
  }
  if (!isPass(answers))
    return { text: "통과는 필수 조건을 모두 확인했고 막는 지적이 없을 때만 기록한다", next: `조건이 빠졌거나 막는 지적이 있으면 --verdict fail 로 적는다. ${code(c.result(target))}` }
  if (role === "replaced") return { text: "담당자가 바뀌어 이 worker 의 통과는 받지 않는다", next: byCoordinator(c.status(target)) }
  if (state.status !== "running") {
    const next = verificationNext(state, target) ?? `다시 검증하려면 ${code(c.request(target))}`
    return { text: "진행 중인 검증에만 통과를 기록한다", next: role === "coordinator" ? next : `메인 코디네이터에게 알린다. ${next}` }
  }
  if (caller.kind === "coordinator" && !(state.assignee?.kind === "agent" && state.assignee.run === caller.run)) {
    return { text: "이 코디네이터가 담당자가 아니라 통과를 기록하지 못한다", next: `담당 worker 가 기록한다. 하위 에이전트로 직접 검증했으면 ${code(c.assignSelf(target))} 뒤에 기록한다` }
  }
  return null
}

export function refuseCancel(events: readonly VerificationEvent[], pr: number | null, caller: VerificationCaller, target: string): Refusal | null {
  if (caller.kind !== "coordinator") return { text: "검증 취소는 메인 코디네이터만 한다", next: byCoordinator(VERIFICATION_COMMANDS.cancel(target)) }
  const { status } = verificationState(events, pr)
  if (status === "none" || status === "cancelled") return { text: status === "none" ? "취소할 검증이 없다" : "이미 취소한 검증이다", next: code(VERIFICATION_COMMANDS.status(target)) }
  if (hasOpenBlocking(events, pr)) return { text: "막는 지적이 나온 뒤 통과한 적이 없어 취소하지 못한다", next: `지적을 고치고 다시 검증해 통과시킨다. ${code(VERIFICATION_COMMANDS.request(target))}` }
  return null
}

export type RequestInput = { source: string; key: string; reason: string; by: VerificationActor; assignee: Assignee | null; at: string; newId: () => string }

// 요청 명령이 붙일 사건. 대기나 진행 중이면 그 검증에 묶고, 결과가 나왔거나 중단, 취소됐으면 새 검증을 연다
export function requestEvents(events: readonly VerificationEvent[], pr: number | null, input: RequestInput): VerificationEvent[] {
  const { source, key, reason, by, assignee, at, newId } = input
  const state = verificationState(events, pr)
  const open = state.status === "waiting" || state.status === "running"
  const round = open && state.round !== null ? state.round : newId()
  const added: VerificationEvent[] = [{ id: newId(), at, type: "request", pr, round, source, key, reason, by }]
  if (assignee && !(open && sameAssignee(assignee, state.assignee))) added.push({ id: newId(), at, type: "assign", pr, round, assignee, by })
  return added
}

// 명령이 아닌 등록의 출처: 지시서의 merge.verification 칸, 준비됨의 needed, 검증 지시서 띄우기
export type RegisterSource = "spec" | "ready" | "verify-spec"
export type RegisterInput = Omit<RequestInput, "source" | "by"> & { source: RegisterSource; by?: VerificationActor }

const isOpen = (state: VerificationState): boolean => state.status === "waiting" || state.status === "running"
type RequestEvent = VerificationEvent & { type: "request" }
export const requestsOf = (events: readonly VerificationEvent[], source: string, key: string): RequestEvent[] =>
  events.filter((event): event is RequestEvent => event.type === "request" && event.source === source && event.key === key)

// 검증 지시서의 등록 번호나 그 worker 가 이미 적혀 있는가. 등록 번호가 없는 옛 띄우기 기록은 dispatch 가 번호를 대신한다
export const verifySpecRegistered = (events: readonly VerificationEvent[], key: string, dispatch: string): boolean =>
  requestsOf(events, "verify-spec", key).length > 0 || events.some((event) => event.type === "assign" && event.assignee.kind === "worker" && [key, dispatch].includes(event.assignee.dispatch))

// 출처마다 다른 등록 규칙(설계의 "등록이 새 검증이 되는 조건"). 이미 등록한 것이면 빈 목록이다.
// 지시서 칸과 준비됨은 끝난 검증에도 묶는다. 결과를 바꾸지 않으므로 통과는 통과로, 실패는 실패로 남는다. 취소한 뒤에만 새 검증을 연다.
// 검증 지시서를 띄운 것은 다시 검증하려는 것이라 끝난 검증 뒤에는 늘 새로 연다. 대기열이나 루프가 같은 등록을 되풀이하는 것은 키로 막는다
export function registerEvents(events: readonly VerificationEvent[], pr: number | null, input: RegisterInput): VerificationEvent[] {
  const { source, key, reason, by, assignee, at, newId } = input
  const state = verificationState(events, pr)
  if (source === "verify-spec" && verifySpecRegistered(events, key, assignee?.kind === "worker" ? assignee.dispatch : key)) return []
  const same = requestsOf(events, source, key).filter((event) => event.pr === pr)
  if (source === "ready" ? same.some((event) => event.round === state.round && state.status !== "cancelled") : same.length > 0) return []
  const joins = source === "verify-spec" ? isOpen(state) : state.status !== "cancelled"
  const round = joins && state.round !== null ? state.round : newId()
  const common = { at, pr, round, ...(by ? { by } : {}) }
  const added: VerificationEvent[] = [{ id: newId(), ...common, type: "request", source, key, reason }]
  if (assignee) added.push({ id: newId(), ...common, type: "assign", assignee })
  return added
}

export type AssignInput = { assignee: Assignee; ended?: boolean; at: string; newId: () => string }

// 담당 dispatch 가 바뀌었을 때 붙일 사건(설계의 "담당자가 바뀌는 경로"). 대기와 진행이면 담당자만 적고, 중단이면 앞 요청을 이어 새 검증을 연다.
// 통과, 실패, 취소면 바꾸지 않는다. 바꿀 것이 없으면 빈 목록이다
export function assignEvents(events: readonly VerificationEvent[], pr: number | null, input: AssignInput): VerificationEvent[] {
  const { assignee, at, newId } = input
  const state = verificationState(events, pr)
  const ended = input.ended ? { ended: true as const } : {}
  const current = events.findLast((event) => event.type === "assign" && event.pr === pr && event.round === state.round)
  const known = sameAssignee(assignee, state.assignee)
  if (isOpen(state)) {
    if (known && (!input.ended || (current?.type === "assign" && current.ended))) return []
    return [{ id: newId(), at, pr, round: state.round!, type: "assign", assignee, ...ended }]
  }
  // 중단된 담당자를 다시 적는 것은 그 터미널에 다시 맡겼을 때뿐이다. 아니면 중단과 새 검증이 되풀이된다
  if (state.status !== "stopped" || (known && !input.ended)) return []
  const asked = events.findLast((event): event is RequestEvent => event.type === "request" && event.pr === pr && event.round === state.round)
  if (!asked) return []
  const round = newId()
  return [
    { id: newId(), at, pr, round, type: "request", source: asked.source, key: asked.key, reason: asked.reason },
    { id: newId(), at, pr, round, type: "assign", assignee, ...ended },
  ]
}

// 등록 번호(key)로 띄운 검증 worker 를 담당자로 적을 때 붙일 사건. 대기열에서 기다리는 동안 그 등록이 묶인 검증이 끝났을 수 있다.
// 지금 검증이 통과나 실패로 끝났으면 같은 번호로 새 검증을 연다. 담당자 없는 대기면 그 검증을 맡는다. 다른 검증을 다른 담당자가 하고 있거나 취소했으면 바꾸지 않는다
export function launchedEvents(events: readonly VerificationEvent[], pr: number | null, key: string, input: AssignInput): VerificationEvent[] {
  const asked = requestsOf(events, "verify-spec", key).filter((event) => event.pr === pr)
  if (asked.length === 0 || (pr !== null && lastMerge(events, pr)?.step === "done")) return []
  const { status, round, assignee } = verificationState(events, pr)
  if (status === "passed" || status === "failed") {
    const { at, newId } = input
    const common = { at, pr, round: newId() }
    return [
      { id: newId(), ...common, type: "request", source: "verify-spec", key, reason: asked[asked.length - 1].reason },
      { id: newId(), ...common, type: "assign", assignee: input.assignee, ...(input.ended ? { ended: true as const } : {}) },
    ]
  }
  return asked.some((event) => event.round === round) || assignee === null || status === "stopped" ? assignEvents(events, pr, input) : []
}

// 이 PR 에 독립 검증이 필요한지 한 번이라도 골랐는가. 고른 뒤 커밋이 붙어도 그대로다(스펙 REQ15)
export const hasChoice = (events: readonly VerificationEvent[] | null, pr: number): boolean => events?.some((event) => event.type === "choice" && event.pr === pr) ?? false

export const CHOICE_MISSING = "독립 검증이 필요한지 아직 고르지 않았다"

export type VerificationHold = { code: string; text: string; next: string }

const HOLD_TEXTS: Partial<Record<VerificationStatus, string>> = {
  waiting: "독립 검증을 기다린다. 맡은 담당자가 아직 없다",
  running: "독립 검증이 진행 중이다",
  failed: "독립 검증을 통과하지 못했다. 고친 뒤 다시 검증해야 한다",
  stopped: "독립 검증이 결과 없이 끝났다. 다시 검증해야 한다",
}

// 사건만으로 정해지는 보류 이유. 통과면 null 이고, 그 커밋이 지금도 유효한지는 커밋 판정이 정한다
export function verificationHold(events: readonly VerificationEvent[] | null, pr: number): VerificationHold | null {
  if (events === null) return null
  if (hasUnlinked(events)) return { code: "verification-unlinked", text: "독립 검증 기록이 아직 PR 에 연결되지 않았다", next: code(VERIFICATION_COMMANDS.status(String(pr))) }
  const state = verificationState(events, pr)
  const found = HOLD_TEXTS[state.status]
  return found ? { code: `verification-${state.status}`, text: found, next: verificationNext(state, String(pr)) ?? code(VERIFICATION_COMMANDS.status(String(pr))) } : null
}

// 머지 직전에 다시 읽은 기록이 판정에 쓴 것과 같은가. 사건은 끝에만 붙고 번호를 채우는 것만 예외라 id 와 pr 을 본다
export function sameEvents(a: readonly VerificationEvent[] | null, b: readonly VerificationEvent[] | null): boolean {
  const key = (events: readonly VerificationEvent[] | null) => JSON.stringify((events ?? []).map((event) => [event.id, event.pr]))
  return key(a) === key(b)
}

export function lastMerge(events: readonly VerificationEvent[], pr: number): (VerificationEvent & { type: "merge" }) | null {
  return events.findLast((event): event is VerificationEvent & { type: "merge" } => event.type === "merge" && event.pr === pr) ?? null
}
