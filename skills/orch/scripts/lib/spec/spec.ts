// 지시서 읽기와 지우기의 한 벌이다. 브랜치 줄과 허락 줄, worker 선택 줄, 중간 과정 줄, 살아 있는 dispatch 가 쓰는 지시서 목록, 지시서 삭제 경로를 둔다.
//
// 지시서 삭제는 deleteSpecs 한 경로다. 어떤 파일을 지울지 고르는 일과 휴지통으로 옮기는 일을 나눈다.
//   - 본문의 브랜치 줄로 고르면 branchesOf, 이름 규칙으로 고르면 specCandidates 를 쓴다
//   - deleteSpecs 는 받은 경로만 다루고, 살아 있는 지시서 목록(live)을 인자로 받아야 한다
//     live 가 null(목록을 읽지 못했다)이면 지시서와 PR 본문 모두 옮기지 않는다. 남은 파일은 다음 정리가 옮긴다
//   - 옮기기는 휴지통뿐이다. 지시서 파일을 바로 지우는 모드는 없다. 잘못 옮겨도 되살릴 수 있다
// 브랜치가 모두 머지됐다는 이유로 아직 일하는 worker 의 지시서를 지운 일이 있어, 부르는 쪽이 이 확인을 건너뛸 수 없게 했다.

import { LINE_BREAK, taskFirstLine as markdownTaskFirstLine } from "../../core/text.ts"
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import { inside, isFile, realPath } from "../fs.ts"
import { orcaJson } from "../orca.ts"
import { orchDir } from "../paths.ts"
import { parseFeatureStages } from "../../core/feature-stages.ts"
import { outsideFences } from "./common-rules.ts"
import { allows, readSpecFrontmatter, specDiagnostics, specOutputPaths, type Permission } from "./spec-frontmatter.ts"
import { livePath } from "../folder-paths.ts"

// 줄 머리의 `브랜치: \`x\``. 목록 기호(-, *)와 굵은 글씨(**브랜치:**, **브랜치**:)를 모두 받는다.
// 어느 꼴이라도 놓치면 그 지시서가 지워지지 않거나 워크트리가 만들어지지 않는다.
// 옛 make-worktree 는 `- ` 목록만 받았다. 이 한 벌로 모으며 `* ` 목록도 받게 넓어졌다(CHANGELOG 3.0.0).
// g 플래그를 두지 않는다. g 가 있으면 lastIndex 가 남아 같은 줄을 두 번 검사할 때 결과가 달라진다.

const BRANCH_FIELD = /^\s*(?:[-*]\s+)?(?:\*\*)?브랜치(?:\*\*)?:(?:\*\*)?\s*/
export const BRANCH_LINE = new RegExp(BRANCH_FIELD.source + "`([^`]+)`")

// 줄 머리의 `허락: ...`. 목록 기호와 굵은 글씨는 벗긴다. `- **허락:** ...` 과 `- **허락**: ...` 도 같은 줄로 본다.
const PERMISSION = /^\s*(?:[-*]\s+)?(?:\*\*)?허락(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+?)\s*$/

// 줄 머리의 `worker 선택: ...`. 목록 기호와 굵은 글씨는 허락 줄과 같이 받는다.
const SELECTION = /^\s*(?:[-*]\s+)?(?:\*\*)?worker 선택(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+?)\s*$/
const TICK = /`([^`]+)`/g

// worker 선택 줄의 값. 줄 판정과 형식은 selectionsOf 가 소유한다
export type Candidate = { agent: string | null; model: string | null; effort: string | null }
export type Selection = { row: string | null; outsideReason: string | null; no: number; agent: string | null; model: string | null; effort: string | null; problems: string[] }

// 형식 예: worker 선택: `codex` `gpt-6.1-sol` effort `low`. 행: impl-planned. 이유: ...
// `effort` 뒤의 백틱 값이 effort 이고, 그 밖의 백틱 값 가운데 첫째가 에이전트, 둘째가 모델이다.
// problems 에는 빠진 요소를 적는다. 옛 비교 칸은 읽기만 하고 새 지시서 거절은 selectionVerdict 가 맡는다.
export const SELECTION_FORMAT = "worker 선택: `<에이전트>` `<모델>` effort `<effort>`. 행: <id>. 이유: <고른 이유>."

export function selectionsOf(text: string): Selection[] {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return []
  if (spec.format === "frontmatter") {
    const { agent, model, effort, row, outside } = spec.meta.worker
    return [{ agent, model, effort, row, outsideReason: outside ?? null, no: spec.line(["worker"]), problems: [] }]
  }
  const found: Selection[] = []
  outsideFences(lines(text)).forEach((line, index) => {
    const m = SELECTION.exec(line)
    if (!m) return
    const body = m[1]
    const effortAt = /effort\s*`([^`]+)`/.exec(body)
    const rest = effortAt ? body.slice(0, effortAt.index) + body.slice(effortAt.index + effortAt[0].length) : body
    const values = [...rest.matchAll(TICK)].map((t) => t[1].trim())
    const row = /행:\s*([a-z][a-z0-9-]*)(?=\s|[.]|$)/.exec(body)?.[1] ?? null
    const problems: string[] = []
    const outside = /후보 밖:(.*?)(?=\s+(?:행|이유):|$)/.exec(body)
    const outsideReason = outside?.[1].replace(/[.\s]+$/, "").trim() || null
    if (outside && !outsideReason) problems.push("후보 밖 이유")
    if (!row) problems.push("행")
    if (values.length < 1) problems.push("에이전트")
    if (values.length < 2) problems.push("모델")
    if (!effortAt) problems.push("effort")
    if (!/(?:^|[.\s])이유\s*:\s*[^.\s]/.test(body)) problems.push("이유")
    found.push({ row, outsideReason, no: index + 1, agent: values[0] ?? null, model: values[1] ?? null, effort: effortAt?.[1].trim() ?? null, problems })
  })
  return found
}

const HUMAN_MERGE = /^(?:머지는\s+(?:사람이|사용자가|담당자가)\s+(?:직접\s+)?한다|(?:사람이|사용자가|담당자가)\s+(?:직접\s+)?머지한다)(?:[.!](?:\s|$)|\s*$)/
const LIST_PREFIX = /^\s*(?:(?:[-*]|\d+[.)])\s+)?/

function hasHumanMergeInstruction(visible: string[]): boolean {
  return visible.some((line) => {
    const permission = PERMISSION.exec(line)?.[1]
    return HUMAN_MERGE.test(line.replace(LIST_PREFIX, "")) || (permission !== undefined && permission.split(/\.\s+/).some((sentence) => HUMAN_MERGE.test(sentence)))
  })
}

export function assignsMergeToHuman(text: string): boolean {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") throw new Error(specDiagnostics(spec).join("\n"))
  if (spec.format === "frontmatter") return spec.meta.merge?.by === "human"
  return hasHumanMergeInstruction(outsideFences(lines(text)))
}

