#!/usr/bin/env node
// 공용 스킬을 팀 저장소로 내보낸다. 갱신 모드의 팀 main 병합만 로컬 커밋을 만들 수 있다.
//
// node scripts/team-export/export-to-team.ts                           작업 트리의 파일 차이 (읽기 전용)
// node scripts/team-export/export-to-team.ts --source-ref <커밋>        해당 원본 커밋과 팀 작업 트리의 파일 차이
// node scripts/team-export/export-to-team.ts --team-changes             최신 팀 main의 미반영 변경과 팀 PR
// node scripts/team-export/export-to-team.ts --first-review <JSON>      스킬별 마지막 내보내기 뒤의 양쪽 차이
//   팀 기준이 main 의 첫 부모 이력에 없으면 스킬 내용이 같은 편입 머지부터 본다.
//   그런 머지가 없거나 내용이 다르면 종료 코드 2 로 안내하고, 최신 커밋의 변경처럼 출력하지 않는다.
// node scripts/team-export/export-to-team.ts --apply                    승인된 원본 main을 깨끗한 팀 워크트리에 적용
// node scripts/team-export/export-to-team.ts --update-branch <브랜치>   체크아웃한 팀 PR 브랜치에 팀 main을 합치고 다시 적용
//
// --apply 와 --update-branch 에 --source-ref 를 주면 원본 main에 머지된 그 커밋을 쓴다. 기본값은 origin/main이다.
// --team-changes 에 --cached 를 주면 가져오기와 PR 조회 없이 로컬 origin/main을 읽는다. 커밋 훅에서 쓴다.
// 팀 저장소의 위치와 플러그인 이름은 공개하지 않으려고 코드에 적지 않고 이 클론의 git 설정에서 읽는다. 환경 변수가 있으면 그 값을 쓴다.
//   TEAM_SKILLS_DIR, git config team-export.dir      팀 워크트리의 루트
//   TEAM_PLUGIN, git config team-export.plugin       팀의 skills/<이름> 이 링크일 때 본체가 있는 plugins/<플러그인> 의 이름
//
// 종료 코드: 0 성공, 1 읽기 전용 파일 차이, 2 잘못된 인자나 확인할 수 없는 기준과 경로, 3 미반영 팀 변경.

import { lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs"
import { join, posix } from "node:path"
import { pyDecode, pyPathCompare, pySplitLines } from "../../modules/kit/py.ts"
import { isDir, SKILL_ROOTS } from "../lib/skill_paths.ts"
import { lineKinds } from "../../modules/kit/code-fence.ts"
import { isMain } from "../../modules/kit/is-main.ts"
import { ancestor, changes, commit, entries, equal, excluded, EXPORT_RECORD, ExportError, fileContent, git, gitResult, MAIN, readBlobs, teamReader, type Snapshot } from "./team-skill-content.ts"
import { forbiddenPatterns, textViolations } from "./neutral-wording.ts"
import { checkSource, reportTeamChanges, reviewPoint } from "./team-skill-records.ts"
import { applyExport, validateTeamRoot } from "./team-skill-worktree.ts"

// 훅과 테스트가 scripts/team-export/export-lists.ts 로 이 목록을 읽는다.
export const SHARED_SKILLS = [
  "content-preview",
  "spec",
  "technical-design",
  "plan",
  "implementation",
  "verify",
  "docs-consolidate",
  "docs-audit",
  "pr-review",
  "korean-check",
  "presentation",
  "browser",
]

// 원본에서 없앤 스킬. 원본에서는 읽지 않고 팀 저장소와 지난 기록에서만 읽는다. 그래서 다음 내보내기가 팀의 옛 사본을 지운다.
// 갱신 기록은 바로 앞 상태의 해시도 가지므로, 옛 사본을 지운 내보내기 뒤에 내보내기가 한 번 더 머지되면 이름을 뺀다.
export const RETIRED_SKILLS = ["review-fix"]

// 팀 저장소의 사본과 지난 기록을 읽을 때 쓰는 이름
const TEAM_SKILLS = [...SHARED_SKILLS, ...RETIRED_SKILLS]

// 검토를 맡기는 스킬과, 그 스킬이 읽는 에이전트 파일. 팀 저장소에는 플러그인 루트 agents/ 가 없어 스킬 안에 본문 사본을 넣는다.
const REVIEW_BY_SKILL: Record<string, readonly string[]> = {
  spec: ["critic"],
  "technical-design": ["critic"],
  plan: ["critic"],
  implementation: ["critic", "code-reviewer", "verifier"],
  verify: ["code-reviewer", "verifier"],
}
const REPO_DIR = join(import.meta.dirname, "..", "..")
const SELF = "scripts/team-export/export-to-team.ts"

type Pair = [source: string, target: string]

// posixpath.normpath 와 relpath. node 의 normalize 는 끝 / 를 남기고 relative 는 같은 경로에 빈 문자열을 낸다
function normpath(path: string): string {
  const normal = posix.normalize(path)
  return normal.length > 1 ? normal.replace(/\/+$/, "") : normal
}

function relpath(target: string, start: string): string {
  return posix.relative(start, target) || "."
}

// 문서의 링크 주소만 옮긴다. 코드와 명령 예시의 경로는 실행 의미를 갖는다.
// more 는 주소가 이 글자 묶음 밖의 이름(한글, %, 괄호)으로 이어지는 자리다. 그때는 폴더 끝의 / 를 남긴다.
const LINK_OR_CODE = new RegExp(
  "\\\\[\\\\`]|(?<!(?<!\\\\)`)(?<ticks>`+)(?!`)[\\s\\S]*?(?<!`)\\k<ticks>(?!`)" +
    "|(?<leader>\\]\\([ \\t]*<?|(?<![^\\n])[ \\t]{0,3}\\[[^\\]\\n]+\\]:[ \\t]*<?)" +
    "(?<destination>(?:\\.{1,2}/)+(?:[A-Za-z0-9_.*-]+/?)+)(?:(?<more>(?<=/)(?=[^\\s)>#?]))|)",
  "g",
)

const LIST_MARK = /^(?:[-*+]|\d{1,9}[.)])[ \t]{1,4}(?=[^ \t])/
const HEADING_OR_RULE = /^(?:#{1,6}(?:\s|$)|(?:[-*_=][ \t]*){3,}\s*$)/

// 코드 블록 밖의 줄을 종류로 나눈다. code 는 들여쓰기 코드, start 는 앞 줄과 다른 문단이 시작하는 줄(빈 줄, 문단의 첫 줄, 목록 항목, 제목, 표의 행)이다.
// 문단에 이어지는 줄과 목록 항목의 본문은 네 칸을 넘게 들여 써도 코드가 아니다.
function proseKinds(lines: string[], fences: ReturnType<typeof lineKinds>): ("code" | "start" | "text")[] {
  const items: number[] = []
  let paragraph = false
  return lines.map((line, at) => {
    let body = line.trimStart()
    if (!body) {
      paragraph = false
      return "start"
    }
    let column = 0
    for (const ch of line.slice(0, line.length - body.length)) column += ch === "\t" ? 4 - (column % 4) : 1
    if (fences[at] === "code" || fences[at] === "close") return "code"
    const rule = HEADING_OR_RULE.test(body)
    const starts = rule || LIST_MARK.test(body)
    if (!paragraph || starts) while (items.length && column < items.at(-1)!) items.pop()
    if (column >= (items.at(-1) ?? 0) + 4) return paragraph ? "text" : "code"
    for (let mark = rule ? null : LIST_MARK.exec(body); mark; mark = LIST_MARK.exec(body)) {
      column += mark[0].length
      body = body.slice(mark[0].length)
      items.push(column)
    }
    const first = !paragraph
    paragraph = !rule && fences[at] === "text"
    return first || starts || body.startsWith("|") ? "start" : "text"
  })
}

function rendered(pairs: Pair[], sourceFile: string, rel: string, raw: Buffer): Buffer {
  if (posix.extname(sourceFile) !== ".md" || rel.split("/").includes("tests")) return raw
  const text = pyDecode(raw)
  // 원본의 스킬 배치를 팀의 skills/에 맞춘다.
  const [prefix, dst] = pairs.find(([before]) => sourceFile.startsWith(`${before}/`))!
  const targetFile = dst + sourceFile.slice(prefix.length)
  const relocate = (value: string, more: boolean) => {
    const resolved = normpath(posix.join(posix.dirname(sourceFile), value))
    for (const [before, after] of pairs) {
      if (resolved === before || resolved.startsWith(`${before}/`)) {
        const target = after + resolved.slice(before.length)
        const result = relpath(target, posix.dirname(targetFile)) + (more ? "/" : "")
        return value.startsWith("./") && !result.startsWith(".") ? `./${result}` : result
      }
    }
    return value
  }
  const rewriteProse = (prose: string) =>
    prose.replace(LINK_OR_CODE, (all, ...args) => {
      const groups = args.at(-1) as { leader?: string; destination?: string; more?: string }
      return groups.destination ? groups.leader + relocate(groups.destination, groups.more !== undefined) : all
    })

  const result: string[] = []
  const prose: string[] = []
  const lines = pySplitLines(text, true)
  const fences = lineKinds(lines)
  const kinds = proseKinds(lines, fences)
  for (const [at, line] of lines.entries()) {
    const code = fences[at] !== "text" || kinds[at] === "code"
    if (code || kinds[at] === "start") {
      result.push(rewriteProse(prose.join("")))
      prose.length = 0
    }
    if (code) result.push(line)
    else prose.push(line)
  }
  result.push(rewriteProse(prose.join("")))
  return Buffer.from(result.join(""), "utf8")
}

function walkFiles(base: string, side: "source" | "team"): string[] {
  const found: string[] = []
  const visit = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const sub = rel ? `${rel}/${entry.name}` : entry.name
      if (excluded(sub, side)) continue
      if (entry.isDirectory()) visit(join(dir, entry.name), sub)
      else if (entry.isFile()) found.push(sub)
      else throw new ExportError(`스킬에 일반 파일이 아닌 경로가 있다: ${join(base, sub)}`)
    }
  }
  visit(base, "")
  return found.sort(pyPathCompare)
}

