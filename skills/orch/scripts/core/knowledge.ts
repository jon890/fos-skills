// 지식 후보 파일(<orch 루트>/knowledge/<id>.md)의 꼴과 규칙. 파일을 열지 않는 순수 함수다.
// 자리와 명령은 lib/records/knowledge.ts 와 knowledge/knowledge-candidates.ts, 상태의 뜻은 knowledge/knowledge-candidates.ts, 적는 기준은 lib/help/knowledge.ts 의 도움말이 소유한다.
// 근거는 docs/features/knowledge/knowledge-candidates/design.md 의 「후보 파일」 이다.
//
// 파일 꼴:
//     첫 줄이 `---` 이고 다음 `---` 줄까지가 머리다. 머리의 한 줄은 `<칸>: <값>` 이고 칸은 FIELDS 다.
//     모르는 칸은 읽지 않고 고칠 때도 그대로 둔다(공부 후보와 같다).
//     머리 뒤 본문은 사실 줄 목록이다. 한 줄이 `- <적은 날> <사실> | 출처: <출처 또는 없음> | 적은 곳: <적은 곳>` 이다.
//     메모는 `  - 메모: <글>` 들여쓴 줄로 남긴다.
//
// 파일 이름:
//     `<적은 날>-<층과 정규화한 주제의 sha256 앞 8자>.md` 이고 확장자를 뗀 것이 id 다. 같은 이름이 있으면 `-2`, `-3` 을 붙인다.
//     같은 후보 판정은 파일 이름이 아니라 머리 칸(sameKey)으로 한다.
//
// 상태 칸:
//     첫 낱말이 상태다. `보류`, `후보`, `보냄: R<번호> <날짜>`, `보냄: 직접 <날짜>`, `넘김: <PR 주소>`, `뺌: <이유>`.
//     어느 것도 아니면 상태를 모르는 파일이라 같은 후보 판정과 열린 후보에 들지 않는다.
//     뺀 이유가 같은지는 dropReasonOf 와 repeatedDropReason 이 본다. 주제와 같이 빈칸, 대소문자, 한글 정규화만 맞춘다.

import { createHash } from "node:crypto"
import { PUBLIC_LAYER } from "./knowledge-public.ts"
import { normTopic } from "./topic.ts"

export const FIELDS = ["종류", "층", "주제", "상태", "적은 날", "겹침", "원본 문서", "고칠 쪽", "이전"] as const
export type Field = (typeof FIELDS)[number]

export const KINDS = ["새 사실", "기존 쪽 고침", "저장소 문서"] as const
export type Kind = (typeof KINDS)[number]

export const STATUSES = ["보류", "후보", "보냄", "넘김", "뺌"] as const
export type Status = (typeof STATUSES)[number]

// 아직 닫히지 않은 후보. list --open 이 낸다
export const OPEN: ReadonlySet<Status> = new Set<Status>(["보류", "후보", "보냄"])
// 같은 주제의 사실을 더할 수 있는 후보. 보낸 파일에 더하면 보내지 않은 사실이 회신과 함께 닫힌다(설계 DECISION2)
export const MERGEABLE: ReadonlySet<Status> = new Set<Status>(["보류", "후보"])

// 사실 줄의 구분자. 입력 칸에 있으면 줄을 다시 나눌 수 없어 받지 않는다
export const SEPARATOR = " | "
export const NO_SOURCE = "없음"

export type Candidate = {
  id: string
  lines: string[]
  // 머리 칸의 줄 번호(0부터). 없는 칸은 빠진다
  at: Partial<Record<Field, number>>
  values: Partial<Record<Field, string>>
  // 머리를 닫는 `---` 의 줄 번호
  end: number
  status: Status | null
}

export type Fact = { date: string; fact: string; source: string; from: string }

export function statusOf(value: string): Status | null {
  for (const status of STATUSES) {
    if (value === status || new RegExp(`^${status}(?=[\\s:：])`).test(value)) return status
  }
  return null
}

