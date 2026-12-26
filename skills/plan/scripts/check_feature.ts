#!/usr/bin/env node
// 기능 스펙의 최소 형식과 PR 계획의 요구사항 연결을 검사한다.
//
// cwd: 대상 저장소 루트.
// 사용: node check_feature.ts docs/features/run-cancel/spec.md [--plan tasks/plan1-cancel/index.json] [--draft] [--list-proxy-decisions] [--base origin/main]
// 종료 코드: 0 형식/연결 통과, 1 위반, 2 읽기/인자 오류.
// 표준 출력의 마지막 줄은 늘 결과 요약(`check_feature: 통과(종료 코드 0)`, `위반 N건(종료 코드 1)`, `읽기 또는 인자 오류(종료 코드 2)`)이다.
// 출력을 `| tail` 로 받으면 `$?` 가 tail 의 0 이 되어 실패를 통과로 읽기 쉬워, 종료 코드를 잃어도 결과를 알 수 있게 한다. --help 에는 붙이지 않는다.
//
// --base <ref> 는 `git diff <ref>` 로 이번 변경(작업 트리와 stage 포함)이 더하거나 고친 줄을 찾는다.
// 그 밖의 줄에서 난 행 형식 위반은 stderr 경고로 낮추고 종료 코드에 넣지 않는다. 이미 머지된 예전 행 때문에 새 행 검사가 막히지 않게 하려는 것이다.
// - 낮추는 위반: 표 모양(머리 행과 칸 수가 다름, 한 줄에 붙은 행, 머리 행에서 떨어진 행, 다른 절로 밀려난 ID 행), ID 꼴, 결정 행의 누가 칸 꼴.
//   쓰는 법만 틀렸고 내용은 있는 행이다.
// - 그대로 실패: 필수 절 없음, 요구사항 연결 끊김, ID 중복, 확인 줄, 칸 부족, 비었거나 닫히지 않은 결정·답·근거, 인수 조건 없음,
//   누가 칸의 미확정 괄호 설명. 문서 전체 구조이거나, 예전 행이어도 다음 단계를 막아야 하는 열린 내용이다.
// - 기준 커밋에 없던 문서(새 파일, 옮긴 파일)는 모든 줄을 바뀐 줄로 본다. 다른 저장소 참조 문서는 줄을 나누지 않는다.
// - 줄은 앞뒤 공백을 뺀 글자로 비교한다. 바뀐 줄과 글자가 같은 예전 줄은 바뀐 줄로 보아 실패 쪽에 둔다.
// - 표 모양 위반은 줄이 그대로여도 기준 문서에 같은 위반(줄 번호 뺌)이 있었을 때만 낮춘다. 머리 행이나 구분 줄만 고쳐 생긴 위반은 실패다.
// --base 를 주지 않았는데 검사할 스펙이 기준 브랜치(origin/HEAD)에 이미 있으면 그 브랜치를 --base 로 쓴다. 이미 머지된 스펙으로 다음 PR 의
// 계획을 세울 때, 옵션을 빠뜨려 예전 행 때문에 막히지 않게 하려는 것이다. 기준 브랜치에 없는 새 스펙과 origin/HEAD 가 없는 저장소는
// 모든 줄을 이번 변경으로 본다.
//
// 확인 줄이 있는 저장소 안 스펙은 Git 의 예전 판과 비교한다(spec_history.ts 머리 주석). `--draft` 면 보지 않는다.
// - 사용자가 확인한 뒤 요구사항 행이나 사용자 결정 행의 뜻이 바뀌었고 그 내용이 --base(없으면 origin/HEAD)에 없으면 실패한다.
// - --base 나 기준 브랜치와 갈라진 지점보다 결정의 답이 바뀌었는데 그 번호를 적은 요구사항, 설계 줄이 그대로면 stderr 로 경고한다.
//   --design 이 없으면 스펙 옆의 design.md 를 본다. 종료 코드는 바꾸지 않는다.
//
// 스펙과 기술 설계 경로는 저장소 루트 기준 상대경로다. 다른 저장소의 문서는 `<저장소>:<경로>@<커밋 SHA>` 로 적고,
// 주 checkout 옆 폴더의 그 저장소에서 `git show <커밋>:<경로>` 로 읽는다. 커밋이 없거나 저장소를 못 찾으면 2 로 끝낸다.
//
// 스펙 검사:
// - 필수 절: 목표, 범위, 요구사항과 인수 조건, 결정. 새 형식은 REQ1/DECISION1, 기존 R1/D1 은 읽기 호환이다.
// - --design 은 필수 절과 모든 요구사항의 연결을 검사하고, PR 나눔 표가 있으면 스펙과 대조한다.
// - verification_plan 이 있으면 그 파일(또는 phase 의 인수 검증 계획 절)과 PR 요구사항 연결을 검사한다.
//   경로는 계획 폴더 기준이다. --require-verification 은 새 계획의 누락도 막고, 기본값은 기존 계획을 그대로 읽는다.
// - 계획에 prerequisite_for(선행 PR 인 이유)가 있으면 requirements 가 비어도 통과한다. 스펙과 설계 연결은 그대로 검사하고,
//   phase requirements, verification_plan, plan_commit_requirements 는 쓰지 않는다.
// - 새 REQ 형식의 계획은 design 경로가 필요하다. 기존 R 형식 계획은 기술 설계 연결을 강제하지 않는다.
// - 요구사항·결정 표의 ID 칸이 REQ·R·DECISION·D 로 시작하는데 규칙 꼴이 아니면(REQ1A, REQ-1, REQ01) 건너뛰지 않고 오류로 막는다.
//   그 밖의 꼴이라 ID 로 읽히지 않는 행(req3, **REQ3**, 3, 빈칸)도 줄 번호와 고칠 꼴을 알려 막는다. 머리 행, 구분 행, 모든 칸이 빈 행,
//   같은 절에 있어도 요구사항 표나 결정 표가 아닌 표는 보지 않는다.
// - 결정 절은 `| D1 | 결정 | 답 | 누가 | 근거 |` 표이거나 `없음: <이유>` 한 줄이다. 기술 설계 양식도 같은 표를 쓴다.
//   ADR 결정 기록 표(`| 결정 | 종류 | ... |`)는 결정 표 옆에 더할 수 있지만 결정 표를 대신하지 않는다.
//   「답」 이 비었거나 미정·TBD·? 면 닫히지 않은 결정이다. `미정(논의 중)`, `추후 결정` 처럼 정하지 않았다는 말뿐이어도 같다.
//   요구사항 칸이나 인수 조건 칸 전체가 미정·TBD 여도 막는다.
//   「누가」 는 `사용자 YYYY-MM-DD`, `작성자`, `작성자(위임)`, `코디네이터 대리 YYYY-MM-DD` 중 하나다.
//   사용자 날짜 뒤에는 괄호 설명을 붙일 수 있다. 요구사항·결정 행은 머리 행과 구분 줄부터 빈 줄 없이 이어 쓴다.
//   스펙에서 다른 절로 밀려난 ID 행도 줄 번호와 함께 실패한다. ADR 연결과 기술 설계 검증 표의 참조 행은 허용한다.
// - 요구사항 표와 결정 표(기술 설계의 요구사항 연결 표와 결정 표 포함)에서 행의 칸 수가 그 표의 머리 행과 다르거나,
//   한 줄에 `|| REQ1 |`, `|| DECISION1 |`(옛 `|| R1 |`, `|| D1 |`)가 있으면 그 줄 번호와 함께 실패한다.
//   칸 안의 인라인 코드와 이스케이프한 `\|` 는 칸을 나누지 않는다. 코드 블록 안의 예시는 보지 않는다.
// - 제목과 첫 `##` 절 사이에 `확인: YYYY-MM-DD` 줄(사용자 확인 날짜)이 있다. `--draft` 면 이 줄을 요구하지 않는다.
//   `--plan` 과 함께 쓰면 계획이 가리킨 스펙에도 확인 줄을 요구한다. 확인 전에는 계획을 만들지 않는다.
// - 옛 `## 미결정` 절은 결정 표로 바꾸라고 알린다.
// - 요구사항 표와 결정 표에서 코드가 바뀌면 낡는 서술은 stderr 로 경고한다. 종료 코드에는 영향을 주지 않는다.
// - 스펙이나 설계의 본문이 정한 분량(LENGTH_LIMITS)을 넘으면 stderr 로 경고한다. 주석, 링크 주소, 「설계로 넘길 것」, 스펙 안의 기술 설계 절은 세지 않는다.
//   이번에 새로 만든 문서가 분량의 두 배를 넘으면 실패한다. 이미 머지된 긴 문서는 다른 변경을 막지 않게 경고로 둔다.
//   새 문서인지는 --base(없으면 origin/HEAD)에 그 파일이 있는지로 가린다. 이름만 바꾼 문서, 다른 저장소의 문서,
//   기준 커밋을 알 수 없는 저장소의 문서는 새 문서로 보지 않는다.
// - 설계나 계획을 함께 검사할 때 스펙에 「설계로 넘길 것」 이 남아 있으면 실패한다(다른 저장소의 스펙은 경고). 드문 경우가 검증에서 빠지지 않게 하려는 것이다.
// - 그 밖의 절(기술 설계 절 제외)의 코드 경로와 `## 지금 동작`, `## 다른 스펙의 결정 변경` 절도 stderr 로 경고한다.
//   기준은 spec 의 references/feature-docs.md 「스펙에 담지 않는 것」 이다. 다른 문서(.md)로 가는 링크는 경고하지 않는다.
// 의미 완전성, 실제 실행 결과, 사용자 합의의 내용은 판정하지 않는다.
//
// 옵션은 argparse 처럼 긴 옵션의 고유한 접두(--dra)와 `--옵션=값` 을 받는다. 모르는 옵션은 사용법 오류(2)다.

