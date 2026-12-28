// store/workers/cloud-sessions.json 의 형식. 클라우드 세션에서 도는 작업과 끝난 작업의 배열이다.
// 읽고 쓰는 일과 상태 전이는 records.ts 가 소유하고 다른 모듈은 이 파일을 직접 쓰지 않는다. 고칠 때는 옆의 cloud-sessions.json.lock 을 잡는다.
// 세션 주소가 들어 있어 공개하는 글에 옮기지 않는다.
//
// 칸을 더해도 옛 기록을 그대로 읽게 선택 칸(`?`)으로 둔다. 읽을 때 모르는 칸은 보지 않고, 고쳐 쓴 뒤에도 그대로 남는다.
import { isObject } from "../../core/json.ts"
import type { LaunchWait } from "../launch/launch-wait-row.ts"
import type { InputSize } from "../launch/work-assignments.schema.ts"

export const STORED = {
  path: "store/workers/cloud-sessions.json",
  summary: "클라우드 작업의 제공자, 상태, PR과 알림, Claude 세션 주소와 추가 지시, Codex 실행 결과와 답의 설명, PR 생성 시도, 인계를 기록한다.",
  cleanup: "지우지 않는다. 끝나지 않은 작업은 `orch worker cloud-done --id <id>` 로 끝낸다.",
}

// 상태의 뜻과 전이는 records.ts 의 머리 주석에 있다
export type CloudState = "starting" | "running" | "overdue" | "pr-open" | "ended"
const STATES: readonly string[] = ["starting", "running", "overdue", "pr-open", "ended"] satisfies CloudState[]

// PR 의 CI 결과. 첫 결과를 알린 뒤에는 다시 실패했을 때만 바꾼다. checks 는 실패한 체크의 이름이다
// 옛 기록과 닫힌 PR 의 판정에는 커밋이 없을 수 있다.
export type CloudCi = { state: "passed" | "failed" | "pending"; checks: string[]; head?: string }

// PR 을 이 작업의 것으로 본 근거. mark 는 본문에 한 줄로 있는 작업 표시, address 는 본문에 있던 이 세션의 주소, branch 는 그 밖(브랜치 이름과 만든 시각, 글 안에 든 표시)이다.
// branch 는 상대 인스턴스의 PR 일 수 있어 추적과 알림에만 쓰고 담당 판정(loop/pr-ownership.ts)에는 쓰지 않는다.
// branch 인 기록의 PR 번호는 자기 표시나 세션 주소가 있는 PR 이 나타나면 바뀔 수 있다
export type PrBasis = "mark" | "address" | "branch"
const BASES: readonly unknown[] = ["mark", "address", "branch"] satisfies PrBasis[]

// 시작 신호가 없어 글을 다시 보낸 횟수와 마지막 시각(ms), 그 결과
export type CloudRetry = { count: number; at: number; result: string }
// 멈춘 것으로 의심해 보낸 글의 시각(ms)과 결과
export type CloudNudge = { at: number; result: string }

export type ProblemKind = "ci" | "conflict" | "review"
export type OrderKind = "main" | ProblemKind
// unknown 은 갔는지 모르는 것이다. 보내다 루프가 멈춘 기록도 여기 든다
export type OrderOutcome = "sent" | "failed" | "unknown"
export type CloudOrder = {
  kind: OrderKind
  // 보낸 시각(ms)
  at: number
  outcome: OrderOutcome
  // 사람이 읽을 결과
  result: string
  // 이 지시에 앞서 보냈거나 갔는지 모르는 지시의 시각(ms). 이 지시가 실패하면 남은 것 가운데 가장 늦은 시각을 센다.
  // 없으면 앞서 보낸 것이 없거나, 이 지시가 실패하지 않아 지웠거나, 이 칸이 생기기 전의 기록이다
  earlier?: number[]
}

