// store/notes/night-log.json 의 형식. 읽고 쓰는 곳은 lib/records/night-log.ts 다.
// 같은 이름 옆 .lock 을 잡고 임시 파일을 쓴 뒤 이름을 바꾼다. 훅과 상주 루프는 알린 날짜 칸만 바꾼다. 사람 없는 원격 인스턴스에서는 쓰지 않는다(instance-distribution 설계 DECISION29).
// 아래 날짜는 모두 YYYY-MM-DD 이고 한국 시간 06시에 바뀐다(nightDate)
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notes/night-log.json",
  summary: "밤사이 기록의 아침 처리가 어디까지 됐는지와 알린 날짜를 적어, 끊겨도 같은 요약과 질문을 이어 쓴다.",
  cleanup: "기록을 휴지통으로 옮길 때 그 날짜 항목을 지운다. 파일을 지우면 처리 중이던 기록의 카드를 같은 id 로 다시 찾고 요약 보고를 한 번 더 낸다.",
}

export type RecordProgress = {
  // 이 기록을 담아 보고한 요약의 id(`summary-<해시 12자>`). 아직 보고하지 않았으면 null. 옛 파일의 옛 카드 id(`night-summary-<해시 12자>`)는 그대로 읽는다
  summary: string | null
  // 열쇠는 물을 항목의 해시 12자, 값은 보드에 올린 결정 필요 항목의 id, --item 의 질문 줄을 넣은 항목의 id, 옛 질문 카드의 id 가운데 하나다
  asks: Record<string, string>
}

export type Progress = {
  // 훅이 깨진 기록만 남았다고 마지막으로 알린 날짜. 알린 적이 없으면 null
  notifiedOn: string | null
  // 상주 루프가 `NIGHT-LOG` 를 마지막으로 보낸 날짜. 보낸 적이 없으면 null
  loopNotifiedOn: string | null
  // 보고를 시작한 요약 묶음의 기록 날짜들과 요약 id. 보고서 파일을 만들기 전에 적고, 기록마다 요약 id 를 적은 뒤 지운다.
  // 옛 파일은 id 대신 card 칸에 `night-` 를 앞에 붙인 옛 카드 id 를 적었다. 읽을 때 그 앞말을 떼어 id 로 쓴다
  pendingSummary: { dates: string[]; id: string } | null
  // 마지막으로 보고한 보고서의 절대경로(`.html`, HTML 을 만들지 못했으면 `.md`). `orch night brief` 가 --report 없이 불렸을 때 다시 그린다. 보고한 적이 없으면 null
  lastReport: string | null
  // 열쇠는 기록 날짜다
  records: Record<string, RecordProgress>
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function emptyProgress(): Progress {
  return { notifiedOn: null, loopNotifiedOn: null, pendingSummary: null, lastReport: null, records: {} }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null
}

// 객체가 아니면 null 이다. 읽는 쪽이 파일 이름을 붙여 던진다. 형식이 다른 칸은 비우고, 날짜 꼴이 아닌 기록은 뺀다
export function parseProgress(value: unknown): Progress | null {
  if (!isObject(value)) return null
  const progress = emptyProgress()
  progress.notifiedOn = text(value.notifiedOn)
  progress.loopNotifiedOn = text(value.loopNotifiedOn)
  progress.lastReport = text(value.lastReport)
  const pending = value.pendingSummary
  if (isObject(pending) && Array.isArray(pending.dates)) {
    // 옛 카드 id 에서 같은 보고서 이름을 복원한다.
    const id = text(pending.id) ?? text(pending.card)?.replace(/^night-/, "")
    if (id && /^summary-[0-9a-f]{12}$/.test(id)) progress.pendingSummary = { dates: pending.dates.filter((d): d is string => typeof d === "string" && DATE_RE.test(d)), id }
  }
  if (isObject(value.records)) {
    for (const [date, record] of Object.entries(value.records)) {
      if (!DATE_RE.test(date) || !isObject(record)) continue
      const asks: Record<string, string> = {}
      if (isObject(record.asks)) for (const [key, card] of Object.entries(record.asks)) if (typeof card === "string") asks[key] = card
      progress.records[date] = { summary: text(record.summary), asks }
    }
  }
  return progress
}