// `준비됨 보고는 보내지 않는다`, `준비됨 보고 없이 끝낸다`. 조건문(`보내지 않는다면`)과 이중 부정(`보내지 않고 끝내지 않는다`)은 요구라 넣지 않는다
// 앞에 때나 조건이 있으면(`CI 가 통과하기 전에는 보내지 않는다`) 보고할 때를 정한 것이라 역시 넣지 않는다
const NO_READY_REPORT =
  /(?<!(?:전에|전까지|때|때까지|동안|면)(?:는|은)?[\s,][^.]*)`?준비됨`?\s*(?:보고)?(?:은|는|을|를)?\s*(?:(?:보내|하)지\s*(?:(?:않는다|말라|마라)(?=\s*(?:[.!]|$))|(?:않고|말고)(?!.*(?:않|안\s|못|실패|금지)))|없이\s*끝(?:낸다|난다)(?=\s*(?:[.!]|$)))/g

// 리뷰 행, 독립된 「머지하지 않는다」 지시, 사람에게 머지를 맡긴 지시는 PR 준비 보고 없이 끝나는 작업이다.
// 배경 설명 속 인용이나 공통 지시서의 「머지는 코디네이터가 한다」 는 면제 근거로 삼지 않는다.
export function skipsPrReady(text: string): boolean {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") throw new Error(specDiagnostics(spec).join("\n"))
  const visible = outsideFences(lines(spec.format === "frontmatter" ? spec.body : text))
  let completionLevel = 0
  for (const line of visible) {
    const heading = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      if (completionLevel && heading[1].length <= completionLevel) completionLevel = 0
      if (/^완료 기준(?:\s|$)/.test(heading[2])) completionLevel = heading[1].length
    }
    // 완료 기준이 준비 보고를 요구하면 자동 제외보다 그 요구가 우선한다. 보고하지 말라는 문장은 요구가 아니다.
    if (completionLevel && line.replace(NO_READY_REPORT, "").includes("준비됨")) return false
  }
  if (spec.format === "frontmatter") return ["review", "verify"].includes(spec.meta.kind) || spec.meta.merge?.by === "human"
  return selectionsOf(visible.join("\n"))[0]?.row === "review" || visible.some((line) => /^머지하지 않는다(?:[.\s]|$)/.test(line.replace(LIST_PREFIX, ""))) || hasHumanMergeInstruction(visible)
}

// no 는 줄 형식에서 `experiment:` 줄, 새 형식에서 프론트매터의 experiment 값이 시작하는 줄이다
export type Experiment = { no: number; name: string; candidates: Candidate[]; problems: string[] }

// 새 형식은 프론트매터 experiment 칸을 읽는다. 값 검사는 판독기가 끝냈으므로 problems 는 비어 있다
export function experimentOf(text: string): Experiment | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") {
    const found = spec.meta.experiment
    return found ? { no: spec.line(["experiment"]), name: found.name, candidates: found.candidates.map(({ agent, model, effort }) => ({ agent, model, effort })), problems: [] } : null
  }
  if (spec.format !== "legacy") return null
  const found = outsideFences(lines(text)).flatMap((line, index) => {
    const m = /^\s*(?:[-*]\s+)?(?:\*\*)?experiment(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.*)$/.exec(line)
    return m ? [{ no: index + 1, body: m[1] }] : []
  })
  if (!found.length) return null
  const { no, body } = found[0]
  const head = /^([a-zA-Z0-9][\w-]*)\.\s*후보:\s*(.*?)\.?\s*$/.exec(body)
  const problems: string[] = []
  const candidates: Candidate[] = []
  if (found.length > 1) problems.push("experiment 줄은 하나만 둔다")
  if (!head) problems.push("experiment 이름과 후보 형식이 틀렸다")
  for (const part of (head?.[2] ?? "").split("/")) {
    const m = /^\s*`([^`]+)`\s+`([^`]+)`\s+effort\s+`([^`]+)`\s*$/.exec(part)
    if (!m) {
      problems.push("experiment 후보 형식이 틀렸다")
      continue
    }
    candidates.push({ agent: m[1], model: m[2], effort: m[3] })
  }
  if (candidates.length < 2) problems.push("experiment 후보는 둘 이상이어야 한다")
  if (new Set(candidates.map((c) => JSON.stringify(c))).size !== candidates.length) problems.push("experiment 후보가 겹친다")
  return { no, name: head?.[1] ?? "", candidates, problems }
}

export const WORKER_ARTIFACT_GUIDE = "파일 경로 안내. 일회성 파일은 작업 환경에서 `orch paths tmp`를 한 번 실행해 받은 고유 폴더에 둔다."
export const WORKER_SOURCE_LABEL = " 이다. 먼저 읽는다. 원본 지시서 경로(정리용): "

const literalPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const WORKER_SOURCE_TAIL = new RegExp(
  String.raw`^.* 공통 지시서는 \/.+?${literalPattern(WORKER_SOURCE_LABEL)}("(?:[^"\\]|\\.)*"|\/.+?\.md)(?: 일을 시작하기 전에 \/.+? 를 읽고 따른다\.)?(?: ${literalPattern(WORKER_ARTIFACT_GUIDE)}.*)?$`,
  "dsu",
)

// 물리적으로 마지막 줄에 덧붙인 필드다. 파일명 안의 유니코드 구분 문자는 줄바꿈으로 보지 않는다.
function workerSourceField(instruction: string): { path: string | null; start: number; end: number } | null {
  if (!/^지시서 \/[^\r\n]+? 를 끝까지 읽고 수행한다\. [^\r\n]*못 읽으면 escalation 으로 알린다\./u.test(instruction)) return null
  const text = instruction.trimEnd()
  const offset = text.lastIndexOf("\n") + 1
  const match = WORKER_SOURCE_TAIL.exec(text.slice(offset))
  const span = match?.indices?.[1]
  if (!span) return null
  const start = span[0] + offset
  const end = span[1] + offset
  const value = text.slice(start, end)
  let path: string | null = null
  try {
    const source = value.startsWith('"') ? JSON.parse(value) : value
    if (isAbsolute(source) && extname(source) === ".md") path = source
  } catch {
    // 경로 값이 깨졌어도 뒤의 일반 경로 검사에는 직렬화된 값을 넘기지 않는다.
  }
  return { path, start, end }
}

export function originalWorkerSpec(instruction: string): string | null {
  return workerSourceField(instruction)?.path ?? null
}

