// 밤사이 기록의 날짜 경계, 파일 꼴, 진행 표시. 쓰기는 orch night add, 아침 처리는 orch night morning(night/night-log.ts)이 한다.
// 설계: docs/features/orch/orch-folder-roles/design.md 「밤사이 기록 꼴」, 「아침 처리와 진행 표시」. 할 일은 출력 줄의 `다음:`(lib/help/records.ts)이 알린다.
//
// 자리: <orch>/night-log/<YYYY-MM-DD>.md 하나가 그날 기록이다. 진행 표시는 <orch>/state/night-log.json 이다.
// 날짜(nightDate): 한국 시간(Asia/Seoul) 06시 전이면 전날이다. 머신 시간대와 상관없다(설계 DECISION10).
// 처리할 기록: 날짜가 nightDate(now) 보다 이른 기록이다. 오늘 날짜의 기록은 다음 날 06시 뒤에 처리한다.
//
// 기록 꼴: 제목 줄 `# 밤사이 기록 <날짜>` 하나와 세 절(대신 정한 결정, 처리한 알림과 막힘, 아침에 물을 것)이 이 순서로 있고,
//   절 안은 `- HH:MM <글>` 한 줄 항목과 빈 줄만 있다. 빈 절은 허용한다. 꼴이 틀리면 parseRecord 가 줄 번호와 이유를 돌려준다.
//
// 진행 표시: { notifiedOn, loopNotifiedOn, pendingSummary, records }.
//   notifiedOn      훅이 깨진 기록만 남았다고 마지막으로 알린 날짜(nightDate)
//   loopNotifiedOn  상주 루프가 NIGHT-LOG 를 마지막으로 보낸 날짜
//   pendingSummary  보고를 시작한 요약 묶음 { dates, id }. 파일을 만들기 전에 적고, 요약을 기록한 뒤 지운다
//   records         기록 날짜마다 { summary: 요약 id 또는 null, asks: { <항목 해시>: <결정 항목 또는 옛 질문 카드 id> } }
//   같은 이름 옆 .lock(withLongStateLock)을 잡고 임시 파일을 쓴 뒤 이름을 바꾼다. 훅과 루프 단계는 알린 날짜 칸만 바꾼다.
//   진행 표시는 사람 없는 원격 인스턴스에서는 쓰지 않는다(instance-distribution 설계 DECISION29).
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isObject } from "../../core/json.ts"
import { saveText, savedText, textOf, withLongStateLock } from "../fs.ts"
import { pathOf } from "../paths.ts"
import { stateFile, type StateFile } from "../state-layout.ts"

export const NIGHT_TIME_ZONE = "Asia/Seoul"
export const NIGHT_BOUNDARY_HOUR = 6
export const SECTIONS = { decided: "대신 정한 결정", handled: "처리한 알림과 막힘", ask: "아침에 물을 것" } as const
export type Section = keyof typeof SECTIONS
export const SECTION_ORDER: readonly Section[] = ["decided", "handled", "ask"]
const TITLE = "밤사이 기록"
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const ITEM_RE = /^- ([01]\d|2[0-3]):([0-5]\d) (\S.*)$/

export type Item = { time: string; text: string }
export type NightRecord = { date: string } & Record<Section, Item[]>
export type Parsed = { ok: true; record: NightRecord } | { ok: false; reason: string }

const seoul = new Intl.DateTimeFormat("en-CA", {
  timeZone: NIGHT_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
})

function seoulParts(at: Date): { date: string; time: string } {
  const parts = Object.fromEntries(seoul.formatToParts(at).map((p) => [p.type, p.value]))
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
}

// 기록 날짜. 한국 시간 06시 전이면 전날이다
export function nightDate(now: Date): string {
  return seoulParts(new Date(now.getTime() - NIGHT_BOUNDARY_HOUR * 3600_000)).date
}

// 항목에 붙일 한국 시각 HH:MM
export function nightTime(now: Date): string {
  return seoulParts(now).time
}

// 그 날짜의 기록을 이제 처리할 수 있는지. 기록 날짜 다음 날 06시가 지났다
export function recordDue(date: string, now: Date): boolean {
  return date < nightDate(now)
}

