// WorktreeCreate 훅. Claude 가 워크트리를 만들 때 기본 `.claude/worktrees/<이름>` 대신 자리를 정한다.
//
// 등록된 WorktreeCreate 는 기본 git 만들기를 대신하고, 출력을 비운 채 빠져나가는 종료 코드는 없다.
// stdout 의 마지막 비어 있지 않은 줄이 만든 디렉터리의 절대 경로여야 한다. 아니면 Claude 가 만들기를 실패로 본다.
// 그래서 orch 가 아닌 저장소도 이 훅이 `.claude/worktrees/<이름>` 을 직접 만들어 그 경로를 낸다. 자리는 기본과 같다.
// 이 훅이 등록되면 Claude 는 `.worktreeinclude` 를 적용하지 않는다. 어느 저장소나 같다.
//
// orch 저장소(hooks/lib/worktree-path.ts)면 자리는 <주 checkout>/worktrees/<저장소 이름>/<이름> 이다.
//     먼저 `orca worktree create --repo path:<루트> --name <이름> --setup skip --no-parent --json` 으로 만든다.
//     git 만으로 만들면 Orca 가 외부 워크트리로 숨긴다(2026-10-02). orca 가 만들면 브랜치는 <이름> 이고 이 훅은 브랜치를 만들지 않는다.
//     orca 가 없거나(종료 127), 45초를 넘기거나, JSON 을 읽지 못하면 메시지 없이 git 으로 넘어간다.
//     그 밖 실패나 경로가 자리가 아니면 stderr 에 이유를 남기고, 그 경로가 등록된 워크트리면 성공한다.
// orch 가 아니면 orca 를 부르지 않고 `.claude/worktrees/<이름>` 에 git 으로만 만든다.
//
// git 폴백의 브랜치는 `worktree-<이름>` 이다. 이미 있으면 그 브랜치를, 없으면 원격 기본 브랜치(없으면 HEAD)에서 `-b` 로 만든다.
// 부모 디렉터리는 git 폴백 직전에만 만든다.
// 그 경로가 이 저장소에 등록된 워크트리면 생성 명령을 부르지 않고 그 경로를 낸다.
// 빈 디렉터리는 워크트리가 아니므로 만들기를 이어 간다. 내용이 있는 다른 디렉터리는 실패한다.
// git 과 orca 의 stdout 은 훅 stdout 에 넣지 않는다. 경로 외의 글자가 섞이면 Claude 가 경로를 읽지 못한다.
// 이름은 영문, 숫자, `.`, `_`, `-` 만 남기고 나머지는 `-` 로 바꾼 뒤 앞뒤의 `-` 와 `.` 을 뺀다. 비면 실패한다.
//
// 입력은 stdin 의 JSON(name, cwd)이다. 실패는 종료 코드 1 이다. 테스트는 readInput 으로 입력을 넘긴다.
// hooks.json 의 timeout 은 60초다. orca 의 45초가 지난 뒤 git 폴백이 끝나게 하려는 것이다.

import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, normalize } from "node:path"
import { git } from "../scripts/lib/git.ts"
import { noteRejection } from "../scripts/lib/orca-rejected-flags.ts"
import { RunDeadline, run, watchFailures } from "../scripts/lib/proc.ts"
import type { RunResult } from "../scripts/lib/proc.ts"
import { createRoot, repoUsesOrch } from "./lib/worktree-path.ts"
import { directRun } from "./shell-text.ts"

// 이 훅은 lib/orca.ts 를 거치지 않는다. Orca 가 옵션을 거절해 git 으로 넘어간 것을 orch doctor 가 알리게 한다
watchFailures({ bin: () => "orca", seen: noteRejection })

const ORCA_TIMEOUT_MS = 45_000

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isEmptyDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory() && readdirSync(path).length === 0
  } catch {
    return false
  }
}

function samePath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right)
  } catch {
    return normalize(left) === normalize(right)
  }
}