// spec 줄에서 / 로 시작하고 .md 로 끝나는 경로. 뒤에 글자나 점이 이어지면 경로의 끝이 아니다.
// u 플래그로 글자를 유니코드로 본다. 옮기기 전 Python 의 \w 가 한글도 글자로 보았다.
const SPEC_PATH = /(\/[^\s`'"]+?\.md)(?![\p{L}\p{N}\p{M}_.])/gu

// 첫 지시 줄에는 합친 공통 지시서의 경로도 있다. 작업 지시서가 아니라서 뺀다.
// Orca 의 작업 글에는 띄울 때의 경로가 남는다. 폴더를 옮긴 뒤에도 살아 있는 worker 의 지시서로 알아보게 지금 자리로 바꾼다
const specPaths = (text: string): string[] => {
  const source = workerSourceField(text)
  const otherFields = source ? `${text.slice(0, source.start)} ${text.slice(source.end)}` : text
  const paths = [...otherFields.matchAll(SPEC_PATH)].map((match) => match[1])
  if (source?.path) paths.push(source.path)
  return paths.filter((path) => basename(path) !== "spec-common.md").map((path) => realPath(livePath(path, { soft: true })))
}

const ACTIVE = new Set(["pending", "dispatched", "running"])
const PAGE_LIMIT = "100"

function lines(text: string): string[] {
  return text.split(LINE_BREAK)
}

// 줄 형식 지시서의 머리(첫 `## ` 제목 앞) 줄. 코드 블록 안의 예시는 빈 줄로 바꾸고, 예시 안의 제목에서 끊지 않는다
function headLines(text: string): string[] {
  const visible = outsideFences(text.split(/\r?\n/))
  const end = visible.findIndex((line) => /^##\s/.test(line))
  return end < 0 ? visible : visible.slice(0, end)
}

// 브랜치 줄들이 가리키는 브랜치 이름. 지시서에 나온 순서이고 겹쳐도 그대로 낸다.
// 브랜치 줄이 하나여야 하는 쪽(워크트리 만들기)이 같은 줄이 둘인 지시서도 둘로 세게 하려는 것이다.
function branchLines(text: string): { no: number; branch: string | null }[] {
  return outsideFences(lines(text)).flatMap((line, index) => (BRANCH_FIELD.test(line) ? [{ no: index + 1, branch: BRANCH_LINE.exec(line)?.[1] ?? null }] : []))
}

export function branchesOf(text: string): string[] {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") return spec.meta.branch ? [spec.meta.branch] : []
  if (spec.format === "invalid") return []
  return branchLines(text).flatMap(({ branch }) => (branch === null ? [] : [branch]))
}

// 지시서에서 브랜치를 읽지 못한 이유. 브랜치를 읽었거나 브랜치 줄이 정말 없으면 null 이다.
// branchesOf 는 둘 다 빈 목록으로 내므로, 브랜치가 없다는 이유로 지시서를 옮기는 쪽이 먼저 이것을 본다
export function branchUnreadable(text: string): string | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return specDiagnostics(spec).join("; ")
  if (spec.format === "frontmatter") return null
  const bare = branchLines(text).find(({ branch }) => branch === null)
  return bare ? `${bare.no}줄의 \`브랜치:\` 에 백틱으로 감싼 이름이 없다` : null
}

export function launchBranch(text: string): { branch: string } | { no: number; error: string } {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return { no: spec.errors[0].line, error: spec.errors[0].message }
  if (spec.format === "frontmatter") return spec.meta.branch ? { branch: spec.meta.branch } : { no: spec.line(["kind"]), error: "워크트리를 만들 브랜치를 프론트매터의 `branch` 에 적는다" }
  const found = branchLines(text)
  if (found.length > 1) {
    const labels = found.map(({ no, branch }) => branch ?? `${no}줄(백틱 필요)`)
    return { no: found[1].no, error: `지시서에 줄 머리 \`브랜치:\` 줄이 둘 이상이다: ${labels.join(", ")}` }
  }
  const row = found[0]
  if (!row) return { no: 1, error: "지시서에 줄 머리 `브랜치:` 줄이 없다. 브랜치 이름을 백틱으로 감싼다" }
  if (!row.branch) return { no: row.no, error: "지시서의 `브랜치:` 줄에서 브랜치 이름을 백틱으로 감싼다" }
  return { branch: row.branch }
}

// 줄 머리의 `보드 항목 id: x`. 목록 기호와 굵은 글씨(이름만, 값만, 줄 전체)를 받고, 콜론 앞을 띄워도 읽는다
const BOARD_ID_FIELD = /^\s*(?:[-*]\s*)?(?:\*\*)?보드 항목 id(?:\*\*)?\s*:(?:\*\*)?\s*(?:\*\*)?\s*/
const BOARD_ID = new RegExp(`${BOARD_ID_FIELD.source}(.+?)\\s*$`)
const BOARD_ID_TICK = new RegExp(`${BOARD_ID_FIELD.source}\`([^\`]+)\``, "gm")

// `보드 항목 id:` 줄의 id 와 그 뒤 설명. id 는 백틱 안의 글이거나 공백 앞 첫 토큰이다.
// `326-eval-resume (이 PR 은 5단계)` 처럼 설명이 붙으면 note 에 남아, 줄 끝까지 id 로 읽어 가짜 보드 항목을 만들던 일을 막는다
export function boardIdOfLine(line: string): { id: string; note: string } | null {
  const value = BOARD_ID.exec(line)?.[1]
  if (!value) return null
  const ticked = /^`([^`]+)`(?:\*\*)?\s*(.*)$/.exec(value)
  if (ticked) return { id: ticked[1].trim(), note: ticked[2] }
  const [id, ...rest] = value.split(/\s+/)
  const bare = id.replaceAll("`", "").replace(/\*\*$/, "")
  return bare ? { id: bare, note: rest.join(" ") } : null
}

// 지시서의 첫 `보드 항목 id:` 줄. 없으면 null 이다
export function boardIdOf(text: string): { id: string; note: string } | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") return spec.meta.board.id ? { id: spec.meta.board.id, note: "" } : null
  if (spec.format === "invalid") return null
  for (const line of outsideFences(lines(text))) {
    const found = boardIdOfLine(line)
    if (found) return found
  }
  return null
}

// 지시서가 적은 보드 항목 id 모두. 하나라도 끝나지 않았으면 남기려는 정리가 쓴다.
// 백틱으로 감싼 id 는 코드 블록 안이나 콜론 다음 줄에 있어도 넣는다. 정리가 전부터 그렇게 읽어, 빼면 남기던 지시서를 옮긴다
export function boardIdsOf(text: string): string[] {
  if (readSpecFrontmatter(text).format !== "legacy") return [boardIdOf(text)?.id ?? []].flat()
  const written = outsideFences(lines(text)).flatMap((line) => boardIdOfLine(line)?.id ?? [])
  return [...new Set([...written, ...[...text.matchAll(BOARD_ID_TICK)].map((m) => m[1])])]
}

// 자동 단계를 맡는 실행만 명시한다. 본문에 든 예시는 실행 의도로 읽지 않는다.
// 머리의 새 항목 요청. 본문 예시는 읽지 않는다.
export function boardNewOf(text: string): boolean {
  const spec = readSpecFrontmatter(text)
  if (spec.format !== "legacy") return spec.format === "frontmatter" && spec.meta.board.new === true
  return headLines(text).some((line) => /^\s*(?:[-*]\s*)?보드 항목\s*:\s*새로\s*$/.test(line))
}

// 머리의 `보드 항목 없음: <이유>`. 보드 항목 없이 띄운다는 뜻이다. 줄이 없으면 null, 이유가 비면 reason 이 빈 글이다
export function boardNoneOf(text: string): { reason: string; line: number } | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") return spec.meta.board.none ? { reason: spec.meta.board.none, line: spec.line(["board", "none"]) } : null
  if (spec.format === "invalid") return null
  for (const [index, line] of headLines(text).entries()) {
    const match = /^\s*(?:[-*]\s*)?보드 항목 없음\s*:(.*)$/.exec(line)
    if (match) return { reason: match[1].trim(), line: index + 1 }
  }
  return null
}

