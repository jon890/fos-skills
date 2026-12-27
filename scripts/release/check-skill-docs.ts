#!/usr/bin/env node
// 스킬 README 와 CHANGELOG 가 docs/contributing.md 의 「스킬 README」, 「버전과 변경 이력」 형식을 따르는지 검사한다.
// README 는 사람이 읽는 글이라 낫표와 가운뎃점 같은 AI 기호도 실패로 막는다(korean-check 의 check-readability.ts 와 같은 판정).
//
// 사용: node scripts/release/check-skill-docs.ts [스킬 이름 ...]
// 저장소는 이 파일의 상위 폴더다. 인자가 없으면 SKILL.md 가 있는 모든 디렉터리(옛 배치의 저장소 루트 포함)와
// CHANGELOG.md 를 가진 구성 요소(scripts/release/skill_changes.ts 의 단위), 모든 변경 이력 조각(`<단위>/changes/`)을 본다.
// CHANGELOG 첫 절은 스킬 버전과 major, minor 가 같고 patch 가 그 이하여야 한다. SKILL.md 가 없는 구성 요소는 이 대조만 건너뛴다. 이름을 주면 그 스킬이나 구성 요소와 그 조각만 본다.
//
// 출력: 위반마다 한 줄. 스킬 문서는 `<이름>/README.md: <이유>`, `<이름>/CHANGELOG.md: <이유>`,
//       조각은 `<저장소 상대 경로>: <이유>` 다.
// 종료 코드: 0 위반 없음, 1 위반이 있거나 스킬·README·CHANGELOG 를 읽지 못했다

import { basename, join } from "node:path"
import { PY_SPACE, normalizeNewlines, pyHead, pyLen, pyReadText, pySplitLines, pyStrCompare, pyStrip } from "../../modules/kit/py.ts"
import { checkLines, isFailure } from "../../export-only-skills/korean-check/scripts/check-readability.ts"
import { checkChanges, currentVersion, isFixOnly, matchesLog, MAX_SECTIONS, unitDirs } from "./skill_changes.ts"
import { isFile, skillDirs, sortedChildren, sourcePath } from "../lib/skill_paths.ts"
import { lineKinds } from "../../modules/kit/code-fence.ts"
import { isMain } from "../../modules/kit/is-main.ts"
import { skillName } from "../../modules/kit/skill-name.ts"

const ROOT = join(import.meta.dirname, "..", "..")
export const README_SECTIONS = ["이럴 때 쓴다", "사용 예시", "받는 것", "함께 쓰는 스킬"]
const README_FORBIDDEN = ["구성"]
export const MAX_VERSION_BULLETS = 5
export const MAX_BULLET_CHARS = 160

// fullmatch 로 쓴다
const VERSION_HEADING = /^(\p{Nd}+)\.(\p{Nd}+)\.(\p{Nd}+) \(\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}\)$/u
// re.M 의 ^ 와 $
const SKILL_VERSION = new RegExp(`(?<![^\\n])${PY_SPACE}+version:${PY_SPACE}*"?([0-9][0-9.]*)"?${PY_SPACE}*(?![^\\n])`)

type Section = [heading: string, body: string[]]

// 첫 `## ` 앞의 줄과 [(제목, 본문 줄)] 을 돌려준다. 코드 블록 안의 `## ` 은 제목으로 보지 않는다
export function splitSections(text: string): { intro: string[]; sections: Section[] } {
  const intro: string[] = []
  const sections: Section[] = []
  const lines = pySplitLines(text).slice(1)
  const kinds = lineKinds(lines)
  for (const [at, line] of lines.entries()) {
    if (kinds[at] === "text" && line.startsWith("## ")) sections.push([pyStrip(line.slice(3)), []])
    else if (sections.length > 0) sections[sections.length - 1][1].push(line)
    else intro.push(line)
  }
  return { intro, sections }
}

function firstLineIs(text: string, expected: string): boolean {
  const first = pySplitLines(text).slice(0, 1)
  return first.length === 1 && first[0] === expected
}

export function checkReadme(name: string, text: string): string[] {
  const problems: string[] = []
  if (!firstLineIs(text, `# ${name}`)) problems.push(`첫 줄이 \`# ${name}\` 이 아니다`)
  const { intro, sections } = splitSections(text)
  if (!intro.some((line) => pyStrip(line))) problems.push("제목 밑에 이 스킬이 덜어 주는 수고를 적은 첫 문단이 없다")
  const headings = sections.map(([heading]) => heading)
  for (const heading of README_FORBIDDEN) {
    if (headings.includes(heading)) problems.push(`\`## ${heading}\` 절을 두지 않는다. 파일 구성은 SKILL.md 와 docstring 이 소유한다`)
  }
  const missing = README_SECTIONS.filter((heading) => !headings.includes(heading))
  if (missing.length > 0) problems.push("빠진 절: " + missing.map((heading) => `\`## ${heading}\``).join(", "))
  const present = headings.filter((heading) => README_SECTIONS.includes(heading))
  if (missing.length === 0 && present.join("\n") !== README_SECTIONS.join("\n")) problems.push("절 순서가 다르다: " + README_SECTIONS.join(" > "))
  return problems
}

// README 본문의 AI 기호(낫표, 가운뎃점, 엠대시, 물결표) 실패 목록. 코드 블록과 인라인 코드 안은 보지 않는다.
// README 는 에이전트 지침 문서가 아니므로 경로와 상관없이 늘 실패로 판정한다. 폴더 이름이 references 나 .claude 인 곳에 둔 저장소도 같은 결과를 낸다.
export function checkReadmeSymbols(text: string): string[] {
  const lines = pySplitLines(normalizeNewlines(text))
  return checkLines("README.md", lines, false)
    .filter(isFailure)
    .map((finding) => `${finding.line}행 [${finding.code}] ${finding.message}`)
}

