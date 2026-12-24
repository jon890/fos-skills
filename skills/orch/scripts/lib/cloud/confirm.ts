// 클라우드 세션이 일을 시작했는지의 판단. 세션 주소가 나와도 첫 응답 없이 멈추는 일이 있어, 원격에 지시서의 브랜치가 생긴 것을 시작의 신호로 본다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「시작 확인과 다시 시도」.
//
// 신호  보낸 본문(prompt.ts)의 첫 지시가 브랜치를 만들어 바로 push 하게 한다. 그 지시를 보낸 기록에만 startSignal 을 적는다.
//       이 칸이 없는 옛 기록은 확인하지 않고 30분 알림만 한다.
// 확인  원격에서 브랜치를 본 시각을 startSeenAt 에 적는다. PR 을 찾으면 상태가 바뀌어 기다리지 않는다.
// 시도  시작하고 START_GRACE_MS 뒤부터 RETRY_GAP_MS 간격으로 MAX_RETRIES 번이다. 글을 보내는 일은 resend.ts, 언제 보낼지의 확인은 loop/steps/cloud-notices.ts 가 맡는다.
// 멈춤  시작을 확인한 뒤 STALL_MS 동안 새 커밋도 PR 도 없으면 이어서 하라는 글을 한 번 보내고, NUDGE_WAIT_MS 가 더 지나도 그대로면 메인에게 알린다.
//       두 시간의 근거는 같은 문서의 「시작한 뒤 멈춘 세션」에 있다.
// 지시  PR 의 문제(CI 실패, 충돌, 리뷰)를 그 세션에 다시 보낼지도 여기서 정한다(orderStep). 설계: 같은 문서의 「도는 세션에 보내는 지시」.
// 시각과 기록만 보는 순수 함수다. records.ts 가 이 파일을 불러오므로, 순환하지 않게 판단에 쓰는 칸만 여기 적는다.

export const START_GRACE_MS = 10 * 60_000
export const RETRY_GAP_MS = 10 * 60_000
export const MAX_RETRIES = 3
// 루프가 멈춘 저장소의 기록은 시도 횟수가 늘지 않는다. 이 시간이 지나면 새 시작을 막는 데 쓰지 않는다
export const SUSPECT_MAX_MS = 3 * 60 * 60_000

export type CloudRetry = { count: number; at: number; result: string }
type StartRow = { state: string; startedAt: number; launchedAt: number | null; startSignal?: true; startSeenAt?: number; retry?: CloudRetry }

const launched = (row: StartRow): number => row.launchedAt ?? row.startedAt

// 신호를 기다리는 세션. 시도를 다 쓴 세션도 든다
export const unconfirmed = (row: StartRow): boolean => row.startSignal === true && row.startSeenAt === undefined && (row.state === "running" || row.state === "overdue")
export const retriesUsed = (row: StartRow): boolean => (row.retry?.count ?? 0) >= MAX_RETRIES

// 신호가 없을 때 다음 판단을 할 시각. 시도가 남았으면 다시 시도하고, 다 썼으면 알린다. 기다리는 세션이 아니면 null 이다
export const nextCheckAt = (row: StartRow): number | null => (unconfirmed(row) ? (row.retry ? row.retry.at + RETRY_GAP_MS : launched(row) + START_GRACE_MS) : null)
export const retryDue = (row: StartRow, now: number): boolean => !retriesUsed(row) && now >= (nextCheckAt(row) ?? Infinity)
export const gaveUp = (row: StartRow, now: number): boolean => retriesUsed(row) && now >= (nextCheckAt(row) ?? Infinity)

// 새 시작을 정할 때의 갈래. waiting 은 첫 신호를 기다리는 중, suspect 는 시작하지 못한 것으로 의심하는 중이다.
// 나머지(null)는 새 시작을 막지 않는다: 시작을 확인했거나, 옛 기록이거나, 시도를 다 썼거나, SUSPECT_MAX_MS 가 지났다
export function startPhase(row: StartRow, now: number): "waiting" | "suspect" | null {
  if (row.state === "starting") return "waiting"
  if (!unconfirmed(row) || retriesUsed(row)) return null
  const age = now - launched(row)
  if (age < START_GRACE_MS) return "waiting"
  return age < SUSPECT_MAX_MS ? "suspect" : null
}

// ---- 시작한 뒤 멈춘 세션 ----

export const STALL_MS = 30 * 60_000
export const NUDGE_WAIT_MS = 20 * 60_000

// 멈춘 것으로 의심해 보낸 글. 새 커밋을 보면 지운다
export type CloudNudge = { at: number; result: string }
type WorkRow = StartRow & { branchHead?: { sha: string; at: number }; nudge?: CloudNudge }

