// 로컬 브랜치를 확인한 끝 커밋에 그대로 있을 때만 지우는 한 벌이다. 정리 명령은 `git branch -D` 대신 이것을 부른다.
//
// 부르는 쪽은 끝 커밋(checked)을 지워도 되는지 확인하기 전에 읽는다. 확인한 뒤에 읽으면 그 사이에 생긴 커밋을 확인한 것으로 잘못 안다.
//
// 이 저장소 자신에게 보내는 push 로 지운다. --force-with-lease 가 옛 값을 확인하며 지워 비교와 삭제 사이에 생긴 커밋도 잃지 않는다.
// `git branch -D` 는 옛 값을 확인하지 않고, `git update-ref -d` 는 다른 워크트리가 쓰거나 rebase 하는 브랜치도 지운다. 이 push 는 그런 브랜치를 거절한다.
//
// 결과: deleted 지웠다, gone 이미 없다, moved 확인한 뒤 끝 커밋이 바뀌어 남겼다, refused git 이 거절했거나 rebase 가 쓰고 있거나 다른 브랜치의 별칭이라 남겼다.
// 줄은 내지 않는다. 부르는 쪽이 reason 으로 낸다.

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { git as gitIn } from "../git.ts"
import { NO_LIMIT_MS } from "../proc.ts"
import type { RunResult } from "../proc.ts"

export type BranchDelete = { kind: "deleted" } | { kind: "gone" } | { kind: "moved" | "refused"; reason: string }

function git(repo: string, args: string[]): RunResult {
  return gitIn(repo, args, { timeoutMs: NO_LIMIT_MS })
}

// 이 저장소의 워크트리에서 멈춘 `git rebase --update-refs` 가 함께 옮길 브랜치인지. 지우면 그 rebase 를 이어 갈 수 없다.
// `git branch -D` 는 이것을 보고 거절하지만 push 를 받는 쪽은 보지 않는다. 읽지 못하면 던진다
function heldByRebase(repo: string, ref: string): boolean {
  const found = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (found.code !== 0) throw new Error(found.stderr.trim())
  const common = found.stdout.trim()
  const trees = join(common, "worktrees")
  const states = [common, ...(existsSync(trees) ? readdirSync(trees).map((name) => join(trees, name)) : [])].map((dir) => join(dir, "rebase-merge", "update-refs"))
  return states.some((state) => existsSync(state) && readFileSync(state, "utf8").split("\n").includes(ref))
}

// 브랜치를 지우는 push 가 사용자의 설정과 훅에 따라 달라지지 않게 한다. `git branch -D` 는 아래를 보지 않는다.
// 받는 쪽은 -c 를 물려받지 않아 실행 명령에 따로 준다. 다른 워크트리가 체크아웃한 브랜치는 어느 설정에서나 거절하게 한다
const NO_HOOKS = "core.hooksPath=/dev/null"
const PUSH_CONFIG = [NO_HOOKS, "push.gpgSign=false", "push.pushOption=", "push.recurseSubmodules=no"]
const RECEIVE_CONFIG = [NO_HOOKS, "receive.denyDeletes=false", "receive.denyCurrentBranch=refuse", "receive.denyDeleteCurrent=refuse", "receive.autogc=false"]
const RECEIVE_PACK = `git ${RECEIVE_CONFIG.map((pair) => `-c ${pair}`).join(" ")} receive-pack`

export function deleteBranch(repo: string, branch: string, checked: string): BranchDelete {
  const ref = `refs/heads/${branch}`
  // 별칭(symbolic ref)을 push 로 지우면 git 은 별칭이 아니라 가리키는 브랜치를 지운다
  const alias = git(repo, ["symbolic-ref", "-q", ref])
  if (alias.code === 0) return { kind: "refused", reason: `${alias.stdout.trim()} 를 가리키는 별칭이다` }
  try {
    if (heldByRebase(repo, ref)) return { kind: "refused", reason: "진행 중인 rebase 가 함께 옮길 브랜치다" }
  } catch (e) {
    return { kind: "refused", reason: `진행 중인 rebase 를 확인하지 못했다(${(e as Error).message})` }
  }
  const done = git(repo, [...PUSH_CONFIG.flatMap((pair) => ["-c", pair]), "push", `--receive-pack=${RECEIVE_PACK}`, `--force-with-lease=${ref}:${checked}`, repo, `:${ref}`])
  const tip = git(repo, ["rev-parse", "--verify", "-q", ref])
  if (tip.code !== 0) {
    if (done.code !== 0) return { kind: "gone" }
    // `git branch -D` 처럼 추적 설정도 지운다. 없으면 실패하고 할 일이 없다
    git(repo, ["config", "--remove-section", `branch.${branch}`])
    return { kind: "deleted" }
  }
  if (tip.stdout.trim() !== checked) return { kind: "moved", reason: "확인한 뒤 끝 커밋이 바뀌었다" }
  const why = /\[(?:remote )?rejected\].*\((.*)\)/.exec(done.stderr)?.[1] ?? done.stderr.trim().split("\n")[0]
  return { kind: "refused", reason: done.code === 0 ? "git 이 지우지 않았다" : `git 이 거절했다(${why})` }
}
