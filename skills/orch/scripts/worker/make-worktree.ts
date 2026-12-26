// 지시서의 브랜치로 워크트리를 만들거나 완료한 워크트리를 검사한다.
//
// 사용법:
//     make-worktree.ts --repo DIR --spec FILE --name NAME [--base BRANCH] [--resume-remote]
//     make-worktree.ts --check DIR --spec FILE
//
//     지시서의 줄 머리 `브랜치:` 줄은 하나여야 한다. 판정은 lib/spec/spec.ts 의 launchBranch 가 소유한다.
//     상대 --repo 는 주 checkout 기준으로 푼다. worker 워크트리에서 부른 `../<옆 저장소>` 가 워크트리 옆이 아니라 주 checkout 옆을 가리킨다.
//     만들기: <저장소 최상위>/worktrees/<저장소 이름>/<NAME> 에 만들고 그 경로 한 줄을 낸다.
//       기본 동작은 기존 로컬, 원격 브랜치를 거부하고 origin/<기준 브랜치> 위에 upstream 없는 브랜치를 만든다.
//       push 전에 upstream 이 있으면 원격 브랜치가 gone 으로 보여 정리가 머지된 것으로 읽는다.
//       기준 브랜치는 --base(앞의 origin/ 는 뗀다), 없으면 origin/HEAD, 그것도 없으면 main 이다.
//         원격에 없으면 만들지 않는다. --base 없이 골랐으면 origin/HEAD 를 맞추는 명령을 함께 낸다. 다른 orch 명령도 origin/HEAD 를 읽어, 여기서만 새 이름을 쓰면 서로 어긋난다.
//         원격을 읽지 못하면 방금 받은 추적 ref 로 만들고, --base 없이 골랐으면 경고 한 줄을 낸다.
//       --resume-remote 는 기존 origin 브랜치의 최신 커밋에서 만들고 upstream 을 연결한다.
//       Orca 의 externalWorktreeVisibility 가 hide 면 만들지 않는다. 그 워크트리를 Orca 가 숨겨 worker-start 가 찾지 못한다.
//       만든 뒤 /worktrees/ 를 info/exclude 에 더하고, 저장소의 .claude/settings.local.json 을 복사하고,
//       worktree-deny.ts 의 addDenyRules 를 같은 프로세스에서 불러 deny 규칙과 `orch pr reply` 의 allow 규칙을 더한다. 이유 줄은 내지 않는다(자식 프로세스로 부를 때 stderr 를 버린 것과 같다).
//       deny 규칙을 더하지 못해도 워크트리는 낸다(경고 한 줄).
//     검사(--check): 워크트리의 브랜치, upstream, 원격 끝이 지시서 브랜치와 HEAD 에 맞는지 본다.
//       맞으면 `일치: <브랜치> (HEAD <sha>)`, 아니면 어긋난 것마다 `불일치: <항목> <실제>, 지시서 <기대>` 를 stdout 에 낸다.
//       짧은 출력(진입점의 orch worker check, lib/output.ts)은 `MATCH <브랜치> <sha>` 와 `MISMATCH <항목> <실제 또는 -> <기대>` 다
//
// 종료 코드: 0 성공, 1 거부, 불일치, git 실패, 2 사용법 오류, 지시서 오류
//
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { basename, isAbsolute, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { isFile, real } from "../lib/fs.ts"
import { defaultBase, git, mainCheckout, remoteBranch } from "../lib/git.ts"
import { repoVisibility, repoVisibilityActions } from "../lib/orca.ts"
import { run } from "../lib/proc.ts"
import { shQuote } from "../lib/py.ts"
import { launchBranch } from "../lib/spec/spec.ts"
import { short } from "../lib/output.ts"
import { addDenyRules } from "./worktree-deny.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { CHECK, MAKE_WORKTREE } from "../lib/help/worker.ts"

// fetch 와 worktree add 는 큰 저장소에서 기본 60초를 넘길 수 있다
const GIT_LONG_MS = 600_000

class UsageError extends Error {}

function out(line: string): void {
  process.stdout.write(`${line}\n`)
}

function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

// 작업 폴더가 연결된 워크트리 안이면 주 checkout 의 같은 자리에서 푼다. 주 checkout 과 git 밖에서는 작업 폴더 기준 그대로다
function repoFrom(value: string, cwd: string): string {
  if (isAbsolute(value)) return value
  const top = git(cwd, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) return resolve(cwd, value)
  const topDir = real(top.stdout.trim())
  return resolve(mainCheckout(topDir), relative(topDir, real(cwd)), value)
}

function check(worktree: string, branch: string): number {
  const read = (args: string[]) => git(worktree, args).stdout.trim()
  const head = read(["rev-parse", "HEAD"])
  const checks: [string, string, string][] = [
    ["브랜치", read(["branch", "--show-current"]), branch],
    ["upstream", read(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]), `origin/${branch}`],
    ["원격 끝", read(["ls-remote", "origin", `refs/heads/${branch}`]).split("\t")[0], head],
  ]
  for (const [label, actual, expected] of checks) {
    // 짧은 출력(진입점의 orch worker check)은 판정 낱말 줄이다. 항목 이름의 빈칸은 하이픈으로 잇는다
    if (actual !== expected) out(short() ? `MISMATCH ${label.replaceAll(" ", "-")} ${actual || "-"} ${expected}` : `불일치: ${label} ${actual || "(없음)"}, 지시서 ${expected}`)
  }
  if (checks.every(([, actual, expected]) => actual === expected)) {
    out(short() ? `MATCH ${branch} ${head}` : `일치: ${branch} (HEAD ${head})`)
    return 0
  }
  return 1
}

