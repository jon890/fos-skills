// 스펙을 Git 의 예전 판과 비교한다. check_feature.ts 가 부른다.
//
// 1. 확인 뒤 바뀐 행(unconfirmedChanges)
//    - 확인 표시는 제목과 첫 `##` 사이의 `확인:` 줄과 `재확인:` 줄이다. 그 표시가 지금 값이 된 커밋의 스펙과 지금 스펙을 비교한다.
//      그 커밋은 첫 부모를 따라 거슬러 찾고, 합친 커밋에서 온 표시는 그 표시를 가진 부모 쪽으로 따라간다(git blame 과 같은 순서).
//      파일을 옮긴 커밋을 만나면 옛 경로로 이어 찾는다(git 이 이름 바꿈으로 알아보는 만큼).
//    - 보는 행은 요구사항 행과, 확인 때나 지금 누가 칸이 `사용자` 인 결정 행의 결정과 답이다.
//    - 확인한 커밋 뒤에 기준 브랜치 쪽에서 바꾼 내용은 이번 변경이 아니라 막지 않는다. 기준 커밋과 갈라진 지점 어느 쪽과 같아도 된다.
//      작업 브랜치에서 확인받은 내용을 되돌리거나 지운 것은 기준 브랜치와 같아져도 막는다.
//    - 확인 표시를 아직 커밋하지 않았거나 커밋한 적 없는 스펙은 비교할 판이 없어 지나간다.
//      얕게 받은 checkout 처럼 확인한 커밋을 알 수 없거나, 기준 브랜치를 알 수 없으면 막지 않고 경고만 낸다.
// 2. 옛 글 경고(staleLines): 기준과 갈라진 지점보다 결정의 답이 바뀌었거나 결정이 빠졌는데, 그 번호를 적은 줄이 그대로면 알린다.
//    갈라진 지점에 없는 새 문서는 확인한 때의 판(설계가 그때 없었으면 처음 커밋한 판)과 비교한다.
//
// 뜻이 같다고 보는 차이: 띄어쓰기, 표 정렬, Markdown 링크의 주소, 굵게와 인라인 코드 표시, 낱말 끝의 마침표와 쉼표,
// 두 글자 이상 한글 낱말의 자모 한 개(오타). 숫자, 기호, 라틴 문자, URL, 인라인 코드 안은 글자가 같아야 한다.
// `삼일`처럼 한글로 쓴 수는 오타로 보지 않는다.
// 검사기가 뜻을 가릴 수 없는 경계(`매월`과 `매일`처럼 둘 다 낱말인 자모 한 개)는 덜 막는 쪽에 둔다.

import { existsSync } from "node:fs"
import { dirname, join, relative } from "node:path"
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

// 저장소 최상위와 그 기준의 경로. 옮긴 파일의 옛 폴더가 없어도 읽을 수 있게 최상위에서 git 을 부른다
type Spot = { top: string; rel: string }

function spotOf(path: string): Spot | undefined {
  const shown = gitOut(dirname(path), ["rev-parse", "--show-toplevel"])
  const top = shown.code === 0 ? shown.stdout.trim() : ""
  return top ? { top, rel: relative(top, path) } : undefined
}

// 그 커밋의 파일 내용. 커밋이나 파일이 없으면 undefined 다
function textAt(spot: Spot, commit: string): string | undefined {
  const shown = gitOut(spot.top, ["show", `${commit}:${spot.rel}`])
  return shown.code === 0 ? shown.stdout : undefined
}

// 이 커밋에서 이름을 바꿔 생긴 파일이면 옛 위치
function renamedFrom(spot: Spot, commit: string): Spot | undefined {
  const listed = gitOut(spot.top, ["diff", "--name-status", "-z", "-M", `${commit}^`, commit])
  if (listed.code !== 0) return undefined
  const parts = listed.stdout.split("\0")
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i].startsWith("R")) continue
    if (parts[i + 2] === spot.rel) return { top: spot.top, rel: parts[i + 1] }
    i++
  }
  return undefined
}

type Line = { no: number; text: string; h2: string; h3: string }