export type CloudProblem = Omit<CloudOrder, "kind" | "earlier"> & {
  // 보낼 때의 PR HEAD
  head: string
  // 이 문제를 보낸 횟수
  count: number
  // 보낸 뒤 다른 HEAD 를 처음 본 시각(ms)
  movedAt?: number
  // 보낸 리뷰 스레드의 id
  threads?: string[]
  // 스레드마다 마지막으로 보낸 시각(ms). 없는 옛 기록은 at 을 쓴다
  sentAt?: Record<string, number>
  // 작성자의 권한을 읽지 못해 이 지시에 넣지 못한 스레드. 읽으면 횟수를 늘리지 않고 이어서 보낸다
  unread?: string[]
  // 더 보내지 않기로 한 뒤 메인에게 알린, 세션에 보내지 않은 스레드. 같은 스레드를 두 번 알리지 않는다
  noted?: string[]
  // 보내지 못한 이유를 메인에게 알렸다
  reported?: true
  // 더 보내지 않는다는 것을 메인에게 알렸다
  told?: true
  // 더 보내지 않기로 한 때의 PR HEAD. 보드 창이 그 뒤에 새 커밋이 왔는지 보는 데 쓴다. 이 칸이 생기기 전의 기록에는 없다
  toldHead?: string
}

export type CloudPass = {
  // 판단할 때의 PR HEAD
  head: string
  at: number
  // 그때 본 값. 같은 값을 틱마다 다시 조회하지 않는다
  mark: string
  // 세션에 보내지 않은 이유
  why: string
  // 리뷰 작성자의 권한을 읽지 못한 이유. 있으면 더 짧은 간격(confirm.ts 의 SETTLE_MS)으로 다시 조회한다
  unread?: string
}

// 시각은 모두 밀리초다
export type CodexProgress = {
  slug: string
  start: string
  sessionAt?: number
  turnAt?: number
  finishedAt?: number
  hasDiagnostic?: boolean
  result?: "done" | "decision" | "stopped" | "invalid"
  // 답에 적힌 커밋. 완료 답에는 늘 있고, 결정 필요와 중단 답에는 push 한 커밋이 있을 때만 있다
  head?: string
  // 결정 필요나 중단 답의 head 가 원격 작업 브랜치의 마지막 커밋인지 맥에서 확인한 결과
  headRemote?: "일치" | "불일치" | "미확인"
  // 완료 답의 설명. 환경 값, 식별자, 주소를 가린 뒤 남긴다(codex-text.ts)
  text?: { title?: string; summary?: string; checks?: string }
  intentAt?: number
  handoff?: string
  remote?: "있음" | "없음" | "미확인"
  ciHead?: string
  conflictHead?: string
  reviewHead?: string
  reviews?: string[]
  late?: boolean
  merged?: boolean
}

