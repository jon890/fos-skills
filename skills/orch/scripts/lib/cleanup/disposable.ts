// git 이 무시하는 파일 가운데 워크트리를 지워도 잃는 것이 없는 것과 남겨야 하는 것을 나눈다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "무시 파일" 절이 갖는다. 읽지 못하면 버릴 수 있다고 보지 않는다.

import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, type Stats } from "node:fs"
import { basename, dirname, join, sep } from "node:path"
import { isObject } from "../../core/json.ts"
import { SETTINGS_REL, WORKTREE_RULES } from "../../worker/worktree-deny.ts"
import { git } from "../git.ts"
import { WORK_FOLDER_NAMES, workFolderNamePattern } from "../work-folder.ts"

// 다시 만들 수 있는 산출물. 폴더는 무시 규칙이 그 폴더를 직접 가리킬 때만 버린다
export const REBUILDABLE_DIRS = ["node_modules", ".venv", ".gradle", "build", "dist", "out", "target", ".next", "coverage", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]
export const REBUILDABLE_FILE = /^\.DS_Store$|\.pyc$|\.tsbuildinfo$/
// orch 가 워크트리에 쓰는 지시서. 원본이 orch 루트에 있어 버려도 된다. 워크트리의 폴더는 주 checkout 과 따로 옮겨져 두 이름을 모두 본다
export const ORCH_SPEC = new RegExp(`^${workFolderNamePattern()}\\/worker-specs\\/(?:spec-common\\.md$|[0-9a-f]{12}\\/)`)

// 주 checkout 과 비교하는 파일의 상한. 넘으면 비교하지 않고 남긴다
export const COMPARE_MAX_FILES = 1000
export const COMPARE_MAX_BYTES = 50 * 1024 * 1024

// dropped 는 이름으로 통째로 버리는 폴더다. 판단이 틀렸으면 지우기 전에 알 수 있게 낸다
export type Ignored = { ok: true; keep: string[]; dropped: string[] } | { ok: false; reason: string }

// worker 가 남긴 출력이라 그 아래에는 이름으로 버리는 규칙을 쓰지 않는다
export const inScratch = (rel: string): boolean => WORK_FOLDER_NAMES.map((name) => `${name}/scratch`).some((scratch) => rel === scratch || rel.startsWith(`${scratch}/`))

class Unreadable extends Error {}

