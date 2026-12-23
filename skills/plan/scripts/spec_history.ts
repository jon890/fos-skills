// 스펙을 Git 의 예전 판과 비교한다. check_feature.ts 가 부른다.
//
// 1. 확인 뒤 바뀐 행(unconfirmedChanges)
//    - 확인 표시는 제목과 첫 `##` 사이의 `확인:` 줄과 `재확인:` 줄이다. 그 표시가 지금 값이 된 커밋의 스펙과 지금 스펙을 비교한다.
//      그 커밋은 첫 부모를 따라 거슬러 찾고, 합친 커밋에서 온 표시는 그 표시를 가진 부모 쪽으로 따라간다(git blame 과 같은 순서).
//    - 보는 행은 요구사항 행과, 확인 때나 지금 누가 칸이 `사용자` 인 결정 행의 결정과 답이다.
//    - 기준 브랜치에 이미 있는 내용은 이번 변경이 아니라 막지 않는다. 기준 커밋과 갈라진 지점 어느 쪽과 같아도 이미 있는 내용이다.
//    - 확인 표시를 아직 커밋하지 않았거나 커밋한 적 없는 스펙은 비교할 판이 없어 지나간다.
//      얕게 받은 checkout 처럼 확인한 커밋을 알 수 없거나, 기준 브랜치를 알 수 없으면 막지 않고 경고만 낸다.
// 2. 옛 글 경고(staleLines): 기준과 갈라진 지점보다 결정의 답이 바뀌었거나 결정이 빠졌는데, 그 번호를 적은 줄이 그대로면 알린다.
//
// 뜻이 같다고 보는 차이: 띄어쓰기, 표 정렬, 링크 주소, 굵게와 인라인 코드 기호, 낱말 하나의 자모 한 개(오타).
// 숫자나 기호가 달라지면 오타로 보지 않는다. 검사기가 뜻을 가릴 수 없는 경계는 덜 막는 쪽에 둔다.

import { existsSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { capture } from "./io.ts"
import { cellsOf, hasCellSeparator } from "./kit/markdown-tables.ts"
import { pySplitLines, pyStrip } from "./kit/py.ts"
import { pyResolve } from "./pylike.ts"

export const ID = /^(?:REQ|R)[1-9][0-9]*$/
export const DECISION_ID = /^(?:DECISION|D)[1-9][0-9]*$/

const REQUIREMENTS = "요구사항과 인수 조건"
const DECISIONS = "결정"

export function gitOut(repo: string, args: string[]): { code: number; stdout: string; stderr: string } {
  return capture(["git", "-C", repo, ...args])
}

// git 저장소 안의 폴더인가. 저장소 밖이면 git 을 띄우지 않는다
export function insideRepo(folder: string): boolean {
  for (let dir = pyResolve(folder); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true
    if (dir === dirname(dir)) return false
  }
}

// origin/HEAD 가 가리키는 브랜치. main 으로 가정하지 않는다
export function originHead(folder: string): string | undefined {
  if (!insideRepo(folder)) return undefined
  const head = gitOut(folder, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
  return head.code === 0 ? head.stdout.trim() || undefined : undefined
}

// 그 커밋의 파일 내용. 커밋이나 파일이 없으면 undefined 다
function textAt(path: string, commit: string): string | undefined {
  const shown = gitOut(dirname(path), ["show", `${commit}:./${basename(path)}`])
  return shown.code === 0 ? shown.stdout : undefined
}

type Line = { no: number; text: string; h2: string; h3: string }

// 코드 블록 밖의 줄과 그 줄이 든 절. 주석 안의 줄도 뺀다
function documentLines(text: string): Line[] {
  const lines: Line[] = []
  let fence: string | null = null
  let h2 = ""
  let h3 = ""
  const visible = text.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ""))
  pySplitLines(visible).forEach((line, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)
    if (marker) {
      if (fence === null) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null
      return
    }
    if (fence) return
    if (line.startsWith("## ")) {
      h2 = pyStrip(line.slice(3))
      h3 = ""
    } else if (line.startsWith("### ")) h3 = pyStrip(line.slice(4))
    lines.push({ no: index + 1, text: line, h2, h3 })
  })
  return lines
}