// `뺌: <이유>` 에서 이유만 꺼낸다. 뺌이 아니면 빈 문자열이다
export function dropReasonOf(value: string): string {
  if (statusOf(value) !== "뺌") return ""
  return value.replace(/^뺌\s*[:：]?\s*/, "").trim()
}

// 빈칸, 대소문자, 한글 정규화만 다르면 같은 뺀 이유다. 빈 이유는 같지 않다
export function sameDropReason(a: string, b: string): boolean {
  const key = normTopic(a)
  return key !== "" && key === normTopic(b)
}

// 이유 목록에 note 와 같은 이유가 둘 이상이면 반복이다. 빈 이유는 반복이 아니다
export function repeatedDropReason(reasons: readonly string[], note: string): boolean {
  if (!sameDropReason(note, note)) return false
  let count = 0
  for (const reason of reasons) if (sameDropReason(reason, note)) count += 1
  return count >= 2
}

// 같은 이유의 스킬 개선 후보는 파일 이름 하나로 모은다. 정규화한 이유의 sha256 앞 8자다
export function dropRepeatSlug(note: string): string {
  const hash = createHash("sha256").update(normTopic(note)).digest("hex").slice(0, 8)
  return `knowledge-drop-${hash}`
}

export function kindOf(candidate: Candidate): Kind | null {
  const kind = candidate.values["종류"] ?? ""
  return (KINDS as readonly string[]).includes(kind) ? (kind as Kind) : null
}

// 머리가 없으면 null 이다
export function parse(text: string, id: string): Candidate | null {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return null
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---")
  if (end < 0) return null
  const at: Partial<Record<Field, number>> = {}
  const values: Partial<Record<Field, string>> = {}
  for (let i = 1; i < end; i++) {
    const m = /^([^:]+):(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1].trim() as Field
    if (!(FIELDS as readonly string[]).includes(key) || key in at) continue
    at[key] = i
    values[key] = m[2].trim()
  }
  return { id, lines, at, values, end, status: statusOf(values["상태"] ?? "") }
}

export function factLine(fact: Fact): string {
  const source = fact.source.trim() === "" ? NO_SOURCE : fact.source.trim()
  return `- ${fact.date} ${fact.fact.trim()}${SEPARATOR}출처: ${source}${SEPARATOR}적은 곳: ${fact.from}`
}

// 머리 한 줄. 칸을 읽는 정규식의 `.` 이 U+2028, U+2029 에서도 끊겨 이 문자를 빈칸으로 바꿔 쓴다.
// 다른 저장소가 보낸 회신은 명령의 입력 검사를 거치지 않아 여기서 막는다
function headLine(field: Field, value: string): string {
  return `${field}: ${value.replace(/[\u2028\u2029]/g, " ")}`.trimEnd()
}

export function render(values: Partial<Record<Field, string>>, facts: readonly Fact[]): string {
  const head = FIELDS.map((field) => headLine(field, values[field] ?? ""))
  return ["---", ...head, "---", ...facts.map(factLine), ""].join("\n")
}

// 칸 하나를 바꾼 줄들. 칸이 없으면 머리 끝에 더한다
export function withField(lines: readonly string[], candidate: Candidate, field: Field, value: string): string[] {
  const out = [...lines]
  const line = headLine(field, value)
  const at = candidate.at[field]
  if (at === undefined) out.splice(candidate.end, 0, line)
  else out[at] = line
  return out
}

// 본문 끝에 사실 줄을 더한 글. 끝의 빈 줄은 하나로 맞춘다
export function withFact(candidate: Candidate, fact: Fact, status?: string): string {
  let lines = [...candidate.lines]
  if (status !== undefined) lines = withField(lines, candidate, "상태", status)
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop()
  return [...lines, factLine(fact), ""].join("\n")
}

// 같은 후보 판정 키: 층, 정규화한 주제, 종류, 그리고 저장소 문서면 원본 문서, 기존 쪽 고침이면 고칠 쪽(설계 DECISION12)
export type Key = { layer: string; topic: string; kind: Kind; repoDoc?: string; fix?: string }