// 머리의 검증 worker 역할. 나머지 역할은 띄우기가 정한다.
export function workerRoleOf(text: string): "verify" | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format !== "legacy") return spec.format === "frontmatter" && spec.meta.kind === "verify" ? "verify" : null
  return headLines(text).some((line) => /^\s*(?:[-*]\s*)?worker 역할\s*:\s*검증\s*$/.test(line)) ? "verify" : null
}

// 구현 지시서의 `merge.verification` 칸. 이 브랜치나 PR 은 독립 검증을 통과하기 전에 머지하지 않는다. 줄 형식 지시서에는 이 칸이 없다
export function verificationNeedOf(text: string): { branch: string; pr: number | null; reason: string } | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format !== "frontmatter" || !["work", "pr"].includes(spec.meta.kind)) return null
  const reason = spec.meta.merge?.verification
  return reason && spec.meta.branch ? { branch: spec.meta.branch, pr: spec.meta.pr ?? null, reason } : null
}

export function autoStepNumberOf(text: string): number | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") return spec.meta.board.step ?? null
  if (spec.format === "invalid") throw new Error(specDiagnostics(spec).join("\n"))
  const head = headLines(text).join("\n")
  const matches = [...head.matchAll(/^\s*(?:[-*]\s*)?자동 진행 단계\s*:\s*(.*?)\s*$/gm)]
  if (!matches.length) return null
  if (matches.length !== 1 || !/^[1-9]\d*$/.test(matches[0][1]) || !Number.isSafeInteger(Number(matches[0][1]))) {
    throw new Error("자동 진행 단계는 양의 단계 번호 하나로 적는다")
  }
  if (!boardIdOf(head)?.id) throw new Error("자동 진행 단계에는 지시서 머리의 보드 항목 id 줄이 필요하다")
  return Number(matches[0][1])
}

// 지시서 머리(첫 `## ` 제목 앞)의 `중간 과정:` 줄. 할 일 본문이 그 줄을 인용해도 잡지 않는다.
// 줄이 없으면 null 이고, 값에 PR 번호(#N 을 먼저, 없으면 첫 숫자)가 없으면 pr 이 null 이다
export function interimOf(text: string): { pr: string | null } | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format !== "legacy") return spec.format === "frontmatter" && spec.meta.kind === "pr" ? { pr: String(spec.meta.pr) } : null
  const value = headLines(text)
    .join("\n")
    .match(/^\s*(?:[-*]\s*)?중간 과정[ \t]*:[ \t]*(.+)$/m)?.[1]
  if (value === undefined) return null
  return { pr: value.match(/#(\d+)/)?.[1] ?? value.match(/\d+/)?.[0] ?? null }
}

// 허락 줄의 문구. 마침표로 끝나지 않으면 붙인다. 첫 지시 줄에 문장으로 이어 붙이기 때문이다.
export function permissionsOf(text: string): string[] {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return []
  if (spec.format === "frontmatter") {
    const { meta } = spec
    const scope = meta.pr === undefined ? "이 작업의 PR 에" : `PR #${meta.pr} 에`
    const phrases: Record<Permission, string> = {
      push: "이 작업 브랜치의 push",
      "pr-create": `이 작업의 PR 생성${meta.pr_base ? `(base ${meta.pr_base})` : ""}과 그 PR 본문 수정`,
      "pr-ready": "이 작업의 PR Ready 전환",
      "ci-rerun": "이 작업에서 실패한 CI 작업의 재실행",
      "review-comment": `${scope} COMMENT 리뷰 등록과 리뷰 스레드 회신`,
      "pr-comment": `${scope} 댓글 등록`,
    }
    if (!meta.permissions.length) return ["이 지시서에서 허락한 외부 쓰기 동작은 없다."]
    return [`사용자가 다음 동작을 허락했다. ${meta.permissions.map((permission) => phrases[permission]).join(", ")}. 이 허락은 해당 동작에 한해 dispatch 머리말의 GitHub 게시 금지보다 앞선다.`]
  }
  const found: string[] = []
  // 코드 블록 안의 허락 줄은 예시다. 시작 메시지에 실으면 사용자가 하지 않은 허락이 된다
  for (const line of outsideFences(lines(text))) {
    const m = PERMISSION.exec(line)
    if (m) {
      const phrase = m[1].trim()
      found.push(phrase.endsWith(".") ? phrase : `${phrase}.`)
    }
  }
  return found
}

export function specInstruction(file: string, text: string, required = false): string {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") throw new Error(specDiagnostics(spec, file).join("\n"))
  if (spec.format === "frontmatter") {
    const paths = specOutputPaths(spec)
    if (paths.length) throw new Error(paths.map(({ line, message }) => `${file}:${line}: 작업 경로: ${message}`).join("\n"))
  }
  const permissions = permissionsOf(text)
  if (required && permissions.length === 0) throw new Error(`지시서에 \`허락:\` 줄이 없다: ${file}`)
  return [
    `지시서 ${file} 를 끝까지 읽고 수행한다.`,
    ...(spec.format === "frontmatter" ? ["프론트매터의 common 이 가리키는 공통 지시서도 읽는다."] : []),
    ...permissions,
    "못 읽으면 escalation 으로 알린다.",
  ].join(" ")
}

// 이름과 상대 위치를 시작 메시지에 싣고, 임시 폴더와 orch 루트는 worker 쪽에서 얻는다.
export function artifactInstruction(text: string, repo: string, worktree: string, boardId: string | null): string {
  const spec = readSpecFrontmatter(text)
  if (spec.format !== "frontmatter") return ""
  const name = basename(worktree)
  const result = [WORKER_ARTIFACT_GUIDE]
  if (allows(spec.meta, "pr-create")) {
    result.push(`PR 본문은 그 폴더의 \`pr-body-${name.replace(/[^\p{L}\p{N}_.-]/gu, "-")}.md\`에 쓰고 PR을 열 때까지 보관한다.`)
  }
  const data = boardId && boardId !== "." && boardId !== ".." && !/[/\\`\x00-\x1f\x7f]/.test(boardId) ? `data/${boardId}/` : null
  if (data) {
    result.push(`여러 날 다시 쓸 자료는 작업 환경의 \`orch paths root\` 아래 \`${data}\`에 둔다.`)
  }
  const feature = featureFolderOf(text, repo)
  const stages = featureStagesOf(text) ?? []
  if (spec.meta.loop.plan_handoff) {
    if (data) result.push(`다음 작업에 넘길 계획은 그 아래 \`plan/${basename(spec.meta.branch ?? name)}/\`에 둔다.`)
  } else if (feature && stages.some(({ name }) => name === "implementation")) {
    result.push(`같은 PR에서 쓸 계획은 워크트리의 \`${join(feature, "tasks", basename(spec.meta.branch ?? name))}/\`에 둔다.`)
    // 계획을 커밋한 채 PR 을 열면 머지 전 검사에 막혀 정리 커밋과 CI, 봇 리뷰를 한 번 더 기다린다. 준비됨 보고(worker-report --ready)도 같은 검사로 거절한다
    result.push("구현과 검증을 마친 뒤 PR을 열기 전에 이 계획 폴더를 지우고 plan 스킬의 `scripts/plan_folders.ts --base <기준 브랜치>`로 남은 계획 폴더가 없는지 확인한다.")
    // 넘겨받은 계획이 없는 항목에 없는 폴더를 안내하면 worker 가 그 폴더를 찾다가 멈춘다
    if (data && existsSync(join(orchDir(repo), data, "plan"))) result.push(`넘겨받은 계획은 \`orch paths root\` 아래 \`${data}plan/\`에서 읽는다.`)
  }
  return result.join(" ")
}

