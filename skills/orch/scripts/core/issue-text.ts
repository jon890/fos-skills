// 기능 이슈의 글과 판단. 파일과 네트워크를 쓰지 않는다(ADR-028). 설계: docs/features/orch/issue-tracking/design.md.
// GitHub 호출, 이슈 기록, 비공개 낱말 찾기는 lib/board/issues.ts 가 하고 이 파일의 판단을 부른다.
//
// 이슈 글: 제목은 기능 스펙 제목(frontmatter 의 title, 없으면 첫 `# ` 줄), 본문은 `## 목표` 절 첫 문단의 앞 두 문장, 빈 줄,
//   `스펙: <기본 브랜치의 스펙 주소>`, 빈 줄, 표지 `<!-- orch-issue <토큰> -->` 다. 토큰은 만들기 응답을 놓친 뒤 같은 이슈를 찾는 값이다.
// PR 본문: 이슈 주소나 같은 저장소의 `#<번호>` 가 있어야 하고, GitHub 의 닫는 낱말 뒤에 그 이슈가 오면 안 된다.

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

const TOKEN_MARK = /<!-- orch-issue ([\w-]+) -->/

export function issueBody(goal: string, link: string, token: string): string {
  return [goal, link ? `스펙: ${link}` : "", `<!-- orch-issue ${token} -->`].filter(Boolean).join("\n\n")
}

export function issueToken(body: unknown): string | null {
  return typeof body === "string" ? (TOKEN_MARK.exec(body)?.[1] ?? null) : null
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

// 자동으로 닫지 않는 완료 후보도 예시 코드와 인용 글은 근거로 삼지 않는다.
function evidenceLines(body: string, marker: string): string[] | null {
  const lines = body.replaceAll("\r\n", "\n").split("\n")
  let fence = "",
    start = -1
  // 본문 시작 열은 목록 기호의 길이와 뒤따르는 공백에 따라 달라진다.
  const columns = [0]
  let emptyItem = false
  for (const [i, line] of lines.entries()) {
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
    if (marker === "<!-- orch-completion-checklist -->" && listed && content.startsWith("[ ]")) return null
    if (line.trimEnd() === marker) {
      if (start !== -1) return null
      start = i + 1
    }
  }
  return start < 0 ? null : lines.slice(start)
}

export function completedChecklist(body: string): boolean {
  const lines = evidenceLines(body, "<!-- orch-completion-checklist -->")
  if (!lines || !/^[-*+] \[[xX]\] \S/.test(lines[0] ?? "")) return false
  for (const line of lines) {
    if (!line.trim()) break
    if (!/^\s*[-*+] \[[xX]\] \S/.test(line)) return false
  }
  return true
}

export function completesIssue(body: string, repo: string): string | null {
  const line = evidenceLines(body, "<!-- orch-completes-issue -->")?.[0]
  const issue = parseIssueAddress(line)
  return issue && sameRepo(issue.repo, repo) && line === issue.url ? issueKey(line) : null
}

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

// worker 지시서 줄에 더하는 안내
export function issueLine(url: string): string {
  return `이슈: ${url}. PR 본문에 이 줄을 그대로 두고 closes, fixes, resolves 같은 닫는 낱말을 쓰지 않는다`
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