// 코드 블록이나 인라인 코드 안의 `<!--` 는 주석이 아니다
const COMMENT = /(^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\2|`[^`\n]*`)|<!--[\s\S]*?-->/gm

// 화면에 보이는 글. HTML 주석을 빼고 줄 번호는 그대로 둔다
export function visibleText(text: string): string {
  return text.replace(COMMENT, (all, code) => (code ? all : all.replace(/[^\n]/g, "")))
}

// 코드 블록 밖의 줄과 그 줄이 든 절. 주석 안의 글은 뺀다
function documentLines(text: string): Line[] {
  const lines: Line[] = []
  let fence: string | null = null
  let h2 = ""
  let h3 = ""
  pySplitLines(visibleText(text)).forEach((line, index) => {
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

const inSection = (section: string) => (line: Line) => line.h2 === section
// 스펙 안 기술 설계 절의 결정 표
const inlineDecisions = (line: Line) => line.h2 === "기술 설계" && line.h3 === DECISIONS

// 한 절의 표에서 ID 행을 ID 로 모은다. 같은 ID 가 둘이면 처음 것만 본다(중복은 check_feature 가 막는다)
function idRows(text: string, wanted: (line: Line) => boolean, id: RegExp): Map<string, Row> {
  const rows = new Map<string, Row>()
  for (const line of documentLines(text)) {
    if (!wanted(line) || !pyStrip(line.text).startsWith("|")) continue
    const cells = cellsOf(line.text)
    if (cells.length > 0 && id.test(cells[0]) && !rows.has(cells[0])) rows.set(cells[0], { no: line.no, cells })
  }
  return rows
}

const LINK = /!?\[([^\]\n]*)\]\([^\s)]+(?:\([^\s()]*\)[^\s)]*)*(?:\s+"[^"\n]*")?\)/g

// 굵게 기호의 짝. `**/.env`, `src/**` 처럼 경로에 쓴 별표는 짝으로 보지 않는다
const BOLD = /\*\*(?=[^\s*/])([^*]*?[^\s*/])\*\*/g