export type CloudRecord = {
  provider?: "claude" | "codex"
  codex?: CodexProgress
  // 대기 항목의 id. 세션 이름(orch-<id>)과 PR 본문의 표시에 쓴다
  id: string
  state: CloudState
  // 지시서의 경로
  spec: string
  title: string
  // 지시서의 브랜치. PR 을 찾으면 그 PR 의 실제 브랜치로 고친다
  branch: string
  // 지시서가 요청한 모델과 effort
  model: string
  effort: string | null
  // 세션이 PR 본문에 적은 실제 모델과 effort. null 은 모름이다
  actual: { model: string; effort: string | null } | null
  // 자리를 잡은 시각
  startedAt: number
  // 터미널을 열기 직전의 시각. null 이면 세션이 없다
  launchedAt: number | null
  // PR 을 찾은 시각
  prAt: number | null
  // Draft 였던 PR 을 마지막으로 Ready 가 된 뒤 처음 본 시각. null 이면 마지막으로 본 PR 이 Draft 다. 없으면 Draft 인 것을 본 적이 없거나 이 칸이 생기기 전의 기록이라 prAt 을 쓴다.
  // 첫 CI 결과를 알린 뒤에는 고치지 않는다
  readyAt?: number | null
  // 지시서의 pr_base. 세션에 이 브랜치를 base 로 PR 을 열라고 시켰다. 지시서에 없으면 이 칸도 없다
  base?: string
  // 마지막으로 본 PR 의 base. 닫힌 뒤에는 이 브랜치의 이력에서 머지를 찾는다
  prBase?: string
  endedAt: number | null
  // 세션을 시작한 Orca 터미널의 handle
  terminal: string | null
  // 세션 주소. 읽지 못했으면 null 이다
  url: string | null
  pr: number | null
  // 없으면 이 칸이 생기기 전의 기록이다. 클라우드 PR 찾기(loop/steps/cloud-prs.ts)가 다음 틱에 채운다
  prBy?: PrBasis
  // 보드 항목과, 아직 보드에 연결하지 못한 이슈 기록의 이름(lib/board/issues.ts 의 key)
  item: string | null
  issueKey: string | null
  // 보드 항목을 만들지 못했다. 다음 틱에 다시 만든다. 보드에 두지 않는 작업이면 false 다
  itemPending: boolean
  // 지시서에 적힌 브랜치. branch 를 PR 의 실제 이름으로 고친 뒤에도 보드의 옛 이름을 알아본다
  specBranch: string
  // PR 번호를 보드에 적었는지
  prOnBoard: boolean
  // 이 작업의 PR 로 보드에 자동으로 적은 번호. 클라우드 PR 찾기나 보드 동기화(noteSyncedPr)가 적고, 보드 동기화는 PR 을 찾기 전에도 적는다. 적기 전부터 보드에 있던 번호는 사람이 적었을 수 있어 이 칸에 두지 않는다.
  // oldPr 가 있는 동안에는 바꾸지 않는다. 옛 번호를 떼지 못했을 때 이 작업이 적은 것인지 다시 가려야 한다.
  // 보드를 맞추고 oldPr 를 지울 때 새 번호를 자동으로 적었으면 새 번호로 바꾸고, 아니면 함께 지운다
  boardPr?: number
  // 번호를 바꾸기 전의 PR(movePr)이나, PR 을 찾기 전에 보드 동기화가 적은 다른 PR(foundPr). 메인이 끝낸 기록의 번호를 바꿀 때는 남기지 않는다.
  // 보드에서 새 번호로 바꿨거나, 바꾸지 못한 이유를 알렸거나, 끝난 작업의 보드 일을 그만두면 지운다
  oldPr?: { number: number; branch: string }
  // 알림을 받을 Run
  run: string | null
  ci: CloudCi | null
  // 새 CI 판정을 못 내 첫 실패 알림을 미루기 시작한 PR, 커밋, 시각
  ciDeferred?: { pr: number; head: string; at: number }
  // 알림마다 다시 보내지 않는다는 표시. 보내지 못하면 적지 않는다. 다른 알림이 같은 일을 이미 알리면 보내지 않고도 적는다
  notified: {
    handoff?: true
    late?: true
    // 시작했다
    start?: true
    // 첫 CI 결과나, CI 를 알리기 전에 닫힌 PR
    ci?: true
    // PR 의 CI 가 오래 끝나지 않는다. Draft 에서 Ready 로 바뀌면 지워 한 번 더 알릴 수 있게 한다
    ciWait?: true
    // 시작한 지 오래됐는데 원격에 브랜치도 PR 도 없다
    quiet?: true
    // 이어서 하라고 보낸 뒤에도 새 커밋이 없다
    idle?: true
    // 기한이 지났는데 PR 이 없다
    overdue?: true
    // 시작하지 못했다. 클라우드에서만 시작하는 작업(row.cloudOnly)은 알리지 않고 바로 적는다. 되풀이해 실패하면 대기열 단계가 알린다
    failed?: true
    // PR 의 base 가 지시서와 다르다
    base?: true
  }
  // 기한이 지난 뒤 닫힌 PR 까지 든 목록에서 PR 을 찾지 못한 마지막 시각
  closedCheckedAt?: number
  // PR 을 모르는 동안 이 작업의 것이 아니라고 본 PR 번호. 열린 목록에 있었거나 닫힌 PR 까지 든 목록과 대조했다. 머지돼도 다시 조회하지 않는다
  seenPrs?: number[]
  // 첫 지시로 브랜치를 먼저 push 하게 했다는 표시. 시작 확인(confirm.ts)이 본다. 없으면 옛 기록이라 확인하지 않는다
  startSignal?: true
  // 원격에서 그 브랜치를 처음 본 시각
  startSeenAt?: number
  retry?: CloudRetry
  // 다시 시도를 다 쓴 작업이나, 시작을 확인한 뒤 PR 을 기다리는 작업의 브랜치를 마지막으로 fetch 한 시각. 실패한 fetch 도 적는다. 틱마다 프로세스가 달라 기록에 둔다
  branchCheckedAt?: number
  // 원격 작업 브랜치의 마지막 커밋과 그것을 처음 본 시각
  branchHead?: { sha: string; at: number }
  // 그 커밋에서 멈춘 것으로 의심해 이어서 하라고 보낸 글. 새 커밋을 보면 notified.idle 과 함께 지운다
  nudge?: CloudNudge
  // 세션을 시작한 Orca 계정의 id. 없으면 이 칸이 생기기 전의 기록이다. 메일 주소는 적지 않는다
  account?: string
  // 도는 세션에 마지막으로 보낸 지시. 본문은 적지 않는다
  order?: CloudOrder
  // 종류마다 세션에 보낸 PR 의 문제. 풀린 것을 보면 지운다
  problems?: Partial<Record<ProblemKind, CloudProblem>>
  // 문제는 있지만 지금 세션에 보내지 않기로 한 판단. 세션이 고칠 것이 없거나, 이미 보냈거나, 더 보내지 않기로 했을 때다
  passes?: Partial<Record<ProblemKind, CloudPass>>
  // 보낸 뒤 PR 작성자가 답글을 단 리뷰 스레드의 id. 메인에게 알렸고 다시 보내지 않는다
  answered?: string[]
  // 담당 저장소에서 PR 의 충돌과 리뷰를 마지막으로 본 시각. 브랜치 이름만으로 찾은 PR 이 닫혀 끝난 기록에는 자기 PR 을 찾으려고 열린 PR 목록을 마지막으로 읽은 시각을 적는다
  openCheckedAt?: number
  // 세션이 없어 항목을 되돌린 이유
  failure: string | null
  // 끝난 이유. 도는 작업에는 세션 주소를 읽지 못한 이유를 적는다
  note: string | null
  // 되돌릴 대기 항목의 사본. returning 이면 아직 대기 목록에 넣지 않았다
  row: LaunchWait
  returning: boolean
  // 되돌릴 때 클라우드의 차례를 지킨다. 보내기 직전에 띄울 모델이 바뀌어 다시 준비할 항목이다
  again?: true
  // 시작할 때 지시서에서 읽어 둔 값. PR 이 끝나 처리 기록을 쓸 때 쓴다(lib/usage/routing-cloud.ts). 이 칸이 생기기 전의 기록에는 없다
  work?: CloudWork
  // 지난 PR 을 처리 기록에 채우려고 마지막으로 본 시각(ms). 훑기가 오래 안 본 작업부터 본다
  routingTriedAt?: number
}

