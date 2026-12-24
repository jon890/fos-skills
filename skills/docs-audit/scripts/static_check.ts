#!/usr/bin/env node
// 결정적으로 판정되는 문서 위반만 검출한다.
//
// 사용법:
//   node "$SKILL_DIR/scripts/static_check.ts" [ADR_DIR] [DOC_SCOPE]
//
// `ADR_DIR` 은 옛 호출을 깨지 않으려고 받기만 하고 쓰지 않는다. 주면 표준 오류에 안내 한 줄을 낸다.
// 깨진 링크·앵커, ADR 색인과 번호 검사는 plan 스킬의 `scripts/adr-docs.ts` 가 맡는다.
// 이 인자를 없애는 때는 docs-check-ownership 의 DECISION5 가 정한다. 이 파일을 TypeScript 로 옮기는 major 는 그 때가 아니다.
// `DOC_SCOPE` 는 검사할 파일이나 디렉터리이고 기본값은 저장소 전체다.
// 검사 대상 저장소 루트에서 실행한다.
//
// 종료 코드:
//   0  위반 없음. 경고만 있으면 0 이고 경고 라인을 표준 출력으로 낸다
//   1  위반 있음. 위반 라인을 표준 출력으로 낸다
//   2  검사가 돌지 못함
//
// 경고 라인은 `: WARN ` 을 담는다. 종료 코드를 바꾸지 않는다.
// UTF-8 이 아닌 문서는 `<경로>: WARN NOT_UTF8` 줄을 낸다. 깨진 글자 때문에 놓친 위반이 있을 수 있으므로 그 문서는 통과로 보지 않는다.
//
// 검사 파일 수를 표준 오류로 낸다. 0 이면 통과가 아니라 종료 코드 2 다.

import { isUtf8 } from "node:buffer"
import { existsSync, readFileSync, statSync } from "node:fs"
import { isMain, spawnSync, splitLines, strip, SPACE, write } from "./text.ts"