function statOf(file: string): Stats | null {
  try {
    return lstatSync(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw error
  }
}

// ours 의 값이 모두 main 에 있거나 worker 를 띄울 때 더한 규칙인지
function covered(ours: unknown, main: unknown, at: string): boolean {
  if (Array.isArray(ours)) {
    const added: readonly string[] = WORKTREE_RULES[at] ?? []
    const base = Array.isArray(main) ? main.map((item) => JSON.stringify(item)) : []
    return ours.every((item) => base.includes(JSON.stringify(item)) || (typeof item === "string" && added.includes(item)))
  }
  if (isObject(ours)) return Object.entries(ours).every(([key, value]) => covered(value, isObject(main) ? main[key] : undefined, at ? `${at}.${key}` : key))
  return JSON.stringify(ours) === JSON.stringify(main)
}

function sameSettings(mine: string, theirs: string): boolean {
  try {
    const main = statOf(theirs) ? JSON.parse(readFileSync(theirs, "utf8")) : {}
    return covered(JSON.parse(readFileSync(mine, "utf8")), main, "")
  } catch {
    return false
  }
}

// 안의 .gitignore 에 `*` 만 두어 스스로를 무시하는 폴더인지(pytest, ruff, mypy 캐시와 uv 의 .venv). 되살리는 `!` 줄이 있으면 아니다
function ignoresItself(dir: string): boolean {
  const file = join(dir, ".gitignore")
  // git 은 링크인 .gitignore 를 읽지 않는다
  if (!statOf(file)?.isFile()) return false
  // git 은 앞에 공백이 있거나 CR 이 붙은 `*` 를 이 규칙으로 보지 않는다. 되살리는 줄은 공백이 붙어 있어도 있는 것으로 본다
  const lines = readFileSync(file, "utf8").split("\n")
  return lines.includes("*") && !lines.some((line) => line.trimStart().startsWith("!"))
}

// 무시하는 폴더를 규칙이 이름으로 가리키는지. 상위 폴더가 무시됐거나(`data/` 의 data/build) 규칙의 끝이 `*` 뿐이면(`data/*`) 아니다.
// 그런 폴더는 산출물이라는 근거가 이름뿐이다. 확인하지 못하면 null 이다
function namedByRule(worktree: string, dir: string): boolean | null {
  const parent = dirname(dir)
  if (parent !== ".") {
    // 추적 파일이 있는 폴더는 --no-index 가 없으면 무시하지 않는 것으로 나온다
    const above = git(worktree, ["check-ignore", "-q", "--no-index", parent])
    if (above.code !== 1) return above.code === 0 ? false : null
  }
  const shown = git(worktree, ["check-ignore", "-v", dir])
  if (shown.code !== 0) return null
  // `<파일>:<줄>:<규칙><TAB><경로>`
  const rule = /^.*?:\d+:(.*)\t/s.exec(shown.stdout)?.[1]
  if (rule === undefined) return null
  return !/^\**$/.test(rule.trim().replace(/\/$/, "").split("/").at(-1)!)
}

// git 이 폴더를 통째로 무시하고 그 안에 추적 파일이 없는지. 확인하지 못하면 null 이다. 상위 폴더가 무시된 것도 센다.
// 지문이 무엇을 셀지 정할 때 쓴다. 버려도 되는지는 disposableFolder 가 본다.
// 끝에 / 를 붙여 물으면 `build/*` 처럼 안의 파일만 무시하는 규칙에도 0 이 나와 붙이지 않는다.
// 스스로를 무시하는 폴더는 그렇게 물으면 1 이라 안의 .gitignore 를 직접 본다
export function ignoresFolder(worktree: string, dir: string): boolean | null {
  const done = git(worktree, ["check-ignore", "-q", dir])
  if (done.code !== 0 && done.code !== 1) return null
  if (done.code === 1 && !ignoresItself(join(worktree, dir))) return false
  // 추적 파일이 있으면(git add -f) 손으로 쓰는 폴더일 수 있어 안의 파일을 하나씩 본다
  const tracked = git(worktree, ["ls-files", "-z", "--", dir])
  return tracked.code === 0 ? tracked.stdout === "" : null
}

// 무시 규칙이 폴더를 직접 가리키거나 폴더가 스스로를 무시하고, 그 안에 추적 파일이 없는지. 그럴 때만 알리지 않고 버린다. 확인하지 못하면 null 이다
function disposableFolder(worktree: string, dir: string): boolean | null {
  const ignored = ignoresFolder(worktree, dir)
  if (!ignored) return ignored
  return git(worktree, ["check-ignore", "-q", dir]).code === 1 ? true : namedByRule(worktree, dir)
}

export function classifyIgnored({ worktree, main, rebuildable = [] }: { worktree: string; main: string; rebuildable?: readonly string[] }): Ignored {
  const listed = git(worktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])
  if (listed.code !== 0) return { ok: false, reason: `무시 파일 목록을 읽지 못했다: ${listed.stderr.trim().split("\n")[0] || `종료 코드 ${listed.code}`}` }

  const names = new Set([...REBUILDABLE_DIRS, ...rebuildable])
  const ignoredDirs = new Map<string, boolean>()
  const keep = new Set<string>()
  const seen = new Set<string>()
  const dropped = new Set<string>()
  let files = 0
  let bytes = 0

  // 이름이 산출물이고 무시 규칙이 그 폴더를 직접 가리키는지. 상위 폴더가 무시됐거나 안의 파일이 모두 무시돼 접힌 폴더는 거짓이다
  const rebuilt = (dir: string): boolean => {
    if (inScratch(dir) || !names.has(basename(dir))) return false
    let known = ignoredDirs.get(dir)
    if (known === undefined) {
      const answer = disposableFolder(worktree, dir)
      if (answer === null) throw new Unreadable(`무시 규칙을 확인하지 못했다: ${dir}`)
      known = answer
      ignoredDirs.set(dir, known)
    }
    if (known) dropped.add(dir)
    return known
  }

  const underRebuilt = (rel: string): boolean => {
    const parts = rel.split("/")
    return parts.slice(0, -1).some((_, i) => rebuilt(parts.slice(0, i + 1).join("/")))
  }

  const file = (rel: string, stat: Stats): void => {
    if (seen.has(rel)) return
    seen.add(rel)
    if ((REBUILDABLE_FILE.test(basename(rel)) && !inScratch(rel)) || ORCH_SPEC.test(rel)) return
    const mine = join(worktree, rel)
    const theirs = join(main, rel)
    const other = statOf(theirs)
    if (stat.isSymbolicLink()) {
      // 링크를 지워도 가리키는 파일은 남는다. 주 checkout 의 같은 자리를 가리키거나 같은 링크일 때만 버린다
      if (other?.isSymbolicLink() && readlinkSync(theirs) === readlinkSync(mine)) return
      if (other && realpathSync(mine) === realpathSync(theirs)) return
      keep.add(rel)
      return
    }
    if (rel === SETTINGS_REL && stat.isFile() && sameSettings(mine, theirs)) return
    files += 1
    bytes += stat.size
    // 주 checkout 의 같은 자리가 링크를 거쳐 이 워크트리 안이면 원본은 워크트리에 있다
    const borrowed = other?.isFile() && realpathSync(theirs).startsWith(realpathSync(worktree) + sep)
    if (borrowed || files > COMPARE_MAX_FILES || bytes > COMPARE_MAX_BYTES || !stat.isFile() || !other?.isFile() || other.size !== stat.size || !readFileSync(mine).equals(readFileSync(theirs)))
      keep.add(rel)
  }

  const walk = (rel: string): void => {
    const stat = statOf(join(worktree, rel))
    if (!stat) throw new Unreadable(`무시 파일을 읽지 못했다: ${rel}`)
    if (!stat.isDirectory()) return file(rel, stat)
    if (rebuilt(rel)) return
    for (const name of readdirSync(join(worktree, rel)).sort()) {
      // 상한을 넘으면 더 읽지 않는다. 이 폴더를 남기는 것으로 충분하다
      if (files > COMPARE_MAX_FILES || bytes > COMPARE_MAX_BYTES) {
        keep.add(`${rel}/`)
        return
      }
      walk(`${rel}/${name}`)
    }
  }

  try {
    for (const entry of listed.stdout.split("\0").filter(Boolean)) {
      const rel = entry.replace(/\/$/, "")
      if (!underRebuilt(rel)) walk(rel)
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Unreadable ? error.message : `무시 파일을 읽지 못했다: ${(error as Error).message}` }
  }
  return { ok: true, keep: [...keep].sort(), dropped: [...dropped].sort() }
}
