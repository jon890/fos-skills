// 밤사이 보고서를 다시 그리는 자료(`<보고서>.json`)와, 코디네이터가 `orch night brief --file` 로 주는 핵심 JSON 의 형식. 읽고 쓰고 그리는 곳은 night/night-report.ts 다.
// 자료는 아침 처리가 보고서를 만들기 직전에 쓴다. 그때 머지한 PR 을 확인하지 못했으면 `orch night brief` 가 다시 읽어 그 칸만 채운다. 원본 기록이 휴지통으로 간 뒤에도 이 파일로 같은 보고서를 다시 그린다.
// 핵심 JSON 은 저장하지 않는다. 부를 때마다 보고서의 핵심을 통째로 바꾼다.
import { isObject } from "../../core/json.ts"
import { SECTION_ORDER, type Item, type NightRecord } from "./night-record.schema.ts"

export const STORED = {
  path: "previews/night-log-<YYYY-MM-DD>/summary-<해시 12자>.json",
  summary: "밤사이 보고서에 담은 기록과 그 시간에 머지한 PR 번호를 적어, 기록을 옮긴 뒤에도 보고서를 다시 그린다.",
  cleanup: "같은 폴더의 보고서와 함께 폴더 기한 뒤 휴지통으로 간다. 파일을 지우면 `orch night brief` 가 그 보고서를 다시 그리지 못한다.",
}

export type MergedPrs =
  | {
      // 기록의 시간 범위에 머지한 PR 번호. 머지한 차례다
      prs: number[]
      // 같은 범위에서 제목에 PR 번호가 없어 세지 못한 기준 브랜치 커밋의 수
      unnumbered: number
    }
  // 머지한 PR 을 확인하지 못한 이유
  | { problem: string }

