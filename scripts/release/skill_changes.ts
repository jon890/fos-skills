// 스킬 변경 이력 조각의 규칙. 검사기(check-skill-docs.ts)와 머지 workflow 의 버전 상향(bump-plugin-version.ts)이 이 한 곳을 쓴다.
//
// PR 은 `<단위>/changes/<슬러그>.minor.md` 조각만 더하고, main 에 머지될 때 workflow 가 조각마다 minor 를 올려
// CHANGELOG 절을 만든다. 근거는 docs/adr/023-version-at-merge.md 다.
// CHANGELOG 에는 새 기능과 바뀐 사용법만 최근 MAX_SECTIONS 개 절까지 둔다. 고침(patch)은 적지 않는다.
//
// 단위는 `skills/<이름>`, `export-only-skills/<이름>`, `extensions/<이름>` 가운데 CHANGELOG.md 가 있는 폴더다.
// 조각은 `- ` 항목 1~5개다. 호환성 항목도 minor 조각으로 받는다.
// 규칙을 바꾸기 전에 연 PR 의 `.patch.md` 조각도 형식은 받아 주고, 적용할 때 버전과 기록을 바꾸지 않고 지운다.

import { readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, join, relative, sep } from "node:path"
import { gitExec } from "../../modules/kit/git-exec.ts"
import { normalizeNewlines, pyHead, pyInt, pyLen, pyReadText, pySplitLines, pyStrCompare, pyStrip, PY_SPACE } from "../../modules/kit/py.ts"
import { isDir, isFile, SKILL_ROOTS, sortedChildren } from "../lib/skill_paths.ts"

export const UNIT_ROOTS = [...SKILL_ROOTS, "extensions"] as const
export const CHANGES_DIR = "changes"
export const MAX_BULLETS = 5
export const MAX_BULLET_CHARS = 160
export const MAX_SECTIONS = 20

const FRAGMENT_NAME = /^[a-z0-9][a-z0-9-]*\.(patch|minor)\.md(?=\n?$)/
const SUMMARY_HEADING = /^## \p{Nd}+\.x(?=\s*$)/u
const VERSION_HEADING = /^## (\p{Nd}+)\.(\p{Nd}+)\.(\p{Nd}+) \(\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}\)/u
// check-skill-docs.ts 처럼 따옴표 없는 version 도 읽는다. 검사는 통과하는데 버전이 오르지 않는 일을 막는다.
// re.M 의 ^ 와 $. 뒤의 공백은 줄바꿈까지 먹을 수 있어 옛 정규식과 같은 꼴로 둔다
export const SKILL_VERSION_LINE = new RegExp(`(?<![^\\n])(${PY_SPACE}+version:${PY_SPACE}*"?)(\\p{Nd}+\\.\\p{Nd}+\\.\\p{Nd}+)("?)${PY_SPACE}*(?![^\\n])`, "u")

export type Applied = [unit: string, version: string]

function posix(path: string): string {
  return path.split(sep).join("/")
}

// CHANGELOG.md 가 있는 단위 폴더를 이름순으로 돌려준다
export function unitDirs(root: string): string[] {
  const found: string[] = []
  for (const parent of UNIT_ROOTS) {
    const base = join(root, parent)
    if (isDir(base)) found.push(...sortedChildren(base).filter((child) => isFile(join(child, "CHANGELOG.md"))))
  }
  return found
}

// 조각 하나의 문제 목록. 이름은 파일 이름, 내용은 파일 본문이다
export function checkFragment(name: string, text: string): string[] {
  const problems: string[] = []
  if (!FRAGMENT_NAME.test(name)) {
    problems.push("이름이 `<슬러그>.patch.md` 나 `<슬러그>.minor.md` 꼴이 아니다(슬러그는 영문 소문자, 숫자, 하이픈)")
  }
  const lines = pySplitLines(text).filter((line) => pyStrip(line))
  const bullets = lines.filter((line) => line.startsWith("- "))
  if (bullets.length !== lines.length) problems.push("목록 항목(`- `)이 아닌 줄이 있다")
  if (lines.length === 0) problems.push("항목이 없다")
  if (bullets.length > MAX_BULLETS) problems.push(`항목이 ${bullets.length}개로 상한 ${MAX_BULLETS}개를 넘는다`)
  // 적용 때 절 끝 공백을 지우면 `-` 만 남아 CHANGELOG 검사에서 실패한다
  if (bullets.some((bullet) => !pyStrip(bullet.slice(2)))) problems.push("내용이 빈 항목(`- `)이 있다")
  for (const bullet of bullets) {
    if (pyLen(bullet) - 2 > MAX_BULLET_CHARS) problems.push(`${MAX_BULLET_CHARS}자를 넘는 항목이 있다: ${pyHead(bullet, 40)}…`)
    if (bullet.startsWith("- 호환성:") && !name.endsWith(".minor.md")) problems.push("`호환성:` 항목은 `.minor.md` 조각에 적는다")
  }
  return problems
}

