// 개선 후보의 고정 양식과 옛 메모 읽기. 후보 하나가 feedback/<slug>.md 하나다.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { oneLine } from "./study.ts"

export const FIELDS = ["스킬", "대상", "상황", "문제", "바라는 기능", "근거", "판단", "상태"] as const
export type Field = (typeof FIELDS)[number]
export type Candidate = { title: string; values: Record<Field, string>; text: string; file: string; slug: string }
export const TARGETS = ["core 스킬", "이 저장소"] as const
function isTarget(value: string): boolean {
  return [...TARGETS, "확인 필요"].includes(value as (typeof TARGETS)[number])
}
export function targetOf(candidate: Candidate): string {
  return candidate.values.대상 || "확인 필요"
}
export function isCore(candidate: Candidate): boolean {
  return targetOf(candidate) !== "이 저장소"
}
export function acceptedPr(candidate: Candidate): number | null {
  const match = /^채택 #([1-9]\d*)$/.exec(candidate.values.상태)
  return match ? Number(match[1]) : null
}
export function duplicateOf(candidate: Candidate): string | null {
  const match = /^기각\(중복:\s*([^/()]+\/)?([a-z0-9-]+)\)$/.exec(candidate.values.상태)
  return match ? `${match[1] || ""}${match[2]}` : null
}

