#!/usr/bin/env node
// task 생성 직후 자동 검증.
//
// index 스키마, 변경 파일 상태, 같은 phase 의 테스트 실행 지시와
// 스킬 번들 cwd, 사람 의존 검증, 필수 절, BSD sed 를 검사한다.
// `remote-verification.md` 가 있으면 선행 조건과 시점 열의 값을 검사하고 명령 칸의 원격 접속 형태를 경고한다.
// 변경 파일 표의 glob 행은 종류 칸에 `신규/수정` 을 써서 신규와 수정이 섞인 묶음을 적을 수 있다. 구체 경로에는 쓰지 못한다.
// 옛 표기 `신규·수정` 도 같은 값으로 읽는다. 가운뎃점은 한국어 검사가 막아 새 계획에는 쓰지 않는다.
// 작업 항목이 호출 형태(`name()`)로 적은 함수를 수정 파일이 정의하면, 그 함수를 부르는 파일 중
// plan 의 변경 파일에 없는 것을 git grep 으로 찾아 경고한다.
// 수정 소스 파일을 import 하는 기존 테스트도 변경 파일 표에서 빠졌으면 경고한다.
// Python 테스트 파일 이름이 모듈 이름이 될 수 없으면 경로로 직접 실행하는지 본다.
// `bun test` 의 점 디렉터리 경로와 금지 문자열 검사가 같은 phase 의 테스트에 걸리는지도 본다.
// 같은 접두사와 번호를 다른 계획 디렉터리가 쓰면(`plan12-a` 와 `plan12-b`) 알린다.
// 검사하는 계획이 아직 커밋 전이면 위반이고, 이미 커밋된 계획끼리 겹치면 경고다.
// 새 겹침만 막고, 이미 진행 중인 계획의 폴더 이름을 바꾸게 하지 않는다.
// phase 안 Markdown 상대 링크는 phase 파일 위치 기준으로 풀어 없는 파일이면 위반이다.
// 변경 파일 표에 「신규」 로 적은 docs 가 커밋 전 파일이면(4단계에서 먼저 쓴 것) 위반 대신 경고다.
// 작업 트리와 로컬, 원격 브랜치의 tasks 디렉터리를 본다. 보고에서 phase 번호가 어느 계획인지 갈리지 않게 된다.
// index.json 의 pr_scope(한 문장)와 deferred(뒤로 미룬 일) 칸을 보고, phase 가 6개를 넘으면 plan 을 나누게 한다.
// 변경 파일이 40개를 넘으면 경고한다. 기준은 references/plan-size.md 가 소유한다.
// 레포 설정에 「PR 변경 파일 상한」 이 있으면 40개 대신 그 값과 비교하고, 「파일 길이 상한」 이 있으면
// 상한에 가까운 수정 파일을 경고한다. 값의 형식은 references/monorepo.md 의 「스크립트가 직접 읽는 값」 이 소유한다.
// 변경 파일 표로 PR 줄 수를 추정하고(신규 파일은 종류별 평균), 「PR 줄 수 상한」 이 있으면 운영 코드 추정이
// 상한의 80% 를 넘을 때 경고, 상한을 넘을 때 위반으로 낸다. 수정 파일 하나의 추정은 MODIFIED_FILE_CAP 을 넘지 않는다.
// 계수와 근거는 references/plan-size.md 가 소유한다.
// 「패키지 클래스 상한」 이 있으면 신규 파일을 더한 폴더별 클래스 파일 수가 상한을 넘을 때 경고한다.
// 오버레이에 「크기 검사 스크립트」 가 있으면 계획 폴더를 인자로 그 스크립트를 부른다. 표준 출력 한 줄이 경고 하나다.
// 구현 후 검사(--audit)에서는 부르지 않는다. 계약은 references/monorepo.md 의 「크기 검사 스크립트」 가 소유한다.
// `claude plugin test [dir]` 은 dir 아래의 `*.test.ts`, `*.test.tsx` 를 모두 실행하는 테스트 명령으로 본다.
// 코드 변경에 테스트 파일이나 검증 스크립트 작업이 없으면 위반이다. phase 에 `**테스트 예외**: <사유>` 줄이 있으면 경고로 낮춘다.
// 완료 표시는 요구하지 않는다. 계획의 수명은 references/plan-lifecycle.md 가 정한다.
// set -e 가 없는 검증 블록에서 마지막 줄이 정리 명령(rm, git clean, docker rm 등)이거나 반복문이 있으면 블록의 종료 코드가 앞 검증의 실패를 덮으므로 경고한다.
// 목록 보기, 컴파일만 하기, 미리 보기 옵션이 붙은 명령은 테스트 실행으로 세지 않는다. 옵션은 NO_RUN_OPTIONS 가 실행기별로 갖는다.
// jest, vitest, pytest 의 위치 인자와 `cd <dir> && npm run <스크립트> <경로>` 의 경로가 작업 항목의 테스트를 빼면 위반이다. 범위를 확실히 읽지 못하면 막지 않는다.
// 테스트의 실패를 `|| true`, `|| echo`, `; true` 로 덮은 줄은 괄호로 묶었어도 위반이다.
// 계획에 적힌 명령은 실행하지 않는다.
//
// 사용법:
//     node scripts/verify_task.ts PLAN
//     node scripts/verify_task.ts PLAN --audit
//     node scripts/verify_task.ts fe-plan27-login --tasks-dir tasks
//     node scripts/verify_task.ts --staged tasks/PLAN/phase-01.md
//     node scripts/verify_task.ts --staged PLAN/phase-01.md --tasks-dir docs/features/cancel/tasks
//
// 기본 검사는 구현 전 파일 상태를 대조한다. --audit 는 구현 후 문서 검사라
// 신규/수정/삭제 파일의 현재 존재 조건을 대조하지 않는다.
// --staged 는 git index 와 phase 변경 파일 목록을 대조한다. 값은 phase 파일의 절대경로 또는 저장소 루트 기준 상대경로이고,
// 그 경로에 파일이 없으면 --tasks-dir 기준 경로로 다시 찾는다. phase 번호만으로는 찾지 않는다.
// 같은 계획 폴더 바로 아래 index.json, phase-*.md, verification-plan.md, remote-verification.md 는 계획 메타데이터로 분리한다.
// 메타데이터만 staged 되어 있으면 구현 파일 누락을 검사하지 않는다. 구현 변경은 현재 index 만 대조한다.
// 테스트 범위, 실패 전파, 식별자와 스키마의 일치는 사람이 확인한다.
//
// cwd 는 타깃 레포 root 여야 한다. 계획서 디렉터리는 --tasks-dir 로 바꾼다 (기본값 tasks).
// 모노레포의 근거 문서는 `frontend/docs/flow.md` 처럼 하위 프로젝트의 docs 경로도 받는다.
// 경로는 이 스킬 번들 기준 상대경로다. 하네스가 알려주는 base 디렉터리에 붙여 쓴다.
//
// 옵션은 argparse 처럼 긴 옵션의 고유한 접두(--aud)와 `--옵션=값` 을 받는다. 모르는 옵션은 사용법 오류(2)다.
//
// 종료 코드
//     0  위반 없음 (경고는 별도 출력)
//     1  위반 발견 (내용은 stdout 으로 출력)
//     2  검사를 돌리지 못함 (인자 오류, 디렉터리 없음, JSON 파싱 실패)

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { posix } from "node:path"
import { capture, gitPath, isExpected, isMain, readTextFile, spawnSync, ValueError, withoutCommentLines, withoutComments, write } from "./io.ts"
import { type Spec, parseCli, UsageError } from "./kit/cli.ts"
import { run as checkFeature, PREREQUISITE_STARTS, VERIFICATION_TIMINGS } from "./check_feature.ts"
import * as overlayValues from "./overlay_values.ts"
import { type Estimate, type Kind as SizeKind, excludedByDefault, fileLines, lineLimitFinding, topFileContributors } from "./pr_size.ts"
import { resolveTargets, subprojects } from "./overlay_paths.ts"
import {
  fnmatchcase,
  PyRegExp,
  pyre,
  globRel,
  isAbsolutePath,
  lstripPy,
  pathName,
  pathParts,
  pathParent,
  pathStem,
  pathSuffix,
  pjoin,
  posixJoin,
  posixNormpath,
  pyPath,
  pyRepr,
  pyStrAny,
  shlexSplit,
  unquote,
  urlsplitPath,
} from "./pylike.ts"
import { pyInt, pyLen, pyReadText, pySplitLines, pyStrCompare, pyStrip, normalizeNewlines } from "./kit/py.ts"

// task 생성 시 phase 파일에 필요한 필수 절을 검사한다
const REQUIRED_SECTIONS = ["## 목표", "**범위 외**", "## 작업 항목", "## 검증"]

// 스키마에 없는 키. 실행 순서는 사용자 보고로 전달하고 task 파일에 넣지 않는다
const FORBIDDEN_KEYS = ["depends_on", "related_docs", "prerequisites"]

// plan 하나는 PR 하나로 끝나는 크기다. 기준은 references/plan-size.md 가 소유한다
export const MAX_PHASES = 6
export const MAX_CHANGED_FILES = 40
// 레포 설정이 파일 길이 상한을 주면, 수정할 파일이 상한의 이 비율 이상일 때 경고한다
const FILE_LENGTH_RATIO = 0.95
// 이 날짜 이후에 만든 plan 만 pr_scope, deferred 칸과 phase 수 상한을 위반으로 센다
const PR_SCOPE_FROM = "2026-10-25"
// 이 날짜 이후에 만든 plan 만 「PR 줄 수 상한」 초과를 위반으로 센다
const LINE_LIMIT_FROM = "2026-11-20"
const DEFERRED_KEYS = ["what", "why", "after"]

const PROFILES = new Set(["fast", "standard", "deep"])
const MODELS = new Set(["haiku", "sonnet", "opus"])

const VAGUE_SCOPE = pyre(/전체\s*(?:수정|변경|적용|교체|리팩토링|삭제)/g)
// 「전체 삭제 경로」 처럼 뒤에 명사가 이어지면 수식어라 범위 지시가 아니다.
// 바로 붙은 조사, 또는 떨어져 있어도 서술어로 이어지면 범위 지시로 본다. 목록에 없는 어미는 오탐으로 남는다
const VAGUE_SCOPE_TAIL = pyre(/^(?:(?:[을를은는이가도만과와에]|으로|로|에서|및)|\s*(?:하|한|할|해|합|되|된|될|시키|시켜))/)
const PLAN_NUMBER = /^(.*?)plan(\p{Nd}+)-/u
const HUMAN_CHECK = pyre(/수동\s*(?:검토|확인|검증)|눈으로\s*확인|직접\s*확인|육안/)
const BSD_SED = pyre(/sed\s.*\\b/)
// 모노레포는 하위 프로젝트마다 docs 를 둔다. 루트 기준 경로의 어느 조각이든 `docs` 면 근거 문서로 본다
const DOC_PATH = pyre(/`((?:[A-Za-z0-9_.-]+\/)*docs\/[^`\s]+)`/g)
const TEST_DIRS = new Set(["test", "tests", "__tests__"])
// `-spec.js` 는 테스트 이름이 아니다. `bottom-panel-spec.js` 같은 운영 코드의 이름이라 spec 은 `.spec.ts` 와 `_spec.rb` 처럼 `.` 나 `_` 로 이은 것만 본다
// 접두사는 Python 관례인 `test_` 만 본다. `test-times.ts` 같은 운영 코드가 있고, 테스트 폴더 안의 `test-app.py` 는 TEST_DIRS 와 RUNNABLE_NAME 이 잡는다
const TEST_NAME = /^test_|(?:Test|Tests)\.[^.]+$|[._-]test\.[^.]+$|[._]spec\.[^.]+$/
// 테스트 디렉터리 안에서만 테스트로 보는 이름이다. `UserSpec.java`, `AppIT.java` 같은 JVM 규칙과 `tests/test-app.py` 같은 하이픈 접두사다
const RUNNABLE_NAME = /^test-|(?:Spec|IT)\.[^.]+$/
const BUNDLE = /\$(?:SKILL_DIR|\{SKILL_DIR\})|~\/\.(?:claude|codex)\/skills|\$HOME\/\.(?:claude|codex)\/skills/
const CODE_SUFFIXES = new Set([".java", ".kt", ".groovy", ".scala", ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".go", ".rs", ".cs", ".rb", ".php", ".swift", ".sh", ".bash", ".c", ".cpp"])
const SHELL = new Set(["", "bash", "sh", "shell", "zsh"])
// 「다음 케이스」 처럼 phase 와 무관한 「다음」 은 미루기가 아니다. 다른 phase 나 plan 을 가리키는 구절만 본다
const DEFER_TEST = pyre(/(?=.*(?:테스트|회귀\s*검증))(?=.*(?:(?:다음|후속|이후)\s*(?:phase|단계|plan)|나중에?))(?=.*(?:작성|추가|미루|미룬|넘기|넘긴|진행|수행|다루|다룬|구현|보강|처리))/i)
const NOT_DEFERRED = pyre(/(?:미루|넘기)지\s*(?:않|말)/)
const HUMAN_ONLY = pyre(/(?:사람이|담당자가|사용자가)\s*(?:확인|검토|판정)|화면(?:에서|을)\s*(?:확인|검토)/)

export type Entry = [rel: string, action: string]
type Command = string[]

// 테스트 디렉터리 아래 파일, 또는 테스트 이름을 가진 코드 파일이다.
// `UserSpec.java` 같은 운영 코드와 `docs/specs/` 문서는 테스트가 아니다
export function isTest(rel: string): boolean {
  const parts = (rel.startsWith("./") ? rel.slice(2) : rel).split("/")
  const dirs = parts.slice(0, -1)
  if (dirs.some((p) => TEST_DIRS.has(p)) || TEST_DIRS.has(parts.at(-1)!)) return true
  const name = parts.at(-1)!
  if (!(CODE_SUFFIXES.has(pathSuffix(name)) || isGlob(name))) return false
  return TEST_NAME.test(name)
}

// 테스트 실행기가 직접 실행하는 테스트다. 테스트 디렉터리의 fixture, fake, helper, conftest 는 뺀다.
// 이름으로 판정하지 못하는 glob 과 테스트 디렉터리 자체는 실행 대상으로 둔다
export function runnableTest(rel: string): boolean {
  if (!isTest(rel)) return false
  const trimmed = (rel.startsWith("./") ? rel.slice(2) : rel).replace(/\/+$/, "")
  const parts = trimmed.split("/")
  if (parts.some((part, i) => ["fixture", "fixtures", "__fixtures__"].includes(part) && parts.slice(0, i).some((p) => TEST_DIRS.has(p)))) return false
  const name = parts.at(-1)!
  if (TEST_DIRS.has(name) || isGlob(name)) return true
  return CODE_SUFFIXES.has(pathSuffix(name)) && (TEST_NAME.test(name) || RUNNABLE_NAME.test(name))
}

type Fence = { n: number; line: string; kind: "open" | "code" | "close" | "text"; language: string }

// 줄 번호, 줄, 종류, 언어를 낸다. 종류는 open, code, close, text 다.
// 닫는 fence 는 여는 fence 와 같은 문자로 같은 길이 이상이어야 한다
export function fences(text: string): Fence[] {
  const out: Fence[] = []
  let fence: string | null = null
  let language = ""
  pySplitLines(text).forEach((line, index) => {
    const n = index + 1
    if (fence === null) {
      const marker = pyre(/^\s*(`{3,}|~{3,})\s*([\p{L}\p{N}_+-]*)/u).exec(line)
      if (marker) {
        fence = marker[1]
        language = marker[2].toLowerCase()
        out.push({ n, line, kind: "open", language })
      } else out.push({ n, line, kind: "text", language: "" })
      return
    }
    const marker = pyre(/^\s*(`{3,}|~{3,})\s*$/).exec(line)
    if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) {
      fence = null
      out.push({ n, line, kind: "close", language })
    } else out.push({ n, line, kind: "code", language })
  })
  return out
}

// 코드 블록 속 제목은 절 구분자로 쓰지 않는다
export function section(text: string, name: string): string {
  const lines: string[] = []
  let active = false
  for (const { line, kind } of fences(text)) {
    if (kind === "text" && line.startsWith("## ")) {
      if (active) break
      active = pyStrip(line) === `## ${name}`
      continue
    }
    if (active) lines.push(line)
  }
  return lines.join("\n")
}

export function codeBlocks(text: string): { start: number; language: string; body: string }[] {
  const out: { start: number; language: string; body: string }[] = []
  let lines: string[] = []
  let start = 0
  for (const { n, line, kind, language } of fences(text)) {
    if (kind === "open") {
      lines = []
      start = n
    } else if (kind === "code") lines.push(line)
    else if (kind === "close") out.push({ start, language, body: lines.join("\n") })
  }
  return out
}

// 신규와 수정이 섞인 glob 행의 종류다
export const MIXED = "신규/수정"

const TABLE_RULE = /^\s*\|[\s:|-]*-[\s:|-]*$/

function manifest(path: string, text: string, out: string[], warnings: string[]): Entry[] {
  let body = section(text, "변경 파일")
  if (!body && section(text, "Critical Files")) {
    body = section(text, "Critical Files")
    warnings.push(`${path} — Critical Files 는 읽기 호환이다. 새 계획은 변경 파일 절을 쓴다`)
  }
  if (!body) {
    out.push(`${path} — 변경 파일 절이 없다`)
    return []
  }
  const entries: Entry[] = []
  // 코드 블록 안의 표는 예시다
  const lines = fences(body)
  for (const [index, { line, kind }] of lines.entries()) {
    if (kind !== "text" || !lstripPy(line).startsWith("|") || TABLE_RULE.test(line) || TABLE_RULE.test(lines[index + 1]?.line ?? "")) continue
    if (!line.includes("`")) {
      out.push(`${path} — 변경 파일 행의 경로를 백틱으로 감싼다: ${line}`)
      continue
    }
    const stripped = pyStrip(line)
    let end = stripped.length
    let start = 0
    while (start < end && stripped[start] === "|") start++
    while (end > start && stripped[end - 1] === "|") end--
    const cells = stripped.slice(start, end).split("|")
    if (cells.length !== 2) {
      out.push(`${path} — 변경 파일 행은 파일과 변경 두 칸이어야 한다: ${line}`)
      continue
    }
    const files = [...cells[0].matchAll(/`([^`]+)`/g)].map((m) => m[1])
    const action = pyre(/^\s*(신규[·/]수정|신규|수정|삭제)(?:\s|$|\()/).exec(cells[1])
    if (files.length !== 1 || !action) {
      out.push(
        `${path} — 변경 파일 행의 경로 또는 변경 종류가 잘못됐다. 변경 칸은 신규, 수정, 삭제, 신규/수정(glob 행) 중 하나로 시작하고 설명은 \`수정 (설명)\` 처럼 괄호나 공백 뒤에 붙인다: ${line}`,
      )
      continue
    }
    const rel = files[0].startsWith("./") ? files[0].slice(2) : files[0]
    if (isAbsolutePath(rel) || pathParts(rel).includes("..") || rel.includes("$") || rel.startsWith("~")) {
      out.push(`${path} — 저장소 상대경로가 필요하다: ${rel}`)
      continue
    }
    // 옛 표기 `신규·수정` 은 `신규/수정` 으로 읽는다
    const change = action[1] === "신규·수정" ? MIXED : action[1]
    if (change === MIXED && !isGlob(rel)) {
      // 구체 경로는 신규인지 수정인지 미리 정할 수 있다. 섞인 묶음만 glob 행에 적는다
      out.push(`${path} — 신규/수정은 glob 행에만 쓴다. 구체 경로는 신규나 수정 가운데 하나로 적는다: ${rel}`)
    }
    if (entries.some(([existing]) => existing === rel)) out.push(`${path} — 변경 파일 중복: ${rel}`)
    entries.push([rel, change])
  }
  if (entries.length === 0) out.push(`${path} — 변경 파일 목록이 비었다`)
  return entries
}