// CHANGELOG.md 가 없는 폴더에 둔 조각. 단위가 아니라 버전도 기록도 바뀌지 않는다. 폴더 이름을 잘못 적은 조각이 여기에 걸린다
function strayFragments(root: string): string[] {
  const units = new Set(unitDirs(root))
  const folders = UNIT_ROOTS.map((parent) => join(root, parent))
    .filter(isDir)
    .flatMap(sortedChildren)
    .filter((dir) => !units.has(dir))
    .map((dir) => join(dir, CHANGES_DIR))
  return folders
    .filter(isDir)
    .flatMap(sortedChildren)
    .map((path) => `${posix(relative(root, path))}: 폴더에 CHANGELOG.md 가 없어 적용되지 않는다`)
}

// 저장소의 모든 조각을 검사해 `<경로>: <이유>` 줄을 돌려준다
export function checkChanges(root: string): string[] {
  const problems: string[] = strayFragments(root)
  for (const unit of unitDirs(root)) {
    const folder = join(unit, CHANGES_DIR)
    if (!isDir(folder)) continue
    for (const path of sortedChildren(folder)) {
      const rel = posix(relative(root, path))
      if (!isFile(path)) {
        problems.push(`${rel}: 파일이 아니다`)
        continue
      }
      problems.push(...checkFragment(basename(path), pyReadText(path)).map((problem) => `${rel}: ${problem}`))
    }
  }
  return problems
}

