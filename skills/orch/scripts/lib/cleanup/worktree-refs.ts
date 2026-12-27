// 워크트리 하나에만 있는 ref 를 읽는다. 워크트리를 지우면 함께 사라지고, 다른 워크트리의 git 에는 보이지 않는다.
// 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "워크트리 전용 ref" 가 갖는다.

import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { realPath } from "../fs.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { block, PASS, unknown, type Check } from "./orphan-judge.ts"
import type { RemoteCheck } from "./temp-commits.ts"

// git 이 워크트리마다 따로 두는 자리(git-worktree 문서의 REFS)
const OWN = ["refs/worktree/", "refs/bisect/", "refs/rewritten/"]

export type OwnRef = { sha: string; type: string; name: string }
export type OwnRefs = { ok: true; refs: OwnRef[] } | { ok: false; reason: string }

const absent = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT"

// 폴더가 사라진 워크트리의 등록 자리. 없으면 null 이다. 읽지 못하면 던진다
function registration(repo: string, path: string): string | null {
  const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (common.code !== 0) throw new Error(common.stderr)
  const root = join(common.stdout.trim(), "worktrees")
  let names: string[] = []
  try {
    names = readdirSync(root)
  } catch (e) {
    if (!absent(e)) throw e
  }
  for (const at of names.map((name) => join(root, name))) {
    try {
      if (realPath(dirname(resolve(at, readFileSync(join(at, "gitdir"), "utf8").trim()))) === path) return at
    } catch (e) {
      // 이 파일이 없는 자리는 git 도 워크트리로 세지 않는다
      if (!absent(e)) throw e
    }
  }
  return null
}

// 그 워크트리의 ref 와 reflog 를 읽을 자리. missing 이면 폴더가 사라지고 등록만 남은 워크트리다. 등록도 없으면 null 이고, 읽지 못하면 던진다
export function gitPlace(repo: string, path: string, missing: boolean): string | null {
  return missing ? registration(repo, path) : path
}

export function worktreeRefs(repo: string, path: string, missing: boolean): OwnRefs {
  try {
    const at = gitPlace(repo, path, missing)
    if (at === null) return { ok: true, refs: [] }
    // Git 은 깨진 ref 를 건너뛰고도 0 으로 끝난다. 경고가 번역되지 않게 이 호출의 로캘만 고정한다.
    const listed = git(at, ["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)", ...OWN], { env: { LC_ALL: "C" } })
    if (listed.code !== 0) throw new Error(oneLine(listed.stderr) || `종료 코드 ${listed.code}`)
    const warnings = listed.stderr.matchAll(/^warning: ignoring (?:broken ref|ref with broken name) (.+)$/gm)
    const broken = [...warnings].find(([, name]) => OWN.some((prefix) => name.startsWith(prefix)))
    if (broken) throw new Error(`Git 이 망가진 ref 를 건너뛰었다 (${broken[1]})`)
    const refs = listed.stdout
      .split("\n")
      .filter(Boolean)
      .map((row) => row.split(" "))
      .map(([sha, type, name]) => ({ sha, type, name }))
    return { ok: true, refs }
  } catch (e) {
    return { ok: false, reason: `워크트리 전용 ref 를 읽지 못했다: ${oneLine((e as Error).message)}` }
  }
}

// 전용 ref 가 가리키는 것이 다른 곳에도 있는지. kept 는 그 커밋이 기준이나 원격에 있는지다. 커밋이 아니면 확인할 길이 없어 남긴다
export function ownRefsCheck(refs: readonly OwnRef[], kept: (sha: string) => RemoteCheck): Check {
  let unsure: Check = PASS
  const left: string[] = []
  for (const { sha, type, name } of refs) {
    const seen: RemoteCheck = type === "commit" ? kept(sha) : { on: false }
    if (seen.on === null) unsure = unknown(`${name} 의 커밋이 원격에 있는지 확인하지 못했다: ${seen.why}`)
    else if (!seen.on) left.push(name)
  }
  return left.length ? block(`이 워크트리에만 있는 ref 의 커밋이 원격에 없다: ${left[0]}${left.length > 1 ? ` 외 ${left.length - 1}개` : ""}`) : unsure
}