export function nightDir(repo: string): string {
  return pathOf("night-log", repo)
}

export function recordPath(repo: string, date: string): string {
  if (!DATE_RE.test(date)) throw new Error(`날짜 꼴이 아니다: ${date}`)
  return join(nightDir(repo), `${date}.md`)
}

export function emptyRecord(date: string): NightRecord {
  return { date, decided: [], handled: [], ask: [] }
}

export function parseRecord(source: string, date: string): Parsed {
  const lines = source.split("\n")
  const record = emptyRecord(date)
  let section: Section | null = null
  let next = 0
  let titled = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "")
    const at = `${i + 1}번 줄`
    if (!line.trim()) continue
    if (!titled) {
      if (line !== `# ${TITLE} ${date}`) return { ok: false, reason: `${at}: 첫 줄이 "# ${TITLE} ${date}" 가 아니다` }
      titled = true
      continue
    }
    if (line.startsWith("#")) {
      const expected = SECTION_ORDER[next]
      if (!expected) return { ok: false, reason: `${at}: 세 절 뒤에 제목이 더 있다` }
      if (line !== `## ${SECTIONS[expected]}`) return { ok: false, reason: `${at}: "## ${SECTIONS[expected]}" 절이 올 자리다` }
      section = expected
      next += 1
      continue
    }
    if (!section) return { ok: false, reason: `${at}: 절 밖의 글이다` }
    const m = ITEM_RE.exec(line)
    if (!m) return { ok: false, reason: `${at}: "- HH:MM <글>" 한 줄 항목이 아니다` }
    record[section].push({ time: `${m[1]}:${m[2]}`, text: m[3] })
  }
  if (!titled) return { ok: false, reason: "제목 줄이 없다" }
  if (next < SECTION_ORDER.length) return { ok: false, reason: `"## ${SECTIONS[SECTION_ORDER[next]]}" 절이 없다` }
  return { ok: true, record }
}

export function renderRecord(record: NightRecord): string {
  const out = [`# ${TITLE} ${record.date}`, ""]
  for (const section of SECTION_ORDER) {
    out.push(`## ${SECTIONS[section]}`, "")
    for (const item of record[section]) out.push(`- ${item.time} ${item.text}`)
    if (record[section].length) out.push("")
  }
  return out.join("\n")
}

export function itemLine(item: Item): string {
  return `${item.time} ${item.text}`
}

export function hash12(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12)
}

export function summaryId(dates: readonly string[]): string {
  return `summary-${hash12([...dates].sort().join(","))}`
}

export function askKey(item: Item): string {
  return hash12(itemLine(item))
}

export function legacyAskCardId(date: string, item: Item): string {
  return `night-ask-${date}-${askKey(item)}`
}

export type RecordFile = { date: string; path: string }

// 기록 파일 목록. 날짜 꼴 이름의 .md 만 날짜 순으로 센다
export function listRecords(repo: string): RecordFile[] {
  const dir = nightDir(repo)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .flatMap((name) => {
      const m = FILE_RE.exec(name)
      return m ? [{ date: m[1], path: join(dir, name) }] : []
    })
    .sort((a, b) => a.date.localeCompare(b.date))
}

export type Broken = { path: string; date: string; reason: string }
export type DueRecords = { ok: Array<NightRecord & { path: string }>; broken: Broken[] }

export function readRecordFile(file: RecordFile): (NightRecord & { path: string }) | Broken {
  let source: string
  try {
    source = readFileSync(file.path, "utf8")
  } catch (e) {
    return { path: file.path, date: file.date, reason: `읽지 못했다(${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` }
  }
  const parsed = parseRecord(source, file.date)
  return parsed.ok ? { ...parsed.record, path: file.path } : { path: file.path, date: file.date, reason: parsed.reason }
}

// 처리할 기록을 날짜 순으로 읽는다. 꼴이 깨졌거나 읽지 못한 기록은 broken 에 이유와 함께 든다
export function dueRecords(repo: string, now: Date): DueRecords {
  const out: DueRecords = { ok: [], broken: [] }
  for (const file of listRecords(repo)) {
    if (!recordDue(file.date, now)) continue
    const read = readRecordFile(file)
    if ("reason" in read) out.broken.push(read)
    else out.ok.push(read)
  }
  return out
}