import { isAbsolutePath, pyre, PyRegExp, isRelativeTo, lstripPy, pathParent, posixJoin, pyPath, pyResolve } from "./pylike.ts"
import { existsSync, statSync } from "node:fs"
import { basename, dirname, join, relative, sep } from "node:path"
import { isExpected, isMain, readTextFile as readText, ValueError, withoutComments, write } from "./io.ts"
import { type Spec, parseCli, UsageError } from "./kit/cli.ts"
import { pySplitLines, pyStrCompare, pyStrip } from "./kit/py.ts"
import { cellsOf, hasCellSeparator, protectCodeSpanPipes, sections } from "./kit/markdown-tables.ts"
import { parseDesignPrRows } from "./kit/design-pr-rows.ts"
import { DECISION_ID, gitOut, ID, originHead, type Source, staleLines, unconfirmedChanges } from "./spec_history.ts"

const SECTIONS = ["목표", "범위", "요구사항과 인수 조건", "결정"]
const DESIGN_SECTIONS = ["요구사항 연결", "책임과 경계", "인터페이스와 데이터", "실패와 일관성", "검증 전략", "결정"]
// ID 칸이 접두어 뒤에 숫자나 구분자가 오는데 규칙 꼴이 아닌 행(REQ1A, REQ-1, REQ01, DECISION2b)을 알아본다
const REQ_LIKE = /^(?:REQ|R)[0-9_-]/
const DECISION_LIKE = /^(?:DECISION|D)[0-9_-]/
const DECIDER = /^(사용자 \p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}(?:\s*\([^()\n]+\))?|작성자|작성자\(위임\))$/u
const PROXY_DECIDER = /^코디네이터 대리 (\d{4}-\d{2}-\d{2})$/
const OPEN_ANSWERS = new Set(["", "미정", "tbd", "?", "-"])
// 답 칸이 정하지 않았다는 말로 시작하는지 본다. 뒤에 남은 말이 모두 아직 정하는 중이라는 메모면 답이 아니다.
// `미정이면 거부한다`, `미정(기본 200)`, `추후 결정할 때까지 유지한다` 처럼 다른 말이 있으면 답으로 읽는다
const UNDECIDED =
  /^(?:아직\s*)?(?:(?:미정|미결정|미확정|tbd)(?:이다|임|입니다)?|(?:추후|차후|이후|나중)에?\s*(?:결정|확정|논의|협의|정)(?:한다|함|합니다|하기로\s*(?:함|한다)|할\s*예정|\s*예정|\s*필요)?|아직\s*(?:정|결정|확정)하지\s*(?:않음|않았다|못함|못했다))$/i
const PENDING = /^(.*?)(?:(?:논의|검토|협의|확인|조율|조사|문의|결정|확정|답변)\s*(?:중|필요|대기|예정)|(?<=에서|후|후에|뒤|뒤에)\s*(?:결정|확정|논의|협의|정))(?:이다|임|입니다|한다|함)?$/
// 메모의 앞부분이 누가, 언제, 어디서 정하는지만 말할 때 정하는 중으로 본다. `지금처럼 출시 후 확정` 처럼 다른 말이 있으면 임시로 쓸 답이다
const PROCESS_WORD =
  /^(?:(?:다음|이번|추후|차후|이후|나중|아직|현재|주|달|분기|회의|미팅|리뷰|검토|논의|협의|확인|조율|조사|답변|결과|일정|기획|디자인|디자이너|정책|법무|보안|운영|개발|사용자|고객|담당|작성자|팀|PM|PO|출시|배포|오픈|릴리스|내일|모레|[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]+[년월일])(?:팀|자)?(?:에서|에게|에|와|과|랑|의|까지|후에?|뒤에?|때)?|후에?|뒤에?|때)$/i
const CONFIRMED = pyre(/^확인:\s*(\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2})\s*$/u)
const NO_DECISION = pyre(/^-?\s*없음:\s*\S[^\n]*$/)
const SOURCE_PATH = /(?<![\p{L}\p{N}_/])src\/|(?<![\p{L}\p{N}_.-])[\p{L}\p{N}_.-]+\.(?:[cm]?[jt]sx?|java|kt|kts|py|go|rs|rb|cs|cpp|c|h|css|scss|vue|svelte|sql)(?![\p{L}\p{N}_.-])/u
const SOURCE_LINE = new RegExp(
  SOURCE_PATH.source + /[^\s`:#]*(?:(?::|#L)[0-9]+\b|`?\s+(?:(?:의|at)\s+)?(?:[0-9]+(?:\s*[-~–]\s*[0-9]+)?\s*(?:번째\s*)?(?:번\s*)?줄|[Ll]ines?\s+[0-9]+))|(?<![\p{L}\p{N}_]):[0-9]+\b/u.source,
  "u",
)
const CODE_COUNT = /(?<![\p{L}\p{N}_,.])[0-9]+(?:,[0-9]{3})*\s*(?:곳|개\s*(?:의\s*)?(?:소스\s*)?파일|파일)/gu
const QUOTA_PREFIX = /(?:최대|최소|한도|상한|하한|적어도|최소한)\s*$/u
const QUOTA_SUFFIX = /^\s*(?:까지만|까지|이하|이상|미만|초과)/u
const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\([^\s)]+(?:\([^\s()]*\)[^\s)]*)*(?:\s+"[^"\n]*")?\)/g
const URL = /\bhttps?:\/\/[^\s`<>]+/g
const FILE_LINE = /(?<![\p{L}\p{N}_.-])[\p{L}\p{N}_./-]*[\p{L}\p{N}_-]\.[A-Za-z]+:[0-9]+(?![\p{N}_])/u
const DOC_LINK = /!?\[[^\]\n]*\]\([^\s)#]+\.md(?:#[^\s)]*)?(?:\s+"[^"\n]*")?\)/g
const TABLE_CHECKED = new Set(["요구사항과 인수 조건", "결정"])
const EMBEDDED_DESIGN_SECTIONS = new Set(["기술 설계", "설계"])
const OUT_OF_SPEC = [
  { heading: /^지금 동작/u, hint: "결정 배경에 필요한 사실만 사용자가 보는 동작으로 결정 근거에 한 줄 쓴다" },
  { heading: /^다른 스펙의 결정 변경/u, hint: "바뀌는 다른 기능의 규칙은 결정 표나 범위에 적고, 고칠 문서는 technical-design 이 정한다" },
]

const USAGE = `usage: check_feature.ts [-h] [--plan PLAN] [--require-verification] [--design DESIGN] [--draft] [--list-proxy-decisions] [--base BASE] spec

기능 스펙의 최소 형식과 PR 계획의 요구사항 연결을 검사한다.

positional arguments:
  spec

options:
  -h, --help            show this help message and exit
  --plan PLAN           계획 index.json 이나 그 파일이 든 계획 폴더
  --require-verification
                        새 기능 계획의 인수 검증 계획을 요구한다
  --design DESIGN       기술 설계 문서. 스펙의 기술 설계 절이면 스펙 경로를 준다
  --draft               사용자 확인 줄을 요구하지 않는다(인터뷰 중 형식 검사)
  --list-proxy-decisions
                        검사 통과 뒤 스펙과 --design 으로 지정한 문서의 코디네이터 대리 결정 행을 출력한다
  --base BASE           이 커밋 뒤 바뀌지 않은 줄의 행 형식 위반은 경고로 낮춘다(예: origin/main).
                        기본은 스펙이 origin/HEAD 의 브랜치에 이미 있을 때 그 브랜치
`

const SPEC: Spec = {
  options: [
    { name: "plan", value: true },
    { name: "require-verification", value: false },
    { name: "design", value: true },
    { name: "draft", value: false },
    { name: "list-proxy-decisions", value: false },
    { name: "base", value: true },
  ],
  positionals: [{ name: "spec", nargs: 1 }],
}

export { sections }

function openAnswer(answer: string): boolean {
  if (OPEN_ANSWERS.has(answer.toLowerCase())) return true
  const [first, ...notes] = answer
    .replace(/\*|__/g, "")
    .split(/[()[\].,:;/?!…—–（）]|\s-\s/)
    .map(pyStrip)
  const pending = (note: string) => {
    const lead = PENDING.exec(note)?.[1]
    return lead !== undefined && lead.split(/\s+/).every((word) => word === "" || PROCESS_WORD.test(word))
  }
  // `미정 논의 중` 처럼 구두점 없이 이어 쓴 메모다
  const joined = /^(?:미정|미결정|미확정|tbd)\s+(.+)$/i.exec(first)?.[1]
  const undecided = UNDECIDED.test(first) || (joined !== undefined && PENDING.exec(joined)?.[1] === "")
  return undecided && notes.every((note) => note === "" || UNDECIDED.test(note) || pending(note))
}

const splitLines = (text: string) => pySplitLines(text)

export function* tableRows(body: string): Generator<string[]> {
  for (const row of tableRowLines(body)) yield row.cells
}

function* tableRowLines(body: string): Generator<{ line: string; cells: string[] }> {
  for (const line of splitLines(body)) {
    if (lstripPy(line).startsWith("|")) yield { line, cells: tableCells(line) }
  }
}

// --base 를 주면 문서마다 만든다. changed 는 이번 변경이 더하거나 고친 줄(앞뒤 공백 뺌), demoted 는 경고로 낮춘 위반,
// baseText 는 기준 커밋의 문서다. before 는 표 모양 검사에서만 주며, 기준 문서에서 난 같은 위반(줄 번호 뺌)의 모음이다
export type LineScope = { changed: Set<string>; demoted: string[]; baseText: string; before?: Set<string> }

// 줄 번호와, 문서의 다른 행에 따라 달라지는 안내 번호를 뺀다
const withoutLineNo = (text: string) => text.replace(/^[0-9]+행: /, "").replace(/ 첫 칸을 꾸밈 없이 .*$/, "")

// 행 하나의 형식 위반을 낸다. 기준 커밋에 이미 있던 줄이고, before 가 있으면 기준 문서에도 같은 위반이 있었을 때만 경고로 낮춘다
function rowProblem(problems: string[], scope: LineScope | undefined, line: string, text: string): void {
  const legacy = scope && !scope.changed.has(pyStrip(line)) && (!scope.before || scope.before.has(withoutLineNo(text)))
  if (legacy) scope.demoted.push(text)
  else problems.push(text)
}

function tableCells(line: string): string[] {
  return cellsOf(line)
}

const GLUED_ROW = /\|\|\s*(?:DECISION|REQ|D|R)[1-9][0-9]*\s*\|/

function gluedRow(line: string): string | null {
  return GLUED_ROW.exec(protectCodeSpanPipes(line))?.[0] ?? null
}

const SPEC_SHAPE_SECTIONS = new Set(["요구사항과 인수 조건", "결정"])
const DESIGN_SHAPE_SECTIONS = new Set(["요구사항 연결", "결정"])

// 요구사항 표나 결정 표인지 가리는 기준이다. 같은 절에 둔 다른 표(상태 설명, 고르지 않은 방법)는 ID 를 요구하지 않는다
// 읽을 수 있는 ID 가 하나도 없는 표는 columns 의 열이 모두 있을 때만 그 표로 본다
type IdTable = { valid: RegExp; like: RegExp; columns: string[]; prefix: string }
const REQUIREMENT_TABLE: IdTable = { valid: ID, like: REQ_LIKE, columns: ["요구사항", "인수 조건"], prefix: "REQ" }
const DECISION_TABLE: IdTable = { valid: DECISION_ID, like: DECISION_LIKE, columns: ["결정", "답"], prefix: "DECISION" }
const ID_HEADER = /^(?:요구사항|결정)?\s*(?:ID|번호|#|No\.?)$/i
const plainCell = (cell: string) => pyStrip(cell.replace(/[*_`~]/g, ""))