export type ReportData = {
  // 보고서에 담은 기록. 날짜 차례다
  records: NightRecord[]
  merged: MergedPrs
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")
const isPr = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

function parseItems(value: unknown): Item[] | null {
  if (!Array.isArray(value)) return null
  const items = value.flatMap((item) => (isObject(item) && typeof item.time === "string" && typeof item.text === "string" ? [{ time: item.time, text: item.text }] : []))
  return items.length === value.length ? items : null
}

// 형식이 다르면 null 이다. 일부만 읽으면 기록이 빠진 보고서를 그린다
export function parseReportData(value: unknown): ReportData | null {
  if (!isObject(value) || !Array.isArray(value.records) || !isObject(value.merged)) return null
  const records: NightRecord[] = []
  for (const record of value.records) {
    if (!isObject(record) || typeof record.date !== "string") return null
    const [decided, handled, ask] = SECTION_ORDER.map((section) => parseItems(record[section]))
    if (!decided || !handled || !ask) return null
    records.push({ date: record.date, decided, handled, ask })
  }
  const { prs, unnumbered, problem } = value.merged
  if (typeof problem === "string") return { records, merged: { problem } }
  if (!Array.isArray(prs) || !prs.every(isPr) || !Number.isSafeInteger(unnumbered)) return null
  return { records, merged: { prs, unnumbered: unnumbered as number } }
}

export const TONES = ["ok", "warn", "plain"] as const
export const ASK_STATES = ["decide", "done", "none"] as const
const MAX_TILES = 2

export type NightBrief = {
  // 첫 줄의 결론. 한두 문장
  lead: string
  // 숫자 카드 네 장 가운데 뒤의 두 장. 두 개까지. 덜 주면 코드가 기록에서 센 수로 채운다. tone 을 빼면 plain 이다
  tiles: { value: string; label: string; tone: (typeof TONES)[number] }[]
  // 물은 것. state 는 정해 주세요(decide), 끝남(done), 할 일 없음(none), result 는 결과나 권장안이고 뺄 수 있다
  asks: { state: (typeof ASK_STATES)[number]; text: string; result: string }[]
  // 앞으로 일어날 일
  next: { when: string; what: string }[]
  // 달라진 것. before 는 전에는, after 는 이제는
  changes: { title: string; before: string; after: string }[]
  // 머지한 PR 의 주제. 건수는 prs 의 길이로 센다
  topics: { name: string; prs: number[]; what: string }[]
  // 대신 정한 것과 이유
  decided: { what: string; why: string }[]
}

const emptyBrief = (): NightBrief => ({ lead: "", tiles: [], asks: [], next: [], changes: [], topics: [], decided: [] })

type Row = Record<string, unknown>

// 모르는 칸을 그냥 넘기면 이름을 잘못 적은 절이 말없이 빠진다
function unknownKeys(value: Row, known: string[], at: string, problems: string[]): void {
  for (const key of Object.keys(value)) if (!known.includes(key)) problems.push(`${at}${key} 는 모르는 칸이다. 받는 칸은 ${known.join(", ")} 다`)
}

// 머지 목록에 없는 번호와 두 번 나온 번호를 거절한다. 그대로 그리면 건수가 틀린다
function topicProblems(topics: NightBrief["topics"], merged: MergedPrs): string[] {
  if (!topics.length) return []
  if ("problem" in merged) return [`머지한 PR 목록을 확인하지 못해 topics 를 받지 않는다(${merged.problem}). topics 를 뺀다`]
  const known = new Set(merged.prs)
  const seen = new Set<number>()
  const problems: string[] = []
  for (const pr of topics.flatMap((topic) => topic.prs)) {
    if (!known.has(pr)) problems.push(`topics 의 #${pr} 는 머지한 PR 목록에 없다`)
    else if (seen.has(pr)) problems.push(`topics 의 #${pr} 가 두 번 나온다`)
    seen.add(pr)
  }
  return problems
}

// 코디네이터가 준 핵심을 읽는다. 문제가 있으면 모두 모아 돌려준다. 빠진 칸과 빈 칸은 비어 있는 것으로 본다
export function parseBrief(value: unknown, merged: MergedPrs): { ok: true; brief: NightBrief } | { ok: false; problems: string[] } {
  if (!isObject(value)) return { ok: false, problems: ["JSON 이 객체가 아니다"] }
  const problems: string[] = []
  const brief = emptyBrief()
  unknownKeys(value, Object.keys(brief), "", problems)
  if (value.lead != null && typeof value.lead !== "string") problems.push("lead 는 글이다")
  brief.lead = text(value.lead)

  const rows = <T>(name: keyof NightBrief, keys: string[], read: (row: Row, at: string) => T): T[] => {
    const list = value[name] ?? []
    if (!Array.isArray(list)) {
      problems.push(`${name} 는 배열이다`)
      return []
    }
    return list.flatMap((row, index) => {
      const at = `${name}[${index}].`
      if (!isObject(row)) {
        problems.push(`${name}[${index}] 가 객체가 아니다`)
        return []
      }
      unknownKeys(row, keys, at, problems)
      return [read(row, at)]
    })
  }
  const need = (row: Row, key: string, at: string): string => {
    const got = text(typeof row[key] === "number" ? String(row[key]) : row[key])
    if (!got) problems.push(`${at}${key} 에 글을 적는다`)
    return got
  }
  const optional = (row: Row, key: string, at: string): string => {
    if (row[key] != null && typeof row[key] !== "string") problems.push(`${at}${key} 는 글이다`)
    return text(row[key])
  }
  const oneOf = <T extends string>(got: unknown, allowed: readonly T[], at: string): T => {
    if (!allowed.includes(got as T)) problems.push(`${at} 는 ${allowed.join(", ")} 가운데 하나다`)
    return got as T
  }

  brief.tiles = rows("tiles", ["value", "label", "tone"], (row, at) => ({ value: need(row, "value", at), label: need(row, "label", at), tone: oneOf(row.tone ?? "plain", TONES, `${at}tone`) }))
  if (brief.tiles.length > MAX_TILES) problems.push(`tiles 는 ${MAX_TILES}개까지다`)
  brief.asks = rows("asks", ["state", "text", "result"], (row, at) => ({ state: oneOf(row.state, ASK_STATES, `${at}state`), text: need(row, "text", at), result: optional(row, "result", at) }))
  brief.next = rows("next", ["when", "what"], (row, at) => ({ when: need(row, "when", at), what: need(row, "what", at) }))
  brief.changes = rows("changes", ["title", "before", "after"], (row, at) => ({ title: need(row, "title", at), before: need(row, "before", at), after: need(row, "after", at) }))
  brief.topics = rows("topics", ["name", "prs", "what"], (row, at) => {
    const valid = Array.isArray(row.prs) && row.prs.length > 0 && row.prs.every(isPr)
    if (!valid) problems.push(`${at}prs 는 PR 번호가 하나 이상 든 배열이다`)
    return { name: need(row, "name", at), prs: valid ? (row.prs as number[]) : [], what: need(row, "what", at) }
  })
  brief.decided = rows("decided", ["what", "why"], (row, at) => ({ what: need(row, "what", at), why: need(row, "why", at) }))
  problems.push(...topicProblems(brief.topics, merged))
  return problems.length ? { ok: false, problems } : { ok: true, brief }
}