// 시작을 확인했고 아직 PR 을 모르는 작업. 기한이 지난 작업도 든다
export const working = (row: StartRow): boolean => row.startSeenAt !== undefined && (row.state === "running" || row.state === "overdue")
export const stalled = (row: WorkRow, now: number): boolean => working(row) && row.branchHead !== undefined && now - row.branchHead.at >= STALL_MS
export const nudgeDue = (row: WorkRow, now: number): boolean => stalled(row, now) && row.nudge === undefined
export const nudgeFailed = (row: WorkRow, now: number): boolean => stalled(row, now) && row.nudge !== undefined && now - row.nudge.at >= NUDGE_WAIT_MS

// ---- 도는 세션에 보내는 지시 ----

// 같은 종류의 문제를 한 PR 에 보내는 횟수. 풀린 것을 보면 처음부터 센다
export const MAX_ORDERS = 2
// 보낸 뒤 새 커밋을 기다리는 시간
export const ORDER_GAP_MS = 60 * 60_000
// 새 커밋이 올라온 뒤 충돌과 리뷰가 풀리기를 기다리는 시간. 세션이 push 를 나눠 하거나 push 한 뒤에 스레드를 해결로 바꾼다
export const SETTLE_MS = 10 * 60_000

export type ProblemKind = "ci" | "conflict" | "review"
export type OrderKind = "main" | ProblemKind
// unknown 은 갔는지 모르는 것이다. 보내다 루프가 멈춘 기록도 여기 든다
export type OrderOutcome = "sent" | "failed" | "unknown"
export type CloudOrder = { kind: OrderKind; at: number; outcome: OrderOutcome; result: string }
// head 는 보낼 때의 PR HEAD, movedAt 은 그 뒤 다른 HEAD 를 처음 본 시각, threads 는 보낸 리뷰 스레드다.
// unread 는 작성자의 권한을 읽지 못해 이 지시에 넣지 못한 스레드다. 읽으면 횟수를 늘리지 않고 이어서 보낸다.
// sentAt 은 스레드마다 마지막으로 보낸 시각이다. 없는 옛 기록은 at 을 쓴다.
// noted 는 더 보내지 않기로 한 뒤 메인에게 알린, 세션에 보내지 않은 스레드다. 같은 스레드를 두 번 알리지 않는다.
// reported 는 보내지 못한 이유를, told 는 더 보내지 않는다는 것을 메인에게 알렸다는 표시다
export type CloudProblem = Omit<CloudOrder, "kind"> & {
  head: string
  count: number
  movedAt?: number
  threads?: string[]
  sentAt?: Record<string, number>
  unread?: string[]
  noted?: string[]
  reported?: true
  told?: true
}

// 남아 있는 문제를 지금 어떻게 할지. send 는 세션에 보내기, tell 은 그만 보내고 메인에게 알리기, told 는 이미 알린 것이다. settleMs 는 새 HEAD 를 본 뒤 기다릴 시간이다
export function orderStep(seen: CloudProblem | undefined, head: string, now: number, settleMs = 0): "send" | "tell" | "told" | "wait" {
  if (!seen) return "send"
  if (seen.told) return "told"
  const due = seen.head === head ? now - seen.at >= ORDER_GAP_MS : now - (seen.movedAt ?? now) >= settleMs
  if (!due) return "wait"
  return seen.count >= MAX_ORDERS ? "tell" : "send"
}

const ORDER_NAMES: Record<OrderKind, string> = { main: "메인", ci: "CI 실패", conflict: "충돌", review: "리뷰" }
const OUTCOMES: Record<OrderOutcome, string> = { sent: "보냄", failed: "보내지 못함", unknown: "갔는지 모름" }
export const orderText = (order: CloudOrder): string =>
  `마지막 지시 ${ORDER_NAMES[order.kind]} ${new Date(order.at).toISOString()} ${OUTCOMES[order.outcome]}${order.outcome === "sent" ? "" : `(${order.result})`}`

// 목록에 보일 글. 아직 의심할 때가 아니면 null 이다
export function startText(row: StartRow, now: number): string | null {
  if (!unconfirmed(row) || now - launched(row) < START_GRACE_MS) return null
  const tried = `시도 ${row.retry?.count ?? 0}/${MAX_RETRIES}`
  return `시작 확인 안 됨(${retriesUsed(row) ? `${tried}, 마지막 결과: ${row.retry?.result}` : `${tried}, 다음 ${new Date(nextCheckAt(row)!).toISOString()}`})`
}
