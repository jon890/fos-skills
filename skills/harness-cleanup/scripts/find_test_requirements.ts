#!/usr/bin/env node
// 지우거나 이름을 바꾸려는 문자열을 저장소의 테스트가 요구하는지 찾는다.
//
// 제목이나 문장을 빼거나 바꾸기 전에 그 문자열을 넘긴다.
// 찾으면 그 위치가 「테스트가 요구」 근거다. 그 테스트도 함께 고친다.
// 탐색 대상은 테스트 폴더와 테스트 파일 이름 규칙에 맞는 파일, CI 설정(`.github/workflows/*.yml`), `scripts/validate*` 다.
// `tests/data/` 같은 fixture 폴더도 읽는다.
//
// 후보 파일은 git 저장소면 `git ls-files -co --exclude-standard` 로 정한다. git 이 무시하는 빌드 결과물은 빠진다.
// git 실행 파일이 없으면 stderr 로 알리고 디렉터리 순회로 계속한다.
// git 저장소가 아니면 디렉터리를 순회하고 `.git`, `node_modules`, `.venv`, `worktrees`, `__pycache__` 와
// 빌드 결과물 폴더(`build`, `dist`, `out`, `target`, `coverage`, `.next`)를 건너뛴다.
//
// 「테스트가 요구」 로 내는 줄은 셋이다. 인자가 Markdown 제목 표기(`#` 와 공백)로 시작하면 표기를 뗀 문자열을 `S` 라 한다.
//   1. 인자를 그대로 담은 줄. 예: `## 확인`
//   2. `S` 가 따옴표(`"`, `'`, `` ` ``)나 「」, 『』 로 감싸인 줄
//   3. 줄 전체를 trim 한 값이 `S` 와 같은 줄
// 제목 표기가 없는 인자는 `S` 가 인자와 같으므로 1번이 부분 문자열 일치다.
// `S` 가 줄 어딘가에 들어 있을 뿐인 나머지는 `낱말만 겹침 N건` 으로 개수만 낸다. `--loose` 를 주면 그 목록을 펼친다.
// `확인` 처럼 흔한 낱말은 이 줄이 수백 건이 되어, 펼치면 진짜 근거가 묻힌다.
// 찾지 못해도 종료 코드는 0 이다. 출력의 「없음」 으로 판정한다.
//
// `--document` 를 주면 그 문서를 읽는 테스트를 후보로 함께 낸다.
// 같은 스킬의 tests/test/__tests__ 와 스크립트 옆 `*.spec.*` 는 readFileSync 와 문서 파일 이름의 따옴표를 본다.
// 문서가 스킬 안에 있어도 다른 스킬의 테스트를 본다. 그 테스트는 readFileSync 가 있고,
// 저장소 기준 경로가 한 문자열에 있거나 따옴표 조각을 이어 만든 경로에 있어야 한다.
// 경로가 변수만으로 만들어지면 찾지 못한다. 출력에 그 한계를 한 줄로 알린다.
// 스킬 밖 문서는 저장소 전체 테스트에서 파일 이름 따옴표로 후보를 찾는다.
// 문서 경로는 저장소 기준이며 반복해서 줄 수 있다. 같은 스킬은 가장 가까운 SKILL.md 로 정한다.
// 후보는 문장을 요구한다는 증거가 아니다. 구절·상수로 만든 단언까지 직접 읽어 확인한다.
// Usage: node find_test_requirements.ts <repo-root> <문자열> [<문자열> ...] [--loose] [--document <대상 문서>]
// 종료 코드: 0 (검사를 마침), 2 (인자 오류, 빈 문자열과 여러 줄 문자열 포함)
//

import { resolveScope, ValueError } from "./target_files.ts"
import { isMain, spawn, write } from "./io.ts"
import { pyHead, pyReadText, pySplitLines, pyStrCompare, pyStrip } from "../../../modules/kit/py.ts"
import { isDir, isFile, isRelativeTo, pathName, pathParent, pathParts, pathStem, pathSuffix, pjoin, pyPath, pyResolve, pyre, relativeTo, walk } from "./pylike.ts"