// 허락 줄이 원격 접속(ssh, 원격 조회, 머신 이름을 쓴 조회)을 허락하는데 worker 선택이 codex 인 곳. 없으면 null 이다.
// Codex worker 는 실행 환경의 네트워크와 키 제한으로 ssh 가 권한 거부로 끝나 코디네이터가 대신 조회해야 했다(2026-11-18).
// spec-lint 가 「원격」 발견을 내고 launch-worker 가 띄우기를 막는다.
// 「원격 인스턴스 저장소 문서 수정」, 「git push(SSH remote)」, 「ssh 는 쓰지 않는다」 는 원격 조회 허락이 아니다.
const REMOTE = /\bssh\b|홈\s*서버|원격/i
const ACCESS = /조회|접속|명령|읽기|읽어|실행|들어가|확인/
const DENY = /않|말고|금지|없이|못/
const SHARED_DENIAL = /^(?!단\s|다만\s).*?(?:[은는을를]\s*|\s+)(?:하지\s*않|금지)/
const LISTED_ACCESS = /(?:조회|접속|명령|읽기|실행|확인)\s*$/

export function remoteWithCodex(text: string): { no: number; phrase: string } | null {
  if (selectionsOf(text)[0]?.agent !== "codex") return null
  const all = lines(text)
  for (const [index, line] of outsideFences(all).entries()) {
    const m = PERMISSION.exec(line)
    if (!m) continue
    for (const sentence of m[1].split(/[;!?]|\.(?=\s|$)/)) {
      const parts = sentence.split(/(,|(?:하고|이고)(?:\s*,\s*|\s+))/).map((part) => part.trim())
      for (let at = 0; at < parts.length; at += 2) {
        const clause = parts[at]
        const hit = REMOTE.exec(clause)
        if (!hit || !ACCESS.test(clause) || DENY.test(clause)) continue
        if (/코디네이터\s*가$/.test(clause) && /^(?:worker|워커)\s*(?:은|는)\s*하지\s*않/i.test(parts[at + 2] ?? "")) continue
        // 쉼표로 나열된 동작은 뒤의 금지 서술어를 공유할 수 있다.
        let end = at
        while (parts[end + 1] === "," && LISTED_ACCESS.test(parts[end])) end += 2
        if (end !== at && SHARED_DENIAL.test(parts[end])) continue
        return { no: index + 1, phrase: hit[0] }
      }
    }
  }
  return null
}

// 직접 실행 허락처럼 읽히는 지시서를 띄우기 전에 알린다. 코디네이터에게 ask 로
// 넘긴다는 문구가 함께 있으면 이미 안전한 지시다.
export function coordinatorCommandWarning(text: string): { no: number; command: string } | null {
  for (const [index, line] of outsideFences(lines(text)).entries()) {
    const permission = PERMISSION.exec(line)?.[1]
    if (!permission || /ask|코디네이터에게|금지|(?:실행|조회|접속)하지\s*않/.test(permission)) continue
    if (/(?:\bssh\b|원격|홈\s*서버).*(?:조회|접속|명령|실행)/i.test(permission)) return { no: index + 1, command: "ssh" }
    if (/(?:git\s+rm\b|대량\s*삭제|일괄\s*삭제)/i.test(permission)) return { no: index + 1, command: "대량 삭제" }
  }
  return null
}

type Page<K extends string> = { [P in K]?: unknown } & { page?: { nextCursor?: unknown }; scope?: { source?: unknown } }

// 한 조회를 page.nextCursor 가 없거나 stopAt 이 행을 고를 때까지 이어 읽는다.
// 페이지 조회가 실패하거나 같은 cursor 가 반복되면 실패를 알리고 null 을 돌려준다.
function readAll<K extends string>(
  args: string[],
  key: K,
  onFailure: (reason: string) => void = () => {},
  stopAt?: (row: Record<string, unknown>) => boolean,
): { rows: Record<string, unknown>[]; source: unknown } | null {
  const rows: Record<string, unknown>[] = []
  const seen = new Set<string>()
  let source: unknown = undefined
  let cursor: string | null = null
  for (let first = true; first || cursor !== null; first = false) {
    const got = orcaJson<Page<K>>(cursor === null ? args : [...args, "--cursor", cursor])
    if (!got.ok) {
      onFailure(got.error)
      return null
    }
    if (typeof got.data !== "object" || got.data === null) {
      onFailure(`${args.join(" ")} 의 응답이 객체가 아니다`)
      return null
    }
    if (first) source = got.data.scope?.source
    const list = got.data[key]
    if (!Array.isArray(list)) {
      onFailure(`${args.join(" ")} 의 ${key} 목록이 배열이 아니다`)
      return null
    }
    for (const row of list) {
      if (typeof row !== "object" || row === null) continue
      rows.push(row as Record<string, unknown>)
      if (stopAt?.(row as Record<string, unknown>)) return { rows, source }
    }
    const next = got.data.page?.nextCursor
    cursor = typeof next === "string" && next ? next : null
    if (cursor !== null) {
      if (seen.has(cursor)) {
        onFailure(`${args.join(" ")} 의 cursor 가 반복된다`)
        return null
      }
      seen.add(cursor)
    }
  }
  return { rows, source }
}

// 대상 Task 가 나오면 뒤 페이지는 읽지 않는다. 조회 실패는 목록을 끝까지 읽고도 대상이 없는 경우와 다르다.
export function taskInRun(run: string, task: string): Record<string, unknown> | null {
  const listed = readAll(
    ["orchestration", "task-list", "--run", run],
    "tasks",
    (reason) => {
      throw new Error(`task-list 에서 ${task} 를 확인하지 못했다: ${reason}`)
    },
    (row) => row.id === task,
  )
  const last = listed?.rows.at(-1)
  return last?.id === task ? last : null
}

