// 다음 단계 알림의 중복과 사용 한도 뒤 재알림을 판단한다. 입출력은 호출자가 맡는다.
import { mergeWaitReference } from "./board-pr-reference.ts"

export const LIMITED_PAUSE_MS = 30 * 60_000
// 항목이나 PR 줄에 마지막으로 보낸 알림. 저장 형식은 lib/advance/step-ready.schema.ts 가 정한다
export type ReadyNotice = {
  // 알린 단계 글. 사건 꼬리표를 뗀 글이다
  step: string
  // plain 은 시각 대기가 풀려 할 차례가 된 표시 없는 단계다. 알림 기록에는 남기지 않고 푼 단계의 기록에 알렸다고 적는다(lib/advance/step-ready.ts)
  mark: "auto" | "ask" | "plain"
  // 알린 시각(ms)
  at: number
  // 다시 알리는 데 쓴 사용 한도 알림의 시각(ms). 다시 알린 적이 없으면 null 이다
  again: number | null
}
// key 는 알림 기록의 열쇠다. 없으면 항목 id 다. 한 항목에서 여러 알림이 나가는 PR 줄은 `<항목>#<줄 id>` 를 쓴다.
// kind 는 알림 종류다. 없으면 STEP-READY 다
// once 는 앞 사건이 끝나 바로 띄울 기능 단계 줄과 PR 줄이다. 표시는 auto 지만 worker·PR 상태를 보지 않고 글마다 한 번만 알린다
export type ReadyStep = {
  id: string
  key?: string
  kind?: string
  active: boolean
  done: boolean
  step: string | null
  mark: "auto" | "ask" | "wait" | "plain" | null
  busy: boolean | null
  launched: boolean
  once?: boolean
}

export function readyNotices(
  previous: Record<string, ReadyNotice>,
  steps: ReadyStep[],
  now: number,
  limitedAt: number | null,
): {
  records: Record<string, ReadyNotice>
  fire: Array<{ id: string; key: string; kind: string; notice: ReadyNotice }>
} {
  const records: Record<string, ReadyNotice> = {}
  const fire: Array<{ id: string; key: string; kind: string; notice: ReadyNotice }> = []
  for (const row of steps) {
    const key = row.key ?? row.id
    const before = previous[key]
    if (row.done) continue
    const gated = row.mark === "auto" && !row.once
    // 목록을 읽지 못한 auto 는 앞 기록도 바꾸지 않는다.
    if (gated && row.busy === null) {
      if (before) records[key] = before
      continue
    }
    if (before && before.step === row.step) records[key] = before
    if (!row.active || !row.step || (row.mark !== "auto" && row.mark !== "ask" && row.mark !== "plain")) continue
    if (gated && row.busy) continue
    const same = before?.step === row.step
    const again = same && gated && !row.launched && limitedAt !== null && now - limitedAt >= LIMITED_PAUSE_MS && before.at < limitedAt + LIMITED_PAUSE_MS && before.again !== limitedAt
    if (same && !again) continue
    fire.push({ id: row.id, key, kind: row.kind ?? "STEP-READY", notice: { step: row.step, mark: row.mark, at: now, again: again ? limitedAt : null } })
  }
  // fire 는 아직 전송 전이다. 호출자는 성공한 알림만 records 에 넣는다.
  return { records, fire }
}

// 머신 로컬 시간. 날짜를 자동 보정하는 Date 동작을 받아들이지 않는다.
export function waitTimeMs(condition: string | null): number | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(condition ?? "")
  if (!parts) return null
  const [year, month, day, hour, minute] = parts.slice(1).map(Number)
  const date = new Date(0)
  date.setFullYear(year, month - 1, day)
  date.setHours(hour, minute, 0, 0)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day && date.getHours() === hour && date.getMinutes() === minute ? date.getTime() : null
}

// 남김 표시는 그 저장소에 있는 PR 의 번호로만 해제한다.
export function mergeWaitOf(condition: string | null): string | null {
  const pr = mergeWaitReference(condition)
  return pr && !pr.repo ? pr.number : null
}

// 사건 대기 줄의 조건 `사건 <이름>` 에서 이름을 읽는다. 이름 규칙이 틀리면 null 이다(사람이 끝내는 글 조건으로 본다)
export const WAIT_EVENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

export function waitEventOf(condition: string | null): string | null {
  const parts = /^사건 (\S+)$/.exec(condition ?? "")
  return parts && WAIT_EVENT_NAME.test(parts[1]) ? parts[1] : null
}

// 사람 차례. [ask] 와, 시각도 사건도 아닌 [wait] 다. 시각 wait 는 시각이 지나면 루프가 표시를 떼고, 맞는 사건 wait 는 루프가 끝낸다.
// 다른 저장소 회신처럼 글만 있는 조건은 사람이 끝낸다(표시의 뜻은 orch board step --help).
export function humanTurn(mark: string | null, condition: string | null): boolean {
  if (mark === "ask") return true
  return mark === "wait" && waitTimeMs(condition) === null && waitEventOf(condition) === null
}
