// 요청을 닫을 때와 세션을 마무리할 때 보이는 지식 후보 절의 고르기와 줄 꼴. 파일을 열지 않는 순수 함수다.
// 후보 파일 꼴은 core/knowledge.ts, 후보 폴더와 보드 읽기는 lib/records/knowledge-harvest.ts 가 소유한다.
// 근거는 docs/features/knowledge/knowledge-harvest/design.md 의 「절의 자리와 고정」 과 「세션 마무리의 지식 점검 묶음」 이다.
//
// 절 꼴(결과 요약 끝):
//     지식 후보:
//     - <주제>: <사실> (<후보 id>)          보류 후보면 끝에 ` (출처 없음)`
//     - 지식 후보 없음: <이유>               사람이 닫으며 이유를 적었을 때
//     - 지식 후보 기록 없음                  자동으로 닫았고 고를 후보가 없을 때
// 뺀 후보(`상태: 뺌`)는 어디에도 고르지 않는다(스펙 DECISION10).

import { deliveryBundleKey } from "./knowledge-bundle-key.ts"
import { type Candidate, compareIds, type Fact, factBlocks, NO_SOURCE, SEPARATOR } from "./knowledge.ts"

export type HarvestLine = { id: string; line: string }

export const KNOWLEDGE_CRITERIA = "몇 달 뒤에도 맞고, 소스코드와 설정과 저장소 문서와 그 서비스의 위키로 알 수 없는 사실"
export const SOURCE_EXAMPLE = "실측 YYYY-MM-DD <무엇을>, 사용자 확인 YYYY-MM-DD"
export const SECTION_TITLE = "지식 후보:"
export const NONE_RECORDED = "지식 후보 기록 없음"

// factLine 의 반대. 꼴이 맞지 않으면 null 이다
export function parseFactLine(line: string): Fact | null {
  const m = /^- (\d{4}-\d{2}-\d{2}) (.*)$/.exec(line)
  if (!m) return null
  const parts = m[2].split(SEPARATOR)
  if (parts.length !== 3) return null
  const [fact, source, from] = parts
  if (!source.startsWith("출처: ") || !from.startsWith("적은 곳: ")) return null
  const sourceValue = source.slice("출처: ".length).trim()
  return { date: m[1], fact: fact.trim(), source: sourceValue === NO_SOURCE ? "" : sourceValue, from: from.slice("적은 곳: ".length).trim() }
}

function facts(candidate: Candidate): Fact[] {
  return factBlocks(candidate).flatMap((block) => {
    const fact = parseFactLine(block.lines[0])
    return fact ? [fact] : []
  })
}

export function sectionLine(candidate: Candidate, fact: string): string {
  const line = `${candidate.values["주제"] ?? ""}: ${fact} (${candidate.id})`
  return candidate.status === "보류" ? `${line} (출처 없음)` : line
}

// 보드 worker 줄 하나의 이름과 기간(적은 날 문자열, 양 끝 포함)
export type WorkerSpan = { worktree: string; from: string; to: string }

// 그 worker 가 기간 안에 적은 사실 줄이 있는 후보. 후보마다 조건에 맞는 마지막 사실 줄을 쓴다
export function workerCandidateLines(candidates: readonly Candidate[], workers: readonly WorkerSpan[]): HarvestLine[] {
  const out: HarvestLine[] = []
  for (const candidate of candidates) {
    if (candidate.status === "뺌") continue
    const hit = facts(candidate)
      .filter((fact) => workers.some((w) => fact.from === `worker ${w.worktree}` && fact.date >= w.from && fact.date <= w.to))
      .at(-1)
    if (hit) out.push({ id: candidate.id, line: sectionLine(candidate, hit.fact) })
  }
  return out.sort((a, b) => compareIds(a.id, b.id))
}

// 코디네이터가 --knowledge 로 고른 후보의 줄. 뺀 후보거나 사실 줄이 없으면 null 이다
export function chosenLine(candidate: Candidate): string | null {
  if (candidate.status === "뺌") return null
  const last = facts(candidate).at(-1)
  return last ? sectionLine(candidate, last.fact) : null
}

export type SectionInput = { mode: "person" | "auto"; worker: readonly HarvestLine[]; chosen: readonly HarvestLine[]; none: string | null }
export type SectionResult = { required: true } | { required: false; lines: string[]; warning?: string }