export function validStatus(value: string): boolean {
  if (value === "후보" || /^채택 #[1-9]\d*$/.test(value) || /^반영됨 #[1-9]\d* \([^()]+\)$/.test(value)) return true
  const reason = /^(?:기각|보류)\((.*)\)$/.exec(value)?.[1]
  return reason !== undefined && reason.trim() !== ""
}

// 보류는 더 쓰지 않는다. 옛 파일을 읽을 때만 나온다
export function isHeld(candidate: Candidate): boolean {
  return candidate.values.상태.startsWith("보류(")
}

export function isOpen(candidate: Candidate): boolean {
  return candidate.values.상태 === "후보" || isHeld(candidate)
}

// 적는 기준 세 가지를 판단 칸 한 줄로 쓴다. 옛 파일의 판단 칸은 이유의 꼴이 달라 내용을 해석하지 않는다
export function judgment(criteria: { cause: string; times?: number; lost?: string; unguarded: string }): string {
  return [
    `확인한 원인: ${criteria.cause}`,
    ...(criteria.times === undefined ? [] : [`발생 횟수: ${criteria.times}`]),
    ...(criteria.lost === undefined ? [] : [`잃은 것: ${criteria.lost}`]),
    `막는 검사가 없다는 확인: ${criteria.unguarded}`,
  ].join(" / ")
}

export function render(title: string, values: Record<Field, string>): string {
  return [`## ${oneLine(title)}`, ...FIELDS.map((field) => `- ${field}: ${oneLine(values[field] || (field === "대상" ? "확인 필요" : ""))}`), ""].join("\n")
}

export function parse(text: string, file = "", slug = ""): Candidate | null {
  const lines = text.trimEnd().split(/\r?\n/)
  const fields = lines.length === FIELDS.length ? FIELDS.filter((field) => field !== "대상") : FIELDS
  if (lines.length !== fields.length + 1 || !lines[0].startsWith("## ") || !lines[0].slice(3).trim()) return null
  const values = {} as Record<Field, string>
  for (const [i, field] of fields.entries()) {
    const prefix = `- ${field}: `
    if (!lines[i + 1].startsWith(prefix) || !lines[i + 1].slice(prefix.length).trim()) return null
    values[field] = lines[i + 1].slice(prefix.length).trim()
  }
  if (!values.대상) {
    const ordered = { 스킬: values.스킬, 대상: "확인 필요" } as Record<Field, string>
    for (const field of FIELDS) if (field !== "스킬" && field !== "대상") ordered[field] = values[field]
    Object.assign(values, ordered)
    // 기존 파일의 값 순서는 호출자가 아닌 출력 함수가 FIELDS를 따른다.
  }
  if (!isTarget(values.대상)) return null
  if (!validStatus(values.상태)) return null
  return { title: lines[0].slice(3), values, text, file, slug }
}

export function scan(dir: string): { candidates: Candidate[]; legacy: string[] } {
  const out: { candidates: Candidate[]; legacy: string[] } = { candidates: [], legacy: [] }
  let names: string[]
  try {
    names = readdirSync(dir).sort()
  } catch {
    return out
  }
  for (const name of names) {
    if (!name.endsWith(".md") || name === "README.md") continue
    const file = join(dir, name)
    let text: string
    try {
      if (!statSync(file).isFile()) continue
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const candidate = parse(text, file, name.slice(0, -3))
    if (candidate) out.candidates.push(candidate)
    else out.legacy.push(file)
  }
  return out
}

function labeled(lines: string[], labels: string[]): string | undefined {
  for (const label of labels) {
    for (const line of lines) {
      const bullet = /^- (?:\*\*)?(.+?)(?:\*\*)?:\s*(.*)$/.exec(line)
      if (bullet?.[1] === label && bullet[2].trim()) return bullet[2].trim()
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim().replace(/^\*\*|\*\*$/g, ""))
      if (cells[0] === label && cells[1]) return cells[1]
    }
  }
  return undefined
}

export type Legacy = { title: string; values: Record<Field, string> }
// 명시된 칸만 옮기고, 읽지 못한 원문은 근거에 남긴다.
export function parseLegacy(text: string, source: string): Legacy[] {
  const lines = text.split(/\r?\n/)
  const starts: number[] = []
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("## ")) continue
    const followup = /^## (?:다시 보기|보류)(?:\s|[:(]|$)/.test(line)
    if (followup && starts.length > 0) continue
    if (followup && lines.slice(0, index).some((row) => row.trim() && !row.startsWith("#"))) starts.push(0)
    else starts.push(index)
  }
  if (starts.length === 0) starts.push(0)
  return starts.map((start, i) => {
    const section = lines.slice(start, starts[i + 1] ?? lines.length)
    const values = {} as Record<Field, string>
    for (const field of FIELDS) {
      const found = section.find((line) => line.startsWith(`- ${field}: `))
      values[field] = found?.slice(`- ${field}: `.length).trim() || "확인 필요"
    }
    // 옛 메모의 대상 줄은 고칠 파일이나 절차를 뜻하기도 했다. 새 대상 값이 아니면 상황 앞에 남긴다.
    if (!isTarget(values.대상)) {
      values.상황 = `옛 대상: ${values.대상}; ${values.상황}`
      values.대상 = "확인 필요"
    }
    const judgments = [
      ["유의미한가", "유의미", "유의미성", "유의미함"],
      ["단순 함정이 아닌가", "단순 함정 아님", "단순 함정이 아님", "단순 함정 여부"],
      ["구조로 막을 수 있는가", "구조로 막기", "구조로 막는 방법", "구조로 막을 수 있음", "구조로 방지 가능", "구조로 예방 가능", "구조로 막음"],
    ].map((labels) => `${labels[0]}: ${labeled(section, labels) || "확인 필요"}`)
    if (values.판단 === "확인 필요") values.판단 = judgments.join(" / ")
    // 원문 전체를 근거에 남겨 알 수 없는 칸과 파일 앞의 메모도 잃지 않는다.
    values.근거 = `${source}:${start + 1}; ${values.근거}; 원문: ${oneLine(i === 0 ? lines.slice(0, starts[1] ?? lines.length).join("\n") : section.join("\n"))}`
    // 상태를 모르거나 보류였던 옛 메모는 다시 판정할 후보로 옮긴다. 보류한 이유는 근거의 원문에 남는다
    if (!validStatus(values.상태) || values.상태.startsWith("보류(")) values.상태 = "후보"
    const heading = section.find((line) => /^#{1,2} /.test(line))
    const title = heading?.replace(/^#{1,2} /, "").replace(/^\d+\.\s*/, "") || "확인 필요: 제목이 없는 옛 메모"
    return { title, values }
  })
}