// 여는 줄은 인용이나 목록 표시 뒤에도 올 수 있다. 닫는 줄은 여는 줄과 같은 글자로 그 길이 이상이고 뒤에 글이 없다(CommonMark).
//   그래서 ```` 블록 안의 ``` 와 ~~~ 블록 안의 ``` 는 블록을 닫지 않는다.
const FENCE_OPEN = new RegExp(`^((?:${SPACE}|>|[-*+]${SPACE}|\\d+[.)]${SPACE})*)(\`{3,}|~{3,})(.*)$`)
const FENCE_INNER = new RegExp(`^${SPACE}*(\`{3,}|~{3,})(.*)$`)
const QUOTED = new RegExp(`^${SPACE}*>`)
const QUOTE_MARKS = new RegExp(`^(?:${SPACE}|>)+`)
const HEADING = new RegExp(`^ {0,3}(#+)${SPACE}+(.*)$`)
// 모든 칸이 줄표인 줄만 구분선이다. `| -v | 값 |` 은 데이터 행이다
const TABLE_SEP = new RegExp(`^${SPACE}*\\|${SPACE}*:?-+:?${SPACE}*(?:\\|${SPACE}*:?-+:?${SPACE}*)*\\|?${SPACE}*$`)
const TABLE_ROW = new RegExp(`^${SPACE}*\\|`)
// 여러 줄 HTML 주석의 여는 줄
const COMMENT_OPEN = /^ {0,3}<!--(?!.*-->)/
const INDENTED = /^(?: {4}| {0,3}\t)/
// 빈 줄이 없어도 목록을 끝내는, 들여 쓰지 않은 제목과 구분선과 인용
const LIST_END = /^(?:#+\s|>|([-*_])(?:\s*\1){2,}\s*$)/
// 이어지는 내용을 네 칸 들여 쓰는 자리. 목록 항목과 각주 정의다
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)]|\[\^[^\]]+\]:)\s/
// 머리말의 `키:` 줄
const FRONTMATTER_KEY = /^[^\s#:][^:]*:(?:\s|$)/
// 표의 열을 세기 전에 역슬래시 이스케이프를 지운다.
//   `\|` 는 셀 안의 문자이지 열 구분자가 아니다. 지우지 않으면 그 셀이 둘로 세어져
//   열 수가 실제보다 많아진다. `| `x` | 안의 `\|` 를 센다 |` 와
//   `` `[Ship\|Show\|Ask]` `` 같은 줄이 이 오탐으로 걸린다.
//   `\\|` 는 역슬래시 다음의 진짜 구분자다. 이 정규식이 `\\` 를 먼저 먹어 `|` 가 남는다.
//
//   코드 스팬은 지우지 않는다. GFM 은 인라인을 해석하기 전에 파이프로 셀을 가르므로,
//   백틱 안의 파이프도 구분자로 동작한다. 그래서 GFM 은 코드 스팬 안에서도 이스케이프를
//   요구한다. 코드 스팬을 지우면 백틱 안의 맨 파이프가 만드는 진짜 어긋남을 놓친다.
const ESCAPE = /\\./g

// 문서가 계획서를 번호로 가리키는 자리를 찾는다.
//   plan 접두사 없는 숫자-종류-슬러그 이름은 plan: 필드나 tasks/ 경로에서만 찾는다.
//   계획서는 구현이 끝나면 제거되므로, 번호로 가리킨 자리는 그때 깨진 참조가 된다.
//   앞에 단어 문자가 붙은 것은 제외한다. `test_plan032_error_classify.py` 처럼
//   식별자의 일부인 것은 참조가 아니라 이름이고, 바꾸면 그 이름을 부르는 쪽도 함께 깨진다.
//   자리 표시자(`plan{N}`, `plan###`)에는 숫자가 없어 걸리지 않는다.
//   Python 의 \d 는 유니코드 숫자라 \p{Nd} 로 옮긴다.
const PLAN_REF = /(?<![A-Za-z0-9_])plan[-_]?\p{Nd}{2,}/gu
// 접두사 없는 이름은 목록·인용의 plan: 필드도 찾는다. ADR 파일 이름은 제외한다.
const PLAN_NAME = /(?<![A-Za-z0-9_.-])\p{Nd}{3,}-(?:feat|fix|refactor|docs|test|chore|perf|build|ci|style)-[A-Za-z0-9][A-Za-z0-9_-]*(?![A-Za-z0-9_.-])/gu
// 계획서 디렉터리 이름. 모노레포는 `fe-plan027-login` 처럼 하위 프로젝트 접두사를 붙인다.
const PLAN_DIR = /^(?:[A-Za-z0-9]+-)?plan[-_]?\p{Nd}{2,}(?:-.*)?$/u

// `docs/code-architecture.md` 의 책임 설명에 괄호로 늘어놓은 목록을 찾는다.
//   설정 항목과 기능 목록은 설정 파일 주석이나 ADR 이 소유한다. 이 문서에 다시 쓰면
//   항목을 더하는 사람이 앞줄의 형식을 따라 덧붙여, 같은 사실이 두 곳 이상에 생긴다.
//   판정 기준은 spec 의 `references/project-docs.md` 「여섯 문서」 가 소유한다.
//   쉼표로 셋 이상일 때만 잡는다. `(기본값 3, 최대 10)` 같은 둘짜리 부연은 목록이 아니다.
//   처음에는 경고로 낸다. 오탐률을 실측한 뒤 위반으로 올릴지 정한다.
const PAREN = /[(（]([^()（）]*)[)）]/g
const LIST_SEP = /[,，、]/
// 표의 셀 구분자. `\|` 는 셀 안의 문자다.
const CELL_SEP = /(?<!\\)\|/
// 트리를 그리는 코드 블록. 언어를 붙인 블록은 코드라 함수 호출의 인자 목록을 잡게 된다.
const TREE_FENCE_LANGS = new Set(["", "text", "txt", "plain", "plaintext", "tree"])

// git 을 돌려 표준 출력을 낸다. 실패하면 null 이다.
function git(...args: string[]): Buffer | null {
  const done = spawnSync("git", args, { maxBuffer: 256 * 1024 * 1024 })
  return done.status === 0 ? done.stdout : null
}

// 검사 대상 Markdown. 추적 파일과 미추적 신규 파일을 모두 본다.
//
// `git ls-files` 만 쓰면 방금 만든 문서를 통째로 건너뛴 채 0 줄을 내, 거짓 통과가 된다.
// docs-audit 를 부르는 시점이 대개 문서를 새로 쓴 직후라 그 파일이 가장 중요한 검사 대상이다.
//
// `-z` 로 받는 이유는 두 가지다. 공백이 든 경로가 쪼개지지 않고,
// 비ASCII 경로가 `"\354\235\264..."` 로 이스케이프되지 않는다.
// 이스케이프된 경로는 존재하지 않는 파일이 되어 한글 이름 문서가 통째로 빠진다.
export function mdFiles(scope: string): string[] {
  const out = git("ls-files", "-co", "-z", "--exclude-standard", "--", scope !== "." ? scope : "*.md")
  if (out === null) return []
  const names = out
    .toString("utf8")
    .split("\0")
    .filter((n) => n && n.endsWith(".md"))
  // 병합 충돌 중인 파일은 색인의 단계마다 한 번씩 나온다
  return [...new Set(names)]
}

// UTF-8 이 아니면 valid 가 false 다. 그래도 줄은 내어 깨지지 않은 자리의 위반을 계속 보게 한다
function readLines(path: string): { lines: string[]; valid: boolean } {
  const bytes = readFileSync(path)
  return { lines: splitLines(bytes.toString("utf8").replace(/^\uFEFF/, "")), valid: isUtf8(bytes) }
}

type Fences = {
  outside: [number, string][]
  // 코드 블록 안의 [줄번호, 줄, 여는 펜스의 언어]
  inside: [number, string, string][]
  // 짝이 맞지 않는 펜스의 글자와 줄 수
  broken: [string, number][]
}

// 줄을 코드 블록 안과 밖으로 가른다. 펜스 줄은 어느 쪽에도 넣지 않는다.
function scanFences(lines: string[]): Fences {
  const found: Fences = { outside: [], inside: [], broken: [] }
  const counts = new Map<string, number>()
  const count = (mark: string) => counts.set(mark[0], (counts.get(mark[0]) ?? 0) + 1)
  let open: { mark: string; lang: string; quoted: boolean } | null = null
  for (const [i, line] of lines.entries()) {
    // 인용 안의 블록은 인용이 끝나면 닫힌다
    if (open?.quoted && !QUOTED.test(line)) open = null
    if (open) {
      // 인용 밖에서 연 블록 안의 `> ``` ` 와 `- ``` ` 는 코드의 내용이다
      const [, mark = "", rest = ""] = FENCE_INNER.exec(open.quoted ? line.replace(QUOTE_MARKS, "") : line) ?? []
      // 블록 안에 같은 펜스가 더 있으면 닫는 줄을 빠뜨린 것일 수 있어 함께 센다
      if (mark.startsWith(open.mark) && !open.quoted) count(mark)
      if (mark.startsWith(open.mark) && !strip(rest)) open = null
      else found.inside.push([i + 1, line, open.lang])
      continue
    }
    const [, prefix, mark, info] = FENCE_OPEN.exec(line) ?? []
    // 백틱 블록의 언어 자리에는 백틱이 없다. 한 줄짜리 ```코드``` 는 블록이 아니다
    if (mark === undefined || (mark[0] === "`" && info.includes("`"))) {
      found.outside.push([i + 1, line])
      continue
    }
    open = { mark, lang: strip(info).toLowerCase(), quoted: prefix.includes(">") }
    if (!open.quoted) count(mark)
  }
  for (const [char, n] of counts) {
    if (n % 2 || (open && !open.quoted && open.mark[0] === char)) found.broken.push([char.repeat(3), n])
  }
  return found
}

// 맨 앞 frontmatter 가 끝나는 줄 번호. 없으면 0 이다. 바로 뒤가 비었거나 `키:` 줄이 없으면 구분선으로 시작한 본문이다
function frontmatterEnd(lines: string[]): number {
  if (strip(lines[0] ?? "") !== "---" || !strip(lines[1] ?? "")) return 0
  const end = lines.findIndex((line, i) => i > 0 && strip(line) === "---")
  return lines.slice(1, Math.max(end, 1)).some((line) => FRONTMATTER_KEY.test(line)) ? end + 1 : 0
}

// 이스케이프를 지운 표 행의 칸 수. 끝 파이프는 생략할 수 있다
function countCells(line: string): number {
  return strip(line.replace(ESCAPE, "")).replace(/^\|/, "").replace(/\|$/, "").split("|").length
}

// 렌더가 어긋나는 결정적 오류만 본다.
export function checkMarkdown(path: string, lines: string[]): string[] {
  const out: string[] = []
  let cols: number | null = null
  let separated = false
  let prevLevel = 0
  const { outside, broken } = scanFences(lines)
  const bodyStart = frontmatterEnd(lines)

  let inList = false
  let inCode = false
  let lastText = 0
  let lastLine = 0
  let commentEnd = 0
  for (const [index, [lineno, line]] of outside.entries()) {
    // 사이에 빠진 줄은 코드 블록이다. 블록은 표를 끝내고, 들여 쓰지 않은 블록은 목록도 끝낸다
    if (lineno !== lastLine + 1) {
      cols = null
      separated = false
      if (/^\S/.test(lines[lineno - 2])) inList = false
    }
    lastLine = lineno
    // 주석은 화면에 나오지 않는다. 닫지 않은 주석은 뒤의 위반을 숨기지 않게 주석으로 보지 않는다
    if (lineno > commentEnd && COMMENT_OPEN.test(line)) {
      commentEnd = outside.slice(index + 1).find(([, next]) => next.includes("-->"))?.[0] ?? 0
      // 들여 쓰지 않은 주석은 목록을 끝낸다
      if (commentEnd && /^\S/.test(line)) inList = false
    }
    if (lineno <= commentEnd) {
      cols = null
      separated = false
      continue
    }
    if (strip(line)) {
      const afterBlank = lineno !== lastText + 1
      if (LIST_END.test(line) || (afterBlank && /^\S/.test(line))) inList = false
      if (LIST_ITEM.test(line) && !LIST_END.test(line)) inList = true
      // 빈 줄 뒤에서 네 칸 들여 쓴 줄은 목록 안이 아니면 표가 아니라 코드다
      inCode = INDENTED.test(line) && !inList && (afterBlank || inCode)
      lastText = lineno
      if (inCode) continue
    }
    if (!separated && TABLE_SEP.test(line)) {
      separated = true
      continue // 구분선은 열 수 비교 대상이 아니지만 표를 끊지도 않는다
    }
    if (TABLE_ROW.test(line)) {
      const n = countCells(line)
      if (cols === null) cols = n
      // 목록 안이라도 구분선 없이 네 칸 들여 쓴 줄은 표가 아니라 코드다
      else if (n !== cols && (separated || !INDENTED.test(line))) out.push(`${path}:${lineno}: 표 열 수 불일치 (헤더 ${cols}칸, 이 행 ${n}칸)`)
      continue
    }
    cols = null
    separated = false
    if (lineno <= bodyStart) continue // YAML 주석은 제목이 아니다

    const m = HEADING.exec(line)
    if (m) {
      const level = m[1].length
      if (prevLevel && level > prevLevel + 1) out.push(`${path}:${lineno}: 헤딩 레벨 건너뜀 (h${prevLevel} → h${level})`)
      prevLevel = level
    }
  }

  for (const [mark, n] of broken) out.push(`${path}: 코드 펜스 짝이 안 맞음 (${mark} ${n}개)`)
  return out
}

// 기존 plan 접두사 규칙의 제외 범위다. 경로 조각이 PLAN_DIR 에 맞으면 검사하지 않는다.
// 접두사 없는 이름의 제외 범위는 별도로 tasks/ 아래 자기 폴더 이름에만 적용한다.
function inPlanDir(path: string): boolean {
  return path.split("/").some((part) => PLAN_DIR.test(part))
}

// 문서가 계획서를 번호로 가리키는가.
//
// 코드 스팬은 제외하지 않는다. 계획서 경로는 대개 백틱 안에 적혀,
// 제외하면 가장 흔한 형태를 놓친다. 코드 블록의 예시는 제외한다.
// tasks/ 아래라도 다른 계획서 이름과 기존 plan 번호는 계속 검사한다.
export function checkPlanRef(path: string, lines: string[]): string[] {
  if (inPlanDir(path)) return []
  const out: string[] = []
  const parents = path.split("/").slice(0, -1)
  const tasksIndex = parents.indexOf("tasks")
  const ownNames = tasksIndex < 0 ? [] : parents.slice(tasksIndex + 1)
  for (const [lineno, line] of scanFences(lines).outside) {
    const names = [...line.matchAll(PLAN_NAME)].filter((m) => {
      if (ownNames.includes(m[0])) return false
      const prefix = line.slice(0, m.index)
      return /^\s*(?:[-*>]\s*)?plan\s*:\s*/.test(line) || /(?:^|[^A-Za-z0-9_.-])tasks\/(?:[^\s`/]+\/)*$/.test(prefix)
    })
    for (const m of [...line.matchAll(PLAN_REF), ...names].sort((a, b) => a.index - b.index)) out.push(`${path}:${lineno}: PLAN_REF 계획서를 번호로 가리킨다 → ${m[0]}`)
  }
  return out
}

// 괄호 안에 쉼표로 셋 이상 늘어놓은 첫 괄호. 없으면 null 이다.
function listedItems(text: string): string | null {
  for (const m of text.matchAll(PAREN)) {
    if (m[1].split(LIST_SEP).filter((item) => strip(item)).length >= 3) return m[0]
  }
  return null
}

// plan 이 관리하는 `docs/code-architecture.md` 인가.
//
// 상위 디렉터리를 `docs` 로 한정한다. 모노레포의 `frontend/docs/` 도 여기 든다.
// 한정하지 않으면 그 규칙을 설명하는 예시 문서가 나쁜 예를 담고 있어 걸린다.
function isCodeArchitecture(path: string): boolean {
  const parts = path.split("/")
  return parts.at(-1) === "code-architecture.md" && (parts.at(-2) ?? "") === "docs"
}

// 책임 설명에 목록을 늘어놓았는가. 표는 첫 열을 뺀 칸을, 트리는 줄 전체를 본다.
export function checkListedItems(path: string, lines: string[]): string[] {
  if (!isCodeArchitecture(path)) return []
  const found: [number, string][] = []
  const { outside, inside } = scanFences(lines)
  for (const [lineno, line] of outside) {
    if (TABLE_ROW.test(line)) {
      const cells = strip(line).split(CELL_SEP).slice(1)
      const hit = listedItems(cells.slice(1).join("|"))
      if (hit) found.push([lineno, hit])
    }
  }
  for (const [lineno, line, lang] of inside) {
    if (TREE_FENCE_LANGS.has(lang)) {
      const hit = listedItems(line)
      if (hit) found.push([lineno, hit])
    }
  }
  found.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  return found.map(([lineno, hit]) => `${path}:${lineno}: WARN LISTED_ITEMS 책임 설명에 목록을 늘어놓았다 → ${hit}`)
}

export function main(argv: string[]): number {
  try {
    return run(argv)
  } catch (error) {
    // 잡지 않으면 node 가 1 로 끝나 위반으로 읽힌다
    write(2, `실행 오류: ${(error as Error).message}\n`)
    return 2
  }
}

function run(argv: string[]): number {
  // 남는 인자를 버리면 첫 범위만 보고 통과한다
  if (argv.length > 2) {
    write(2, `사용법 오류: 문서 범위는 하나만 받는다. 남은 인자: ${argv.slice(2).join(" ")}\n`)
    return 2
  }
  const adrDir = argv[0] ?? ""
  const scope = argv[1] ?? "."

  if (git("rev-parse", "--show-toplevel") === null) {
    write(2, "사용법 오류: Git 저장소 루트에서 실행해야 한다.\n")
    return 2
  }
  if (!existsSync(scope === "" ? "." : scope)) {
    write(2, `사용법 오류: 문서 범위를 찾을 수 없다: ${scope}\n`)
    return 2
  }

  const results: string[] = []
  const warnings: string[] = []
  if (adrDir) write(2, "안내: ADR 검사는 plan 의 adr-docs.ts 가 맡는다. ADR_DIR 인자는 쓰지 않는다.\n")

  let checked = 0
  for (const path of mdFiles(scope)) {
    if (!existsSync(path) || !statSync(path).isFile()) continue
    checked += 1
    const { lines, valid } = readLines(path)
    if (!valid) warnings.push(`${path}: WARN NOT_UTF8 UTF-8 이 아니어서 제대로 읽지 못했다. UTF-8 로 바꾼 뒤 다시 검사한다`)
    results.push(...checkMarkdown(path, lines), ...checkPlanRef(path, lines))
    warnings.push(...checkListedItems(path, lines))
  }

  write(2, `검사한 Markdown: ${checked}개 (scope: ${scope})\n`)
  if (checked === 0) {
    write(2, "검사 오류: 범위 안에서 Markdown 파일을 찾지 못했다.\n")
    return 2
  }

  const lines = [...results, ...warnings]
  if (lines.length) write(1, `${lines.join("\n")}\n`)
  return results.length ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