type ShapeRow = { lineNo: number; line: string; cells: string[] }

// 요구사항 표와 결정 표에서 ID 로 읽히지 않아 아래 검사가 모두 건너뛸 행을 알린다.
// 머리 행과 떨어진 행은 같은 절의 앞 표(inherited)와 칸 수가 같으면 그 표의 행으로 본다. 다음 행이 이어 볼 머리 행을 돌려준다
function unreadableIdRows(rows: ShapeRow[], table: IdTable, inherited: string[] | undefined, used: Set<string>, problems: string[], scope?: LineScope): string[] | undefined {
  const known = (id: string) => table.valid.test(id) || table.like.test(id)
  const detached = !rows.some((row) => isDelimiter(row.cells))
  let header = detached ? inherited : undefined
  rows.forEach((row, i) => {
    const next = rows[i + 1]
    if (next && isDelimiter(next.cells) && next.cells.length === row.cells.length) {
      const end = rows.findIndex((other, j) => j > i + 1 && isDelimiter(other.cells))
      const body = rows.slice(i + 2, end < 0 ? undefined : end - 1)
      const titled = ID_HEADER.test(plainCell(row.cells[0])) && table.columns.every((name) => row.cells.includes(name))
      header = titled || body.some(({ cells }) => known(cells[0])) ? row.cells : undefined
      return
    }
    const id = row.cells[0]
    if (!header || isDelimiter(row.cells) || (detached && !lstripPy(row.line).startsWith("|"))) return
    // 칸 수가 다르거나 다른 절의 ID 인 행은 표 모양 검사가 알린다
    if (row.cells.length !== header.length || known(id) || row.cells.every((cell) => cell === "") || row.cells.join("|") === header.join("|")) return
    const number = /^[A-Za-z\s#.-]*0*([1-9][0-9]*)$/.exec(plainCell(id))?.[1]
    const own = number && !used.has(table.prefix + number) ? number : undefined
    const free = Math.max(0, ...[...used].filter((name) => name.startsWith(table.prefix)).map((name) => Number(name.slice(table.prefix.length)))) + 1
    const hint = `\`${table.prefix}${own ?? free}\` ${own ? "로" : "처럼 쓰지 않은 번호로"} 적는다`
    rowProblem(problems, scope, row.line, `${row.lineNo}행: ID 로 읽을 수 없어 검사하지 못하는 행이다(${id || "빈칸"}). 첫 칸을 꾸밈 없이 ${hint}`)
  })
  return header
}

function isDelimiter(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell))
}

// 같은 절에 표가 둘이면 각 표의 머리 행과 비교한다. 구분 줄 바로 앞 행이 머리 행이다.
function problemsInGroup(rows: ShapeRow[], watched: boolean, idLike: RegExp | undefined, checkPlacement: boolean, referenceTable: "adr" | "verification" | undefined, scope?: LineScope): string[] {
  const problems: string[] = []
  let header: string[] | undefined
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const next = rows[i + 1]
    const previous = rows[i - 1]
    if (
      isDelimiter(row.cells) &&
      previous &&
      row.cells.length === previous.cells.length &&
      !isDelimiter(previous.cells) &&
      !REQ_LIKE.test(previous.cells[0]) &&
      !DECISION_LIKE.test(previous.cells[0])
    ) {
      header = previous.cells
    }
    const isHeader = next !== undefined && isDelimiter(next.cells) && next.cells.length === row.cells.length
    const id = row.cells[0]
    if (!lstripPy(row.line).startsWith("|")) {
      // Markdown 은 표에 이어진 이런 줄도 행으로 그린다. 표를 읽는 쪽은 모두 건너뛰므로 검사하지 않은 행이 표에 남는다
      if (header && idLike?.test(id)) rowProblem(problems, scope, row.line, `${row.lineNo}행: ${id}: 표 행이 \`|\` 로 시작하지 않는다`)
    } else {
      if (idLike?.test(id) && !header) {
        rowProblem(problems, scope, row.line, `${row.lineNo}행: ${id}: 표 행이 머리 행과 구분 줄에서 떨어졌다. 빈 줄 없이 같은 표에 이어 쓴다`)
      } else if (checkPlacement && !idLike?.test(id)) {
        const adrReference = referenceTable === "adr" && header?.[0] === "결정" && header[1] === "종류"
        // 검증 전략 표의 REQ 행은 머리 칸 이름(요구사항, 대상 등)과 상관없이 요구사항 참조로 읽는다
        const verificationReference = referenceTable === "verification" && header !== undefined
        if ((ID.test(id) && !verificationReference) || (DECISION_ID.test(id) && !adrReference)) {
          const section = ID.test(id) ? "요구사항과 인수 조건" : "결정"
          rowProblem(problems, scope, row.line, `${row.lineNo}행: ${id}: 「${section}」 절의 표에 이어 쓴다`)
        }
      }
    }
    if (!watched) continue
    if (header && !isHeader && row.cells.length !== header.length) {
      rowProblem(problems, scope, row.line, `${row.lineNo}행: 표 칸 수가 머리 행과 다르다(머리 ${header.length}칸, 이 행 ${row.cells.length}칸)`)
    }
    const glued = gluedRow(row.line)
    if (glued) rowProblem(problems, scope, row.line, `${row.lineNo}행: 한 줄에 다음 표 행이 붙었다(${glued})`)
  }
  return problems
}

