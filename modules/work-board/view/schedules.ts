// CronCreate/CronDelete 결과로만 갱신하는 세션 전용 예약 목록.
import type { BoardSchedule } from "../../../types/index.d.ts"
const WEEK = 7 * 24 * 60 * 60 * 1000 // 도구가 수명(maxAgeMs)을 주지 않을 때 쓰는 반복 예약의 기본 수명
const MINUTE = 60 * 1000

function field(source, min, max, sunday = false) {
  const values = new Set()
  for (const part of source.split(",")) {
    const [range, stepText] = part.split("/")
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1) return null
    const [startText, endText] = range === "*" ? [String(min), String(max)] : range.split("-")
    const start = Number(startText)
    const end = endText === undefined ? (stepText === undefined ? start : max) : Number(endText)
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) return null
    for (let n = start; n <= end; n += step) values.add(sunday && n === 7 ? 0 : n)
  }
  return values
}

export function nextCron(cron, after) {
  if (typeof cron !== "string" || !Number.isFinite(after)) return null
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [minute, hour, day, month, weekday] = parts.map((part, i) => field(part, [0, 0, 1, 1, 0][i], [59, 23, 31, 12, 7][i], i === 4))
  if (!minute || !hour || !day || !month || !weekday) return null
  const dayWildcard = parts[2].startsWith("*")
  const weekdayWildcard = parts[4].startsWith("*")
  let time = Math.floor(after / MINUTE) * MINUTE + MINUTE
  const start = new Date(time)
  const limit = new Date(start.getFullYear() + 9, start.getMonth(), start.getDate()).getTime()
  while (time < limit) {
    const date = new Date(time)
    const dayMatch = day.has(date.getDate())
    const weekdayMatch = weekday.has(date.getDay())
    if (!month.has(date.getMonth() + 1)) {
      time = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime()
      continue
    }
    if (!(dayWildcard || weekdayWildcard ? dayMatch && weekdayMatch : dayMatch || weekdayMatch)) {
      time = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime()
      continue
    }
    if (!hour.has(date.getHours())) {
      time += (60 - date.getMinutes()) * MINUTE
      continue
    }
    if (minute.has(date.getMinutes())) return time
    time += MINUTE
  }
  return null
}

function dataOf(result) {
  if (!result || result.deny || result.isError) return null
  const data = result.result
  return data && typeof data === "object" ? data : null
}

/** @returns {BoardSchedule[]} */
export function updateSchedules(current, call, result, at) {
  const rows = Array.isArray(current) ? current : []
  const data = dataOf(result)
  if (!data || !call || !Number.isFinite(at)) return rows
  if (call.tool === "CronDelete") {
    if (typeof call.id !== "string" || data.id !== call.id) return rows
    return rows.filter((row) => row.id !== call.id)
  }
  if (call.tool !== "CronCreate" || typeof call.cron !== "string" || typeof call.prompt !== "string" || typeof data.id !== "string" || !data.id || data.durable === true) return rows
  const firstCron = nextCron(call.cron, at)
  const next = Number.isFinite(data.nextFireAt) ? data.nextFireAt : firstCron
  if (next === null) return rows
  const offset = firstCron === null ? 0 : next - firstCron
  const recurring = data.recurring === true || (data.recurring === undefined && call.recurring !== false)
  // maxAgeMs 0 은 만료가 없다는 뜻이다
  const life = Number.isFinite(data.maxAgeMs) ? data.maxAgeMs : WEEK
  /** @type {BoardSchedule} */
  const row = {
    id: data.id,
    cron: call.cron,
    prompt: call.prompt,
    schedule: typeof data.humanSchedule === "string" ? data.humanSchedule : call.cron,
    recurring,
    next,
    offset,
    expires: recurring && life > 0 ? at + life : null,
  }
  return [...rows.filter((item) => item.id !== row.id), row]
}

// 반복 예약은 수명이 지난 뒤 첫 실행을 마지막으로 한 번 돌고 지워진다(CronCreate 도구 설명). 그 실행이 지나기 전까지 보인다
/** @returns {BoardSchedule[]} */
export function visibleSchedules(current, at) {
  if (!Array.isArray(current)) return []
  return current.flatMap((row) => {
    if (!row || !Number.isFinite(row.next)) return []
    if (row.next > at) return [row]
    // Orca의 다음 실행은 호스트가 시간대와 반복 규칙을 적용해 계산한다.
    if (!row.recurring || row.source === "orca") return []
    const offset = row.offset || 0
    const nextAfter = (time) => {
      const found = nextCron(row.cron, time - offset)
      return found === null ? null : found + offset
    }
    if (row.expires !== null) {
      const last = row.next >= row.expires ? row.next : nextAfter(row.expires - 1)
      if (last === null || last <= at) return []
    }
    const next = nextAfter(at)
    return next === null ? [] : [{ ...row, next }]
  })
}