const USAGE = `지우거나 이름을 바꾸려는 문자열을 저장소의 테스트가 요구하는지 찾는다.

제목이나 문장을 빼거나 바꾸기 전에 그 문자열을 넘긴다.
찾으면 그 위치가 「테스트가 요구」 근거다. 그 테스트도 함께 고친다.
탐색 대상은 테스트 폴더와 테스트 파일 이름 규칙에 맞는 파일, CI 설정(\`.github/workflows/*.yml\`), \`scripts/validate*\` 다.
\`tests/data/\` 같은 fixture 폴더도 읽는다.

후보 파일은 git 저장소면 \`git ls-files -co --exclude-standard\` 로 정한다. git 이 무시하는 빌드 결과물은 빠진다.
git 실행 파일이 없으면 stderr 로 알리고 디렉터리 순회로 계속한다.
git 저장소가 아니면 디렉터리를 순회하고 \`.git\`, \`node_modules\`, \`.venv\`, \`worktrees\`, \`__pycache__\` 와
빌드 결과물 폴더(\`build\`, \`dist\`, \`out\`, \`target\`, \`coverage\`, \`.next\`)를 건너뛴다.

「테스트가 요구」 로 내는 줄은 셋이다. 인자가 Markdown 제목 표기(\`#\` 와 공백)로 시작하면 표기를 뗀 문자열을 \`S\` 라 한다.
  1. 인자를 그대로 담은 줄. 예: \`## 확인\`
  2. \`S\` 가 따옴표(\`"\`, \`'\`, \`\` \` \`\`)나 「」, 『』 로 감싸인 줄
  3. 줄 전체를 trim 한 값이 \`S\` 와 같은 줄
제목 표기가 없는 인자는 \`S\` 가 인자와 같으므로 1번이 부분 문자열 일치다.
\`S\` 가 줄 어딘가에 들어 있을 뿐인 나머지는 \`낱말만 겹침 N건\` 으로 개수만 낸다. \`--loose\` 를 주면 그 목록을 펼친다.
\`확인\` 처럼 흔한 낱말은 이 줄이 수백 건이 되어, 펼치면 진짜 근거가 묻힌다.
찾지 못해도 종료 코드는 0 이다. 출력의 「없음」 으로 판정한다.

문서 테스트 후보는 --document 로 대상 문서를 지정한다. 같은 스킬의 테스트에서 readFileSync 와 문서 파일 이름을 찾는다. 문서가 스킬 안에 있어도 다른 스킬의 테스트를 본다. 그 테스트는 저장소 기준 경로를 한 문자열이나 이어 붙인 조각으로 읽어야 한다. 변수만으로 만든 경로는 찾지 못한다. 스킬 밖 문서는 저장소 전체 테스트에서 파일 이름을 찾는다.
후보의 단언은 직접 읽는다. 문자열 검색의 「없음」 만으로 문서를 바꿔도 된다고 판단하지 않는다.

Usage: node find_test_requirements.ts <repo-root> <문자열> [<문자열> ...] [--loose] [--document <대상 문서>]
종료 코드: 0 (검사를 마침), 2 (인자 오류, 빈 문자열과 여러 줄 문자열 포함)
`