function readAgentFile(repo: string, tree: Map<string, { mode: string; oid: string }> | undefined, sourcePath: string): Buffer {
  if (tree) {
    const entry = tree.get(sourcePath)
    if (!entry) throw new ExportError(`검토 에이전트 본문이 없다: ${sourcePath}`)
    if (!["100644", "100755"].includes(entry.mode)) throw new ExportError(`원본 스킬에 일반 파일이 아닌 경로가 있다: ${sourcePath}`)
    return readBlobs(repo, [entry]).get(entry.oid)!
  }
  const path = join(repo, sourcePath)
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) throw new ExportError(`검토 에이전트 본문이 없다: ${sourcePath}`)
  if (!info.isFile()) throw new ExportError(`원본 스킬에 일반 파일이 아닌 경로가 있다: ${sourcePath}`)
  return readFileSync(path)
}

// agents/ 가 없는 옛 커밋은 건너뛴다. 있으면 스냅샷에 든 스킬이 요구하는 본문이 빠졌을 때 멈춘다.
// 막을 스킬 이름은 작업 트리와 내보낼 커밋 양쪽에서 모은다. 작업 트리는 커밋보다 뒤처질 수 있고, 커밋에서 지운 이름도 개인 이름이다.
// baseline 은 첫 대조가 읽는 옛 커밋이다. 내보내지 않으므로 그때만 있던 이름은 더하지 않는다.
function attachReviewAgents(repo: string, tree: Map<string, { mode: string; oid: string }> | undefined, pairs: Pair[], files: Snapshot, baseline: boolean): void {
  const skills = new Set([...files.keys()].map((key) => key.slice(0, key.indexOf("/"))))
  const needed = [...skills].filter((name) => REVIEW_BY_SKILL[name])
  if (needed.length === 0) return
  const present = tree ? [...tree.keys()].some((path) => path.startsWith("agents/")) : isDir(join(repo, "agents"))
  if (!present) return
  const patterns = forbiddenPatterns(repo, [...SHARED_SKILLS], tree && !baseline ? [...tree.keys()] : [])
  for (const skill of needed) {
    for (const name of REVIEW_BY_SKILL[skill]) {
      const sourcePath = `agents/${name}.md`
      const raw = readAgentFile(repo, tree, sourcePath)
      const dest = `skills/${skill}/references/review-agents`
      const body = rendered([...pairs, ["agents", dest]], sourcePath, `${name}.md`, raw)
      const violations = textViolations(sourcePath, body, patterns)
      if (violations.length > 0) throw new ExportError(`검토 에이전트 본문에 팀 저장소로 보내면 안 되는 이름이 있다: ${violations[0]}`)
      const key = `${skill}/references/review-agents/${name}.md`
      files.set(key, fileContent(key, body, false))
    }
  }
}

