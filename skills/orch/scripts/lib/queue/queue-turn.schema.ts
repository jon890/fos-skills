// store/merge/queue-turn/<pid>.json 의 형식. 쓰는 곳은 lib/queue/queue-turn.ts 고, 읽는 곳은 그 파일과 lib/board-queries/board-merge-queue.ts 다.
// 누가 큐를 걸었든 머지 큐가 쓴다. 상주 루프는 AUTO-MERGE-HELD, QUEUE-DROPPED 줄과 최신화 판정에, 보드는 머지 큐 칸에 읽는다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/queue-turn/<pid>.json",
  summary: "머지 큐 프로세스 하나의 남은 PR, 지금 차례와 단계, 이번 실행에서 뺀 PR 을 적는다.",
  cleanup: "머지 큐는 지우지 않는다. pid 의 명령줄이 머지 큐가 아니게 된 뒤의 틱이 뺀 PR 을 루프 로그에 옮겨 알린 뒤 지운다.",
}

// 큐에서 뺀 PR
export type Held = {
  pr: number
  // 뺀 이유. STOP, CONFLICT, SKIP 줄의 본문이다
  reason: string
}

export type QueueTurn = {
  // 머지 큐 프로세스. 파일 이름의 pid 와 같아야 읽는다
  pid: number
  // 아직 끝나지 않은 PR 번호. 큐의 순서이고 차례 PR 이 맨 앞이다. 머지했거나 뺀 PR 은 들지 않는다
  prs: number[]
  // 차례 PR. 큐가 PR 을 보기 전과 마지막 PR 뒤에는 null 이다
  pr: number | null
  // 차례 PR 의 단계 이름(lib/queue/queue-turn.ts 의 TURN_PHASES). 끝나면 `끝` 이다
  phase: string
  // 그 단계를 시작한 시각(ISO 8601 UTC)
  since: string
  // 이번 실행에서 큐에서 뺀 PR. 옛 기록에 없으면 빈 목록으로 읽는다
  held: Held[]
  // GitHub API 한도가 풀리기를 기다리는 동안에만 있다. 이대로 큐가 끝나면 조용히 빠지는 PR 과 이유다.
  // 끝난 큐의 기록을 읽을 때 held 에 합친다(finishedTurns). 도는 큐는 다시 판정하므로 held 로 알리지 않는다
  waiting?: Held[]
  // 실행 당시 정리 인자(--sweep-arg --run)의 Run. 옛 기록과 Run 없이 띄운 큐에는 필드가 없다.
  // 읽는 쪽은 필드가 없으면 그 큐가 어느 Run 의 것인지 확인하지 못한 것으로 본다. 빈 문자열이나 설정 값으로 채우지 않는다
  run?: string
  // 이 큐가 독립 검증 보류를 지키면 1 이다. 이 칸이 없는 옛 큐는 검증 기록을 보지 않고 머지한다
  verification?: 1
}

const heldRows = (raw: unknown): Held[] =>
  Array.isArray(raw) ? raw.filter((h): h is Held => typeof h === "object" && h !== null && Number.isInteger((h as Held).pr) && typeof (h as Held).reason === "string") : []

// pid, prs, pr, phase, since 가운데 하나라도 틀리면 null 이다. held 와 waiting 은 틀린 항목만 빼고, 나머지 선택 칸은 값이 다르면 없는 것으로 읽는다
export function parseQueueTurn(value: unknown): QueueTurn | null {
  if (!isObject(value)) return null
  const row = value
  if (!Number.isInteger(row.pid) || !Array.isArray(row.prs) || !row.prs.every((n) => Number.isInteger(n))) return null
  if (!(row.pr === null || Number.isInteger(row.pr)) || typeof row.phase !== "string" || typeof row.since !== "string") return null
  const turn: QueueTurn = { pid: row.pid as number, prs: row.prs as number[], pr: row.pr as number | null, phase: row.phase, since: row.since, held: heldRows(row.held) }
  const waiting = heldRows(row.waiting)
  if (waiting.length > 0) turn.waiting = waiting
  if (typeof row.run === "string" && row.run) turn.run = row.run
  if (row.verification === 1) turn.verification = 1
  return turn
}