// 뜻과 무관한 표기를 뺀 낱말. 인라인 코드 안은 글자 그대로 둔다
function words(cell: string): string[] {
  const codes: string[] = []
  // 코드 자리는 사용자 영역 글자로 바꿔 두고 낱말을 나눈 뒤 되돌린다
  const masked = cell.replace(/`([^`\n]*)`/g, (_, code: string) => `\uE000${codes.push(code) - 1}\uE000`)
  return masked
    .replace(LINK, "$1")
    .replace(BOLD, "$1")
    .split(/\s+/)
    .map((word) => word.replace(/[.,]+$/, "").replace(/\uE000([0-9]+)\uE000/g, (_, n: string) => codes[Number(n)]))
    .filter(Boolean)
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

const HANGUL_WORD = /^\p{Script=Hangul}{2,}$/u

// `삼일`, `이주일`, `두 번` 처럼 한글로 쓴 수와 단위
const COUNT = /^(?:[일이삼사오육칠팔구십백천만]+|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열)(?:일|주|주일|개월|달|년|시간|분|초|회|번|건|개|명)/

// 오타 한 곳. 자모로 풀어 센다(조희→조회는 하나, 있다→없다는 둘). 한 글자 낱말(안, 못), 한글 밖의 글자가 섞인 낱말, 한글로 쓴 수는 오타로 보지 않는다
const isTypo = (a: string, b: string) => [a, b].every((word) => HANGUL_WORD.test(word) && !COUNT.test(word)) && oneEditApart([...a.normalize("NFD")], [...b.normalize("NFD")])

// 낱말끼리 맞춘다. 띄어쓰기만 다른 곳은 이어 붙인 글자가 같은 묶음으로 맞춘다
function sameWords(a: string[], b: string[], i = 0, j = 0): boolean {
  if (i === a.length || j === b.length) return i === a.length && j === b.length
  if ((a[i] === b[j] || isTypo(a[i], b[j])) && sameWords(a, b, i + 1, j + 1)) return true
  for (let n = 2; n <= 4; n++) {
    if (i + n <= a.length && a.slice(i, i + n).join("") === b[j] && sameWords(a, b, i + n, j + 1)) return true
    if (j + n <= b.length && b.slice(j, j + n).join("") === a[i] && sameWords(a, b, i + 1, j + n)) return true
  }
  return false
}

// 띄어 쓴 숫자를 붙이면 값이 달라져 따로 본다
const digits = (text: string) => (text.match(/\p{Nd}+/gu) ?? []).join(" ")

export function sameMeaning(before: string, after: string): boolean {
  const a = words(before)
  const b = words(after)
  return digits(a.join(" ")) === digits(b.join(" ")) && sameWords(a, b)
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
    ...changedRows(idRows(before, inSection(REQUIREMENTS), ID), idRows(after, inSection(REQUIREMENTS), ID), requirementCells),
    ...changedRows(idRows(before, inSection(DECISIONS), DECISION_ID), idRows(after, inSection(DECISIONS), DECISION_ID), decisionCells, (old, now) => userDecided(old) || userDecided(now)),
  ]
  return new Map(changes.map((change) => [change.id, change]))
}

// 합친 커밋에서 확인 표시를 고르지 않은 쪽(첫 부모)이 갈라진 뒤에 확인한 판. before 는 두 부모가 갈라지기 전 판이다
type Other = { text: string; before: string }
// spots 는 지금 위치와 옮기기 전 위치다
type ConfirmPoint = { commit: string; text: string; spots: Spot[]; others: Other[] } | { unknown: true } | undefined

// 확인 표시가 지금 값이 된 커밋. 비교할 판이 없으면 undefined, 있어야 하는데 못 찾으면 unknown 이다.
// from 은 첫 부모 쪽의 확인한 판을 찾을 때의 시작 커밋이다
function confirmPoint(start: Spot, mark: string, from?: string): ConfirmPoint {
  let spot = start
  const spots = [spot]
  const others: Other[] = []
  const head = gitOut(spot.top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
  if (head.code !== 0) return undefined
  const marked = (commit: string) => {
    const text = textAt(spot, commit)
    return text !== undefined && confirmMark(text) === mark
  }
  // 양쪽에서 각각 확인받고 합쳤으면, 고르지 않은 확인 표시 쪽에서 확인받은 행도 확인한 것이다
  const addOther = (first: string, side: string) => {
    const text = textAt(spot, first)
    const firstMark = text === undefined ? "" : confirmMark(text)
    if (!firstMark || firstMark === mark) return
    const point = confirmPoint(spot, firstMark, first)
    const shared = gitOut(spot.top, ["merge-base", first, side])
    if (!point || "unknown" in point || shared.code !== 0) return
    const before = textAt(spot, shared.stdout.trim()) ?? ""
    // 갈라진 뒤에 다시 확인하지 않은 쪽은 새로 확인한 것이 없다
    if (confirmMark(before) !== firstMark) others.push({ text: point.text, before })
  }
  let at = from ?? head.stdout.trim()
  // 작업 트리의 표시가 HEAD 와 다르면 방금 다시 확인한 것이다
  if (!marked(at)) return undefined
  for (;;) {
    const log = gitOut(spot.top, ["log", "--first-parent", "--format=%H", at, "--", spot.rel])
    let found: string | undefined
    for (const commit of log.code === 0 ? log.stdout.split("\n").filter(Boolean) : []) {
      if (!marked(commit)) break
      found = commit
    }
    if (!found) return { unknown: true }
    const listed = gitOut(spot.top, ["rev-list", "--parents", "-n", "1", found])
    const [, first, ...sides] = listed.stdout.trim().split(" ")
    const side = sides.find(marked)
    if (side) {
      if (from === undefined) addOther(first, side)
      at = side
      continue
    }
    // 얕게 받은 저장소의 경계 커밋은 앞 판을 볼 수 없어, 그 커밋이 확인한 커밋인지 알 수 없다
    const parent = gitOut(spot.top, ["rev-parse", "--verify", "--quiet", `${found}^`])
    const readable = parent.code === 0 && gitOut(spot.top, ["cat-file", "-e", `${found}^`]).code === 0
    if (!readable && gitOut(spot.top, ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true") return { unknown: true }
    const text = textAt(spot, found)!
    const old = readable && textAt(spot, `${found}^`) === undefined ? renamedFrom(spot, found) : undefined
    if (old) {
      const previous = spot
      spot = old
      at = parent.stdout.trim()
      if (marked(at)) {
        spots.push(old)
        continue
      }
      spot = previous
    }
    return { commit: found, text, spots, others }
  }
}

// 기준 커밋과, 기준에서 갈라진 지점
function baseCommits(spot: Spot, base: string): { tip: string; fork: string } {
  const merged = gitOut(spot.top, ["merge-base", base, "HEAD"])
  return { tip: base, fork: merged.code === 0 ? merged.stdout.trim() : base }
}

// 확인한 커밋 뒤에 기준 브랜치 쪽에서 바꿔 이미 머지한 것은 이번 변경에서 뺀다
function withoutPublished(changes: Compared[], confirmed: { commit: string; spots: Spot[] }, text: string, base: string): Compared[] {
  const spot = confirmed.spots[0]
  const anyText = (commit: string) => confirmed.spots.map((each) => textAt(each, commit)).find((each) => each !== undefined)
  const { tip, fork } = baseCommits(spot, base)
  let left = changes
  for (const commit of new Set([tip, fork])) {
    const published = anyText(commit)
    if (published === undefined) continue
    const shared = gitOut(spot.top, ["merge-base", confirmed.commit, commit])
    const before = anyText(shared.code === 0 ? shared.stdout.trim() : confirmed.commit) ?? ""
    const own = confirmedChanges(published, text)
    const theirs = confirmedChanges(before, published)
    left = left.filter((change) => own.has(change.id) || !theirs.has(change.id))
  }
  return left
}

export type HistoryResult = { problems: string[]; warnings: string[] }

const HOW = "사용자에게 다시 확인받고 확인 줄의 날짜를 고친다. 같은 날이면 확인 줄 아래 「재확인: <다시 확인받은 것>」 줄을 새로 쓰거나 고친다"

// path 는 저장소 안 스펙의 실제 경로, text 는 지금 내용, base 는 이미 머지된 내용을 가릴 기준이다
export function unconfirmedChanges(path: string, text: string, base: string | undefined): HistoryResult {
  const result: HistoryResult = { problems: [], warnings: [] }
  const mark = confirmMark(text)
  const spot = mark && insideRepo(dirname(path)) ? spotOf(path) : undefined
  if (!spot) return result
  const point = confirmPoint(spot, mark)
  if (!point) return result
  if ("unknown" in point) {
    result.warnings.push("경고: 사용자가 확인한 커밋을 Git 기록에서 찾지 못해 확인 뒤 바뀐 행을 검사하지 않았다. 얕게 받은 checkout 이면 이력을 더 받는다")
    return result
  }
  const found = confirmedChanges(point.text, text)
  // 합친 커밋의 다른 쪽에서 확인받은 행은 그쪽의 값이 확인한 값이다. 양쪽이 모두 바꿨으면 어느 값이든 확인한 것이다
  for (const other of point.others) {
    const differs = confirmedChanges(other.text, text)
    const chosen = confirmedChanges(other.before, point.text)
    for (const id of confirmedChanges(other.before, other.text).keys()) {
      const change = differs.get(id)
      if (!change) found.delete(id)
      else if (!chosen.has(id)) found.set(id, change)
    }
  }
  let changes = [...found.values()]
  if (base !== undefined && changes.length) changes = withoutPublished(changes, point, text, base)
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
const only = (line: string, owner: string) =>
  [...line.matchAll(OWNED)]
    .filter((match) => match[1] === owner)
    .map((match) => match[0])
    .join(" ")
// 다른 폴더의 문서를 가리키는 `<경로>.md#DECISION2`
const OTHER_DOC = /[^\s()]*\/[^\s()]*\.md#(?:REQ|R|DECISION|D)[0-9]+/g