function sourceSnapshot(repo: string, sha?: string, skill?: string): Snapshot {
  const tree = sha ? entries(repo, sha, []) : undefined
  const paths = tree ? [...tree.keys()] : []
  const pairs = SHARED_SKILLS.flatMap((name): Pair[] => {
    const roots = [...SKILL_ROOTS.map((prefix) => `${prefix}/${name}`), name]
    const source = roots.find((root) => (tree ? paths.some((path) => path.startsWith(`${root}/`)) : isDir(join(repo, root))))
    if (!source) {
      if (skill && name !== skill) return []
      throw new ExportError(`그 원본에 내보낼 스킬 디렉터리가 없다: ${name}`)
    }
    return [[source, `skills/${name}`]]
  })
  const files: Snapshot = new Map()
  if (tree) {
    const selected = pairs
      .filter(([, target]) => !skill || target === `skills/${skill}`)
      .flatMap(([root, target]) =>
        paths
          .filter((path) => path.startsWith(`${root}/`))
          .map((path) => ({ path, rel: path.slice(root.length + 1), entry: tree.get(path)!, target }))
          .filter(({ rel }) => !excluded(rel)),
      )
    for (const { path, entry } of selected) {
      if (!["100644", "100755"].includes(entry.mode)) throw new ExportError(`원본 스킬에 일반 파일이 아닌 경로가 있다: ${path}`)
    }
    const blobs = readBlobs(
      repo,
      selected.map(({ entry }) => entry),
    )
    for (const { path, rel, entry, target } of selected) {
      const key = `${posix.basename(target)}/${rel}`
      files.set(key, fileContent(key, rendered(pairs, path, rel, blobs.get(entry.oid)!), entry.mode === "100755"))
    }
  } else {
    for (const [root, target] of pairs) {
      const dir = join(repo, root)
      if (!lstatSync(dir).isDirectory()) throw new ExportError(`원본 스킬 경로가 디렉터리가 아니다: ${root}`)
      for (const rel of walkFiles(dir, "source")) {
        const path = join(dir, rel)
        const key = `${posix.basename(target)}/${rel}`
        files.set(key, fileContent(key, rendered(pairs, `${root}/${rel}`, rel, readFileSync(path)), Boolean(statSync(path).mode & 0o100)))
      }
    }
  }
  attachReviewAgents(repo, tree, pairs, files, Boolean(skill))
  return files
}

// 이 클론의 git 설정에 적은 값. 없으면 빈 글이다
const setting = (repo: string, key: string): string =>
  gitResult(repo, ["config", "--get", `team-export.${key}`])
    .stdout.toString()
    .trim()

function previewTeam(team: string, plugin: string): Snapshot {
  const files: Snapshot = new Map()
  for (const name of TEAM_SKILLS) {
    let dir = join(team, "skills", name)
    const canonical = join(team, "plugins", plugin, "skills", name)
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (!info) continue
    if (info.isSymbolicLink()) {
      const target = readlinkSync(dir)
      if (
        posix.isAbsolute(target) ||
        posix.normalize(posix.join(posix.dirname(dir), target)) !== canonical ||
        ["plugins", `plugins/${plugin}`, `plugins/${plugin}/skills`].some((path) => !lstatSync(join(team, path), { throwIfNoEntry: false })?.isDirectory())
      ) {
        throw new ExportError(`팀 스킬 링크가 정해진 본체를 가리키지 않는다: skills/${name}`)
      }
      dir = canonical
    }
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new ExportError(`팀 스킬 경로가 디렉터리가 아니다: skills/${name}`)
    for (const rel of walkFiles(dir, "team")) {
      const path = join(dir, rel)
      const key = `${name}/${rel}`
      files.set(key, fileContent(key, readFileSync(path), Boolean(statSync(path).mode & 0o100)))
    }
  }
  return files
}

function driftLines(before: Snapshot, after: Snapshot): string[] {
  const paths = changes(before, after).sort(pyPathCompare)
  return TEAM_SKILLS.flatMap((name) =>
    paths
      .filter((key) => key.startsWith(`${name}/`))
      .map((key) => {
        const kind = !before.has(key) ? "없음" : !after.has(key) ? "남음" : "다름"
        return `  ${kind}   skills/${key}`
      }),
  )
}

