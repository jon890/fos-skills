// 클라우드 세션이 일을 시작했는지의 판단. 세션 주소가 나와도 첫 응답 없이 멈추는 일이 있어, 원격에 지시서의 브랜치가 생긴 것을 시작의 신호로 본다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「시작 확인과 다시 시도」.
//
// 신호  보낸 본문(prompt.ts)의 첫 지시가 브랜치를 만들어 바로 push 하게 한다. 그 지시를 보낸 기록에만 startSignal 을 적는다.
//       이 칸이 없는 옛 기록은 확인하지 않고 30분 알림만 한다.
// 확인  원격에서 브랜치를 본 시각을 startSeenAt 에 적는다. PR 을 찾으면 상태가 바뀌어 기다리지 않는다.
// 시도  시작하고 START_GRACE_MS 뒤부터 RETRY_GAP_MS 간격으로 MAX_RETRIES 번이다. 글을 보내는 일은 resend.ts, 언제 보낼지의 확인은 loop/steps/cloud-notices.ts 가 맡는다.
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

// 목록에 보일 글. 아직 의심할 때가 아니면 null 이다
export function startText(row: StartRow, now: number): string | null {
  if (!unconfirmed(row) || now - launched(row) < START_GRACE_MS) return null
  const tried = `시도 ${row.retry?.count ?? 0}/${MAX_RETRIES}`
  return `시작 확인 안 됨(${retriesUsed(row) ? `${tried}, 마지막 결과: ${row.retry?.result}` : `${tried}, 다음 ${new Date(nextCheckAt(row)!).toISOString()}`})`
}