const TEST_SKIP = new Set([".git", "node_modules", ".venv", "worktrees", "__pycache__"])
const BUILD_SKIP = new Set(["build", "dist", "out", "target", "coverage", ".next"])
const TEST_DIRS = new Set(["tests", "test", "__tests__"])
const WRAPPERS = ['"', "'", "`", "「」", "『』"]
const TITLE_MARK = pyre(/^#+\s+/u)

function isTestFile(path: string, root: string): boolean {
  const parts = pathParts(relativeTo(path, root))
  const name = pathName(path)
  return (
    (parts[0] === ".github" && parts[1] === "workflows" && [".yml", ".yaml"].includes(pathSuffix(path))) ||
    (parts[0] === "scripts" && name.startsWith("validate")) ||
    parts.slice(0, -1).some((part) => TEST_DIRS.has(part)) ||
    name.startsWith("test_") ||
    name.includes(".test.") ||
    name.includes(".spec.") ||
    pathStem(path).endsWith("_test")
  )
}

// git 저장소면 추적 파일과 무시되지 않은 새 파일. 저장소가 아니면 null
function gitCandidates(root: string): string[] | null {
  const done = spawn("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root })
  if (done.error) {
    if ((done.error as NodeJS.ErrnoException).code !== "ENOENT") throw done.error
    write(2, "경고: git 실행 파일을 찾을 수 없어 디렉터리를 순회해 테스트를 찾는다.\n")
    return null
  }
  if (done.status !== 0) return null
  const names = new TextDecoder("utf-8", { ignoreBOM: true }).decode(done.stdout).split("\0")
  return [...new Set(names)]
    .sort(pyStrCompare)
    .filter((name) => name)
    .map((name) => pjoin(root, name))
}

function walkCandidates(root: string): string[] {
  const out: string[] = []
  for (const step of walk(root)) {
    const kept = step.directories.filter((d) => !TEST_SKIP.has(d) && !BUILD_SKIP.has(d)).sort(pyStrCompare)
    step.directories.splice(0, step.directories.length, ...kept)
    for (const name of [...step.filenames].sort(pyStrCompare)) out.push(pjoin(step.current, name))
  }
  return out
}

function testFiles(root: string): string[] {
  const candidates = gitCandidates(root) ?? walkCandidates(root)
  return candidates.filter((path) => {
    const parts = pathParts(relativeTo(path, root))
    if (parts.slice(0, -1).some((part) => TEST_SKIP.has(part)) || !isFile(path)) return false
    return isTestFile(path, root)
  })
}

const strippedForm = (needle: string): string => needle.replace(TITLE_MARK, "")

// 줄이 「테스트가 요구」 에 드는가. 인자 그대로, 감싼 S, 줄 전체가 S
function requires(needle: string, line: string): boolean {
  if (line.includes(needle)) return true
  const bare = strippedForm(needle)
  if (!bare || bare === needle) return false
  if (pyStrip(line) === bare) return true
  return WRAPPERS.some((w) => {
    const open = [...w][0]
    const close = [...w].at(-1)!
    return line.includes(bare) && line.includes(`${open}${bare}${close}`)
  })
}

function loosely(needle: string, line: string): boolean {
  const bare = strippedForm(needle)
  return Boolean(bare) && line.includes(bare)
}

const READ_CALL = /\breadFileSync\s*\(/u
const JOIN_GAP = /^[\s,+/().\\A-Za-z0-9_$]*$/u
const MAX_JOIN_GAP = 60

function quotesToken(text: string, token: string): boolean {
  return ['"', "'", "`"].some((quote) => text.includes(`${quote}${token}${quote}`))
}

function readsByName(text: string, name: string): boolean {
  return READ_CALL.test(text) && quotesToken(text, name)
}

// 앞에 `/` 가 붙어도 경로로 본다. 뒤에 경로 글자가 더 있으면 다른 파일이다
function containsPath(text: string, target: string): boolean {
  if (!target) return false
  let from = 0
  while (from < text.length) {
    const at = text.indexOf(target, from)
    if (at < 0) return false
    const beforeOk = at === 0 || !/[A-Za-z0-9_.-]/.test(text[at - 1])
    const after = text[at + target.length]
    const afterOk = after === undefined || !/[A-Za-z0-9_./-]/.test(after)
    if (beforeOk && afterOk) return true
    from = at + 1
  }
  return false
}

function stringLiterals(text: string): { value: string; start: number; end: number }[] {
  const out: { value: string; start: number; end: number }[] = []
  const pattern = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/gu
  for (const match of text.matchAll(pattern)) {
    const raw = match[0]
    const start = match.index ?? 0
    out.push({ value: raw.slice(1, -1), start, end: start + raw.length })
  }
  return out
}

// `+` 는 문자열을 그대로 붙이고, join 의 쉼표는 경로 구분자로 붙인다
function assemble(pieces: { value: string; gapBefore: string | null }[]): string {
  let acc = pieces[0]?.value ?? ""
  for (const piece of pieces.slice(1)) {
    const gap = piece.gapBefore ?? ""
    if (gap.includes("+") && !gap.includes(",")) acc += piece.value
    else {
      const left = acc.endsWith("/") ? acc.slice(0, -1) : acc
      const right = piece.value.startsWith("/") ? piece.value.slice(1) : piece.value
      acc = right === "" ? left : `${left}/${right}`
    }
  }
  return acc
}

function hasPathSequence(text: string, target: string): boolean {
  const want = target.split("/").filter(Boolean)
  if (!want.length) return false
  const flat = text
    .replaceAll("\\", "/")
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".")
  for (let i = 0; i + want.length <= flat.length; i++) {
    if (want.every((seg, j) => flat[i + j] === seg)) return true
  }
  return false
}

// 따옴표 조각을 이어 만든 경로. 변수만 있는 경로는 여기서 걸리지 않는다
function readsByPath(text: string, relPath: string): boolean {
  if (!READ_CALL.test(text) || !relPath || relPath === ".") return false
  if (containsPath(text, relPath)) return true
  const literals = stringLiterals(text)
  let group: { value: string; gapBefore: string | null }[] = []
  let prevEnd = 0
  const matched = (pieces: { value: string; gapBefore: string | null }[]) => pieces.length > 0 && hasPathSequence(assemble(pieces), relPath)
  for (const lit of literals) {
    const gap = group.length ? text.slice(prevEnd, lit.start) : null
    if (gap !== null && (gap.length > MAX_JOIN_GAP || !JOIN_GAP.test(gap))) {
      if (matched(group)) return true
      group = []
    }
    group.push({ value: lit.value, gapBefore: group.length ? gap : null })
    prevEnd = lit.end
  }
  return matched(group)
}

export function main(args: string[]): number {
  const loose = args.includes("--loose")
  const argv: string[] = []
  const documents: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--loose") continue
    if (args[i] === "--document") {
      if (!args[i + 1] || args[i + 1].startsWith("--")) {
        write(2, "--document 에 경로가 없다\n")
        return 2
      }
      documents.push(args[++i])
    } else argv.push(args[i])
  }
  if (argv.length < 2) {
    write(2, `${USAGE}\n`)
    return 2
  }
  const root = pyResolve(pyPath(argv[0]))
  const needles = argv.slice(1)
  if (needles.some((needle) => !needle)) {
    write(2, "빈 문자열은 찾을 수 없다\n")
    return 2
  }
  // 줄마다 견주므로 여러 줄은 언제나 「없음」 이 된다
  if (needles.some((needle) => /[\r\n]/.test(needle))) {
    write(2, "여러 줄 문자열은 찾을 수 없다. 줄마다 인자로 나눠 준다\n")
    return 2
  }
  if (!isDir(root)) {
    write(2, `대상 저장소를 찾을 수 없다: ${root}\n`)
    return 2
  }

  const documentScopes: [string, string | null][] = []
  try {
    for (const document of documents) {
      const target = resolveScope(root, document)!
      if (!isFile(target)) throw new ValueError(`대상 문서가 파일이 아니다: ${document}`)
      let skill = pathParent(target)
      while (!isFile(pjoin(skill, "SKILL.md")) && skill !== root) skill = pathParent(skill)
      documentScopes.push([target, isFile(pjoin(skill, "SKILL.md")) ? skill : null])
    }
  } catch (error) {
    if (!(error instanceof ValueError)) throw error
    write(2, `${error.message}\n`)
    return 2
  }

  const contents: [string, string[]][] = []
  for (const path of testFiles(root)) {
    try {
      contents.push([relativeTo(path, root), pySplitLines(pyReadText(path))])
    } catch {
      continue
    }
  }
  let out = `테스트 파일 ${contents.length}개에서 ${needles.length}개 문자열을 찾는다\n`
  for (const needle of needles) {
    const hits: [string, number, string][] = []
    const overlaps: [string, number, string][] = []
    for (const [rel, lines] of contents) {
      lines.forEach((line, index) => {
        const entry: [string, number, string] = [rel, index + 1, pyHead(pyStrip(line), 80)]
        if (requires(needle, line)) hits.push(entry)
        else if (loosely(needle, line)) overlaps.push(entry)
      })
    }
    out += `\n"${needle}"\n`
    for (const [rel, i, text] of hits) out += `  테스트가 요구: ${rel}:${i}  ${text}\n`
    if (!hits.length) out += "  없음\n"
    if (overlaps.length) {
      if (loose) {
        for (const [rel, i, text] of overlaps) out += `  낱말만 겹침: ${rel}:${i}  ${text}\n`
      } else {
        out += `  낱말만 겹침 ${overlaps.length}건 (--loose 로 목록)\n`
      }
    }
  }
  for (const [document, skill] of documentScopes) {
    out += `\n문서를 읽는 테스트 후보: ${relativeTo(document, root)}\n`
    const relDocument = relativeTo(document, root)
    const readers = contents.filter(([rel, lines]) => {
      const text = lines.join("\n")
      const path = pjoin(root, rel)
      if (skill !== null && isRelativeTo(path, skill)) {
        const parts = pathParts(relativeTo(path, skill))
        if (!TEST_DIRS.has(parts[0]) && !pathName(path).includes(".spec.")) return false
        return readsByName(text, pathName(document)) || readsByPath(text, relDocument)
      }
      if (skill === null) return readsByName(text, pathName(document))
      return readsByPath(text, relDocument)
    })
    for (const [rel] of readers) out += `  단언 확인: ${rel}\n`
    if (!readers.length) out += "  후보 없음\n"
    if (skill === null) {
      out += "  구절이나 상수로 만든 단언을 읽는다. 후보 검색은 파일 이름과 readFileSync 표기를 기준으로 한다.\n"
    } else {
      out += "  구절이나 상수로 만든 단언을 읽는다. 같은 스킬은 파일 이름과 readFileSync 를 보고, 다른 스킬은 저장소 기준 경로를 이어 만든 읽기도 본다. 변수만으로 만든 경로는 찾지 못한다.\n"
    }
  }
  write(1, out)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