function preview(repo: string, team: string, plugin: string, sourceRef: string, sourceSha?: string): number {
  const head = gitResult(repo, ["rev-parse", "HEAD"])
  let description = "작업 트리 (git 저장소 아님)"
  if (sourceSha) description = `${sourceRef} (${sourceSha})`
  else if (head.status === 0) {
    description = `작업 트리 (HEAD ${head.stdout.toString().trim()})`
    const roots = ["agents", ...SHARED_SKILLS.flatMap((name) => [...SKILL_ROOTS.map((prefix) => `${prefix}/${name}`), name])]
    if (git(repo, ["--no-optional-locks", "status", "--porcelain", "--", ...roots]).length) description += ", 커밋하지 않은 변경 있음"
  }
  console.log(`원본: ${description}`)
  const lines = driftLines(previewTeam(team, plugin), sourceSnapshot(repo, sourceSha))
  if (!lines.length) {
    console.log("팀 저장소의 사본이 원본과 같다.")
    return 0
  }
  console.log("팀 저장소의 사본이 원본과 어긋난다:")
  console.log(lines.join("\n"))
  console.log(`\n팀 저장소: ${team}\n미반영 팀 변경 조회: node ${SELF} --team-changes`)
  return 1
}

function firstReview(repo: string, file: string, sourceMain: string, team: string, teamMain: string, readTeam: ReturnType<typeof teamReader>): number {
  let points: unknown
  try {
    points = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new ExportError(`첫 대조 JSON 파일을 읽지 못했다: ${file}`)
  }
  if (!Array.isArray(points) || !points.length) throw new ExportError("첫 대조 파일에 스킬별 마지막 내보내기 커밋을 적는다")
  const latestSource = sourceSnapshot(repo, sourceMain)
  const latestTeam = readTeam(teamMain).files
  const seen = new Set<string>()
  let pending = false
  for (const point of points) {
    if (!point || !SHARED_SKILLS.includes(point.skill) || seen.has(point.skill) || typeof point.sourceCommit !== "string" || typeof point.teamCommit !== "string") {
      throw new ExportError("첫 대조 파일의 각 항목에 서로 다른 skill, sourceCommit, teamCommit을 적는다")
    }
    const oldSource = commit(repo, point.sourceCommit)
    const oldTeam = commit(team, point.teamCommit)
    if (!ancestor(repo, oldSource, sourceMain) || !ancestor(team, oldTeam, teamMain)) {
      throw new ExportError(`첫 대조 기준이 양쪽 main의 조상이 아니다: ${point.skill}`)
    }
    seen.add(point.skill)
    const sourceBefore = sourceSnapshot(repo, oldSource, point.skill)
    const teamBefore = readTeam(oldTeam).files
    const prefix = `${point.skill}/`
    const paths = new Set([...sourceBefore.keys(), ...teamBefore.keys(), ...latestSource.keys(), ...latestTeam.keys()])
    const review: string[] = []
    const teamPaths = new Set<string>()
    for (const path of [...paths].filter((path) => path.startsWith(prefix)).sort(pyPathCompare)) {
      const source = latestSource.get(path)
      const theirs = latestTeam.get(path)
      const sourceChanged = !equal(sourceBefore.get(path), source)
      const teamChanged = !equal(teamBefore.get(path), theirs)
      if (!sourceChanged && !teamChanged && equal(source, theirs)) continue
      const same = equal(source, theirs)
      const baselineDiffers = !equal(sourceBefore.get(path), teamBefore.get(path))
      if (teamChanged) teamPaths.add(path)
      const label = same ? "양쪽 동일" : baselineDiffers ? "기존 차이 검토" : teamChanged && sourceChanged ? "양쪽 변경" : teamChanged ? "팀 변경" : "원본 변경"
      if (!same && (teamChanged || baselineDiffers)) pending = true
      review.push(`  ${label} skills/${path}`)
    }
    console.log(`${point.skill} (원본 ${oldSource}, 팀 ${oldTeam})`)
    if (review.length) console.log(review.join("\n"))
    reportTeamChanges(team, oldTeam, teamMain, readTeam, true, (path) => teamPaths.has(path), "첫 대조 기준 뒤의 팀 변경")
  }
  return pending ? 3 : 0
}