export function keyOf(candidate: Candidate): Key | null {
  const kind = kindOf(candidate)
  if (kind === null) return null
  return { layer: candidate.values["층"] ?? "", topic: candidate.values["주제"] ?? "", kind, repoDoc: candidate.values["원본 문서"], fix: candidate.values["고칠 쪽"] }
}

export function sameKey(a: Key, b: Key): boolean {
  if (a.layer.trim() !== b.layer.trim() || normTopic(a.topic) !== normTopic(b.topic) || a.kind !== b.kind) return false
  if (a.kind === "저장소 문서") return (a.repoDoc ?? "").trim() === (b.repoDoc ?? "").trim()
  if (a.kind === "기존 쪽 고침") return (a.fix ?? "").trim() === (b.fix ?? "").trim()
  return true
}

// 파일 이름의 바탕. 같은 이름이 있으면 부르는 쪽이 `-2`, `-3` 을 붙인다
export function idBase(date: string, layer: string, topic: string): string {
  const hash = createHash("sha256")
    .update(`${layer.trim()}\0${normTopic(topic)}`)
    .digest("hex")
    .slice(0, 8)
  return `${date}-${hash}`
}

export function freeId(base: string, taken: (id: string) => boolean): string {
  if (!taken(base)) return base
  for (let n = 2; ; n++) {
    if (!taken(`${base}-${n}`)) return `${base}-${n}`
  }
}

// id 의 차례. 날짜와 해시가 같으면 꼬리 `-<수>` 를 수로 비교한다(`-9` 가 `-10` 앞이다). 꼬리가 없으면 1 로 본다
export function compareIds(a: string, b: string): number {
  const split = (id: string): [string, number] => {
    const m = /^(.*?)-([1-9]\d*)$/.exec(id)
    return m && /^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/.test(m[1]) ? [m[1], Number(m[2])] : [id, 1]
  }
  const [baseA, nA] = split(a)
  const [baseB, nB] = split(b)
  return baseA === baseB ? nA - nB : baseA.localeCompare(baseB)
}

// add 가 같은 후보를 찾은 결과(설계 REQ5)
//   merge    보류나 후보가 있다. 그 파일에 사실 줄을 더한다
//   dropped  뺀 후보가 있다. 적지 않는다
//   new      없거나 보냄, 넘김뿐이다. 새 파일을 만들고 previous 가 있으면 이전 칸에 적는다
export type Decision = { action: "merge"; target: Candidate } | { action: "dropped"; target: Candidate } | { action: "new"; previous: Candidate | null }

export function decideAdd(candidates: readonly Candidate[], key: Key): Decision {
  const same = candidates.filter((c) => {
    const k = keyOf(c)
    return c.status !== null && k !== null && sameKey(k, key)
  })
  const open = same.find((c) => c.status !== null && MERGEABLE.has(c.status))
  if (open) return { action: "merge", target: open }
  // 공개 층은 뺀 주제라도 공개 가능한 새 사실을 새 후보로 받는다(knowledge-public-repo 스펙 DECISION16)
  const reopen = key.layer.trim() === PUBLIC_LAYER
  const dropped = reopen ? undefined : same.find((c) => c.status === "뺌")
  if (dropped) return { action: "dropped", target: dropped }
  const passed = same.filter((c) => c.status === "보냄" || c.status === "넘김" || (reopen && c.status === "뺌")).sort((a, b) => compareIds(b.id, a.id))
  return { action: "new", previous: passed[0] ?? null }
}

// 출처가 있는 사실이 보류 후보에 더해지면 후보가 된다(스펙 DECISION15)
export function statusAfterMerge(current: Status, source: string): Status {
  return current === "보류" && source.trim() !== "" ? "후보" : current
}