// 사용자가 확인한 때를 나타내는 줄. 같은 날 다시 확인하면 `재확인:` 줄이 바뀐다
function confirmMark(text: string): string {
  return documentLines(text)
    .filter((line) => line.h2 === "")
    .map((line) => pyStrip(line.text))
    .filter((line) => line.startsWith("확인:") || line.startsWith("재확인:"))
    .join("\n")
}

type Row = { no: number; cells: string[] }

// 한 절의 표에서 ID 행을 ID 로 모은다. 같은 ID 가 둘이면 처음 것만 본다(중복은 check_feature 가 막는다)
function idRows(text: string, section: string, id: RegExp): Map<string, Row> {
  const rows = new Map<string, Row>()
  for (const line of documentLines(text)) {
    if (line.h2 !== section || !pyStrip(line.text).startsWith("|")) continue
    const cells = cellsOf(line.text)
    if (cells.length > 0 && id.test(cells[0]) && !rows.has(cells[0])) rows.set(cells[0], { no: line.no, cells })
  }
  return rows
}

const LINK = /!?\[([^\]\n]*)\]\([^\s)]+(?:\([^\s()]*\)[^\s)]*)*(?:\s+"[^"\n]*")?\)/g
const URL = /\bhttps?:\/\/[^\s`<>)]+/g

// 뜻과 무관한 표기를 뺀 낱말
function words(cell: string): string[] {
  const plain = cell
    .replace(LINK, "$1")
    .replace(URL, "")
    .replace(/`|\*\*|__/g, "")
  return plain.split(/\s+/).filter(Boolean)
}

// 글자 하나를 더하거나 빼거나 바꾸거나, 이웃한 두 글자가 뒤바뀐 것 안쪽인가
function oneEditApart(a: string[], b: string[]): boolean {
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const left = a.length - head - tail
  const right = b.length - head - tail
  if (left <= 1 && right <= 1) return true
  return left === 2 && right === 2 && a[head] === b[head + 1] && a[head + 1] === b[head]
}

// 값을 나타내는 숫자와 기호. 하나라도 달라지면 뜻이 바뀐 것으로 본다
const values = (text: string) => (text.match(/\p{Nd}+|[\p{S}<>=!]/gu) ?? []).join(" ")

// 오타 한 곳. 한글은 자모로 풀어 센다(조희→조회는 하나, 있다→없다는 둘). 한 글자 낱말(안, 못, O, X)은 오타로 보지 않는다
function isTypo(a: string, b: string): boolean {
  if (Math.min([...a].length, [...b].length) < 2 || values(a) !== values(b)) return false
  return oneEditApart([...a.normalize("NFD")], [...b.normalize("NFD")])
}

export function sameMeaning(before: string, after: string): boolean {
  const a = words(before)
  const b = words(after)
  if (a.join("") === b.join("")) return values(a.join(" ")) === values(b.join(" "))
  if (a.length === b.length && a.every((word, i) => word === b[i] || isTypo(word, b[i]))) return true
  return isTypo(a.join(""), b.join(""))
}

type Compared = { id: string; kind: "생겼다" | "빠졌다" | "바뀌었다"; row?: Row }

const sameCells = (a: string[], b: string[]) => a.length === b.length && a.every((cell, i) => sameMeaning(cell, b[i]))

// 두 판에서 달라진 ID 행. compared 는 뜻을 비교할 칸을 고른다. counted 가 거짓인 행은 보지 않는다
function changedRows(before: Map<string, Row>, after: Map<string, Row>, compared: (row: Row) => string[], counted: (before?: Row, after?: Row) => boolean = () => true): Compared[] {
  const changes: Compared[] = []
  for (const id of new Set([...after.keys(), ...before.keys()])) {
    const old = before.get(id)
    const now = after.get(id)
    if (!counted(old, now)) continue
    if (!old) changes.push({ id, kind: "생겼다", row: now })
    else if (!now) changes.push({ id, kind: "빠졌다" })
    else if (!sameCells(compared(old), compared(now))) changes.push({ id, kind: "바뀌었다", row: now })
  }
  return changes
}