// 살아 있는 dispatch 가 쓰는 지시서의 실경로 집합. 판정할 수 없으면 null 이다.
//
// 살아 있는 것:
//   - task-list 의 status 가 pending, dispatched, running 인 Task
//   - worker-list 의 dispatchStatus 가 그 셋인 dispatch 의 Task
//   그 Task 의 spec 줄에서 / 로 시작하고 .md 로 끝나는 경로를 모두 실경로로 바꿔 모은다.
//
// worker-list 는 100행씩 나뉘므로 --limit 100 과 --cursor 로 끝까지 읽는다(lib/orca.ts 머리 주석). task-list 도
// 응답에 page.nextCursor 가 있으면 같은 방식으로 읽는다.
// run 이 null 이면 먼저 범위 없이 부른다. task-list 가 Run 을 요구하면 run-list 의 모든 Run 을 읽어 합친다.
// worker 가 아직 없는 pending Task 도 지키려고 worker 의 runId 만으로 범위를 정하지 않는다.
// 아래 가운데 하나라도 맞으면 null 이다. 지시서 폴더는 저장소마다 하나라,
// 부른 터미널에 묶인 Run 만 본 결과로는 다른 Run 의 살아 있는 지시서를 지켜 주지 못한다.
//   - worker-list 의 scope.source 가 all 이 아니다
//   - task-list 응답에 scope.source 가 있는데 all 이 아니다
//   - 살아 있는 dispatch 의 taskId 가 task-list 행에 없다. task-list 가 묶인 Run 의 Task 만 주었을 수 있어서다.
//     task-list 가 scope 를 알리지 않아도 이것으로 범위가 좁았던 응답을 알아챈다
// run 을 주면 그 Run 만 본다. 그 run 이 옛 Run 을 가리키면 새 Run 의 worker 가 쓰는 지시서가 이 목록에 없어 지워질 수 있다.
// 옮기기 전 live_specs.py 도 같았다.
// 조회가 하나라도 실패하면(중간 페이지 실패 포함) null 이다.
export function liveSpecPaths(run: string | null, knownWorkers?: Record<string, unknown>[], onFailure: (reason: string) => void = () => {}): Set<string> | null {
  const scope = run === null ? [] : ["--run", run]
  const workers = knownWorkers && run ? { rows: knownWorkers, source: "flag" } : readAll(["orchestration", "worker-list", ...scope, "--limit", PAGE_LIMIT], "workers", onFailure)
  if (workers === null) return null
  if (run === null && workers.source !== "all") {
    onFailure(`worker-list 가 전체 Run 범위가 아니다(scope.source=${String(workers.source)})`)
    return null
  }
  const tasks = readAll(["orchestration", "task-list", ...scope], "tasks", onFailure)
  if (tasks === null) {
    if (run === null) return scanAllRuns(workers.rows, onFailure)
    return null
  }
  const activeTasks = new Set(workers.rows.filter((w) => ACTIVE.has(String(w.dispatchStatus))).map((w) => w.taskId))
  if (run === null) {
    if (tasks.source !== undefined && tasks.source !== "all") {
      onFailure(`task-list 가 전체 Run 범위가 아니다(scope.source=${String(tasks.source)})`)
      return null
    }
    const known = new Set(tasks.rows.map((task) => task.id))
    for (const id of activeTasks)
      if (!known.has(id)) {
        onFailure(`살아 있는 dispatch 의 Task ${String(id)} 가 task-list 에 없다`)
        return null
      }
  }
  const paths = new Set<string>()
  for (const task of tasks.rows) {
    if (!ACTIVE.has(String(task.status)) && !activeTasks.has(task.id)) continue
    const spec = typeof task.spec === "string" ? task.spec : ""
    for (const path of specPaths(spec)) paths.add(path)
  }
  return paths
}

// 살아 있는 dispatch 의 Task 가 쓴 지시서 경로. 살아 있는 dispatch 의 Task 가 tasks 에 없으면 null 이다
function liveOf(workers: Record<string, unknown>[], tasks: Record<string, unknown>[]): Set<string> | null {
  const activeTasks = new Set(workers.filter((w) => ACTIVE.has(String(w.dispatchStatus))).map((w) => w.taskId))
  const known = new Set(tasks.map((task) => task.id))
  for (const id of activeTasks) if (!known.has(id)) return null
  const paths = new Set<string>()
  for (const task of tasks) {
    if (!ACTIVE.has(String(task.status)) && !activeTasks.has(task.id)) continue
    const spec = typeof task.spec === "string" ? task.spec : ""
    for (const path of specPaths(spec)) paths.add(path)
  }
  return paths
}

// 함께 검사할 다른 활성 지시서. Task 글에는 지워진 파일이나 다른 저장소의 지시서도 있어, 같은 지시서 폴더에 실제로 있는 것만 고른다
export function siblingSpecs(spec: string, live: Iterable<string>): string[] {
  const own = realPath(spec)
  const folder = realPath(dirname(resolve(spec)))
  return [...live].filter((file) => file !== own && dirname(file) === folder && basename(file) !== "spec-common.md" && isFile(file))
}

// 모든 Run 의 살아 있는 dispatch 가 쓰는 지시서의 실경로 집합. 판정할 수 없으면 null 이다.
// 먼저 liveSpecPaths(null) 을 부른다. 부른 터미널이 한 Run 에 묶여 범위가 all 이 아니면(코디네이터 터미널이 늘 그렇다)
// `run-list` 를 nextCursor 가 없을 때까지 따라 Run 마다 worker-list --run 과 task-list --run 을 읽어 합친다.
// Run 마다 살아 있는 dispatch 의 Task 가 그 Run 의 task-list 에 없으면 null 이다. 그 지시서를 모른 채 지우지 않으려는 것이다.
// 리뷰 흔적 정리(cleanup-sweep, remove-worktree)가 다른 Run 에서 도는 리뷰의 지시서와 브랜치를 지우지 않게 쓴다.
export function allLiveSpecPaths(known?: { runs: string[]; workers: Record<string, unknown>[] }): Set<string> | null {
  if (known) {
    // 정리의 소유 확인이 모든 Run 을 이미 읽었다. worker 목록은 재사용하고 Task 만 Run 마다 확인한다.
    const paths = new Set<string>()
    if (known.workers.some((row) => !known.runs.includes(String(row.runId)))) return null
    for (const run of known.runs) {
      const workers = known.workers.filter((row) => row.runId === run)
      const tasks = readAll(["orchestration", "task-list", "--run", run], "tasks")
      const live = tasks === null ? null : liveOf(workers, tasks.rows)
      if (live === null) return null
      for (const path of live) paths.add(path)
    }
    return paths
  }
  const direct = liveSpecPaths(null)
  if (direct !== null) return direct
  return scanAllRuns()
}