// task_row 는 모델 선택 표의 행 id, input_size 는 맡기기 전 크기, model 은 계열 이름을 시작한 때의 세대로 푼 요청 모델이다
export type CloudWork = { task_row: string | null; input_size: InputSize; model: string }

const text = (value: unknown): value is string => typeof value === "string"
const maybe = (check: (value: unknown) => boolean) => (value: unknown) => value === null || check(value)
const time = (value: unknown) => typeof value === "number" && Number.isFinite(value)
const optional = (check: (value: unknown) => boolean) => (value: unknown) => value === undefined || check(value)
const sentOrder = (value: unknown) => isObject(value) && time(value.at) && text(value.outcome) && text(value.result)
const each = (check: (value: unknown) => boolean) => optional((all) => isObject(all) && Object.values(all).every(check))
const texts = optional((all) => Array.isArray(all) && all.every(text))

const problem = (value: unknown) =>
  sentOrder(value) &&
  isObject(value) &&
  text(value.head) &&
  time(value.count) &&
  optional(time)(value.movedAt) &&
  optional(text)(value.toldHead) &&
  texts(value.threads) &&
  texts(value.unread) &&
  texts(value.noted) &&
  each(time)(value.sentAt)

const pass = (value: unknown) => isObject(value) && text(value.head) && time(value.at) && text(value.mark) && text(value.why) && optional(text)(value.unread)

