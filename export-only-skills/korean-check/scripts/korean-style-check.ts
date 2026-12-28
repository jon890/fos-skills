#!/usr/bin/env node
// 한국어 표기 정책 검사 — 금지어를 찾고, 인라인 `+` 연결은 경고로 알린다.
//
// 금지어 목록의 단일 소스는 `references/korean-style.md` 의 「어색한 말 매핑 표」다.
// 별도 데이터 파일을 두지 않는다. 검사기가 쓰는 정보는 그 표의 부분집합이라,
// 사본을 만들면 원본과 갈라지는 문제만 되돌아온다.
// 다른 위치의 표를 쓰려면 `KOREAN_STYLE_RULES` 로 경로를 준다.
//
// 사용법:
//     node korean-style-check.ts <파일> [<파일>...]     확장자와 상관없이 검사한다
//     node korean-style-check.ts --hook                 PostToolUse 훅 모드(stdin 으로 JSON, .md 만 검사)
//
// 위반과 경고 줄을 stdout 으로 출력한다. 경고만 있으면 통과다.
// 실패로 막는 것은 매핑 표의 금지어뿐이다. 문장 구성 규칙은 지침이라 경고로만 알린다.
// --hook 은 예외로 check-readability.ts 의 발견(낫표, 가운뎃점, 엠대시, 물결표와 경고)도 함께 알린다. 편집 훅 하나로 두 검사기를 돌린다.
// 검사에서 제외하는 것 — 렌더·표기 대상이 아니거나 이미 구조화된 형식이다.
// YAML frontmatter, 코드 블록(``` 와 ~~~, 목록과 인용 안의 것 포함), 코드 스팬(`...`),
// 표 행, 링크 정의 줄, 링크 대상 URL, 자동 링크 URL 이 여기 해당한다.
// 제목은 검사한다. 제목에 쓴 금지어도 본문과 같은 무게로 읽힌다.
// 산술식은 제외 목록에 없다. `GPU 수 × (A + B)` 처럼 코드 스팬으로 감싸면 빠진다.
// 링크는 문구를 검사하고 URL 만 뺀다. 파일 경로와 한 줄 HTML 주석은 빼지 않는다. 기호 검사가 빼는 것은 check-readability.ts 머리말에 있다.
//
// 발견 줄에는 걸린 말과 권장 표현이 함께 나온다. 오탐일 때 할 일(FALSE_POSITIVE_HINT)은 stderr 에 한 번 덧붙인다.
// 저장소마다 두는 예외 파일은 둘이다. 형식과 쓰는 곳은 README.md 의 「검사에서 빼는 것」 에 있다.
//
// 종료 코드 — CI 와 스크립트가 실패로 잡을 수 있게 결과를 코드로도 낸다.
//
//     0  통과. 경고만 있어도 0 이다 (--hook 모드는 위반이 있어도 늘 0 이다. 훅은 작업을 막지 않는다)
//     1  금지어 발견
//     2  검사기가 돌지 못함. 매핑 표 파일이 없거나, 표에서 금지어를 추출하지 못했거나,
//        인자가 없거나 다루지 않는 옵션을 받았거나, 넘긴 경로에 파일이 없거나 읽지 못한 경우다(권한이 없거나 UTF-8 이 아니다)
//
// 편집 직후 자동 검사 (settings.json 은 머신 로컬이라 추적하지 않으므로 여기 남긴다).
// 하네스 설정의 PostToolUse 훅에 `node <이 파일 경로> --hook` 을 걸면 .md 를 쓸 때마다 검사한다.
// Claude Code 의 예시는 README.md 의 「훅 설정」이 소유한다.
// 훅은 편집 도구가 파일을 바꿨을 때만 돈다. Bash 의 heredoc, sed, Python 으로 만든 파일은 훅을 거치지 않는다.
// --hook 은 파일을 통째로 검사한 뒤, git diff HEAD 에서 더하거나 바꾼 줄의 발견만 알린다. 가독성 발견도 같은 범위로 나눈다.
// 가독성 실패에 붙는 제안 줄도 그 발견과 같은 줄로 묶이고, 건수에는 넣지 않는다.
// 에이전트 지침 문서에서 낫표와 가운뎃점을 경고로 낮추는 규칙은 check-readability.ts 가 그대로 적용한다.
// 손대지 않은 줄의 발견은 건수 한 줄로만 알린다. 추적하지 않는 파일은 모든 줄이 이번 변경이다.
// git 저장소 밖이거나 diff 를 구하지 못하면 파일 전체를 알린다. 줄 범위는 check-diff.ts 의 --base HEAD 와 같다.
// 상대 경로는 프로세스의 현재 폴더 기준으로 절대 경로로 바꾼 뒤 git 에 넘긴다. 작업 폴더만 바꾸고 원 경로를 넘기면 경로가 두 번 붙는다.
//
// 매핑 표를 고칠 때
//
// - 표는 검사기가 실패로 막는 유일한 목록이다. 누가 봐도 어색한 음차, 비유어, 지어낸 번역어만 넣고, 애매하면 넣지 않는다.
//   평범한 우리말은 넣지 않는다. 영어 원어는 금지어가 아니라 원어 열에 적는다. 검사기는 첫 열과 권장 열만 읽는다.
// - 한국어 금지어는 조사가 붙은 형태를 잡으려고 부분 문자열로 찾는다. 다른 낱말까지 걸리면 활용형이나 구절로 등록한다.
//   `판`, `정점` 은 `판단`, `수정점검` 까지 걸려 등록하지 않는다. 버전 뜻의 `판` 은 `판을`, `판 번호` 같은 구절로 등록한다.
//   `서는` 은 `문서는` 까지 걸려 `서는 화면` 처럼 구절로, `이 선다` 처럼 조사까지 붙여 등록한다.
//   `잇다` 의 과거형은 `설정이었다` 가 걸려 `을 이었` 처럼 목적어 조사까지 붙였다. `잇따라`, `이어서` 는 걸리지 않는다.
//   `기계` 는 `기계 학습` 때문에 `기계가`, `기계로`, `기계적` 만 등록한다.
//   `새다` 는 `새 파일`, `밤새는` 과 겹치지 않는 활용형만 등록한다. `새는`, `새면`, `새고` 는 일부러 넣지 않았다(2026-12-18).
//   `가르치다`, `갈라지다` 는 활용형이 겹치지 않게 `가르치` 나 `갈라` 단독을 등록하지 않았다.
//   `층` 은 건물, 계층 구조, `사용자층` 에도 써서 `층을 더 쌓` 구절만 등록한다.
//   `단추` 는 화면의 button 뜻으로 막고, `첫 단추` 와 `단추를 채우` 의 활용형(`채운`, `채워` 등)은 COMPOUND_ALLOW 에 둔다. `단춧구멍` 은 글자가 달라 걸리지 않는다.
//   `닿` 은 다른 뜻의 낱말이 사실상 없어 조각 하나로 모든 활용형을 잡는다(2026-12-17).
// - 다른 뜻의 합성어가 걸리면 COMPOUND_ALLOW 에, 금지어 앞에 글자가 붙는 합성어가 걸리면 금지어의 첫 글자를 WORD_START_PREFIXES 에 더한다.
//   앞에 붙은 합성어까지 잡아야 하는 말(`시험` 의 `재시험`)은 첫 글자를 더하지 않는다.
//   한 저장소에만 있는 고유명사는 COMPOUND_ALLOW 가 아니라 그 저장소의 .claude/korean-check-allow.txt 에 적는다.
// - `표` 와 `칸` 은 문서 표에도 써서 표에 올리지 않는다. DB 의 table 과 column 을 옮긴 쓰임만 DB_CONTEXT_PATTERNS 로 막는다.
//   `표를 만들`, `표를 지우` 는 문서 표를 다루는 문장에도 흔해 등록하지 않았다.
// - 금지어나 패턴을 바꾸면 막는 표본과 통과하는 표본을 테스트에 함께 넣는다.
//
// 이 파일은 명령으로 실행될 때만 스스로 돈다.

import { existsSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { check as checkReadability, findingRows, isFailure, stepFence, unread, type Fence, type Finding } from "./check-readability.ts"
import { isMain, readDocument, readStdin, spawnSync, write } from "./io.ts"
import { pyJson, pyLen, pySplitLines, pyStrCompare, pyStrip, PY_SPACE } from "./kit/py.ts"
import { renameSources } from "./renames.ts"

// 금지어를 부분 문자열로 품고 있지만 그 자체로는 정당한 합성어.
// 한국어 금지어는 조사가 붙어 「시험이」 처럼 쓰이므로 부분 문자열로 찾아야 한다.
// 그래서 「시험적」(experimental) 처럼 다른 뜻의 낱말도 같이 걸린다.
// 뒤 글자가 한글인지로는 조사와 합성어를 구분할 수 없어, 예외는 여기에 명시한다.
// 검사 전에 이 낱말들을 줄에서 지우므로, 같은 줄에 맨 「시험」이 따로 있으면 그건 여전히 잡힌다.
export const COMPOUND_ALLOW = [
  "시험적",
  "판이하",
  "줄이 선다",
  "줄이 서야",
  "판가름",
  "원천징수",
  "원천적",
  "원천 기술",
  "원천기술",
  "원천봉쇄",
  "실린더",
  "실어증",
  "잇자국",
  "첫 단추",
  "단추를 채우",
  "단추를 채운",
  "단추를 채워",
  "단추를 채웠",
  "단추를 채울",
  "단추를 채움",
  "단추를 채웁",
]

// experiment 뜻이라 허용하는 구. 매핑 표는 부분 문자열만 막아서, 금지어를 「시험」으로 두면 이 구도 걸리고
// 이 구만 금지어로 두면 「시험을 돌린다」 같은 test 뜻은 빠진다. 표에 예외 열이 없어 여기서 지운다.
// 바로 앞 글자가 한글이면 「재시험 기능」처럼 test 뜻이라 지우지 않는다.
// 앞 낱말이 시험 종류면 「단위 시험 기능」도 test 뜻이라 지우지 않는다. 종류는 이 집합이 전부다.
const SIHEOM_EXPERIMENT = ["시험 기능", "시험 운영"]
const SIHEOM_KIND = new Set(["단위", "통합", "회귀", "성능", "부하"])

function previousToken(text: string, at: number): string {
  const head = text.slice(0, at).trimEnd()
  const cut = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\t"))
  return head.slice(cut + 1)
}

function maskExperimentSiheom(line: string): string {
  let out = line
  for (const phrase of SIHEOM_EXPERIMENT) {
    let next = ""
    let from = 0
    while (from < out.length) {
      const at = out.indexOf(phrase, from)
      if (at < 0) {
        next += out.slice(from)
        break
      }
      const before = at > 0 ? out[at - 1] : ""
      const keep = /[가-힣]/.test(before) || SIHEOM_KIND.has(previousToken(out, at))
      next += out.slice(from, at)
      if (keep) next += phrase
      from = at + phrase.length
    }
    out = next
  }
  return out
}

// 저장소가 두는 예외 파일. 한 줄에 문자열 하나이고 `#` 으로 시작하는 줄과 빈 줄은 무시한다.
// 금지어를 품은 고유명사(게임 콘텐츠 이름, 제품명, 인용한 원문 제목)는 이 스킬이 알 수 없어
// 쓰는 저장소가 적는다. 줄에서 그 문자열을 지우고 검사하므로 문자열 밖의 금지어는 그대로 잡힌다.
// 파일 하나가 COMPOUND_ALLOW 와 같은 효과를 낸다. 찾는 방법은 findAllowFile 이 소유한다.
const ALLOW_FILE = join(".claude", "korean-check-allow.txt")
const ALLOW_ENV = "KOREAN_CHECK_ALLOW"
// 한 글자 항목은 줄의 거의 모든 곳을 지워 검사를 끄는 것과 같아 읽지 않는다.
const ALLOW_MIN_LENGTH = 2

// 이 글자들로 시작하는 금지어는 앞 글자가 한글이면 다른 낱말의 일부라서 건너뛴다.
// 「번호판 번호」, 「출판 번호」, 「초판을 올린다」 의 「판」 이 버전 뜻이 아니기 때문이다.
// X판 합성어는 끝없이 늘어 COMPOUND_ALLOW 로 하나씩 막을 수 없다.
// 다른 한 글자 낱말로 시작하는 금지어가 같은 오탐을 내면 그 글자를 여기에 더한다.
// 「평가를」 의 「가를」 처럼 조사 앞 글자가 한글인 오탐은 두세 글자 접두사(「가르」, 「가를」, 「가름」)로 막는다.
// 「가」 한 글자는 「가 선다」 가 시작하는 글자라 쓰지 않는다.
// 「실」 은 「사실을」, 「결실을」 처럼 「실을」 을 품은 낱말이 많아 더했다. 「실린더」 같은 낱말은 COMPOUND_ALLOW 에 둔다.
// 「걷」 은 「뒤걷어」 처럼 앞에 붙은 합성어를 건너뛰려고 더했다. 「걷잡」 은 등록한 꼴이 아니라 걸리지 않는다.
// 「잇」 은 「뒤잇는」, 「줄잇는」 처럼 앞에 붙은 합성어가 비유가 아닌 낱말이라 더했다.
// 「꼴」 은 「글꼴」, 「하루 3건꼴」, 「10명 중 1명꼴」 처럼 앞말에 붙여 쓰는 말이 형식이라는 뜻이 아니라 더했다.
// 「층」 은 「지지층을 더 쌓」, 「사용자층」 처럼 앞말에 붙은 층이 신경망의 layer 뜻이 아니라 더했다.
export const WORD_START_PREFIXES = ["판", "날", "손", "거", "걸", "서", "갈", "실", "잇", "걷", "꼴", "층", "가르", "가를", "가름"]

const CODE_PLACEHOLDER = "\x00"

// 금지어가 걸렸을 때 한 번 덧붙이는 안내. 코드 스팬은 두 검사기 모두 보지 않는다
export const FALSE_POSITIVE_HINT = "오탐(고유명사, 인용)이면 그 글자를 백틱으로 감싼다. 여러 문서에 나오는 이름은 저장소의 .claude/korean-check-allow.txt 에 한 줄로 적는다(파일 검사에만 적용)."

// Python 의 \s 와 같은 공백 글자(정규식 문자 클래스의 안쪽)
const SPACE = PY_SPACE.slice(1, -1)

// 「표」 와 「칸」 은 문서 표를 가리킬 때도 쓰여 금지어 목록에 올릴 수 없다.
// 그래서 코드 스팬 뒤의 「표」·「칸」은 같은 줄에 DB·테이블·컬럼·SQL 이 있을 때만 막는다.
// 다른 줄의 낱말은 문서 문맥일 수 있으므로 근거로 삼지 않는다. 코드 스팬이 남은 줄에 건다.
// 파일 이름 뒤의 「`remote.md` 표」 는 문서 표라서 확장자로 끝나는 코드 스팬은 뺀다.
// 「DB 표준」, 「표시」 가 걸리지 않도록 뒤에 조사나 공백, 문장 부호가 올 때만 건다.
const AFTER = `(?=[을를이가는은의에로와과도만]|[${SPACE}.,;:)]|$)`
const IDENT = "`(?![^`]*\\.(?:md|py|sh|json|ya?ml|txt|toml|[jt]sx?)`)[^`]+`"
const DB_WORD = /(?:DB|SQL|테이블|컬럼)/i
const DB_CONTEXT_PATTERNS: [string, RegExp][] = [
  ["DB 표", new RegExp(`DB 표${AFTER}`)],
  ["`식별자` 표", new RegExp(`${IDENT} 표${AFTER}`)],
  ["`식별자` 칸", new RegExp(`${IDENT} 칸${AFTER}`)],
]

const TABLE_HEADING = "## 어색한 말 매핑 표"
const SECTION_HEADING = /^## /
const TABLE_ROW = /^\| /
const TABLE_RULE_ROW = new RegExp(`^\\|[${SPACE}]*-`)
const TABLE_HEADER_ROW = /^\| 금지 /

// 매핑 표 첫 열의 괄호. 용례 설명이라 금지어에서 뺀다.
const PARENTHESIZED = /\([^)]*\)/g

