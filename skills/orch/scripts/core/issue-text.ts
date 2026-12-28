// 기능 이슈의 글과 판단. 파일과 네트워크를 쓰지 않는다(ADR-028). 설계: docs/features/orch/issue-tracking/design.md.
// GitHub 호출, 이슈 기록, 비공개 낱말 찾기는 lib/board/issues.ts 가 하고 이 파일의 판단을 부른다.
//
// 이슈 글: 제목은 기능 스펙 제목(frontmatter 의 title, 없으면 첫 `# ` 줄)이다.
//   본문은 무엇이 달라지는지, 끝나는 조건의 체크 목록, `스펙: <기본 브랜치의 스펙 주소>`, 표지 `<!-- orch-issue <토큰> -->` 순서다(issueBody).
//   앞의 둘은 지시서 머리의 공개용 칸에서 온다. 칸이 없으면 기능 스펙의 `## 목표` 절 첫 문단의 앞 두 문장만 쓴다. 지시서의 다른 글은 쓰지 않는다.
//   토큰은 만들기 응답을 놓친 뒤 같은 이슈를 찾는 값이다.
// PR 본문: 이슈 주소나 같은 저장소의 `#<번호>` 가 있어야 하고, GitHub 의 닫는 낱말 뒤에 그 이슈가 오면 안 된다.
// 끝나는 조건: 이슈 본문의 조건과, PR 이 끝냈다고 적은 조건을 읽는다(docs/features/board/board-refresh/design.md 의 「조건으로 닫기」).

import { prNumbers } from "./board-details.ts"

export type Visibility = "public" | "private" | "unknown"
export type Skip = { reason: string; kind: "temporary" | "permanent" }
export type IssueAddress = { repo: string; number: number; url: string }

