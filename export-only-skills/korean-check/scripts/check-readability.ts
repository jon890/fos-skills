#!/usr/bin/env node
// 마크다운 가독성 규칙 중 물결표 오류, 제목과 평문의 엠대시, 본문의 낫표와 가운뎃점은 실패로 막고, 나머지는 경고로 알린다.
//
// **이 파일이 검사 축의 단일 소스다.** references 파일을 읽지 않고 축을 코드에 담는다.
// 사람이 따르는 글쓰기 규칙은 `references/korean-core.md` 가 갖는다.
//
// 사용법:
//     node check-readability.ts <파일.md> [<파일.md>...]
//     node check-readability.ts --text "<제목이나 커밋 메시지>"   파일이 아닌 문자열
//     node check-readability.ts --hook                           PostToolUse 훅 모드 (stdin 으로 JSON)
//
// 발견 줄을 stdout 으로 출력한다. TILDE, DASH, QUOTE, DOT 은 실패 줄을 출력하고 종료 코드 1 로 끝난다. 경고만 있으면 0 이다.
// 사용법 오류이거나 넘긴 경로에 파일이 없거나 읽지 못하면 2 로 끝난다.
// --hook 은 편집 후 알림이므로 종료 코드 0 으로 발견과 고칠 방법을 전달한다.
// 이 모드는 파일 전체를 알린다. 바꾼 줄만 알리는 편집 훅은 korean-style-check.ts --hook 이 이 검사기의 check 를 불러 맡는다.
//
// 실패한 QUOTE 와 DOT 줄 바로 아래에는 `<경로>:<줄>  제안 [<코드>] ...` 줄이 붙는다. 종료 코드에는 넣지 않는다.
// QUOTE 는 낫표를 곧은 따옴표로 바꾼 줄을 그대로 쓸 수 있게 낸다.
// DOT 은 쉼표로 바꾼 예만 낸다. "와/과" 나 목록이 맞는 줄이 많고, 양옆이 숫자인 가운뎃점(11·30)은 쉼표가 어색해 바꾸지 않는다.
// 코드 스팬, 링크 주소, URL, 파일 경로, 한 줄 HTML 주석 안의 기호는 검사처럼 제안에서도 그대로 둔다.
// 경고로 낮춘 에이전트 지침 문서에는 제안을 붙이지 않는다. 손대지 않은 줄까지 고치게 하지 않으려는 것이다.
//
// TILDE 는 취소선 오작동을 막는다. 경고 항목은 문맥을 보고 고칠지 판단한다.
//
// 검사하는 축은 여덟이다.
//
//     NEST   괄호 2겹 중첩
//     SECT   `§` 사용
//     TILDE  한 단락에 이스케이프하지 않은 물결표 2개 이상 (취소선 오작동). 숫자 범위(50~100)도 세고 이스케이프한 형태를 보여 준다
//     DASH   제목과 평문의 엠대시 (목록과 표의 이름-설명 구분은 허용)
//     QUOTE  낫표와 겹낫표. 제목, 평문, 목록, 표 행 모두 본다
//     DOT    가운뎃점(U+00B7, U+2027, U+2219). 제목, 평문, 목록, 표 행 모두 본다
//     PARA   빈 줄 없이 붙어 화면에 한 덩어리로 보이는 긴 문단. 목록 항목은 하나씩 센다. 줄 번호는 문단의 첫 줄이다
//     CELL   너무 긴 표 칸
//
// PARA 와 CELL 은 경고다. 이 플러그인을 쓰는 다른 저장소의 커밋을 갑자기 막지 않으려는 것이다. 임계값은 BLOCK_LIMITS 가 갖는다.
// 길이는 화면에 보이는 글자로 센다(shownBlocks). 코드 블록, frontmatter, HTML 주석, 링크 주소, 강조 표시는 빼고, 코드 스팬과 링크의 글은 센다.
//
// 에이전트가 읽는 지침 문서(SKILL.md, CLAUDE.md, AGENTS.md 와 references/, prompts/, .claude/ 아래)에서는 QUOTE 와 DOT 을 경고로 낮춘다.
// QUOTE 와 DOT 은 사람이 읽는 글에서 AI 가 쓴 글로 보이게 하는 기호다.
// 코드 스팬, 링크, URL, 파일 경로, HTML 주석 안의 기호는 지운 뒤 본다.
//
// 나머지 축은 다른 곳이 맡는다.
//
// - 매핑 표의 금지어는 `korean-style-check.ts` 가 실패로 막고, 인라인 `+` 연결은 같은 검사기가 경고로 알린다
// - 렌더러 고유 동작과 게시 대상 고유 형식은 그 매체를 쓰는 저장소의 검사기가 강제한다
// - 한 문장 한 줄, `=` 와 `→` 압축, bullet 다중 속성은 의미 판단이 필요해 검사하지 않는다
//
// **코드 블록과 링크와 frontmatter 는 검사에서 제외하고, 표 행은 QUOTE, DOT, CELL 만 본다.**
// 규칙이 이들을 미적용 대상으로 정했다. 맨 grep 은 그것을 거르지 않아
// 규칙 자신을 적은 문서까지 잡는 오탐만 낸다.
//
// 이 파일은 명령으로 실행될 때만 스스로 돈다.

import { readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { isMain, readStdin, write } from "./io.ts"
import { cellsOf } from "./kit/markdown-tables.ts"
import { PY_SPACE, normalizeNewlines, pyDecode, pyJson, pySplitLines, pyStrip } from "./kit/py.ts"

const SPACE = PY_SPACE.slice(1, -1)

// 여는 괄호 안에서 다시 괄호가 열리고 닫히는 형태만 잡는다.
const NESTED_PAREN = /\([^()]*\([^()]*\)/

// 목록 항목. 이름과 설명을 엠대시로 나누는 용도가 규칙상 허용이라 DASH 검사에서 뺀다. \d 는 Python 처럼 유니코드 십진수다
const LIST_ITEM = new RegExp(`^(?:[-*+]|\\p{Nd}+\\.)[${SPACE}]`, "u")

// 단락을 끝내는 줄. Setext 제목 밑줄과 구분선이다
const UNDERLINE = /^(?:=+|-+|(?:\*\s*){3,}|(?:_\s*){3,}|(?:-\s*){3,})$/
const ITEM_MARK = /^(?:[-*+]|(\d{1,9})[.)])\s/
// 진행 중인 단락(first 는 그 첫 줄)을 끊고 새 목록 항목을 여는 줄인지 본다.
// 목록이 아닌 단락은 1 이 아닌 번호와 네 칸 넘게 들여쓴 표시로 끊기지 않는다(CommonMark)
function startsItem(raw: string, body: string, first: string | undefined): boolean {
  const item = ITEM_MARK.exec(body)
  if (!item) return false
  if (first !== undefined && ITEM_MARK.test(first)) return true
  return !/^(?: {4}| {0,3}\t)/.test(raw) && (item[1] === undefined || Number(item[1]) === 1)
}

// 홈 경로의 물결표는 범위 표기가 아니다. \w 는 Python 처럼 유니코드 글자와 숫자와 밑줄이다
const HOME_PATH = /~\/[\p{L}\p{N}_./-]+/gu

// 양쪽이 숫자인 범위(50~100). GitHub 는 이것도 취소선으로 짝지으므로 세되, 고쳐 쓸 형태를 그대로 보여 준다
const NUMERIC_RANGE = /\p{Nd}[\p{Nd}.,]*~\p{Nd}[\p{Nd}.,]*/gu
const TILDE_MESSAGE = '한 단락에 물결표가 2개 이상이다: 범위는 "부터 … 까지"나 - 로 풀어 쓰거나 \\~ 로 이스케이프한다'

// 숫자 범위가 있으면 이스케이프한 형태를 덧붙인다. 같은 범위는 한 번만 보인다
function tildeMessage(text: string): string {
  const ranges = [...new Set((text.match(NUMERIC_RANGE) ?? []).map((range) => range.replace(/[.,]+$/, "").replace("~", "\\~")))]
  return ranges.length ? `${TILDE_MESSAGE}. 숫자 범위는 이렇게 쓴다: ${ranges.join(", ")}` : TILDE_MESSAGE
}

// 검사 전에 줄에서 지울 것. 남기면 이들 안의 문자가 위반으로 잡힌다.
// 코드 스팬. 여는 백틱 묶음과 같은 길이의 묶음으로 닫힌다(CommonMark).
// 홀수 개의 역슬래시 뒤 백틱은 이스케이프라 스팬을 열지 않고, 짝수 개 뒤는 연다
const CODE_SPAN = /(?<!`)(?<!(?<!\\)\\(?:\\\\)*)(`+)(?!`)[^]*?(?<!`)\1(?!`)/g
// 마크다운 링크. 홀수 개의 역슬래시 뒤 대괄호는 이스케이프라 링크가 아니다. 글 안의 `\]` 도 닫는 대괄호가 아니다.
// 글 안의 이스케이프하지 않은 `[` 는 받지 않는다. 앞의 본문까지 링크로 묶지 않고, 대괄호가 겹친 링크는 더 검사하는 쪽으로 틀린다.
// 괄호 안은 주소와 선택한 제목(따옴표나 괄호)만 받는다. 공백으로 이어진 일반 문장이면 링크가 아니다.
// 자리 표시 NUL(CODE_MARK)은 주소와 제목 어디에도 받지 않는다
const MD_LINK = /(?<!(?<!\\)\\(?:\\\\)*)\[(?:\\.|[^[\]\\])*\]\(\s*(?:<[^>\n\0]*>|(?:[^\s()<>\\\0]|\\.|\([^\s()\0]*\))+)?(?:\s+(?:"(?:\\.|[^"\\\0])*"|'(?:\\.|[^'\\\0])*'|\((?:\\.|[^)\\\0])*\)))?\s*\)/g

// 기호 검사(QUOTE, DOT) 전에 더 지울 것. 주소와 경로는 본문 글자가 아니다. HTML 주석은 여러 줄에 걸치므로 checkLines 가 상태로 지운다
const AUTOLINK = /<[a-z][a-z0-9+.-]*:[^>\s]*>/gi
const BARE_URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi
// 경로는 슬래시로 이은 두 조각 이상이다. 조각에는 가운뎃점과 낫표도 든다. 파일 이름은 문체에 맞춰 바꿀 수 없다
const FILE_PATH = /(?:~|\.{1,2})?\/?[\p{L}\p{N}_.·‧∙「」『』-]+(?:\/[\p{L}\p{N}_.·‧∙「」『』-]*)+/gu

// 본문에서 막는 기호
const SYMBOLS: { code: string; pattern: RegExp; message: string }[] = [
  { code: "QUOTE", pattern: /[「」『』]/, message: '낫표: 따옴표("")나 백틱으로 바꾸거나 강조 없이 쓴다' },
  { code: "DOT", pattern: /[·‧∙]/, message: '가운뎃점: 쉼표나 "와/과"로 잇거나 목록으로 나눈다' },
]

// 기호 검사 대상 글자. 코드 스팬과 링크를 지운 줄에서 주석과 주소와 경로를 더 지운다
function symbolText(line: string): string {
  return line.replace(AUTOLINK, "").replace(BARE_URL, "").replace(FILE_PATH, "")
}

// raw 는 원문 줄이다. 실패한 QUOTE 와 DOT 에는 그 줄을 고쳐 쓴 제안을 붙인다. 경고로 낮춘 지침 문서에는 붙이지 않는다
function checkSymbols(path: string, n: number, line: string, found: Finding[], warnOnly: boolean, raw: string) {
  const text = symbolText(line)
  for (const { code, pattern, message } of SYMBOLS) {
    if (!pattern.test(text)) continue
    const suggestion = warnOnly ? null : suggest(code, raw)
    found.push({ path, line: n, code, message, ...(warnOnly ? { warn: true } : {}), ...(suggestion ? { suggestion } : {}) })
  }
}

// 고쳐 쓴 줄에서 바꾸지 않을 자리. 코드 스팬, 링크 주소, 자동 링크, URL, 파일 경로, 한 줄 HTML 주석이다.
// 검사가 이 자리의 기호를 보지 않으므로 고쳐 쓴 줄도 이 자리를 그대로 둔다
const KEEP = [CODE_SPAN, /\]\([^)\n]*\)/g, AUTOLINK, BARE_URL, FILE_PATH, /<!--[^]*?-->/g]
function keptMask(raw: string): boolean[] {
  const mask = Array.from({ length: raw.length }, () => false)
  for (const pattern of KEEP) for (const m of raw.matchAll(pattern)) mask.fill(true, m.index, m.index + m[0].length)
  return mask
}

const DOT_MARKS = /[·‧∙]/
const DIGIT = /\p{Nd}/u

// 낫표를 곧은 따옴표로 바꾼 줄. 바꿀 것이 없으면 원문 그대로다
export function rewriteQuotes(raw: string): string {
  const mask = keptMask(raw)
  // 마스크는 UTF-16 위치라 코드 포인트로 나누지 않고 그 위치로 돈다. 바꿀 기호는 모두 한 칸짜리다
  return raw.replace(/[「」『』]/g, (ch, i: number) => (mask[i] ? ch : '"'))
}

// 가운뎃점을 쉼표로 바꾼 줄. 양옆이 숫자인 가운뎃점(11·30 같은 날짜)은 쉼표가 어색할 수 있어 두고, 둔 개수를 함께 돌려준다
export function rewriteDots(raw: string): { text: string; kept: number } {
  const mask = keptMask(raw)
  let out = ""
  let kept = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (!DOT_MARKS.test(ch) || mask[i]) {
      out += ch
      continue
    }
    if (DIGIT.test(raw.slice(0, i).trimEnd().at(-1) ?? "") && DIGIT.test(raw.slice(i + 1).trimStart()[0] ?? "")) {
      kept += 1
      out += ch
      continue
    }
    out = `${out.trimEnd()}, `
    while (raw[i + 1] === " ") i += 1
  }
  return { text: out, kept }
}

// 실패 줄 아래에 붙일 제안. 낫표는 그대로 써도 되는 줄을, 가운뎃점은 문맥을 보고 고를 예시만 낸다.
// 가운뎃점은 "와/과" 로 잇거나 목록으로 나누는 편이 나은 줄이 많아 쉼표로 바꾼 줄을 그대로 쓰라고 하지 않는다
function suggest(code: string, raw: string): string | null {
  const line = raw.trimEnd()
  if (code === "QUOTE") {
    const fixed = rewriteQuotes(line)
    return fixed === line ? null : `고쳐 쓴 줄: ${fixed.trim()}`
  }
  if (code === "DOT") {
    // 같은 줄의 낫표도 실패라 함께 고친 줄을 보인다. 두 제안을 차례로 옮겨 쓰다 한쪽을 되돌리지 않게 한다
    const quoted = rewriteQuotes(line)
    const { text, kept } = rewriteDots(quoted)
    const note = kept ? ` (숫자 사이 가운뎃점 ${kept}개는 두었다. 날짜면 "11월 30일" 처럼 풀어 쓴다)` : ""
    if (text === quoted) return kept ? `숫자 사이 가운뎃점이다. 날짜면 "11월 30일" 처럼, 아니면 쉼표나 "와/과" 로 풀어 쓴다` : null
    return `쉼표로 바꾼 예, "와/과" 나 목록이 맞으면 그쪽으로 고친다${note}: ${text.trim()}`
  }
  return null
}

// 기호 검사에서 코드, 주석, HTML 태그, 링크를 뺀 자리 표시. 링크 주소와 제목에 올 수 없는 NUL 이라 뺀 자리에서 링크가 새로 생기지 않고,
// 백틱이 아니라서 뺀 자리 양옆의 백틱이 짝지어지지 않는다
export const CODE_MARK = " \0 "

// 코드 스팬과 마크다운 링크 하나를 찾는다. 모양은 CODE_SPAN, MD_LINK 와 같다
const SPAN_RUN = new RegExp(CODE_SPAN.source)
const LINK_ONE = new RegExp(MD_LINK.source)
const AUTOLINK_ONE = new RegExp(AUTOLINK.source, "i")
// 링크 글 안에서 시작한 코드 스팬이 글 밖에서 닫히지 않으면 링크로 인정한다. 짝이 없는 백틱은 글의 일반 문자다.
// 글 밖의 같은 줄에서 같은 길이로 닫히면 코드 스팬이 먼저 묶이므로 링크가 아니다
function linkTextClosed(m: RegExpExecArray, text: string): boolean {
  // 글의 끝은 MD_LINK 의 글 부분과 같은 규칙으로 찾는다. 글 안의 이스케이프한 `\](` 는 경계가 아니다
  const end = /^\[(?:\\.|[^[\]\\])*\]/.exec(m[0])![0].length - 1
  return !spanCrosses(m[0].slice(0, end), text.slice(m.index + end))
}

// text 안에서 길이가 run 과 같은 백틱 묶음(앞뒤에 백틱이 없는 것)의 첫 위치를 찾는다. run 은 백틱만으로 이뤄진다
function findBacktickRun(text: string, run: string): { index: number; 0: string } | null {
  for (const m of text.matchAll(/`+/g)) if (m[0].length === run.length) return { index: m.index, 0: m[0] }
  return null
}