// 영문 용어는 단어 경계로 찾는다. 그 판정에 쓰는 형태다.
const ENGLISH_TERM = /^[A-Za-z-]+$/

// 본문에서 검사 전에 지울 것.
const AUTO_LINK = /<https?:\/\/[^>]*>/g
const CODE_SPAN = /`[^`]*`/g

// 줄 자체를 건너뛰는 형태.
const FRONT_MATTER_MARK = /^---[ \t]*$/
const TABLE_LINE = /^[ \t]*\|/
const LINK_DEFINITION = /^[ \t]*\[[^\]]+\]:/

const INLINE_PLUS = new RegExp(`([^${SPACE}]+) \\+ ([^${SPACE}]+)`, "g")
// 코드 스팬이나 대문자 상수를 연결하는 `+` 는 항목 나열이 아니라 값의 조합이다.
const CONSTANT = /^[A-Z][A-Z0-9_]*[,.;:)]*$/

const USAGE = `사용법:
    node korean-style-check.ts <파일> [<파일>...]
    node korean-style-check.ts --hook          PostToolUse 훅 모드 (stdin 으로 JSON, .md 만 검사)
`

export type Matcher = [string, (line: string) => RegExpExecArray | null]

// ` + ` 양옆이 모두 코드 스팬이나 대문자 상수면 항목 이어 붙이기가 아니다.
function joinsItems(match: RegExpMatchArray): boolean {
  const left = match[1].replace(/^\(+/, "")
  const right = match[2]
  return ![left, right].every((side) => side.includes(CODE_PLACEHOLDER) || CONSTANT.test(side))
}

// 매핑 표의 경로를 정한다.
// 기본값은 이 스크립트 옆의 `../references/korean-style.md` 다.
// 절대경로를 박으면 스킬을 받은 팀원 환경에서 그 경로가 없어 검사가 통째로 건너뛰어진다.
// 심링크로 걸어 두고 부르는 것이 기본 사용법이라 실체까지 따라간 뒤 계산한다.
// 심링크가 놓인 디렉터리를 기준으로 삼으면 스킬 디렉터리를 착각한다.
export function rulesPath(): string {
  const override = process.env.KOREAN_STYLE_RULES
  if (override) return override
  return join(dirname(realpathSync(import.meta.dirname)), "references", "korean-style.md")
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// 매핑 표 첫 열에서 금지어를 뽑는다.
//
//     "기계가 / 기계로"    → 기계가, 기계로  (슬래시는 동의어 구분)
//     "폭주 (CPU 폭주 등)" → 폭주            (괄호 안은 용례 설명이라 제외)
//
// 둘째 열 이후는 읽지 않는다. 원어 열의 영어는 금지어가 아니다.
export function loadTerms(rules: string): string[] {
  const terms = new Set<string>()
  for (const row of tableRows(rules)) for (const term of row.terms) terms.add(term)
  return [...terms].sort(pyStrCompare)
}

// 매핑 표의 행마다 첫 열의 금지어들과 셋째 열(권장)의 글을 낸다. loadTerms 와 loadAdvice 가 같은 표 읽기를 쓴다.
function tableRows(rules: string): { terms: string[]; advice: string }[] {
  const rows: { terms: string[]; advice: string }[] = []
  let inTable = false
  for (const line of pySplitLines(readDocument(rules))) {
    if (line.startsWith(TABLE_HEADING)) {
      inTable = true
      continue
    }
    if (!inTable) continue
    if (SECTION_HEADING.test(line)) break
    if (!TABLE_ROW.test(line)) continue
    if (TABLE_RULE_ROW.test(line) || TABLE_HEADER_ROW.test(line)) continue
    const cells = line.split("|")
    const column = cells[1].replace(PARENTHESIZED, " ")
    rows.push({
      terms: column
        .split("/")
        .map((part) => pyStrip(part))
        .filter(Boolean),
      advice: pyStrip(cells[3] ?? ""),
    })
  }
  return rows
}

// 금지어마다 매핑 표의 권장 열 글을 붙인다. 권장 열이 빈 행의 금지어는 넣지 않는다.
// 발견 줄이 이 글을 보인다. 이 저장소 밖의 등록 전 훅도 이 함수와 rulesPath 를 import 하므로 이름을 바꾸지 않는다.
export function loadAdvice(rules: string): Map<string, string> {
  const advice = new Map<string, string>()
  for (const row of tableRows(rules)) if (row.advice) for (const term of row.terms) advice.set(term, row.advice)
  return advice
}

// 금지어를 뽑고, 표 형태가 바뀌어 결과가 비면 stderr 로 알린다.
// 비었을 때 조용히 통과시키지 않는다.
// 검사기가 안 도는데 통과로 보이는 상황이 가장 위험하다.
function loadTermsOrComplain(rules: string): string[] {
  const terms = loadTerms(rules)
  if (terms.length === 0) write(2, `korean-style-check: ${rules} 에서 금지어를 추출하지 못했다 — 매핑 표 형식 확인 필요\n`)
  return terms
}

const LATIN_WORD = /[A-Za-z-]/
const HANGUL = /[가-힣]/

// 금지어를 글자 그대로 찾는다. 정규식으로 컴파일하지 않는다.
// 앞쪽 일치가 경계에 걸리지 않으면 다음 일치를 본다.
function findTerm(line: string, term: string, accept: (index: number) => boolean): RegExpExecArray | null {
  if (term === "") return null
  let from = 0
  while (from <= line.length) {
    const index = line.indexOf(term, from)
    if (index < 0) return null
    if (accept(index)) {
      const match = [term] as RegExpExecArray
      match.index = index
      match.input = line
      return match
    }
    from = index + 1
  }
  return null
}

// 금지어마다 줄에서 찾는 방법을 정한다. 찾는 함수는 일치한 결과나 null 을 돌려준다.
//
// 영문 용어는 단어 경계로 찾는다. 부분 문자열로 찾으면 다른 낱말 안에서도 걸린다.
// 한국어는 조사가 붙어 「게이트를」 처럼 쓰이므로 부분 문자열로 찾는다.
// prefixes 로 시작하는 금지어는 앞 글자가 한글이 아닐 때만 찾는다.
// 일치 문자열(`[0]`)은 금지어 자신이다. 경계에 걸린 글자는 일치에 넣지 않는다.
export function buildMatchers(terms: string[], prefixes: readonly string[] = WORD_START_PREFIXES): Matcher[] {
  return terms.map((term) => {
    const prefixed = prefixes.some((prefix) => term.startsWith(prefix))
    const accept = (line: string, index: number): boolean => {
      if (ENGLISH_TERM.test(term)) {
        const before = index > 0 ? line[index - 1] : ""
        const after = line[index + term.length] ?? ""
        return !LATIN_WORD.test(before) && !LATIN_WORD.test(after)
      }
      if (prefixed) return index === 0 || !HANGUL.test(line[index - 1])
      return true
    }
    return [term, (line: string) => findTerm(line, term, (index) => accept(line, index))]
  })
}

// 원문 줄에서 걸린 글자의 열(1부터)을 돌려준다. 찾지 못하면 null 이다. 열은 코드 포인트로 센다.
//
// 걸린 글자는 코드 스팬과 링크 대상을 지운 줄에서 찾은 것이라, 원문에서는 코드 스팬 안의 같은 글자가
// 먼저 나올 수 있다. 코드 스팬을 같은 길이의 자리 표시자로 바꾼 줄에서 먼저 찾는다.
// DB 문맥 패턴처럼 일치 문자열이 코드 스팬을 품으면 원문에서 그대로 찾는다.
function locate(raw: string, text: string): number | null {
  const masked = raw.replace(CODE_SPAN, (span) => CODE_PLACEHOLDER.repeat(pyLen(span)))
  let index = masked.indexOf(text)
  if (index >= 0) return pyLen(masked.slice(0, index)) + 1
  index = raw.indexOf(text)
  return index >= 0 ? pyLen(raw.slice(0, index)) + 1 : null
}

// 발견 한 줄. 앞의 `경로:줄:` 은 check-diff 가 읽는 형식이라 그대로 둔다.
function describe(path: string, n: number, raw: string, term: string, match: RegExpExecArray, advice: string): string {
  const text = match[0]
  const column = locate(raw, text)
  const where = column ? `열 ${column}, ` : ""
  return `${path}:${n}: 금지어 "${term}" (${where}걸린 글자 "${text}") — ${advice}`
}

// 링크 대상의 닫는 `)` 위치를 돌려준다. 짝이 맞지 않으면 null 이다.
//
// `<...>` 로 감싼 URL 안의 괄호는 세지 않는다. 역슬래시로 이스케이프한 문자도 세지 않는다.
function findTargetEnd(target: string): number | null {
  let depth = 1
  let escaped = false
  let inAngle = target.startsWith("<")
  for (let i = 0; i < target.length; i++) {
    const ch = target[i]
    if (escaped) escaped = false
    else if (ch === "\\") escaped = true
    else if (inAngle) inAngle = ch !== ">"
    else if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return null
}

// 마크다운 링크의 URL 만 지우고 문구는 남긴다.
//
// `](` 부터 짝이 맞는 `)` 까지를 잘라낸다.
// 정규식으로 `\([^)]*\)` 를 쓰면 `(경로(주석))` 처럼 괄호가 중첩된 URL 에서 먼저 끊긴다.
// 짝이 맞는 괄호를 찾지 못하면 남은 부분을 손대지 않고 그대로 둔다.
function stripLinkTargets(input: string): string {
  let line = input
  let kept = ""
  for (let mark = line.indexOf("]("); mark >= 0; mark = line.indexOf("](")) {
    kept += line.slice(0, mark + 1) // 문구와 닫는 `]` 까지 남긴다
    const target = line.slice(mark + 2)
    const end = findTargetEnd(target)
    if (end === null) return kept + line.slice(mark + 1)
    line = target.slice(end + 1)
  }
  return kept + line
}

// 검사 대상 파일에 적용할 예외 파일을 찾는다. 없으면 null.
//
// `KOREAN_CHECK_ALLOW` 가 있으면 그 경로만 본다. 없으면 대상 파일의 디렉터리에서 위로 올라가며
// `.claude/korean-check-allow.txt` 를 찾고, `.git` 이 있는 디렉터리까지만 본다.
// 저장소 밖의 파일이 다른 저장소의 예외를 가져다 쓰지 않게 하려는 경계다.
function findAllowFile(path: string): string | null {
  const override = process.env[ALLOW_ENV]
  if (override) return isFile(override) ? override : null
  let directory = dirname(realpathSync(path))
  for (;;) {
    const candidate = join(directory, ALLOW_FILE)
    if (isFile(candidate)) return candidate
    if (existsSync(join(directory, ".git"))) return null
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

const allowCache = new Map<string, string[]>()

// 예외 파일의 문자열 목록을 읽는다. 긴 것을 먼저 지우도록 길이 내림차순으로 낸다.
function loadAllow(path: string): string[] {
  const allowFile = findAllowFile(path)
  if (allowFile === null) return []
  if (!allowCache.has(allowFile)) {
    const entries = new Set<string>()
    for (const raw of pySplitLines(readDocument(allowFile))) {
      const text = pyStrip(raw)
      if (!text || text.startsWith("#")) continue
      if (pyLen(text) < ALLOW_MIN_LENGTH) {
        write(2, `korean-style-check: ${allowFile}: 너무 짧아 읽지 않는다: ${pyRepr(text)}\n`)
        continue
      }
      entries.add(text)
    }
    // 길이는 코드 포인트 수다. 같은 길이는 먼저 들어온 차례를 지킨다
    allowCache.set(
      allowFile,
      [...entries].sort((a, b) => pyLen(b) - pyLen(a)),
    )
  }
  return allowCache.get(allowFile) as string[]
}

// Python repr(str) 의 글자. 한 글자 항목만 찍으므로 작은따옴표와 역슬래시, 제어 문자만 다룬다
function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = ""
  for (const ch of text) {
    if (ch === "\\") out += "\\\\"
    else if (ch === quote) out += `\\${quote}`
    else out += ch
  }
  return `${quote}${out}${quote}`
}

// 한 파일을 검사해 (위반 줄 목록, 경고 줄 목록) 을 반환한다.
export function scan(path: string, matchers: Matcher[], advice: Map<string, string> = new Map()): [string[], string[]] {
  const found: string[] = []
  const warnings: string[] = []
  let inFront = false
  let fence: Fence | null = null

  const lines = pySplitLines(readDocument(path))
  const allowed = [...COMPOUND_ALLOW, ...loadAllow(path)].map((name) => name.normalize("NFC"))

  lines.forEach((source, index) => {
    // 매핑 표는 완성형(NFC)이다. macOS 파일 이름처럼 자모로 나뉜(NFD) 글자도 같은 낱말로 찾는다
    const raw = source.normalize("NFC")
    const n = index + 1
    // YAML frontmatter 는 건너뛴다. description 은 트리거 예시를 담고,
    // triggers 는 검색 식별자라 금지어 자체가 값으로 들어가야 한다.
    if (n === 1 && FRONT_MATTER_MARK.test(raw)) {
      inFront = true
      return
    }
    if (inFront) {
      if (FRONT_MATTER_MARK.test(raw)) inFront = false
      return
    }

    // 코드 블록. 여닫는 규칙은 가독성 검사기와 같은 stepFence 가 정한다
    const step = stepFence(fence, lines, index)
    fence = step.fence
    if (step.inside) return

    if (TABLE_LINE.test(raw) || LINK_DEFINITION.test(raw)) return

    let line = stripLinkTargets(raw) // 링크 문구는 남기고 URL 제외
    line = line.replace(AUTO_LINK, "") // 자동 링크 URL 제외
    let withSpans = line
    for (const name of allowed) withSpans = withSpans.replaceAll(name, "") // 저장소 예외 파일의 고유명사. DB 문맥 검사에도 같이 적용한다
    const plusLine = line.replace(CODE_SPAN, CODE_PLACEHOLDER) // + 판정은 코드 스팬 자리를 남긴다
    line = line.replace(CODE_SPAN, "") // 코드 스팬 제외
    for (const compound of allowed) line = line.replaceAll(compound, "") // 정당한 합성어와 저장소 예외 제외
    line = maskExperimentSiheom(line) // experiment 뜻의 「시험 기능」, 「시험 운영」

    for (const [term, search] of matchers) {
      const match = search(line)
      if (match) found.push(describe(path, n, raw, term, match, advice.has(term) ? `권장: ${advice.get(term)}` : "다른 말로 바꾼다"))
    }
    for (const [term, pattern] of DB_CONTEXT_PATTERNS) {
      if (term !== "DB 표" && !DB_WORD.test(withSpans)) continue
      const match = pattern.exec(withSpans)
      if (match) found.push(describe(path, n, raw, term, match, "DB 의 표는 테이블, 칸은 컬럼으로"))
    }
    if ([...plusLine.matchAll(INLINE_PLUS)].some(joinsItems)) warnings.push(`${path}:${n}: 경고: 인라인 + 연결 — 쉼표나 와/과, 또는 목록으로`)
  })

  return [found, warnings]
}

function sameFile(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true })
    const y = statSync(b, { bigint: true })
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

// 대상 파일들을 검사해 위반과 경고 줄을 출력하고 종료 코드를 반환한다.
//
// 검사는 끝까지 돌린다. 첫 파일에서 멈추면 나머지 위반이 안 보인다.
export function check(paths: string[], rules: string, matchers: Matcher[]): number {
  let status = 0
  const advice = loadAdvice(rules)
  for (const path of paths) {
    // 없는 경로를 건너뛰고 0 으로 끝내면 오타 난 경로가 통과로 보인다.
    if (!isFile(path)) {
      write(2, `korean-style-check: 파일이 없다: ${path}\n`)
      status = 2
      continue
    }
    // 명령행으로 직접 넘긴 파일은 확장자와 상관없이 검사한다. .md 한정은 --hook 모드에만 남는다.
    // 확장자로 건너뛰면 .txt 같은 파일이 금지어가 있어도 0 으로 끝난다 (실측).
    // 규칙 파일 자신은 건너뛴다 — 매핑 표가 곧 금지어 목록이라 전부 위반으로 잡힌다.
    if (isFile(rules) && sameFile(path, rules)) continue

    let found: string[]
    let warnings: string[]
    try {
      ;[found, warnings] = scan(path, matchers, advice)
    } catch (error) {
      unread(path, error)
      status = 2
      continue
    }
    if (found.length || warnings.length) write(1, `${[...found, ...warnings].join("\n")}\n`)
    if (found.length) status = Math.max(status, 1)
  }
  // 안내는 stderr 에 둔다. stdout 은 발견 줄만 내야 호출한 쪽이 그대로 읽는다
  if (status === 1) write(2, `${FALSE_POSITIVE_HINT}\n`)
  return status
}

const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null)

// check-diff.ts addedLines 와 같은 hunk 머리. `@@ -이전 +시작,개수 @@` 에서 새 쪽 줄만 모은다.
const DIFF_HUNK = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/

// 훅이 이번 변경으로 볼 줄.
// null 은 git 밖이거나 diff 를 구하지 못한 경우라 호출한 쪽이 파일 전체를 본다.
// 'all' 은 추적하지 않는 파일이라 모든 줄이 이번 변경이다.
function changedLineScope(path: string): Set<number> | "all" | null {
  // 훅 입력은 docs/doc.md 같은 상대 경로일 수 있다. cwd 를 dirname 으로 두고 그 경로를 그대로 넘기면
  // docs/docs/doc.md 를 조회해, 추적 중인 파일도 새 파일로 보인다.
  const absolute = resolve(path)
  const cwd = dirname(absolute)
  const run = (args: string[]) => {
    const done = spawnSync("git", args, { cwd, encoding: "utf8" })
    if (done.error || done.signal) return null
    return { status: done.status ?? 1, stdout: String(done.stdout ?? "").replace(/\r\n?/g, "\n") }
  }
  const top = run(["rev-parse", "--show-toplevel"])
  if (!top || top.status !== 0) return null
  // 인덱스에 없으면 새 파일이다. diff 는 추적하지 않는 파일을 빈 결과로 보이므로 모든 줄을 이번 변경으로 본다.
  const listed = run(["ls-files", "--error-unmatch", "--", absolute])
  if (!listed) return null
  if (listed.status !== 0) return "all"
  // 옮긴 파일은 원본 경로와 함께 물어야 바뀐 줄만 나온다
  const root = pyStrip(top.stdout)
  const old = renameSources(root, "HEAD")?.get(relative(root, join(realpathSync(cwd), basename(absolute))))
  const diff =
    old === undefined
      ? run(["diff", "-U0", "--no-color", "--no-ext-diff", "HEAD", "--", absolute])
      : run(["--literal-pathspecs", "diff", "-U0", "-M", "--no-color", "--no-ext-diff", "HEAD", "--", join(root, old), absolute])
  if (!diff || diff.status !== 0) return null
  const lines = new Set<number>()
  for (const row of diff.stdout.split("\n")) {
    const hunk = DIFF_HUNK.exec(row)
    if (!hunk) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    for (let i = start; i < start + count; i++) lines.add(i)
  }
  return lines
}

function findingLine(path: string, row: string): number | null {
  const prefix = `${path}:`
  if (!row.startsWith(prefix)) return null
  const matched = /^(\d+)/.exec(row.slice(prefix.length))
  return matched ? Number(matched[1]) : null
}

// 가독성 검사기의 제안 줄. 발견이 아니라서 건수에 넣지 않는다
const SUGGESTION_ROW = /^\d+  제안 \[/

// 이번 변경 줄의 발견만 남긴다. 나머지는 건수 한 줄이다. 보여줄 줄이 없으면 null.
function hookRows(path: string, rows: string[]): string[] | null {
  if (!rows.length) return null
  const scope = changedLineScope(path)
  if (scope === null || scope === "all") return rows
  const fresh: string[] = []
  let oldCount = 0
  for (const row of rows) {
    const line = findingLine(path, row)
    if (line !== null && scope.has(line)) fresh.push(row)
    else if (!SUGGESTION_ROW.test(row.slice(path.length + 1))) oldCount += 1
  }
  if (oldCount > 0) fresh.push(`기존 줄 발견 ${oldCount}건. 이번 변경이 아니라 고치지 않는다.`)
  return fresh.length ? fresh : null
}

// PostToolUse 훅 모드의 판단. stdin 의 tool 입력 JSON 에서 편집된 파일 하나를 뽑아 검사하고,
// 알릴 내용이 있을 때만 모델 컨텍스트로 되돌릴 JSON 을 돌려준다. 없으면 null 이다. 작업을 막지 않는다.
// 손대지 않은 줄은 문장 대신 건수만 담는다. git 밖이거나 diff 를 구하지 못하면 파일 전체를 담는다.
export function runHook(input: string, rules: string, matchers: Matcher[]): object | null {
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
  if (typeof target !== "string" || !target.endsWith(".md") || !isFile(target)) return null
  if (isFile(rules) && sameFile(target, rules)) return null

  let found: string[]
  let warnings: string[]
  let readable: Finding[]
  try {
    ;[found, warnings] = scan(target, matchers, loadAdvice(rules))
    readable = checkReadability(target)
  } catch (error) {
    unread(target, error)
    return null
  }
  // 가독성 실패는 금지어 뒤, 경고는 금지어 검사기의 경고 뒤에 둔다. 실패부터 읽히게 하려는 것이다
  const failed = readable.filter(isFailure)
  const rest = readable.filter((f) => !failed.includes(f))
  const rows = hookRows(target, [...found, ...failed.flatMap((f) => findingRows(f)), ...warnings, ...rest.flatMap((f) => findingRows(f))])
  if (!rows) return null

  const context =
    `한국어 표기 정책 점검 — 방금 편집한 파일에서 발견했다. 금지어와 실패는 지금 고치고(제안 줄이 있으면 참고한다), 경고는 문맥을 보고 판단한다. ${FALSE_POSITIVE_HINT}\n` + rows.join("\n")
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } }
}

// 명령 본체. stdout 과 stderr 에 직접 쓰고 종료 코드를 돌려준다. argv 는 명령 이름 뒤의 인자다.
export function main(argv: string[]): number {
  const rules = rulesPath()
  if (!isFile(rules)) {
    write(2, `korean-style-check: 매핑 표를 찾지 못했다: ${rules}\n`)
    return 2
  }

  if (argv[0] === "--hook") {
    // 훅 모드는 늘 0 으로 끝난다. 편집을 막지 않고 결과만 알린다.
    // 금지어를 뽑지 못한 것도 stderr 로만 알리고 0 으로 끝낸다.
    const terms = loadTermsOrComplain(rules)
    if (!terms.length) return 0
    let input = ""
    try {
      input = readStdin()
    } catch {
      return 0
    }
    const output = runHook(input, rules, buildMatchers(terms))
    if (output) write(1, `${pyJson(output)}\n`)
    return 0
  }

  if (argv.length === 0) {
    write(2, USAGE)
    return 2
  }

  // 이 검사기는 --text 를 받지 않는다. check 가 임시 파일로 바꿔 넘긴다.
  // 그대로 두면 옵션이 파일 경로로 읽혀 금지어가 있어도 통과로 끝난다 (실측).
  const unknown = argv.filter((arg) => arg.startsWith("-"))
  if (unknown.length) {
    write(2, `korean-style-check: 다루지 않는 인자다: ${unknown.join(" ")}\n${USAGE}`)
    return 2
  }

  const terms = loadTermsOrComplain(rules)
  if (!terms.length) return 2
  return check(argv, rules, buildMatchers(terms))
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