// porcelain 의 `worktree <경로>` 만 본다. 따옴표로 감싼 경로는 git 이 특수 문자를 넣을 때 쓴다.
function porcelainPath(line: string): string {
  const raw = line.slice("worktree ".length)
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/\\([\\"])/g, "$1")
  return raw
}

function isRegisteredWorktree(root: string, target: string): boolean {
  const listed = git(root, ["worktree", "list", "--porcelain"])
  if (listed.code !== 0) return false
  return listed.stdout.split("\n").some((line) => line.startsWith("worktree ") && samePath(porcelainPath(line), target))
}

function worktreeName(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "")
}

function pipeErr(text: string): void {
  if (text) process.stderr.write(text)
}

function orcaCreatedPath(stdout: string): { ok: true; path: unknown } | { ok: false } {
  const body: unknown = JSON.parse(stdout)
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false }
  const result = (body as { result?: unknown }).result
  if (result != null && (typeof result !== "object" || Array.isArray(result))) return { ok: false }
  const box = (result ?? {}) as { worktree?: unknown }
  if (box.worktree != null && (typeof box.worktree !== "object" || Array.isArray(box.worktree))) return { ok: false }
  const created = (box.worktree ?? {}) as { path?: unknown }
  return { ok: true, path: created.path }
}

// orca 로 만들었고 자리가 target 이면 true 다. 아니면 git 으로 만들도록 false 를 낸다.
function createWithOrca(root: string, name: string, target: string): boolean {
  let done: RunResult
  try {
    done = run(["orca", "worktree", "create", "--repo", `path:${root}`, "--name", name, "--setup", "skip", "--no-parent", "--json"], { cwd: root, timeoutMs: ORCA_TIMEOUT_MS })
  } catch (error) {
    if (error instanceof RunDeadline) return false
    throw error
  }
  if (done.code === 127 || done.timedOut) return false
  pipeErr(done.stderr)
  let parsed: { ok: true; path: unknown } | { ok: false }
  try {
    parsed = orcaCreatedPath(done.stdout)
  } catch {
    return false
  }
  if (!parsed.ok) return false
  if (done.code !== 0 || parsed.path !== target) {
    const shown = parsed.path == null ? "None" : String(parsed.path)
    process.stderr.write(`worktree-create: orca 로 만들지 못해 git 으로 만든다 (path=${shown})\n`)
    return isDirectory(target) && isRegisteredWorktree(root, target)
  }
  return true
}

function gitFallback(root: string, name: string, target: string): boolean {
  const symbolic = git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
  pipeErr(symbolic.stderr)
  const base = symbolic.code === 0 ? symbolic.stdout.trim() : "HEAD"
  const branch = `worktree-${name}`
  mkdirSync(dirname(target), { recursive: true })
  const shown = git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
  pipeErr(shown.stderr)
  const args = shown.code === 0 ? ["worktree", "add", target, branch] : ["worktree", "add", "-b", branch, target, base]
  const added = git(root, args)
  pipeErr(added.stderr)
  if (added.code !== 0) {
    if (!added.stderr) process.stderr.write("worktree-create: git worktree add 가 실패했다\n")
    return false
  }
  return true
}

function emit(target: string): number {
  process.stdout.write(`${target}\n`)
  return 0
}

// 만든 절대 경로를 stdout 에 한 줄로 내고 0 을 돌려준다. 실패는 1 이다.
export function main(readInput?: () => string): number {
  let text = ""
  try {
    text = readInput ? readInput() : readFileSync(0, "utf8")
  } catch {
    process.stderr.write("worktree-create: 입력을 읽지 못했다\n")
    return 1
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    process.stderr.write("worktree-create: 입력을 읽지 못했다\n")
    return 1
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    process.stderr.write("worktree-create: 입력이 객체가 아니다\n")
    return 1
  }
  const payload = data as { name?: unknown; cwd?: unknown }
  const name = worktreeName(payload.name)
  if (!name) {
    process.stderr.write("worktree-create: name 이 비어 있다\n")
    return 1
  }
  const cwd = payload.cwd == null || payload.cwd === "" ? process.cwd() : payload.cwd
  if (typeof cwd !== "string") {
    process.stderr.write("worktree-create: cwd 가 문자열이 아니다\n")
    return 1
  }
  const root = createRoot(cwd)
  if (!root) {
    process.stderr.write("worktree-create: 저장소를 찾지 못했다\n")
    return 1
  }
  const target = repoUsesOrch(root) ? join(root, "worktrees", basename(root), name) : join(root, ".claude", "worktrees", name)
  if (isDirectory(target)) {
    if (isRegisteredWorktree(root, target)) return emit(target)
    if (!isEmptyDirectory(target)) {
      process.stderr.write(`worktree-create: 워크트리가 아닌 디렉터리다: ${target}\n`)
      return 1
    }
  }
  if (repoUsesOrch(root) && createWithOrca(root, name, target)) return emit(target)
  if (!gitFallback(root, name, target)) return 1
  return emit(target)
}

if (directRun(import.meta)) process.exitCode = main()