// set 이 바꿀 수 있는 전이(설계 「후보 파일」 의 전이 표 가운데 코디네이터가 하는 것)
//   보류, 후보 → 뺌
//   보냄 → 넘김, 뺌
//   후보(저장소 문서) → 넘김
export function canSet(candidate: Candidate, next: "뺌" | "넘김"): boolean {
  const status = candidate.status
  if (status === null) return false
  if (next === "뺌") return status === "보류" || status === "후보" || status === "보냄"
  return status === "보냄" || (status === "후보" && kindOf(candidate) === "저장소 문서")
}

// 입력 칸이 머리 한 줄이나 사실 줄에 들어갈 수 있는지. 들어갈 수 없으면 이유다
export function textProblem(value: string): string | null {
  if (/\r|\n/.test(value)) return "줄바꿈이 있다"
  // 줄에 넣으면 앞뒤에 빈칸이 붙어 ` |` 로 끝나거나 `| ` 로 시작해도 구분자가 된다
  if (` ${value} `.includes(SEPARATOR)) return `사실 줄 구분자 "${SEPARATOR}" 가 있다`
  return null
}

// 본문의 사실 줄 묶음. 한 묶음은 `- ` 로 시작하는 사실 줄과 그 아래 들여쓴 메모 줄이다
export type FactBlock = { lines: string[]; sourced: boolean }

export function factBlocks(candidate: Candidate): FactBlock[] {
  const blocks: FactBlock[] = []
  for (const line of candidate.lines.slice(candidate.end + 1)) {
    if (line.startsWith("- ")) blocks.push({ lines: [line], sourced: !line.includes(`${SEPARATOR}출처: ${NO_SOURCE}${SEPARATOR}`) })
    else if (/^\s+\S/.test(line) && blocks.length > 0) blocks[blocks.length - 1].lines.push(line)
  }
  return blocks
}

// 머리와 앞 count 개의 사실 묶음만 남긴 글
export function keepFacts(candidate: Candidate, count: number): string {
  const head = candidate.lines.slice(0, candidate.end + 1)
  const kept = factBlocks(candidate)
    .slice(0, count)
    .flatMap((b) => b.lines)
  return [...head, ...kept, ""].join("\n")
}

// 겹침 검색 출력(맥락 문서 저장소의 `find.py --tsv`). 한 줄이 `<층>/<층 안의 파일>\t<마지막 확인 날짜 또는 ->` 다.
// 빈 출력은 겹침 없음이다. 비지 않았는데 꼴에 맞는 줄이 하나도 없으면 null 이다(출력 꼴이 다르다)
export type SearchHit = { path: string; layer: string; verified: string | null }

export function parseSearchTsv(stdout: string): SearchHit[] | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== "")
  const hits: SearchHit[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    const [path, date] = line.split("\t").map((x) => x.trim())
    const m = /^([^/\s]+)\/(\S.*)$/.exec(path ?? "")
    if (!m) continue
    if (seen.has(path)) continue
    seen.add(path)
    hits.push({ path, layer: m[1], verified: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null })
  }
  return lines.length > 0 && hits.length === 0 ? null : hits
}

// 오래된 쪽 판정(스펙 REQ11, 설계 「겹침 검색」). 마지막 확인 날짜에서 오늘(YYYY-MM-DD)까지 지난 날수가 기준 날수보다 크면 오래된 쪽이다.
// 날짜 모름(null)은 오래된 쪽이 아니다. 날짜가 없는 쪽이 모두 고침 후보가 되지 않게 하려는 것이다(설계 DECISION6)
export function isStale(today: string, verified: string | null, staleDays: number): boolean {
  if (verified === null) return false
  const from = Date.parse(`${verified}T00:00:00Z`)
  const to = Date.parse(`${today}T00:00:00Z`)
  if (Number.isNaN(from) || Number.isNaN(to)) return false
  return (to - from) / 86_400_000 > staleDays
}