// Next.js 동적 라우트 조각이다. `[id]`, `[...path]`, `[[...slug]]` 처럼 조각 전체가 대괄호다.
// 조각 전체를 문자 클래스로 쓰는 glob 은 한 글자 디렉터리만 맞아 계획서에 쓸 일이 없다
const DYNAMIC_SEGMENT = /^\[\[?(?:\.\.\.)?[^[\]/*?]+\]\]?$/

export const literalSegment = (part: string) => DYNAMIC_SEGMENT.test(part)

// 생략 경로 위반 뒤에 붙는 안내다. 파일이 많아 적기 힘들면 glob 으로 적는다
const OMIT_HINT = " (여러 파일은 glob 행으로 적고, 신규와 수정이 섞이면 종류 칸에 `신규/수정` 을 쓴다)"

// glob 행의 종류가 staged 변경 종류를 받는지 본다. `신규/수정` 은 신규와 수정을 받는다
const accepts = (kind: string, action: string) => kind === action || (kind === MIXED && (action === "신규" || action === "수정"))

// `src/.../App.java` 처럼 생략한 경로다. 동적 라우트 조각 안의 `...` 는 생략이 아니다
export const omitted = (rel: string) => rel.split("/").some((part) => (part.includes("...") || part.includes("…")) && !literalSegment(part))

// 동적 라우트 조각을 escape 해 glob 으로 넘긴다
const globPattern = (rel: string) =>
  rel
    .split("/")
    .map((part) => (literalSegment(part) ? part.replaceAll("[", "[[]") : part))
    .join("/")

// * 는 한 경로 조각, ** 는 0개 이상의 디렉터리를 나타낸다. 동적 라우트 조각은 문자 그대로 대조한다
export function matches(rel: string, pattern: string): boolean {
  const parts = rel.split("/")
  const patterns = globPattern(pattern).split("/")
  const match = (i: number, j: number): boolean => {
    if (j === patterns.length) return i === parts.length
    if (patterns[j] === "**") return match(i, j + 1) || (i < parts.length && match(i + 1, j))
    return i < parts.length && fnmatchcase(parts[i], patterns[j]) && match(i + 1, j + 1)
  }
  return match(0, 0)
}

const legacyManifest = (text: string) => !section(text, "변경 파일") && Boolean(section(text, "Critical Files"))

export const isGlob = (rel: string) => rel.split("/").some((part) => /[*?[]/.test(part) && !literalSegment(part))

// 4단계에서 먼저 쓴 docs 다. docs 아래이고 git 저장소에서 HEAD 에 아직 없는 파일이다
function uncommittedDocs(repo: string, rel: string): boolean {
  if (!(rel.startsWith("docs/") || rel.includes("/docs/"))) return false
  if (capture(["git", "-C", repo, "rev-parse", "--git-dir"]).code !== 0) return false
  return capture(["git", "-C", repo, "cat-file", "-e", `HEAD:${rel}`]).code !== 0
}

// 앞 phase 의 생성과 삭제를 적용한 파일 상태로 대조한다.
//
// 생략 경로는 커밋 전 staged 대조에서 막히므로 「변경 파일」 절에서는 생성 때 위반이다. Critical Files 는 읽기 호환이라 경고로 둔다.
// created 는 앞 phase 가 신규로 선언한 glob 이다. 뒤 phase 가 그 glob 과 겹치는 경로나 glob 을
// 수정하거나 삭제하면 존재로 본다. 앞 phase 가 삭제한 경로와 glob 은 virtual 에 false 로 남아 계속 위반이다
function checkFileState(path: string, entries: Entry[], repo: string, virtual: Map<string, boolean>, out: string[], warnings: string[], legacy = false, created: string[] = []): void {
  for (const [rel, action] of entries) {
    if (omitted(rel)) {
      if (legacy) warnings.push(`${path} — 생략 경로는 존재를 대조하지 않는다: ${rel}`)
      else out.push(`${path} — 변경 파일에는 생략하지 않은 경로가 필요하다: ${rel}${OMIT_HINT}`)
      continue
    }
    const glob = isGlob(rel)
    if (action === MIXED) {
      // 신규일 수도 수정일 수도 있어 존재 조건을 정할 수 없다. 뒤 phase 가 겹치는 경로를 존재로 보게 glob 만 기억한다
      if (glob) created.push(rel)
      continue
    }
    const candidates = new Set<string>(glob ? globRel(repo, globPattern(rel)) : [rel])
    for (const p of virtual.keys()) if (!isGlob(p) && matches(p, rel)) candidates.add(p)
    let exists = [...candidates].some((p) => (virtual.has(p) ? virtual.get(p)! : existsSync(`${repo}/${p}`)))
    const deleted = [...virtual].filter(([, alive]) => alive === false).map(([p]) => p)
    let coveredBy: string | undefined
    if (!exists && !deleted.some((p) => matches(rel, p))) {
      // glob 끼리는 한쪽 문자열을 경로로 보고 다른 쪽에 맞춰 포함 관계를 판정한다
      coveredBy = created.find((pattern) => matches(rel, pattern) || matches(pattern, rel))
      exists = coveredBy !== undefined
    }
    if (action === "신규" && glob) {
      warnings.push(`${path} — 신규 glob 은 구체 파일의 부재를 보장하지 못한다: ${rel}`)
      created.push(rel)
    } else if (action === "신규" && exists && uncommittedDocs(repo, rel)) {
      warnings.push(`${path} — 4단계에서 먼저 쓴 docs 로 보여 신규 존재를 허용한다: ${rel} (이미 쓴 docs 는 변경 파일 표에 넣지 않는다)`)
    } else if (action === "신규" && exists && coveredBy !== undefined) {
      out.push(`${path} — 앞 phase 의 glob ${coveredBy} 이 이미 덮는다: ${rel} (glob 을 좁히거나 수정으로 적는다)`)
    } else if (action === "신규" && exists) {
      out.push(`${path} — 신규 파일이 이미 존재한다: ${rel} (구현 후 검사는 --audit)`)
    } else if ((action === "수정" || action === "삭제") && !exists) {
      out.push(`${path} — ${action} 파일이 존재하지 않는다: ${rel} (선행 계획이 만들 파일이면 그 계획이 머지된 뒤 기준 브랜치로 rebase 해 다시 돌린다)`)
    }
    if (action === "삭제" && glob) {
      for (const candidate of candidates) virtual.set(candidate, false)
      virtual.set(rel, false)
    }
  }
  // 같은 phase 의 신규 선언으로 그 phase 의 수정 오류를 숨기지 않는다
  for (const [rel, action] of entries) if (!omitted(rel) && !isGlob(rel)) virtual.set(rel, action !== "삭제")
}

// 검증 명령을 그대로 실행하는 도구는 `--` 뒤의 명령을 검사한다.
const DEFAULT_WRAPPERS = [["*", "slot", "heavy"], ["*", "slot", "mem"], ["heavy-slot"], ["mem-gate"]]
// 이 프로그램에 적힌 명령은 실행되지 않으므로 기본 와일드카드로 읽지 않는다.
const NOT_WRAPPERS = new Set(["echo", "printf", "cat", "true", ":", "grep", "git"])

export function slotInner(command: Command, configured = process.env.PLAN_COMMAND_WRAPPERS ?? ""): Command | null {
  if (!command.length) return null
  const head = pathName(command[0])
  const extra = configured
    .split(",")
    .map((prefix) => prefix.trim())
    .filter(Boolean)
    .map((prefix) => prefix.split(/\s+/))
  const wrapper = [...DEFAULT_WRAPPERS, ...extra].find(
    (prefix) => prefix.length < command.length && prefix.every((word, index) => (word === "*" ? index !== 0 || !NOT_WRAPPERS.has(head) : word === (index === 0 ? head : command[index]))),
  )
  if (!wrapper) return null
  const dash = command.indexOf("--", wrapper.length)
  return dash < 0 || dash === command.length - 1 ? null : command.slice(dash + 1)
}

// 리다이렉션(`2>&1`, `> log`, `&> log`, `< in`)과 그 대상을 뺀 줄이다. 명령의 인자가 아니다.
// 따옴표 안의 글은 그대로 두고, here-doc(`<<`)과 프로세스 치환(`<(`, `>(`)은 건드리지 않는다
function withoutRedirects(line: string): string {
  let out = ""
  let i = 0
  // 따옴표나 역슬래시로 묶인 조각의 끝. 묶이지 않은 글자면 바로 다음이다
  const next = (at: number): number => {
    if (line[at] === "\\") return at + 2
    if (line[at] !== '"' && line[at] !== "'") return at + 1
    let end = at + 1
    while (end < line.length && line[end] !== line[at]) end += line[at] === '"' && line[end] === "\\" ? 2 : 1
    return end + 1
  }
  while (i < line.length) {
    const found = /^(?:&>>?|(?:>>|>\||>&|<&|<>|>|<)(?![<(]))[ \t]*(?=[^\s;&|()<>])/.exec(line.slice(i))
    // `<파일>` 처럼 채우지 않은 자리표시자는 리다이렉션이 아니다. 지우면 셸에서 실행되지 않는 명령이 통과한다
    const placeholder = /^<[^\s<>;&|()/][^\s<>;&|()]*>(?=[\s;&|)]|$)/.exec(line.slice(i))
    if (placeholder || !found || (line[i] === "<" && line[i - 1] === "<")) {
      const end = placeholder ? i + placeholder[0].length : next(i)
      out += line.slice(i, end)
      i = end
      continue
    }
    // 앞에 붙은 파일 번호(`2>`)는 낱말 처음에 있을 때만 리다이렉션의 일부다
    out = out.replace(/(^|[\s;&|()])[0-9]+$/, "$1")
    i += found[0].length
    while (i < line.length && !/[\s;&|()<>]/.test(line[i])) i = next(i)
    out += " "
  }
  return out
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z_0-9]*=/

// 줄 끝의 역슬래시로 이은 줄을 합친다. 셸은 주석 줄을 다음 줄과 잇지 않는다
function logicalLines(body: string): string[] {
  const joined = body.split("\n").reduce((text, line) => {
    const last = text.slice(text.lastIndexOf("\n") + 1)
    return last.endsWith("\\") && !/^\s*#/.test(last) ? `${text.slice(0, -1)} ${line}` : `${text}\n${line}`
  })
  return pySplitLines(joined)
}

// 프로그램 위치를 읽는다. 논리 줄 번호도 낸다. echo/grep 에 적힌 테스트 이름은 실행이 아니다
// group 은 명령이 든 괄호 묶음의 경로다. 묶음 안의 `cd` 는 묶음 밖의 작업 폴더를 바꾸지 않는다
export function shellCommands(text: string): { line: number; command: Command; group: string }[] {
  const out: { line: number; command: Command; group: string }[] = []
  for (const { start, language, body } of codeBlocks(text)) {
    if (!SHELL.has(language)) continue
    logicalLines(body).forEach((line, index) => {
      const offset = index + 1
      let tokens: string[]
      try {
        tokens = shlexSplit(withoutRedirects(line))
      } catch {
        return
      }
      let command: string[] = []
      const groups = [""]
      let opened = 0
      for (const token of [...tokens, ";"]) {
        if (token !== "" && [...token].every((c) => ";&|()".includes(c))) {
          if (command.length) {
            while (command.length && ASSIGNMENT.test(command[0])) command.shift()
            if (command[0] === "env") {
              command.shift()
              while (command.length && ASSIGNMENT.test(command[0])) command.shift()
            }
            if (command.length) out.push({ line: start + offset, command: slotInner(command) ?? command, group: groups.at(-1)! })
          }
          command = []
          for (const c of token) {
            if (c === "(") groups.push(`${groups.at(-1)}/${++opened}`)
            else if (c === ")" && groups.length > 1) groups.pop()
          }
        } else command.push(token)
      }
    })
  }
  return out
}

const commandsOf = (text: string): Command[] => shellCommands(text).map((c) => c.command)

// 실행기 앞에 붙어 뒤 명령을 그대로 실행하는 접두어다. 벗긴 뒤 판정한다
const WRAPPERS: string[][] = [["npx"], ["bunx"], ["uv", "run"], ["poetry", "run"], ["pipenv", "run"], ["bundle", "exec"], ["pnpm", "exec"], ["pnpm", "dlx"], ["yarn", "exec"], ["yarn", "dlx"]]
const WRAPPER_VALUE_OPTIONS = new Set(["--with", "--python", "--project", "--directory", "--package", "--from", "-p"])
// 패키지 관리자에서 값을 받는 옵션이다. 옵션을 건너뛰고 스크립트 이름을 찾는다
const VALUE_OPTIONS = new Map<string, Set<string>>([
  ["npm", new Set(["--prefix", "-w", "--workspace"])],
  ["pnpm", new Set(["--filter", "-F", "-C", "--dir"])],
  ["yarn", new Set(["--cwd"])],
  ["bun", new Set(["--cwd", "--filter"])],
])
const TEST_RUNNERS = new Set(["pytest", "pytest-3", "tox", "nox", "jest", "vitest", "mocha", "rspec", "phpunit", "ctest"])
// 테스트를 실행하지 않는다고 알려진 명령이다. 여기에도 실행기에도 없는 명령은 판정하지 못해 경고로 둔다
const NON_TEST = new Set([
  "echo",
  "printf",
  "cat",
  "ls",
  "cd",
  "pwd",
  "git",
  "grep",
  "rg",
  "egrep",
  "sed",
  "awk",
  "find",
  "jq",
  "curl",
  "wc",
  "head",
  "tail",
  "diff",
  "cmp",
  "mkdir",
  "rm",
  "cp",
  "mv",
  "touch",
  "export",
  "source",
  ".",
  "set",
  "sleep",
  "exit",
  "true",
  "false",
  ":",
  "test",
  "[",
  "ruff",
  "flake8",
  "pylint",
  "mypy",
  "black",
  "isort",
  "eslint",
  "prettier",
  "tsc",
  "shellcheck",
  "shfmt",
  "docker",
  "kubectl",
])
const KNOWN = new Set([...TEST_RUNNERS, ...VALUE_OPTIONS.keys(), "python", "python3", "gradlew", "gradle", "mvn", "mvnw", "go", "cargo", "deno", "dotnet", "make", "gmake", "bash", "sh"])
// node 에서 값을 따로 받는 옵션이다. `--test` 가 스크립트 이름보다 앞에 있는지 볼 때 건너뛴다
const NODE_VALUE_OPTIONS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C"])

// `node [옵션] <스크립트> [인자...]` 의 스크립트 경로다. 없으면 null 이다
function nodeScript(args: string[]): string | null {
  let skip = false
  for (const arg of args) {
    if (skip) skip = false
    else if (NODE_VALUE_OPTIONS.has(arg)) skip = true
    else if (!arg.startsWith("-")) return arg
  }
  return null
}

// `node [옵션] --test [파일...]` 이다. 스크립트 이름 뒤의 `--test` 는 스크립트 인자다
function nodeTest(args: string[]): boolean {
  let skip = false
  for (const arg of args) {
    if (skip) skip = false
    else if (arg === "--test") return true
    else if (NODE_VALUE_OPTIONS.has(arg)) skip = true
    else if (!arg.startsWith("-")) return false
  }
  return false
}

export function unwrap(commandIn: Command): Command {
  const command = [...commandIn]
  for (const prefix of WRAPPERS) {
    const head = command.slice(0, prefix.length).map((t, i) => (i === 0 ? pathName(t) : t))
    if (head.length === prefix.length && head.every((t, i) => t === prefix[i])) {
      command.splice(0, prefix.length)
      while (command.length && command[0].startsWith("-")) {
        const option = command.shift()!
        if (WRAPPER_VALUE_OPTIONS.has(option) && command.length) command.shift()
      }
      return unwrap(command)
    }
  }
  return command
}

// 패키지 관리자의 옵션을 건너뛴 나머지 인자를 낸다
export function positional(program: string, args: string[]): string[] {
  let rest: string[] = []
  let skip = false
  for (const arg of args) {
    if (skip) skip = false
    else if (VALUE_OPTIONS.get(program)?.has(arg)) skip = true
    else if (!arg.startsWith("-") || rest.length) rest.push(arg)
  }
  if (program === "yarn" && rest[0] === "workspace") rest = rest.slice(2)
  return rest
}

// npm 스크립트 본문이 다른 스크립트를 부를 때 따라가는 깊이다
const SCRIPT_DEPTH = 3

// `<cwd>/package.json` 의 `scripts.<script>` 본문이 실행하는 명령이다. 파일이나 이름이 없으면 빈 목록이다.
// 구현 전 계획이라도 package.json 은 이미 있는 파일이라 읽는다
function packageScript(script: string, repo: string, cwd: string): Command[] {
  let body: unknown
  try {
    const data = JSON.parse(pyReadText(cwd ? `${repo}/${cwd}/package.json` : `${repo}/package.json`)) as unknown
    const scripts = (data as { scripts?: Record<string, unknown> }).scripts
    body = (scripts as Record<string, unknown>)[script]
  } catch {
    return []
  }
  return typeof body === "string" ? commandsOf(`\`\`\`bash\n${body}\n\`\`\``) : []
}

// 본문에 테스트 명령이 하나라도 있는지 본다
function packageScriptIsTest(script: string, entries: Entry[], repo: string, cwd: string, depth: number): boolean {
  return depth < SCRIPT_DEPTH && packageScript(script, repo, cwd).some((inner) => classify(inner, entries, repo, cwd, depth + 1) === "test")
}

// `npm run e2e <인자>` 가 실제로 부르는 명령이다. 인자는 본문의 마지막 명령에 붙는다.
// 넘긴 인자가 없거나, 다른 폴더의 스크립트이거나, 본문이 폴더를 옮기면 null 이다
function scriptCall(commandIn: Command, repo: string, cwd: string, depth = 0): Command | null {
  const command = unwrap(commandIn)
  const program = command.length ? pathName(command[0]) : ""
  if (depth >= SCRIPT_DEPTH || !VALUE_OPTIONS.has(program)) return null
  let words = command.slice(1)
  const quiet = (arg: string) => arg === "-s" || arg === "--silent"
  while (words.length && quiet(words[0])) words = words.slice(1)
  const explicitRun = words[0] === "run" || words[0] === "run-script"
  if (explicitRun) words = words.slice(1)
  while (words.length && quiet(words[0])) words = words.slice(1)
  // npm 은 `run` 이 없으면 `test` 만 스크립트이고, `bun test` 는 bun 의 실행기다
  if (!words.length || words[0].startsWith("-") || (!explicitRun && (program === "bun" || (program === "npm" && words[0] !== "test")))) return null
  let extra = words.slice(1)
  const dash = extra.indexOf("--")
  if (program === "npm") {
    // npm 은 `--` 앞의 옵션을 스크립트에 넘기지 않고 자기가 읽는다
    const own = (dash < 0 ? extra : extra.slice(0, dash)).filter((arg) => !quiet(arg))
    if (own.some((arg) => arg.startsWith("-"))) return null
    extra = [...own, ...(dash < 0 ? [] : extra.slice(dash + 1))]
  } else if (dash >= 0) extra.splice(dash, 1)
  const body = packageScript(words[0], repo, cwd)
  if (!extra.length || !body.length || body.some((inner) => inner[0] === "cd")) return null
  return [...body.at(-1)!, ...extra]
}

export type Kind = "test" | "other" | "unknown"

// `-x` 로 뺀 작업을 덜어 내도 실행할 테스트 작업이 남는지 본다. build 는 check 를, check 는 test 를 부른다.
// 경로 없이 적은 `-x test` 는 모든 모듈에서 뺀 것이고, `-x :api:test` 는 api 모듈에서만 뺀 것이다
function gradleRunsTests(args: string[], entries: Entry[], cwd: string): boolean {
  if (args.includes("-m")) return false
  const requested: string[] = []
  const excluded: string[] = []
  args.forEach((arg, i) => {
    if (arg.startsWith("--exclude-task=")) excluded.push(arg.slice(arg.indexOf("=") + 1))
    else (["-x", "--exclude-task"].includes(args[i - 1]) ? excluded : requested).push(arg)
  })
  const name = (task: string) => task.split(":").at(-1)!
  // 경로 없이 적은 작업은 null, 루트 프로젝트는 빈 문자열이다
  const module = (task: string) => (task.includes(":") ? task.split(":").slice(0, -1).filter(Boolean).join("/") : null)
  const dropped = excluded.filter((task) => ["test", "check"].includes(name(task)))
  if (dropped.some((task) => module(task) === null)) return false
  // 뺀 작업이 그 모듈에서 task 가 부르는 테스트를 없애는지 본다. `:web:test -x :web:check` 는 test 를 그대로 실행한다
  const removes = (task: string, other: string) => (module(task) === null || module(task) === module(other)) && (name(task) !== "test" || name(other) === "test")
  const runs = requested.filter((task) => ["test", "check", "build"].includes(name(task)) && (module(task) === null || !dropped.some((other) => removes(task, other))))
  if (!runs.length || !dropped.length) return runs.length > 0
  // 고치는 테스트가 모두 뺀 모듈에 있으면 그 테스트는 실행되지 않는다. 루트 프로젝트의 테스트는 `src` 아래에 있다
  const project = args.findIndex((arg) => arg === "-p" || arg === "--project-dir")
  const base = posixJoin(cwd, args.find((arg) => arg.startsWith("--project-dir="))?.slice("--project-dir=".length) ?? (project < 0 ? "" : (args[project + 1] ?? "")))
  const covers = (task: string, rel: string) => module(task) === null || rel.startsWith(`${posixNormpath(posixJoin(base, module(task) || "src"))}/`)
  const lost = (rel: string) => dropped.some((other) => covers(other, rel) && !runs.some((task) => covers(task, rel) && !removes(task, other)))
  const tests = entries.filter(([rel, action]) => action !== "삭제" && isTest(rel)).map(([rel]) => rel)
  return !tests.length || !tests.every(lost)
}

const repoRelativePath = (file: string, cwd: string) => (file.startsWith("/") ? file : posixNormpath(posixJoin(cwd, file)))

// 실행기마다 테스트를 돌리지 않는 옵션이다. 그 실행기의 문서에 있는 목록 보기, 컴파일만 하기, 미리 보기만 둔다.
// 같은 글자가 실행기마다 다른 뜻이라(`pytest -n 4`, `make -n`) 실행기별로 나눈다. `--` 뒤는 그 옵션이 아니다
const NO_RUN_OPTIONS = new Map<string, RegExp>([
  ["playwright", /^--list$/],
  ["pytest", /^(?:--co|--setup-plan|--fixtures|--fixtures-per-test|--markers)$/],
  ["tox", /^(?:-l|--listenvs|-a|--listenvs-all)$/],
  ["nox", /^(?:-l|--list|--list-sessions)$/],
  ["mocha", /^--list-(?:files|reporters|interfaces)$/],
  ["phpunit", /^--list-(?:tests|tests-xml|suites|groups|test-files|test-ids)$/],
  ["ctest", /^(?:-N|--show-only(?:=.*)?|--print-labels)$/],
  ["go", /^--?(?:list(?:=.*)?|c|n)$/],
  ["cargo", /^--no-run$/],
  ["deno", /^--no-run$/],
  ["dotnet", /^(?:-t|--list-tests)$/],
  // 묶어 쓴 `-kn` 도 받는다. 값을 받는 글자(`-fname`) 뒤의 n 은 값이다
  ["make", /^(?:-[bBdeikpqrRsStvwL]*n[A-Za-z]*|--just-print|--recon)$/],
])
// 하위 명령으로 목록만 보는 실행기다
const LIST_SUBCOMMANDS = new Map<string, string[]>([
  ["vitest", ["list"]],
  ["tox", ["list", "l"]],
])

// `python -m pytest` 와 `pnpm jest` 처럼 다른 프로그램을 거쳐 부른 실행기의 이름과 인자다. 거치지 않았으면 그대로다
function runnerCall(command: Command): Command {
  if (command.length === 0) return command
  let [program, ...args] = [pathName(command[0]), ...command.slice(1)]
  if ((program === "python" || program === "python3") && args[0] === "-m" && args.length > 1) [program, ...args] = args.slice(1)
  else if (VALUE_OPTIONS.has(program)) {
    let rest = positional(program, args)
    if (rest[0] === "run" || rest[0] === "run-script" || (program === "npm" && rest[0] === "exec")) rest = rest.slice(1)
    if (TEST_RUNNERS.has(rest[0]) || rest[0] === "playwright") [program, ...args] = rest
  }
  if (program === "pytest-3") program = "pytest"
  if (program === "gmake") program = "make"
  return [program, ...args]
}

// 테스트를 돌리지 않는 옵션이 있는지 본다. 등록 실행기보다 먼저 본다. 도움말과 dry-run 은 테스트를 실행하지 않는다.
// `npm run e2e -- --list` 는 스크립트가 부르는 실행기의 옵션으로 본다
function skipsExecution(command: Command, repo: string, cwd = "", depth = 0): boolean {
  if (
    command
      .slice(1)
      .some(
        (a) =>
          ["--skipTests", "-DskipTests", "-Dmaven.test.skip=true", "--collect-only", "--help", "--dry-run", "--listTests"].includes(a) || (a.startsWith("-DskipTests=") && a !== "-DskipTests=false"),
      )
  )
    return true
  const [program, ...args] = runnerCall(command)
  if (LIST_SUBCOMMANDS.get(program)?.includes(args[0])) return true
  const end = args.findIndex((arg) => arg === "--" || (program === "go" && /^--?args$/.test(arg)))
  const own = end < 0 ? args : args.slice(0, end)
  if (own.some((arg) => NO_RUN_OPTIONS.get(program)?.test(arg))) return true
  // cargo 는 `--` 뒤를 테스트 프로그램에 넘긴다
  if (program === "cargo" && end >= 0 && args.slice(end).includes("--list")) return true
  const inner = scriptCall(command, repo, cwd, depth)
  return inner !== null && skipsExecution(unwrap(inner), repo, cwd, depth + 1)
}

// 접두가 이 검사가 이미 아는 실행기인지 본다. 맞으면 등록 실행기의 인자 규칙 대신 그 실행기의 규칙을 쓴다
function builtinRunner(command: Command): boolean {
  if (command.length === 0) return false
  const program = pathName(command[0])
  const args = command.slice(1)
  if (TEST_RUNNERS.has(program)) return true
  if ((program === "python" || program === "python3") && args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest")) return true
  if (program === "playwright") return args[0] === "test"
  if (program === "gradlew" || program === "gradle") return args.some((a) => ["test", "check", "build"].includes(a.split(":").at(-1)!))
  if (program === "mvn" || program === "mvnw") return args.some((a) => ["test", "verify", "package", "install"].includes(a))
  if (VALUE_OPTIONS.has(program)) {
    let rest = positional(program, args)
    const explicitRun = rest[0] === "run" || rest[0] === "run-script"
    if (explicitRun) rest = rest.slice(1)
    else if (program === "npm" && rest[0] === "exec") rest = rest.slice(1)
    return rest.length > 0 && (rest[0] === "test" || rest[0].startsWith("test:") || rest[0] === "jest" || rest[0] === "vitest" || (rest[0] === "playwright" && rest[1] === "test"))
  }
  if (program === "node" && (nodeTest(args) || repoTestRunnerArgs(command) !== null)) return true
  if (["go", "cargo", "deno", "dotnet"].includes(program)) return args[0] === "test"
  if (program === "claude") return command[1] === "plugin" && command[2] === "test"
  if (program === "make" || program === "gmake") return args.some((a) => a === "test" || a === "check")
  if (program === "bun") return positional("bun", args)[0] === "test"
  return false
}

// test, other, unknown 중 하나를 낸다. unknown 은 판정하지 못한 실행기다.
//
// cwd 는 같은 줄의 `cd <dir>` 가 가리키는 저장소 루트 기준 경로다. 스크립트 경로를 그 기준으로 풀어 파일 존재를 본다.
// npm 스크립트 이름이 test 로 보이지 않으면 cwd 의 package.json 본문을 읽어 한 번 더 판정한다. depth 는 그때 따라간 단계다.
// 실행을 생략하는 옵션은 등록 실행기보다 먼저 본다. 등록 접두가 기본 실행기면 그 실행기의 인자 판정을 쓴다
export function classify(commandIn: Command, entries: Entry[], repo: string, cwd = "", depth = 0): Kind {
  const command = unwrap(commandIn)
  if (command.length === 0) return "other"
  if (command[0] === "!") {
    // 부정해도 lint 나 grep 은 테스트가 아니다. 테스트를 부정한 명령은 실패를 기대하므로 테스트 실행으로 세지 않는다
    const inner = classify(command.slice(1), entries, repo, cwd, depth)
    return inner === "test" ? "unknown" : inner
  }
  // `.` 은 경로 조각이 아니라 셸 파일을 읽는 명령이다. pathName 은 빈 이름을 낸다
  const program = command[0] === "." ? "." : pathName(command[0])
  const args = command.slice(1)
  if (skipsExecution(command, repo, cwd, depth)) return "other"
  const registered = repoRunner(command, entries, repo)
  // 저장소가 등록한 접두가 기본 실행기면 아래 기본 판정으로 내려간다. node --test 의 디렉터리 인자 규칙이 남는다
  if (registered && !builtinRunner(registered.prefix)) return "test"
  let found: boolean | null = null
  if (TEST_RUNNERS.has(program)) found = true
  else if ((program === "python" || program === "python3") && args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest")) found = true
  else if (program === "playwright") found = args[0] === "test"
  else if (program === "gradlew" || program === "gradle") found = gradleRunsTests(args, entries, cwd)
  else if (program === "mvn" || program === "mvnw") found = args.some((a) => ["test", "verify", "package", "install"].includes(a))
  else if (VALUE_OPTIONS.has(program)) {
    let rest = positional(program, args)
    const explicitRun = rest[0] === "run" || rest[0] === "run-script"
    if (explicitRun) rest = rest.slice(1)
    else if (program === "npm" && rest[0] === "exec") rest = rest.slice(1)
    // `pnpm jest <파일>` 처럼 패키지 관리자가 테스트 실행기 bin 을 바로 부르는 형태다
    found = rest.length > 0 && (rest[0] === "test" || rest[0].startsWith("test:") || rest[0] === "jest" || rest[0] === "vitest" || (rest[0] === "playwright" && rest[1] === "test"))
    // npm 과 bun 은 `run` 이 있어야 사용자 스크립트다. `npm install` 같은 하위 명령을 스크립트로 읽지 않는다
    if (!found && rest.length > 0 && (explicitRun || program === "pnpm" || program === "yarn")) found = packageScriptIsTest(rest[0], entries, repo, cwd, depth)
  } else if (program === "node" && nodeTest(args)) found = true
  else if (["go", "cargo", "deno", "dotnet"].includes(program)) found = args.length > 0 && args[0] === "test"
  else if (program === "claude") found = pluginTestDir(command) !== null
  else if (program === "make" || program === "gmake") found = args.some((a) => a === "test" || a === "check")
  if (found !== null) return found ? "test" : "other"
  let script = command[0]
  if (["bash", "sh", "python", "python3"].includes(program)) {
    if (args.length === 0 || args[0].startsWith("-")) return "other"
    script = args[0]
  } else if (program === "node") {
    // node <스크립트> 도 bash·python 처럼 스크립트 경로로 판정한다. 경로가 없으면 판정하지 못한 명령이다
    script = nodeScript(args) ?? script
  } else if (NON_TEST.has(program)) return "other"
  if (script.startsWith("./")) script = script.slice(2)
  const rooted = repoRelativePath(script, cwd)
  const pythonTest = (program === "python" || program === "python3") && rooted.endsWith(".py") && runnableTest(rooted)
  const inRepo = !/^(?:\/|\.\.(?:\/|$))/.test(rooted) && (isFile(`${repo}/${rooted}`) || entries.some(([rel, action]) => matches(rooted, rel) && action !== "삭제"))
  const checks = (path: string) => isTest(path) || /(?:^|\/)(?:check|verify|test)[_.-]/.test(path) || isRepoTestRunner(path)
  // `cd scripts && bash check-a.sh` 는 옮긴 폴더를 반영한 경로로 본다. 경로 없이 이름만 적은 명령은 PATH 에서 찾는 프로그램이다.
  // 테스트 폴더의 준비 스크립트(`cd tests && bash setup.sh`)를 테스트로 세지 않게 파일 이름도 검사 이름이어야 한다
  const byPath = script !== command[0] || command[0].includes("/")
  const byName = checks(pathName(rooted)) || isRepoTestRunner(rooted)
  if (byPath && inRepo && byName && ["scripts/", "tests/", "test/"].some((p) => rooted.startsWith(p))) return "test"
  if (!pythonTest && !["scripts/", "tests/", "test/"].some((p) => script.startsWith(p))) return KNOWN.has(program) || script.includes("/") ? "other" : "unknown"
  return (pythonTest || checks(script)) && inRepo ? "test" : "other"
}

// 저장소 테스트 실행기다. 인자로 준 파일·폴더가 실행 범위다
const REPO_TEST_RUNNER = /(?:^|\/)scripts\/run-tests\.(?:ts|js|mjs|cjs)$/
const isRepoTestRunner = (script: string) => REPO_TEST_RUNNER.test(script)

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export const testCommand = (command: Command, entries: Entry[], repo: string, cwd = "") => classify(command, entries, repo, cwd) === "test"

// plan 오버레이에 선언한 저장소 실행기다. 접두 뒤 인자는 실행 범위(생략하면 전체)다.
// prefix 가 기본 실행기면 호출하는 쪽이 그 실행기의 인자 규칙을 쓴다
function repoRunner(command: Command, entries: Entry[], repo: string): { prefix: string[]; args: string[] } | null {
  for (const [rel] of entries) {
    const [value] = overlayValues.lookup(repo, ["plan"], "테스트 실행기", overlayValues.targets(repo, [rel])[0])
    if (!value) continue
    for (const prefixText of overlayValues.codes(value)) {
      let prefix: string[]
      try {
        prefix = shlexSplit(prefixText)
      } catch {
        continue
      }
      prefix = slotInner(prefix) ?? prefix
      if (prefix.length && command.length >= prefix.length && prefix.every((arg, i) => command[i] === arg)) {
        return { prefix, args: command.slice(prefix.length) }
      }
    }
  }
  return null
}

// 디렉터리 인자를 하위 테스트 전체로 받는 실행기다. jest 와 vitest 의 위치 인자는 경로 패턴이라 디렉터리 아래를
// 모두 실행하고, pytest 는 디렉터리를 재귀로 모은다. 패키지 관리자의 `test` 스크립트는 jest 나 vitest 를 부른다고 본다.
// bun test 의 위치 인자는 경로 필터라 디렉터리 이름을 주면 그 아래 테스트를 모두 실행한다. 점 디렉터리는 checkBunDotPaths 가 따로 본다.
// mocha 는 `--recursive` 가 있어야 해서, 확인하지 못한 실행기와 함께 뺀다
const DIRECTORY_RUNNERS = new Set(["jest", "vitest", "pytest", "pytest-3", "bun", "playwright"])
const DIRECTORY_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn"])
// 패키지 스크립트로 실행하는 Jest/Vitest 의 값 옵션이다. 값은 테스트 디렉터리가 아니다
const PACKAGE_TEST_VALUE_OPTIONS = new Set([
  "-t",
  "--testNamePattern",
  "--test-name-pattern",
  "--testPathPattern",
  "--testPathPatterns",
  "--coverageDirectory",
  "--coverage-dir",
  "--coverage.reportsDirectory",
  "--outputFile",
  "--output-file",
  "--reporter",
  "--reporters",
  "--maxWorkers",
  "-w",
  "--config",
  "-c",
  "--testTimeout",
  "--test-timeout",
  "--project",
])

// `claude plugin test [dir]` 은 dir(기본은 cwd) 아래의 `*.test.ts` 와 `*.test.tsx` 를 모두 실행한다. 파일 하나를 지정할 수 없다
const PLUGIN_TEST_SUFFIXES = [".test.ts", ".test.tsx"]

// `claude plugin test [dir]` 의 dir 이다. 그 명령이 아니면 null 이다
export function pluginTestDir(commandIn: Command): string | null {
  const command = unwrap(commandIn)
  if (command.length === 0 || pathName(command[0]) !== "claude" || command[1] !== "plugin" || command[2] !== "test") return null
  const rest = command.slice(3).filter((arg) => !arg.startsWith("-"))
  return rest.length ? rest[0] : "."
}

export function recursiveDirectoryRunner(commandIn: Command, entries: Entry[] = [], repo = process.cwd()): boolean {
  const command = unwrap(commandIn)
  if (command.length === 0) return false
  const program = pathName(command[0])
  const args = command.slice(1)
  if (skipsExecution(command, repo)) return false
  if (program === "bun") return ["test", "run"].includes(positional("bun", args)[0])
  if (repoTestRunnerArgs(command) !== null) return true
  const registered = repoRunner(command, entries, repo)
  // 등록 접두가 기본 실행기면 그 실행기가 디렉터리를 재귀로 실행할 때만 참이다. node --test 는 아니다
  if (registered && !builtinRunner(registered.prefix)) return true
  return DIRECTORY_RUNNERS.has(program) || DIRECTORY_PACKAGE_MANAGERS.has(program) || ((program === "python" || program === "python3") && args[0] === "-m" && args[1] === "pytest")
}

// bun test 에서 값을 따로 받는 옵션이다. 값은 테스트 경로 인자가 아니다
const BUN_TEST_VALUE_OPTIONS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--preload",
  "-r",
  "--reporter",
  "--reporter-outfile",
  "--coverage-dir",
  "--coverage-reporter",
  "--seed",
  "--max-concurrency",
])
// git grep 에서 값을 따로 받는 옵션이다. 패턴과 경로를 찾을 때 건너뛴다
const GIT_GREP_VALUE_OPTIONS = new Set(["-e", "-f", "-A", "-B", "-C", "-m", "--max-count", "--max-depth", "--threads", "--open-files-in-pager", "-O"])

// `bun run <스크립트>` 는 다른 패키지 관리자처럼 스크립트를 부른다. `bun test` 는 bun 의 테스트 실행기다
const bunRun = (command: Command) => pathName(command[0]) === "bun" && positional("bun", command.slice(1))[0] === "run"

// 디렉터리일 수 있는 인자를 낸다. `bun test src/profile` 의 `profile` 처럼 이름이 테스트처럼 보이지 않아도 경로 필터다
export function directoryArgs(commandIn: Command, entries: Entry[] = [], repo = process.cwd()): string[] {
  const command = unwrap(commandIn)
  if (command.length && (DIRECTORY_PACKAGE_MANAGERS.has(pathName(command[0])) || bunRun(command))) {
    const program = pathName(command[0])
    let args = positional(program, command.slice(1))
    if (args[0] === "run" || args[0] === "run-script" || (program === "npm" && args[0] === "exec")) args = args.slice(1)
    const rest: string[] = []
    let skip = false
    // `pnpm playwright test <경로>` 의 `test` 와 `pnpm vitest run <경로>` 의 `run` 은 하위 명령이라 경로 필터가 아니다
    for (const arg of (args[0] === "playwright" && args[1] === "test") || (args[0] === "vitest" && args[1] === "run") ? args.slice(2) : args.slice(1)) {
      if (skip) skip = false
      else if (PACKAGE_TEST_VALUE_OPTIONS.has(arg) || (program === "bun" && BUN_TEST_VALUE_OPTIONS.has(arg))) skip = true
      else if (!arg.startsWith("-")) rest.push(arg)
    }
    return rest
  }
  if (command.length && pathName(command[0]) === "bun") {
    const rest: string[] = []
    let skip = false
    for (const arg of positional("bun", command.slice(1)).slice(1)) {
      if (skip) skip = false
      else if (BUN_TEST_VALUE_OPTIONS.has(arg)) skip = true
      else if (!arg.startsWith("-")) rest.push(arg)
    }
    return rest
  }
  const runnerArgs = repoTestRunnerArgs(command)
  if (runnerArgs !== null) return runnerArgs
  const configuredRunner = repoRunner(command, entries, repo)
  if (configuredRunner && !builtinRunner(configuredRunner.prefix)) return configuredRunner.args
  // 하위 명령 `test` 의 경로는 checkPhasePrompt 가 testSubcommandPaths 로 따로 읽는다
  return testSubcommandPaths(command, "", entries, repo) ? [] : testPathArgs(command)
}

// 하위 명령이 `test` 인 실행기와, 그 실행기에서 값을 따로 받는 옵션이다. `test` 는 테스트 폴더 이름과 같지만 경로가 아니고,
// 옵션과 값을 뺀 나머지가 실행할 폴더나 파일이다. cargo 의 인자는 경로가 아니라 테스트 이름이라 따로 본다
const TEST_SUBCOMMAND = new Map<string, Set<string>>([
  [
    "go",
    new Set(
      "-run -skip -bench -benchtime -count -timeout -tags -cpu -parallel -p -o -C -exec -covermode -coverpkg -coverprofile -cpuprofile -memprofile -blockprofile -mutexprofile -trace -fuzz -fuzztime -mod -modfile -ldflags -gcflags -shuffle -vet".split(
        " ",
      ),
    ),
  ],
  ["deno", new Set("-c --config --import-map --filter --reporter --junit-path --lock --cert --location --seed --ext".split(" "))],
  [
    "dotnet",
    new Set(
      "--filter -f --framework -c --configuration -l --logger -o --output -s --settings -r --runtime -v --verbosity --results-directory --collect --blame-hang-timeout -e --environment -a --test-adapter-path -d --diag".split(
        " ",
      ),
    ),
  ],
  [
    "playwright",
    new Set(
      "-c --config -g --grep --grep-invert --project --reporter -j --workers --retries --timeout --global-timeout --repeat-each --shard --output --max-failures --trace --tsconfig --ui-host --ui-port".split(
        " ",
      ),
    ),
  ],
])

// 하위 명령 `test` 가 실행할 경로를 저장소 루트 기준으로 낸다. 그런 명령이 아니면 null, 전체를 실행하면 빈 목록이다.
// 패키지 이름처럼 저장소의 경로로 풀지 못한 인자가 있으면 범위를 알 수 없어 unresolved 에 담고 paths 를 비운다
function testSubcommandPaths(commandIn: Command, cwdIn: string, entries: Entry[], repo: string): { paths: string[]; unresolved: string[] } | null {
  const command = unwrap(commandIn)
  const program = command.length ? pathName(command[0]) : ""
  if (command[1] !== "test") return null
  if (program === "cargo") return { paths: cwdIn && !command.includes("--workspace") && !command.includes("--all") ? [cwdIn] : [], unresolved: [] }
  const valueOptions = TEST_SUBCOMMAND.get(program)
  if (!valueOptions) return null
  let cwd = cwdIn
  let args: string[] = []
  let option = ""
  for (const arg of command.slice(2)) {
    // playwright 는 `--` 뒤도 실행할 테스트로 읽는다
    if ((arg === "--" && program !== "playwright") || (program === "go" && /^--?args$/.test(arg))) break
    // go 는 `-timeout` 과 `--timeout` 을 같은 옵션으로 읽는다
    const name = program === "go" ? arg.replace(/^--/, "-") : arg
    if (option) {
      if (program === "go" && option === "-C") cwd = posixNormpath(posixJoin(cwd, arg))
      option = ""
    } else if (valueOptions.has(name)) option = name
    else if (!arg.startsWith("-") && !(program === "dotnet" && arg.startsWith("/"))) args.push(arg)
  }
  // 솔루션 파일이 담은 프로젝트는 여기서 알 수 없다. 프로젝트 파일은 그 폴더를 실행한다
  if (program === "dotnet") args = args.filter((arg) => !/\.(?:slnx?|dll)$/.test(arg)).map((arg) => (/\.[a-z]+proj$/.test(arg) ? posixJoin(arg, "..") : arg))
  if (program === "playwright") args = args.map((arg) => arg.replace(/(?::\d+){1,2}$/, ""))
  if (!args.length) args = ["."]
  const paths: string[] = []
  const unresolved: string[] = []
  for (const arg of args) {
    const path = posixNormpath(posixJoin(cwd, program === "go" ? arg.replace(/\/?\.\.\.$/, "") : arg))
    // go 는 `/...` 를 붙일 때만 아래 폴더까지 실행한다
    const recursive = program !== "go" || arg.endsWith("...") || arg.endsWith(".go")
    if (path === "." && recursive) return { paths: [], unresolved: [] }
    // 테스트 파일 이름은 아직 없어도 경로다
    const testFile = isTest(path) && CODE_SUFFIXES.has(pathSuffix(path))
    if (path === "." || testFile || existsSync(`${repo}/${path}`) || entries.some(([rel]) => matches(rel, path) || rel.startsWith(`${path}/`)))
      paths.push(recursive ? path : posixNormpath(posixJoin(path, "*")))
    else {
      // playwright 의 인자는 경로의 일부만 맞아도 되는 필터다
      const found = program === "playwright" ? entries.filter(([rel]) => rel.includes(arg)).map(([rel]) => rel) : []
      if (found.length) paths.push(...found)
      else unresolved.push(arg)
    }
  }
  return { paths: unresolved.length ? [] : paths, unresolved }
}

// 테스트 경로로 읽을 인자다. bun 과 make 에서 하위 명령이나 목표 이름인 `test` 는 뺀다
function testPathArgs(command: Command): string[] {
  const unwrapped = unwrap(command)
  const program = unwrapped.length ? pathName(unwrapped[0]) : ""
  if (program === "make" || program === "gmake") return unwrapped.filter((arg) => /[/.]/.test(arg) && isTest(arg))
  return (program === "bun" || DIRECTORY_PACKAGE_MANAGERS.has(program) ? directoryArgs(command) : command).filter((arg) => isTest(arg))
}

// `node scripts/run-tests.ts <파일·폴더...>` 의 인자다. 그 명령이 아니면 null 이다. 인자가 없으면 저장소 전체라 빈 목록이다
function repoTestRunnerArgs(command: Command): string[] | null {
  if (command.length === 0 || pathName(command[0]) !== "node") return null
  const script = nodeScript(command.slice(1))
  if (script === null || !isRepoTestRunner(script.startsWith("./") ? script.slice(2) : script)) return null
  const rest: string[] = []
  let skip = false
  for (const arg of command.slice(command.indexOf(script) + 1)) {
    if (skip) skip = false
    else if (REPO_TEST_RUNNER_VALUE_OPTIONS.has(arg)) skip = true
    else if (!arg.startsWith("-") && ![".", "./"].includes(arg)) rest.push(arg) // `.` 은 저장소 전체라 범위를 좁히지 않는다
  }
  return rest
}

// run-tests.ts 에서 값을 따로 받는 옵션이다. 값은 테스트 경로가 아니다
const REPO_TEST_RUNNER_VALUE_OPTIONS = new Set(["--concurrency", "--timeout", "--max-wait", "--out", "--wait"])

// 같은 줄의 `cd <dir>` 를 반영한다. 줄이 바뀌면 저장소 루트로 돌아간다.
// 줄 번호가 없으면 한 줄의 명령 체인으로 본다. 절대 경로와 `cd` 인자 없음은 루트로 본다
export function commandCwds(commands: Command[], lineNumbers: number[] | null = null): string[] {
  let cwd = ""
  let previous: number | null = null
  return commands.map((command, index) => {
    const line = lineNumbers !== null ? lineNumbers[index] : 0
    if (line !== previous) cwd = ""
    previous = line
    if (command[0] === "cd") {
      const target = command.slice(1).find((a) => !a.startsWith("-"))
      cwd = target === undefined || /^[/~$]/.test(target) ? "" : posixNormpath(posixJoin(cwd, target))
      if (cwd === "." || cwd.startsWith("..")) cwd = ""
    }
    return cwd
  })
}

// 앞의 `cd` 를 따라가지 못해 작업 폴더를 모르는 명령이면 true 다. 셸은 다음 줄에서도 옮긴 폴더에 있지만
// commandCwds 는 줄마다 루트로 돌아가므로, 앞줄에 `cd` 가 있어도 모르는 것으로 본다. 괄호 안의 `cd` 뒤에 괄호 밖에서 부른 명령도 같다
function unclearCwds(numbered: { line: number; command: Command; group: string }[]): boolean[] {
  let cwd = ""
  let line = 0
  let unclear = false
  let moves: string[] = []
  return numbered.map(({ command, group, ...at }) => {
    if (at.line !== line) {
      unclear ||= moves.length > 0
      cwd = ""
      moves = []
    }
    line = at.line
    if (moves.some((from) => !`${group}/`.startsWith(`${from}/`))) unclear = true
    if (command[0] === "cd" || command[0] === "pushd") {
      const target = command.slice(1).find((arg) => !arg.startsWith("-"))
      moves.push(group)
      if (target === undefined || command[0] === "pushd" || /^[/~]|[$`]/.test(target)) unclear = true
      else cwd = posixNormpath(posixJoin(cwd, target))
      if (cwd.startsWith("..")) unclear = true
    } else if (command.some((word) => word === "cd" || word === "pushd")) unclear = true // `{ cd web`, `then cd web`, `do cd $d` 다
    return unclear
  })
}

// 위치 인자로 실행할 테스트를 좁히는 실행기의 옵션이다. value 는 값 하나를 따로 받고 flag 는 값을 받지 않는다.
// 둘 다 아닌 옵션은 뒤의 인자가 값인지 경로인지 알 수 없다. 근거는 jest 30, vitest 5, pytest 의 도움말이다
const JEST_VALUES =
  "cacheDirectory changedSince collectCoverageFrom config c coverageDirectory coverageThreshold filter globalSetup globalTeardown globals haste maxWorkers w moduleNameMapper outputFile preset prettierPath resolver rootDir runner shard testEnvironment env testEnvironmentOptions testFailureExitCode testNamePattern t testResultsProcessor testRunner testSequencer transform maxConcurrency openHandlesTimeout seed testTimeout workerGracefulExitTimeout"
const JEST_FLAGS =
  "all automock cache changedFilesWithAncestor ci clearCache clearMocks collectCoverage coverage collectTests color colors debug detectLeaks detectOpenHandles errorOnDeprecated expand e forceExit injectGlobals json lastCommit logHeapUsage noStackTrace notify onlyChanged o onlyFailures f passWithNoTests randomize resetMocks resetModules restoreMocks runInBand i runTestsByPath showConfig showSeed silent skipFilter testLocationInResults updateSnapshot u useStderr verbose waitForUnhandledRejections watch watchAll watchman workerThreads"
const VITEST_VALUES =
  "root r config c testNamePattern t dir reporter reporters outputFile mode browser pool execArgv vmMemoryLimit maxWorkers environment shard sequence testTimeout hookTimeout retry repeats diff exclude project p slowTestThreshold teardownTimeout maxConcurrency configLoader tagsFilter"
const VITEST_FLAGS = "coverage ui typecheck cache expect watch w open hideSkippedTests isolate globals dom fileParallelism passWithNoTests logHeapUsage allowOnly run color clearScreen standalone"
const PYTEST_VALUES =
  "k m n p c o W r tb maxfail durations junitxml junit-xml rootdir ignore ignore-glob deselect cov-report timeout dist log-level log-cli-level basetemp confcutdir import-mode color"
const PYTEST_FLAGS = "lf last-failed ff failed-first nf new-first sw stepwise pdb no-header no-summary no-cov verbose quiet exitfirst showlocals strict strict-markers strict-config"
const optionSet = (names: string) => new Set(names.split(" "))
const FILTER_RUNNERS = new Map([
  ["jest", { value: optionSet(JEST_VALUES), flag: optionSet(JEST_FLAGS), whole: /^--(?:findRelatedTests|testPathPatterns?)(?:=|$)/ }],
  ["vitest", { value: optionSet(VITEST_VALUES), flag: optionSet(VITEST_FLAGS), whole: /^--(?:mergeReports|listTags)(?:=|$)/ }],
  ["pytest", { value: optionSet(PYTEST_VALUES), flag: optionSet(PYTEST_FLAGS), whole: /^--pyargs$/ }],
])

type RunFilter = (rel: string) => boolean

// jest, vitest, pytest 의 위치 인자가 정한 실행 범위다. 범위를 좁히지 않거나 확실히 읽지 못하면 null 이다.
// jest 와 vitest 의 인자는 경로의 일부만 맞아도 되는 패턴이라 `npx jest auth` 는 `src/auth/a.spec.ts` 를 실행한다.
// pytest 의 인자는 작업 폴더 기준 경로다. unclear 면 작업 폴더를 몰라 경로의 뒷부분만 맞아도 받는다
function positionalFilter(command: Command, cwd: string, unclear: boolean): RunFilter | null {
  const [program, ...args] = runnerCall(command)
  const options = FILTER_RUNNERS.get(program)
  if (!options) return null
  if (program === "vitest" && ["related", "init", "complete"].includes(args[0])) return null
  if (program === "vitest" && ["run", "watch", "dev", "bench"].includes(args[0])) args.shift()
  const sure: string[] = []
  const maybe: string[] = []
  let next: "path" | "value" | "maybe" | "flag" = "path"
  let rest = false
  for (const arg of args) {
    if (rest || !arg.startsWith("-")) {
      // `--watch false` 처럼 값을 받지 않는 옵션에도 참, 거짓은 따로 적을 수 있다
      if (next !== "value" && !(next === "flag" && /^(?:true|false)$/.test(arg))) (next === "maybe" ? maybe : sure).push(arg)
      if (next !== "maybe") next = "path"
    } else if (arg === "--") {
      rest = true
      next = "path"
    } else {
      if (options.whole.test(arg)) return null
      const long = arg.startsWith("--")
      let name = arg.replace(/^--?/, "")
      if (long && program !== "pytest") name = name.replace(/^no-/, "").replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
      const attached = arg.includes("=") || (program === "pytest" && !long && (/^[kmnpcoWr]./.test(name) || /^[qvxsl]+$/.test(name)))
      next = attached ? "path" : options.flag.has(name) ? "flag" : options.value.has(name) ? "value" : "maybe"
    }
  }
  if (!sure.length || [...sure, ...maybe].some((arg) => /^[/~@]|[$`{]/.test(arg))) return null
  const paths = [...sure, ...maybe].map((arg) => (program === "pytest" ? posixNormpath(posixJoin(unclear ? "" : cwd, arg.split("::")[0])) : arg.replace(/^(?:\.{1,2}\/)+/, "").replace(/:\d+$/, "")))
  if (paths.some((path) => ["", ".", ".."].includes(path) || (program === "pytest" && (path.startsWith("../") || (unclear && isGlob(path)))))) return null
  return (rel) => paths.some((path) => (program === "pytest" ? pathCovers(rel, path, unclear) : patternCovers(rel, path, program === "jest")) || globOverlaps(rel, path))
}

// 되풀이하는 묶음과 별표가 많은 패턴은 끝나지 않을 수 있다. 맞춰 보지 않고 받는다
const tooManyRepeats = (pattern: string) => /\)[*+?{]/.test(pattern) || (pattern.match(/\*+|\+/g)?.length ?? 0) > 3

// 셸이 푼 `src/a*` 는 파일일 수도 폴더일 수도 있어 경로의 앞부분과도 맞춰 본다
const globCovers = (rel: string, path: string) => isGlob(path) && (tooManyRepeats(path) || rel.split("/").some((_, i, parts) => matches(parts.slice(0, i + 1).join("/"), path)))
const pathCovers = (rel: string, path: string, anywhere: boolean) => `${rel}/`.startsWith(`${path}/`) || globCovers(rel, path) || (anywhere && `/${rel}/`.includes(`/${path}/`))

// 정규식은 jest 만 받는다. vitest 는 글자 그대로 비교한다
function patternCovers(rel: string, pattern: string, regex: boolean): boolean {
  if (rel.toLowerCase().includes(pattern.toLowerCase()) || globCovers(rel, pattern)) return true
  if (!regex) return false
  // 읽지 못한 패턴은 막는 근거가 되지 않는다
  if (tooManyRepeats(pattern)) return true
  try {
    // jest 30 은 rootDir 기준 상대 경로에도 맞춰 본다. rootDir 를 모르므로 `^src/auth` 를 모든 폴더 경계에서 본다
    const regexp = new RegExp(pattern, "i")
    const parts = rel.split("/")
    return regexp.test(`/${rel}`) || parts.some((_, i) => regexp.test(parts.slice(i).join("/")))
  } catch {
    return true
  }
}

// 변경 파일을 glob 으로 적었으면 어느 파일인지 모른다. 폴더가 갈라진 것이 분명할 때만 겹치지 않는다고 본다
function globOverlaps(rel: string, path: string): boolean {
  if (!isGlob(rel)) return false
  const parts = rel.split("/")
  const fixed = parts.slice(0, parts.findIndex(isGlob)).join("/")
  return !path.includes("/") || path.startsWith(fixed) || fixed.startsWith(path)
}

// `cd web && npm run e2e src/other` 처럼 옮긴 폴더의 스크립트에 넘긴 경로가 정한 실행 범위다. 스크립트가 부르는 실행기의 규칙으로 읽는다
function scriptFilter(command: Command, cwd: string, entries: Entry[], repo: string, depth = 0): RunFilter | null {
  const inner = scriptCall(command, repo, cwd, depth)
  if (inner === null || !testCommand(inner, entries, repo, cwd)) return null
  const { paths = [], unresolved = [] } = testSubcommandPaths(inner, cwd, entries, repo) ?? {}
  if (unresolved.length) return null
  // Playwright 와 bun 의 인자는 경로의 일부만 맞아도 되는 패턴이라 옮긴 폴더를 뗀 꼴로도 맞춰 본다
  const pattern = (path: string) => (cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path).replace(/(?::\d+)+$/, "")
  if (paths.length) return (rel) => paths.some((path) => pathCovers(rel, path, false) || patternCovers(rel, pattern(path), true))
  return positionalFilter(unwrap(inner), cwd, false) ?? scriptFilter(inner, cwd, entries, repo, depth + 1)
}

// 테스트를 돌리지 않는 것이 분명한 도구나 스크립트 이름이다
const CHORE = /^(?:(?:lint|format|fmt|type-?check|types|build)(?:[:.-].*)?|install|i|ci|tsc|eslint|prettier|stylelint|oxlint|oxfmt|biome)$/

// 테스트 실행으로 읽지 못했지만 테스트를 돌릴 수도 있는 명령이면 true 다. `just test`, `timeout 600 pnpm test`, `make ci` 가 그 예다
function mayRunTests(command: Command, cwd: string, repo: string): boolean {
  const direct = unwrap(command)
  if (!direct.length || skipsExecution(direct, repo, cwd)) return false
  const program = pathName(direct[0])
  if (program === "docker" || program === "kubectl") return true
  if (NON_TEST.has(program)) return false
  if (!VALUE_OPTIONS.has(program)) return !CHORE.test(program)
  const rest = positional(program, direct.slice(1)).filter((arg) => !["run", "run-script", "exec"].includes(arg))
  return rest.length > 0 && !CHORE.test(rest[0])
}

// bun 1.3.5 실측이다. `./`, `../`, `/` 로 시작하지 않는 인자는 경로가 아니라 파일 이름 필터다.
// 필터로 읽힌 인자는 `.claude/` 같은 점 디렉터리 아래를 찾지 않는다.
// 다른 인자가 테스트를 찾으면 종료 코드가 0 이라 그 테스트를 건너뛴 것이 드러나지 않는다
function checkBunDotPaths(path: string, commands: Command[], out: string[]): void {
  for (const commandIn of commands) {
    const command = unwrap(commandIn)
    if (!command.length || pathName(command[0]) !== "bun") continue
    const rest = positional("bun", command.slice(1))
    if (rest[0] !== "test") continue
    let skip = false
    for (const arg of rest.slice(1)) {
      if (skip) skip = false
      else if (BUN_TEST_VALUE_OPTIONS.has(arg)) skip = true
      else if (arg.startsWith("-") || ["./", "../", "/"].some((p) => arg.startsWith(p))) continue
      else if (arg.split("/").some((part) => part.startsWith(".") && part !== "." && part !== "..")) {
        out.push(`${path} — bun test 는 \`./\` 로 시작하지 않는 인자를 이름 필터로 읽어 점 디렉터리 아래 테스트를 찾지 않는다. \`./${arg}\` 로 쓴다`)
      }
    }
  }
}

// python -m unittest 에서 값을 따로 받는 옵션이다. 값은 테스트 이름 인자가 아니다
const UNITTEST_VALUE_OPTIONS = new Set(["-k", "--durations"])

// Python 3.14 실측이다. `python3 -m unittest` 는 파일 경로 인자를 모듈 이름으로 바꿔 import 한다.
// `.github/tests/test_x.py` 는 `.github.tests.test_x` 가 되어 `ValueError: Empty module name` 으로 끝난다.
// `./` 로 시작해도, 점 디렉터리가 중간에 있어도 같다. `discover -s` 는 디렉터리를 경로로 받아 이 변환을 거치지 않는다
function checkUnittestDotPaths(path: string, commands: Command[], out: string[]): void {
  for (const commandIn of commands) {
    const command = unwrap(commandIn)
    if (!command.length || !["python", "python3"].includes(pathName(command[0])) || command[1] !== "-m" || command[2] !== "unittest") continue
    const args = command.slice(3)
    if (args[0] === "discover") continue
    let skip = false
    for (const arg of args) {
      if (skip) skip = false
      else if (UNITTEST_VALUE_OPTIONS.has(arg)) skip = true
      else if (arg.startsWith("-") || !arg.includes("/")) continue
      else if (arg.split("/").some((part) => part.startsWith(".") && part !== "." && part !== "..")) {
        const target = (arg.startsWith("./") ? arg.slice(2) : arg).replace(/\/+$/, "")
        const at = target.lastIndexOf("/")
        const directory = at < 0 ? "" : target.slice(0, at)
        const name = at < 0 ? target : target.slice(at + 1)
        const fix = name.endsWith(".py") ? `discover -s ${directory} -p ${name}` : `discover -s ${target}`
        out.push(`${path} — python -m unittest 는 경로를 모듈 이름으로 바꿔 점 디렉터리가 든 경로에서 \`ValueError: Empty module name\` 으로 실패한다: ${arg}. \`python3 -m unittest ${fix}\` 로 쓴다`)
      }
    }
  }
}

// \`! git grep ...\` 이면 [포함 pathspec, 제외 pathspec] 을, 아니면 null 을 낸다. 경로가 없으면 저장소 전체다
export function gitGrepPaths(commandIn: Command): [string[], string[]] | null {
  if (commandIn[0] !== "!") return null
  const command = commandIn.slice(1)
  let prefix = ""
  if (!command.length || pathName(command[0]) !== "git") return null
  const args = command.slice(1)
  while (args.length && args[0].startsWith("-")) {
    const option = args.shift()!
    if (option === "-C" && args.length) {
      const directory = args.shift()!
      prefix = `${(directory.startsWith("./") ? directory.slice(2) : directory).replace(/\/+$/, "")}/`
    }
  }
  if (args[0] !== "grep") return null
  let positionalArgs: string[] = []
  let patternGiven = false
  let skip: string | null = null
  let separated = false
  for (const arg of args.slice(1)) {
    if (skip) {
      patternGiven = patternGiven || skip === "-e" || skip === "-f"
      skip = null
    } else if (separated) positionalArgs.push(arg)
    else if (arg === "--") {
      // `--` 앞의 위치 인자는 패턴과 revision 이다
      separated = true
      positionalArgs = []
    } else if (GIT_GREP_VALUE_OPTIONS.has(arg)) skip = arg
    else if (!arg.startsWith("-")) positionalArgs.push(arg)
  }
  if (!separated && !patternGiven) positionalArgs = positionalArgs.slice(1)
  const include: string[] = []
  const exclude: string[] = []
  for (const spec of positionalArgs) {
    const excluded = /^:(?:!|\^|\(exclude\))/.exec(spec)
    ;(excluded ? exclude : include).push(posixNormpath(prefix + spec.slice(excluded ? excluded[0].length : 0)))
  }
  return [include.length ? include : [posixNormpath(prefix || ".")], exclude]
}

// git pathspec 의 기본 규칙이다. 디렉터리는 그 아래 전체이고 glob 의 `*` 는 `/` 도 넘는다
function pathspecMatches(rel: string, specIn: string): boolean {
  const spec = specIn.replace(/\/+$/, "")
  return spec === "" || spec === "." || rel === spec || rel.startsWith(`${spec}/`) || fnmatchcase(rel, spec)
}

const REMOTE_PROGRAMS = new Set(["ssh", "scp", "sftp", "mosh"])

// push 나 원격 호스트 접속이 있어야 끝나는 명령이면 true 다
function remoteCommand(commandIn: Command): boolean {
  const command = unwrap(commandIn)
  if (!command.length) return false
  const program = pathName(command[0])
  const args = command.slice(1)
  if (REMOTE_PROGRAMS.has(program)) return true
  if (program === "git") {
    const rest = [...args]
    while (rest.length && rest[0].startsWith("-")) {
      const option = rest.shift()!
      if ((option === "-C" || option === "-c") && rest.length) rest.shift()
    }
    return rest[0] === "push"
  }
  if (program === "rsync") {
    // `host:경로` 나 `user@host:경로` 는 원격이다. 옵션 값의 `=` 뒤 콜론은 보지 않는다
    return args.filter((arg) => !arg.startsWith("-")).some((arg) => /^(?:[\p{L}\p{N}_.-]+@)?[\p{L}\p{N}_.-]+:/u.test(arg))
  }
  return false
}

function checkRemoteCommands(path: string, commands: Command[], warnings: string[]): void {
  for (const command of commands) {
    if (remoteCommand(command)) warnings.push(`${path} — 검증 절에 push 나 원격 접속이 있다. phase 검증은 커밋 전에 작업 공간에서 끝나야 한다. remote-verification.md 로 옮긴다: ${command.join(" ")}`)
  }
}

const REMOTE_VERIFICATION_FILE = "remote-verification.md"
const REMOTE_COLUMNS = ["선행 조건", "시점", "실행 위치", "명령", "기대값"]
// 허용 값은 인수 검증 계획과 같은 원본(check_feature.ts)에서 읽는다
const REMOTE_PREREQUISITES = PREREQUISITE_STARTS
const REMOTE_TIMINGS = VERIFICATION_TIMINGS

// 첫 마크다운 표의 [줄 번호, 칸 목록] 을 머리 행부터 낸다. 구분 행은 뺀다
function tableRows(text: string): [number, string[]][] {
  const rows: [number, string[]][] = []
  for (const [index, line] of pySplitLines(text).entries()) {
    const stripped = pyStrip(line)
    if (!stripped.startsWith("|")) {
      if (rows.length) break
      continue
    }
    let start = 0
    let end = stripped.length
    while (start < end && stripped[start] === "|") start++
    while (end > start && stripped[end - 1] === "|") end--
    const cells = stripped.slice(start, end).split("|").map(pyStrip)
    if (cells.filter((c) => c).every((c) => /^:?-+:?$/.test(c))) continue
    rows.push([index + 1, cells])
  }
  return rows
}

// remote-verification.md 의 선행 조건·시점과 명령 칸의 원격 접속 형태를 본다.
//
// 시점 열이 없는 옛 형식은 모두 PR 뒤로 읽고 경고만 한다. 진행 중인 계획을 막지 않는다.
// PR 전 항목이 읽기 전용인지는 명령의 뜻이라 판정하지 않는다. 작성자가 확인한다
function checkRemoteVerification(path: string, out: string[], warnings: string[]): void {
  const rows = tableRows(withoutComments(readTextFile(path)))
  if (rows.length === 0) {
    out.push(`${path} — 원격 검증 표가 없다`)
    return
  }
  const [[, header], ...body] = rows
  const missing = REMOTE_COLUMNS.filter((c) => !header.includes(c))
  const legacy = missing.length === 1 && missing[0] === "시점"
  if (legacy) warnings.push(`${path} — 시점 열이 없는 옛 형식이다. 모든 항목을 PR 뒤로 읽는다`)
  else if (missing.length) {
    out.push(`${path} — 원격 검증 표에 열이 없다: ${missing.join(", ")}`)
    return
  }
  const col: Record<string, number> = {}
  for (const name of REMOTE_COLUMNS) if (header.includes(name)) col[name] = header.indexOf(name)
  for (const [n, cells] of body) {
    const cell = (name: string) => {
      const i = col[name]
      return i !== undefined && i < cells.length ? cells[i] : ""
    }
    const commandText = stripBackticks(cell("명령"))
    if (commandsOf(`\`\`\`bash\n${commandText}\n\`\`\``).some(remoteCommand)) {
      warnings.push(`${path}:${n} — 명령 칸에 원격 접속이나 push 형태가 있다. 접속 대상과 운영 값 대신 절차 이름이나 저장소 스크립트만 적고, 실행 위치는 저장소 이름만 적는다`)
    }
    const prerequisite = cell("선행 조건")
    if (!new PyRegExp(`^(?:${REMOTE_PREREQUISITES.join("|")})(?:\\s|$|[(:])`).test(prerequisite)) {
      const message = `${path}:${n} — 선행 조건은 ${REMOTE_PREREQUISITES.join(", ")} 중 하나로 시작한다: ${prerequisite}`
      ;(legacy ? warnings : out).push(message)
      continue
    }
    if (legacy) continue
    const timing = cell("시점")
    if (!REMOTE_TIMINGS.includes(timing)) out.push(`${path}:${n} — 시점은 ${REMOTE_TIMINGS.join(" 또는 ")} 이다: ${timing}`)
    else if (timing === "PR 전" && /^(?:머지|배포)/.test(prerequisite)) out.push(`${path}:${n} — 머지나 배포가 선행 조건인 검증은 PR 전에 돌릴 수 없다`)
  }
}

// 검증 블록의 종료 코드는 마지막 명령이 정한다. set -e 가 없으면 아래 둘은 앞 검증이 실패해도 블록이 0 으로 끝난다.
// - 마지막 줄이 정리 명령(rm, git clean, docker rm 등)이다. 같은 줄에서 `&&` 로 앞 명령에 이은 정리는 앞이 실패하면 돌지 않아 괜찮다.
// - 반복문(for, while, until)이 있다. 반복문의 종료 코드는 마지막 반복의 것이다.
// 실행 결과를 보지 않는 경고다. 정리는 `trap '...' EXIT` 로 두면 종료 코드를 바꾸지 않는다.
const ERREXIT = /(?<![^\n])[ \t]*set[ \t]+(?:-[A-Za-z]*e[A-Za-z]*|-o[ \t]+errexit)(?:[ \t;\n]|$)/
const LOOP_LINE = /^(?:for|while|until)(?:[ \t]|$)/
const CLEANUP =
  /^(?:sudo[ \t]+)?(?:(?:rm|rmdir|unlink|kill|killall|pkill)|git[ \t]+clean|docker(?:-compose)?(?:[ \t]+compose)?[ \t]+(?:rm|rmi|stop|kill|down|prune)|docker[ \t]+(?:container|image|volume|system)[ \t]+(?:rm|prune))(?:[ \t]|$)/
const NOT_A_CHECK = /^(?:set|trap|cd|export|mkdir|cp|mv|source|\.|echo|printf|true|:)(?:[ \t]|$)/

const isCheckCommand = (line: string) => line !== "" && !line.startsWith("#") && !NOT_A_CHECK.test(line) && !CLEANUP.test(line)

// 반복문 시작 줄에서 짝이 되는 done 까지의 명령 중 검증이 있는지 본다. 한 줄로 쓴 반복문도 같다
function loopScan(lines: string[], start: number): { hasCheck: boolean; end: number } {
  let depth = 0
  let end = start
  const commands: string[] = []
  for (let i = start; i < lines.length; i++) {
    for (const piece of lines[i].split(/;|&&|\|\|/)) {
      let command = pyStrip(piece)
      if (LOOP_LINE.test(command)) {
        depth++
        continue
      }
      command = pyStrip(command.replace(/^do(?:[ \t]|$)/, ""))
      if (/^done(?:[ \t]|$)/.test(command)) {
        depth--
        continue
      }
      if (/^(?:then|else|fi|elif)(?:[ \t]|$)/.test(command)) continue
      commands.push(command)
    }
    end = i
    if (depth <= 0) break
  }
  return { hasCheck: commands.some(isCheckCommand), end }
}

export function exitCodeMasking(path: string, body: string): string[] {
  if (ERREXIT.test(body)) return []
  const lines = pySplitLines(body.replaceAll("\\\n", " "))
    .map((line) => pyStrip(line))
    .filter((line) => line && !line.startsWith("#"))
  const out: string[] = []
  // 준비 명령(mkdir, cp 등)만 담은 반복문은 실패가 묻혀도 잃을 검증이 없다. 다만 앞 검증이 있고 반복문이 블록의 끝이면 반복문의 종료 코드가 그 검증의 실패를 덮는다
  const loop = lines.find((line, i) => {
    if (!LOOP_LINE.test(line)) return false
    const scan = loopScan(lines, i)
    return scan.hasCheck || (lines.slice(0, i).some(isCheckCommand) && !lines.slice(scan.end + 1).some(isCheckCommand))
  })
  if (loop) out.push(`${path} — set -e 없이 반복문을 쓰면 마지막 반복의 종료 코드만 남아 앞 반복의 실패가 묻힌다. 블록 첫 줄에 set -euo pipefail 을 둔다: ${loop}`)
  const last = lines.at(-1)
  if (last) {
    // 마지막 줄의 마지막 명령이 종료 코드를 정한다. `검증 && 정리` 는 그 줄의 검증 실패를 지키지만, 앞 줄의 검증과 `;` 나 `||` 앞의 검증 실패는 덮는다
    const segments = last.split(/;|\|\|/).map((segment) => pyStrip(segment))
    const hasCleanup = (segment: string) => segment.split("&&").some((part) => CLEANUP.test(pyStrip(part)))
    const isCheck = isCheckCommand
    const cleanupAt = segments.findLastIndex(hasCleanup)
    // 마지막 정리 뒤에 검증이 이어지면 블록의 종료 코드는 그 검증이 정한다
    if (cleanupAt >= 0 && segments.slice(cleanupAt + 1).some(isCheck)) return out
    if (cleanupAt >= 0 && (lines.slice(0, -1).some(isCheck) || segments.slice(0, cleanupAt).some(isCheck))) {
      out.push(`${path} — set -e 없이 마지막 줄이 정리 명령이라 앞 검증이 실패해도 블록의 종료 코드가 0 이 된다. 블록 첫 줄에 set -euo pipefail 을 두고 정리는 trap '...' EXIT 로 둔다: ${last}`)
    }
  }
  return out
}

// 종료 코드가 늘 0 인 명령이다. 파일에 적는 echo 는 실패를 기록해 두고 뒤에서 볼 수 있어 뺀다
function alwaysSucceeds(command: Command, writesFile: boolean): boolean {
  if (command[0] === "true" || command[0] === ":") return true
  if (command[0] === "exit") return command[1] === "0"
  return (command[0] === "echo" || command[0] === "printf") && !writesFile
}

// 묶음 안에서 실패를 알릴 수 있는 명령이다. 이것이 있으면 묶음이 늘 성공한다고 보지 않는다
const FAILING = new Set(["exit", "return", "false", "test", "[", "[[", "set", "source", "."])

// 명령 하나나 묶음의 결과다. test 는 테스트가 실패하면 함께 실패할 수 있다는 뜻이고, ok 는 늘 성공한다는 뜻이다.
// quiet 는 묶음 안에 있어도 묶음이 실패를 알리게 하지 않는다는 뜻이다. blank 는 `true` 처럼 하는 일이 없는 명령이다
// stops 는 테스트가 실패하면 `exit 1` 로 셸을 끝낸다는 뜻이고, records 는 결과를 변수나 break 로 남겨 뒤에서 볼 수 있다는 뜻이다
type Outcome = { test: boolean; ok: boolean; quiet: boolean; blank: boolean; stops: boolean; records: boolean }
const QUIET: Outcome = { test: false, ok: false, quiet: true, blank: false, stops: false, records: false }
// 실패나 성공을 뒤에서 볼 수 있게 남기는 명령이다. `ok=1`, `errors+=1`, `((failed++))`, `export FAILED=1`, `touch .failed` 가 그 예다
const recordsResult = (command: Command) =>
  ["break", "continue", "touch", "tee", "let"].includes(command[0]) ||
  /^[A-Za-z_]\w*(?:\[[^\]]*\])?(?:\+\+|--|[-+]?=)/.test(command[0]) ||
  (["export", "declare", "local", "readonly", "typeset"].includes(command[0]) && command.some((word) => word.includes("=")))
// 테스트가 실패한 자리에서 셸이 멈추게 하는 명령이다
const stopsOnError = (command: Command) => (command.includes("set") && command.some((word) => /^-[A-Za-z]*e[A-Za-z]*$|^errexit$/.test(word))) || (command.includes("trap") && command.includes("ERR"))
// 앞의 테스트를 다시 돌리는 명령이다. 마지막 실행이 결과를 정한다
const LAST_FAILED = new Set(["--lf", "--last-failed", "--onlyFailures"])
const rerunOf = (earlier: Command, later: Command) =>
  earlier.join(" ") === later.join(" ") || (runnerCall(unwrap(earlier))[0] === runnerCall(unwrap(later))[0] && later.some((word) => LAST_FAILED.has(word)))
const failingExit = (command: Command) => ["exit", "return"].includes(command[0]) && command[1] !== "0"

// 한 줄에서 테스트의 실패가 줄의 종료 코드에 남지 않는지 본다.
//
// `테스트 || 늘 성공하는 명령` 과 `테스트; true` 를 찾는다. 괄호와 중괄호 묶음, 앞에 다른 명령이 있는 줄도 읽는다.
// `|| { echo 실패; exit 1; }`, `|| failed=1`, 뒤에 `exit 1` 이 이어지는 줄은 실패를 알리므로 막지 않는다.
// `; echo` 는 `echo $?` 로 결과를 보여 주는 때가 많아 막지 않는다. 읽지 못한 줄은 막지 않는다
function hidesFailure(line: string, isTestRun: (command: Command, cwd: string) => boolean, errexit: boolean, later: Command[]): boolean {
  if (!/\|\||;/.test(line)) return false
  let words: string[]
  try {
    words = shlexSplit(withoutRedirects(line)).flatMap((token) => (/^[;&|()]+$/.test(token) ? token.match(/\|\||&&|\|&|;;|[;&|()]/g)! : [token]))
  } catch {
    return false
  }
  const writesFile = /(?:echo|printf)\b[^;|&]*>(?!\s*(?:&|\/dev\/))/.test(line)
  const commands: Command[] = []
  // 실패를 덮은 자리다. 그 뒤에 실패로 끝내는 명령이 있으면 덮은 것이 아니다
  const hidden: number[] = []
  const tests = new Set<number>()
  let at = 0

  const list = (close: string): Outcome => {
    const result: Outcome = { ...QUIET }
    let recorded = false
    while (at < words.length && words[at] !== close) {
      if ([";", "&", ";;"].includes(words[at])) {
        at++
        continue
      }
      const start = at
      const part = chain()
      if (at === start) at++ // 짝이 없는 닫는 괄호다
      if (part.blank && result.test && !result.records && !errexit && !line.includes("$?")) hidden.push(commands.length)
      result.test = part.blank ? false : result.test || part.test
      result.records = result.test && (result.records || part.records)
      result.stops ||= part.stops
      recorded ||= part.records
      result.ok = part.ok
      result.quiet &&= part.quiet
      result.blank = part.blank
    }
    at++
    // 괄호 묶음의 exit 는 묶음만 끝내므로 묶음의 실패로 남는다
    if (close === ")" && result.stops) recorded = false
    if (close === ")") Object.assign(result, { test: result.test || result.stops, stops: false })
    return { ...result, ok: result.ok && result.quiet, blank: false, records: recorded }
  }

  const chain = (): Outcome => {
    let left = pipeline()
    while (words[at] === "&&" || words[at] === "||") {
      const or = words[at++] === "||"
      const before = commands.length
      const right = pipeline()
      if (or && right.ok && left.test && !left.records) hidden.push(before)
      left = {
        test: (left.test && !(or && (right.ok || right.stops))) || right.test,
        ok: or ? left.ok || right.ok : left.ok && right.ok,
        quiet: left.quiet && right.quiet,
        blank: false,
        stops: left.stops || right.stops,
        // `|| 알림` 처럼 실패했을 때 따로 하는 일이 있으면 그 명령이 실패를 남길 수 있다
        records: left.records || right.records || (or && !right.ok && !right.test),
      }
    }
    return left
  }

  const pipeline = (): Outcome => {
    let result = single()
    while (words[at] === "|" || words[at] === "|&") {
      at++
      const next = single()
      result = { ...QUIET, test: result.test || next.test, ok: next.ok, quiet: result.quiet && next.quiet }
    }
    return result
  }

  const single = (): Outcome => {
    if (words[at] === "(" || words[at] === "{") return list(words[at++] === "(" ? ")" : "}")
    let command: Command = []
    while (at < words.length && !/^(?:\|\||&&|\|&|;;|[;&|)])$/.test(words[at])) {
      if (words[at] === "(") {
        // `$(…)` 와 `<(…)` 안은 인자를 만드는 명령이라 이 줄의 종료 코드를 정하지 않는다
        for (let depth = 0; at < words.length;) {
          depth += words[at] === "(" ? 1 : words[at] === ")" ? -1 : 0
          at++
          if (depth === 0) break
        }
      } else command.push(words[at++])
    }
    const assigned = command.some((word, i) => i === 0 && ASSIGNMENT.test(word))
    while (command.length && ASSIGNMENT.test(command[0])) command.shift()
    if (command[0] === "env") {
      command.shift()
      while (command.length && ASSIGNMENT.test(command[0])) command.shift()
    }
    if (!command.length) return { ...QUIET, quiet: !assigned, records: assigned }
    command = slotInner(command) ?? command
    commands.push(command)
    const ok = alwaysSucceeds(command, writesFile)
    const blank = ok && !["echo", "printf"].includes(command[0])
    const test = isTestRun(command, commandCwds(commands).at(-1)!)
    if (test) tests.add(commands.length - 1)
    // 성공하면 끝내는 `테스트 && exit 0 || echo 재시도` 는 다음 줄이 실패를 알릴 수 있다
    const records = recordsResult(command) || (later.length > 0 && ["exit", "return"].includes(command[0]))
    const quiet = ok || (NON_TEST.has(pathName(command[0])) && !FAILING.has(command[0]))
    return { test, ok, quiet, blank, stops: failingExit(command), records }
  }

  list("")
  // 같은 테스트를 다시 돌리는 줄은 마지막 실행이 결과를 정한다
  const ends = commands.findLastIndex(
    (command, i) => command[0] === "false" || failingExit(command) || (tests.has(i) && [...tests].some((earlier) => earlier < i && rerunOf(commands[earlier], command))),
  )
  if ([...tests].some((i) => later.some((command) => rerunOf(commands[i], command)))) return false
  return hidden.some((index) => index > ends)
}

const stripBackticks = (text: string) => text.replace(/^`+|`+$/g, "")

// Python 테스트 파일의 이름이 모듈 이름이 될 수 없으면 true 다. `test-foo.py` 가 그 예다
export const pythonModuleNameProblem = (rel: string) => rel.endsWith(".py") && !isGlob(rel) && isTest(rel) && !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(pathStem(rel))

// 모듈 이름을 거치지 않고 파일 경로로 실행한다. `python3 tests/test-foo.py` 와 `pytest tests/test-foo.py` 다
function directPythonPaths(commandIn: Command, cwd: string): string[] {
  const command = unwrap(commandIn)
  if (!command.length) return []
  let program = pathName(command[0])
  let args = command.slice(1)
  if ((program === "python" || program === "python3") && args[0] === "-m" && args[1] === "pytest") {
    program = "pytest"
    args = args.slice(2)
  } else if (program === "python" || program === "python3") args = args.slice(0, 1)
  else if (program !== "pytest" && program !== "pytest-3") return []
  return args
    .map((arg) => arg.split("::")[0])
    .filter((arg) => !arg.startsWith("-") && arg.endsWith(".py"))
    .map((arg) => repoRelativePath(arg, cwd))
}

// 하이픈 같은 문자가 든 Python 테스트 파일은 모듈로 import 할 수 없다.
//
// `unittest discover` 는 그런 파일을 알리지 않고 건너뛰고, pytest 의 디렉터리 수집도 기본 패턴(`test_*.py`)에 걸리지 않아 빠진다.
// `python3 -m unittest tests.test-foo` 는 import 오류로 끝난다. 테스트가 돌지 않는데 검증이 통과하므로 위반으로 막는다.
// 경로를 직접 실행하는 명령이 있으면 모듈 이름을 거치지 않으므로 허용한다
function checkPythonTestNames(path: string, commands: Command[], cwds: string[], entries: Entry[], out: string[]): void {
  const direct = new Set(commands.flatMap((command, i) => directPythonPaths(command, cwds[i])))
  for (const [rel, action] of entries) {
    if (action === "삭제" || !pythonModuleNameProblem(rel)) continue
    if (direct.has(repoRelativePath(rel, ""))) continue
    out.push(
      `${path} — Python 테스트 파일 이름이 모듈 이름이 될 수 없어 unittest discover 와 pytest 디렉터리 수집이 건너뛴다: ${rel}. ` +
        `\`${pathStem(rel).replace(/[^0-9A-Za-z_]/g, "_")}.py\` 처럼 밑줄로 쓰거나 검증 명령에서 경로로 직접 실행한다`,
    )
  }
}

// 금지 문자열 검사의 경로에 같은 phase 의 테스트 파일이 있으면 경고한다.
//
// 「X 가 없어야 한다」 를 단언하는 테스트는 X 를 문자열로 담는다. 그 파일이 검사 경로에 있으면
// 두 검증이 동시에 통과할 수 없다. 테스트가 X 를 담는지는 구현 전이라 알 수 없어 경고로 둔다
function checkForbiddenGrepPaths(path: string, commands: Command[], entries: Entry[], warnings: string[]): void {
  const tests = entries.filter(([rel, action]) => action !== "삭제" && isTest(rel)).map(([rel]) => rel)
  for (const command of commands) {
    const paths = gitGrepPaths(command)
    if (!paths) continue
    const [include, exclude] = paths
    for (const rel of tests) {
      if (include.some((spec) => pathspecMatches(rel, spec)) && !exclude.some((spec) => pathspecMatches(rel, spec))) {
        warnings.push(`${path} — 금지 문자열 검사가 같은 phase 의 테스트 파일에 걸릴 수 있다. 경로에서 빼거나 pathspec 제외(\`':!${rel}'\`)를 쓴다: ${command.join(" ")}`)
      }
    }
  }
}

// 실행 정책이 있는 저장소에서만 새 JS 경로를 대조한다. staged 검사는 index 의 정책을 읽는다.
function checkNewJsPolicy(path: string, entries: Entry[], repo: string, out: string[], warnings: string[], staged = false): void {
  const policyPath = "scripts/repo-checks/runtime-policy.json"
  let text: string
  if (staged) {
    const result = capture(["git", "show", `:${policyPath}`], { cwd: repo })
    if (result.code !== 0) return
    text = result.stdout
  } else {
    if (!existsSync(`${repo}/${policyPath}`)) return
    text = readTextFile(`${repo}/${policyPath}`)
  }
  let allowed: Set<string>
  try {
    const policy = JSON.parse(text) as { entry_js?: unknown; legacy?: unknown } | null
    if (!policy || !Array.isArray(policy.entry_js) || !Array.isArray(policy.legacy) || ![...policy.entry_js, ...policy.legacy].every((value) => typeof value === "string")) throw new Error()
    allowed = new Set([...policy.entry_js, ...policy.legacy])
  } catch {
    warnings.push(`${path} — ${policyPath} 의 JS 허용 목록을 읽지 못해 대조를 건너뛴다`)
    return
  }
  for (const [rel, action] of entries) {
    if (action === "신규" && /\.(?:js|mjs|cjs)$/.test(rel) && !isGlob(rel) && !allowed.has(rel)) {
      out.push(`${path} — 새 JS 파일을 runtime-policy 허용 목록에 더한다: ${rel}`)
    }
  }
}

function checkStaged(path: string, text: string, repo: string, out: string[], warnings: string[]): void {
  const entries = manifest(path, text, out, warnings)
  if (entries.some(([rel]) => omitted(rel))) {
    out.push(`${path} — staged 대조에는 생략하지 않은 변경 파일 경로가 필요하다${OMIT_HINT}`)
    return
  }
  const result = capture(["git", "diff", "--cached", "--name-status", "-z", "--find-renames"], { cwd: repo })
  if (result.code !== 0) throw new ValueError(`Command 'git diff --cached --name-status -z --find-renames' returned non-zero exit status ${result.code}.`)
  const fields = result.stdout.split("\0")
  const changes: Entry[] = []
  let i = 0
  while (i < fields.length && fields[i]) {
    const status = fields[i]
    const rel = fields[i + 1]
    i += 2
    if (status.startsWith("R") || status.startsWith("C")) {
      const renamed = fields[i]
      i += 1
      if (status.startsWith("R")) changes.push([rel, "삭제"])
      changes.push([renamed, "신규"])
    } else changes.push([rel, ({ A: "신규", D: "삭제" } as Record<string, string>)[status] ?? "수정"])
  }
  checkNewJsPolicy(path, changes, repo, out, warnings, true)
  if (changes.length === 0) out.push(`${path} — staged 변경이 없다`)
  // git 이 내는 경로와 맞게 링크를 푼다. phase 를 심볼릭 링크를 거친 절대 경로로 줄 수 있다
  const root = realpathSync(repo)
  const planDir = realpathSync(pathParent(pjoin(repo, path)))
  const implementation = changes.filter(([rel]) => {
    const dir = posixNormpath(pathParent(pjoin(root, rel)))
    const name = pathName(rel)
    return !(dir === planDir && (name === "index.json" || name === "verification-plan.md" || name === REMOTE_VERIFICATION_FILE || fnmatchcase(name, "phase-*.md")))
  })
  // 메타데이터 보완 커밋에는 이미 커밋한 신규 구현 파일이 다시 staged 될 필요가 없다
  if (changes.length && !implementation.length) return
  for (const [rel, action] of implementation) {
    const allowed = entries.filter(([pattern]) => matches(rel, pattern))
    const [generated] = overlayValues.lookup(repo, ["plan"], "생성 파일", overlayValues.targets(repo, [rel])[0])
    if (allowed.length === 0 && generated && overlayValues.codes(generated).some((pattern) => matches(rel, pattern))) continue
    if (allowed.length === 0) out.push(`${path} — phase 범위 밖의 staged 파일: ${rel}`)
    else if (!allowed.some(([, kind]) => accepts(kind, action))) out.push(`${path} — staged 변경 종류가 목록과 다르다: ${rel} (${action})`)
  }
  // 목록에 있는데 staged 에 없는 파일이다. 신규 테스트가 빠진 커밋을 막는다
  const staged = new Set(changes.map(([rel, action]) => `${rel}\0${action}`))
  for (const [rel, action] of entries) {
    if (isGlob(rel) || staged.has(`${rel}\0${action}`)) continue
    if (action === "신규") out.push(`${path} — 신규로 적은 파일이 staged 에 없다: ${rel}`)
    else warnings.push(`${path} — ${action}로 적은 파일이 staged 에 없다: ${rel}`)
  }
}

// index.json 이 스키마와 실제 파일에 맞는지 본다.
//
// execution_profile 은 provider 중립 필드이고 model 은 읽기 호환용이다.
// 둘 다 있으면 어느 쪽이 이기는지 정해져 있지 않아 실행 등급이 갈린다
function checkIndex(path: string, planName: string, phaseFiles: string[], out: string[]): void {
  const data = JSON.parse(readTextFile(path)) as unknown
  if (!isRecord(data) || !Array.isArray(data.phases)) {
    out.push(`${path} — index 객체와 phases 배열이 필요하다`)
    return
  }
  // 다른 이름 폴더로 복사한 계획이 옛 name 을 남긴 경우가 많아 고칠 명령을 함께 낸다(scripts/plan_copy.ts)
  if (data.name !== planName)
    out.push(`${path} — name 이 디렉터리명과 다르다: ${pyRepr(data.name)} != ${pyRepr(planName)}. 계획을 옮겼다면 \`node <plan 스킬>/scripts/plan_copy.ts --rename ${posix.dirname(path)}\` 로 맞춘다`)
  const phases = data.phases as unknown[]
  if (data.total_phases !== phases.length) out.push(`${path} — total_phases(${pyStrAny(data.total_phases)}) 가 phases 길이(${phases.length})와 다르다`)
  for (const key of FORBIDDEN_KEYS) if (key in data) out.push(`${path} — 스키마에 없는 키: ${key}`)
  const onDisk = new Set(phaseFiles.map(pathName))
  const listed: string[] = []
  phases.forEach((phase, i) => {
    if (!isRecord(phase)) {
      out.push(`${path} — phases[${i}] 가 객체가 아니다`)
      return
    }
    for (const key of ["number", "file"]) if (!(key in phase)) out.push(`${path} — phases[${i}] 에 ${key} 가 없다`)
    if (phase.number !== i + 1) out.push(`${path} — phases[${i}] number 가 ${i + 1} 이 아니다: ${pyStrAny(phase.number)}`)
    const f = phase.file
    if (typeof f !== "string" || !onDisk.has(f)) out.push(`${path} — phases[${i}] 가 가리키는 ${pyStrAny(f)} 가 없다`)
    else listed.push(f)
    const hasProfile = typeof phase.execution_profile === "string" && PROFILES.has(phase.execution_profile)
    const hasModel = typeof phase.model === "string" && MODELS.has(phase.model)
    const both = "execution_profile" in phase && "model" in phase
    if (both || !(hasProfile || hasModel)) out.push(`${path} — phases[${i}] execution_profile/model schema 오류`)
  })
  if (new Set(listed).size !== onDisk.size || [...new Set(listed)].some((f) => !onDisk.has(f)) || listed.length !== onDisk.size) {
    out.push(`${path} — phases 목록과 실제 phase 파일이 일치하지 않는다`)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

// index.json 에 이 plan 의 PR 범위와 뒤로 미룬 일이 있는지, phase 수가 PR 하나의 크기인지 본다.
// created_at 이 PR_SCOPE_FROM 보다 이르거나 없는 옛 plan 은 같은 검사를 경고로만 낸다
function checkPrScope(path: string, data: Record<string, unknown>, out: string[], warnings: string[]): void {
  const created = data.created_at
  const legacy = !(typeof created === "string" && pyStrCompare(created, PR_SCOPE_FROM) >= 0)
  const sink = legacy ? warnings : out
  const note = legacy ? " (옛 plan 이라 경고만 낸다)" : ""
  const scope = data.pr_scope
  if (typeof scope !== "string" || !pyStrip(scope)) sink.push(`${path} — pr_scope 가 없거나 비었다. 이 plan 의 PR 이 끝내는 것을 한 문장으로 적는다${note}`)
  else if (pyStrip(scope).includes("\n")) sink.push(`${path} — pr_scope 는 한 문장이어야 한다${note}`)
  const deferred = data.deferred
  if (!Array.isArray(deferred)) sink.push(`${path} — deferred 칸이 없다. 뒤로 미룬 일을 적고, 없으면 빈 배열로 둔다${note}`)
  else {
    deferred.forEach((item, i) => {
      const missing = DEFERRED_KEYS.filter((k) => !isRecord(item) || !pyStrip(pyStrAny(item[k] ?? "")))
      if (missing.length) sink.push(`${path} — deferred[${i}] 에 ${missing.join(", ")} 가 비었다${note}`)
    })
  }
  const phases = data.phases
  if (Array.isArray(phases) && phases.length > MAX_PHASES) {
    sink.push(`${path} — phase 가 ${phases.length}개로 PR 하나의 크기(${MAX_PHASES}개)를 넘는다. plan 을 나누고 지금 할 plan 만 쓴다. 뒤의 일은 deferred 에 한 줄로 둔다${note}`)
  }
}

type Limit = [number, string]

// 변경 파일이 PR 하나의 크기를 넘으면 경고한다.
//
// limit 은 레포 설정이 준 [상한, 출처] 다. 있으면 저장소의 크기 측정처럼 계획 폴더만 빼고 모든 파일을 센다.
// 없으면 docs/ 와 tasks/ 를 뺀 파일을 MAX_CHANGED_FILES 와 비교한다. phases 는 [phase 파일, 변경 파일 집합] 목록이다
export function checkChangedFileCount(path: string, entries: Set<string>, warnings: string[], limit: Limit | null = null, phases: [string, Set<string>][] = [], planDir = ""): void {
  if (limit) {
    const [cap, source] = limit
    const files = new Set([...entries].filter((rel) => !(planDir && under(rel, planDir))))
    if (files.size > cap) {
      const split = phases.map(([phase, rels]) => `${pathStem(phase)} ${rels.size}개`).join(", ")
      warnings.push(
        `${path} — 변경 파일이 ${files.size}개로 저장소의 PR 크기 기준(${cap}개, ${source})을 넘는다. phase 별 변경 파일: ${split}. 나눌 선을 정해 plan 을 나누거나, 저장소의 크기 예외 규칙을 따른다`,
      )
    }
    return
  }
  const files = new Set([...entries].filter((rel) => !(rel.startsWith("docs/") || rel.startsWith("tasks/")) && !rel.includes("/docs/")))
  if (files.size > MAX_CHANGED_FILES) {
    warnings.push(
      `${path} — 변경 파일이 ${files.size}개로 PR 하나의 크기(${MAX_CHANGED_FILES}개)를 넘는다. 디렉터리 이동 같은 일괄 이동이 아니면 plan 을 나눈다. 일괄 이동이면 pr_scope 에 그렇게 적는다`,
    )
  }
}

// 계획의 PR 크기를 추정해 경고 한 줄로 알리고, 상한 비교에 쓸 운영 코드 추정을 낸다.
//
// 수정은 현재 줄의 일부, 삭제는 전체 줄, 신규는 종류별 평균 줄 수로 센다. 계수는 pr_size.ts 가 갖는다.
// 운영 코드, 테스트, 문서로 나눠 센다. 레포 설정의 PR 줄 수 상한은 운영 코드에만 비교한다.
// `.github/pr-size.json` 이 있으면 그 분류와 등급 기준을 적용하고, 분류 목록이 없으면 테스트와 문서를 경로로 구분한다.
// phases 는 [phase 파일, 변경 파일 목록] 이다. 파일은 처음 나온 phase 에만 센다. 설정을 읽지 못하면 null 이다
export function checkEstimatedSize(path: string, entries: Set<string>, repo: string, warnings: string[], phases: [string, Entry[]][] = [], coreGlobs: string[] = []): Estimate | null {
  const configPath = pjoin(repo, ".github/pr-size.json")
  try {
    const config = (isFile(configPath) ? JSON.parse(readTextFile(configPath)) : {}) as {
      grades?: Record<string, Record<string, number>>
      core?: string[]
      generated?: string[]
      tests?: string[]
      docs?: string[]
    }
    const match = (rel: string, patterns: string[] = []) => patterns.some((pattern) => fnmatchcase(rel, pattern))
    // 저장소 크기 검사(fos-assistant `pr-size.mjs` 의 `category()`)와 같은 순서로 운영 코드 경로, 문서, 테스트를 본다
    const kindOf = (rel: string): SizeKind => {
      if (match(rel, config.core) || matchAny(rel, coreGlobs)) return "production"
      if (config.docs ? match(rel, config.docs) : /\.mdx?$/i.test(rel) || pathParts(rel).includes("docs")) return "docs"
      if (config.tests ? match(rel, config.tests) : isTest(rel) || pathParts(rel).includes("e2e")) return "tests"
      return "production"
    }
    const files = new Map<string, string>()
    for (const entry of entries) {
      const [rel, action] = entry.split("\0")
      if (!isGlob(rel) && !omitted(rel)) files.set(rel, `${files.get(rel) ?? ""} ${action}`)
    }
    // 이동은 같은 이름의 파일을 한쪽에서 지우고 다른 쪽에 새로 만드는 행 한 쌍이다. 내용이 그대로면 저장소 측정에서 0줄이라 둘 다 세지 않는다
    const onlyDeleted = (action: string) => action.includes("삭제") && !action.includes("신규") && !action.includes("수정")
    // 앞 phase 에서 고친 뒤 지우는 파일도 PR 에서는 파일째 지운다
    const endsDeleted = (action: string) => action.endsWith("삭제") && !action.includes("신규")
    const onlyAdded = (action: string) => action.includes("신규") && !action.includes("삭제")
    const names = (keep: (action: string) => boolean) => new Set([...files].filter(([, action]) => keep(action)).map(([rel]) => pathName(rel)))
    const deletedNames = names(onlyDeleted),
      addedNames = names(onlyAdded)
    const coreLines = new Map<string, number>()
    const totalLines = new Map<string, number>()
    const byKind: Record<SizeKind, number> = { production: 0, tests: 0, docs: 0 }
    let total = 0,
      count = 0,
      unknown = 0,
      added = 0,
      moved = 0,
      removed = 0
    for (const [rel, action] of files) {
      if (!match(rel, config.core) && !matchAny(rel, coreGlobs) && (match(rel, config.generated) || excludedByDefault(rel))) continue
      count++
      if ((onlyAdded(action) && deletedNames.has(pathName(rel))) || (onlyDeleted(action) && addedNames.has(pathName(rel)))) {
        moved++
        continue
      }
      const kind = kindOf(rel)
      const lines = fileLines(repo, rel, action, kind, CODE_SUFFIXES.has(pathSuffix(rel)))
      if (lines === null) {
        unknown++
        continue
      }
      if (action.includes("신규") || (!action.includes("수정") && !action.includes("삭제"))) added++
      total += lines
      totalLines.set(rel, lines)
      // 파일째 지우는 운영 코드는 저장소의 운영 코드 상한이 세지 않는다. 테스트와 문서의 삭제는 그 분류에 센다
      if (kind === "production" && endsDeleted(action)) {
        removed += lines
        continue
      }
      byKind[kind] += lines
      if (kind === "production") coreLines.set(rel, lines)
    }
    const core = byKind.production
    const metrics: Record<string, number> = { core_lines: core, total_lines: total, files: count }
    if (
      config.grades &&
      !["A", "B", "D"].every(
        (name) => config.grades![name] && Object.entries(config.grades![name]).every(([key, value]) => key in metrics && typeof value === "number" && Number.isFinite(value) && value >= 0),
      )
    ) {
      warnings.push(`${configPath} — PR 크기 등급 설정은 A, B, D 기준과 유효한 수치가 필요하다`)
      return null
    }
    const exceeds = (grade: string) => Object.entries(config.grades![grade]).some(([key, limit]) => metrics[key] > limit)
    const grade = config.grades ? (exceeds("D") ? "D" : exceeds("B") ? "C" : exceeds("A") ? "B" : "A") : null
    const notes = [
      added ? `신규 ${added}개는 종류별 평균 줄 수로 셌다` : "",
      moved ? `이동 ${moved}개는 0줄로 셌다` : "",
      removed ? `파일째 지우는 운영 코드 ${removed}줄은 운영 코드에서 뺐다` : "",
      unknown ? `줄 수 미상 ${unknown}개는 빼고 셌다` : "",
    ]
      .filter(Boolean)
      .join(", ")
    warnings.push(
      `${path} — PR 크기 추정${grade ? ` ${grade}등급` : ""}: 운영 코드 ${core}줄, 테스트 ${byKind.tests}줄, 문서 ${byKind.docs}줄, 전체 ${total}줄, ${count}개 파일${notes ? ` (${notes})` : ""}.${topFileContributors(totalLines)}${grade === "D" && unknown === 0 ? " PR 나눔 검토" : ""}`,
    )
    const seen = new Set<string>()
    const byPhase = phases.map(([phase, rels]): [string, number] => {
      let sum = 0
      for (const [rel] of rels) {
        if (seen.has(rel)) continue
        seen.add(rel)
        sum += coreLines.get(rel) ?? 0
      }
      return [pathStem(phase), sum]
    })
    return { core, unknown, phases: byPhase, coreFiles: coreLines }
  } catch {
    warnings.push(`${configPath} — PR 크기 설정을 읽지 못해 줄 수를 추정하지 못했다`)
    return null
  }
}

// 인수 검증 표와 검증 명령에 적은 구체적인 테스트 파일을 추적 파일 및 신규 계획과 대조한다.
export function checkTestReferences(path: string, text: string, entries: Entry[], repo: string, out: string[]): void {
  // `verify-task*.spec.ts` 같은 glob 을 통째로 잡아야 아래 glob 제외가 걸린다. `[ab]` 는 닫는 괄호까지 있을 때만 glob 으로 본다
  const PATH = /(?:[\p{L}\p{N}_.@/*?-]|\[[^\]\s]*\])+\.(?:tsx?|jsx?|py|java|kt|mjs|sh|rb)(?![A-Za-z0-9_])/gu
  // 경로 앞이나 확장자 뒤에 붙은 한글
  const GLUED = /^[^/.]*[^\p{ASCII}](?=\p{ASCII})|(?<=\.(?:tsx?|jsx?|py|java|kt|mjs|sh|rb))[^\p{ASCII}]+/u
  const refs = (text.match(PATH) ?? []).filter(isTest)
  if (!refs.length) return
  const listed = capture(["git", "-C", repo, "ls-files", "-z"])
  if (listed.code !== 0) return
  const tracked = new Set(listed.stdout.split("\0"))
  const planned = entries.filter(([, action]) => action === "신규").map(([rel]) => rel)
  const known = (ref: string): boolean => {
    const rel = ref.replace(/^\.\//, "")
    return !isTest(rel) || isGlob(rel) || [...tracked].some((p) => p === rel || p.endsWith(`/${rel}`)) || planned.some((p) => (isGlob(p) ? matches(rel, p) : p === rel || p.endsWith(`/${rel}`)))
  }
  for (const ref of new Set(refs)) {
    const rel = ref.replace(/^\.\//, "")
    // `a.spec.ts와b.spec.ts` 처럼 한글이 붙은 글은 나눈 경로로도 찾는다. 한글 폴더나 이름은 나누지 않는다
    const parts = ref.split(GLUED).filter(isTest)
    if (known(ref) || (parts.length > 0 && parts.every(known))) continue
    out.push(`${path} — 검증에 적은 테스트 파일이 git 추적 파일이나 신규 계획에 없다: ${rel}`)
  }
}

const matchAny = (rel: string, globs: string[]) => globs.some((glob) => matches(rel, glob))

// 파일 길이 상한을 적용할 파일이다. `/` 없는 패턴은 파일 이름에 맞춘다. globs 가 없으면 코드 파일 전부다
function lengthTarget(rel: string, globs: string[]): boolean {
  if (globs.length === 0) return CODE_SUFFIXES.has(pathSuffix(rel))
  const name = rel.slice(rel.lastIndexOf("/") + 1)
  return globs.some((g) => (g.includes("/") ? matches(rel, g) : fnmatchcase(name, g)))
}

// 수정할 파일이 레포 설정의 파일 길이 상한에 가까우면 경고한다. limit 은 [상한, glob 목록, 출처] 다.
//
// 구현이 줄을 더하면 저장소 검사(Checkstyle FileLength 같은 것)가 실패하므로, 계획 단계에서 새 파일로 나눌지 정하게 한다
function checkFileLength(path: string, entries: Set<string>, repo: string, limit: [number, string[], string], warnings: string[]): void {
  const [cap, globs, source] = limit
  const floor = Math.trunc(cap * FILE_LENGTH_RATIO)
  const sorted = [...entries].map((e) => e.split("\0") as [string, string]).sort((a, b) => pyStrCompare(a[0], b[0]) || pyStrCompare(a[1], b[1]))
  for (const [rel, action] of sorted) {
    if (!action.includes("수정") || isGlob(rel) || omitted(rel) || !lengthTarget(rel, globs)) continue
    let lines: number
    try {
      lines = pySplitLines(normalizeNewlines(readFileSync(`${repo}/${rel}`).toString("utf8"))).length
    } catch {
      continue
    }
    if (lines >= floor) {
      warnings.push(`${path} — ${rel} 이 ${lines}줄로 저장소의 파일 길이 상한(${cap}줄, ${source})까지 ${cap - lines}줄 남았다. 더할 코드를 새 파일로 나눌지 계획에서 정한다`)
    }
  }
}

// 계획의 신규 파일을 더하면 패키지(폴더) 바로 아래 클래스 파일 수가 레포 설정의 상한을 넘을 때 경고한다. limit 은 [상한, glob 목록, 출처] 다.
//
// 저장소의 구조 테스트(ArchUnit 의 패키지 클래스 수 규칙 같은 것)는 구현 뒤에야 실패해 클래스를 다시 옮기게 된다.
// 파일 하나를 클래스 하나로 센다. 지금 폴더에서 glob 에 맞는 파일 수에 신규 파일을 더하고 삭제 파일을 뺀다.
// 파일 수는 클래스 수의 추정이라 위반이 아니라 경고로 낸다
export function checkPackageSize(path: string, entries: Set<string>, repo: string, limit: [number, string[], string], warnings: string[]): void {
  const [cap, globs, source] = limit
  const target = (rel: string) => !isGlob(rel) && !omitted(rel) && lengthTarget(rel, globs)
  const added = new Set<string>()
  const removed = new Set<string>()
  for (const entry of entries) {
    const [rel, action] = entry.split("\0") as [string, string]
    if (!target(rel)) continue
    if (action.includes("신규") && !existsSync(`${repo}/${rel}`)) added.add(rel)
    else if (action.includes("삭제") && existsSync(`${repo}/${rel}`)) removed.add(rel)
  }
  const dirs = new Map<string, string[]>()
  for (const rel of added) {
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""
    if (!dirs.has(dir)) dirs.set(dir, [])
    dirs.get(dir)!.push(rel)
  }
  for (const dir of [...dirs.keys()].sort(pyStrCompare)) {
    let current: string[] = []
    try {
      current = readdirSync(`${repo}/${dir}`)
        .map((name) => (dir ? `${dir}/${name}` : name))
        .filter((rel) => target(rel) && !isDirectory(`${repo}/${rel}`))
    } catch {
      // 아직 없는 폴더다
    }
    const now = current.length
    const planned = dirs.get(dir)!.length
    const gone = current.filter((rel) => removed.has(rel)).length
    const total = now + planned - gone
    if (total > cap) {
      const minus = gone ? `를 더하고 삭제 ${gone}개를 빼면` : "를 더하면"
      warnings.push(
        `${path} — ${dir || "."} 바로 아래 클래스 파일이 지금 ${now}개에 계획의 신규 ${planned}개${minus} ${total}개로 저장소의 패키지 클래스 상한(${cap}개, ${source})을 넘는다. 값과 인터페이스를 하위 패키지로 옮기거나 클래스를 묶을지 계획에서 정한다`,
      )
    }
  }
}

const SIZE_CHECK_SCRIPT = "크기 검사 스크립트"
// node 로 부르는 스크립트다. 그 외 경로는 bash 로 부른다
const NODE_SCRIPT = /\.(?:[cm]?[jt]sx?)$/

// 계획 폴더의 마지막 이름이 plan 접두사와 맞으면 그 하위 프로젝트다.
// tasks/fe-plan027-login 의 첫 디렉터리는 하위 프로젝트가 아니므로 경로만으로는 못 고른다.
function planOverlaySub(repo: string, planRel: string): string | null {
  const plan =
    planRel
      .split("/")
      .filter((part) => part !== "")
      .at(-1) ?? ""
  const [found] = resolveTargets(repo, repo, subprojects(repo), null, plan || null, [planRel])
  return found.length === 1 ? found[0] : null
}

// 오버레이의 크기 검사 스크립트를 계획 폴더 인자로 부른다. 표준 출력의 빈 줄이 아닌 한 줄이 경고 하나다.
// 종료 코드가 0 이 아니면 검사를 마치지 못한 사실을 경고로 더한다. 계획 검사의 위반으로는 세지 않는다.
// 스크립트가 없으면 아무 것도 하지 않는다. 경로가 저장소 밖이거나 파일이 없으면 실행하지 않고 경고한다
export function checkPlanSizeScript(repo: string, planRel: string, warnings: string[]): void {
  const sub = planOverlaySub(repo, planRel)
  const [value, source] = overlayValues.lookup(repo, ["plan"], SIZE_CHECK_SCRIPT, sub)
  if (value === null) return
  for (const script of overlayValues.codes(value)) {
    if (script.startsWith("/") || script.split("/").includes("..")) {
      warnings.push(`${source} — 「${SIZE_CHECK_SCRIPT}」 는 저장소 루트 아래 경로여야 한다: ${script}`)
      continue
    }
    const abs = pjoin(repo, script)
    if (!isFile(abs)) {
      warnings.push(`${source} — 「${SIZE_CHECK_SCRIPT}」 파일이 없다: ${script}`)
      continue
    }
    const argv = NODE_SCRIPT.test(script) ? [process.execPath, abs, planRel] : ["bash", abs, planRel]
    const done = spawnSync(argv[0], argv.slice(1), { cwd: repo, encoding: "utf8" })
    const stdout = typeof done.stdout === "string" ? done.stdout : ""
    for (const line of pySplitLines(normalizeNewlines(stdout))) {
      const text = pyStrip(line)
      if (text) warnings.push(text)
    }
    if (done.status === 0) continue
    const stderr = typeof done.stderr === "string" ? done.stderr : ""
    const reason = pyStrip(stderr)
      .split("\n")
      .map((line) => pyStrip(line))
      .find((line) => line !== "")
    const status = done.status === null ? "실행하지 못함" : `종료 코드 ${done.status}`
    warnings.push(`${planRel} — 크기 검사 스크립트 ${script} 가 ${status} 이다${reason ? `: ${reason}` : ""}`)
  }
}

// 레포 설정의 PR 변경 파일 상한, 파일 길이 상한, PR 줄 수 상한, 패키지 클래스 상한을 읽는다. 없으면 null, 읽지 못하면 경고를 남기고 null 이다
function repoLimits(repo: string, planDir: string, warnings: string[]): [Limit | null, [number, string[], string] | null, Limit | null, string[], [number, string[], string] | null] {
  // 크기 검사와 같이 계획 이름으로 고른다. tasks/fe-plan027-login 의 첫 폴더는 하위 프로젝트가 아니다.
  const sub = planOverlaySub(repo, planDir)
  const skills = ["plan"]
  let files: Limit | null = null
  let length: [number, string[], string] | null = null
  let lines: Limit | null = null
  let [value, source] = overlayValues.lookup(repo, skills, "PR 변경 파일 상한", sub)
  if (value !== null) {
    try {
      files = [overlayValues.number(repo, value), source!]
    } catch (error) {
      if (!(error instanceof ValueError)) throw error
      warnings.push(`${source} — 「PR 변경 파일 상한」 을 읽지 못해 기본 기준(${MAX_CHANGED_FILES}개)을 쓴다: ${error.message}`)
    }
  }
  ;[value, source] = overlayValues.lookup(repo, skills, "파일 길이 상한", sub)
  if (value !== null) {
    let cap: number | null = null
    try {
      cap = overlayValues.number(repo, value)
    } catch (error) {
      if (!(error instanceof ValueError)) throw error
      warnings.push(`${source} — 「파일 길이 상한」 을 읽지 못해 파일 길이를 보지 않는다: ${error.message}`)
    }
    if (cap !== null) {
      const [globs] = overlayValues.lookup(repo, skills, "파일 길이 대상", sub)
      length = [cap, globs ? overlayValues.codes(globs) : [], source!]
    }
  }
  ;[value, source] = overlayValues.lookup(repo, skills, "PR 줄 수 상한", sub)
  if (value !== null) {
    try {
      lines = [overlayValues.number(repo, value), source!]
    } catch (error) {
      if (!(error instanceof ValueError)) throw error
      warnings.push(`${source} — 「PR 줄 수 상한」 을 읽지 못해 줄 수 상한을 보지 않는다: ${error.message}`)
    }
  }
  const [core] = overlayValues.lookup(repo, skills, "PR 줄 수 운영 코드", sub)
  let classes: [number, string[], string] | null = null
  ;[value, source] = overlayValues.lookup(repo, skills, "패키지 클래스 상한", sub)
  if (value !== null) {
    const [globs] = overlayValues.lookup(repo, skills, "패키지 클래스 대상", sub)
    try {
      const cap = overlayValues.number(repo, value)
      if (globs) classes = [cap, overlayValues.codes(globs), source!]
      else warnings.push(`${source} — 「패키지 클래스 대상」 이 없어 패키지 클래스 수를 보지 않는다. 상한을 적용할 클래스 파일 glob 을 함께 적는다`)
    } catch (error) {
      if (!(error instanceof ValueError)) throw error
      warnings.push(`${source} — 「패키지 클래스 상한」 을 읽지 못해 패키지 클래스 수를 보지 않는다: ${error.message}`)
    }
  }
  return [files, length, lines, core ? overlayValues.codes(core) : [], classes]
}

// 같은 접두사와 번호를 쓰는 다른 계획 디렉터리를 찾는다.
//
// 다른 브랜치에서 만든 계획은 작업 트리에 없으므로 브랜치마다 ls-tree 로 본다.
// 번호는 앞의 0 을 떼고 비교한다. `plan012` 와 `plan12` 는 같은 번호다.
// 검사하는 계획이 커밋 전이면 지금 만드는 중이라 번호를 바꿀 수 있어 위반으로 낸다.
// 이미 커밋된 계획이면 phase 가 진행 중일 수 있어 경고로만 낸다. 폴더 이름을 바꾸면 진행 중인 일이 깨진다
function checkPlanNumber(repo: string, tasksDir: string, plan: string, out: string[], warnings: string[]): void {
  const mine = PLAN_NUMBER.exec(plan)
  if (!mine) return
  const where = new Map<string, string[]>()
  const add = (name: string, place: string) => {
    if (!where.has(name)) where.set(name, [])
    where.get(name)!.push(place)
  }
  const local = pjoin(repo, tasksDir)
  const localPath = `${repo}/${tasksDir}`
  try {
    if (statSync(localPath).isDirectory()) {
      for (const child of readdirSync(localPath)) if (isDirectory(`${localPath}/${child}`)) add(child, "작업 트리")
    }
  } catch {
    // 작업 트리에 계획 폴더가 없다
  }
  // `refs/remotes/origin/HEAD` 는 짧은 이름이 `origin` 이라 전체 이름에서 HEAD 를 제외한 뒤 줄인다
  const refs = capture(["git", "-C", repo, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"])
  for (const full of refs.code === 0 ? refs.stdout.split(pyre(/\s+/)).filter(Boolean) : []) {
    if (full.endsWith("/HEAD")) continue
    const ref = full.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, "")
    const tree = capture(["git", "-C", repo, "ls-tree", "-d", "-z", "--name-only", ref, `${tasksDir}/`])
    for (const name of tree.stdout.split("\0").filter(Boolean)) add(name.slice(name.lastIndexOf("/") + 1), ref)
  }
  // 그 계획을 처음 더한 커밋의 날짜. 아직 커밋하지 않았으면 null 이다
  const added = (name: string): string | null => {
    const log = capture(["git", "-C", repo, "log", "--all", "--diff-filter=A", "--format=%cs", "--", `${tasksDir}/${name}`])
    const dates = log.code === 0 ? log.stdout.split(pyre(/\s+/)).filter(Boolean) : []
    return dates.length ? dates.at(-1)! : null
  }
  for (const [name, places] of [...where].sort((a, b) => pyStrCompare(a[0], b[0]))) {
    const other = PLAN_NUMBER.exec(name)
    if (name !== plan && other && other[1] === mine[1] && pyInt(other[2]) === pyInt(mine[2])) {
      const theirs = added(name)
      const ours = added(plan)
      const shown = [...new Set(places)].sort(pyStrCompare)
      const whereText = shown.slice(0, 3).join(", ") + (shown.length > 3 ? ` 외 ${shown.length - 3}곳` : "")
      const found = `${pjoin(local, plan)} — 계획 번호가 겹친다: ${name} (${whereText}, ${theirs ?? "커밋 전"} 추가). 이 계획은 ${ours ?? "커밋 전"} 추가`
      if (ours === null) out.push(`${found}. 이 계획의 번호를 plan_number.ts 의 다음 번호로 바꾼다`)
      else warnings.push(`${found}. 이미 커밋된 계획이라 이름은 그대로 두고, 보고에서 계획 이름을 붙인다`)
    }
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// 번들 스크립트 경로와 실행할 저장소를 혼동하는 블록만 검사한다
function checkBashCwd(path: string, text: string, out: string[]): void {
  for (const { start, language, body } of codeBlocks(text)) {
    if (["bash", "sh", "shell", "zsh"].includes(language) && BUNDLE.test(body)) {
      if (!pyre(/(?<![^\n])\s*# cwd:/).test(body)) out.push(`${path}:${start} — 스킬 번들 명령의 cwd 주석 누락`)
    }
  }
}

// 「전체 삭제」 류가 범위 지시로 쓰였는지 본다. 뒤에 명사가 이어진 수식어는 뺀다
export function vagueScope(line: string): boolean {
  for (const m of line.matchAll(VAGUE_SCOPE)) {
    const tail = line.slice(m.index! + m[0].length)
    if (!pyStrip(tail) || !pyre(/^\s*[가-힣]/).test(tail) || VAGUE_SCOPE_TAIL.test(tail)) return true
  }
  return false
}

// 코드 블록 밖의 산문만 낸다. 「의도 메모」 절과 첫 절 이전의 머리말은 뺀다.
//
// 의도 메모를 빼는 이유는 설계 근거를 적는 절이라 「직접 확인」 같은 표현이
// 자연스럽게 나오기 때문이다. 그것까지 잡으면 글을 규칙에 맞춰 비틀게 되고,
// 정작 검증 기준의 결함은 그대로 남는다.
//
// 뺄 절을 하나만 지정한다. 볼 절을 열거하면 작업 항목처럼 자동 실행이 실제로
// 끊기는 자리를 놓친다. 사람 의존 지시는 검증 절보다 작업 항목에 더 자주 들어간다
export function iterProse(text: string): [number, string][] {
  let skip = true // 첫 "## " 이전은 phase 를 소개하는 문장이라 뺀다
  const out: [number, string][] = []
  for (const { n, line, kind } of fences(text)) {
    if (kind !== "text") continue
    if (line.startsWith("## ")) {
      skip = line.includes("의도 메모")
      continue
    }
    if (!skip) out.push([n, line])
  }
  return out
}

// 브라우저·외부 서비스 테스트의 기본 경로다. 저장소 설정이 있으면 그 목록으로 대체한다.
const DEFAULT_SLOW_E2E = ["**/e2e/**/*.spec.*", "**/e2e/**/*.test.*", "**/playwright/**/*.spec.*", "**/playwright/**/*.test.*", "**/*.e2e.*"]

function slowE2e(rel: string, repo: string, warnings: string[]): boolean {
  const [value, source] = overlayValues.lookup(repo, ["plan"], "느린 e2e", overlayValues.targets(repo, [rel])[0])
  const patterns = value ? overlayValues.codes(value) : DEFAULT_SLOW_E2E
  if (patterns.length === 1 && patterns[0] === "없음") return false
  for (const pattern of patterns) {
    if (/[/*]/.test(pattern)) continue
    const warning = `${source} — 느린 e2e 값에 경로나 glob 표시(/, *)가 없다: ${pattern} (제외를 끄려면 없음만 적는다)`
    if (!warnings.includes(warning)) warnings.push(warning)
  }
  return patterns.some((pattern) => matches(rel.replace(/^\.\//, ""), pattern))
}

// 같은 phase 의 테스트 작업과 실행 지시를 본다. 작업 순서는 강제하지 않는다
// phase 의 `**테스트 예외**: <사유>` 줄이다. 줄이 없으면 null, 사유가 비면 빈 문자열이다. 코드 블록 안은 보지 않는다
export function testException(text: string): string | null {
  for (const { line, kind } of fences(text)) {
    if (kind !== "text") continue
    const found = /^\s*\*\*테스트 예외\*\*\s*:(.*)$/.exec(line)
    if (found) return pyStrip(found[1])
  }
  return null
}

export function checkPhasePrompt(
  path: string,
  rawText: string,
  out: string[],
  entries: Entry[] = [],
  repo: string = process.cwd(),
  warnings: string[] = [],
  isLastPhase = true,
  deferredSlowE2e: Set<string> = new Set(),
): void {
  const text = withoutComments(rawText)
  // 문단은 빈 줄에서 끝난다. 주석만 든 줄을 빈 줄로 남기면 그 자리에서 끊긴다
  const evidenceText = withoutCommentLines(rawText)
  const context = section(evidenceText, "컨텍스트") || evidenceText
  const evidence = pyre(/\*\*근거 문서\*\*\s*:([\s\S]*?)(?=\n\s*\n|$)/).exec(context)
  const docs = evidence ? [...evidence[1].matchAll(DOC_PATH)].map((m) => m[1]) : []
  if (!evidence || docs.length === 0) out.push(`${path} — 근거 문서에 docs/ 경로가 없다`)
  else {
    for (const rel of docs) if (!isFile(`${repo}/${rel}`)) out.push(`${path} — 근거 문서가 없는 경로를 가리킨다: ${rel}`)
  }
  const work = section(text, "작업 항목")
  const validation = section(text, "검증")
  if (!fences(work).some(({ line, kind }) => kind === "text" && /^### ./.test(line))) out.push(`${path} — 작업 항목이 없다`)
  const numbered = shellCommands(validation)
  const commands = numbered.map((c) => c.command)
  const lineNumbers = numbered.map((c) => c.line)
  const cwds = commandCwds(commands, lineNumbers)
  const runnerPairs = commands.map((command, i) => [command, cwds[i]] as [Command, string]).filter(([command, cwd]) => testCommand(command, entries, repo, cwd))
  const runners = runnerPairs.map(([command]) => command)
  const runnerCwds = runnerPairs.map(([, cwd]) => cwd)
  if (commands.length === 0) {
    out.push(`${path} — 검증 절에 실행할 명령이 없다 (명령은 bash 코드 블록에 적는다. 목록이나 인라인 코드로 적은 명령은 읽지 않는다)`)
  } else if (runners.length === 0) {
    const unknown = commands.filter((command) => classify(command, entries, repo) === "unknown")
    if (unknown.length) warnings.push(`${path} — 테스트 실행 여부를 판정하지 못한 명령이다. 테스트를 실행하는지 직접 확인한다: ${unknown[0].join(" ")}`)
    else {
      const listed = commands.find((command, i) => {
        const [program] = runnerCall(unwrap(command))
        return (TEST_RUNNERS.has(program) || NO_RUN_OPTIONS.has(program) || VALUE_OPTIONS.has(program)) && skipsExecution(unwrap(command), repo, cwds[i])
      })
      const hint = listed ? `. 테스트를 돌리지 않는 옵션이나 하위 명령을 뺀다: ${listed.join(" ")}` : ""
      out.push(`${path} — 검증 절에 테스트 실행 명령이 없다 (lint/grep/echo 만으로 완료할 수 없다)${hint}`)
    }
  }
  checkBunDotPaths(path, commands, out)
  checkUnittestDotPaths(path, commands, out)
  checkForbiddenGrepPaths(path, commands, entries, warnings)
  checkPythonTestNames(path, commands, cwds, entries, out)
  checkRemoteCommands(path, commands, warnings)
  checkContractCommands(path, commands, cwds, entries, repo, out)
  checkKoreanCommands(path, commands, cwds, entries, repo, warnings)
  checkIntegrationFilters(path, commands, entries, repo, warnings)

  const runs = (part: string) => {
    const chain = commandsOf(`\`\`\`bash\n${part}\n\`\`\``)
    const dirs = commandCwds(chain)
    return chain.some((command, i) => testCommand(command, entries, repo, dirs[i]))
  }

  const isTestRun = (command: Command, cwd: string) => testCommand(command, entries, repo, cwd)
  for (const { language, body } of codeBlocks(validation)) {
    if (!SHELL.has(language)) continue
    warnings.push(...exitCodeMasking(path, body))
    const lines = logicalLines(body)
    const block = lines.map((line) => commandsOf(`\`\`\`bash\n${line}\n\`\`\``))
    const errexit = block.flat().some(stopsOnError)
    const pipefail = pyre(/set\s+-[A-Za-z]*o\s+pipefail/).test(body)
    for (const [i, line] of lines.entries()) {
      if ((pyre(/\|\|\s*(?:true|:|exit\s+0)(?:\s|;|$)/).test(line) && runs(line.split("||")[0])) || hidesFailure(line, isTestRun, errexit, block.slice(i + 1).flat()))
        out.push(`${path} — 테스트 실패를 무시하는 명령: ${pyStrip(line)} (테스트가 실패하면 줄도 실패하게 테스트 뒤의 \`|| true\`, \`|| echo\`, \`; true\` 같은 꼬리를 뺀다)`)
      const pipes = line.split(/(?<!\|)\|(?!\|)/)
      if (!pipefail && pipes.length > 1 && pyre(/^\s*tee(?![\p{L}\p{N}_])/u).test(pipes.at(-1)!) && runs(pipes[0])) {
        warnings.push(`${path} — pipefail 없이 tee 로 넘기면 테스트 실패 종료 코드가 사라진다: ${pyStrip(line)}`)
      }
    }
  }
  for (const [, line] of iterProse(`## 작업 항목\n${work}\n## 검증\n${validation}`)) {
    if (DEFER_TEST.test(line) && !NOT_DEFERRED.test(line)) out.push(`${path} — 테스트를 다른 phase 로 미루는 지시: ${pyStrip(line)}`)
  }
  const changedCode = entries.filter(([rel, action]) => action !== "삭제" && CODE_SUFFIXES.has(pathSuffix(rel)) && !isTest(rel)).map(([rel]) => rel)
  const changedTests = entries.filter(([rel, action]) => action !== "삭제" && isTest(rel)).map(([rel]) => rel)
  const prose = iterProse(`## 작업 항목\n${work}`)
    .map(([, line]) => line)
    .join("\n")
  const references = [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1])
  const testReferences = references.filter((ref) => isTest(ref) || /(?:Test|Tests|Spec)$/.test(ref))
  const declaredTests = changedTests.filter((rel) => references.some((ref) => ref === rel || [pathName(rel), pathStem(rel)].includes(pathName(ref))) || (isGlob(rel) && testReferences.length > 0))
  // 인자 경로는 같은 줄의 `cd <dir> &&` 를 반영한 저장소 루트 기준으로도 변경 파일과 대조한다
  const checkedScript = runners.some((command, i) =>
    command.some(
      (arg) => !/^[/-]/.test(arg) && work.includes(arg) && (changedCode.includes(arg.startsWith("./") ? arg.slice(2) : arg) || changedCode.includes(posixNormpath(posixJoin(runnerCwds[i], arg)))),
    ),
  )
  if (changedCode.length && declaredTests.length === 0 && !checkedScript) {
    // 어느 변경 파일 때문에 걸렸는지 보여 준다. glob 이 코드로 잡혔는지 테스트로 안 잡혔는지 가려야 한다
    const shown = changedCode.slice(0, CALLER_LIMIT).join(", ") + (changedCode.length > CALLER_LIMIT ? ` 외 ${changedCode.length - CALLER_LIMIT}개` : "")
    const message = `${path} — 코드 변경을 검증할 테스트 파일 또는 검증 스크립트 작업이 같은 phase 에 없다 (코드로 센 변경 파일: ${shown})`
    // 클래스 이름만 바꾸는 것처럼 새 테스트가 필요 없는 phase 는 사유를 적어 경고로 낮춘다. 사유는 리뷰가 본다
    const reason = testException(text)
    if (reason) warnings.push(`${message}. 테스트 예외로 경고로 낮췄다: ${reason}`)
    else out.push(`${message}${reason === "" ? ". 테스트 예외 줄에 사유가 비었다" : ""}`)
  }
  const targeted: string[] = []
  const pythonTargets: string[] = []
  for (const [command, cwd] of runnerPairs) {
    const pythonPaths = directPythonPaths(command, cwd).filter(isTest)
    if (pythonPaths.length) {
      pythonTargets.push(...pythonPaths)
      continue
    }
    const subcommand = testSubcommandPaths(command, cwd, entries, repo)
    if (subcommand?.unresolved.length) warnings.push(`${path} — 테스트 명령이 실행할 경로를 판정하지 못했다. 작업 항목의 테스트를 실행하는지 직접 확인한다: ${command.join(" ")}`)
    targeted.push(...(subcommand?.paths ?? testPathArgs(command)))
  }
  // 디렉터리 인자는 `cd <dir> &&` 를 반영한 저장소 루트 기준 경로로도 대조한다
  const directories: string[] = []
  commands.forEach((command, i) => {
    if (testCommand(command, entries, repo) && recursiveDirectoryRunner(command, entries, repo)) {
      for (const arg of directoryArgs(command, entries, repo)) if (!/^[/-]/.test(arg)) directories.push(posixNormpath(posixJoin(cwds[i], arg)))
    }
  })
  // 실행기를 바로 부르거나 옮긴 폴더의 스크립트로 부른 명령이 위치 인자로 정한 범위다. 범위를 정하지 않은 명령은 null 이다
  const unclear = unclearCwds(numbered)
  const filters = commands.flatMap((command, i) => {
    // 테스트를 돌릴 수도 있는 다른 명령이 있으면 작업 항목의 테스트를 실행하지 않는다고 단정하지 않는다
    if (!testCommand(command, entries, repo, cwds[i])) return mayRunTests(command, cwds[i], repo) ? [null] : []
    if (!testCommand(command, entries, repo)) return [unclear[i] ? null : scriptFilter(command, cwds[i], entries, repo)]
    const direct = unwrap(command)
    if (VALUE_OPTIONS.has(pathName(direct[0]))) return [null]
    // `uv run --directory web pytest` 처럼 감싼 명령이 작업 폴더를 옮길 수 있다
    const moved = command.slice(0, command.length - direct.length).some((arg) => /^(?:--directory|--prefix|--cwd|-C)(?:=|$)/.test(arg))
    return [positionalFilter(direct, cwds[i], unclear[i] || moved)]
  })
  const pluginDirs: string[] = []
  commands.forEach((command, i) => {
    const directory = pluginTestDir(command)
    if (directory !== null && !directory.startsWith("/")) pluginDirs.push(posixNormpath(posixJoin(cwds[i], directory)))
  })
  // 보조 파일은 그것을 쓰는 테스트가 실행한다. 어느 테스트가 쓰는지는 구현 전이라 알 수 없어 파일 단위로 대조하지 않는다
  const runnable = declaredTests.filter((rel) => {
    if (!runnableTest(rel)) return false
    if (!isLastPhase && slowE2e(rel, repo, warnings)) {
      deferredSlowE2e.add(rel)
      return false
    }
    return true
  })
  // 마지막 phase 의 변경 표에 다시 적지 않아도 앞 phase 에서 실행을 미룬 테스트를 대조한다.
  if (isLastPhase) runnable.push(...[...deferredSlowE2e].filter((rel) => !runnable.includes(rel)))
  // 범위를 정하지 않은 테스트 명령이 하나라도 있으면 그 명령이 작업 항목의 테스트를 실행할 수 있다
  const targets = targeted.length || pythonTargets.length || directories.length || pluginDirs.length
  const allFiltered = !targets && filters.length > 0 && filters.every((filter) => filter !== null)
  if (runnable.length && (targets || allFiltered) && !runners.some((command) => ["gradle", "gradlew", "mvn", "mvnw"].includes(pathName(command[0])))) {
    const hint = allFiltered ? `. 명령의 경로에 이 파일이나 그 폴더를 넣는다: ${runners.map((command) => command.join(" ")).join(", ")}` : ""
    for (const rel of runnable) {
      if (
        !filters.some((filter) => filter?.(rel)) &&
        !targeted.some((arg) => matches(rel, arg) || pathName(rel) === pathName(arg) || rel.startsWith(`${arg.replace(/\/+$/, "")}/`)) &&
        !pythonTargets.some((file) => matches(rel, file)) &&
        !directories.some((directory) => rel.startsWith(`${directory}/`)) &&
        !pluginDirs.some((directory) => under(rel, directory) && PLUGIN_TEST_SUFFIXES.some((s) => rel.endsWith(s)))
      ) {
        out.push(`${path} — 검증 명령이 작업 항목의 테스트를 실행하지 않는다: ${rel}${hint}`)
      }
    }
  }
  for (const command of runners) {
    if (repoTestRunnerArgs(unwrap(command)) !== null) continue
    if (command.some((arg) => (arg.startsWith("./") ? arg.slice(2) : arg).startsWith("scripts/")))
      warnings.push(`${path} — 저장소 스크립트의 테스트 범위와 실패 종료 코드는 직접 확인한다: ${command.join(" ")}`)
  }
}

function checkKoreanCommands(path: string, commands: Command[], cwds: string[], entries: Entry[], repo: string, warnings: string[]): void {
  const modified = entries.filter(([, action]) => action === "수정").map(([rel]) => rel)
  if (!modified.length) return
  commands.forEach((command, i) => {
    const [runner, script, ...args] = unwrap(command)
    if (!runner || pathName(runner) !== "node" || !script || !/(?:korean-check\/scripts|\$\{?KOREAN_CHECK_DIR\}?(?:\/scripts)?)\/check\.ts$/.test(script)) return
    if (args[0]?.startsWith("-")) return
    for (const arg of args) {
      if (!/\.mdx?$/i.test(arg)) continue
      const target = posixNormpath(pjoin(repo, cwds[i], arg))
      if (!modified.some((rel) => matches(target, pjoin(repo, rel)))) continue
      warnings.push(`${path} — korean-check 가 수정 문서 전체를 검사한다: ${arg}. --diff "$BASE" -- ${arg} 로 바뀐 줄을 검사한다`)
    }
  })
}

// 경로와 명령의 대응만 오버레이에서 읽는다. 명령은 실행하지 않는다.
function checkContractCommands(path: string, commands: Command[], cwds: string[], entries: Entry[], repo: string, out: string[]): void {
  const sources = new Map<string, string[]>()
  for (const [rel] of entries) {
    const [value] = overlayValues.lookup(repo, ["plan"], "계약 검증 규칙", overlayValues.targets(repo, [rel])[0])
    if (value) sources.set(value, [...(sources.get(value) ?? []), rel])
  }
  for (const [value, changed] of sources) {
    const config = overlayValues.codes(value)[0]
    if (isAbsolutePath(config) || config.split("/").includes("..")) throw new ValueError("계약 검증 규칙은 저장소 안 JSON 파일의 상대경로여야 한다")
    const rules: unknown = JSON.parse(readTextFile(pjoin(repo, config)))
    if (!Array.isArray(rules)) throw new ValueError(`${config}: 계약 검증 규칙은 배열이어야 한다`)
    for (const rule of rules) {
      const strings = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && pyStrip(s) !== "")
      if (!isRecord(rule) || !strings(rule.files) || !strings(rule.commands)) throw new ValueError(`${config}: 규칙마다 files glob 목록과 commands 명령 목록이 필요하다`)
      const patterns = rule.files
      const affected = changed.filter((rel) => patterns.some((pattern) => matches(rel, pattern) || (isGlob(rel) && matches(pattern, rel))))
      if (!affected.length) continue
      const expected = rule.commands.map((command) => {
        const parsed = commandsOf(`\`\`\`bash\n${command}\n\`\`\``)
        if (parsed.length !== 1 || !parsed[0].length) throw new ValueError(`${config}: commands 의 값 하나에는 명령 하나를 적는다`)
        return parsed[0]
      })
      const present = commands.some((command, i) =>
        expected.some((wanted) => {
          const actual = unwrap(command).slice()
          // cd 로 옮겨 실행한 상대 스크립트도 루트 기준 명령과 대조한다.
          if (actual[0]?.includes("/") && !isAbsolutePath(actual[0])) actual[0] = posixNormpath(posixJoin(cwds[i], actual[0]))
          const target = unwrap(wanted).slice()
          if (target[0]?.startsWith("./")) target[0] = target[0].slice(2)
          return actual.length === target.length && actual.every((arg, j) => arg === target[j])
        }),
      )
      if (!present) out.push(`${path} — 계약 파일 변경에 필요한 검증 명령이 없다: ${affected.join(", ")} (${rule.commands.join(" 또는 ")})`)
    }
  }
}

// 일반 Gradle test 의 필터가 통합 테스트를 골라도 태그 제외로 0건 실행될 수 있다.
// 기존 파일의 표지만 읽는다. 아직 없는 테스트와 실제 태그 제외 설정은 작성자가 확인한다.
function checkIntegrationFilters(path: string, commands: Command[], entries: Entry[], repo: string, warnings: string[]): void {
  const filtered = commands.map(unwrap).filter((command) => ["gradle", "gradlew"].includes(pathName(command[0] ?? "")) && command.some((arg) => /(?:^|:)test$/.test(arg)))
  if (!filtered.length) return
  const markers = new Map<string | null, string[]>()
  for (const sub of [null, ...subprojects(repo)]) {
    const [value] = overlayValues.lookup(repo, ["plan"], "통합 테스트 표지", sub)
    markers.set(sub, value ? overlayValues.codes(value) : [])
  }
  if (![...markers.values()].some((values) => values.length)) return
  const listed = capture(["git", "-C", repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard"])
  const files = listed.code === 0 ? listed.stdout.split("\0") : entries.flatMap(([rel]) => (isGlob(rel) ? globRel(repo, globPattern(rel)) : [rel]))
  for (const rel of new Set(files.filter((rel) => /\.(?:java|kt)$/.test(rel) && isFile(pjoin(repo, rel))))) {
    const first = rel.split("/")[0]
    const configured = markers.get(markers.has(first) ? first : null)!
    if (!configured.length) continue
    const source = readTextFile(pjoin(repo, rel)).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
    if (
      !configured.some((marker) =>
        source.split("\n").some((line) => {
          const trimmed = pyStrip(line)
          return trimmed.startsWith(marker) && !/[\p{L}\p{N}_$]/u.test(trimmed.slice(marker.length, marker.length + 1))
        }),
      )
    )
      continue
    const packageName = /^\s*package\s+([\w.]+)/m.exec(source)?.[1]
    const name = pathStem(rel)
    const fullName = packageName ? `${packageName}.${name}` : name
    for (const command of filtered) {
      const filters = command.flatMap((arg, i) => (arg === "--tests" ? [command[i + 1] ?? ""] : arg.startsWith("--tests=") ? [arg.slice(8)] : []))
      if (
        filters.some((filter) => {
          const classFilter = filter.includes(".") ? filter.slice(0, filter.lastIndexOf(".")) : filter
          return fnmatchcase(name, filter) || fnmatchcase(fullName, filter) || fnmatchcase(name, classFilter) || fnmatchcase(fullName, classFilter)
        })
      ) {
        warnings.push(`${path} — 통합 테스트 표지가 있는 ${rel} 을 일반 test 필터로 실행하면 제외되어 0건일 수 있다. 통합 테스트 실행 명령을 확인한다: ${command.join(" ")}`)
      }
    }
  }
}

// rel 이 저장소 루트 기준 directory 아래다. `.` 은 저장소 전체다
function under(rel: string, directory: string): boolean {
  return directory === "." || (rel.startsWith("./") ? rel.slice(2) : rel).startsWith(`${directory.replace(/\/+$/, "")}/`)
}

const MARKDOWN_LINK = pyre(/!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)]+)/g)
const REFERENCE_LINK = pyre(/^ {0,3}\[(?!\^)[^\]\n]+\]:\s*(<[^>\n]+>|\S+)/)

// phase 안 Markdown 상대 링크를 그 파일 위치 기준으로 풀어 없는 파일이면 위반으로 낸다.
//
// 저장소의 문서 링크 검사기가 같은 기준으로 풀기 때문에, 계획서에서 ADR 이나 docs 를 가리키는
// 링크가 깨지면 계획을 커밋한 뒤 그 검사가 실패한다. 코드 블록과 코드 스팬 안은 보지 않는다
function checkRelativeLinks(path: string, text: string, repo: string, out: string[]): void {
  const base = pathParent(isAbsolutePath(path) ? path : pjoin(repo, path))
  for (const { n, line, kind } of fences(text)) {
    if (kind !== "text") continue
    const prose = line.replace(/(`+).*?\1/g, "")
    const found = [...prose.matchAll(MARKDOWN_LINK)].map((m) => m[1])
    const reference = REFERENCE_LINK.exec(prose)
    if (reference) found.push(reference[1])
    for (const raw of found) {
      const target = raw.replace(/^[<>]+|[<>]+$/g, "")
      const url = urlsplitPath(target)
      if (url.scheme || url.netloc || !url.path || url.path.startsWith("/")) continue
      if (!existsSync(`${base}/${unquote(url.path)}`)) {
        out.push(`${path}:${n} — 링크 대상 파일이 없다: ${target} (${pathName(path)} 위치 기준). 경로를 이 파일 기준 상대 경로로 고치거나, 링크 대신 백틱 경로로 쓴다`)
      }
    }
  }
}

// 셸 블록의 `sed ... \b` 도 산문과 같이 본다. BSD sed 는 `\b` 를 모른다
function checkCodeSed(path: string, text: string, out: string[]): void {
  for (const { n, line, kind, language } of fences(text)) {
    if (kind === "code" && SHELL.has(language) && BSD_SED.test(line)) out.push(`${path}:${n} — BSD sed 에서 동작하지 않는 \\b: ${pyStrip(line)}`)
  }
}

// 추가 낱말은 명령 없는 검증 절에 한정해 설계 설명의 오탐을 피한다
function checkHumanVerification(path: string, text: string, out: string[]): void {
  const validation = section(text, "검증")
  if (shellCommands(validation).length === 0) {
    for (const [, line] of iterProse(`## 검증\n${validation}`)) {
      if (HUMAN_ONLY.test(line)) out.push(`${path} — 명령 없는 사람 의존 검증: ${pyStrip(line)}`)
    }
  }
}

// 작업 항목이 함수를 가리키는 형태다. `save()`, `save(user)`, `Repo.save()` 의 마지막 이름을 잡는다
const CALL_REFERENCE = /`(?:[A-Za-z_][\p{L}\p{N}_]*[.:#]+)*([A-Za-z_][\p{L}\p{N}_]*)\([^`]*\)`/gu
const CALLER_LIMIT = 5
// 이름이 이만큼 짧으면(`of`, `now`) 낱말 grep 이 어느 함수의 호출자인지 가리지 못해 건너뛴다
const MIN_CALL_NAME_LENGTH = 4
// 일치 파일이 이 수를 넘으면 `save`, `record` 처럼 어느 저장소에나 있는 이름이다. 파일 목록 대신 한 줄로 줄인다
const COMMON_CALLER_COUNT = 30
// 어느 저장소에나 있는 이름이라 호출자 경고가 거의 모든 파일을 가리킨다(실측: 경고 28건 중 23건).
// 낱말로 grep 하는 한 어느 함수의 호출자인지 가릴 수 없어 건너뛴다. 저장소 고유 이름은 넣지 않는다
const COMMON_CALL_NAMES = new Set([
  "print",
  "println",
  "printf",
  "len",
  "str",
  "int",
  "float",
  "bool",
  "list",
  "dict",
  "set",
  "get",
  "map",
  "filter",
  "reduce",
  "forEach",
  "push",
  "pop",
  "append",
  "join",
  "split",
  "keys",
  "values",
  "items",
  "open",
  "close",
  "read",
  "write",
  "log",
  "format",
  "init",
  "main",
  "run",
  "test",
  "then",
  "catch",
  "parse",
  "toString",
  "equals",
  "hashCode",
  "size",
  "length",
  "min",
  "max",
  "range",
  "sorted",
  "sort",
  "isinstance",
  "super",
  "require",
  "assert",
  "expect",
])

// name 을 낱말로 담은 코드 파일을 낸다. git 저장소가 아니면 빈 목록이다
function gitGrepFiles(repo: string, name: string, exclude: Set<string>): string[] {
  const done = capture(["git", "-C", repo, "grep", "-l", "-w", "-F", "-e", name])
  if (done.code !== 0 && done.code !== 1) return []
  const prefixes = excludePrefixes(exclude)
  return pySplitLines(done.stdout)
    .map(gitPath)
    .filter((rel) => CODE_SUFFIXES.has(pathSuffix(rel)) && !exclude.has(rel) && !prefixes.some((p) => rel.startsWith(p)))
}

const excludePrefixes = (exclude: Set<string>) => [...exclude].filter((rel) => !pathSuffix(rel)).map((rel) => `${rel.replace(/\/+$/, "")}/`)

// 클래스나 객체의 직속 멤버 이름을 찾는다. 중첩된 지역 함수는 뺀다
function jsMembers(source: string, opening: number): Set<string> {
  let depth = 1
  let end = opening + 1
  while (end < source.length && depth) {
    depth += Number(source[end] === "{") - Number(source[end] === "}")
    end += 1
  }
  const body = source.slice(opening + 1, end - 1)
  const depths: number[] = []
  depth = 0
  for (const char of body) {
    // 코드 포인트마다가 아니라 UTF-16 단위마다 쌓는다. 인덱스가 정규식 결과와 같은 단위여야 한다
    for (let k = 0; k < char.length; k++) depths.push(depth)
    depth += Number("{([".includes(char)) - Number("})]".includes(char))
  }
  const members = new Set<string>()
  const pattern = new PyRegExp("(?:(?<![^])|[;,\\n}])\\s*(?:(?:public|static|async|get|set|readonly|abstract|declare)\\s+)*([A-Za-z_$][\\p{L}\\p{N}_$]*)\\s*(?=[(:=,]|(?![^]))", "dgu")
  for (const match of body.matchAll(pattern)) {
    if (depths[match.indices![1][0]] === 0) members.add(match[1])
  }
  return members
}

const IDENTIFIER = "[A-Za-z_$][\\p{L}\\p{N}_$]*"
const WORD_BEFORE = "(?<![\\p{L}\\p{N}_])"
const WORD_AFTER = "(?![\\p{L}\\p{N}_])"
const LINE_END = "(?![^\\n])"

// TS/JS 는 export 한 이름만, 다른 언어는 기존 낱말 대조로 주인을 찾는다
export function ownsCallName(file: string, name: string): boolean {
  const raw = normalizeNewlines(readFileSync(file).toString("utf8").replaceAll("�", ""))
  if (![".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(pathSuffix(file))) {
    return new PyRegExp(`${WORD_BEFORE}${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${WORD_AFTER}`, "u").test(raw)
  }
  // 주석과 문자열 속 export 예시는 공개 선언이 아니다. 템플릿 문자열도 함께 뺀다
  const source = raw.replace(pyre(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<![\p{L}\p{N}_$])'(?:\\[^\n]|[^'\\\n])*'|"(?:\\[^\n]|[^"\\\n])*"|`(?:\\[^\n]|[^`\\])*`/gu), " ")
  const declarations = [
    ...source.matchAll(new PyRegExp(`${WORD_BEFORE}export\\s+(?:default\\s+)?(?:(?:async|abstract|declare)\\s+)*(?:function\\s*\\*?\\s*|const\\s+|let\\s+|var\\s+|class\\s+)(${IDENTIFIER})`, "gu")),
  ].map((m) => m[1])
  const defaults = [...source.matchAll(new PyRegExp(`${WORD_BEFORE}export\\s+default\\s+(${IDENTIFIER})\\s*(?=;|${LINE_END})`, "gu"))].map((m) => m[1])
  const exported = new Set([...declarations, ...defaults])
  const commonjs = "(?<![\\p{L}\\p{N}_$.])(?:module\\s*\\.\\s*exports|exports)"
  for (const m of source.matchAll(new PyRegExp(`${commonjs}\\s*\\.\\s*(${IDENTIFIER})\\s*=(?!=|>)`, "gu"))) exported.add(m[1])
  for (const m of source.matchAll(new PyRegExp(`${commonjs}\\s*=\\s*(${IDENTIFIER})\\s*(?=;|${LINE_END})`, "gu"))) exported.add(m[1])
  const containers = new Set(exported)
  for (const listing of source.matchAll(new PyRegExp(`${WORD_BEFORE}export\\s*\\{([^}]*)\\}`, "gu"))) {
    for (const item of listing[1].split(",")) {
      const match = new PyRegExp(`^\\s*(${IDENTIFIER})(?:\\s+as\\s+(${IDENTIFIER}))?\\s*$`, "u").exec(item)
      if (match) {
        exported.add(match[2] ?? match[1])
        containers.add(match[1])
      }
    }
  }
  for (const container of source.matchAll(new PyRegExp(`${WORD_BEFORE}(?:class\\s+(${IDENTIFIER})[^{;]*|(?:const|let|var)\\s+(${IDENTIFIER})\\s*=\\s*)\\{`, "gu"))) {
    if (containers.has(container[1] ?? container[2])) {
      if (jsMembers(source, container.index + container[0].length - 1).has(name)) return true
    }
  }
  for (const container of source.matchAll(new PyRegExp(`${WORD_BEFORE}export\\s+default\\s+(?:class\\s*)?\\{`, "gu"))) {
    if (jsMembers(source, container.index + container[0].length - 1).has(name)) return true
  }
  for (const container of source.matchAll(new PyRegExp(`${commonjs}\\s*=\\s*\\{`, "gu"))) {
    if (jsMembers(source, container.index + container[0].length - 1).has(name)) return true
  }
  return exported.has(name)
}

// 수정하는 함수의 호출자가 plan 의 변경 파일에 빠졌는지 본다.
//
// phaseEntries 는 [phase 경로, 작업 항목 절, 변경 파일 목록] 이다.
// 이름을 낱말로 grep 하므로 같은 이름의 다른 함수도 걸린다. 그래서 위반이 아니라 경고로 낸다.
// 호출자가 바꿀 필요가 없으면 그대로 두고, 바꿔야 하면 그 파일을 변경 파일 표에 넣는다
export function checkCallers(phaseEntries: [string, string, Entry[]][], repo: string, tasksDir: string, warnings: string[]): void {
  const planned = new Set(phaseEntries.flatMap(([, , entries]) => entries.map(([rel]) => rel)))
  planned.add(tasksDir)
  for (const [path, work, entries] of phaseEntries) {
    const modified = entries.filter(([rel, action]) => (action === "수정" || action === "삭제") && CODE_SUFFIXES.has(pathSuffix(rel)) && !isGlob(rel)).map(([rel]) => rel)
    if (modified.length === 0) continue
    const names = [...new Set([...work.matchAll(CALL_REFERENCE)].map((m) => m[1]).filter((n) => !COMMON_CALL_NAMES.has(n) && pyLen(n) >= MIN_CALL_NAME_LENGTH))]
    const tooCommon: string[] = []
    for (const name of names) {
      const owners = modified.filter((rel) => isFile(`${repo}/${rel}`) && ownsCallName(`${repo}/${rel}`, name))
      if (owners.length === 0) continue
      const callers = gitGrepFiles(repo, name, planned)
      if (callers.length > COMMON_CALLER_COUNT) tooCommon.push(`\`${name}\` ${callers.length}개`)
      else if (callers.length) {
        const shown = callers.slice(0, CALLER_LIMIT).join(", ") + (callers.length > CALLER_LIMIT ? ` 외 ${callers.length - CALLER_LIMIT}개` : "")
        warnings.push(`${path} — \`${name}\` 을 쓰는 파일이 plan 의 변경 파일에 없다: ${shown}. 시그니처나 동작이 바뀌어 고쳐야 하면 변경 파일 표에 넣는다`)
      }
    }
    if (tooCommon.length) {
      warnings.push(`${path} — 너무 흔한 이름이라 호출자를 가리지 못해 건너뛴다: ${tooCommon.join(", ")}. 호출부가 바뀌면 \`git grep\` 에 클래스 이름을 함께 줘서 직접 찾는다`)
    }
  }
}

// Git 추적 테스트만 한 번 grep 한다. 파일 이름이 나온 후보만 읽고, 후보가 많으면 수동 확인으로 돌려
// 큰 저장소의 모든 소스나 모든 테스트 본문을 매 phase 마다 읽지 않는다.
const IMPORT_TEST_LIMIT = 200
const IMPORT_TEST_PATHS = [
  "*.test.*",
  "*.spec.*",
  "test_*",
  "test-*",
  "*Test.*",
  "test/*",
  "tests/*",
  "__tests__/*",
  "spec/*",
  "specs/*",
  "*/test/*",
  "*/tests/*",
  "*/__tests__/*",
  "*/spec/*",
  "*/specs/*",
]

function importedModules(code: string): string[] {
  const modules = [...code.matchAll(/\b(?:from\s+|import\s*|require\s*\(\s*|import\s*\(\s*)['"]([^'"\n]+)['"]/g)].map((match) => match[1])
  // Python/Java/Kotlin 의 import 는 따옴표가 없다.
  for (const match of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+))/gm)) modules.push((match[1] ?? match[2]).replaceAll(".", "/"))
  return modules
}

function importsSource(test: string, source: string, modules: string[]): boolean {
  const stem = source.slice(0, -pathSuffix(source).length)
  const targets = stem.endsWith("/index") ? [stem, stem.slice(0, -"/index".length)] : [stem]
  return modules.some((module) => {
    const target = module.replace(/\.(?:tsx?|jsx?|mjs|cjs|py|java|kt)$/, "")
    if (target.startsWith(".")) return targets.includes(posix.normalize(posix.join(posix.dirname(test), target)))
    const alias = target.replace(/^[@~]\//, "")
    return alias.includes("/") && targets.some((value) => value === alias || value.endsWith(`/${alias}`))
  })
}

export function checkImportedTests(phaseEntries: [string, string, Entry[]][], repo: string, tasksDir: string, warnings: string[]): void {
  const planned = new Set(phaseEntries.flatMap(([, , entries]) => entries.map(([rel]) => rel)))
  const prefixes = excludePrefixes(planned.add(tasksDir))
  const plannedGlobs = [...planned].filter(isGlob)
  const modified = [
    ...new Set(
      phaseEntries.flatMap(([, , entries]) =>
        entries.filter(([rel, action]) => action === "수정" && CODE_SUFFIXES.has(pathSuffix(rel)) && !isTest(rel) && !isGlob(rel) && isFile(`${repo}/${rel}`)).map(([rel]) => rel),
      ),
    ),
  ]
  if (!modified.length) return
  // index 파일을 폴더 경로로 import 할 수 있으므로 부모 폴더 이름도 검색한다.
  const names = [...new Set(modified.flatMap((rel) => (pathStem(rel) === "index" ? ["index", posix.basename(posix.dirname(rel))] : [pathStem(rel)])))]
  const found = capture(["git", "-C", repo, "grep", "-l", "-F", ...names.flatMap((name) => ["-e", name]), "--", ...IMPORT_TEST_PATHS])
  if (found.code !== 0 && found.code !== 1) return
  const candidates = pySplitLines(found.stdout)
    .map(gitPath)
    .filter((rel) => isTest(rel) && CODE_SUFFIXES.has(pathSuffix(rel)) && !planned.has(rel) && !plannedGlobs.some((glob) => matches(rel, glob)) && !prefixes.some((p) => rel.startsWith(p)))
  if (candidates.length > IMPORT_TEST_LIMIT) {
    warnings.push(`${phaseEntries[0][0]} — 수정 파일을 import 하는 테스트 후보가 ${IMPORT_TEST_LIMIT}개를 넘어 자동 대조를 건너뛴다. 테스트 경로를 직접 찾아 변경 파일 표와 비교한다`)
    return
  }
  const imports = new Map<string, string[]>()
  for (const test of candidates) {
    try {
      imports.set(test, importedModules(readTextFile(`${repo}/${test}`)))
    } catch {
      warnings.push(`${phaseEntries[0][0]} — 테스트 파일을 읽지 못해 import 대조에서 건너뛴다: ${test}`)
    }
  }
  for (const [path, , entries] of phaseEntries) {
    for (const [source, action] of entries) {
      if (action !== "수정" || !modified.includes(source)) continue
      const tests = candidates.filter((test) => imports.has(test) && importsSource(test, source, imports.get(test)!))
      if (!tests.length) continue
      const shown = tests.slice(0, CALLER_LIMIT).join(", ") + (tests.length > CALLER_LIMIT ? ` 외 ${tests.length - CALLER_LIMIT}개` : "")
      warnings.push(`${path} — \`${source}\` 을 import 하는 테스트가 plan 의 변경 파일에 없다: ${shown}. 변경으로 깨질 테스트면 변경 파일 표에 넣는다`)
    }
  }
}

const USAGE = `usage: verify_task.ts [-h] [--require-verification] [--audit] [--staged PHASE] [--tasks-dir TASKS_DIR] [plan]

task 생성 직후 자동 검증. 사용법과 검사 항목은 이 파일 머리 주석이 설명한다.

positional arguments:
  plan

options:
  -h, --help            show this help message and exit
  --require-verification
                        새 기능 계획의 인수 검증 계획을 요구한다
  --audit               구현 후 문서 검사. 구현 전 파일 상태는 대조하지 않는다
  --staged PHASE        phase 변경 파일 목록과 git index 대조. PHASE 는 절대경로 또는
                        저장소 루트 기준 상대경로 (예: tasks/plan3-cancel/phase-01.md).
                        상대경로로 찾지 못하면 --tasks-dir 기준으로 찾는다
  --tasks-dir TASKS_DIR
                        계획서 디렉터리. 저장소 루트 기준 (기본값 tasks)
`

const STAGED_EXAMPLE = "--staged 는 phase 파일의 절대경로 또는 저장소 루트 기준 상대경로를 받는다 (예: --staged tasks/plan3-cancel/phase-01.md, 저장소 밖이면 --staged /path/to/plan/phase-01.md)"

// --staged 는 절대경로를 그대로 읽고, 상대경로는 저장소 루트와 --tasks-dir 순서로 찾는다
export function stagedPath(repo: string, value: string, tasksDir: string): string {
  const direct = pyPath(value)
  if (isFile(pjoin(repo, direct))) return direct
  const nested = posixNormpath(posixJoin(tasksDir, direct))
  if (isFile(pjoin(repo, nested))) return nested
  throw new ValueError(`phase 파일을 찾지 못했다: ${value} (${tasksDir}/ 아래도 찾았다). 지금 실행한 위치는 ${repo} 다. 저장소 루트에서 부른다. ${STAGED_EXAMPLE}`)
}

const SPEC: Spec = {
  options: [
    { name: "require-verification", value: false },
    { name: "audit", value: false },
    { name: "staged", value: true },
    { name: "tasks-dir", value: true },
  ],
  positionals: [{ name: "plan", nargs: "?" }],
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseCli(argv, SPEC)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    write(2, `${USAGE.split("\n")[0]}\nverify_task.ts: error: ${error.message}\n`)
    return 2
  }
  if (parsed.help) {
    write(1, USAGE)
    return 0
  }
  const plan = parsed.positionals.plan as string | undefined
  const stagedArg = parsed.options.staged as string | undefined
  const audit = parsed.options.audit === true
  const requireVerification = parsed.options["require-verification"] === true
  const tasksDir = (parsed.options["tasks-dir"] as string | undefined) ?? "tasks"
  if (Boolean(plan) === (stagedArg !== undefined) || (audit && stagedArg !== undefined) || (requireVerification && stagedArg !== undefined)) {
    write(2, `plan 또는 --staged PHASE 중 하나를 지정한다. ${STAGED_EXAMPLE}\n`)
    return 2
  }
  const repo = process.cwd()
  const out: string[] = []
  const warnings: string[] = []
  try {
    if (stagedArg !== undefined) {
      const staged = stagedPath(repo, stagedArg, tasksDir)
      checkStaged(staged, withoutComments(readTextFile(staged)), repo, out, warnings)
    } else {
      if (pathName(plan!) !== plan) throw new ValueError(`plan 은 ${tasksDir}/ 아래 디렉터리 이름이어야 한다`)
      const planDir = pjoin(repo, tasksDir, plan!)
      const phases = globRel(planDir, "phase-*.md")
        .map((name) => pjoin(planDir, name))
        .sort(pyStrCompare)
      if (phases.length === 0) throw new ValueError(`phase 파일 없음: ${planDir}`)
      checkIndex(`${planDir}/index.json`, plan!, phases, out)
      const index = JSON.parse(readTextFile(`${planDir}/index.json`)) as unknown
      if (isRecord(index)) {
        checkPrScope(`${planDir}/index.json`, index, out, warnings)
        // 기존 계획은 그대로 두고, 기능 계획만 스펙/요구사항 연결을 검사한다
        if ("spec" in index) {
          const checked = checkFeature([pyStrAny(index.spec), "--plan", `${planDir}/index.json`, ...(requireVerification ? ["--require-verification"] : [])], repo)
          if (checked.code) out.push(`${planDir} — 기능 계약 검사 실패: ${pyStrip(checked.stdout + checked.stderr)}`)
        } else if (requireVerification) out.push(`${planDir} — 인수 검증 계획 검사는 spec 이 있는 기능 계획에 적용한다`)
      }
      checkPlanNumber(repo, tasksDir, plan!, out, warnings)
      const remote = `${planDir}/${REMOTE_VERIFICATION_FILE}`
      if (isFile(remote)) checkRemoteVerification(remote, out, warnings)
      const virtual = new Map<string, boolean>()
      const created: string[] = []
      const phaseEntries: [string, string, Entry[]][] = []
      const allFiles = new Set<string>()
      const allEntries = new Set<string>()
      if (audit) warnings.push("구현 후 문서 검사: 신규/수정/삭제 파일의 구현 전 존재 조건은 대조하지 않는다")
      const deferredSlowE2e = new Set<string>()
      let policyPlanned = false
      for (const path of phases) {
        const rawText = readTextFile(path).replace(/^\uFEFF/, "")
        const text = withoutComments(rawText)
        const body = fences(text).filter(({ kind }) => kind === "text")
        for (const marker of REQUIRED_SECTIONS)
          if (!body.some(({ line }) => (marker.startsWith("#") ? line.startsWith(marker) : line.includes(marker)))) out.push(`${path} — 필수 섹션 누락: ${marker}`)
        const entries = manifest(path, text, out, warnings)
        for (const [rel, action] of entries) {
          allFiles.add(rel)
          allEntries.add(`${rel}\0${action}`)
        }
        policyPlanned ||= entries.some(([rel, action]) => rel === "scripts/repo-checks/runtime-policy.json" && (action === "수정" || action === "신규"))
        if (audit || !policyPlanned) checkNewJsPolicy(path, entries, repo, out, warnings)
        if (!audit) checkFileState(path, entries, repo, virtual, out, warnings, legacyManifest(text), created)
        checkBashCwd(path, text, out)
        for (const [n, line] of iterProse(text)) {
          if (vagueScope(line)) out.push(`${path}:${n} — 모호한 범위 지시: ${pyStrip(line)}`)
          if (HUMAN_CHECK.test(line)) out.push(`${path}:${n} — 사람 의존 검증: ${pyStrip(line)}`)
          if (BSD_SED.test(line)) out.push(`${path}:${n} — BSD sed 에서 동작하지 않는 \\b: ${pyStrip(line)}`)
        }
        checkCodeSed(path, text, out)
        checkRelativeLinks(path, text, repo, out)
        checkHumanVerification(path, text, out)
        checkPhasePrompt(path, rawText, out, entries, repo, warnings, path === phases.at(-1), deferredSlowE2e)
        phaseEntries.push([path, section(text, "작업 항목"), entries])
      }
      const testSink = isRecord(index) && typeof index.created_at === "string" && pyStrCompare(index.created_at, PR_SCOPE_FROM) >= 0 ? out : warnings
      const testEntries = phaseEntries.flatMap(([, , entries]) => entries)
      for (const phase of phases) {
        const text = withoutComments(readTextFile(phase))
        checkTestReferences(phase, section(text, "검증") + "\n" + section(text, "인수 검증 계획"), testEntries, repo, testSink)
      }
      if (isRecord(index) && typeof index.verification_plan === "string") {
        const verification = pjoin(planDir, index.verification_plan)
        if (isFile(verification) && !phases.includes(verification))
          checkTestReferences(verification, section(withoutComments(readTextFile(verification)), "인수 검증 계획"), testEntries, repo, testSink)
      }
      const planRel = `${tasksDir.replace(/\/+$/, "")}/${plan}`
      const [fileLimit, lengthLimit, lineLimit, coreGlobs, classLimit] = repoLimits(repo, planRel, warnings)
      const estimate = audit
        ? null
        : checkEstimatedSize(
            `${planDir}/index.json`,
            allEntries,
            repo,
            warnings,
            phaseEntries.map(([phase, , entries]) => [phase, entries]),
            coreGlobs,
          )
      if (estimate && lineLimit) {
        const found = lineLimitFinding(`${planDir}/index.json`, estimate, ...lineLimit)
        // 이 날짜 전에 만든 계획은 진행 중일 수 있어 상한을 넘어도 경고로만 낸다
        const current = isRecord(index) && typeof index.created_at === "string" && pyStrCompare(index.created_at, LINE_LIMIT_FROM) >= 0
        // 사람이 정한 크기 예외(index.json 의 size_exception)가 있으면 추정 오차로 생긴 초과를 경고로 낮춘다
        const exception = isRecord(index) && typeof index.size_exception === "string" ? pyStrip(index.size_exception) : ""
        if (found && found[0] === "violation" && exception) warnings.push(`${found[1]}. size_exception 으로 경고로 낮췄다: ${exception}`)
        else if (found) (found[0] === "violation" && current ? out : warnings).push(found[1])
      }
      checkChangedFileCount(
        `${planDir}/index.json`,
        allFiles,
        warnings,
        fileLimit,
        phaseEntries.map(([phase, , rels]) => [phase, new Set(rels.map(([rel]) => rel))] as [string, Set<string>]),
        planRel,
      )
      if (lengthLimit && !audit) checkFileLength(`${planDir}/index.json`, allEntries, repo, lengthLimit, warnings)
      if (classLimit && !audit) checkPackageSize(`${planDir}/index.json`, allEntries, repo, classLimit, warnings)
      if (!audit) {
        checkCallers(phaseEntries, repo, tasksDir, warnings)
        checkImportedTests(phaseEntries, repo, tasksDir, warnings)
        checkPlanSizeScript(repo, planRel, warnings)
      }
    }
  } catch (error) {
    if (!isExpected(error)) throw error
    write(2, `검사를 실행하지 못했다: ${error.message}\n`)
    return 2
  }
  write(1, `${[...out, ...warnings.map((w) => `경고: ${w}`), `위반 ${out.length}건, 경고 ${warnings.length}건`].join("\n")}\n`)
  return out.length ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