function validCodex(row: Record<string, unknown>): boolean {
  const c = row.codex
  if (row.provider !== "codex") return (row.provider === undefined || row.provider === "claude") && c === undefined
  return (
    isObject(c) &&
    text(c.slug) &&
    text(row.base) &&
    text(c.start) &&
    /^[a-f0-9]{40}$/.test(c.start) &&
    [c.sessionAt, c.turnAt, c.finishedAt, c.intentAt].every(optional(time)) &&
    optional(text)(c.handoff) &&
    (c.result === undefined || ["done", "decision", "stopped", "invalid"].includes(String(c.result))) &&
    (c.result !== "done" || (text(c.head) && /^[a-f0-9]{40}$/.test(c.head) && time(c.turnAt) && time(c.finishedAt))) &&
    texts(c.reviews) &&
    (c.text === undefined || (isObject(c.text) && [c.text.title, c.text.summary, c.text.checks].every(optional(text)))) &&
    [c.ciHead, c.conflictHead, c.reviewHead].every(optional(text)) &&
    [c.late, c.merged, c.hasDiagnostic].every(optional((v) => typeof v === "boolean")) &&
    (c.remote === undefined || ["있음", "없음", "미확인"].includes(String(c.remote))) &&
    (c.headRemote === undefined || ["일치", "불일치", "미확인"].includes(String(c.headRemote)))
  )
}

function valid(row: unknown): row is CloudRecord {
  return (
    isObject(row) &&
    validCodex(row) &&
    [row.id, row.spec, row.title, row.branch, row.model].every(text) &&
    STATES.includes(row.state as string) &&
    time(row.startedAt) &&
    [row.launchedAt, row.prAt, row.endedAt, row.pr].every(maybe(time)) &&
    [row.effort, row.terminal, row.url, row.item, row.issueKey, row.run, row.failure, row.note].every(maybe(text)) &&
    maybe(isObject)(row.actual) &&
    maybe(isObject)(row.ci) &&
    optional((wait) => isObject(wait) && time(wait.pr) && text(wait.head) && time(wait.at))(row.ciDeferred) &&
    isObject(row.notified) &&
    optional(maybe(time))(row.readyAt) &&
    (row.closedCheckedAt === undefined || time(row.closedCheckedAt)) &&
    (row.seenPrs === undefined || (Array.isArray(row.seenPrs) && row.seenPrs.every(time))) &&
    (row.startSignal === undefined || row.startSignal === true) &&
    (row.startSeenAt === undefined || time(row.startSeenAt)) &&
    (row.retry === undefined || (isObject(row.retry) && time(row.retry.count) && time(row.retry.at) && text(row.retry.result))) &&
    (row.branchCheckedAt === undefined || time(row.branchCheckedAt)) &&
    optional((head) => isObject(head) && text(head.sha) && time(head.at))(row.branchHead) &&
    optional((sent) => isObject(sent) && time(sent.at) && text(sent.result))(row.nudge) &&
    optional(text)(row.account) &&
    [row.base, row.prBase].every(optional(text)) &&
    optional((by) => BASES.includes(by))(row.prBy) &&
    optional(time)(row.boardPr) &&
    optional((again) => again === true)(row.again) &&
    optional((old) => isObject(old) && time(old.number) && text(old.branch))(row.oldPr) &&
    optional((order) => sentOrder(order) && isObject(order) && text(order.kind) && optional((all) => Array.isArray(all) && all.every(time))(order.earlier))(row.order) &&
    each(problem)(row.problems) &&
    each(pass)(row.passes) &&
    texts(row.answered) &&
    optional(time)(row.openCheckedAt) &&
    optional((work) => isObject(work) && maybe(text)(work.task_row) && isObject(work.input_size) && text(work.model))(row.work) &&
    optional(time)(row.routingTriedAt) &&
    isObject(row.row) &&
    row.row.id === row.id &&
    typeof row.returning === "boolean" &&
    typeof row.prOnBoard === "boolean" &&
    typeof row.itemPending === "boolean" &&
    text(row.specBranch)
  )
}

// 배열이 아니거나 형식이 틀린 기록이 하나라도 있으면 null 이다. 맞는 것만 골라 읽으면 빠진 작업을 다시 시작한다.
// 읽은 값을 그대로 돌려주므로 모르는 칸도 든다. 아는 칸 가운데 확인하지 않는 것은 아래와 같다.
// - actual, ci, notified 의 안쪽 칸과 row 의 id 말고 다른 칸
// - problems 의 reported 와 told, problems 와 passes 의 종류 이름
// - order 의 kind 와, order 와 problems 의 outcome 이 정한 값인지. 글인지만 본다
export function parseCloudRecords(value: unknown): CloudRecord[] | null {
  return Array.isArray(value) && value.every(valid) ? value : null
}