export function nextVersion(version: string, level: string): string {
  const [major, minor, patch] = version.split(".").map(pyInt)
  if (level === "minor") return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

export function todaySeoul(): string {
  // en-CA 의 날짜 꼴이 YYYY-MM-DD 다
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
}

// main 첫째 부모 기준으로 파일이 마지막에 더해진 순서. 머지 커밋은 PR 이 더한 파일을 머지 순서로 낸다
function addedOrder(root: string): Map<string, number> {
  const done = gitExec(["log", "--reverse", "--first-parent", "-m", "--diff-filter=A", "--name-only", "--format=", "--", ...UNIT_ROOTS], {
    cwd: root,
    maxBuffer: 256 * 1024 * 1024,
  })
  if (done.code !== 0) return new Map()
  // 같은 경로를 지웠다 다시 더한 경우(슬러그 재사용)는 마지막에 더한 자리를 쓴다
  const order = new Map<string, number>()
  pySplitLines(normalizeNewlines(done.stdout)).forEach((line, index) => {
    if (line) order.set(line, index)
  })
  return order
}

// 단위의 조각 파일을 머지 순서로 돌려준다. 순서를 모르는 것은 뒤에서 이름순이다
export function fragments(root: string, unit: string): string[] {
  const folder = join(unit, CHANGES_DIR)
  if (!isDir(folder)) return []
  const order = addedOrder(root)
  const rank = (path: string) => order.get(posix(relative(root, path))) ?? Infinity
  const files = readdirSync(folder)
    .map((name) => join(folder, name))
    .filter(isFile)
  return files.sort((a, b) => rank(a) - rank(b) || pyStrCompare(basename(a), basename(b)))
}

export function currentVersion(changelog: string): string | null {
  for (const line of pySplitLines(changelog)) {
    const match = VERSION_HEADING.exec(line)
    if (match) return match.slice(1, 4).join(".")
  }
  return null
}

// 고침은 기록에 없어 스킬 버전의 patch 가 기록의 첫 절보다 높을 수 있다. major 와 minor 는 같아야 한다
export function matchesLog(skillVersion: string, logVersion: string): boolean {
  const [skill, log] = [skillVersion, logVersion].map((version) => version.split(".").map(pyInt))
  return skill.length === 3 && skill[0] === log[0] && skill[1] === log[1] && skill[2] >= log[2]
}

// 고침만 적은 절인지 본다. `호환성:` 항목이 든 절은 patch 버전이어도 남긴다
export function isFixOnly(heading: string, body: string[]): boolean {
  const version = VERSION_HEADING.exec(heading)
  return version !== null && pyInt(version[3]) > 0 && !body.some((line) => line.startsWith("- 호환성:"))
}

// 고침만 적은 절과 `N.x` 요약 절을 빼고 위에서부터 MAX_SECTIONS 개만 남긴다. 남긴 절의 글은 그대로다
export function trimChangelog(changelog: string): string {
  const intro: string[] = []
  const sections: string[][] = []
  for (const line of pySplitLines(changelog, true)) {
    if (line.startsWith("## ")) sections.push([line])
    else (sections.at(-1) ?? intro).push(line)
  }
  const kept = sections.filter(([heading, ...body]) => !SUMMARY_HEADING.test(heading) && !isFixOnly(heading, body)).slice(0, MAX_SECTIONS)
  // SKILL.md 가 없는 단위는 첫 절이 버전을 갖는다. 남길 절이 없으면 버전을 잃지 않게 그대로 둔다
  if (kept.length === 0 || kept.length === sections.length) return changelog
  return [...intro, ...kept.flat()].join("").replace(/\n+$/, "\n")
}

// 모든 단위의 CHANGELOG 를 줄인다. 조각을 거치지 않고 머지된 절도 여기서 규칙에 맞춘다
export function trimChangelogs(root: string): void {
  for (const unit of unitDirs(root)) {
    const path = join(unit, "CHANGELOG.md")
    const text = pyReadText(path)
    const trimmed = trimChangelog(text)
    if (trimmed !== text) writeFileSync(path, trimmed)
  }
}

export function prependSection(changelog: string, version: string, day: string, body: string): string {
  const heading = `## ${version} (${day})\n\n${pyStrip(body)}\n`
  const lines = pySplitLines(changelog, true)
  const index = lines.findIndex((line) => line.startsWith("## "))
  if (index >= 0) return lines.slice(0, index).join("") + heading + "\n" + lines.slice(index).join("")
  return changelog.replace(/\n+$/, "") + "\n\n" + heading
}

// minor 조각마다 버전 하나를 올리고 조각을 지운 뒤 모든 CHANGELOG 를 줄인다. patch 조각은 기록과 버전을 바꾸지 않고 지운다(dropped).
// 틀린 조각과 읽을 수 없는 단위는 경고만 내고 건너뛴다
export function applyFragments(root: string, day: string = todaySeoul()): { applied: Applied[]; dropped: string[]; warnings: string[] } {
  const applied: Applied[] = []
  const dropped: string[] = []
  const warnings = strayFragments(root).map((problem) => `${problem}. 건너뛴다`)
  for (const unit of unitDirs(root)) {
    const pending: string[] = []
    for (const path of fragments(root, unit)) {
      const rel = posix(relative(root, path))
      const problems = checkFragment(basename(path), pyReadText(path))
      if (problems.length > 0) warnings.push(`${rel}: ${problems[0]}. 건너뛴다`)
      else if (path.endsWith(".minor.md")) pending.push(path)
      else {
        unlinkSync(path)
        dropped.push(rel)
      }
    }
    if (pending.length > 0) applyMinor(root, unit, pending, day, applied, warnings)
    const folder = join(unit, CHANGES_DIR)
    if (isDir(folder) && readdirSync(folder).length === 0) rmdirSync(folder)
  }
  trimChangelogs(root)
  return { applied, dropped, warnings }
}

function applyMinor(root: string, unit: string, pending: string[], day: string, applied: Applied[], warnings: string[]): void {
  const unitRel = posix(relative(root, unit))
  const changelogPath = join(unit, "CHANGELOG.md")
  let text = pyReadText(changelogPath)
  const skillMd = join(unit, "SKILL.md")
  let skillText = isFile(skillMd) ? pyReadText(skillMd) : null
  // SKILL.md 가 있으면 그 버전이 기준이다. 없는 단위는 기록의 첫 절이 버전을 갖는다
  let version = skillText === null ? currentVersion(text) : (SKILL_VERSION_LINE.exec(skillText)?.[2] ?? null)
  if (!version) {
    const reason = skillText === null ? "CHANGELOG.md: 첫 버전 절을 읽을 수 없어" : "SKILL.md: metadata.version 줄을 찾지 못해"
    warnings.push(`${unitRel}/${reason} 조각을 건너뛴다`)
    return
  }
  for (const path of pending) {
    const next = nextVersion(version, "minor")
    version = next
    text = prependSection(text, next, day, pyReadText(path))
    if (skillText !== null) skillText = skillText.replace(SKILL_VERSION_LINE, (_all, before: string, _old: string, after: string) => before + next + after)
    unlinkSync(path)
    applied.push([basename(unit), next])
  }
  writeFileSync(changelogPath, text)
  if (skillText !== null) writeFileSync(skillMd, skillText)
}
