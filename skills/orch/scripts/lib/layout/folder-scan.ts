// Orca 에 없는 저장소를 작업 폴더의 이동 대상에 더한다(orch paths folder scan). 받은 폴더 아래에서 도구의 자료가 있는 저장소를 찾는다.
// 추적 파일만 있는 저장소는 옮길 자료가 없어 뺀다.

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { hasToolData, isWorktree } from "../folder-place.ts"
import { plainFile, real, saveText } from "../fs.ts"
import { machineDir } from "../machine/machine.ts"
import { WORK_FOLDER_NAMES } from "../work-folder.ts"
import { parseFolderRepos } from "./folder-repos.schema.ts"

// 받은 폴더에서 내려갈 깊이. 저장소 안과 숨은 폴더, node_modules 는 들어가지 않는다
const DEPTH = 5

const file = () => plainFile(join(machineDir(), "folder-repos.json"))

export function scannedRepos(): string[] {
  try {
    return parseFolderRepos(JSON.parse(file().read((path) => readFileSync(path, "utf8"))))
  } catch {
    return []
  }
}

const isDir = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true

// 주 checkout 이고 작업 폴더에 도구의 자료가 있는지
function hasFolder(main: string): boolean {
  try {
    return isDir(join(main, ".git")) && WORK_FOLDER_NAMES.some((name) => isDir(join(main, name)) && hasToolData(main, name))
  } catch {
    return false
  }
}

function reposUnder(dir: string, depth: number): string[] {
  if (isDir(join(dir, ".git")) || isWorktree(dir)) return hasFolder(dir) ? [real(dir)] : []
  if (depth === 0) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    // 읽을 권한이 없는 폴더는 건너뛴다
    return []
  }
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules").flatMap((entry) => reposUnder(join(dir, entry.name), depth - 1))
}

export function scanRepos(dir: string): { added: string[]; all: string[] } {
  const before = scannedRepos()
  const kept = before.filter(hasFolder)
  const added = reposUnder(dir, DEPTH).filter((repo) => !kept.includes(repo))
  const all = [...kept, ...added].sort()
  if (added.length > 0 || kept.length !== before.length) saveText(file(), `${JSON.stringify(all)}\n`)
  return { added, all }
}
