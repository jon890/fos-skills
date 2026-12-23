// 완성한 스펙의 승인 카드 규칙. 어떤 파일이 완성한 스펙인지, 카드 id 와 승인 뒤 할 일, 다시 올릴지를 정한다.
// 사용처: hooks/spec-approval-card.ts(lib/spec/spec-card-raise.ts), board/board-approval.ts(spec.md 카드의 승인 뒤 할 일 기본값).
//
// 완성한 스펙: docs/ 아래의 spec.md 이고, 제목과 첫 `## ` 절 사이에 `확인:` 줄이 없고, plan 의 check_feature.ts 형식 검사(--draft)를 통과한다.
// 검토를 생략하는 작은 스펙: 결정 표의 행과 「설계로 넘길 것」 의 줄이 합쳐 하나 이하이고, 도메인 규칙 변경 행이 없다
// (spec 의 references/interview.md 「독립 검토자 검사」).

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename, dirname } from "node:path"
import { checkSpec, sections, tableRows } from "../../../../plan/scripts/check_feature.ts"
import { DECISION_ID } from "../../../../plan/scripts/spec_history.ts"
import type { Approval } from "../../core/approvals.ts"
import { LINE_BREAK } from "../../core/text.ts"
import { outsideFences } from "./common-rules.ts"

export function isSpecPath(file: string): boolean {
  return basename(file) === "spec.md" && /(^|\/)docs\//.test(file)
}

// 확인 줄이 있으면 사용자가 확인한 스펙이다. 날짜 꼴이 틀려도 확인을 적으려 한 것이라 카드를 올리지 않는다
export function isConfirmed(text: string): boolean {
  for (const line of outsideFences(text.split(LINE_BREAK))) {
    if (/^##\s/.test(line)) break
    if (line.trim().startsWith("확인:")) return true
  }
  return false
}

export type Spec = { file: string; text: string; sha: string; title: string }

export function titleOf(text: string): string {
  return /^# +(.+)$/m.exec(text)?.[1].trim() ?? ""
}

// 완성 조건 가운데 파일만 보고 아는 것. 검토 여부는 부르는 쪽이 본다
export function readDraftSpec(file: string): Spec | null {
  let bytes: Buffer
  try {
    bytes = readFileSync(file)
  } catch {
    return null
  }
  const text = bytes.toString("utf8")
  if (isConfirmed(text) || checkSpec(text, true)[1].length > 0) return null
  return { file, text, sha: createHash("sha256").update(bytes).digest("hex"), title: titleOf(text) || basename(dirname(file)) }
}

export function reviewSkippable(text: string): boolean {
  let decisions = 0
  let handoff = 0
  let rules = 0
  for (const [name, raw] of sections(text)) {
    const body = raw.replace(/<!--[\s\S]*?-->/g, "")
    if (name === "결정") decisions += [...tableRows(body)].filter((cells) => cells.length > 0 && DECISION_ID.test(cells[0])).length
    else if (name.startsWith("설계로 넘길 것")) handoff += body.split(LINE_BREAK).filter((line) => /^\s*(?:[-*]|\d+\.)\s+\S/.test(line)).length
    else if (name === "도메인 규칙 변경") rules += [...tableRows(body)].filter((cells) => cells.length > 0 && /RULE[-0-9]/.test(cells[0])).length
  }
  return rules === 0 && decisions + handoff <= 1
}

// 같은 저장소의 같은 경로는 워크트리가 달라도 같은 카드다. 승인 파일을 여러 저장소가 함께 쓸 수 있어 저장소 이름도 해시에 넣는다
export function specCardId(repoName: string, relative: string): string {
  const slug = basename(dirname(relative))
    .replace(/[^A-Za-z0-9._-]+/g, "")
    .slice(0, 40)
  const hash = createHash("sha256").update(`${repoName}/${relative}`).digest("hex").slice(0, 8)
  return ["spec", slug, hash].filter(Boolean).join("-")
}

export function specThen(file: string): string {
  return `${file} 제목 아래에 \`확인: YYYY-MM-DD\`(승인한 날) 줄을 적고 --draft 없이 check_feature.ts 를 통과시킨다. 스펙 PR 을 올린 뒤 다음 단계(technical-design 부터)를 띄운다`
}

export function workerSpecThen(question: string, file: string): string {
  return `worker 질문 ${question} 에 사용자 확인을 답해 ${file} 에 \`확인: YYYY-MM-DD\`(승인한 날) 줄을 적고 스펙 PR 을 올리게 한다. 그 뒤 다음 단계(technical-design 부터)를 띄운다`
}

export type CardRecord = Record<string, { sha: string; file: string }>

// 올릴 카드 id. 같은 내용을 이미 올렸거나 누군가 올린 카드가 있으면 null 이다.
// 열림, 고쳐 달라, 승인, 거둔 카드 모두 내용이 같으면 다시 올리지 않는다. 끝난 카드는 7일 뒤 승인 파일에서 지워져 record 로도 본다.
// 사람이 다른 id 로 올린 열린 스펙 카드는 스펙 제목이 같으면 그 id 를 새 판으로 바꿔 같은 스펙의 카드를 하나로 둔다
export function cardToRaise(entries: Approval[], record: CardRecord, id: string, spec: Spec, preview: (path: string) => string | null): string | null {
  if (record[id]?.sha === spec.sha) return null
  const cards = entries.filter((entry) => entry.kind === "spec")
  // content-preview 가 만든 HTML 미리보기는 스펙 원문을 그대로 담는다
  const body = spec.text.trim()
  if (cards.some((entry) => entry.preview && (entry.preview.sha256 === spec.sha || preview(entry.preview.path)?.includes(body)))) return null
  if (cards.some((entry) => entry.state === "open" && entry.id === id)) return id
  const manual = cards.find((entry) => {
    if (entry.state !== "open" || record[entry.id] || !entry.preview) return false
    const text = preview(entry.preview.path)
    return text !== null && titleOf(text) === spec.title
  })
  return manual?.id ?? id
}