const requirementCells = (row: Row) => row.cells.slice(1)
const decisionCells = (row: Row) => row.cells.slice(1, 3)
const userDecided = (row?: Row) => (row?.cells[3] ?? "").startsWith("사용자")

// 요구사항 행과 사용자 결정 행의 달라진 것. 열쇠는 ID 다
function confirmedChanges(before: string, after: string): Map<string, Compared> {
  const changes = [
    ...changedRows(idRows(before, REQUIREMENTS, ID), idRows(after, REQUIREMENTS, ID), requirementCells),
    ...changedRows(idRows(before, DECISIONS, DECISION_ID), idRows(after, DECISIONS, DECISION_ID), decisionCells, (old, now) => userDecided(old) || userDecided(now)),
  ]
  return new Map(changes.map((change) => [change.id, change]))
}

type ConfirmPoint = { commit: string } | { unknown: true } | undefined

// 확인 표시가 지금 값이 된 커밋. 비교할 판이 없으면 undefined, 있어야 하는데 못 찾으면 unknown 이다
function confirmPoint(path: string, mark: string): ConfirmPoint {
  const folder = dirname(path)
  const head = gitOut(folder, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
  if (head.code !== 0) return undefined
  const marked = (commit: string) => {
    const text = textAt(path, commit)
    return text !== undefined && confirmMark(text) === mark
  }
  let at = head.stdout.trim()
  // 작업 트리의 표시가 HEAD 와 다르면 방금 다시 확인한 것이다
  if (!marked(at)) return undefined
  for (;;) {
    const log = gitOut(folder, ["log", "--first-parent", "--format=%H", at, "--", basename(path)])
    let found: string | undefined
    for (const commit of log.code === 0 ? log.stdout.split("\n").filter(Boolean) : []) {
      if (!marked(commit)) break
      found = commit
    }
    if (!found) return { unknown: true }
    const listed = gitOut(folder, ["rev-list", "--parents", "-n", "1", found])
    const side = listed.stdout.trim().split(" ").slice(2).find(marked)
    if (side) {
      at = side
      continue
    }
    // 얕게 받은 저장소의 경계 커밋은 앞 판을 볼 수 없어, 그 커밋이 확인한 커밋인지 알 수 없다
    const cut = gitOut(folder, ["cat-file", "-e", `${found}^`]).code !== 0 && gitOut(folder, ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true"
    return cut ? { unknown: true } : { commit: found }
  }
}

// 기준 커밋과, 기준에서 갈라진 지점
function baseCommits(path: string, base: string): { tip: string; fork: string } {
  const merged = gitOut(dirname(path), ["merge-base", base, "HEAD"])
  return { tip: base, fork: merged.code === 0 ? merged.stdout.trim() : base }
}

export type HistoryResult = { problems: string[]; warnings: string[] }

const HOW = "사용자에게 다시 확인받고 확인 줄의 날짜를 고친다. 같은 날이면 확인 줄 아래 「재확인: <다시 확인받은 것>」 줄을 새로 쓰거나 고친다"

// path 는 저장소 안 스펙의 실제 경로, text 는 지금 내용, base 는 이미 머지된 내용을 가릴 기준이다
export function unconfirmedChanges(path: string, text: string, base: string | undefined): HistoryResult {
  const result: HistoryResult = { problems: [], warnings: [] }
  const mark = confirmMark(text)
  if (!mark || !insideRepo(dirname(path))) return result
  const point = confirmPoint(path, mark)
  if (!point) return result
  if ("unknown" in point) {
    result.warnings.push("경고: 사용자가 확인한 커밋을 Git 기록에서 찾지 못해 확인 뒤 바뀐 행을 검사하지 않았다. 얕게 받은 checkout 이면 이력을 더 받는다")
    return result
  }
  const confirmed = textAt(path, point.commit)
  if (confirmed === undefined) return result
  let changes = [...confirmedChanges(confirmed, text).values()]
  if (base !== undefined) {
    const { tip, fork } = baseCommits(path, base)
    for (const commit of new Set([tip, fork])) {
      const published = textAt(path, commit)
      if (published === undefined) continue
      const own = confirmedChanges(published, text)
      changes = changes.filter((change) => own.has(change.id))
    }
  }
  for (const { id, kind, row } of changes) {
    const line = `${row ? `${row.no}행: ` : ""}${id}: 사용자 확인 뒤 ${DECISION_ID.test(id) ? "사용자 결정 행" : "요구사항 행"}이 ${kind}(확인한 커밋 ${point.commit.slice(0, 7)}). ${HOW}`
    if (base === undefined) result.warnings.push(`경고(기준 브랜치를 몰라 막지 않는다. --base 를 준다): ${line}`)
    else result.problems.push(line)
  }
  return result
}

// 줄이 이 결정 번호를 적었는가. DECISION1 은 DECISION12 와 다르다
const mentions = (line: string, id: string) => new RegExp(`(?<![0-9A-Za-z_])${id}(?![0-9A-Za-z_])`).test(line)

// `스펙 DECISION5·DECISION8` 처럼 어느 문서의 번호인지 밝힌 묶음. 결정 번호는 문서마다 따로 센다
const OWNED = /(스펙|설계)(?:의)?\s*(?:REQ|R|DECISION|D)[0-9]+(?:\s*(?:[·,]|과|와|및)\s*(?:REQ|R|DECISION|D)[0-9]+)*/g
const without = (line: string, owner: string) => line.replace(OWNED, (all, name) => (name === owner ? "" : all))

// 답이 바뀌었거나 빠진 결정의 ID
function answerChanges(before: string, after: string): string[] {
  const changes = changedRows(idRows(before, DECISIONS, DECISION_ID), idRows(after, DECISIONS, DECISION_ID), (row) => row.cells.slice(2, 3))
  return changes.filter((change) => change.kind !== "생겼다").map((change) => change.id)
}

export type Source = { path: string; text: string }

// spec 과 design 은 저장소 안 문서다. design 이 스펙 자신이면(스펙 안 기술 설계 절) 넘기지 않는다
export function staleLines(cwd: string, spec: Source, design: Source | undefined, base: string): string[] {
  if (!insideRepo(dirname(spec.path))) return []
  const { fork } = baseCommits(spec.path, base)
  const specBefore = textAt(spec.path, fork)
  const designBefore = design && textAt(design.path, fork)
  const specChanged = specBefore === undefined ? [] : answerChanges(specBefore, spec.text)
  const designChanged = design && designBefore !== undefined ? answerChanges(designBefore, design.text) : []
  const warnings: string[] = []
  const scan = (doc: Source, before: string | undefined, wanted: (line: Line) => boolean, own: string[]) => {
    if (before === undefined || specChanged.length + own.length === 0) return
    const kept = new Set(pySplitLines(before).map(pyStrip))
    for (const line of documentLines(doc.text)) {
      if (!wanted(line) || !kept.has(pyStrip(line.text))) continue
      // ID 칸에 자기 번호를 쓴 결정 행은 참조가 아니다
      const cells = hasCellSeparator(line.text) ? cellsOf(line.text) : []
      const body = cells.length > 1 && DECISION_ID.test(cells[0]) ? cells.slice(1).join(" | ") : line.text
      const hit = new Set([...specChanged.filter((id) => mentions(without(body, "설계"), id)), ...own.filter((id) => mentions(without(body, "스펙"), id))])
      if (hit.size === 0) continue
      const where = relative(pyResolve(cwd), doc.path)
      warnings.push(`경고: ${where}:${line.no}: ${[...hit].join(", ")} 의 답이 바뀌었는데 이 줄은 그대로다. 옛 내용이 남았는지 확인한다`)
    }
  }
  // 스펙 안 기술 설계 절의 줄도 설계의 줄이다
  scan(spec, specBefore, (line) => line.h2 === REQUIREMENTS || line.h2 === "기술 설계", [])
  if (design) scan(design, designBefore, () => true, designChanged)
  return warnings
}
