// git 호출의 한 벌이다. 주 checkout 찾기, --repo 인자 검사, 기준 브랜치 판정, merge-tree 충돌 판정을 한 곳에 둔다.

import { existsSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { real } from "./fs.ts"
import { run } from "./proc.ts"
import type { RunOptions, RunResult } from "./proc.ts"

export function git(repo: string, args: string[], opts?: RunOptions): RunResult {
  return run(["git", "-C", repo, ...args], opts)
}

// 다른 저장소의 설정을 가져오지 않는다. 같은 저장소의 호출 워크트리에서만 SSH 명령을 읽고 자식 git 환경으로 넘긴다.
export function callerGitSshEnv(repo: string, caller: string): RunOptions["env"] {
  if (process.env.GIT_SSH_COMMAND !== undefined || real(repo) === real(caller) || mainCheckout(repo) !== mainCheckout(caller)) return undefined
  const config = git(caller, ["config", "--get", "core.sshCommand"])
  const command = config.stdout.replace(/\r?\n$/u, "")
  return config.code === 0 && command ? { GIT_SSH_COMMAND: command } : undefined
}

// git 이 dir 에서 저장소를 찾을 수도 있는지. GIT_DIR 이 있거나 dir 이나 그 조상에 .git(파일이나 폴더)이 있으면 true 다.
// 없는 폴더도 받는다. git 탐색의 ceiling 과 파일시스템 경계는 보지 않는다. git 보다 넓게 잡아, 아래 기억을 덜 쓸 뿐 틀린 값을 내지 않는다.
export function gitMayFind(dir: string): boolean {
  if (process.env.GIT_DIR) return true
  let current = resolve(dir)
  for (;;) {
    if (existsSync(join(current, ".git"))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

// 같은 프로세스 안의 기억에 쓰는 열쇠. git 탐색에 닿는 환경 변수를 함께 넣어, 그 값이 바뀌면 다른 칸이 되게 한다.
export function gitMemoKey(...parts: string[]): string {
  const env = process.env
  return JSON.stringify([...parts, env.GIT_DIR, env.GIT_COMMON_DIR, env.GIT_WORK_TREE, env.GIT_CEILING_DIRECTORIES])
}

const mainCheckoutMemo = new Map<string, { main: string; found: boolean }>()

// 보드 등록 목록에서는 한 번의 Git 조회로 최상위 경로를 대조하고 주 체크아웃도 구한다.
// 경로에 줄바꿈이 있어 두 답을 가를 수 없으면 각각 조회한다.
export function registeredRoot(repo: string): string | null {
  const self = real(repo)
  const result = git(repo, ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"])
  if (result.code !== 0) return null
  const lines = result.stdout.replace(/\n$/, "").split("\n")
  if (lines.length !== 2) {
    const top = git(repo, ["rev-parse", "--show-toplevel"])
    return top.code === 0 && top.stdout.trim() && real(top.stdout.trim()) === self ? mainCheckout(self) : null
  }
  const [top, common] = lines.map((line) => line.trim())
  if (!top || !common || real(top) !== self) return null
  const dir = real(common)
  const main = basename(dir) === ".git" ? dirname(dir) : self
  mainCheckoutMemo.set(gitMemoKey(self), { main, found: true })
  return main
}

// repo 의 주 checkout. git 밖이거나 bare 저장소면 받은 폴더(realpath)다.
// 같은 프로세스에서 같은 폴더를 다시 물으면 git 을 띄우지 않고 앞 답을 쓴다. 앞 답을 쓰는 조건은 둘이다.
//   git 이 찾은 답: 받은 폴더와 주 checkout 이 둘 다 아직 있다. 워크트리를 지웠거나 주 checkout 을 옮겼으면 다시 묻는다.
//   받은 폴더를 그대로 돌려준 답: GIT_DIR 이 없고 그 폴더와 조상에 .git 이 없다. 기억할 때도 같은 조건을 본다. 워크트리를 만들거나
//   git init 으로 .git 이 생기면 다시 묻는다. 조상이 bare 저장소가 되어도 답은 받은 폴더 그대로라 따로 보지 않는다.
export function mainCheckout(repo: string): string {
  const self = real(repo)
  const key = gitMemoKey(self)
  const memo = mainCheckoutMemo.get(key)
  if (memo && (memo.found ? existsSync(self) && existsSync(memo.main) : !gitMayFind(self))) return memo.main
  mainCheckoutMemo.delete(key)
  const remember = (main: string, found: boolean): string => {
    if (found || !gitMayFind(self)) mainCheckoutMemo.set(key, { main, found })
    return main
  }
  const common = git(self, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  const commonDir = common.stdout.trim()
  if (common.code !== 0 || !commonDir) return remember(self, false)
  const commonReal = real(commonDir)
  if (basename(commonReal) === ".git") return remember(dirname(commonReal), true)
  const top = git(self, ["rev-parse", "--show-toplevel"])
  const topDir = top.stdout.trim()
  return top.code === 0 && topDir ? remember(real(topDir), true) : remember(self, false)
}

// gh 의 --repo 값(owner/name)처럼 보이는지. 점이나 / 로 시작하는 상대·절대 경로는 아니다
const GH_REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/

// --repo 로 받은 값이 git 작업 트리 안의 디렉터리인지 본다. 맞으면 null, 아니면 사용법 오류의 이유 한 줄이다.
// 명령은 인자를 읽은 직후, 폴더나 파일을 만들기 전에 부르고 이유가 있으면 종료 코드 2 로 멈춘다.
// 없는 경로를 그대로 쓰면 설정 파일을 찾지 못해 빈 설정으로 돌고(lib/config.ts 의 loadConfig 는 {} 다),
// 큐와 로그 폴더를 <작업 디렉터리>/<값>/.orch 아래에 새로 만든다.
// gh 의 --repo 와 이름이 같아 owner/name 을 주기 쉬워, 그 모양이면 로컬 경로라고 알린다.
export function repoArgProblem(value: string): string | null {
  const hint = GH_REPO.test(value) ? ` --repo 는 로컬 경로다. ${value} 는 GitHub 의 owner/name 모양이다. 저장소 체크아웃 경로를 준다` : ""
  let isDir = false
  try {
    isDir = statSync(value).isDirectory()
  } catch {
    // 없거나 읽지 못하는 경로다. 아래에서 디렉터리가 아니라고 알린다
  }
  if (!isDir) return `--repo 가 디렉터리가 아니다: ${value}.${hint}`
  const done = git(value, ["rev-parse", "--is-inside-work-tree"])
  if (done.code !== 0 || done.stdout.trim() !== "true") return `--repo 가 git 작업 트리가 아니다: ${value}.${hint}`
  return null
}

// origin/HEAD 가 가리키는 브랜치 이름(예: main). 읽지 못하면 null 이다.
// main 으로 가정하지 않는다. 기본 브랜치가 main 이 아닌 저장소에서 엉뚱한 브랜치와 비교하게 되기 때문이다.
// null 이면 부르는 쪽이 --base 를 요구하거나 설정값을 쓴다.
export function defaultBase(repo: string): string | null {
  const done = git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
  const ref = done.stdout.trim()
  if (done.code !== 0 || !ref.startsWith("origin/")) return null
  return ref.slice("origin/".length) || null
}

// base 와 head 를 합쳐 본다. 종료 코드 0 은 충돌 없음, 1 은 충돌이고 첫 줄(트리 id)을 뺀 줄이 파일 목록이다.
// GitHub 의 mergeable 은 계산이 늦어 UNKNOWN 이 자주 나오므로 쓰지 않는다.
export function conflicts(repo: string, base: string, head: string): { ok: true; conflict: boolean; files: string[] } | { ok: false; error: string } {
  const done = git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, head])
  if (done.code === 0) return { ok: true, conflict: false, files: [] }
  // merge-tree 는 없는 커밋을 받아도 1 로 끝난다. 그때는 첫 줄에 트리 id 가 없으므로 그것으로 충돌과 구분한다(git 2.50 실측).
  const lines = done.stdout.split("\n")
  if (done.code === 1 && /^[0-9a-f]{40,64}$/.test(lines[0])) {
    const files = [...new Set(lines.slice(1).filter((line) => line))].sort()
    return { ok: true, conflict: true, files }
  }
  return { ok: false, error: `${base} 와 ${head} 를 합쳐 보지 못했다(종료 코드 ${done.code}): ${done.stderr.trim()}` }
}

export function gitBin(): string {
  return process.env.GIT || "git"
}

// 원격 확인에 쓰는 시간. ssh 나 인증이 물으면 멈추지 않고 확인하지 못한 것으로 본다
const REMOTE_CHECK_MS = 20_000

// origin 에 브랜치가 있는지 묻는다. 원격을 읽지 못하면 null 이다. 띄우기와 클라우드 시작이 함께 쓴다
export function remoteBranch(repo: string, branch: string): boolean | null {
  const listed = git(repo, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`], {
    env: { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes" },
    input: "",
    timeoutMs: REMOTE_CHECK_MS,
  })
  // --exit-code 는 찾은 ref 가 없으면 2 다. 그 밖의 실패는 원격을 읽지 못한 것이다
  return listed.code === 0 ? true : listed.code === 2 ? false : null
}