const HOUR = 60 * MINUTE
const pad = (n) => String(n).padStart(2, "0")
const clock = (date) => pad(date.getHours()) + ":" + pad(date.getMinutes())

function dateTime(at) {
  const date = new Date(at)
  return pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " " + clock(date)
}

// 다음 실행 시각을 오늘, 내일, 그 뒤는 날짜로 쓴다
export function whenText(at, now) {
  const date = new Date(at)
  const today = new Date(now)
  const days = Math.round((new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / (24 * HOUR))
  return (days === 0 ? "오늘 " : days === 1 ? "내일 " : pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " ") + clock(date)
}

// 시각과 날짜만 적은 머리말인가. 「알람 12/28(월) 19:04」, 「매주 월, 수 9시부터」, 「30분마다」 는 무슨 일인지 말하지 않아 제목으로 쓰지 않는다.
// 시각을 뜻하는 말을 빼고 남은 낱말이 모두 조사, 횟수, 요일 한 글자뿐이면 그렇게 본다.
// 「월수금」 처럼 붙여 쓴 요일, 단위 없는 숫자, 「점심」 은 일의 이름(「수금」, 「714」, 「점심 예약」)일 수 있어, 「매주」 나 시각이 함께 있을 때만 센다.
// 모든 표현을 알아보지는 못한다. 모르는 말이 섞이면 머리말을 그대로 제목으로 보여, 일의 이름을 잃지 않는 쪽을 고른다
const TIME_WORDS =
  /예약|알람|알림|오늘|내일|모레|하루|매일|격일|매주|격주|매월|매년|매시간|매시|평일|주말|오전|오후|새벽|아침|저녁|밤|정오|자정|정각|마다|이후|뒤|후|[월화수목금토일]요일|(?<!\d)(?:\d{1,2} ?[,~·-] ?)*\d+(?:년|월|일|시간?|분|초|주)|\d{4}[-.] ?\d{1,2}[-.] ?\d{1,2}|\d{1,2}(?:\/|\. ?)\d{1,2}|\d{1,2}:\d\d|KST/g
const TIME_REST = /^(?:(?:\d+[회번]|[한두세]?번)?(?:에|에서|만|에만|씩|부터|까지|쯤|경|와|과)?|[한두세월화수목금토일반약매주]|시간|다음|이번|간격|간격으로|기준|반복)$/
const DAYS_OR_HOURS = /^(?:점심|(?:[월화수목금토일]+|\d{1,2})(?:에|만|에만)?)$/

const timeOnly = (text) => {
  const rest = text.replace(TIME_WORDS, " ")
  const timed = /매주|격주|\d시(?!간)|\d:\d\d/.test(text)
  return (
    (rest !== text || /\d회/.test(text)) &&
    rest
      .split(/[\s,.·~()/-]+/)
      .filter(Boolean)
      .every((word) => TIME_REST.test(word) || (timed && DAYS_OR_HOURS.test(word)))
  )
}

const unnumbered = (text) => text.replace(/^(?:\d+[.)]\s+)+/, "") // 「1. 비교한다」 의 번호는 일의 이름이 아니다
const TITLE_MAX = 80 // 문장 하나가 길어도 줄이 창을 차지하지 않게 한다. 전문은 펼친 자리에 있다
const COLON_MAX = 30 // 「사용량 비교: …」 처럼 앞의 짧은 이름만 제목으로 본다

const cut = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text)

// 프롬프트에서 무슨 일인지 알리는 제목과 덧붙일 한 문장을 뽑는다.
// 머리말 [...] 에 일의 이름이 있으면 그 이름이 제목이다. 시각뿐인 머리말은 빼고, 「이름: 설명」 이면 이름을, 아니면 첫 문장을 제목으로 쓴다
export function promptParts(prompt) {
  const lines = String(prompt)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  let text = unnumbered(lines[0] || "")
  const head = /^\[([^\]]*[^\]\s][^\]]*)\]\s*/.exec(text) || /^\(([^)]*[^)\s][^)]*)\)\s*/.exec(text)
  const name = head ? head[1].trim() : ""
  let title = ""
  if (head && timeOnly(name)) text = text.slice(head[0].length) || lines[1] || name
  else if (head && text.startsWith("[")) {
    title = name
    text = text.slice(head[0].length)
  }
  if (!title) {
    text = unnumbered(text)
    const colon = text.slice(0, COLON_MAX).indexOf(": ")
    const stop = text.indexOf(". ")
    const end = colon > 0 ? colon : stop > 0 ? stop : text.length
    title = text.slice(0, end).replace(/\.$/, "")
    text = text.slice(end + 2)
  }
  text = unnumbered(text)
  const stop = text.indexOf(". ")
  return { title: cut(title, TITLE_MAX), detail: (stop > 0 ? text.slice(0, stop) : text).replace(/\.$/, "").trim() }
}