// 답이 바뀌었거나 빠진 결정의 ID
function answerChanges(before: string, after: string, wanted = inSection(DECISIONS)): string[] {
  const changes = changedRows(idRows(before, wanted, DECISION_ID), idRows(after, wanted, DECISION_ID), (row) => row.cells.slice(2, 3))
  return changes.filter((change) => change.kind !== "생겼다").map((change) => change.id)
}

export type Source = { path: string; text: string }

// 그 파일을 처음 커밋한 판
function firstText(spot: Spot): string | undefined {
  const log = gitOut(spot.top, ["log", "--format=%H", "HEAD", "--", spot.rel])
  const first = log.code === 0 ? log.stdout.split("\n").filter(Boolean).at(-1) : undefined
  return first ? textAt(spot, first) : undefined
}

// spec 과 design 은 저장소 안 문서다. design 이 스펙 자신이면(스펙 안 기술 설계 절) 넘기지 않는다
export function staleLines(cwd: string, spec: Source, design: Source | undefined, base: string | undefined): string[] {
  const spot = insideRepo(dirname(spec.path)) ? spotOf(spec.path) : undefined
  if (!spot) return []
  const fork = base === undefined ? undefined : baseCommits(spot, base).fork
  const mark = confirmMark(spec.text)
  // 갈라진 지점에 없는 새 문서를 비교할 판이다
  let confirmed: ConfirmPoint | null = null
  const point = () => {
    if (confirmed === null) confirmed = mark ? confirmPoint(spot, mark) : undefined
    return confirmed && !("unknown" in confirmed) ? confirmed : undefined
  }
  const specBefore = (fork && textAt(spot, fork)) || point()?.text
  const designSpot = design && spotOf(design.path)
  const designAt = (commit: string | undefined) => (designSpot && commit ? textAt(designSpot, commit) : undefined)
  const designBefore = designSpot && (designAt(fork) || (point() && (designAt(point()!.commit) || firstText(designSpot))))
  const specChanged = specBefore === undefined ? [] : answerChanges(specBefore, spec.text)
  const inlineChanged = specBefore === undefined ? [] : answerChanges(specBefore, spec.text, inlineDecisions)
  const designChanged = design && designBefore !== undefined ? answerChanges(designBefore, design.text) : []
  const warnings: string[] = []
  // ownIds 는 그 줄이 든 설계의 결정 번호다. 설계에 같은 번호가 있으면 스펙의 것은 `스펙`을 붙인 언급만 센다
  const scan = (doc: Source, before: string | undefined, wanted: (line: Line) => boolean, own: string[], ownIds = new Map<string, Row>()) => {
    if (before === undefined || specChanged.length + own.length === 0) return
    const kept = new Set(documentLines(before).map((line) => pyStrip(line.text)))
    for (const line of documentLines(doc.text)) {
      if (!wanted(line) || !kept.has(pyStrip(line.text))) continue
      // ID 칸에 자기 번호를 쓴 결정 행은 참조가 아니다
      const cells = hasCellSeparator(line.text) ? cellsOf(line.text) : []
      const body = (cells.length > 1 && DECISION_ID.test(cells[0]) ? cells.slice(1).join(" | ") : line.text).replace(OTHER_DOC, "")
      const fromSpec = specChanged.filter((id) => mentions(ownIds.has(id) ? only(body, "스펙") : without(body, "설계"), id))
      const hit = new Set([...fromSpec, ...own.filter((id) => mentions(without(body, "스펙"), id))])
      if (hit.size === 0) continue
      const where = relative(pyResolve(cwd), doc.path)
      warnings.push(`경고: ${where}:${line.no}: ${[...hit].join(", ")} 의 답이 바뀌었는데 이 줄은 그대로다. 옛 내용이 남았는지 확인한다`)
    }
  }
  // 스펙 안 기술 설계 절의 줄도 설계의 줄이다
  scan(spec, specBefore, (line) => line.h2 === REQUIREMENTS, [])
  scan(spec, specBefore, (line) => line.h2 === "기술 설계", inlineChanged, idRows(spec.text, inlineDecisions, DECISION_ID))
  if (design) scan(design, designBefore, () => true, designChanged, idRows(design.text, inSection(DECISIONS), DECISION_ID))
  return warnings
}
