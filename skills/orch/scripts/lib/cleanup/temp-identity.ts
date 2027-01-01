import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { jsonEqual } from "../../core/json.ts"
import { firstUsage, label } from "../../core/temp-lifecycle.ts"
import { git } from "../git.ts"
import { nestedRepos } from "./nested-repos.ts"
import type { Identity, TempIssue } from "./temp-lifecycle.schema.ts"

export function privateEntry(file: string, kind: "folder" | "marker" = "folder"): Identity {
  const s = lstatSync(file, { bigint: true })
  const marker = kind === "marker"
  if ((marker ? !s.isFile() || s.nlink !== 1n : !s.isDirectory()) || s.uid !== BigInt(process.getuid!()) || (s.mode & 0o7777n) !== (marker ? 0o600n : 0o700n) || s.birthtimeNs <= 0n || s.ino <= 0n)
    throw new Error("전용 폴더나 표식의 소유와 권한을 확인하지 못했다")
  return { dev: String(s.dev), ino: String(s.ino), birthtimeNs: String(s.birthtimeNs), uid: String(s.uid) }
}

export function parentIdentity(parent: string): Identity {
  if (!label(parent) || resolve(parent) !== parent || realpathSync(parent) !== parent) throw new Error("상위 경로가 실경로와 다르다")
  for (let dir = parent; dir !== dirname(dir); dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) throw new Error("워크트리 안에는 발급하지 않는다")
  }
  return privateEntry(parent)
}

export function gitTrees(repo: string): string[] {
  const result = git(repo, ["worktree", "list", "--porcelain", "-z"])
  if (result.code !== 0 || !result.stdout.endsWith("\0\0")) throw new Error("워크트리 목록을 확인하지 못했다")
  return result.stdout
    .slice(0, -2)
    .split("\0\0")
    .map((row) => {
      const field = row.split("\0")[0]
      if (!field.startsWith("worktree /")) throw new Error("워크트리 경로를 확인하지 못했다")
      return field.slice("worktree ".length)
    })
}

export function createIssue(issue: TempIssue, parent: Identity): TempIssue {
  const folder = join(issue.parent, issue.id)
  if (!jsonEqual(parentIdentity(issue.parent), parent)) throw new Error("상위 폴더가 바뀌었다")
  mkdirSync(folder, { mode: 0o700 })
  const created = privateEntry(folder)
  writeFileSync(join(folder, "marker"), issue.marker, { flag: "wx", mode: 0o600, flush: true })
  mkdirSync(join(folder, "use"), { mode: 0o700 })
  return {
    ...issue,
    status: "active",
    firstUse: issue.owner.session,
    usage: firstUsage(issue.owner.session),
    identity: { parent, folder: created, marker: privateEntry(join(folder, "marker"), "marker"), use: privateEntry(join(folder, "use")) },
  }
}

export function checkedUse(issue: TempIssue, fresh = false): string {
  if (issue.status !== "active") throw new Error("발급이 중단됐거나 사용이 끝났다")
  const folder = join(issue.parent, issue.id)
  const use = join(folder, "use")
  const marker = join(folder, "marker")
  const ids = issue.identity
  if (
    !jsonEqual(parentIdentity(issue.parent), ids.parent) ||
    !jsonEqual(privateEntry(folder), ids.folder) ||
    !jsonEqual(privateEntry(marker, "marker"), ids.marker) ||
    !jsonEqual(privateEntry(use), ids.use) ||
    readFileSync(marker, "utf8") !== issue.marker
  )
    throw new Error("발급한 실물과 다르다")
  if (fresh && readdirSync(use).length) throw new Error("새 폴더가 비어 있지 않다")
  return use
}

export function checkCopy(issue: TempIssue): void {
  const use = checkedUse(issue)
  const nested = nestedRepos(use)
  if (!nested.ok || nested.found.length) throw new Error("중첩 저장소 여부를 확인할 수 없다")
  const dotGit = lstatSync(join(use, ".git"), { throwIfNoEntry: false })
  if (dotGit && (issue.owner.purpose !== "copy" || !dotGit.isDirectory() || !jsonEqual(gitTrees(use), [use]))) throw new Error("독립 복사본이 아니다")
}