// 스펙의 요구사항 표와 결정 표, 기술 설계의 요구사항 연결 표와 결정 표를 본다. kind 가 inline 이면 스펙 안의 기술 설계 절만 본다.
function tableShapeProblems(text: string, kind: "spec" | "design" | "inline", rawScope?: LineScope): string[] {
  // 머리 행이나 구분 줄만 바꿔도 그대로인 행에 위반이 새로 생긴다. 기준 문서에 같은 위반이 있었는지도 본다
  const scope = rawScope && { ...rawScope, before: new Set(tableShapeProblems(rawScope.baseText, kind).map(withoutLineNo)) }
  const problems: string[] = []
  let fence: string | null = null
  let h2 = ""
  let h3 = ""
  let group: ShapeRow[] = []
  let idHeader: string[] | undefined
  // 안내할 번호가 이미 쓴 번호와 겹치지 않게 한다. 옛 꼴 R1, D1 도 같은 번호로 센다
  const used = new Set([...text.matchAll(/^\s*\|\s*(R|D)(?:EQ|ECISION)?([1-9][0-9]*)\s*\|/gm)].map((found) => (found[1] === "R" ? "REQ" : "DECISION") + found[2]))
  const flush = () => {
    const inline = h2 === "기술 설계"
    const watched = kind === "spec" ? SPEC_SHAPE_SECTIONS.has(h2) : kind === "design" ? DESIGN_SHAPE_SECTIONS.has(h2) : inline && DESIGN_SHAPE_SECTIONS.has(h3)
    const section = inline && kind !== "design" ? h3 : h2
    const requirementSection = kind === "spec" && !inline ? "요구사항과 인수 조건" : "요구사항 연결"
    const idLike = section === "결정" ? DECISION_LIKE : section === requirementSection ? REQ_LIKE : undefined
    const referenceTable = /^결정 기록 연결(?:\s*\(|$)/u.test(h2) ? "adr" : inline && h3 === "검증 전략" ? "verification" : undefined
    problems.push(...problemsInGroup(group, watched, kind === "inline" && !inline ? undefined : idLike, kind === "spec", referenceTable, scope))
    // 요구사항 연결 표에서 읽지 못한 행은 연결하지 않은 요구사항으로 알린다
    if (watched && section !== "요구사항 연결") idHeader = unreadableIdRows(group, section === "결정" ? DECISION_TABLE : REQUIREMENT_TABLE, idHeader, used, problems, scope)
    group = []
  }
  splitLines(text).forEach((line, index) => {
    const marker = pyre(/^\s*(`{3,}|~{3,})/).exec(line)
    if (marker) {
      const token = marker[1]
      if (fence === null) fence = token
      else if (token[0] === fence[0] && token.length >= fence.length) fence = null
      flush()
      return
    }
    if (fence) return
    if (line.startsWith("## ")) {
      flush()
      h2 = pyStrip(line.slice(3))
      h3 = ""
      idHeader = undefined
      return
    }
    if (line.startsWith("### ")) {
      flush()
      h3 = pyStrip(line.slice(4))
      idHeader = undefined
      return
    }
    if (!hasCellSeparator(line)) {
      flush()
      return
    }
    group.push({ lineNo: index + 1, line, cells: cellsOf(line) })
  })
  flush()
  return problems
}

// 규칙 꼴이 아닌 ID 행은 건너뛰지 않고 오류로 알린다
function badIdRows(body: string, like: RegExp, valid: RegExp, accepted: string, example: string, scope?: LineScope): string[] {
  const problems: string[] = []
  for (const { line, cells } of tableRowLines(body)) {
    if (cells.length > 0 && like.test(cells[0]) && !valid.test(cells[0])) {
      rowProblem(problems, scope, line, `ID 꼴이 틀렸다: ${cells[0]}. ${accepted} 꼴만 받는다. 다음 번호(예: ${example})를 쓴다`)
    }
  }
  return problems
}

function checkDecisions(body: string, proxyDecisions?: string[], scope?: LineScope): string[] {
  const shape = badIdRows(body, DECISION_LIKE, DECISION_ID, "DECISION1", "DECISION9", scope)
  const rows = [...tableRowLines(body)].filter(({ cells }) => cells.length > 0 && DECISION_ID.test(cells[0]))
  if (rows.length === 0) {
    if (NO_DECISION.test(pyStrip(body))) return []
    const adrOnly = [...tableRows(body)].some((cells) => cells[0] === "결정" && cells[1] === "종류")
    const hint = adrOnly ? ". ADR 결정 기록 표는 결정 표를 대신하지 않는다. 같은 결정을 DECISION 표의 행으로도 적는다" : ""
    return [...shape, `결정 절에 DECISION1 같은 ID 의 결정 표나 「없음: <이유>」 한 줄이 필요하다${hint}`]
  }
  const problems: string[] = [...shape]
  const seen = new Set<string>()
  for (const { line, cells } of rows) {
    const did = cells[0]
    if (seen.has(did)) problems.push(`결정 ID 중복: ${did}`)
    seen.add(did)
    if (cells.length < 5) {
      problems.push(`${did}: 결정, 답, 누가, 근거 칸이 필요하다`)
      continue
    }
    const [, title, answer, decider, reason] = cells
    if (!title) problems.push(`${did}: 무엇을 정했는지 결정 칸이 비었다`)
    if (openAnswer(answer)) problems.push(`${did}: 답이 닫히지 않았다(${answer || "빈칸"}). 사용자에게 묻거나 근거를 남겨 정한다`)
    const proxyDate = PROXY_DECIDER.exec(decider)?.[1]
    const userDate = /^사용자 (\S+)/.exec(decider)?.[1]
    if (proxyDate && validDate(proxyDate)) proxyDecisions?.push(`대리 결정 ${did} (${decider}) ${title} → ${answer}`)
    else if (!DECIDER.test(decider) || (userDate && !validDate(userDate.slice(0, 10))))
      rowProblem(
        problems,
        scope,
        line,
        `${did}: 누가 칸은 「사용자 YYYY-MM-DD」(괄호 설명 가능), 「작성자」, 「작성자(위임)」, 「코디네이터 대리 YYYY-MM-DD」 중 하나다(지금 ${decider || "빈칸"}). 예: 사용자 2026-12-01${manyDates(decider) ? ". 날짜가 둘 이상이다. 마지막 결정자 하나만 두고 이전 결정은 지운다" : ""}`,
      )
    const explanation = /\(([^()]*)\)$/.exec(decider)?.[1] ?? ""
    if (/대기|미정|tbd/i.test(explanation)) problems.push(`${did}: 누가 칸의 괄호 설명에 미확정 상태가 있다(${explanation}). 결정을 확정한 뒤 기록한다`)
    if (!reason) problems.push(`${did}: 근거 칸이 비었다`)
  }
  return problems
}

// date.fromisoformat 은 실제 달력의 날짜만 받는다
function validDate(text: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)) return false
  const [y, m, d] = text.split("-").map(Number)
  if (y < 1 || m < 1 || m > 12 || d < 1) return false
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return d <= days[m - 1]
}

// 확인 뒤 결정을 고치며 옛 날짜를 남긴 칸(「사용자 2026-11-29, 사용자가 뺌 2026-11-30」)을 알아본다
function manyDates(text: string): boolean {
  return (text.match(/\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}/gu) ?? []).length > 1
}

function checkConfirmed(head: string): string[] {
  let malformed = ""
  for (const line of splitLines(head)) {
    const text = pyStrip(line)
    const match = CONFIRMED.exec(text)
    if (match) {
      if (!validDate(match[1])) return [`확인 줄의 날짜가 올바르지 않다: ${match[1]}`]
      return []
    }
    if (!malformed && text.startsWith("확인:")) malformed = text
  }
  if (malformed) {
    const revised = manyDates(malformed) ? ". 날짜가 둘 이상이다. 마지막으로 확인받은 날짜 하나만 두고, 고친 날짜는 바뀐 결정 행의 누가 칸에 적는다" : ""
    return [`확인 줄은 「확인: YYYY-MM-DD」 날짜 하나만 둔다(지금 ${malformed}). 예: 확인: 2026-12-01${revised}`]
  }
  return ["사용자 확인 줄(제목 아래 「확인: YYYY-MM-DD」)이 없다. 사용자가 스펙을 확인하기 전에는 계획을 만들지 않는다"]
}

function checkStaleSpecDetails(found: Map<string, string>): string[] {
  const warnings: string[] = []
  function checkCell(id: string, label: string, cell = "", reason = false): void {
    const prose = cell.replace(MARKDOWN_LINK, reason ? "" : "$1").replace(URL, "")
    const datedMeasurement = reason && [...prose.matchAll(/\b([0-9]{4}-[0-9]{2}-[0-9]{2})\s+실측/gu)].some((match) => validDate(match[1]))
    const details: string[] = []
    if (SOURCE_PATH.test(prose) || FILE_LINE.test(prose)) details.push("소스 경로")
    if (FILE_LINE.test(prose) || SOURCE_LINE.test(prose)) details.push("줄 번호")
    if (!datedMeasurement && [...prose.matchAll(CODE_COUNT)].some((match) => !QUOTA_PREFIX.test(prose.slice(0, match.index)) && !QUOTA_SUFFIX.test(prose.slice(match.index + match[0].length))))
      details.push("코드 개수")
    if (details.length) warnings.push(`경고: ${id} ${label} 칸의 ${details.join("·")}는 코드가 바뀌면 낡는다. 동작을 적거나 원본을 링크한다`)
  }

  for (const [id, requirement, acceptance] of tableRows(found.get("요구사항과 인수 조건") ?? "")) {
    if (!ID.test(id)) continue
    checkCell(id, "요구사항", requirement)
    checkCell(id, "인수 조건", acceptance)
  }
  for (const [id, decision, answer, , reason] of tableRows(found.get("결정") ?? "")) {
    if (!DECISION_ID.test(id)) continue
    checkCell(id, "결정", decision)
    checkCell(id, "답", answer)
    checkCell(id, "근거", reason, true)
  }
  return warnings
}

// 찾은 자리를 감싼 경로 낱말 전체를 보인다. `cancel.ts` 대신 `web/src/run/cancel.ts` 를 낸다
function pathToken(text: string, index: number): string {
  const edge = /[\s`'"()<>「」,]/u
  let start = index
  let end = index
  while (start > 0 && !edge.test(text[start - 1])) start--
  while (end < text.length && !edge.test(text[end])) end++
  return text.slice(start, end)
}

// 스펙은 무엇을 왜 하는지만 담는다. 지금 동작 절, 고칠 문서 목록 절, 코드 경로를 경고한다
function checkSpecBoundary(found: Map<string, string>): string[] {
  const warnings: string[] = []
  for (const [name, body] of found) {
    const misplaced = OUT_OF_SPEC.find((rule) => rule.heading.test(name))
    if (misplaced) {
      warnings.push(`경고: 「${name}」 절은 스펙에 두지 않는다. ${misplaced.hint}`)
      continue
    }
    if (EMBEDDED_DESIGN_SECTIONS.has(name)) continue
    const content = TABLE_CHECKED.has(name) ? body.replace(/^[ \t]*\|.*$/gm, "") : body
    const prose = content.replace(DOC_LINK, "").replace(MARKDOWN_LINK, "$1 ").replace(URL, "")
    const hit = FILE_LINE.exec(prose) ?? SOURCE_PATH.exec(prose)
    if (hit) warnings.push(`경고: 「${name || "머리"}」 절의 코드 경로(${pathToken(prose, hit.index)})는 코드가 바뀌면 낡는다. 사용자가 보는 동작을 적고 코드 대조는 technical-design 에 맡긴다`)
  }
  return warnings
}

// 본문 분량의 기준(글자). 이유와 넘겼을 때 할 일은 spec 의 references/feature-docs.md 「분량」 이 소유한다
export const LENGTH_LIMITS = { 스펙: 2000, "기술 설계": 4000 } as const
const HANDOFF = /^설계로 넘길 것(?:\s*\(|$)/u

// 새 문서가 분량의 두 배를 넘으면 problems 에, 그 밖에 분량을 넘으면 warnings 에 넣는다. isNew 는 두 배를 넘을 때만 부른다
function checkLength(kind: keyof typeof LENGTH_LIMITS, rawText: string, isNew: () => boolean, problems: string[], warnings: string[]): void {
  const found = sections(withoutComments(rawText))
  let length = 0
  for (const [name, body] of found) {
    if (kind === "스펙" && (HANDOFF.test(name) || name === "기술 설계")) continue
    length += pyStrip(body.replace(MARKDOWN_LINK, "$1")).length
  }
  const limit = LENGTH_LIMITS[kind]
  if (length <= limit) return
  const hint = kind === "스펙" ? "되풀이한 문장을 합치고 드문 경우는 「설계로 넘길 것」 으로 옮긴다" : "코드에 있는 타입, 필드, 함수 설명은 원본을 가리키게 줄인다"
  if (length > limit * 2 && isNew()) problems.push(`새로 만든 ${kind} 본문이 ${length}자로 기준 ${limit}자의 두 배를 넘는다. ${hint}`)
  else warnings.push(`경고: ${kind} 본문이 ${length}자로 기준 ${limit}자를 넘는다. ${hint}`)
}

function checkHandoff(text: string): string[] {
  const left = [...sections(withoutComments(text))].some(([name, body]) => HANDOFF.test(name) && pyStrip(body) !== "")
  return left ? ["스펙에 「설계로 넘길 것」 이 남아 있다. 줄마다 설계의 검증 전략(확인할 예외)이나 결정으로 옮기고 이 절을 지운다"] : []
}

function checkDomainChanges(rawBody: string, draft = false): string[] {
  const body = pyStrip(rawBody)
  if (!body) return []
  const rows = [...tableRows(body)].filter((cells) => cells.length > 0 && /(?<![\p{L}\p{N}_])RULE(?:[1-9][0-9]*|(?:-[A-Z0-9]+)+)(?![\p{L}\p{N}_])/u.test(cells[0]))
  if (rows.length === 0 && /^도메인 규칙 변경 없음:[^\S\n]*\S/.test(body)) return []
  if (rows.length === 0) return ["도메인 규칙 변경 절에 RULE ID 의 변경 표 또는 「도메인 규칙 변경 없음: 이유」 가 필요하다"]
  const problems: string[] = []
  for (const cells of rows) {
    if (cells.length !== 6 || cells.some((cell) => !cell || OPEN_ANSWERS.has(cell.toLowerCase()))) {
      problems.push(`${cells[0]}: 규칙, 변경 내용, 결정 상태, 제안자, 확정 근거, 외부 검토가 필요하다`)
      continue
    }
    if (!["제안", "확인 대기", "확정"].includes(cells[2])) problems.push(`${cells[0]}: 모르는 결정 상태 ${cells[2]}`)
    else if (!draft && cells[2] !== "확정") problems.push(`${cells[0]}: 도메인 규칙이 확정되지 않았다(${cells[2]})`)
    if (cells[2] === "확정" && ["없음", "미정", "tbd"].includes(cells[4].toLowerCase())) problems.push(`${cells[0]}: 확정 근거가 필요하다`)
  }
  return problems
}

// 주석을 뺀 글로 검사할 때 줄 범위도 같은 글로 맞춘다. 주석에서 꺼낸 줄은 글자가 그대로여도 새로 읽는 줄이라 바뀐 줄로 본다
function visibleScope(rawText: string, scope: LineScope | undefined): LineScope | undefined {
  if (!scope) return undefined
  const baseText = withoutComments(scope.baseText)
  const before = new Set(splitLines(baseText).map(pyStrip))
  const raw = splitLines(rawText).map(pyStrip)
  const changed = splitLines(withoutComments(rawText))
    .map(pyStrip)
    .filter((line, i) => scope.changed.has(raw[i]) || !before.has(line))
  return { ...scope, changed: new Set(changed), baseText }
}

export function checkSpec(rawText: string, draft = false, warnings?: string[], proxyDecisions?: string[], rawScope?: LineScope): [Set<string>, string[]] {
  const text = withoutComments(rawText)
  const scope = visibleScope(rawText, rawScope)
  const found = sections(text)
  if (warnings) warnings.push(...checkStaleSpecDetails(found), ...checkSpecBoundary(found))
  const problems: string[] = []
  const ids: string[] = []
  if (found.has("미결정") && !found.has("결정")) problems.push("옛 「미결정」 절을 「결정」 표로 바꾼다(spec 의 references/interview.md)")
  for (const name of SECTIONS) if (!found.get(name)) problems.push(`스펙의 필수 절이 없거나 비었다: ${name}`)
  const requirements = found.get("요구사항과 인수 조건") ?? ""
  problems.push(...tableShapeProblems(text, "spec", scope))
  problems.push(...badIdRows(requirements, REQ_LIKE, ID, "REQ1", "REQ9", scope))
  let columns: number[] | undefined
  for (const cells of tableRows(requirements)) {
    if (cells.length === 0 || !ID.test(cells[0])) {
      // 우선순위 같은 열을 사이에 둔 표도 있어 머리 행의 이름으로 칸을 찾는다
      const named = ["요구사항", "인수 조건"].map((name) => cells.findIndex((cell, i) => i > 0 && plainCell(cell).endsWith(name))).filter((column) => column > 0)
      if (named.length) columns = named
      continue
    }
    const rid = cells[0]
    if (ids.includes(rid)) problems.push(`요구사항 ID 중복: ${rid}`)
    ids.push(rid)
    if (cells.length < 3 || !cells[1] || !cells[2]) problems.push(`${rid}: 요구사항과 인수 조건이 필요하다`)
    for (const cell of new Set((columns ?? (cells.length === 3 ? [1, 2] : [])).map((column) => cells[column] ?? "")))
      if (/^(?:미정|tbd)$/i.test(cell)) problems.push(`${rid}: 요구사항이나 인수 조건을 정하지 않았다(${cell}). 사용자에게 묻고 확인할 수 있는 동작으로 적는다`)
  }
  if (ids.length === 0) problems.push("요구사항 표에 REQ1 같은 ID 와 인수 조건이 필요하다")
  if (found.get("결정")) problems.push(...checkDecisions(found.get("결정")!, proxyDecisions, scope))
  problems.push(...checkDomainChanges(found.get("도메인 규칙 변경") ?? "", draft))
  if (!draft) problems.push(...checkConfirmed(found.get("") ?? ""))
  return [new Set(ids), problems]
}

// 설계의 구조·요구사항 연결만 검사한다. 의미와 독립 검토는 판정하지 않는다
export function checkDesign(rawText: string, requirementIds: Set<string>, inline = false, proxyDecisions?: string[], rawScope?: LineScope, prRequirementIds = requirementIds): string[] {
  const visible = withoutComments(rawText)
  const scope = visibleScope(rawText, rawScope)
  const designOf = (text: string) => sections(inline ? (sections(text).get("기술 설계") ?? "").replace(/(?<![^\n])### /g, "## ") : text)
  const found = designOf(visible)
  const problems = [
    ...tableShapeProblems(visible, inline ? "inline" : "design", scope),
    ...DESIGN_SECTIONS.filter((name) => !found.get(name)).map((name) => `기술 설계의 필수 절이 없거나 비었다: ${name}`),
  ]
  // PR 나눔 표를 나중에 읽는 쪽은 설계와 스펙의 주석을 빼지 않고 읽는다. 여기서만 통과하지 않게 같은 글과 ID 를 쓴다
  const prRows = parseDesignPrRows(designOf(rawText).get("PR 나눔"), prRequirementIds)
  if (prRows.kind === "invalid") problems.push(...prRows.problems)
  const linked = new Set<string>()
  const requirements = found.get("요구사항 연결") ?? ""
  problems.push(...badIdRows(requirements, REQ_LIKE, ID, "REQ1", "REQ9", scope))
  for (const cells of tableRows(requirements)) {
    if (cells.length === 0 || !ID.test(cells[0])) continue
    const rid = cells[0]
    if (linked.has(rid)) problems.push(`기술 설계 요구사항 ID 중복: ${rid}`)
    linked.add(rid)
    if (cells.length < 2 || !cells[1]) problems.push(`${rid}: 기술 설계의 해결 방법이 비었다`)
  }
  if ([...linked].some((id) => !requirementIds.has(id))) problems.push("기술 설계에 스펙에 없는 요구사항 ID 가 있다")
  const unlinked = [...requirementIds].filter((id) => !linked.has(id))
  if (unlinked.length) problems.push(`기술 설계에 연결하지 않은 요구사항: ${unlinked.sort(pyStrCompare).join(", ")}`)
  if (found.get("결정")) problems.push(...checkDecisions(found.get("결정")!, proxyDecisions, scope))
  return problems
}

// 주석 안의 행까지 센 스펙의 요구사항 ID. PR 나눔 표를 나중에 읽는 쪽과 맞춘다
function rawRequirementIds(specText: string): Set<string> {
  return new Set([...tableRows(sections(specText).get("요구사항과 인수 조건") ?? "")].map((cells) => cells[0] ?? "").filter((id) => ID.test(id)))
}

// 저장소 루트 기준 상대 경로를 실제 경로로 바꾼다. 절대 경로와 저장소 밖은 던진다
function inside(root: string, value: unknown): string {
  if (typeof value !== "string" || !pyStrip(value) || isAbsolutePath(value)) throw new ValueError("스펙 경로는 저장소 루트 기준 상대경로여야 한다")
  const path = pyResolve(posixJoin(root, value))
  if (!isRelativeTo(path, pyResolve(root))) throw new ValueError("스펙 경로가 저장소 밖을 가리킨다")
  return path
}

// 읽은 문서. key 는 같은 문서인지 비교하는 값이다(저장소 안은 실제 경로, 다른 저장소는 이름:경로@전체 커밋)
// path 는 저장소 안 문서의 실제 경로다. 다른 저장소 문서는 비운다
type Doc = { key: string; text: string; path?: string }

// 첫 `/` 앞에 `:` 이 있으면 다른 저장소 참조(`<저장소>:<경로>@<커밋>`)로 본다. `docs/a:b.md` 는 저장소 안 경로다
const EXTERNAL_PREFIX = /^[^/\\:]+:/
const EXTERNAL_NAME = /^[A-Za-z0-9._-]+$/
// 커밋은 SHA 만 받는다. 브랜치나 태그는 가리키는 내용이 바뀌어 다른 worker 가 같은 스펙을 다시 보지 못한다
const COMMIT = /^[0-9a-f]{7,40}$/
const EXTERNAL_FORM = "`<저장소>:<경로>@<커밋 SHA>`"

// 주 checkout 경로. 링크된 워크트리에서도 주 checkout 의 형제 폴더를 찾게 git 공통 폴더의 부모를 쓴다
function mainCheckout(root: string): string {
  const common = gitOut(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  const dir = common.stdout.trim()
  if (common.code !== 0 || !dir) return pyResolve(root)
  return basename(dir) === ".git" ? dirname(dir) : pyResolve(root)
}

// 다른 저장소의 문서를 고정 커밋에서 git 으로 읽는다. 저장소는 주 checkout 과 같은 폴더에 있는 형제 저장소다
function readExternal(root: string, value: string): Doc {
  const colon = value.indexOf(":")
  const name = value.slice(0, colon)
  const rest = value.slice(colon + 1)
  const at = rest.lastIndexOf("@")
  if (at < 0) throw new ValueError(`다른 저장소의 문서는 커밋을 고정해 ${EXTERNAL_FORM} 로 적는다: ${value}`)
  const rel = rest.slice(0, at)
  const commit = rest.slice(at + 1)
  if (!EXTERNAL_NAME.test(name) || name === "." || name === "..") throw new ValueError(`저장소 이름이 폴더 이름 꼴이 아니다: ${name}`)
  if (!COMMIT.test(commit)) throw new ValueError(`커밋은 7~40자리 SHA 로 적는다(브랜치, 태그 이름은 받지 않는다): ${value}`)
  const parts = rel.split("/")
  if (!rel || isAbsolutePath(rel) || parts.some((part) => part === ".." || part === "")) throw new ValueError(`다른 저장소의 경로는 그 저장소 루트 기준 상대경로여야 한다: ${value}`)
  const repo = join(dirname(mainCheckout(root)), name)
  const top = existsSync(repo) ? gitOut(repo, ["rev-parse", "--show-toplevel"]) : null
  if (!top || top.code !== 0 || pyResolve(top.stdout.trim()) !== pyResolve(repo)) {
    throw new ValueError(`저장소 ${name} 를 찾지 못했다. 주 checkout 옆 폴더(${repo})에 git 저장소가 있어야 한다`)
  }
  const full = gitOut(repo, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`])
  if (full.code !== 0) throw new ValueError(`저장소 ${name} 에 커밋 ${commit} 이 없다. 그 저장소를 fetch 하거나 커밋을 확인한다`)
  const sha = full.stdout.trim()
  const shown = gitOut(repo, ["show", `${sha}:${rel}`])
  if (shown.code !== 0) throw new ValueError(`저장소 ${name} 의 커밋 ${commit} 에 ${rel} 이 없다`)
  return { key: `${name}:${rel}@${sha}`, text: shown.stdout }
}

// 스펙과 기술 설계를 읽는다. 저장소 안 상대경로이거나 다른 저장소 참조다
function readDoc(root: string, value: unknown): Doc {
  if (typeof value === "string" && EXTERNAL_PREFIX.test(value) && !isAbsolutePath(value)) return readExternal(root, value)
  const path = inside(root, value)
  return { key: path, text: readText(path), path }
}

// 기준 커밋 뒤 이 문서에서 더하거나 고친 줄을 모은다. 줄을 나누지 않는 문서(새 파일, 다른 저장소)는 undefined 다
function lineScope(base: string, doc: Doc, demoted: string[]): LineScope | undefined {
  if (!doc.path) return undefined
  if (gitOut(dirname(doc.path), ["cat-file", "-e", `${base}:./${basename(doc.path)}`]).code !== 0) return undefined
  // 문서가 든 폴더에서 돌린다. 주 checkout 에서 돌리면 worktrees/ 아래 문서는 추적하지 않아 바뀐 줄이 없다고 나온다
  const diff = gitOut(dirname(doc.path), ["diff", "-U0", "--no-color", "--no-ext-diff", base, "--", doc.path])
  if (diff.code !== 0) throw new ValueError(`git diff ${base} 를 읽지 못했다: ${diff.stderr.trim()}`)
  // 읽은 파일이 git 에는 지운 파일이면 색인에 없는 새 파일이다. 바뀐 줄을 가릴 수 없어 모든 줄을 본다
  if (/^deleted file mode /m.test(diff.stdout.split(/^@@/m)[0])) return undefined
  const baseText = gitOut(dirname(doc.path), ["show", `${base}:./${basename(doc.path)}`]).stdout
  const changed = new Set<string>()
  let hunk = false
  for (const line of diff.stdout.split("\n")) {
    if (line.startsWith("@@")) hunk = true
    else if (hunk && line.startsWith("+")) changed.add(pyStrip(line.slice(1)))
  }
  return { changed, demoted, baseText }
}

// --base 를 주지 않았을 때의 기준. 스펙이 origin/HEAD 의 브랜치에 이미 있으면 그 브랜치이고 아니면 undefined 다.
// 다른 저장소의 스펙은 커밋을 고정해 읽으므로 보지 않는다
function publishedBase(spec: Doc): string | undefined {
  if (!spec.path) return undefined
  const folder = dirname(spec.path)
  const ref = originHead(folder)
  if (!ref) return undefined
  return gitOut(folder, ["cat-file", "-e", `${ref}:./${basename(spec.path)}`]).code === 0 ? ref : undefined
}

// 기준 커밋에 없던 새 문서인가. 가릴 수 없으면(다른 저장소, 기준 커밋 없음) 새 문서로 보지 않는다
function isNewDoc(doc: Doc, base: string | undefined): boolean {
  if (!doc.path) return false
  const folder = dirname(doc.path)
  const ref = base ?? originHead(folder)
  if (!ref || gitOut(folder, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).code !== 0) return false
  if (gitOut(folder, ["cat-file", "-e", `${ref}:./${basename(doc.path)}`]).code === 0) return false
  const top = gitOut(folder, ["rev-parse", "--show-toplevel"]).stdout.trim()
  const rel = relative(top, doc.path).split(sep).join("/")
  // 커밋한 이름 바꿈과 stage 에만 있는 이름 바꿈. 이름만 바꾼 문서는 이미 있던 문서다
  const moves = [
    ["diff", "--name-status", "-z", "-M", ref, "HEAD"],
    ["diff", "--cached", "--name-status", "-z", "--find-renames"],
  ]
  return !moves.some((args) => {
    // R100\0옛 경로\0새 경로\0
    const parts = gitOut(top, args).stdout.split("\0")
    return parts.some((part, i) => part === rel && /^R[0-9]*$/.test(parts[i - 2] ?? ""))
  })
}

// --design 이 없을 때 옛 글을 함께 볼 스펙 옆의 설계
function siblingDesign(spec: Doc): Source | undefined {
  const path = spec.path && join(dirname(spec.path), "design.md")
  return path && path !== spec.path && existsSync(path) ? { path, text: readText(path) } : undefined
}

// 인수 검증 계획과 remote-verification.md 가 같이 쓰는 허용 값이다. 양식(templates/verification-plan.md)의 주석이 이 값을 옮겨 적고, 테스트가 둘을 대조한다
export const VERIFICATION_TIMINGS = ["PR 전", "PR 뒤"]
export const PREREQUISITE_STARTS = ["없음", "push", "머지", "배포"]
const PREREQUISITE_START = new PyRegExp(`^(?:${PREREQUISITE_STARTS.join("|")})(?:\\s|$|[(:])`)

// worker 가 할 수 없는 실행 환경을 가리키는 낱말이다. 실행 환경 칸에 있으면 담당은 코디네이터여야 한다.
// 원본은 templates/verification-plan.md 의 주석이다. 둘을 함께 고친다
const WORKER_IMPOSSIBLE = ["Orca", "worker 띄우", "worker 를 띄", "worker 를 시작", "워커 띄", "코디네이터 세션"]

function workerEnvironment(environment: string): string {
  // 테스트 대역을 뜻하는 명사구만 뺀다. 같은 칸에 실제 환경도 있으면 그 부분은 그대로 검사한다.
  return environment.replace(/(?:가짜|모의|fake|mock|stub)\s+`?orca`?(?:\s+(?:cli|명령))?|`?orca`?\s+(?:대역|스텁|모형|mock|stub)/gi, "")
}

// 검증 계획의 구조와 PR 요구사항 연결만 본다. 절차의 충분성·실행 결과는 보지 않는다
export function checkVerification(text: string, assigned: Set<string>): string[] {
  const body = sections(withoutComments(text)).get("인수 검증 계획") ?? ""
  if (!body) return ["인수 검증 계획 절이 없거나 비었다"]
  const legacyHeaders = ["요구사항", "준비 조건", "실행 절차", "기대 결과", "실행 환경", "선행 조건", "시점"]
  // 실행 담당 칸은 실행 환경 다음에 온다. 칸이 없는 옛 표는 담당을 검사하지 않고 그대로 받는다
  const headers = [...legacyHeaders.slice(0, 5), "실행 담당", ...legacyHeaders.slice(5)]
  const rows = [...tableRows(body)]
  const owned = rows.length > 0 && rows[0].length === headers.length && rows[0].every((cell, i) => cell === headers[i])
  const legacy = rows.length > 0 && rows[0].length === legacyHeaders.length && rows[0].every((cell, i) => cell === legacyHeaders[i])
  if (!owned && !legacy) return [`인수 검증 계획 표의 열은 ${headers.join(", ")} 순서여야 한다`]
  const width = owned ? headers.length : legacyHeaders.length
  const problems: string[] = []
  const covered = new Set<string>()
  for (const cells of rows.slice(1)) {
    if (cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell))) continue
    if (cells.length !== width) {
      problems.push("인수 검증 사례에 준비 조건·절차·기대값·환경·담당·선행 조건·시점이 필요하다")
      continue
    }
    const [rid, , , , environment] = cells
    const owner = owned ? cells[5] : ""
    const prerequisite = cells[width - 2]
    const timing = cells[width - 1]
    for (const id of rid
      .split(/[,、]/)
      .map((value) => value.trim())
      .filter(Boolean)) {
      if (!ID.test(id)) problems.push(`인수 검증에 이번 PR 범위 밖의 요구사항: ${id}. 한 칸에 ID 를 쉼표로 나눠 적는다`)
      else if (!assigned.has(id)) problems.push(`인수 검증에 이번 PR 범위 밖의 요구사항: ${id}`)
      else covered.add(id)
    }
    if (cells.some((cell) => OPEN_ANSWERS.has(cell.toLowerCase()) || cell.includes("{{") || cell.includes("}}"))) {
      problems.push(`${rid}: 인수 검증 사례의 빈칸·미정·양식 자리표시자를 채운다`)
    }
    if (owned && owner !== "worker" && owner !== "코디네이터") problems.push(`${rid}: 실행 담당은 worker 또는 코디네이터다: ${owner}`)
    const actualEnvironment = workerEnvironment(environment).toLowerCase()
    const blocked = WORKER_IMPOSSIBLE.find((word) => actualEnvironment.includes(word.toLowerCase()))
    if (owner === "worker" && blocked) problems.push(`${rid}: 실행 환경에 \`${blocked}\` 가 있어 worker 가 할 수 없는 검증이다. 실행 담당을 코디네이터로 적는다`)
    if (!VERIFICATION_TIMINGS.includes(timing)) problems.push(`${rid}: 인수 검증 시점은 ${VERIFICATION_TIMINGS.join(" 또는 ")}다`)
    if (!PREREQUISITE_START.test(prerequisite)) problems.push(`${rid}: 선행 조건은 ${PREREQUISITE_STARTS.join(", ")} 중 하나로 시작한다`)
    if (timing === "PR 전" && (prerequisite.startsWith("머지") || prerequisite.startsWith("배포"))) problems.push(`${rid}: 머지·배포가 필요한 검증은 PR 뒤다`)
  }
  const uncovered = [...assigned].filter((id) => !covered.has(id))
  if (uncovered.length) problems.push(`인수 검증 사례가 없는 요구사항: ${uncovered.sort(pyStrCompare).join(", ")}`)
  return problems
}

function checkVerificationFile(data: Record<string, unknown>, planPath: string | null, assigned: Set<string>, required: boolean): string[] {
  const value = data.verification_plan
  if (value === undefined || value === null) return required ? ["새 기능 계획에 verification_plan 경로가 필요하다"] : []
  if (planPath === null) return ["검증 계획을 읽으려면 계획 index 경로가 필요하다"]
  try {
    // 경로는 repo 기준인 spec/design 과 달리 index.json 의 부모 기준이다
    const directory = pathParent(pyResolve(planPath))
    if (typeof value !== "string" || !pyStrip(value) || isAbsolutePath(value)) throw new ValueError("verification_plan 은 계획 폴더 기준 상대경로여야 한다")
    const path = pyResolve(posixJoin(directory, value))
    if (!isRelativeTo(path, directory)) throw new ValueError("verification_plan 이 다른 계획 폴더를 가리킨다")
    return checkVerification(readText(path), assigned)
  } catch (error) {
    if (!isExpected(error)) throw error
    return [`인수 검증 계획을 읽을 수 없다: ${errorText(error)}`]
  }
}

const errorText = (error: Error) => error.message

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === "string")

export function checkPlan(
  data: unknown,
  root: string,
  expectedSpec: string | null = null,
  planPath: string | null = null,
  requireVerification = false,
  scopeFor?: (doc: Doc) => LineScope | undefined,
): string[] {
  if (!isRecord(data)) return ["계획 index 는 객체여야 한다"]
  let spec: Doc
  let ids: Set<string>
  let problems: string[]
  try {
    spec = readDoc(root, data.spec)
    ;[ids, problems] = checkSpec(spec.text, false, undefined, undefined, scopeFor?.(spec))
  } catch (error) {
    if (!isExpected(error)) throw error
    return [`계획의 스펙을 읽을 수 없다: ${errorText(error)}`]
  }
  if (expectedSpec !== null && spec.key !== expectedSpec) problems.push("검사한 스펙과 계획의 spec 이 다르다")
  // 새 REQ 형식은 기술 설계를 필수로 연결한다. 기존 R 계획은 경로·스키마를 유지한다
  const designValue = data.design
  if (designValue !== undefined && designValue !== null) {
    try {
      const design = readDoc(root, designValue)
      problems.push(...checkDesign(design.text, ids, design.key === spec.key, undefined, scopeFor?.(design), rawRequirementIds(spec.text)))
    } catch (error) {
      if (!isExpected(error)) throw error
      problems.push(`계획의 기술 설계를 읽을 수 없다: ${errorText(error)}`)
    }
  } else if ([...ids].some((rid) => rid.startsWith("REQ"))) {
    problems.push("새 기능 계획에 design 경로가 필요하다. technical-design 을 먼저 완료한다")
  }
  const assignedValue = data.requirements
  // 런타임 올리기처럼 스펙이 정한 PR 순서에서 요구사항을 맡지 않는 선행 PR 이다. 스펙과 설계 연결은 위에서 그대로 본다
  const prerequisite = data.prerequisite_for
  if (prerequisite !== undefined) {
    if (typeof prerequisite !== "string" || !pyStrip(prerequisite)) return [...problems, "prerequisite_for 는 선행 PR 인 이유를 적은 문장이어야 한다"]
    if (assignedValue !== undefined && !(Array.isArray(assignedValue) && assignedValue.length === 0)) {
      return [...problems, "prerequisite_for 는 requirements 가 빈 선행 PR 에만 쓴다. 요구사항을 맡으면 prerequisite_for 를 지운다"]
    }
    return [...problems, ...checkPrerequisitePhases(data)]
  }
  if (!isStringList(assignedValue)) return [...problems, "계획 requirements 에 이번 PR 의 요구사항 ID 목록이 필요하다 (요구사항을 맡지 않는 선행 PR 이면 prerequisite_for 에 이유를 적는다)"]
  const assigned = assignedValue
  if (new Set(assigned).size !== assigned.length || assigned.some((id) => !ids.has(id))) problems.push("계획 requirements 에 중복 또는 스펙에 없는 ID 가 있다")
  // 계획 단계에서 이미 작성한 ADR 등 문서 요구사항은 파일을 근거로 연결한다.
  // 명시한 ID 만 phase 배정에서 제외하며, 일반 구현 요구사항까지 자동 면제하지 않는다.
  const documented = new Set<string>()
  const planDocs = data.plan_commit_requirements
  if (planDocs !== undefined) {
    if (!isRecord(planDocs)) problems.push("plan_commit_requirements 는 요구사항 ID 와 문서 경로의 객체여야 한다")
    else
      for (const [id, value] of Object.entries(planDocs)) {
        if (!assigned.includes(id)) problems.push(`계획 문서에 이번 PR 범위 밖의 요구사항: ${id}`)
        try {
          const document = inside(root, value)
          if (!document.endsWith(".md") || !pyStrip(readText(document))) throw new ValueError("내용이 있는 Markdown 문서가 필요하다")
          documented.add(id)
        } catch (error) {
          if (!isExpected(error)) throw error
          problems.push(`${id}: 계획 커밋의 문서를 읽을 수 없다: ${errorText(error)}`)
        }
      }
  }
  const phases = data.phases
  if (!Array.isArray(phases) || phases.length === 0) return [...problems, "요구사항을 구현할 phases 배열이 필요하다"]
  const covered = new Set<string>()
  phases.forEach((phase, i) => {
    const reqs = isRecord(phase) ? phase.requirements : undefined
    if (!isStringList(reqs)) {
      problems.push(`phase ${i + 1}: requirements ID 목록이 필요하다`)
      return
    }
    if (reqs.some((id) => !assigned.includes(id))) problems.push(`phase ${i + 1}: 이번 PR 범위 밖의 요구사항 ID 가 있다`)
    for (const id of reqs) covered.add(id)
  })
  const unassigned = assigned.filter((id) => !covered.has(id) && !documented.has(id))
  if (unassigned.length) problems.push(`phase 에 배정하지 않은 요구사항: ${[...new Set(unassigned)].sort(pyStrCompare).join(", ")}`)
  problems.push(...checkVerificationFile(data, planPath, new Set(assigned), requireVerification))
  return problems
}

// 선행 PR 의 phase 는 요구사항을 맡지 않는다. 맡은 ID 가 있으면 선행 PR 이 아니다
function checkPrerequisitePhases(data: Record<string, unknown>): string[] {
  const problems: string[] = []
  const phases = data.phases
  if (!Array.isArray(phases) || phases.length === 0) return ["phases 배열이 필요하다"]
  phases.forEach((phase, i) => {
    const reqs = isRecord(phase) ? phase.requirements : undefined
    if (reqs !== undefined && !(Array.isArray(reqs) && reqs.length === 0)) problems.push(`phase ${i + 1}: 선행 PR 의 phase 는 requirements 를 비우거나 생략한다`)
  })
  if (data.verification_plan !== undefined || data.plan_commit_requirements !== undefined) {
    problems.push("선행 PR 은 맡은 요구사항이 없어 verification_plan 과 plan_commit_requirements 를 쓰지 않는다")
  }
  return problems
}

// --plan 에 계획 폴더를 주면 그 안의 index.json 을 읽는다. 폴더에 index.json 이 없으면 읽기 오류로 종료 코드 2 를 낸다
export function planIndexPath(path: string): string {
  const isDirectory = statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
  return isDirectory ? posixJoin(path, "index.json") : path
}

export type Run = { code: number; stdout: string; stderr: string; help?: true }

// 인자를 읽고 검사한다. 출력은 쓰지 않고 돌려준다. verify_task 가 같은 폴더의 함수로 부른다
export function run(argv: string[], cwd: string): Run {
  let parsed
  try {
    parsed = parseCli(argv, SPEC)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    return { code: 2, stdout: "", stderr: `${USAGE.split("\n")[0]}\ncheck_feature.ts: error: ${error.message}\n` }
  }
  if (parsed.help) return { code: 0, stdout: USAGE, stderr: "", help: true }
  const specArg = parsed.positionals.spec as string
  const planArg = parsed.options.plan as string | undefined
  const designArg = parsed.options.design as string | undefined
  const draft = parsed.options.draft === true
  const listProxyDecisions = parsed.options["list-proxy-decisions"] === true
  const requireVerification = parsed.options["require-verification"] === true
  let base = parsed.options.base as string | undefined
  if (requireVerification && planArg === undefined) {
    return { code: 2, stdout: "", stderr: `${USAGE.split("\n")[0]}\ncheck_feature.ts: error: --require-verification 은 --plan 과 함께 쓴다\n` }
  }
  if (base !== undefined && gitOut(cwd, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).code !== 0) {
    return { code: 2, stdout: "", stderr: `--base ${base} 커밋을 찾지 못했다. git 저장소 루트에서 실행하고 기준 브랜치를 fetch 한다\n` }
  }
  const demoted: string[] = []
  const scopes = new Map<string, LineScope | undefined>()
  const scopeFor = (doc: Doc): LineScope | undefined => {
    if (base === undefined) return undefined
    if (!scopes.has(doc.key)) scopes.set(doc.key, lineScope(base, doc, demoted))
    return scopes.get(doc.key)
  }
  let problems: string[]
  const warnings: string[] = []
  const specProxyDecisions: string[] | undefined = listProxyDecisions ? [] : undefined
  const designProxyDecisions: string[] | undefined = listProxyDecisions ? [] : undefined
  try {
    const spec = readDoc(cwd, specArg)
    base ??= publishedBase(spec)
    let ids: Set<string>
    ;[ids, problems] = checkSpec(spec.text, draft && planArg === undefined && designArg === undefined, warnings, specProxyDecisions, scopeFor(spec))
    checkLength("스펙", spec.text, () => isNewDoc(spec, base), problems, warnings)
    if (designArg !== undefined || planArg !== undefined) {
      // 커밋으로 고정한 다른 저장소의 스펙은 여기서 고칠 수 없어 경고로 알린다
      if (spec.path === undefined) warnings.push(...checkHandoff(spec.text).map((problem) => `경고: ${problem}`))
      else problems.push(...checkHandoff(spec.text))
    }
    let designSource = designArg === undefined ? siblingDesign(spec) : undefined
    if (designArg !== undefined) {
      const design = readDoc(cwd, designArg)
      if (design.key !== spec.key) checkLength("기술 설계", design.text, () => isNewDoc(design, base), problems, warnings)
      problems.push(...checkDesign(design.text, ids, design.key === spec.key, designProxyDecisions, scopeFor(design), rawRequirementIds(spec.text)))
      if (design.path && design.key !== spec.key) designSource = { path: design.path, text: design.text }
    }
    if (spec.path !== undefined) {
      // 인터뷰 중인 초안은 확인 뒤 변경을 따지지 않는다
      if (!(draft && planArg === undefined && designArg === undefined)) {
        const merged = base ?? originHead(dirname(spec.path))
        const changed = unconfirmedChanges(spec.path, spec.text, merged)
        problems.push(...changed.problems)
        warnings.push(...changed.warnings)
      }
      // 기준에 없는 새 스펙도 확인한 때의 판과 비교할 수 있어 기준이 없어도 부른다
      warnings.push(...staleLines(cwd, { path: spec.path, text: spec.text }, designSource, base ?? originHead(dirname(spec.path))))
    }
    if (planArg !== undefined) {
      const planPath = planIndexPath(posixJoin(cwd, pyPath(planArg)))
      problems.push(...checkPlan(JSON.parse(readText(planPath)), cwd, spec.key, planPath, requireVerification, scopeFor))
    }
  } catch (error) {
    if (!isExpected(error)) throw error
    return { code: 2, stdout: "", stderr: `${errorText(error)}\n` }
  }
  const lines = problems.length
    ? [...new Set(problems)]
    : [...(specProxyDecisions ?? []).map((row) => `${specArg} (스펙) ${row}`), ...(designProxyDecisions ?? []).map((row) => `${designArg} (설계) ${row}`)]
  const out = lines.map((line) => `${line}\n`).join("")
  warnings.push(...demoted.map((problem) => `경고(--base ${base} 에 이미 있던 줄): ${problem}`))
  const stderr = [...new Set(warnings)].map((warning) => `${warning}\n`).join("")
  return { code: problems.length ? 1 : 0, stdout: out, stderr }
}

// main 이 표준 출력 끝에 붙이는 결과 요약 줄. 위반 수는 run 이 낸 위반 줄 수다
export function summaryLine(result: Run): string {
  if (result.code === 0) return "check_feature: 통과(종료 코드 0)"
  if (result.code === 1) return `check_feature: 위반 ${result.stdout.split("\n").filter(Boolean).length}건(종료 코드 1)`
  return `check_feature: 읽기 또는 인자 오류(종료 코드 ${result.code})`
}

// 표준 출력에 쓸 글. 검사 결과 줄 뒤에 결과 요약 줄을 붙인다
export function mainStdout(result: Run): string {
  return result.help ? result.stdout : `${result.stdout}${summaryLine(result)}\n`
}

export function main(argv: string[]): number {
  const result = run(argv, process.cwd())
  write(1, mainStdout(result))
  if (result.stderr) write(2, result.stderr)
  return result.code
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