// 스킬 폴더의 README.md 와 한 단계 아래 폴더의 README.md 를 (스킬 기준 상대 경로) 로 돌려준다
function readmeFiles(skillDir: string): string[] {
  const nested = sortedChildren(skillDir)
    .filter((child) => isFile(join(child, "README.md")))
    .map((child) => `${child.slice(skillDir.length + 1)}/README.md`)
  return ["README.md", ...nested]
}

// skillVersion 이 null 이면 SKILL.md 가 없는 구성 요소라 첫 절의 버전을 대조하지 않는다
export function checkChangelog(name: string, text: string, skillVersion: string | null): string[] {
  const problems: string[] = []
  if (!firstLineIs(text, `# CHANGELOG: ${name}`)) problems.push(`첫 줄이 \`# CHANGELOG: ${name}\` 이 아니다`)
  const { sections } = splitSections(text)
  if (sections.length === 0) return [...problems, "버전 절이 없다"]
  const first = VERSION_HEADING.exec(sections[0][0])
  // 버전을 올리는 코드는 `## ` 뒤에 빈칸을 더 둔 제목을 버전 절로 읽지 않아, 그 아래 절에서 버전을 이어 간다
  if (!first || currentVersion(text) !== first.slice(1, 4).join(".")) return [...problems, `첫 절 \`## ${sections[0][0]}\` 이 \`## X.Y.Z (YYYY-MM-DD)\` 꼴이 아니다`]
  if (skillVersion !== null && !matchesLog(skillVersion, first.slice(1, 4).join("."))) problems.push(`첫 절의 버전이 SKILL.md 의 ${skillVersion} 과 맞지 않는다`)
  if (sections.length > MAX_SECTIONS) problems.push(`절이 ${sections.length}개로 상한 ${MAX_SECTIONS}개를 넘는다`)
  for (const [heading, body] of sections) {
    if (!VERSION_HEADING.test(heading)) {
      problems.push(`\`## ${heading}\`: \`X.Y.Z (YYYY-MM-DD)\` 꼴이 아니다`)
      continue
    }
    if (isFixOnly(`## ${heading}`, body)) problems.push(`\`## ${heading}\`: 고침만 적은 절은 두지 않는다`)
    const lines = body.filter((line) => pyStrip(line))
    const bullets = lines.filter((line) => line.startsWith("- "))
    if (bullets.length !== lines.length) problems.push(`\`## ${heading}\`: 목록 항목이 아닌 줄이 있다`)
    if (bullets.length === 0) problems.push(`\`## ${heading}\`: 항목이 없다`)
    if (bullets.length > MAX_VERSION_BULLETS) problems.push(`\`## ${heading}\`: 항목이 ${bullets.length}개로 상한 ${MAX_VERSION_BULLETS}개를 넘는다`)
    for (const bullet of bullets) {
      if (pyLen(bullet) - 2 > MAX_BULLET_CHARS) problems.push(`\`## ${heading}\`: ${MAX_BULLET_CHARS}자를 넘는 항목이 있다: ${pyHead(bullet, 40)}…`)
    }
  }
  return problems
}

function documentationUnit(root: string, name: string): string {
  return unitDirs(root).find((dir) => basename(dir) === name && !isFile(join(dir, "SKILL.md"))) ?? sourcePath(root, name)
}

export function checkSkill(name: string, root: string = ROOT): string[] {
  const skillDir = documentationUnit(root, name)
  const folder = basename(skillDir)
  const skillFile = join(skillDir, "SKILL.md")
  const markdown = isFile(skillFile) ? pyReadText(skillFile) : null
  const version = markdown === null ? null : (SKILL_VERSION.exec(markdown)?.[1] ?? "")
  const title = markdown === null ? folder : (skillName(markdown) ?? folder)
  const readme = pyReadText(join(skillDir, "README.md"))
  const changelog = pyReadText(join(skillDir, "CHANGELOG.md"))
  return [
    ...checkReadme(title, readme).map((problem) => `${name}/README.md: ${problem}`),
    ...readmeFiles(skillDir).flatMap((file) => checkReadmeSymbols(pyReadText(join(skillDir, file))).map((problem) => `${name}/${file}: ${problem}`)),
    ...checkChangelog(folder, changelog, version).map((problem) => `${name}/CHANGELOG.md: ${problem}`),
  ]
}

export function skillNames(root: string = ROOT): string[] {
  const units = unitDirs(root).filter((dir) => !isFile(join(dir, "SKILL.md")))
  return [...new Set([...skillDirs(root, true).keys(), ...units.map((dir) => basename(dir))])].sort(pyStrCompare)
}

export function main(argv: string[], root: string = ROOT): number {
  let problems: string[]
  let folders: string[]
  try {
    folders = argv.map((name) => basename(documentationUnit(root, name)))
    problems = (argv.length > 0 ? argv : skillNames(root)).flatMap((name) => checkSkill(name, root))
  } catch (error) {
    process.stderr.write(`check-skill-docs: ${(error as Error).message}\n`)
    return 1
  }
  problems.push(...checkChanges(root).filter((problem) => folders.length === 0 || folders.some((folder) => problem.includes(`/${folder}/changes/`))))
  for (const problem of problems) process.stdout.write(`${problem}\n`)
  return problems.length > 0 ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