// worker-list 전체를 이미 읽었으면 재사용하고, Run 목록은 worker 가 없는 Task 도 포함하게 따로 읽는다.
function scanAllRuns(knownWorkers?: Record<string, unknown>[], onFailure: (reason: string) => void = () => {}): Set<string> | null {
  const ids: string[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  for (;;) {
    const got = orcaJson<{ runs?: unknown; nextCursor?: unknown }>(["orchestration", "run-list", "--limit", PAGE_LIMIT, ...(cursor ? ["--cursor", cursor] : [])])
    if (!got.ok) {
      onFailure(got.error)
      return null
    }
    if (typeof got.data !== "object" || got.data === null || !Array.isArray(got.data.runs)) {
      onFailure("run-list 의 runs 목록이 배열이 아니다")
      return null
    }
    for (const row of got.data.runs) {
      if (typeof row !== "object" || row === null || typeof (row as { id?: unknown }).id !== "string") {
        onFailure("run-list 의 Run id 가 문자열이 아니다")
        return null
      }
      ids.push((row as { id: string }).id)
    }
    const next = got.data.nextCursor
    if (next === undefined || next === null || next === "") break
    if (typeof next !== "string") {
      onFailure("run-list 의 cursor 가 문자열이 아니다")
      return null
    }
    if (seen.has(next)) {
      onFailure("run-list 의 cursor 가 반복된다")
      return null
    }
    seen.add(next)
    cursor = next
  }
  if (knownWorkers?.some((row) => !ids.includes(String(row.runId)))) {
    onFailure("worker 의 Run 이 Run 목록에 없다")
    return null
  }
  const paths = new Set<string>()
  for (const id of new Set(ids)) {
    const workers = knownWorkers ? { rows: knownWorkers.filter((row) => row.runId === id) } : readAll(["orchestration", "worker-list", "--run", id, "--limit", PAGE_LIMIT], "workers", onFailure)
    const tasks = workers === null ? null : readAll(["orchestration", "task-list", "--run", id], "tasks", (reason) => onFailure(`Run ${id}: ${reason}`))
    if (tasks === null || workers === null) return null
    const live = liveOf(workers.rows, tasks.rows)
    if (live === null) {
      onFailure(`Run ${id} 의 Task 또는 worker 목록을 읽거나 살아 있는 dispatch 의 Task 를 확인하지 못했다`)
      return null
    }
    for (const path of live) paths.add(path)
  }
  return paths
}

// 그 Run 의 Task 가 쓴 지시서의 실경로 집합. 상태와 상관없이 그 Run 의 모든 Task 를 본다. 조회가 실패하면 null 이다.
// handoff-cleanup --run 이 그 Run 의 지시서만 옮기는 데 쓴다(Run 규칙은 docs/features/orch/orch-main-coordinator/design.md).
export function runSpecPaths(run: string, onFailure: (reason: string) => void = () => {}): Set<string> | null {
  const tasks = readAll(["orchestration", "task-list", "--run", run], "tasks", onFailure)
  if (tasks === null) return null
  const paths = new Set<string>()
  for (const task of tasks.rows) {
    const spec = typeof task.spec === "string" ? task.spec : ""
    for (const path of specPaths(spec)) paths.add(path)
  }
  return paths
}

// cleanup-sweep 의 이름 규칙으로 지울 후보를 낸다. 파일이 있는지 보지 않는다.
//   specs     <specsDir>/<name>.md, <specsDir>/spec-<name>.md
//   prBodies  옛 위치인 <specsDir 의 부모>/pr-<후보>.md. 후보는 name, branch 의 / 를 모두 - 로 바꾼 것,
//             branch 에서 첫 / 앞을 뗀 나머지(/ 가 없으면 branch 그대로), prNumber 다. 겹치는 경로는 한 번만 낸다
export function specCandidates(opts: { specsDir: string; name: string; branch?: string; prNumber?: number }): {
  specs: string[]
  prBodies: string[]
} {
  const { specsDir, name, branch, prNumber } = opts
  const specs = [join(specsDir, `${name}.md`), join(specsDir, `spec-${name}.md`)]
  const names = [name]
  if (branch) {
    const slash = branch.indexOf("/")
    names.push(branch.replaceAll("/", "-"), slash < 0 ? branch : branch.slice(slash + 1))
  }
  if (prNumber) names.push(String(prNumber))
  const parent = dirname(resolve(specsDir))
  const prBodies = [...new Set(names.map((n) => join(parent, `pr-${n}.md`)))]
  return { specs, prBodies }
}

// 지시서 폴더에서 `브랜치:` 줄이 그 브랜치를 가리키는 지시서. 이름이 워크트리 이름과 달라 specCandidates 가 못 고르는
// 후속 지시서(spec-328-pr3-resync.md 같은 것)를 머지된 브랜치로 찾는다. 폴더 바로 아래의 .md 만 본다. 읽지 못하면 건너뛴다.
// 고르기만 한다. 살아 있는 dispatch 의 지시서를 남기는 일은 deleteSpecs 가 한다
export function specsOnBranch(specsDir: string, branch: string): string[] {
  if (!branch) return []
  let names: string[]
  try {
    names = readdirSync(specsDir).filter((name) => name.endsWith(".md"))
  } catch {
    return []
  }
  return names.sort().flatMap((name) => {
    const file = join(specsDir, name)
    try {
      return branchesOf(readFileSync(file, "utf8")).includes(branch) ? [file] : []
    } catch {
      return []
    }
  })
}

// 같은 이름이 있으면 <이름>.2, <이름>.3 처럼 번호를 붙인다. 휴지통의 파일을 덮어쓰지 않는다.
function uniqueDest(dest: string): string {
  const taken = (target: string) => {
    try {
      lstatSync(target)
      return true
    } catch {
      return existsSync(target)
    }
  }
  if (!taken(dest)) return dest
  let n = 2
  while (taken(`${dest}.${n}`)) n += 1
  return `${dest}.${n}`
}

// 휴지통이 다른 볼륨이면 rename 이 EXDEV 로 실패하므로 복사한 뒤 지운다.
function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
    copyFileSync(from, to)
    unlinkSync(from)
  }
}

// 파일 하나를 destDir 아래로 옮긴다. 같은 이름이 있으면 번호를 붙이고, 옮긴 경로를 돌려준다.
export function moveToTrash(from: string, destDir: string): string {
  const dest = uniqueDest(join(destDir, basename(from)))
  mkdirSync(dirname(dest), { recursive: true })
  moveFile(from, dest)
  return dest
}

const KIND = {
  spec: { object: "지시서를", subject: "지시서" },
  pr: { object: "PR 본문을", subject: "PR 본문" },
} as const