// 같은 쪽의 고침 후보가 열려 있거나(보류, 후보, 보냄) 뺀 것이면 자동 고침 후보를 만들지 않는다.
// 사용자가 뺀 고침을 bundle --rebuild 나 다음 묶음이 다시 만들지 않게 하려는 것이다(설계 「겹침 검색」)
export function fixBlocked(candidates: readonly Candidate[], page: string): boolean {
  return candidates.some((c) => kindOf(c) === "기존 쪽 고침" && (c.values["고칠 쪽"] ?? "").trim() === page.trim() && c.status !== null && (OPEN.has(c.status) || c.status === "뺌"))
}

// 공개 문서의 다시 확인 고침(스펙 REQ10). 같은 문서의 고침이 열려 있거나, 같은 확인 날짜로 만든 고침을 뺐으면 다시 만들지 않는다.
// 공개 층은 뺀 고침이 다음 고침을 막지 않는다(decideAdd). 문서를 다시 확인해 날짜가 바뀐 뒤 또 오래되면 새 고침을 만든다
export function publicFixBlocked(candidates: readonly Candidate[], page: string, verified: string): boolean {
  return candidates.some(
    (c) =>
      kindOf(c) === "기존 쪽 고침" &&
      (c.values["고칠 쪽"] ?? "").trim() === page.trim() &&
      c.status !== null &&
      (OPEN.has(c.status) || (c.status === "뺌" && c.lines.some((line) => line.includes(`마지막 확인 ${verified},`)))),
  )
}

// 받는 쪽 회신 요약(요청 결과의 summary). 한 줄이 `<후보 id>\t넘김\t<PR 주소>` 나 `<후보 id>\t뺌\t<이유>` 다. 꼴이 다른 줄은 건너뛴다.
// 공개 요청(extended)만 `<후보 id>\t미반영\t<이유>` 도 읽는다. 문서 PR 이 머지 없이 닫힌 후보다. 뺌으로 닫고 이유 앞에 미반영을 붙인다.
// 공개 층은 뺀 후보와 같은 사실을 다시 적으면 새 후보가 되므로, 사용자가 다시 보내기로 했을 때만 새 후보 id 로 이어 간다
export type ReplyLine = { status: "넘김" | "뺌"; note: string }

export function parseReplySummary(summary: string | null | undefined, extended = false): Map<string, ReplyLine> {
  const out = new Map<string, ReplyLine>()
  for (const line of (summary ?? "").split(/\r?\n/)) {
    const [id, status, ...rest] = line.split("\t").map((x) => x.trim())
    const note = rest.join(" ").trim()
    if (!id || note === "") continue
    if (status === "넘김" || status === "뺌") out.set(id, { status, note })
    else if (extended && status === "미반영") out.set(id, { status: "뺌", note: `미반영: ${note}` })
  }
  return out
}

// 보낸 후보 하나의 회신 판정(설계 「보낸 결과 읽기」 표)
//   set       상태 칸을 value 로 바꾼다. memo 가 있으면 메모 줄도 남긴다
//   mismatch  완료됐는데 그 후보의 줄이 없다. 바꾸지 않는다
//   wait      아직 열려 있다. 바꾸지 않는다
export type ReplyOutcome = { action: "set"; value: string; memo?: string } | { action: "mismatch" } | { action: "wait" }

export function replyOutcome(state: string, reason: string | null, line: ReplyLine | undefined): ReplyOutcome {
  if ((state === "done" || state === "failed") && line) return { action: "set", value: `${line.status}: ${line.note}` }
  if (state === "done") return { action: "mismatch" }
  if (state === "failed") return { action: "set", value: "후보", memo: `보낸 요청이 실패했다: ${reason ?? "이유 없음"}` }
  if (state === "rejected") return line ? { action: "set", value: `${line.status}: ${line.note}` } : { action: "set", value: `뺌: ${reason ?? "받는 쪽이 묶음을 거절했다"}` }
  return { action: "wait" }
}

// 메모 줄을 본문 끝에 더한 글
export function withMemo(text: string, memo: string): string {
  const lines = text.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop()
  return [...lines, `  - 메모: ${memo.replace(/\r?\n/g, " ")}`, ""].join("\n")
}
