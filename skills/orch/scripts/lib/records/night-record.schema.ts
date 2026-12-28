// night-log/<YYYY-MM-DD>.md 의 형식. 쓰는 곳은 orch night add(night/night-log.ts), 읽는 곳은 lib/records/night-log.ts 다. 아침 처리의 진행 표시는 night-log.schema.ts 가 따로 정의한다.
//
// 제목 줄 `# 밤사이 기록 <날짜>` 하나와 세 절(SECTIONS)이 SECTION_ORDER 순서로 있고, 절 안은 `- HH:MM <글>` 한 줄 항목과 빈 줄만 있다. 빈 절은 허용한다.
// 파일 이름의 날짜는 한국 시간 06시로 나눈다(lib/records/night-log.ts 의 nightDate). `orch night add` 만 쓰고, 쓰기 전에 꼴을 검사해 깨졌으면 쓰지 않는다.
// `orch night add` 는 덧붙이기만 하지만, "아침에 물을 것" 을 --item 이나 --recommend 와 함께 같은 질문으로 다시 적으면 오늘 기록의 앞 줄을 고친다(night/night-log.ts)

export const STORED = {
  path: "night-log/<YYYY-MM-DD>.md",
  summary: "사용자가 없는 밤에 대신 정한 결정, 처리한 알림과 막힘, 아침에 물을 것을 날짜마다 적는다.",
  cleanup: "`orch night morning` 이 처리를 마친 뒤 휴지통(`orch-cleanup-<날짜>/night-log/`)으로 옮긴다. 처리 전 기록과 깨진 기록은 정리가 옮기지 않는다.",
}

export const TITLE = "밤사이 기록"
export const SECTIONS = { decided: "대신 정한 결정", handled: "처리한 알림과 막힘", ask: "아침에 물을 것" } as const
export type Section = keyof typeof SECTIONS
export const SECTION_ORDER: readonly Section[] = ["decided", "handled", "ask"]

export type Item = {
  // 적은 시각. 한국 시간 HH:MM
  time: string
  // 한 줄 글. "아침에 물을 것" 의 글은 askParts 의 꼴이다
  text: string
}
// 물을 것의 글은 `<질문>[ [권장: <권장안>]][ [항목: <보드 항목 id>]]` 다. 사람이 그대로 읽을 수 있게 줄 끝에 덧붙인다. 둘 다 없는 옛 기록은 글 전체가 질문이다
export type AskParts = { question: string; recommend: string | null; item: string | null }

const ITEM_TAG = /^(.*\S)\s+\[항목: ([^[\]]+)\]$/
// 권장안에는 대괄호를 그대로 쓸 수 있다. 마지막 `[권장: ` 부터 줄 끝의 `]` 까지다
const RECOMMEND_TAG = /^(.*\S)\s+\[권장: (.*\S)\]$/

export function parseAsk(text: string): AskParts {
  const tagged = ITEM_TAG.exec(text)
  const rest = tagged ? tagged[1] : text
  const recommended = RECOMMEND_TAG.exec(rest)
  return { question: recommended ? recommended[1] : rest, recommend: recommended?.[2] ?? null, item: tagged?.[2] ?? null }
}

// 보드에 올리는 글. 항목 표시는 뺀다
export function askText({ question, recommend }: AskParts): string {
  return recommend ? `${question} [권장: ${recommend}]` : question
}

// 기록에 적는 글
export function renderAsk(ask: AskParts): string {
  return ask.item ? `${askText(ask)} [항목: ${ask.item}]` : askText(ask)
}

export type NightRecord = {
  // YYYY-MM-DD
  date: string
} & Record<Section, Item[]>
export type Parsed = { ok: true; record: NightRecord } | { ok: false; reason: string }

const ITEM_RE = /^- ([01]\d|2[0-3]):([0-5]\d) (\S.*)$/

export function emptyRecord(date: string): NightRecord {
  return { date, decided: [], handled: [], ask: [] }
}

// 꼴이 틀리면 줄 번호와 이유를 돌려준다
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