// 정리와 마무리가 같은 휴지통 폴더를 쓰게 하는 기본 경로. root 를 주면 그 아래, 없으면 ORCH_TRASH_ROOT,
// 그것도 없으면 ~/.Trash 다. 날짜 폴더 이름은 cleanup-sweep 의 --trash 기본과 같다.
export function cleanupTrashDir(root = process.env.ORCH_TRASH_ROOT || join(homedir(), ".Trash")): string {
  const day = new Date()
  const stamp = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, "0")}${String(day.getDate()).padStart(2, "0")}`
  return join(root, `orch-cleanup-${stamp}`)
}

// 받은 지시서(specs)와 PR 본문(prBodies)을 휴지통으로 옮긴다. root 는 orch 루트다. 바로 지우지 않는다.
//   - 없는 파일은 건너뛴다. removed 에도 kept 에도 넣지 않는다
//   - live 가 null 이면 모두 kept 다
//   - 실경로가 live 에 든 파일, root 밖의 파일은 kept 다
//   - <trash>/<root 의 폴더 이름>/<root 기준 상대경로> 로 옮긴다. 휴지통으로 옮긴 것은 되살릴 수 있다
//   - apply 가 false 면 파일을 건드리지 않고 할 일을 log 로만 낸다. removed 에는 할 일의 경로가 든다
//   - 옮기다 실패한 파일은 kept 에 이유와 함께 넣고 다음 파일로 간다
//   - 지시서를 옮기면(미리 보기는 옮길 것이면) 옆의 첨부 폴더 <지시서 폴더>/<spec- 를 뗀 이름>/ 도 같은 자리로 옮긴다(attachmentOf).
//     줄은 `지시서 첨부를 휴지통으로 옮길 것 <폴더>`, `지시서 첨부 옮김 <폴더> -> <휴지통>`, 실패는 `지시서 첨부를 남긴다 <폴더>: <이유>` 다.
//     남긴 지시서의 첨부는 건드리지 않는다
export function deleteSpecs(opts: { root: string; specs: string[]; prBodies: string[]; live: Set<string> | null; mode: { trash: string }; apply: boolean; log: (line: string) => void }): {
  removed: string[]
  kept: { path: string; reason: string }[]
} {
  const { live, mode, apply, log } = opts
  const root = resolve(opts.root)
  const rootReal = realPath(root)
  const removed: string[] = []
  const kept: { path: string; reason: string }[] = []
  const keep = (target: string, kind: keyof typeof KIND, reason: string) => {
    kept.push({ path: target, reason })
    log(`${KIND[kind].object} 남긴다 ${target}: ${reason}`)
  }
  const items = [...opts.specs.map((target) => ({ target, kind: "spec" as const })), ...opts.prBodies.map((target) => ({ target, kind: "pr" as const }))]
  for (const { target, kind } of items) {
    if (!isFile(target)) continue
    if (live === null) {
      keep(target, kind, "살아 있는 지시서 목록을 읽지 못했다")
      continue
    }
    const real = realPath(target)
    if (live.has(real)) {
      keep(target, kind, "살아 있는 dispatch 가 쓴다")
      continue
    }
    // root 자신은 안으로 치지 않는다. 지울 대상은 root 아래의 파일이다.
    if (real === rootReal || !inside(real, rootReal)) {
      keep(target, kind, "orch 루트 밖이다")
      continue
    }
    if (kind === "spec") {
      try {
        const spec = readSpecFrontmatter(readFileSync(real, "utf8"))
        if (spec.format === "invalid") {
          keep(target, kind, specDiagnostics(spec).join("; "))
          continue
        }
      } catch (error) {
        keep(target, kind, (error as Error).message)
        continue
      }
    }
    const rel = join(basename(root), relative(rootReal, real))
    if (!apply) {
      log(`${KIND[kind].object} 휴지통으로 옮길 것 ${target}`)
      removed.push(target)
      if (kind === "spec" && existsSync(attachmentOf(real)) && lstatSync(attachmentOf(real)).isDirectory()) log(`지시서 첨부를 휴지통으로 옮길 것 ${attachmentOf(real)}`)
      continue
    }
    const dest = uniqueDest(join(resolve(mode.trash), rel))
    try {
      mkdirSync(dirname(dest), { recursive: true })
      moveFile(target, dest)
    } catch (e) {
      keep(target, kind, `휴지통으로 옮기지 못했다: ${(e as Error).message}`)
      continue
    }
    log(`${KIND[kind].subject} 옮김 ${target} -> ${dest}`)
    removed.push(target)
    if (kind === "spec") moveAttachment(real, rootReal, root, mode.trash, log)
  }
  return { removed, kept }
}

// 지시서에 딸린 코디네이터 입력 폴더. specs/<지시서 이름>/ 이고 지시서 이름은 파일 이름에서 .md 와 앞의 spec- 를 뗀 것이다
export function attachmentOf(spec: string): string {
  return join(dirname(spec), basename(spec, extname(spec)).replace(/^spec-/, ""))
}

function moveAttachment(spec: string, rootReal: string, root: string, trash: string, log: (line: string) => void): void {
  const dir = attachmentOf(spec)
  try {
    if (!lstatSync(dir).isDirectory()) return
  } catch {
    return
  }
  const dest = uniqueDest(join(resolve(trash), basename(root), relative(rootReal, dir)))
  try {
    mkdirSync(dirname(dest), { recursive: true })
    try {
      renameSync(dir, dest)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
      cpSync(dir, dest, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
      rmSync(dir, { recursive: true })
    }
  } catch (e) {
    log(`지시서 첨부를 남긴다 ${dir}: 휴지통으로 옮기지 못했다: ${(e as Error).message}`)
    return
  }
  log(`지시서 첨부 옮김 ${dir} -> ${dest}`)
}

// launch 검사와 완료 근거가 같은 할 일 첫 줄을 읽는다. 예시 블록은 제외한다.
export function taskFirstLine(text: string): { text: string; line: number } | null {
  // 줄 끝의 \r 이 남으면 뒤에 설명이 붙은 `## 할 일 (PR 1)` 제목을 찾지 못한다
  return markdownTaskFirstLine(text.replaceAll("\r\n", "\n"))
}

export { LINE_BREAK } from "../../core/text.ts"

export function featureStageLine(text: string): { text: string; line: number } | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") return spec.meta.loop.stages ? { text: spec.meta.loop.stages, line: spec.line(["loop", "stages"]) } : null
  if (spec.format === "invalid") return null
  const visible = outsideFences(lines(text))
  for (const [index, line] of visible.entries()) {
    if (/^##\s/.test(line)) break
    const match = /^\s*(?:[-*]\s+)?기능 단계\s*:\s*(.*)$/.exec(line)
    if (match) return { text: match[1].trim(), line: index + 1 }
  }
  return null
}

// board.pr_row 나 옛 지시서의 PR 줄 번호로 구현 worker 가 붙을 줄을 정한다.
// 옛 변환기가 YAML 본문에 남긴 PR 줄도 첫 절 앞에서 읽는다
export function prRowLine(text: string): { text: string; line: number } | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "invalid") return null
  if (spec.format === "frontmatter" && spec.meta.board.pr_row !== undefined) {
    return { text: String(spec.meta.board.pr_row), line: spec.line(["board", "pr_row"]) }
  }
  const offset = spec.format === "frontmatter" ? spec.bodyLine - 1 : 0
  const visible = outsideFences(lines(spec.format === "frontmatter" ? spec.body : text))
  for (const [index, line] of visible.entries()) {
    if (/^##\s/.test(line)) break
    const match = /^\s*(?:[-*]\s+)?PR 줄\s*:\s*(.*)$/.exec(line)
    if (match) return { text: match[1].trim().replace(/^`+|`+$/g, ""), line: offset + index + 1 }
  }
  return null
}

// `PR 줄:` 의 번호. 줄이 없거나 1 이상의 정수가 아니면 null 이다(형식 오류는 spec-lint 가 띄우기 전에 막는다)
export function prRowOf(text: string): number | null {
  const found = prRowLine(text)
  return found && /^[1-9]\d*$/.test(found.text) ? Number(found.text) : null
}

export function featureStagesOf(text: string) {
  const stage = featureStageLine(text)
  return stage ? parseFeatureStages(stage.text) : null
}

export function featureSpecTarget(first: string): string | null {
  const match = /^루프를 쓴다\s*\(스펙\s*:\s*(.*?)\s*\)/.exec(first)
  return match
    ? match[1]
        .trim()
        .replace(/^`+|`+$/g, "")
        .trim()
    : null
}

export function featureSpecOf(text: string): string | null {
  const spec = readSpecFrontmatter(text)
  if (spec.format === "frontmatter") return spec.meta.loop.spec ?? (spec.meta.loop.new ? "새로 쓴다" : null)
  if (spec.format === "invalid") return null
  return featureSpecTarget(taskFirstLine(text)?.text ?? "")
}

export function featureFolderOf(text: string, root: string): string | null {
  const target = featureSpecOf(text)
  if (!target || target === "새로 쓴다") return null
  const folder = relative(root, dirname(resolve(root, target)))
  return !folder || folder === ".." || folder.startsWith("../") || isAbsolute(folder) ? null : folder
}
