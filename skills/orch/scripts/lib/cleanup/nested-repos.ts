// 워크트리 안에 든 다른 git 저장소를 찾는다. 읽기만 한다. 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "안에 든 다른 저장소" 가 갖는다.
// 추적 파일이 있는 폴더에서 `git init` 하고 커밋하면 바깥 `git status` 는 깨끗하고, 무시 폴더와 bare 저장소도 status 로 가릴 수 없다. 그래서 폴더를 직접 훑는다.

import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { realPath } from "../fs.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { block, PASS, unknown, type Check } from "./orphan-judge.ts"

// found 는 워크트리 기준 상대 경로다
export type NestedRepos = { ok: true; found: string[] } | { ok: false; reason: string }

// 작업 폴더가 없는(bare) 저장소의 폴더. 이름을 바꾼 .git 도 여기에 걸린다
const BARE = ["HEAD", "objects", "refs"]

const isDir = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true

// 이유에 이름을 적는 수
const SHOWN = 3

// 맨 위의 `.git` 은 이 워크트리의 것이라 세지 않고, 맨 위가 bare 저장소면 `.` 이다. 찾은 저장소에 든 저장소도 찾되 `.git` 과 bare 의 안은 보지 않는다.
// 심볼릭 링크는 따라가지 않는다. 폴더 하나라도 읽지 못하면 모르는 것이다
export function nestedRepos(worktree: string): NestedRepos {
  const found: string[] = []
  for (const queue = [""]; queue.length;) {
    const dir = queue.pop()!
    let entries
    let bare: boolean
    try {
      entries = readdirSync(join(worktree, dir), { withFileTypes: true })
      const names = new Set(entries.map((entry) => entry.name))
      // 빌드 결과에 같은 이름의 파일이 있을 수 있다
      bare = BARE.every((name) => names.has(name)) && ["objects", "refs"].every((name) => isDir(join(worktree, dir, name)))
    } catch (e) {
      return { ok: false, reason: `안에 든 다른 git 저장소를 찾지 못했다: ${(e as Error).message}` }
    }
    if (bare || (dir && entries.some((entry) => entry.name === ".git"))) found.push(dir || ".")
    // 맨 위에는 bare 저장소와 다른 폴더가 섞여 있을 수 있다
    if (bare && dir) continue
    for (const entry of entries) if (entry.isDirectory() && entry.name !== ".git") queue.push(dir ? `${dir}/${entry.name}` : entry.name)
  }
  return { ok: true, found: found.sort() }
}

// 등록된 안쪽 워크트리와 서브모듈을 뺀 나머지. 그 둘은 따로 보는 확인이 막는다. discard-ended.ts 도 부른다
export function otherRepos(worktree: string): NestedRepos {
  const listed = nestedRepos(worktree)
  if (!listed.ok || !listed.found.length) return listed
  const failed = (why: string): NestedRepos => ({ ok: false, reason: `안에 든 다른 git 저장소를 확인하지 못했다: ${oneLine(why)}` })
  const trees = git(worktree, ["worktree", "list", "--porcelain"])
  if (trees.code !== 0) return failed(trees.stderr)
  const lines = trees.stdout.split("\n").filter((line) => line.startsWith("worktree "))
  const registered = new Set(lines.map((line) => realPath(line.slice("worktree ".length))))
  const found = listed.found.filter((rel) => rel === "." || !registered.has(realPath(join(worktree, rel))))
  if (!found.length) return { ok: true, found }
  const staged = git(worktree, ["ls-files", "--stage", "-z"])
  if (staged.code !== 0) return failed(staged.stderr)
  const links = staged.stdout.split("\0").filter((row) => row.startsWith("160000 "))
  const submodules = new Set(links.map((row) => row.slice(row.indexOf("\t") + 1)))
  return { ok: true, found: found.filter((rel) => !submodules.has(rel)) }
}

export function nestedReposCheck(worktree: string): Check {
  const others = otherRepos(worktree)
  if (!others.ok) return unknown(others.reason)
  const { found } = others
  if (!found.length) return PASS
  return block(`안에 다른 git 저장소가 있다: ${found.slice(0, SHOWN).join(", ")}${found.length > SHOWN ? ` 외 ${found.length - SHOWN}개` : ""}`)
}