export function main(argv: string[], repo = REPO_DIR, env = process.env): number {
  let apply = false
  let report = false
  let cached = false
  let sourceRef = ""
  let firstReviewFile = ""
  let updateBranch = ""
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--apply") apply = true
    else if (arg === "--team-changes") report = true
    else if (arg === "--cached") cached = true
    else if (arg === "--update-branch") {
      const value = argv[++i]
      if (!value || value.startsWith("-")) throw new ExportError("--update-branch 뒤에 체크아웃한 팀 PR 브랜치 이름을 준다")
      updateBranch = value
    } else if (arg === "--source-ref" || arg === "--first-review") {
      const value = argv[++i]
      if (!value || value.startsWith("-")) throw new ExportError(`${arg} 뒤에 ${arg === "--source-ref" ? "커밋이나 브랜치를" : "JSON 파일 경로를"} 준다`)
      if (arg === "--source-ref") sourceRef = value
      else firstReviewFile = value
    } else throw new ExportError(`알 수 없는 인자: ${arg}`)
  }
  if ([apply, report, firstReviewFile, updateBranch].filter(Boolean).length > 1 || (cached && !report) || (sourceRef && (firstReviewFile || report))) {
    throw new ExportError("조회와 적용 방식을 하나만 고른다. --cached는 --team-changes에서 쓴다")
  }
  apply ||= Boolean(updateBranch)

  const sourceSha = sourceRef ? commit(repo, sourceRef) : undefined
  const given = env.TEAM_SKILLS_DIR || setting(repo, "dir")
  if (!given) {
    const missing = "팀 저장소의 위치를 정하지 않았다. git config team-export.dir <팀 워크트리의 루트> 로 정한다"
    if (apply || firstReviewFile) throw new ExportError(missing)
    console.log(`팀 저장소가 없어 건너뛴다: ${missing}`)
    return 0
  }
  const teamDir = posix.normalize(given).replace(/(.)\/$/, "$1")
  if (!isDir(teamDir)) {
    if (apply || firstReviewFile) throw new ExportError(`팀 저장소가 없다: ${teamDir}`)
    console.log(`팀 저장소가 없어 건너뛴다: ${teamDir}`)
    return 0
  }
  const plugin = env.TEAM_PLUGIN || setting(repo, "plugin")
  if (!/^\w[\w.-]*$/.test(plugin)) throw new ExportError("팀 플러그인의 이름을 정하지 않았거나 폴더 이름이 아니다. git config team-export.plugin <이름> 으로 정한다")
  if (!apply && !report && !firstReviewFile) {
    if (!lstatSync(join(teamDir, "skills"), { throwIfNoEntry: false })?.isDirectory()) throw new ExportError("팀의 skills 경로를 확인한다")
    return preview(repo, teamDir, plugin, sourceRef, sourceSha)
  }

  const sourceMain = commit(repo, MAIN)
  const selectedSource = sourceSha ?? sourceMain
  if (apply && !ancestor(repo, selectedSource, sourceMain)) {
    throw new ExportError(`원본 main에 포함된 커밋으로 내보낸다: ${selectedSource}`)
  }
  const team = validateTeamRoot(teamDir)
  if (!cached) git(team, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", "origin", `+refs/heads/main:${MAIN}`])
  const teamMain = commit(team, MAIN)
  const readTeam = teamReader(team, TEAM_SKILLS, plugin)
  if (firstReviewFile) return firstReview(repo, firstReviewFile, sourceMain, team, teamMain, readTeam)
  const point = reviewPoint(repo, sourceMain, team, teamMain, TEAM_SKILLS, readTeam)
  if (reportTeamChanges(team, point.teamCommit, teamMain, readTeam, !cached)) return 3
  if (!apply) {
    console.log(`아직 반영하지 않은 팀 변경이 없다 (${point.teamCommit} → ${teamMain}).`)
    return 0
  }

  checkSource(repo, selectedSource, point)
  const before = readTeam(teamMain)
  const after = sourceSnapshot(repo, selectedSource)
  for (const path of point.imported?.teamOnlyPaths ?? []) {
    const entry = before.files.get(path)
    if (entry) after.set(path, entry)
    else after.delete(path)
  }
  const update = updateBranch ? { branch: updateBranch, readTeam } : undefined
  const { changed, recordChanged, previous } = applyExport(team, teamMain, selectedSource, before, after, update)
  if (changed.length || recordChanged) {
    console.log(`원본: ${selectedSource}\n팀 저장소에 내보냈다:`)
    if (changed.length) console.log(driftLines(previous.files, after).join("\n"))
    console.log(`\n${teamDir} 에서 스킬 변경과 ${EXPORT_RECORD}을 함께 커밋한다.`)
  } else console.log("팀 저장소의 사본이 원본과 같다.")
  return 0
}

export function run(argv: string[], repo = REPO_DIR, env = process.env): number {
  try {
    return main(argv, repo, env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return error instanceof ExportError ? 2 : 1
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = run(process.argv.slice(2))