export function parseIssueAddress(url: unknown): IssueAddress | null {
  if (typeof url !== "string") return null
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/.exec(url.trim())
  return m && Number.isSafeInteger(Number(m[2])) ? { repo: m[1], number: Number(m[2]), url: url.trim() } : null
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

export function issueKey(url: unknown): string | null {
  const issue = parseIssueAddress(url)
  return issue ? `${issue.repo.toLowerCase()}#${issue.number}` : null
}

// `이슈: 7` 이나 `이슈: <주소>` 의 값을 주소로 바꾼다. 번호만 쓰면 slug 저장소의 이슈다
export function issueRef(value: string, slug: string): IssueAddress | null {
  const text = value.trim().replace(/^#/, "")
  if (/^[1-9]\d*$/.test(text)) return parseIssueAddress(`https://github.com/${slug}/issues/${text}`)
  return parseIssueAddress(text)
}

function frontmatter(text: string): { head: string | null; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  return m ? { head: m[1], body: text.slice(m[0].length) } : { head: null, body: text }
}

export function specTitle(text: string): string | null {
  const { head, body } = frontmatter(text)
  const fromHead = head
    ?.split(/\r?\n/)
    .map((line) => /^title:\s*(.+?)\s*$/.exec(line)?.[1])
    .find(Boolean)
  if (fromHead) return fromHead.replace(/^(['"])(.*)\1$/, "$2").trim() || null
  const line = body.split(/\r?\n/).find((one) => /^# \S/.test(one))
  return line ? line.slice(2).trim() : null
}

// `## 목표` 절 첫 문단의 앞 두 문장. 절이 없거나 비면 null
export function specGoal(text: string): string | null {
  const lines = frontmatter(text).body.split(/\r?\n/)
  const start = lines.findIndex((line) => /^##\s+목표\s*$/.test(line))
  if (start < 0) return null
  const paragraph: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break
    if (!line.trim()) {
      if (paragraph.length > 0) break
      continue
    }
    paragraph.push(line.trim())
  }
  const joined = paragraph.join(" ").trim()
  if (!joined) return null
  // 마침표 뒤에 빈칸이 있을 때만 문장을 나눈다. 0.5초, Node.js 처럼 문장 안의 마침표 앞 글자를 잃지 않는다
  return joined
    .split(/(?<=[.?!])\s+/)
    .slice(0, 2)
    .map((one) => one.trim())
    .join(" ")
}

export function specUrl(slug: string, branch: string, folder: string): string {
  return `https://github.com/${slug}/blob/${branch}/${folder.replace(/\/+$/, "")}/spec.md`
}

// 이슈에 공개하는 글. summary 는 무엇이 달라지는지, done 은 끝나는 조건이다. 적지 않은 쪽은 빈 값이다
export type PublicText = { summary: string; done: string[] }

// 지시서 틀의 자리표시를 채우지 않은 값
const PLACEHOLDER = /^\{\{[^{}]*\}\}$/

// 지시서 머리의 공개용 칸(lib/spec/spec-frontmatter.ts 의 public)을 이슈에 쓸 글로 바꾼다. 채우지 않은 자리표시는 빈 값으로 보고, 쓸 글이 없으면 null 이다.
// 줄바꿈은 빈칸으로 바꾼다. 여러 줄 글이 양식의 절이나 체크 목록을 끊지 않게 한다
export function publicText(value: { summary: string; done: string[] } | undefined): PublicText | null {
  if (!value) return null
  const [summary, ...done] = [value.summary, ...value.done].map((one) => one.replace(/\s+/g, " ").trim()).map((one) => (PLACEHOLDER.test(one) ? "" : one))
  const text = { summary, done: done.filter(Boolean) }
  return text.summary || text.done.length > 0 ? text : null
}

type Part = keyof PublicText | "spec"

// 저장소의 이슈 양식에서 우리 글을 넣을 절 제목. 빈칸을 뺀 소문자로 제목 전체를 맞춘다. 일부만 맞추면 `재현 방법 설명` 같은 절에 다른 글이 들어간다.
// 제출 전에 확인할 것을 적는 `체크리스트` 는 끝나는 조건이 아니라서 넣지 않는다
const SECTION_NAMES: Record<Part, string[]> = {
  summary: [
    "달라지는 점",
    "달라지는 것",
    "무엇이 달라지는지",
    "무엇이 달라지나요",
    "바뀌는 점",
    "변경 사항",
    "변경 내용",
    "목표",
    "목적",
    "요약",
    "개요",
    "설명",
    "내용",
    "기능 설명",
    "이슈 설명",
    "작업 내용",
    "기대 동작",
    "기대하는 동작",
    "기대 결과",
    "summary",
    "overview",
    "description",
    "goal",
    "goals",
    "what changes",
    "expected behavior",
    "expected behaviour",
  ],
  done: ["끝나는 조건", "완료 조건", "완료 기준", "인수 조건", "인수 기준", "수용 조건", "수용 기준", "acceptance criteria", "completion criteria", "definition of done", "done when"],
  spec: [
    "스펙",
    "명세",
    "참고",
    "참고 자료",
    "참고 문서",
    "참고 링크",
    "관련 자료",
    "관련 문서",
    "관련 링크",
    "링크",
    "spec",
    "specification",
    "reference",
    "references",
    "link",
    "links",
    "related links",
  ],
}

// 제목 줄에서 `#`, 괄호 안의 글, 이모지와 문장 부호를 떼고 견준다
const sectionName = (heading: string): string =>
  heading
    .replace(/\([^)]*\)/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase()

// Markdown 이슈 양식에서 우리 글이 들어갈 절. 양식의 순서대로이고 글마다 처음 맞는 절 하나다. 머리의 설정, 주석, 코드 블록 안의 제목은 보지 않는다
function templateSections(template: string): { heading: string; part: Part }[] {
  const body = frontmatter(template.replace(/^\uFEFF/, "")).body.replace(/<!--[\s\S]*?-->/g, "")
  const found: { heading: string; part: Part }[] = []
  for (const line of scan(body, "").lines) {
    if (!/^ {0,3}#{1,6}\s/.test(line)) continue
    const name = sectionName(line)
    const part = (Object.keys(SECTION_NAMES) as Part[]).find((key) => SECTION_NAMES[key].some((one) => sectionName(one) === name))
    if (part && !found.some((section) => section.part === part)) found.push({ heading: line.trim(), part })
  }
  return found
}

const TOKEN_MARK = /<!-- orch-issue ([\w-]+) -->/g

// 이슈 본문. templates 는 저장소의 Markdown 이슈 양식을 파일 이름순으로 준 것이다.
//   양식 고르기: 우리 글이 들어갈 절이 가장 많은 양식을 쓰고, 같으면 파일 이름이 앞선 것을 쓴다. 지시서에는 버그인지 기능인지 적는 칸이 없어 양식의 이름으로는 고를 수 없다.
//   맞는 절이 없는 글은 양식이 없을 때의 모양으로 붙인다. 앞 글은 맨 앞에, 나머지는 절들 뒤에 둔다. 채우지 못한 절은 뺀다
export function issueBody(text: PublicText, link: string, token: string, templates: string[] = []): string {
  const parts: Record<Part, string> = { summary: text.summary, done: text.done.map((one) => `- [ ] ${one}`).join("\n"), spec: link ? `스펙: ${link}` : "" }
  const sections = templates.map((one) => templateSections(one).filter(({ part }) => parts[part])).reduce((best, one) => (one.length > best.length ? one : best), [])
  const loose = (part: Part, label = ""): string => (parts[part] && !sections.some((section) => section.part === part) ? label + parts[part] : "")
  return [loose("summary"), ...sections.map(({ heading, part }) => `${heading}\n\n${parts[part]}`), loose("done", "끝나는 조건:\n\n"), loose("spec"), `<!-- orch-issue ${token} -->`]
    .filter(Boolean)
    .join("\n\n")
}

// 만들기 표지는 본문의 맨 끝에 붙인다. 공개용 글이 표지를 예로 들어도 우리 표지를 읽게 마지막 것을 본다
export function issueToken(body: unknown): string | null {
  return typeof body === "string" ? ([...body.matchAll(TOKEN_MARK)].at(-1)?.[1] ?? null) : null
}

// 이슈를 만들 수 있는 저장소인가. 공개면 된다. 비공개는 머신 정책의 owner 와 소유자가 같을 때만이다. 공개 여부를 읽지 못하면 다음에 다시 판단한다
export function repoAllowed(facts: { visibility: Visibility; owner: string | null }, policyOwner: string): { ok: true } | ({ ok: false } & Skip) {
  if (facts.visibility === "unknown") return { ok: false, reason: "저장소의 공개 여부를 읽지 못했다", kind: "temporary" }
  if (facts.visibility === "public") return { ok: true }
  if (facts.owner && sameRepo(facts.owner, policyOwner)) return { ok: true }
  return { ok: false, reason: `비공개 저장소이고 소유자(${facts.owner ?? "모름"})가 머신 정책의 owner(${policyOwner})가 아니다`, kind: "permanent" }
}

export function taskRepoAllowed(facts: Parameters<typeof repoAllowed>[0] & { ownerType: string | null }, policyOwner: string) {
  const allowed = repoAllowed(facts, policyOwner)
  if (!allowed.ok || facts.visibility === "public" || facts.ownerType === "User") return allowed
  return { ok: false as const, reason: "비공개 저장소의 개인 소유 여부를 확인하지 못했다" }
}

// lib 가 textFindings 로 찾은 위치(`이슈 본문 3번째 줄`)를 ISSUE-LEAK 줄의 위치 글로 바꾼다
export function leakText(titleHit: boolean, bodyLines: number[]): string {
  return [...(titleHit ? ["제목"] : []), ...bodyLines.map((n) => `본문 ${n}번째 줄`)].join(", ")
}

// ---- 닫기 판단 ----

export type CloseInput = {
  // 보드를 정상으로 읽었는가
  boardOk: boolean
  // 보드의 항목. 없으면 null
  item: Record<string, unknown> | null
  missing: number
  lastStatus: string | null
  mergedPrs: string | null
  finalPr: string | null
  // 이 맥의 보내는 인계 기록이 이 항목이나 이슈를 가리킨다
  handedOff: boolean
}
export type CloseDecision =
  | { action: "none" }
  | { action: "update"; lastStatus: string | null; mergedPrs: string | null; finalPr: string | null }
  | { action: "wait"; missing: number }
  | { action: "handed-off" }
  | { action: "close-completed"; prs: string[] }
  | { action: "close-not-planned" }

const text = (value: unknown): string | null => (value === undefined || value === null || value === "" ? null : String(value))

export function mergedPrNumbers(merged: string | null): string[] {
  return [...prNumbers(merged ?? "")].sort((a, b) => Number(a) - Number(b))
}

// 설계 "닫기" 표. 두 틱 연속으로 없을 때만 삭제로 본다
export function closeDecision(input: CloseInput): CloseDecision {
  if (!input.boardOk) return { action: "none" }
  if (input.item) {
    if (input.item.status === "done") return { action: "close-completed", prs: mergedPrNumbers(text(input.item["merged-pr"])) }
    return { action: "update", lastStatus: text(input.item.status), mergedPrs: text(input.item["merged-pr"]), finalPr: text(input.item["feature-final-pr"]) }
  }
  if (input.missing < 1) return { action: "wait", missing: input.missing + 1 }
  if (input.handedOff) return { action: "handed-off" }
  const finished = input.lastStatus === "done" || (input.finalPr !== null && prNumbers(input.mergedPrs ?? "").has(input.finalPr))
  return finished ? { action: "close-completed", prs: mergedPrNumbers(input.mergedPrs) } : { action: "close-not-planned" }
}

export function mergedComment(prs: string[]): string {
  return prs.length > 0 ? `머지된 PR: ${prs.map((pr) => `#${pr}`).join(", ")}` : "머지된 PR: 없음"
}

export function sharedCloseDecision(decisions: CloseDecision[]): { reason: "completed" | "not planned"; prs: string[] } | null {
  if (decisions.length === 0 || decisions.some(({ action }) => action !== "close-completed" && action !== "close-not-planned")) return null
  if (decisions.some(({ action }) => action === "close-not-planned")) return { reason: "not planned", prs: [] }
  const prs = new Set(decisions.flatMap((decision) => (decision.action === "close-completed" ? decision.prs : [])))
  return { reason: "completed", prs: [...prs].sort((a, b) => Number(a) - Number(b)) }
}

const CHECKLIST = "<!-- orch-completion-checklist -->"
const COMPLETES = "<!-- orch-completes-issue -->"
const APPROVE = "<!-- orch-approve-completion v1 -->"
const CONDITIONS = "<!-- orch-completes-conditions -->"

// 본문 한 줄. hidden 은 코드, 인용, 주석이다. indented 는 코드이거나 앞 문단이 이어진 글이다.
// content 는 목록 기호를 뗀 글이고, column 은 그 글이 시작하는 열이다
type Row = { kind: "blank" | "hidden" | "indented" | "text"; listed: boolean; indent: number; column: number; content: string }

// 예시 코드와 인용 글은 근거로도, 남은 할 일로도 보지 않는다. start 는 표식 다음 줄이고, 표식이 없거나 두 번 있으면 -1 이다.
// skipComments 를 주면 여러 줄 주석 안의 글도 뺀다. 화면에 보이지 않는 체크 칸을 조건으로 읽지 않게 한다
function scan(body: string, marker: string, skipComments = false): { lines: string[]; start: number; open: boolean; repeated: boolean; rows: Row[] } {
  const lines = body.replaceAll("\r\n", "\n").split("\n")
  const rows: Row[] = lines.map((line) => ({ kind: line.trim() ? "hidden" : "blank", listed: false, indent: 0, column: 0, content: "" }))
  let comment = false
  let fence = "",
    start = -1,
    repeated = false,
    open = false
  // 본문 시작 열은 목록 기호의 길이와 뒤따르는 공백에 따라 달라진다.
  const columns = [0]
  let emptyItem = false
  for (const [i, line] of lines.entries()) {
    if (comment) {
      lines[i] = ""
      comment = !line.includes("-->")
      continue
    }
    if (!line.trim()) {
      if (emptyItem) columns.pop()
      emptyItem = false
      continue
    }
    emptyItem = false
    let expanded = ""
    for (const ch of line) expanded += ch === "\t" ? " ".repeat(4 - (expanded.length % 4)) : ch
    const indent = expanded.search(/\S/)
    if (indent < columns.at(-1)!) fence = ""
    while (columns.length > 1 && indent < columns.at(-1)!) columns.pop()
    if (indent >= columns.at(-1)! + 4) {
      if (!fence) rows[i] = { kind: "indented", listed: false, indent, column: indent, content: expanded.slice(indent) }
      lines[i] = ""
      continue
    }
    if (fence) {
      lines[i] = ""
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).replaceAll(fence[0], "")) fence = ""
      continue
    }
    let content = expanded.slice(indent)
    let listed = false
    const possibleRule = /[-*_]$/.test(line.trimEnd())
    for (;;) {
      if (possibleRule && /^(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/.test(content)) break
      const bullet = /^([-*+]|\d{1,9}[.)])( +|$)/.exec(content)
      if (!bullet) break
      listed = true
      const padding = bullet[2].length
      emptyItem = content.length === bullet[0].length
      const width = bullet[1].length + (padding > 4 || emptyItem ? 1 : padding)
      columns.push(expanded.length - content.length + width)
      content = content.slice(width)
    }
    const opening = /^(`{3,}|~{3,})/.exec(content)
    if (opening) {
      lines[i] = ""
      fence = opening[1]
      continue
    }
    if (content.startsWith(">")) {
      lines[i] = ""
      continue
    }
    if (skipComments && content.startsWith("<!--") && !content.includes("-->")) {
      lines[i] = ""
      comment = true
      continue
    }
    if (listed && content.startsWith("[ ]")) open = true
    rows[i] = { kind: "text", listed, indent, column: listed ? columns.at(-1)! : indent, content }
    if (line.trimEnd() === marker) {
      repeated = start !== -1
      if (repeated) break
      start = i + 1
    }
  }
  return { lines, start: repeated ? -1 : start, open, repeated, rows }
}

function evidenceLines(body: string, marker: string): string[] | null {
  const { lines, start, open } = scan(body, marker)
  return start < 0 || (marker === CHECKLIST && open) ? null : lines.slice(start)
}

// 본문에 체크하지 않은 할 일이 있는가
export const hasOpenTask = (body: string): boolean => scan(body, "").open

export function completedChecklist(body: string): boolean {
  const lines = evidenceLines(body, CHECKLIST)
  if (!lines || !/^[-*+] \[[xX]\] \S/.test(lines[0] ?? "")) return false
  for (const line of lines) {
    if (!line.trim()) break
    if (!/^\s*[-*+] \[[xX]\] \S/.test(line)) return false
  }
  return true
}

export function completesIssue(body: string, repo: string): string | null {
  const line = evidenceLines(body, COMPLETES)?.[0]
  const issue = parseIssueAddress(line)
  return issue && sameRepo(issue.repo, repo) && line === issue.url ? issueKey(line) : null
}

// 목록 기호와 체크 표시를 뗀 글. 체크만 바꾼 줄은 앞 개정과 같은 줄로 본다
const bareLine = (line: string): string =>
  line
    .trim()
    .replace(/^[-*+] (?:\[[ xX]\] )?/, "")
    .trim()

// 마지막 편집자가 완료 목록 전체를 새로 넣었는가. 앞 개정에 표식이 있었으면 옛 목록을 고친 것일 수 있어 받지 않는다.
// 표식만 새로 붙인 때도, 한 줄이라도 앞 개정에 있던 글이면 다른 사람이 쓴 목록일 수 있다
export function insertedChecklist(body: string, before: string): boolean {
  if (!completedChecklist(body) || before.includes(CHECKLIST)) return false
  const old = new Set(before.split(/\r?\n/).map(bareLine))
  const lines = evidenceLines(body, CHECKLIST)!
  const end = lines.findIndex((line) => !line.trim())
  return lines.slice(0, end < 0 ? undefined : end).every((line) => !old.has(bareLine(line)))
}

// 마지막 편집자가 이슈 완료 표식과 주소를 새로 넣었는가
export function insertedCompletion(body: string, before: string, repo: string): boolean {
  return completesIssue(body, repo) !== null && !before.includes(COMPLETES)
}

// 완료 근거로 쓴 본문의 한 개정. at 은 마지막으로 고친 시각이고, 고친 적이 없으면 만든 시각이다
export type BodyRevision = { url: string; id: string; at: string; sha: string }

// 쓰기 권한자가 이슈 댓글로 다는 승인. 본문이 바뀌면 sha 와 시각이 달라져 다시 승인해야 한다
export const approvalText = (rev: BodyRevision): string => `${APPROVE}\n${rev.url} ${rev.id} ${rev.at} ${rev.sha}`

export const approves = (comment: string, rev: BodyRevision): boolean => comment.replaceAll("\r\n", "\n").trim() === approvalText(rev)

const CLOSE_STAMP = /<!-- orch-issue-close ([\w-]+) -->$/

export const closeStamp = (token: string): string => `<!-- orch-issue-close ${token} -->`
export const closeToken = (body: string): string | null => CLOSE_STAMP.exec(body.trimEnd())?.[1] ?? null

// 이슈에 남기는 완료 근거. 사람이 어떤 근거로 닫혔는지와 되돌리는 법을 알 수 있게 한다
export function evidenceComment(reasons: string[], token: string): string {
  return [
    "완료 근거를 확인해 이 이슈를 자동으로 닫습니다.",
    reasons.map((one) => `- ${one}`).join("\n"),
    "남은 일이 있으면 이슈를 다시 열어 주세요. 다시 연 이슈는 같은 근거로 닫지 않습니다.",
    closeStamp(token),
  ].join("\n\n")
}

export function withheldComment(token: string): string {
  return ["완료 근거를 확인했지만 닫기 직전에 이슈가 바뀌어 닫지 않았습니다.", closeStamp(token)].join("\n\n")
}

// ---- 이슈의 끝나는 조건 ----

// detail 은 체크 칸 아래에 단 설명의 원문이다. 없으면 칸이 없다
export type Condition = { text: string; checked: boolean; detail?: string }
// repeated 는 두 번 이상 나온 조건 글이다. 어느 칸을 가리키는지 알 수 없어 저절로 채우지 않는다.
// written 은 체크 칸이 아닌 글로 적은 조건이 있다는 뜻이다. PR 과 대조해야 채웠는지 안다
export type IssueConditions = { boxes: Condition[]; repeated: string[]; written: boolean }

const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim()
const DONE_NAMES = SECTION_NAMES.done.map(sectionName)

// 본문의 체크 칸을 모두 조건으로 읽는다. 여러 줄로 쓴 조건은 한 줄로 합친다. 뒷줄만 바뀌어도 다른 조건으로 보게 하려는 것이다
export function issueConditions(body: string): IssueConditions {
  const { at: _, ...found } = readBoxes(body)
  return found
}

// at 은 조건마다 체크 칸이 있는 줄 번호(0부터)다
function readBoxes(body: string): IssueConditions & { at: number[] } {
  const boxes: Condition[] = []
  const at: number[] = []
  // 앞에서 읽은 체크 칸. more 는 다음 줄이 그 글에 이어지는지, column 은 그 글이 시작하는 열이다
  let box: { row: Condition; column: number; more: boolean; closed: boolean } | null = null
  // 조건 제목 아래에 있으면 제목의 등급이다. 0 은 `끝나는 조건:` 처럼 제목 기호 없이 쓴 줄이다
  let section: number | null = null
  let sectionList = false
  let lists = false
  let named = false
  let written = false
  const raw = body.replaceAll("\r\n", "\n").split("\n")
  for (const [i, row] of scan(body, "", true).rows.entries()) {
    // 설명은 조건 글에 이어 붙이지 않은, 체크 칸보다 안쪽에 쓴 줄이다. 코드와 인용도 설명으로 본다
    const detail = (of: Condition) => (of.detail = of.detail ? `${of.detail}\n${raw[i].trimEnd()}` : raw[i].trimEnd())
    if (row.kind === "blank" || row.kind === "hidden") {
      if (box) box.more = false
      if (box && row.kind === "hidden" && raw[i].search(/\S/) >= box.column) detail(box.row)
      continue
    }
    if (!row.listed) {
      const heading = row.kind === "text" ? /^(#{1,6})\s/.exec(row.content) : null
      const name = sectionName(row.content)
      if (heading) {
        box = null
        if (DONE_NAMES.some((one) => name.includes(one))) {
          section = heading[1].length
          named = true
        } else if (section === 0 || (section !== null && heading[1].length <= section)) section = null
        continue
      }
      if (box && !box.closed && (box.more || row.indent >= box.column)) {
        box.row.text = oneLine(`${box.row.text} ${row.content}`)
        box.more = true
        continue
      }
      if (box && row.indent >= box.column) detail(box.row)
      if (row.kind === "indented") continue
      if (!box || row.indent < box.column) box = null
      if (DONE_NAMES.includes(name) || (/[:：]\W*$/.test(row.content) && DONE_NAMES.some((one) => name.includes(one)))) {
        section = 0
        sectionList = false
        named = true
      } else if (section === 0 && sectionList) section = null
      continue
    }
    if (section === 0) sectionList = true
    const task = /^\[([ xX])\]\s+(\S.*)$/.exec(row.content)
    if (task) {
      const condition = { text: oneLine(task[2]), checked: task[1] !== " " }
      boxes.push(condition)
      at.push(i)
      box = { row: condition, column: row.column, more: true, closed: false }
      continue
    }
    lists = true
    // 체크 칸 아래에 단 목록은 그 조건의 설명이다
    if (box && row.indent >= box.column) {
      box.closed = true
      detail(box.row)
    } else {
      box = null
      if (section !== null) written = true
    }
  }
  const texts = boxes.map((one) => one.text)
  return { boxes, repeated: [...new Set(texts.filter((one, i) => texts.indexOf(one) !== i))], written: boxes.length ? written : lists || named, at }
}

// 고른 조건의 체크 글자 하나씩만 바꾼 본문. 줄바꿈과 다른 글자는 원문 그대로다. changed 는 바꾼 조건의 글이다.
// 글이나 아래 설명이 달라진 조건, 같은 글이 두 번 있는 조건, 이미 그 상태인 조건은 두고 넘어간다.
// 바꾼 본문을 다시 읽어 고른 조건 말고 달라진 것이 있으면 아무것도 바꾸지 않는다
export function markConditions(body: string, wanted: Pick<Condition, "text" | "detail">[], checked: boolean): { body: string; changed: string[] } {
  const { boxes, repeated, at } = readBoxes(body)
  const lines = body.split("\n")
  const changed: string[] = []
  for (const [i, box] of boxes.entries()) {
    if (box.checked === checked || repeated.includes(box.text) || !wanted.some((one) => one.text === box.text && one.detail === box.detail)) continue
    const line = lines[at[i]]
    const open = line.indexOf("[")
    if (!/^\[[ xX]\]/.test(line.slice(open))) continue
    lines[at[i]] = line.slice(0, open + 1) + (checked ? "x" : " ") + line.slice(open + 2)
    changed.push(box.text)
  }
  const next = lines.join("\n")
  const after = readBoxes(next).boxes
  const same =
    after.length === boxes.length && after.every((one, i) => one.text === boxes[i].text && one.detail === boxes[i].detail && one.checked === (changed.includes(one.text) ? checked : boxes[i].checked))
  return same ? { body: next, changed } : { body, changed: [] }
}

// 우리 개정 ours 가 넣은 체크가 아직 우리 것인가. gone 이면 그 뒤에 빠진 적이 있어, 지금 있는 체크는 다른 사람이 다시 넣은 것이다.
// 우리 개정을 찾지 못하거나 그 뒤의 개정이 지워졌으면 unknown 이다. 최근 개정이 앞이다
export function checkOwner(edits: { id: string; body: string | null }[], ours: string | undefined, text: string): "ours" | "gone" | "unknown" {
  const at = edits.findIndex((one) => one.id === ours)
  if (at < 0) return "unknown"
  const newer = edits.slice(0, at)
  if (newer.some((one) => one.body !== null && !issueConditions(one.body).boxes.some((box) => box.text === text && box.checked))) return "gone"
  return newer.some((one) => one.body === null) ? "unknown" : "ours"
}

// 본문의 한 개정. body 는 그 개정의 본문 전체다
export type Revision = { id: string; at: string; body: string }
// 조건마다 체크가 마지막으로 빠진 때와 들어간 때. added 는 빈 칸에 체크한 때만 적는다. 처음부터 있던 체크나 체크한 채 글만 고친 조건에는 없다
export type CheckTimes = Map<string, { removed?: string; added?: string }>

// 편집 기록을 처음부터 따라가며 체크가 바뀐 때를 찾는다. revisions 는 최근 것이 앞이다. 체크한 조건의 줄이 없어진 것도 빠진 것으로 본다.
// restored 는 우리가 덮은 사람의 글을 되살린 개정의 id 다. 거기서 빠진 체크는 사람이 뺀 것이 아니라 세지 않는다
export function checkTimes(revisions: Revision[], restored: readonly string[] = []): CheckTimes {
  const times: CheckTimes = new Map()
  let before = new Map<string, boolean>()
  for (const one of [...revisions].reverse()) {
    // 같은 글의 칸이 여럿이면 하나라도 체크했을 때 체크한 것으로 본다. 겹친 줄을 지운 것이 새 체크로 보이지 않는다
    const now = new Map<string, boolean>()
    for (const box of issueConditions(one.body).boxes) now.set(box.text, box.checked || !!now.get(box.text))
    for (const [text, checked] of before) if (checked && !now.get(text) && !restored.includes(one.id)) times.set(text, { ...times.get(text), removed: one.at })
    for (const [text, checked] of now) if (checked && before.get(text) === false) times.set(text, { ...times.get(text), added: one.at })
    before = now
  }
  return times
}

// 해 본 결과가 있어야 채울 수 있는 조건. 코드를 머지한 것만으로는 끝나지 않는다
const OUTSIDE = /운영|배포|실서버|프로덕션|스테이징|실제\s*(?:모델|환경|서버|기기|데이터|계정|저장소)|\b(?:prod|production|staging|deploy(?:ed|ment)?|real model)\b/i

export const needsResult = (condition: string): boolean => OUTSIDE.test(condition)

// PR 본문이 끝냈다고 적은 조건. result 는 `확인:` 줄의 글이고 없으면 null 이다
export type ConditionClaim = { issue: string; conditions: { text: string; result: string | null }[] }
// problem 이 있으면 형식이 틀려 이 PR 의 표식을 쓰지 않는다
export type ConditionMark = { claims: ConditionClaim[]; problem?: string }

export function conditionMark(body: string, repo: string): ConditionMark {
  const { start, repeated } = scan(body, CONDITIONS, true)
  if (repeated) return { claims: [], problem: "조건 표식이 두 번 있다" }
  if (start < 0) return { claims: [] }
  const broken = (why: string): ConditionMark => ({ claims: [], problem: `조건 표식의 형식이 틀렸다. ${why}` })
  // 표식 아래는 원문으로 읽는다. 조건 글이 `>` 나 코드 표시로 시작해도 인용이나 코드로 보고 버리지 않는다
  const block = body.replaceAll("\r\n", "\n").split("\n").slice(start)
  const end = block.findIndex((line) => !line.trim())
  const claims: ConditionClaim[] = []
  for (const line of block.slice(0, end < 0 ? undefined : end).map((one) => one.trimEnd())) {
    const last = claims.at(-1)
    const url = /^- (\S+)$/.exec(line)?.[1]
    const text = /^ {2}- (\S.*)$/.exec(line)?.[1]
    const result = /^ {4}- 확인:(.*)$/.exec(line)?.[1]
    if (url) {
      const issue = parseIssueAddress(url)
      if (!issue || !sameRepo(issue.repo, repo)) return broken("같은 저장소의 이슈 주소가 아니다")
      if (claims.some((one) => one.issue === issueKey(url))) return broken("같은 이슈가 두 번 있다")
      claims.push({ issue: issueKey(url)!, conditions: [] })
    } else if (text && last) {
      if (last.conditions.some((one) => one.text === oneLine(text))) return broken("같은 조건이 두 번 있다")
      last.conditions.push({ text: oneLine(text), result: null })
    } else if (result !== undefined && last?.conditions.at(-1)?.result === null) last.conditions.at(-1)!.result = result.trim() || null
    else return broken("이슈 주소, 조건, 확인 줄만 둔다")
  }
  if (!claims.length || claims.some((one) => !one.conditions.length)) return broken("표식 바로 다음 줄에 이슈 주소와 조건을 적는다")
  // 빈 줄 뒤에 이어 쓴 줄을 조용히 버리지 않는다
  const rest = block.slice(end < 0 ? block.length : end).find((line) => line.trim())
  if (rest && (/^\s+- /.test(rest) || (/^- (\S+)$/.test(rest) && parseIssueAddress(rest.slice(2))))) return broken("표식 아래 줄 사이에 빈 줄이 있다")
  return { claims }
}

// worker 가 PR 본문에 붙일 글. 이 PR 로 끝낸 줄만 남기고 지운다. 결과가 있어야 하는 조건에는 빈 `확인:` 줄을 두고, 비워 두면 채우지 않은 것으로 읽는다
export function conditionBlock(url: string, conditions: Pick<Condition, "text" | "detail">[]): string {
  return [CONDITIONS, `- ${url}`, ...conditions.flatMap(({ text, detail }) => [`  - ${text}`, ...(needsResult(`${text}\n${detail ?? ""}`) ? ["    - 확인:"] : [])])].join("\n")
}

// PR 본문이 되돌린다고 적은 같은 저장소의 PR 번호. GitHub 의 되돌리기 단추가 `Reverts <owner>/<repo>#<번호>` 를 쓴다
export function revertedNumbers(body: string, repo: string): number[] {
  const found = scan(body, "").lines.flatMap((line) => {
    const m = /^\s*Reverts\s+(?:([\w.-]+\/[\w.-]+))?#([1-9]\d*)\b/i.exec(line)
    return m && (!m[1] || sameRepo(m[1], repo)) ? [Number(m[2])] : []
  })
  return [...new Set(found)]
}

// 커밋 글이 되돌린다고 적은 커밋 해시
export const revertedCommits = (message: string): string[] => [...message.matchAll(/\bThis reverts commit ([0-9a-f]{7,40})\b/gi)].map((m) => m[1].toLowerCase())

// ---- PR 본문 ----

const CLOSING = "close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved"
const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// 이슈를 연결한 항목의 PR 본문 문제. exempt 면 링크가 없어도 된다(이슈보다 먼저 연 PR). 문제가 없으면 빈 목록
export function prIssueProblems(body: string, issueUrl: string, opts: { exempt: boolean }): string[] {
  const issue = parseIssueAddress(issueUrl)
  if (!issue) return []
  const refs = [
    `${escape(`https://github.com/${issue.repo}/issues/${issue.number}`)}(?![\\d/])`,
    `(?<![\\w/])${escape(issue.repo)}#${issue.number}(?![0-9A-Za-z])`,
    `(?<![\\w/#])#${issue.number}(?![0-9A-Za-z])`,
  ]
  const ref = `(?:${refs.join("|")})`
  const problems: string[] = []
  if (new RegExp(`\\b(?:${CLOSING})\\b:?\\s+${ref}`, "i").test(body)) {
    problems.push(`PR 본문이 닫는 낱말(closes, fixes, resolves 등)로 이슈 ${issue.url} 를 가리킨다. 머지하면 이슈가 닫힌다. 닫는 낱말을 빼고 "이슈: ${issue.url}" 줄로 둔다`)
  }
  if (!opts.exempt && !new RegExp(ref, "i").test(body)) problems.push(`PR 본문에 연결한 이슈 링크가 없다. "이슈: ${issue.url}" 줄을 더한다`)
  return problems
}

// worker 지시서 줄에 더하는 안내. conditions 는 이슈의 저장소가 issues.close_by_conditions 를 켰는지다
export function issueLine(url: string, conditions = false): string {
  const line = `이슈: ${url}. PR 본문에 이 줄을 그대로 두고 closes, fixes, resolves 같은 닫는 낱말을 쓰지 않는다`
  if (!conditions) return line
  return `${line}. 이 PR 로 이슈의 조건을 끝냈으면 \`orch board conditions --pr-block ${url}\` 가 낸 글에서 끝낸 조건의 줄만 남겨 PR 본문에 넣는다. 조건 글은 고치지 않고, \`확인:\` 줄에는 직접 확인한 결과를 적는다. 끝낸 조건이 없으면 넣지 않는다`
}

// 지시서 머리(첫 `## ` 앞)의 `이슈: <번호 또는 주소>` 값
export function specIssueLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    if (/^##\s/.test(line)) break
    const m = /^이슈:\s*(\S+)\s*$/.exec(line.trim())
    if (m) return m[1]
  }
  return null
}

const looksLikeIssue = (value: string): boolean => /github\.com[/:][^\s]*\/issues\b/i.test(value)

export function specTaskRefs(text: string): string[] {
  const refs: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (/^##\s/.test(line)) break
    const value = /^업무:\s*(.*?)\s*$/.exec(line.trim())?.[1]
    if (value && (value.startsWith("#") || looksLikeIssue(value))) refs.push(value)
  }
  return refs
}

export function taskIssueRef(task: unknown, specRefs: string[], slug: string) {
  const boardRef = typeof task === "string" && looksLikeIssue(task) ? task : null
  if (boardRef === null && specRefs.length === 0) return null
  const board = boardRef === null ? null : parseIssueAddress(boardRef)
  const spec = specRefs.map((ref) => (/^#[1-9]\d*$/.test(ref) ? issueRef(ref, slug) : parseIssueAddress(ref)))
  const candidates = [board, ...spec].filter((ref): ref is IssueAddress => ref !== null)
  const target = candidates[0]
  let reason: string | null = null
  if (specRefs.length > 1) reason = "지시서 업무 줄에 이슈 참조가 여러 개다"
  else if (!target || (boardRef !== null && !board) || spec.includes(null)) reason = "업무의 이슈 번호나 주소를 읽지 못했다"
  else if (candidates.some((ref) => !sameRepo(ref.repo, slug))) reason = "업무의 이슈가 다른 저장소에 있다"
  else if (candidates.some((ref) => ref.number !== target.number)) reason = "보드 업무와 지시서 업무가 서로 다른 이슈를 가리킨다"
  return { target: reason ? null : target, candidates, reason }
}