// 절의 줄. id 로 한 번만 쓰고 worker 후보를 먼저, 코디네이터가 고른 후보를 뒤에 둔다
export function closingSection(input: SectionInput): SectionResult {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const one of [...input.worker, ...input.chosen]) {
    if (seen.has(one.id)) continue
    seen.add(one.id)
    lines.push(one.line)
  }
  const none = input.none?.trim() || null
  if (lines.length > 0) return none !== null ? { required: false, lines, warning: `후보 줄이 있어 없음 이유를 쓰지 않았다: ${none}` } : { required: false, lines }
  if (input.mode === "auto") return { required: false, lines: [NONE_RECORDED] }
  return none !== null ? { required: false, lines: [`지식 후보 없음: ${none}`] } : { required: true }
}

// 기존 요약 뒤 빈 줄과 절. 요약이 없으면 절만이다
export function withSection(summary: string | null, lines: readonly string[]): string {
  const section = [SECTION_TITLE, ...lines.map((line) => `- ${line}`)].join("\n")
  return summary !== null && summary.trim() !== "" ? `${summary.replace(/\s+$/, "")}\n\n${section}` : section
}

// 사실 줄의 적은 날이 dates 가운데 하나인 후보. 상태와 적은 쪽을 가리지 않는다(스펙 DECISION11)
export function todayCandidates(candidates: readonly Candidate[], dates: readonly string[]): { id: string; topic: string; status: string }[] {
  return candidates
    .filter((candidate) => facts(candidate).some((fact) => dates.includes(fact.date)))
    .sort((a, b) => compareIds(a.id, b.id))
    .map((candidate) => ({ id: candidate.id, topic: candidate.values["주제"] ?? "", status: candidate.status ?? "모름" }))
}

// 지식 묶음 요청의 전송 ID. 채팅 승인이면 버전이 chat 이다
export function knowledgeDeliveryId(date: string, version: number | "chat"): string {
  return `knowledge-${date}-${version}`
}

export function isKnowledgeDelivery(id: string | null | undefined): boolean {
  return deliveryBundleKey(id, "knowledge-") !== null
}

// from-workers/knowledge/ 지식 파일의 옮김 기록(<orch 루트>/state/knowledge-harvest.json). 키는 knowledge/ 기준 상대경로다.
// 근거는 설계의 「지식 파일 거두기」 다. 파일을 읽고 쓰는 일은 lib/records/knowledge-harvest.ts 가 한다
export type HarvestEntry = { sha256: string; at: string; ids: string[]; none: string | null }
export type HarvestRecord = { version: 1; files: Record<string, HarvestEntry> }

export const UNMOVED_PREFIX = "옮기지 않은 지식 파일: "

export function emptyHarvestRecord(): HarvestRecord {
  return { version: 1, files: {} }
}

function isEntry(value: unknown): value is HarvestEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return typeof v.sha256 === "string" && typeof v.at === "string" && Array.isArray(v.ids) && v.ids.every((id) => typeof id === "string") && (v.none === null || typeof v.none === "string")
}

// 옮김 기록 글을 읽는다. JSON 이 깨졌거나 꼴이 다르면 던진다
export function parseHarvestRecord(text: string): HarvestRecord {
  const data = JSON.parse(text) as unknown
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("옮김 기록이 객체가 아니다")
  const { version, files } = data as { version?: unknown; files?: unknown }
  if (version !== 1) throw new Error(`옮김 기록의 version 이 1 이 아니다: ${String(version)}`)
  if (typeof files !== "object" || files === null || Array.isArray(files)) throw new Error("옮김 기록의 files 가 객체가 아니다")
  for (const [rel, entry] of Object.entries(files)) if (!isEntry(entry)) throw new Error(`옮김 기록의 항목 꼴이 다르다: ${rel}`)
  return { version: 1, files: files as Record<string, HarvestEntry> }
}

// 기록이 없거나 지문이 지금 내용과 다른 파일의 상대경로. 이름 차례다
export function unmovedFiles(files: readonly { rel: string; sha256: string }[], record: HarvestRecord): string[] {
  return files
    .filter((file) => record.files[file.rel]?.sha256 !== file.sha256)
    .map((file) => file.rel)
    .sort()
}

// 압축 기록 파일 이름에 쓸 수 있는 세션 id. 경로 밖에 쓰지 않게 영문, 숫자, -, _ 만 받는다
export function validSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value)
}
