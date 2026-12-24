// store/merge/auto-merge.json 의 형식. 읽고 쓰는 곳은 loop/steps/auto-merge.ts 다. 상태 옮기기(lib/state-move.ts)는 log 의 경로만 고친다.
// 정리(cleanup/steps/state.ts), 멈춘 PR 단계(loop/steps/stuck-prs.ts), 세션 마무리(session/remaining.ts), 보드(lib/board-queries/board-merge-queue.ts)는
// 쓰는 칸만 저마다의 조건으로 읽는다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/auto-merge.json",
  summary: "상주 루프의 자동 머지가 PR 마다 준비를 본 시각, 이미 걸거나 알린 것, 지금 도는 큐와 그 큐에 넘긴 PR 을 적는다.",
  cleanup:
    "닫히거나 머지된 PR 의 항목은 틱이 지운다. `blocked` 는 그 틱의 걸 후보에서 빠진 PR 의 항목도 지운다. `queue` 와 `joins` 의 항목은 그 pid 가 끝난 것을 본 틱이 `AUTO-MERGE-END` 를 쓰고 비운다. 넘긴 PR 을 머지하지 못했으면 그 PR 의 `tried` 도 지운다.",
}

export type Ready = {
  head: string
  // 그 HEAD 에서 준비를 처음 본 시각(ISO 8601 UTC, 아래 시각도 같다). 큐 순서의 준비 시각이다
  at: string
}

export type Blocked = {
  head: string
  // 더 낮은 번호의 마이그레이션을 기다리기 시작한 시각. HEAD 가 같으면 그대로 둔다
  since: string
  // `MIGRATION-BLOCKED` 를 알렸다
  fired: boolean
}

export type QueueRecord = {
  // 시작을 알렸다. false 면 시작 알림을 다시 보낸다. 옛 기록에는 없고 다시 보내지 않는다
  announced?: boolean
  // 띄운 merge-with-finish 프로세스
  pid: number
  // 그 프로세스의 출력을 쓰는 로그의 절대경로(auto-merge-log.schema.ts)
  log: string
  // 큐의 Run
  run: string
  // 건 PR 번호. 큐에 건 순서다
  prs: number[]
  // 건 시각. 건 PR 의 tried 와 같은 값이다
  at: string
}

// 도는 큐에 넘긴 PR 하나(loop/steps/auto-merge.ts 머리 주석의 '넘김')
export type JoinRecord = {
  // `merge-with-finish --join` 프로세스
  pid: number
  // 그 프로세스의 출력을 쓰는 로그의 절대경로(auto-merge-log.schema.ts)
  log: string
  // 받은 큐의 Run
  run: string
  pr: number
  // 판정한 HEAD
  head: string
  // 넘긴 시각. 그 PR 의 tried 와 같은 값이다
  at: string
}

export type AutoMergeState = {
  // PR 번호마다 판정을 통과한 HEAD
  ready: Record<string, Ready>
  // `<PR>@<HEAD>` 마다 건 시각. 같은 HEAD 는 다시 걸지 않는다. 큐가 독립 검증이나 로컬 변경 때문에 뺀 HEAD 는
  // 그 이유가 풀리고 건 지 10분이 지나면 다시 걸고 시각을 바꾼다(lib/verification/holds.ts 의 releasedForRetry).
  // 큐가 `QUEUE-DUP` 나 `QUEUE-CLAIM-FAIL` 로 걸지 못했거나 GitHub API 한도를 기다리다 끝났으면 판정받지 못한 PR 의 항목을 지워 다시 건다
  tried: Record<string, string>
  // `<PR>@<HEAD>` 마다 `MIGRATION-CLASH` 로 알린 이유. 이유가 바뀌면 다시 알린다
  clashes: Record<string, string>
  // `<PR>@<HEAD>` 마다 `AUTO-MERGE-NO-REVIEW` 를 쓴 시각. 같은 HEAD 는 다시 알리지 않는다
  unreviewed: Record<string, string>
  // PR 번호마다 `AUTO-MERGE-LOCAL-WORK` 를 쓴 시각. 로컬 변경이 없어지면 지운다. 그때까지 다시 알리지 않는다. 옛 기록에는 없다
  localWork: Record<string, string>
  // PR 번호마다 더 낮은 번호의 마이그레이션을 기다리는 상태
  blocked: Record<string, Blocked>
  // 루프가 건 큐 하나. 없으면 null
  queue: QueueRecord | null
  // 그 큐가 도는 동안 넘긴 PR. 옛 기록에는 없다
  joins: JoinRecord[]
}

// 형식이 맞는 항목만 남긴다
function pickEntries<T>(value: unknown, ok: (entry: unknown) => boolean): Record<string, T> {
  const found: Record<string, T> = {}
  if (isObject(value)) for (const [key, entry] of Object.entries(value)) if (ok(entry)) found[key] = entry as T
  return found
}

function queueRecord(value: unknown): QueueRecord | null {
  if (!isObject(value) || !Number.isInteger(value.pid) || typeof value.log !== "string" || typeof value.run !== "string" || typeof value.at !== "string") return null
  if (!Array.isArray(value.prs) || !value.prs.every((n) => Number.isInteger(n))) return null
  return { ...(typeof value.announced === "boolean" ? { announced: value.announced } : {}), pid: value.pid as number, log: value.log, run: value.run, prs: value.prs as number[], at: value.at }
}

function isJoinRecord(value: unknown): value is JoinRecord {
  return (
    isObject(value) &&
    Number.isInteger(value.pid) &&
    Number.isInteger(value.pr) &&
    typeof value.log === "string" &&
    typeof value.run === "string" &&
    typeof value.head === "string" &&
    typeof value.at === "string"
  )
}

// 객체가 아니면 빈 기록이고, 칸마다 형식이 틀린 항목만 뺀다. queue 는 하나라도 틀리면 null 이다
export function parseAutoMerge(value: unknown): AutoMergeState {
  const raw = isObject(value) ? value : {}
  const text = (entry: unknown) => typeof entry === "string"
  return {
    ready: pickEntries<Ready>(raw.ready, (e) => isObject(e) && typeof e.head === "string" && typeof e.at === "string"),
    tried: pickEntries<string>(raw.tried, text),
    clashes: pickEntries<string>(raw.clashes, text),
    unreviewed: pickEntries<string>(raw.unreviewed, text),
    localWork: pickEntries<string>(raw.localWork, text),
    blocked: pickEntries<Blocked>(raw.blocked, (e) => isObject(e) && typeof e.head === "string" && typeof e.since === "string" && typeof e.fired === "boolean"),
    queue: queueRecord(raw.queue),
    joins: Array.isArray(raw.joins) ? raw.joins.filter(isJoinRecord) : [],
  }
}