export type RecordProgress = { summary: string | null; asks: Record<string, string> }
export type Progress = {
  notifiedOn: string | null
  loopNotifiedOn: string | null
  pendingSummary: { dates: string[]; id: string } | null
  records: Record<string, RecordProgress>
}

export function emptyProgress(): Progress {
  return { notifiedOn: null, loopNotifiedOn: null, pendingSummary: null, records: {} }
}

export const progressFile = (repo: string): StateFile => stateFile(repo, "night-log.json")

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null
}

// 진행 표시를 읽는다. 파일이 없으면 빈 표시다. JSON 이 깨졌으면 예외를 던진다(같은 질문을 두 번 올리지 않으려고 추측하지 않는다)
export function readProgress(repo: string): Progress {
  const file = progressFile(repo)
  const source = savedText(file)
  if (source === null) return emptyProgress()
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch (e) {
    throw new Error(`${file}: 진행 표시를 읽지 못했다(${(e as Error).message})`)
  }
  if (!isObject(body)) throw new Error(`${file}: 진행 표시가 객체가 아니다`)
  const progress = emptyProgress()
  progress.notifiedOn = text(body.notifiedOn)
  progress.loopNotifiedOn = text(body.loopNotifiedOn)
  const pending = body.pendingSummary
  if (isObject(pending) && Array.isArray(pending.dates)) {
    // 옛 카드 id 에서 같은 보고서 이름을 복원한다.
    const id = text(pending.id) ?? text(pending.card)?.replace(/^night-/, "")
    if (id && /^summary-[0-9a-f]{12}$/.test(id)) progress.pendingSummary = { dates: pending.dates.filter((d): d is string => typeof d === "string" && DATE_RE.test(d)), id }
  }
  if (isObject(body.records)) {
    for (const [date, value] of Object.entries(body.records)) {
      if (!DATE_RE.test(date) || !isObject(value)) continue
      const asks: Record<string, string> = {}
      if (isObject(value.asks)) for (const [key, card] of Object.entries(value.asks)) if (typeof card === "string") asks[key] = card
      progress.records[date] = { summary: text(value.summary), asks }
    }
  }
  return progress
}

function writeProgressFile(repo: string, progress: Progress): void {
  saveText(progressFile(repo), JSON.stringify(progress, null, 2) + "\n")
}

export type ProgressIo = { read(): Progress; write(progress: Progress): void }

// 알림 전송은 발신자 재시도까지 두 번, 각 60초 한도다. 잠금의 만료는 그보다 길게 둔다(lib/board/board-unmatched.ts 와 같다)
const PROGRESS_STALE_MS = 180_000

// 진행 표시 잠금 안에서 일한다. work 가 알림을 보내므로 잠금은 구간 밖에서 쥔다. 두 세션이 함께 morning 을 부르면 하나가 기다리고, night add 도 같은 잠금 안에서 읽고 검사하고 덧붙인다.
// 쓰기 직전에 잠금을 아직 쥐고 있는지 본다. 맥이 잠들었다 깨면 만료를 넘겨 다른 실행이 넘겨받았을 수 있다. 그때 쓰면 그 실행의 표시를 덮으므로 던진다
export function withProgress<T>(repo: string, work: (io: ProgressIo) => T, waitMs = 30_000): T {
  const lock = progressFile(repo).beside(".lock")
  return withLongStateLock(
    progressFile(repo),
    () => {
      // 방금 잡은 잠금의 표지다. 잡을 때마다 달라 남이 넘겨받으면 바뀐다
      const mine = textOf(lock)
      const write = (progress: Progress): void => {
        if (mine === null || textOf(lock) !== mine) throw new Error(`${lock}: 일하는 사이 다른 실행이 잠금을 넘겨받아 진행 표시를 쓰지 않았다`)
        writeProgressFile(repo, progress)
      }
      return work({ read: () => readProgress(repo), write })
    },
    { waitMs, staleMs: PROGRESS_STALE_MS },
  )
}