function numbers(text: string, max: number) {
  if (!/^\d+(,\d+)*$/.test(text)) return null
  const values = [...new Set(text.split(",").map(Number))].sort((a, b) => a - b)
  return values.every((n) => n <= max) ? values : null
}

// cron 식을 사람이 읽는 말로 바꾼다. 매일 정해진 시각과 한 번만 도는 것만 바꾸고, 그 밖은 도구가 준 말이나 원래 식이다
export function cronText(row) {
  if (!row.recurring) return "한 번, " + dateTime(row.next)
  const parts = row.cron.trim().split(/\s+/)
  if (parts.length === 5 && parts.slice(2).every((part) => part === "*")) {
    const minutes = numbers(parts[0], 59)
    const hours = numbers(parts[1], 23)
    if (minutes && hours) return "매일 " + hours.flatMap((h) => minutes.map((m) => pad(h) + ":" + pad(m))).join(", ")
  }
  return row.schedule && row.schedule !== row.cron ? row.schedule : row.cron
}

// 한 시간 안에 도는 예약이다. 보드 창이 색으로 나눈다
export function scheduleSoon(row, now) {
  return row.next - now <= HOUR
}

export function sortSchedules(rows) {
  return [...rows].sort((a, b) => a.next - b.next)
}

// 다음 실행까지 남은 시간. 열 시간 안이면 분까지 쓴다
export function leftText(ms) {
  const minutes = Math.max(1, Math.round(ms / MINUTE))
  if (minutes < 60) return minutes + "분 뒤"
  if (minutes >= 24 * 60) return Math.floor(minutes / (24 * 60)) + "일 뒤"
  const rest = minutes < 10 * 60 ? minutes % 60 : 0
  return Math.floor(minutes / 60) + "시간" + (rest ? " " + rest + "분" : "") + " 뒤"
}

// 반복 예약의 짧은 주기. 하루 한 번이면 시각이 이미 앞에 있어 「매일」 만 쓴다. 읽는 말이 없으면 식 대신 「반복」 이고 식은 펼친 자리에 있다
export function repeatText(row) {
  if (row.source === "orca") return "반복"
  const text = cronText(row)
  if (text === row.cron) return "반복"
  return /^매일 \d\d:\d\d$/.test(text) ? "매일" : text
}

// 날짜 머리 줄. 「오늘 12/28 (월)」, 「내일 12/29 (화)」, 그 뒤는 「12/30 (수)」
function dayText(at, now) {
  const date = new Date(at)
  const day = whenText(at, now).split(" ")[0]
  return (/^\d/.test(day) ? "" : day + " ") + (date.getMonth() + 1) + "/" + date.getDate() + " (" + "일월화수목금토"[date.getDay()] + ")"
}

// 다음 실행 순서로 세운 예약을 날짜마다 묶는다
export function scheduleDays(rows, now) {
  const days: { name: string; rows: BoardSchedule[] }[] = []
  for (const row of rows) {
    const name = dayText(row.next, now)
    if (days.at(-1)?.name !== name) days.push({ name, rows: [] })
    days.at(-1)!.rows.push(row)
  }
  return days
}

// 예약 한 줄에 보일 글: 시각, 제목, 남은 시간, 반복 주기(한 번만 돌면 빈 글), 덧붙일 한 문장
export function scheduleParts(row, now) {
  return { time: clock(new Date(row.next)), ...promptParts(row.prompt), left: leftText(row.next - now), repeat: row.recurring ? repeatText(row) : "" }
}

// 펼친 자리: 원래 식, 만료, 세션 한정 안내, 프롬프트 전문
export function scheduleDetail(row) {
  if (row.source === "orca") return [["반복", row.cron, row.timezone].filter(Boolean).join(" · "), row.prompt.trim()]
  return ["cron " + row.cron + (row.expires === null ? "" : " · 만료 " + dateTime(row.expires)), "이 세션에서만 살아요. 세션이 끝나면 사라져요", row.prompt.trim()]
}