// part 안에서 닫히지 않은 백틱 묶음이 뒤따르는 글자 after 에서 같은 길이로 닫히는지 본다
function spanCrosses(part: string, after: string): boolean {
  // 이스케이프한 백틱은 코드 스팬을 열지 못하므로 세지 않는다(CODE_SPAN 과 같은 역슬래시 홀짝 판정)
  for (const run of part.replace(CODE_SPAN, " ").match(/(?<!`)(?<!(?<!\\)\\(?:\\\\)*)`+/g) ?? []) if (findBacktickRun(after, run)) return true
  return false
}
const BACKTICKS = /(?<!`)`+(?!`)/
// 한 줄 안에서 닫힌 대괄호 묶음. 참조형 링크의 글과 식별자 안의 `<!--` 는 주석이 아니다.
// 링크가 아닌 대괄호라도 주석으로 보지 않으면 그 글자를 더 검사하는 쪽으로 틀린다
const BRACKET = /(?<!(?<!\\)\\(?:\\\\)*)\[(?:\\.|[^[\]\\])*\]/
// HTML 여는 태그. 따옴표로 감싼 속성 값 안의 `<!--` 는 주석이 아니다(CommonMark raw HTML). 이스케이프한 `\<` 는 태그가 아니다
// 이스케이프하지 않은 태그 시작. 한 줄에서 끝나지 않은 태그를 찾는 데 쓴다. 이어 붙여 볼 줄 수는 MULTILINE_TAG_LINES 까지다
const TAG_OPEN = /(?<!(?<!\\)\\(?:\\\\)*)<[A-Za-z]/
const MULTILINE_TAG_LINES = 20
const HTML_TAG = /(?<!(?<!\\)\\(?:\\\\)*)<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/
// 코드 스팬이 넘지 못하는 줄. 빈 줄, 제목, Setext 제목 밑줄과 구분선, 목록 항목, 표 행, 인용, 펜스, HTML 블록 시작은 새 블록이다
const BLOCK_START = /^\s*(?:$|<\/?[A-Za-z]|(?:=+|-{2,}|\*{3,}|_{3,})\s*$|#{1,6}(?:\s|$)|[-*+]\s|\d+[.)]\s|\||>|```|~~~)/
const HEADING = /^\s*#{1,6}(?:\s|$)/

// tagLeft 는 여러 줄에 걸친 HTML 태그에서 다음 줄부터 더 건너뛸 글자 수다(줄바꿈 포함)
export type ScanState = { inComment: boolean; span: string; tagLeft: number }

// 참조형 링크. 정의 줄(`[이름]: 주소`)이 있는 이름만 링크다. 이름은 대소문자를 가리지 않는다
// 정의 줄은 이름, 주소, 선택한 제목만으로 끝나야 한다. 주소 뒤에 다른 글자가 이어지면 정의가 아니라 본문이다
// 주소 문법은 MD_LINK 와 같다. 이스케이프하지 않은 괄호는 한 겹으로 짝이 맞아야 한다
// 주소와 제목은 다음 줄에 와도 된다. 여러 줄을 이어 붙인 글에서 정의가 끝나는 줄까지만 맞춘다.
// 주소 다음 줄에서 연 제목이 닫히지 않거나 제목 뒤에 글자가 이어지면 정의는 주소 줄에서 끝나고, 그 줄은 본문이다
const REF_DEF = /^ {0,3}\[([^\]\n]+)\]:\s*(?:<[^>\n]*>|(?:[^\s()<>\\]|\\.|\([^\s()]*\))+)(?:\s+(?:"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|\((?:\\[^]|[^)\\])*\)))?[^\S\n]*(?=\n|$)/
// 각주(`[^이름]:`)는 정의와 모양이 같지만 다음 줄이 주소가 아니라 본문이라 이어 보지 않는다
const FOOTNOTE = /^ {0,3}\[\^/
// 정의가 이어지지 못하는 줄. 새 블록과 주석이다. `<주소>` 는 태그가 아니므로 이어 본다. `<이름>` 처럼 태그와 모양이 같으면 태그로 보아 더 검사하는 쪽으로 틀린다
const DEF_BREAK = /^\s*<(?:[!?]|\/?[A-Za-z][A-Za-z0-9-]*(?:\s|\/?>|$))/
const ANGLE_START = /^\s*</
const REF_DEF_LINES = 20
const REF_LINK = /(?<!(?<!\\)\\(?:\\\\)*)\[((?:\\.|[^[\]\\])*)\](?:\[((?:\\.|[^[\]\\])*)\])?/g
const refLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase()

// index 줄에서 시작하는 정의의 이름과 줄 수를 찾는다. 주석이나 줄을 넘는 코드 스팬 안이면 정의가 아니다
function refDefAt(lines: string[], index: number, state: ScanState): { label: string; count: number } | null {
  if (state.inComment || state.span || state.tagLeft) return null
  const tail = FOOTNOTE.test(lines[index]) ? [] : lines.slice(index + 1, index + REF_DEF_LINES)
  const end = tail.findIndex((line) => (ANGLE_START.test(line) ? DEF_BREAK : BLOCK_START).test(line))
  const m = REF_DEF.exec([lines[index], ...(end < 0 ? tail : tail.slice(0, end))].join("\n"))
  return m && { label: refLabel(m[1]), count: m[0].split("\n").length }
}

// 정의 줄의 이름과 줄 번호를 모은다. 본문 검사와 같게 frontmatter, 코드 블록, HTML 주석 안은 건너뛴다.
// 정의 줄은 주소와 제목을 훑지 않는다. 제목 안의 `<!--` 가 주석을 열지 않게 한다.
// 정의는 진행 중인 문단을 끊지 못한다(CommonMark). 문서 처음, 빈 줄, 앞 정의 줄 뒤에서만 정의로 본다
// HTML 블록. pre, script, style, textarea 는 닫는 태그까지, 나머지 태그로 시작한 블록은 빈 줄까지 이어진다(CommonMark).
// 블록 안의 줄은 HTML 원문이라 정의가 아니다. 넓게 잡으면 정의를 덜 모아 더 검사하는 쪽으로 틀린다
const RAW_BLOCK = /^ {0,3}<(pre|script|style|textarea)(?:\s|>|$)/i
const HTML_BLOCK = /^ {0,3}<\/?[A-Za-z]/

// 원시 HTML 블록(raws)의 줄도 함께 돌려준다. 그 안의 `<!--` 는 주석을 열지 않는다
function linkRefs(lines: string[]): { refs: Set<string>; defs: Set<number>; raws: Set<number> } {
  const refs = new Set<string>()
  const defs = new Set<number>()
  const raws = new Set<number>()
  const state: ScanState = { inComment: false, span: "", tagLeft: 0 }
  let inFront = false
  let fence: Fence | null = null
  let rawEnd = "" // 닫는 태그를 기다리는 HTML 블록
  let inHtml = false // 빈 줄에서 끝나는 HTML 블록
  lines.forEach((raw, index) => {
    // 앞줄에서 시작한 정의에 든 줄이다
    if (defs.has(index)) return
    const stripped = pyStrip(raw)
    if (stripped === "---" && (index === 0 || inFront)) {
      inFront = index === 0
      return
    }
    if (inFront) return
    if (!state.inComment && !rawEnd && !inHtml) {
      const step = stepFence(fence, lines, index)
      fence = step.fence
      if (step.inside) return
    }
    // HTML 블록 줄도 주석 상태는 본문 검사와 같게 따라간다
    const skip = () => void outsideComments(lines, index, state)
    if (rawEnd) {
      raws.add(index)
      if (raw.toLowerCase().includes(rawEnd)) rawEnd = ""
      return
    }
    if (inHtml) {
      if (!stripped) inHtml = false
      return skip()
    }
    if (!state.inComment && !state.span) {
      const block = RAW_BLOCK.exec(raw)
      if (block) {
        raws.add(index)
        if (!raw.toLowerCase().includes(`</${block[1].toLowerCase()}>`)) rawEnd = `</${block[1].toLowerCase()}>`
        return
      }
      if (HTML_BLOCK.test(raw)) {
        inHtml = true
        return skip()
      }
    }
    // 앞 줄이 끝난 블록(ATX 제목, 펜스 닫기, Setext 밑줄과 구분선)이어도 정의를 열 수 있다. 진행 중인 문단 뒤는 열 수 없다
    const prev = index > 0 ? lines[index - 1] : ""
    const opens = index === 0 || !pyStrip(prev) || defs.has(index - 1) || HEADING.test(prev) || FENCE_LINE.test(pyStrip(prev)) || /^\s*(?:=+|-{2,}|\*{3,}|_{3,})\s*$/.test(prev)
    const def = opens ? refDefAt(lines, index, state) : null
    // 공백뿐인 이름은 정의가 아니다
    if (def?.label) {
      refs.add(def.label)
      for (let k = 0; k < def.count; k++) defs.add(index + k)
    } else outsideComments(lines, index, state)
  })
  return { refs, defs, raws }
}

// 정의가 있는 참조형 링크(`[글][이름]`, `[글][]`, `[이름]`)를 지운다. 정의가 없으면 링크가 아닌 글자라 남긴다
function stripRefLinks(text: string, refs: Set<string>): string {
  if (!refs.size) return text
  // 지운 자리에는 CODE_MARK 를 남겨 양옆의 백틱이 붙거나 새 인라인 링크 주소가 생기지 않게 한다.
  // 후보 안에서 시작한 백틱이 후보 밖의 같은 줄에서 닫히면 코드 스팬이 먼저 묶이므로 지우지 않는다. 그 판정은 stripNoise 에 맡긴다
  return text.replace(REF_LINK, (m: string, label: string, ref: string | undefined, offset: number) =>
    !spanCrosses(m, text.slice(offset + m.length)) && refs.has(refLabel(ref || label)) ? CODE_MARK : m,
  )
}

// 여는 백틱 묶음이 같은 블록의 다음 줄들에서 같은 길이로 닫히는지 본다. 제목과 표 행은 한 줄짜리 블록이다
function closesLater(lines: string[], index: number, run: string): boolean {
  if (HEADING.test(lines[index]) || pyStrip(lines[index]).startsWith("|")) return false
  for (let j = index + 1; j < lines.length; j++) {
    if (BLOCK_START.test(lines[j])) return false
    if (findBacktickRun(lines[j], run)) return true
  }
  return false
}

// 기호 검사에 쓸 글자를 고른다. HTML 주석 안과 줄을 넘는 코드 스팬 안은 빼고, 상태를 다음 줄로 넘긴다.
// 왼쪽부터 먼저 시작한 것이 이긴다. 주석 안의 백틱은 코드 스팬이 아니고, 코드 스팬과 링크 안의 `<!--` 는 주석이 아니다.
// 한 줄 안의 코드 스팬과 링크는 그대로 두고 stripNoise 가 지운다.
// 블록 경계가 애매하면 스팬으로 보지 않는다. 그 편이 기호를 놓치지 않고 더 잡는 쪽으로 틀린다
function outsideComments(lines: string[], index: number, state: ScanState): string {
  let out = ""
  let rest = lines[index]
  if (state.tagLeft) {
    if (rest.length < state.tagLeft) {
      state.tagLeft -= rest.length + 1
      return out
    }
    rest = rest.slice(state.tagLeft)
    state.tagLeft = 0
    out = CODE_MARK
  }
  while (rest) {
    if (state.inComment) {
      const end = rest.indexOf("-->")
      if (end < 0) return out
      rest = rest.slice(end + 3)
      state.inComment = false
      continue
    }
    if (state.span) {
      const end = findBacktickRun(rest, state.span)
      if (!end) return out
      rest = rest.slice(end.index + end[0].length)
      state.span = ""
      continue
    }
    const comment = rest.indexOf("<!--")
    // 백틱을 품은 링크와 대괄호는 건너뛰지 않는다. 그 안에서 시작한 코드 스팬이 묶음 밖까지 이어질 수 있어 백틱 판정을 먼저 한다
    // 링크는 글 부분만 본다. 제목 안의 백틱은 코드 스팬이 아니다
    const plain = (m: RegExpExecArray | null) => (m && !m[0].includes("`") ? m : null)
    const linkMatch = LINK_ONE.exec(rest)
    const link = linkMatch && linkTextClosed(linkMatch, rest) ? linkMatch : null
    // 자동 링크(`<주소>`)도 태그처럼 통째로 자리 표시로 바꾼다. 주소 안의 백틱은 코드 구분자가 아니다
    const tag = [HTML_TAG.exec(rest), AUTOLINK_ONE.exec(rest)].filter((m) => m !== null).sort((a, b) => a!.index - b!.index)[0] ?? null
    const bracket = plain(BRACKET.exec(rest))
    const tick = BACKTICKS.exec(rest)
    const first = Math.min(comment < 0 ? Infinity : comment, link?.index ?? Infinity, tag?.index ?? Infinity, bracket?.index ?? Infinity, tick?.index ?? Infinity)
    // 따옴표 속성 값이 다음 줄로 이어지는 태그. 같은 단락의 다음 줄들과 이어 붙여 태그가 끝나는 곳까지 건너뛴다
    const open = TAG_OPEN.exec(rest)
    if (open && open.index < first) {
      const tail = lines.slice(index + 1, index + 1 + MULTILINE_TAG_LINES)
      const blank = tail.findIndex((l) => !pyStrip(l))
      const joined = [rest.slice(open.index), ...(blank < 0 ? tail : tail.slice(0, blank))].join("\n")
      const whole = HTML_TAG.exec(joined)
      const here = rest.length - open.index
      if (whole && whole.index === 0 && whole[0].length > here) {
        state.tagLeft = whole[0].length - here - 1
        return `${out}${rest.slice(0, open.index)}${CODE_MARK}`
      }
    }
    if (first === Infinity) return out + rest
    // HTML 태그는 본문 글자가 아니다. 속성 안의 백틱이 본문의 백틱과 짝지어지지 않게 자리 표시로 바꾼다
    if (tag && tag.index === first) {
      out += `${rest.slice(0, first)}${CODE_MARK}`
      rest = rest.slice(first + tag[0].length)
      continue
    }
    // 인라인 링크는 통째로 자리 표시로 바꾼다. 링크 글은 원래 검사에서 빼고, 제목 안의 백틱이 본문의 백틱과 짝지어지지 않게 한다
    if (link && link.index === first) {
      out += `${rest.slice(0, first)}${CODE_MARK}`
      rest = rest.slice(first + link[0].length)
      continue
    }
    if (bracket && bracket.index === first) {
      out += rest.slice(0, first + bracket[0].length)
      rest = rest.slice(first + bracket[0].length)
      continue
    }
    if (tick && tick.index === first) {
      // `\`` 는 이스케이프한 백틱이라 본문 글자다. 남은 묶음도 스팬을 열지 않는 쪽으로 본다
      if ((/\\*$/.exec(rest.slice(0, first))?.[0].length ?? 0) % 2 === 1) {
        out += rest.slice(0, first + tick[0].length)
        rest = rest.slice(first + tick[0].length)
        continue
      }
      const span = SPAN_RUN.exec(rest.slice(first))
      if (span && span.index === 0) {
        out += rest.slice(0, first + span[0].length)
        rest = rest.slice(first + span[0].length)
      } else if (closesLater(lines, index, tick[0])) {
        state.span = tick[0]
        return `${out}${rest.slice(0, first)}${CODE_MARK}`
      } else {
        out += rest.slice(0, first + tick[0].length)
        rest = rest.slice(first + tick[0].length)
      }
      continue
    }
    // `\<!--` 는 이스케이프한 글자라 화면에 보이는 본문이다. 앞의 역슬래시가 홀수 개일 때만 이스케이프다
    const slashes = /\\*$/.exec(rest.slice(0, first))?.[0].length ?? 0
    if (slashes % 2 === 1) {
      out += rest.slice(0, first + 4)
      rest = rest.slice(first + 4)
      continue
    }
    // 뺀 자리에 공백을 남겨 양옆의 글자가 붙어 새 구문(참조형 링크 같은 것)을 만들지 않게 한다
    out += `${rest.slice(0, first)}${CODE_MARK}`
    rest = rest.slice(first + 4)
    // `<!-->` 와 `<!--->` 는 그 자리에서 끝나는 빈 주석이다(CommonMark)
    const empty = /^-?>/.exec(rest)
    if (empty) {
      rest = rest.slice(empty[0].length)
      continue
    }
    state.inComment = true
  }
  return out
}

// 코드 블록 펜스. mark 는 여는 묶음이고, quoted 는 인용 안에서 열렸는지, indent 는 목록 표시와 같은 줄에서 열렸을 때 그 항목 내용이 시작하는 칸이다
export type Fence = { mark: string; quoted: boolean; indent: number }
// 인용과 목록 표시 뒤에서도 열린다. 백틱 펜스의 뒷글에는 백틱이 올 수 없다(CommonMark). 한 줄에서 닫힌 세 백틱은 코드 스팬이다
const FENCE_OPEN = /^(\s*(?:(?:>|[-*+]\s|\d{1,9}[.)]\s)\s*)*)(`{3,}(?!.*`)|~{3,})/
const FENCE_LINE = /^(?:`{3,}|~{3,})/
const LIST_MARK = /[-*+.)]/
const columns = (text: string) => text.replaceAll("\t", "    ").length

// 열린 펜스에서 다음 줄이 코드 블록에 드는지(inside), 닫는 줄인지(closed), 펜스를 담은 인용이나 목록 항목이 끝났는지(left)를 가린다.
// 같은 글자로 여는 묶음만큼 길고 뒤에 글자가 없는 줄만 닫는다
function fenceLine(fence: Fence, raw: string): "inside" | "closed" | "left" {
  const stripped = pyStrip(raw)
  if (fence.quoted ? !/^(?:[-*+]\s|\d{1,9}[.)]\s)?>/.test(stripped) : stripped !== "" && columns(/^\s*/.exec(raw)![0]) < fence.indent) return "left"
  const text = fence.quoted ? stripped.replace(/^[\s>]+/, "") : stripped
  return text.length >= fence.mark.length && text === fence.mark[0].repeat(text.length) ? "closed" : "inside"
}

// index 줄을 읽은 뒤의 펜스 상태와, 그 줄이 코드 블록(여는 줄과 닫는 줄 포함)인지를 돌려준다
export function stepFence(fence: Fence | null, lines: string[], index: number): { fence: Fence | null; inside: boolean } {
  const state = fence && fenceLine(fence, lines[index])
  if (state === "inside" || state === "closed") return { fence: state === "closed" ? null : fence, inside: true }
  const open = FENCE_OPEN.exec(lines[index])
  if (!open) return { fence: null, inside: false }
  const next = { mark: open[2], quoted: open[1].includes(">"), indent: LIST_MARK.test(open[1]) ? columns(open[1]) : 0 }
  // 닫지 않은 물결표 펜스는 코드 블록으로 보지 않는다. 뒤의 본문을 모두 건너뛰지 않고 더 검사하는 쪽으로 틀린다
  if (next.mark[0] === "~") {
    const end = lines
      .slice(index + 1)
      .map((line) => fenceLine(next, line))
      .find((found) => found !== "inside")
    if (end !== "closed") return { fence: null, inside: false }
  }
  return { fence: next, inside: true }
}

// 에이전트가 읽는 지침 문서. 사람이 읽는 글이 아니라 QUOTE 와 DOT 을 경고로 낮춘다.
// 편집 훅이 손대지 않은 줄까지 실패로 알려 에이전트가 범위 밖 문장을 고치지 않게 한다.
// docs/ 는 사람이 읽는 설계 문서인 저장소가 많아 넣지 않는다.
// 경로는 절대 경로로 바꿔 본다. 지침 폴더 안에서 상대 경로로 넘겨도 같은 판정이 나와야 한다
const AGENT_FILES = new Set(["SKILL.md", "CLAUDE.md", "AGENTS.md"])
const AGENT_DIRS = new Set(["references", "prompts", ".claude"])
export function isAgentDoc(path: string): boolean {
  const parts = resolve(path).split(/[\\/]/)
  return AGENT_FILES.has(parts.at(-1) ?? "") || parts.slice(0, -1).some((part) => AGENT_DIRS.has(part))
}

const USAGE = `사용법:
    node check-readability.ts <파일.md> [<파일.md>...]
    node check-readability.ts --text "<제목이나 커밋 메시지>"
    node check-readability.ts --hook          PostToolUse 훅 모드 (stdin 으로 JSON)
`

const FAILURES = new Set(["TILDE", "DASH", "QUOTE", "DOT"])
export const isFailure = (f: Finding) => FAILURES.has(f.code) && !f.warn
const level = (f: Finding) => (isFailure(f) ? "실패" : "경고")
const status = (found: Finding[]) => (found.some(isFailure) ? 1 : 0)

// suggestion 은 실패한 QUOTE, DOT 에 붙는 고쳐 쓴 줄이다. 출력에서는 발견 줄 바로 아래 `제안` 줄이 된다
export type Finding = { path: string; line: number; code: string; message: string; warn?: boolean; suggestion?: string }

// 발견 하나를 출력 줄로 바꾼다. 제안 줄도 `경로:줄` 로 시작해, 줄 번호로 발견을 나누는 check-diff.ts 와 편집 훅이 같은 줄로 묶는다.
// 제안 줄은 실패도 경고도 아니라 종료 코드에 넣지 않는다
export function findingRows(f: Finding, where = `${f.path}:${f.line}`): string[] {
  const row = `${where}  ${level(f)} [${f.code}] ${f.message}`
  return f.suggestion ? [row, `${where}  제안 [${f.code}] ${f.suggestion}`] : [row]
}

// 코드 스팬과 마크다운 링크를 지운다.
//
// 원문을 왼쪽부터 한 번 훑어 먼저 시작한 것을 지운다. 정규식으로 하나씩 차례로 지우면
// 앞에서 지운 자리 때문에 원문에 없던 링크나 코드 스팬이 생긴다(제목 안의 백틱과 본문의 백틱이 짝지어지는 것 같은 경우).
// 링크는 글에 백틱이 없을 때만 통째로 지운다. 글에 백틱이 있으면 코드 스팬이 먼저 묶일 수 있어 백틱부터 판정한다.
// `[텍스트](경로)` 는 괄호를 품고 있어 남기면 중첩 괄호로 오인되므로 링크 전체를 지운다.
// 기호 검사는 지운 자리에 CODE_MARK 를 남기고, 다른 규칙은 공백을 남겨 코드만 있는 줄을 빈 줄처럼 읽는다
function stripNoise(line: string, mark = " "): string {
  let out = ""
  let rest = line
  while (rest) {
    const span = SPAN_RUN.exec(rest)
    const found = LINK_ONE.exec(rest)
    const link = found && linkTextClosed(found, rest) ? found : null
    const first = [span, link, AUTOLINK_ONE.exec(rest)].filter((m) => m !== null).sort((a, b) => a!.index - b!.index)[0]
    if (!first) break
    out += rest.slice(0, first.index) + mark
    rest = rest.slice(first.index + first[0].length)
  }
  // 글이 코드뿐인 링크(`[` 백틱 글 백틱 `](경로)`)는 코드를 지운 뒤 남은 `[ ](경로)` 를 지운다. 글에 남은 본문이 없어 놓칠 글자가 없다
  return (out + rest).replace(MD_LINK, (m) => (/^\[[\s\0]*\]\(/.test(m) ? mark : m))
}

// 화면에서 한 덩어리로 보이는 글. text 는 보이는 글자이고, cell 은 표 칸의 번호(1부터)다
export type Block = { code: "PARA" | "CELL"; line: number; cell: number; text: string }

// 이 글자 수를 넘으면 알린다. 2026-12-24 에 이 저장소의 사람이 읽는 문서로 재서 정했다
export const BLOCK_LIMITS = { PARA: 300, CELL: 150 } as const

const COMMENT_OR_CODE = new RegExp(`\\\\<!--|<!--|${CODE_SPAN.source}`)
// 줄에서 HTML 주석을 뺀다. open 은 앞줄에서 연 주석 안인지다. 코드 스팬 안의 `<!--` 는 주석이 아니다
function cutComments(line: string, open: boolean): { text: string; open: boolean } {
  let out = ""
  let rest = line
  while (rest) {
    if (open) {
      const end = rest.indexOf("-->")
      if (end < 0) return { text: out, open }
      rest = rest.slice(end + 3)
      open = false
      continue
    }
    const m = COMMENT_OR_CODE.exec(rest)
    if (!m) break
    open = m[0] === "<!--"
    out += open ? rest.slice(0, m.index) : rest.slice(0, m.index + m[0].length)
    rest = rest.slice(m.index + m[0].length)
  }
  return { text: out + rest, open }
}

const IMAGE = new RegExp(`!${MD_LINK.source}`, "g")
const LINK_LABEL = /^\[((?:\\.|[^[\]\\])*)\]/
// 화면에 보이는 글자만 남긴다. 코드 스팬의 글은 보이는 글자라 자리 표시로 빼 두었다가 되돌린다
function shownText(raw: string, refs: Set<string>): string {
  const codes: string[] = []
  return raw
    .replace(CODE_SPAN, (m: string, ticks: string) => `\0${codes.push(m.slice(ticks.length, -ticks.length)) - 1}\0`)
    .replace(IMAGE, "")
    .replace(MD_LINK, (m) => LINK_LABEL.exec(m)?.[1] ?? "")
    .replace(REF_LINK, (m: string, label: string, ref: string | undefined) => (refs.has(refLabel(ref || label)) ? label : m))
    .replace(AUTOLINK, "")
    .replace(BARE_URL, "")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ")
    .replace(/\*\*|~~/g, "")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/\0(\d+)\0/g, (_, index: string) => codes[Number(index)])
    .replace(/\s+/g, " ")
    .trim()
}

// 문단, 목록 항목, 표 칸을 보이는 글자로 모은다. 빈 줄, 제목, 구분선, 표, 코드 블록, 주석뿐인 줄에서 문단이 끝난다
export function shownBlocks(lines: string[]): Block[] {
  const { refs, defs, raws } = linkRefs(lines)
  const blocks: Block[] = []
  let para: { line: number; rows: string[] } | null = null
  let fence: Fence | null = null
  let inFront = false
  let inComment = false
  let inList = false // 목록 안의 네 칸 들여쓰기는 코드 블록이 아니라 항목에 이어진 문단이다
  const flush = () => {
    if (para) blocks.push({ code: "PARA", line: para.line, cell: 0, text: shownText(para.rows.join(" ").replace(ITEM_MARK, ""), refs) })
    para = null
  }

  lines.forEach((raw, index) => {
    if (pyStrip(raw) === "---" && (index === 0 || inFront)) {
      inFront = index === 0
      return
    }
    if (inFront) return
    if (!inComment && !raws.has(index)) {
      const step = stepFence(fence, lines, index)
      fence = step.fence
      if (step.inside) return flush()
    }
    if (defs.has(index) || raws.has(index)) return flush()
    const cut = cutComments(raw, inComment)
    inComment = cut.open
    const body = pyStrip(cut.text.replace(/^[>\s]+/, ""))
    if (!body || HEADING.test(body) || UNDERLINE.test(body)) return flush()
    if (body.startsWith("|")) {
      flush()
      cellsOf(body).forEach((cell, i) => blocks.push({ code: "CELL", line: index + 1, cell: i + 1, text: shownText(cell, refs) }))
      return
    }
    if (startsItem(raw, body, para?.rows[0])) {
      flush()
      inList = true
    } else if (!para && !/^\s/.test(raw)) inList = false
    else if (!para && !inList && /^(?: {4}|\t)/.test(raw)) return
    para ??= { line: index + 1, rows: [] }
    para.rows.push(body)
  })
  flush()
  return blocks
}

export const isLong = (block: Block): boolean => block.text.length > BLOCK_LIMITS[block.code]

function blockMessage({ code, cell, text }: Block): string {
  const size = `${text.length}자다(기준 ${BLOCK_LIMITS[code]}자)`
  return code === "PARA" ? `붙어 보이는 문단이 ${size}: 두세 문장마다 빈 줄로 나누거나 목록으로 쓴다` : `${cell}번째 표 칸이 ${size}: 한두 문장으로 줄이고 나머지는 표 밖의 문단이나 목록으로 뺀다`
}

// 줄 목록을 검사해 발견 목록을 반환한다. 순서는 만난 차례다. TILDE 는 단락이 끝날 때, PARA 와 CELL 은 맨 뒤에 더한다.
export function checkLines(path: string, lines: string[], agentDoc = false): Finding[] {
  const found: Finding[] = []
  let fence: Fence | null = null
  const comment: ScanState = { inComment: false, span: "", tagLeft: 0 }
  const { refs, defs, raws } = linkRefs(lines)
  let inFront = false
  let para: [number, string][] = [] // 물결표는 단락 단위로 세야 한다. 취소선이 단락 안에서 짝지어지기 때문이다.

  const flush = () => {
    if (para.length) {
      const text = para
        .map(([, body]) => body)
        .join(" ")
        .replaceAll("\\~", "")
      const counted = text.replace(HOME_PATH, "")
      const tildes = counted.split("~").length - 1
      if (tildes >= 2) found.push({ path, line: para[0][0], code: "TILDE", message: tildeMessage(counted) })
    }
    para = []
  }

  lines.forEach((raw, index) => {
    const n = index + 1
    const stripped = pyStrip(raw)

    // YAML frontmatter 는 건너뛴다.
    // skill 과 agent 의 description 은 트리거 예시를 괄호로 감싸는 형식이라 규칙이 과적용된다.
    if (stripped === "---" && (n === 1 || inFront)) {
      inFront = n === 1
      return
    }
    if (inFront) return

    // 코드 블록 안은 통째로 건너뛴다. HTML 주석 안의 펜스 줄은 코드 블록을 열지 않는다.
    if (!comment.inComment && !raws.has(index)) {
      const step = stepFence(fence, lines, index)
      fence = step.fence
      if (step.inside) {
        flush()
        return
      }
    }

    // 주석 밖 글자를 원문에서 먼저 고른다. 코드 스팬을 먼저 지우면 주석 안의 백틱으로 감싼 주석 끝 표시까지 사라진다
    // 참조형 링크와 그 정의 줄은 인라인 링크처럼 기호 검사에서 뺀다
    // 원시 HTML 블록 줄은 주석 상태를 바꾸지 않고 그대로 검사한다
    // 정의 줄은 훑지 않는다. 제목 안의 `<!--` 가 주석을 열지 않게 한다
    const scanned = defs.has(index) ? "" : raws.has(index) ? raw : outsideComments(lines, index, comment)
    const visible = scanned && stripNoise(stripRefLinks(scanned, refs), CODE_MARK)

    // 표 행은 기호만 본다. 나머지 규칙은 이미 구조화된 표에 과적용된다.
    if (stripped.startsWith("|")) {
      checkSymbols(path, n, visible, found, agentDoc, raw)
      return
    }

    const line = stripNoise(raw)
    const body = pyStrip(line.replace(/^[> ]+/, ""))

    if (!body) {
      flush()
      // 다른 규칙에는 빈 줄이어도 기호 검사용 글자는 남을 수 있다. 코드 자리 표시가 링크를 막은 경우다
      checkSymbols(path, n, visible, found, agentDoc, raw)
      return
    }

    // 목록 항목, 제목, 구분선은 새 단락이다. 취소선은 이 경계를 넘어 짝지어지지 않는다
    const heading = HEADING.test(body)
    if (heading || UNDERLINE.test(body) || startsItem(raw, body, para[0]?.[1])) flush()
    para.push([n, body])
    if (heading) flush()

    if (NESTED_PAREN.test(line)) found.push({ path, line: n, code: "NEST", message: "괄호 2겹 중첩: 별도 문장으로 나눈다" })

    if (line.includes("§")) found.push({ path, line: n, code: "SECT", message: "§ 대신 섹션이나 장, 또는 번호를 쓴다" })

    // 엠대시. 목록 항목과 표 행에서 이름과 설명을 나누는 용도는 규칙이 허용한다.
    if (body.includes("—") && !LIST_ITEM.test(body)) {
      if (body.startsWith("#")) found.push({ path, line: n, code: "DASH", message: "제목의 엠대시: 부제를 떼고 한 문장으로 쓴다" })
      else found.push({ path, line: n, code: "DASH", message: "평문의 엠대시: 콜론이나 접속사로 바꾼다" })
    }

    checkSymbols(path, n, visible, found, agentDoc, raw)
  })

  flush()
  for (const block of shownBlocks(lines)) if (isLong(block)) found.push({ path, line: block.line, code: block.code, message: blockMessage(block) })
  return found
}

// 한 파일을 검사한다. 읽지 못하거나 UTF-8 이 아니면 던진다.
export function check(path: string): Finding[] {
  return checkLines(path, pySplitLines(normalizeNewlines(pyDecode(readFileSync(path)))), isAgentDoc(path))
}

// 읽지 못한 파일을 stderr 로 알린다. 발견 없음으로 두면 검사하지 않은 파일이 통과로 보인다
export function unread(path: string, error: unknown): void {
  write(2, `읽지 못했다: ${path}: ${(error as Error).message}\n`)
}

const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null)

// PostToolUse 훅 모드의 판단. stdin 의 tool 입력 JSON 에서 편집된 파일 하나를 뽑아 검사하고,
// 위반이 있을 때만 모델 컨텍스트로 되돌릴 JSON 을 돌려준다. 없으면 null 이다. 작업을 막지 않는다.
export function runHook(input: string): object | null {
  let payload: unknown
  try {
    payload = JSON.parse(input)
  } catch {
    return null
  }
  const top = record(payload)
  if (!top) return null
  const field = (section: string, key: string) => record(top[section])?.[key]
  const target = field("tool_input", "file_path") || field("tool_response", "filePath")
  if (typeof target !== "string" || !target.endsWith(".md")) return null

  let found: Finding[]
  try {
    found = check(target)
  } catch (error) {
    unread(target, error)
    return null
  }
  if (!found.length) return null

  const lines = found.flatMap((f) => findingRows(f)).join("\n")
  const context = "방금 편집한 파일에서 가독성 문제를 발견했다. 실패 항목은 고치고, 경고는 문맥을 보고 판단한다.\n" + lines
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } }
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// 명령 본체. stdout 과 stderr 에 직접 쓰고 종료 코드를 돌려준다. argv 는 명령 이름 뒤의 인자다.
export function main(argv: string[]): number {
  if (argv.length < 1) {
    write(2, USAGE)
    return 2
  }

  if (argv[0] === "--hook") {
    let input = ""
    try {
      input = readStdin()
    } catch {
      return 0
    }
    const output = runHook(input)
    if (output) write(1, `${pyJson(output)}\n`)
    return 0
  }

  // 파일이 아닌 문자열도 검사한다. 제목과 커밋 메시지가 이 경로로 들어온다.
  if (argv[0] === "--text") {
    const text = argv.slice(1).join(" ")
    const found = checkLines("(문자열)", pySplitLines(normalizeNewlines(`${text}\n`)))
    for (const f of found) for (const row of findingRows(f, "(문자열)")) write(1, `${row}\n`)
    return status(found)
  }

  const unknown = argv.filter((arg) => arg.startsWith("-"))
  if (unknown.length) {
    write(2, `check-readability: 다루지 않는 옵션이다: ${unknown.join(" ")}\n`)
    return 2
  }

  let failed = false
  const found: Finding[] = []
  for (const path of argv) {
    // 없는 경로를 0 으로 넘기면 오타 난 경로가 통과로 보인다.
    if (!isFile(path)) {
      write(2, `${path}: 파일이 없다\n`)
      failed = true
      continue
    }
    try {
      found.push(...check(path))
    } catch (error) {
      unread(path, error)
      failed = true
    }
  }

  for (const f of found) for (const row of findingRows(f)) write(1, `${row}\n`)

  return failed ? 2 : status(found)
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
