// 저장소 안의 모든 객체를 센다. HEAD나 reflog만 보면 인덱스에서 뺀 blob을 놓친다.
import { lstatSync, readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { inside } from "../fs.ts"
import { git } from "../git.ts"

function read(repo: string, ...args: string[]): string {
  const env: Record<string, string | undefined> = Object.fromEntries(
    Object.keys(process.env)
      .filter((k) => k.startsWith("GIT_"))
      .map((k) => [k, undefined]),
  )
  const result = git(repo, args, {
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "" },
  })
  if (result.code !== 0 || result.timedOut || result.stderr) throw new Error("Git 조회 실패")
  return result.stdout
}

// 객체와 참조를 읽는 경로에 링크가 있으면 두 저장소가 같은 원본을 읽을 수 있다.
function independent(dir: string): boolean {
  const queue = [dir]
  while (queue.length) {
    const parent = queue.pop()!
    for (const name of readdirSync(parent, { encoding: "buffer" })) {
      if (!Buffer.from(name.toString()).equals(name)) return false
      const path = join(parent, name.toString())
      const stat = lstatSync(path)
      if (stat.isDirectory()) queue.push(path)
      else if (!stat.isFile() || stat.nlink !== 1) return false
    }
  }
  return true
}

function complete(repo: string): boolean {
  const dir = join(repo, ".git")
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir || !independent(dir)) return false
  for (const part of [
    "shallow",
    "commondir",
    "objects/info/alternates",
    "objects/info/http-alternates",
    "info/grafts",
    "worktrees",
    "rebase-apply",
    "rebase-merge",
    "sequencer",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_START",
    "index.lock",
  ]) {
    if (lstatSync(join(dir, part), { throwIfNoEntry: false })) return false
  }
  return (
    realpathSync(join(dir, "objects")) === join(dir, "objects") &&
    read(repo, "rev-parse", "--show-toplevel", "--is-shallow-repository") === repo + "\nfalse\n" &&
    !read(repo, "config", "--local", "--name-only", "--list")
      .split("\n")
      .some((key) =>
        /^(?:core\.(?:worktree|fsmonitor)|extensions\.(?:worktreeconfig|partialclone)|remote\..+\.(?:promisor|partialclonefilter)|include\.path|includeif\..+\.path|filter\..+)$/i.test(key),
      ) &&
    !read(repo, "fsck", "--full", "--no-dangling")
  )
}

function objects(output: string): Set<string> {
  const ids = output.split("\n")
  if (ids.pop() !== "" || !ids.length || ids.some((id) => !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) throw new Error("Git 객체 목록 미확인")
  return new Set(ids)
}

// 관리자가 지정한 독립 보관 저장소의 로컬 브랜치와 태그만 지속 참조다.
export function preservedCopy(use: string, parent: string, archive: string): boolean {
  if (inside(archive, parent) || inside(parent, archive) || realpathSync(archive) !== archive || !complete(use)) return false
  if (read(use, "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all", "--ignore-submodules=none")) return false
  if (
    read(use, "ls-files", "-v", "-z")
      .split("\0")
      .some((line) => line && !line.startsWith("H "))
  )
    return false
  return archivedObjects(parent, archive, copyObjects(use))
}

export function copyObjects(use: string): string[] {
  return [...objects(read(use, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"))]
}

// 복구할 때는 복사본의 .git 일부가 이미 사라졌을 수 있다.
export function archivedObjects(parent: string, archive: string, all: string[]): boolean {
  if (!all.length || inside(archive, parent) || inside(parent, archive) || realpathSync(archive) !== archive || !complete(archive)) return false
  const saved = objects(read(archive, "rev-list", "--objects", "--no-object-names", "--branches", "--tags"))
  return all.every((id) => saved.has(id))
}