function create(opts: { repo: string; name: string; base: string; resumeRemote: boolean; branch: string }): number {
  const { name, resumeRemote, branch } = opts
  const top = git(opts.repo, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) throw new UsageError(`git 저장소가 아니다: ${opts.repo}`)
  const repo = real(top.stdout.trim())
  const g = (args: string[], timeoutMs?: number) => git(repo, args, { timeoutMs })
  if (repoVisibility(repo) === "hide") {
    err(
      "거부: 이 저장소는 externalWorktreeVisibility 가 hide 라 git worktree add 로 만든 워크트리를 Orca 가 숨긴다. " +
        `워크트리를 만들기 전에 사용자가 아래 중 하나를 한다(스크립트는 설정을 바꾸지 않는다)\n${repoVisibilityActions(repo)}`,
    )
    return 1
  }
  if (g(["fetch", "-q", "origin"], GIT_LONG_MS).code !== 0) {
    err("git fetch origin 실패")
    return 1
  }
  const base = opts.base ? opts.base.replace(/^origin\//, "") : (defaultBase(repo) ?? "main")
  const exists = (ref: string) => g(["rev-parse", "--verify", "-q", ref]).code === 0
  if (!resumeRemote) {
    // 일반 fetch 는 원격에서 지워진 브랜치의 추적 ref 를 남기고 origin/HEAD 도 옛 이름으로 둔다. 기준 브랜치가 원격에 있는지 다시 본다. null 은 원격을 읽지 못한 것이다
    const there = exists(`refs/remotes/origin/${base}`) && (base === "HEAD" || remoteBranch(repo, base))
    if (there === false) {
      const fix = `. 원격의 기본 브랜치 이름이 바뀌었으면 \`git -C ${shQuote(repo)} remote set-head origin -a\` 로 맞춘 뒤 다시 부르거나 --base 를 준다`
      err(`origin/${base} 가 없다${opts.base ? "" : fix}`)
      return 1
    }
    if (there === null && !opts.base) err(`경고: origin/${base} 브랜치가 원격에 아직 있는지 확인하지 못했다. 방금 받은 origin/${base} 에서 만든다`)
  }
  const wt = join(repo, "worktrees", basename(repo), name)
  let reason = ""
  if (existsSync(wt)) reason = `경로가 이미 있다: ${wt}. 이어서 하는 일이면 --worktree path: 로 띄우고, 새 일이면 다른 이름을 준다`
  else if (exists(`refs/heads/${branch}`)) reason = `로컬 브랜치 ${branch} 가 이미 있다. 이어서 하는 일이면 그 워크트리에 띄우고, 새 일이면 지시서의 브랜치 이름을 바꾼다`
  const remoteExists = exists(`refs/remotes/origin/${branch}`) && (resumeRemote || remoteBranch(repo, branch) !== false)
  if (!reason && remoteExists !== resumeRemote) {
    reason = remoteExists
      ? `원격 브랜치 origin/${branch} 가 이미 있다. 그 브랜치를 이어 받으려면 --resume-remote 를 준다. 새 일이면 지시서의 브랜치 이름을 바꾼다`
      : `이어 받을 원격 브랜치 origin/${branch} 가 없다`
  }
  if (reason) {
    err(`거부: ${reason}`)
    return 1
  }
  if (resumeRemote) {
    // 일반 fetch 는 삭제된 원격 브랜치의 tracking ref 를 남길 수 있다.
    // 브랜치를 명시해 다시 받아 서버의 존재 여부와 현재 tip 을 확인한다.
    const got = g(["fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], GIT_LONG_MS)
    if (got.code !== 0) {
      err(`거부: 이어 받을 원격 브랜치 origin/${branch} 를 받지 못했다\n${got.stderr}`)
      return 1
    }
  }
  const added = g(["worktree", "add", "-q", resumeRemote ? "--track" : "--no-track", "-b", branch, wt, `origin/${resumeRemote ? branch : base}`], GIT_LONG_MS)
  // post-checkout 훅이 실패하면 Git 은 워크트리를 다 만들어 두고 실패로 끝난다. 이어 띄울 수 있으므로 deny 규칙까지 두고 실패를 알린다
  const left = added.code !== 0 && git(wt, ["branch", "--show-current"]).stdout.trim() === branch
  if (added.code !== 0) {
    err(added.stderr)
    if (!left) return 1
  }
  if (g(["check-ignore", "-q", relative(repo, wt)]).code !== 0) {
    const common = g(["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim()
    const exclude = join(common, "info/exclude")
    mkdirSync(join(common, "info"), { recursive: true })
    const text = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
    appendFileSync(exclude, `${!text || text.endsWith("\n") ? "" : "\n"}/worktrees/\n`, "utf8")
  }
  const settings = join(repo, ".claude/settings.local.json")
  if (isFile(settings)) {
    mkdirSync(join(wt, ".claude"), { recursive: true })
    copyFileSync(settings, join(wt, ".claude/settings.local.json"))
  }
  // 자식 프로세스로 부를 때는 파일 쓰기 오류(EACCES 같은 것)도 종료 코드였다. 예외도 같은 경고로 바꾼다
  let denied: number
  try {
    denied = addDenyRules(wt, () => {})
  } catch {
    denied = 1
  }
  if (denied !== 0) err(`경고: deny 규칙을 더하지 못했다: ${wt}/.claude/settings.local.json`)
  if (left) {
    err(`git worktree add 는 실패했지만 워크트리는 남았다: ${wt}. 원인을 확인한 뒤 이어서 하려면 --worktree path:${wt} 로 띄운다`)
    return 1
  }
  out(wt)
  return 0
}

export function main(argv: string[]): number {
  const doc = argv.some((arg) => arg === "--check" || arg.startsWith("--check=")) ? CHECK : MAKE_WORKTREE
  let values
  try {
    const options = {
      ...MAIN_GUARD_OPTIONS,
      repo: { type: "string", default: "" },
      name: { type: "string", default: "" },
      base: { type: "string", default: "" },
      check: { type: "string", default: "" },
      spec: { type: "string" },
      "resume-remote": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    } as const
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    err(usageError(doc, `make-worktree: ${(e as Error).message}`))
    return 2
  }
  if (values.help) {
    out(renderHelp(doc))
    return 0
  }
  try {
    if (!values.spec) throw new UsageError("--spec 이 필요하다")
    let text: string
    try {
      text = readFileSync(values.spec, "utf8")
    } catch {
      throw new UsageError(`지시서가 없다: ${values.spec}`)
    }
    const parsed = launchBranch(text)
    if ("error" in parsed) throw new UsageError(parsed.error)
    const { branch } = parsed
    if (run(["git", "check-ref-format", "--branch", branch]).code !== 0) throw new UsageError(`브랜치 이름이 올바르지 않다: ${branch}`)
    if (values.check) return check(values.check, branch)
    if (!values.repo || !values.name) throw new UsageError("--repo 와 --name 이 필요하다")
    const repo = repoFrom(values.repo, process.cwd())
    const mainGuard = guardWrite(repo, "worker worktree", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
    return create({ repo, name: values.name, base: values.base as string, resumeRemote: values["resume-remote"] as boolean, branch })
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    err(usageError(doc, `make-worktree: ${e.message}`))
    return 2
  }
}

// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) process.exitCode = main(process.argv.slice(2))
