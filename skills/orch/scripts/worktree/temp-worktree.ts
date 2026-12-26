// PR 을 합쳐 보거나 검토할 임시 워크트리를 만들고, 만든 쪽과 용도와 끝나는 조건을 기록한다.
// 스펙: docs/features/orch/orphan-cleanup/spec.md 의 REQ9. 설계는 같은 폴더 design.md 의 「만드는 명령과 기록」 이다.
// 자리, 기록, 표식은 lib/cleanup/temp-records.ts 가, 커밋이 원격에 있는지는 lib/cleanup/temp-commits.ts 가 소유한다.
//
// 사용법:
//     orch worktree temp-add --name <이름> --sha <커밋> --for <PR 번호|dispatch id> --reason <용도> [--repo DIR] [--run <Run>]
//         그 커밋에 detached 워크트리를 만들고 표식과 기록을 남긴다. 커밋은 원격을 받은 뒤 주 checkout 에서 푼다.
//         --sha 는 40자리 해시나 브랜치, 원격 추적 브랜치, 태그의 이름만 받는다. HEAD 처럼 워크트리마다 다른 이름, 겹친 이름, 짧은 해시, main~1 같은 식은 거절한다(commitOf).
//         원격 추적 브랜치는 origin 에서 방금 받은 끝과 같을 때만 받는다(staleTracking).
//         --for 가 숫자면 이 저장소의 PR, 아니면 dispatch 다. PR 이 OPEN 이거나 dispatch 가 살아 있을 때만 만든다.
//         --run 은 진입점이 부른 세션의 Run 으로 채운다. 없으면 비워 둔다.
//         출력: `TEMP-WORKTREE <경로> <40자리 SHA>` 와 안내. 커밋이 원격에 있는지 확인하지 못했으면 그 이유도 낸다.
//         끝나는 조건이 이미 끝났거나, 끊겼거나, 조회하지 못했으면 `TEMP-WORKTREE-REFUSED <이유>. 다음: <할 일>` 과 1 이다.
//         그 자리에 폴더나 git 등록이 있거나, 옛 기록을 다른 자리의 워크트리가 쓰면 `TEMP-WORKTREE-EXISTS <경로>` 와 1 이다.
//         만들다 실패하면 워크트리, 표식, 기록을 되돌리고 1 이다. 되돌리지 못한 것이 있으면 `TEMP-WORKTREE-LEFT <경로>: <남은 것>` 을 낸다.
//     지우는 명령은 없다. `git worktree remove <경로>` 를 쓴다
//
// 종료 코드: 0 성공, 1 만들지 못함, 2 사용법 오류

import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, rmdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"
import { objectOr } from "../core/json.ts"
import { expandArgs } from "../lib/args.ts"
import { LookupError, runWorkers } from "../lib/cleanup/ownership.ts"
import { commitOnRemote, fetchRemoteHeads, REMOTE_HEADS, type RemoteCheck } from "../lib/cleanup/temp-commits.ts"
import { dropTempRecord, readTempRecord, recordInUse, tempName, tempPath, writeMarker, writeTempRecord } from "../lib/cleanup/temp-records.ts"
import type { TempUntil } from "../lib/cleanup/temp-worktrees.schema.ts"
import { listedWorktrees, sessionId } from "../lib/cleanup/verify-records.ts"
import { real, realPath } from "../lib/fs.ts"
import { failureText, github } from "../lib/github/port.ts"
import { git, mainCheckout, repoArgProblem } from "../lib/git.ts"
import { renderHelp } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { next, TEMP_ADD, WORKTREE_NEXT } from "../lib/help/tools.ts"
import { orcaJson } from "../lib/orca.ts"
import { oneLine } from "../lib/output.ts"
import { FINISHED_DISPATCH, heldDispatch, isLive } from "../lib/worker/worker-state.ts"

const USAGE = "사용: orch worktree temp-add --name <이름> --sha <커밋> --for <PR 번호|dispatch id> --reason <용도> [--repo DIR]"

const OPTIONS = {
  name: { type: "string" },
  sha: { type: "string" },
  for: { type: "string" },
  reason: { type: "string" },
  repo: { type: "string" },
  run: { type: "string" },
  help: { type: "boolean" },
} as const

class Usage extends Error {}

type Refusal = { reason: string; action: string }
type Asked = { name: string; sha: string; until: TempUntil; reason: string; run: string | null }

const OTHER = "아직 끝나지 않은 PR 번호나 dispatch id 를 --for 로 준다"

function parseUntil(value: string): TempUntil {
  if (/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) return { pr: Number(value) }
  if (/^[A-Za-z][\w.-]*$/.test(value)) return { dispatch: value }
  throw new Usage(`--for 는 PR 번호나 dispatch id 다: ${value}`)
}

// 모든 워크트리가 함께 쓰는 참조의 자리
const SHARED = ["refs/heads/", "refs/remotes/", "refs/tags/"]
// 줄이지 않은 해시. git 은 이 길이를 참조보다 먼저 해시로 읽는다. GitHub 가 받지 않는 SHA-256 저장소의 64자리는 이름으로 본다
const FULL_HASH = /^[0-9a-f]{40}$/i
// 워크트리마다 다른 커밋을 가리키는 이름. 같은 이름의 브랜치가 있어도 전체 이름으로 줘야 그 브랜치로 본다
const PER_WORKTREE = /^(?:(?:[a-z]+_)*head$|(?:bisect|worktree|rewritten)\/)/i

// --sha 가 가리키는 커밋의 해시나, 정할 수 없는 이유.
// git 이 짐작해 풀게 두지 않는다. HEAD 같은 이름은 부른 워크트리가 아니라 주 checkout 의 것으로 풀리고, 겹친 이름은 말없이 하나로 풀린다.
// 그래서 실제로 있는 참조의 이름과 줄이지 않은 해시만 받는다. 짧은 해시는 브랜치 이름이나 다른 객체와 겹칠 수 있어 받지 않는다
function commitOf(repo: string, asked: Asked, fetched: boolean): { full: string } | { why: string } {
  const value = asked.sha
  const resolve = (name: string): string | null => {
    const done = git(repo, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`])
    return done.code === 0 ? done.stdout.trim() : null
  }
  if (FULL_HASH.test(value)) {
    const full = resolve(value)
    // origin 의 브랜치는 이미 받았다. 포크 PR 이나 브랜치를 지운 PR 의 커밋은 PR head 를 따로 받아야 있다
    return full ? { full } : { why: `커밋을 찾지 못했다: ${value}. PR 의 커밋이면 먼저 git fetch origin refs/pull/${"pr" in asked.until ? asked.until.pr : "<PR 번호>"}/head 로 받는다` }
  }
  if (PER_WORKTREE.test(value)) return { why: `${value} 는 워크트리마다 다를 수 있는 이름이다. 부르는 자리에서 git rev-parse 로 얻은 해시로 준다. 브랜치면 refs/heads/${value} 로 준다` }
  // git 이 그 이름으로 푸는 참조 모두. 원격 이름은 그 원격의 기본 브랜치다
  const names = SHARED.some((prefix) => value.startsWith(prefix)) ? [value] : [...SHARED.map((prefix) => prefix + value), `refs/${value}`, `refs/remotes/${value}/HEAD`]
  const listed = git(repo, ["for-each-ref", "--format=%(refname)", ...names])
  if (listed.code !== 0) return { why: `참조를 읽지 못했다: ${listed.stderr.trim()}` }
  // for-each-ref 는 그 이름 아래의 참조도 낸다
  const refs = listed.stdout.split("\n").filter((ref) => names.includes(ref))
  if (refs.length > 1) return { why: `${value} 라는 이름이 겹친다(${refs.join(", ")}). 참조의 전체 이름이나 40자리 해시를 준다` }
  if (refs.length === 0 || !SHARED.some((prefix) => refs[0].startsWith(prefix)))
    return { why: `이 저장소에 있는 브랜치나 태그가 아니다: ${value}. 원격 브랜치면 먼저 git fetch origin 으로 받고, 짧은 해시나 main~1 같은 식은 git rev-parse 로 얻은 해시로 준다` }
  const full = resolve(refs[0])
  if (!full) return { why: `${refs[0]} 가 커밋을 가리키지 않는다` }
  const stale = refs[0].startsWith("refs/remotes/") ? staleTracking(repo, refs[0], full, fetched) : null
  return stale ? { why: `${stale}. 원하는 커밋의 40자리 해시를 --sha 로 준다` } : { full }
}

// 원격 추적 브랜치 ref 를 그대로 쓸 수 없는 이유. 원격의 지금 끝과 같으면 null 이다.
// 추적 브랜치는 마지막으로 받은 때의 것이라 옛 커밋일 수 있다. 어느 쪽을 원했는지 모르므로 새것을 대신 고르지 않는다.
// origin/X 가 원격의 X 인 것은 받는 설정이 기본값 하나일 때뿐이다. 다르면 이름만 같은 다른 브랜치와 비교하게 되므로 비교하지 않는다
function staleTracking(repo: string, ref: string, full: string, fetched: boolean): string | null {
  const mine = `${ref}(${full})`
  // origin/HEAD 는 origin 의 기본 브랜치를 가리키는 기호 참조다
  const target = git(repo, ["symbolic-ref", "-q", ref])
  const branch = (target.code === 0 ? target.stdout.trim() : ref).match(/^refs\/remotes\/origin\/(.+)$/)?.[1]
  if (!branch) return `${mine} 를 원격의 지금 끝과 비교하지 못했다. 이 명령은 origin 의 브랜치만 받아 본다`
  if (!fetched) return `${mine} 를 원격의 지금 끝과 비교하지 못했다`
  const refspecs = git(repo, ["config", "--get-all", "remote.origin.fetch"])
  if (refspecs.code !== 0 || refspecs.stdout.replace(/\n$/, "").replace(/^\+/, "") !== "refs/heads/*:refs/remotes/origin/*")
    return `${mine} 를 원격의 지금 끝과 비교하지 못했다. remote.origin.fetch 가 기본값 하나가 아니라 원격의 어느 브랜치인지 알 수 없다`
  const now = git(repo, ["rev-parse", "--verify", "--quiet", `${REMOTE_HEADS}${branch}^{commit}`])
  if (now.code !== 0) return `지금 origin 에 ${branch} 브랜치가 없다. 지워졌을 수 있다. 남아 있는 것은 ${mine} 다`
  const tip = now.stdout.trim()
  return tip === full ? null : `${mine} 는 origin 의 지금 끝(${tip})과 다르다`
}

const shownUntil = (until: TempUntil): string => ("pr" in until ? `PR #${until.pr}` : `dispatch ${until.dispatch}`)

// 끝나는 조건으로 쓸 수 없는 이유. 쓸 수 있으면 null 이다
async function untilProblem(repo: string, until: TempUntil): Promise<Refusal | null> {
  return "pr" in until ? prProblem(repo, until.pr) : await dispatchProblem(until.dispatch)
}

function prProblem(repo: string, n: number): Refusal | null {
  const view = github().pulls.viewJson(n, "state", { cwd: repo, cache: false })
  if (!view.ok) return { reason: `PR #${n} 의 상태를 조회하지 못했다: ${oneLine(failureText(view.failure), 300)}`, action: "PR 번호와 `gh auth status` 를 확인하고 다시 부른다" }
  const state = view.value?.state
  if (state === "OPEN") return null
  if (state === "MERGED" || state === "CLOSED") return { reason: `PR #${n} 이 이미 끝났다(${state})`, action: OTHER }
  return { reason: `PR #${n} 의 상태를 알 수 없다(${String(state)})`, action: "`gh pr view` 로 상태를 확인하고 다시 부른다" }
}

// dispatch 가 속한 Run 을 찾아 정리와 같은 worker 행으로 판정한다
async function dispatchProblem(id: string): Promise<Refusal | null> {
  const unread = (why: string): Refusal => ({
    reason: `dispatch ${id} 의 상태를 조회하지 못했다: ${oneLine(why, 300)}`,
    action: `\`orca orchestration worker-show --dispatch ${id}\` 가 되는지 확인하고 다시 부른다`,
  })
  const shown = orcaJson<unknown>(["orchestration", "worker-show", "--dispatch", id])
  if (!shown.ok) return unread(shown.error)
  const run = objectOr(objectOr(shown.data).dispatch).runId
  if (typeof run !== "string" || !run) return unread("Run 을 읽지 못했다")
  let row: Record<string, unknown> | undefined
  try {
    row = (await runWorkers(run)).find((one) => one.dispatchId === id)
  } catch (error) {
    if (!(error instanceof LookupError)) throw error
    return unread(error.message)
  }
  if (!row) return unread(`Run ${run} 의 worker 목록에 없다`)
  const status = String(row.dispatchStatus ?? "")
  const held = heldDispatch([row])
  if (held) return { reason: `dispatch ${id} 가 끊겼거나 끊긴 것인지 알 수 없다(${held.detail})`, action: "worker 를 이어 띄운 뒤 새 dispatch id 를 --for 로 준다" }
  if (status === "failed" || status === "canceled") return { reason: `dispatch ${id} 가 실패했거나 멈췄다(${status})`, action: OTHER }
  if (FINISHED_DISPATCH.has(status) || !isLive(row)) return { reason: `dispatch ${id} 가 이미 끝났다(${status || String(row.workerState ?? "?")})`, action: OTHER }
  return null
}

// 그 자리를 쓸 수 없는 이유. 쓸 수 있으면 null 이다
function taken(repo: string, name: string, path: string): Refusal | null {
  const listed = listedWorktrees(repo)
  if (!listed) throw new Error("워크트리 목록을 읽지 못했다")
  const registered = listed.some((worktree) => worktree.path === realPath(path))
  // 끊긴 링크도 그 자리를 차지하므로 링크를 따라가지 않고 본다
  const there = lstatSync(path, { throwIfNoEntry: false })
  if (there) {
    // 등록만 남은 자리에 다른 폴더가 들어섰을 수 있다. 연결 워크트리에는 .git 파일이 있다
    if (registered && there.isDirectory() && lstatSync(join(path, ".git"), { throwIfNoEntry: false })?.isFile())
      return { reason: "같은 이름의 워크트리가 이미 있다", action: `쓰지 않는 것이면 \`git worktree remove ${path}\` 로 지우거나 다른 이름을 준다` }
    return { reason: "그 자리에 이 저장소의 워크트리가 아닌 것이 이미 있다", action: "내용을 보고 직접 치우거나 다른 이름을 준다" }
  }
  if (registered) return { reason: "폴더는 없지만 git 에 등록이 남아 있다", action: "`git worktree prune` 으로 등록을 지우거나 다른 이름을 준다" }
  const used = recordInUse(repo, name)
  return used === null ? null : { reason: used, action: "`git worktree list` 로 그 워크트리를 확인하고 다른 이름을 준다" }
}

function exists(path: string, why: Refusal): number {
  console.log(`TEMP-WORKTREE-EXISTS ${path}`)
  process.stderr.write(`${withNext(`temp-worktree: ${why.reason}`, why.action)}\n`)
  return 1
}

// 이 호출이 만든 것을 되돌리고, 남은 것을 낸다. 오류가 나도 끝까지 해 본다
function undo(repo: string, name: string, path: string, marker: string): string[] {
  const left: string[] = []
  const attempt = (what: string, work: () => boolean) => {
    try {
      if (!work()) left.push(what)
    } catch (error) {
      left.push(`${what}(${oneLine((error as Error).message, 200)})`)
    }
  }
  // --force 둘은 git 이 만드는 동안 건 잠금까지 넘는다. 등록 전에 실패했으면 git 이 거절하고 지울 것도 없다
  git(repo, ["worktree", "remove", "--force", "--force", path])
  attempt("폴더", () => {
    // 이 호출이 만든 빈 폴더만 지운다. 안에 무엇이 있으면 남긴다
    if (existsSync(path)) rmdirSync(path)
    return true
  })
  attempt("git 등록과 표식", () => listedWorktrees(repo)?.every((worktree) => worktree.path !== realPath(path)) === true)
  attempt("기록", () => {
    const record = readTempRecord(repo, name)
    if (typeof record !== "string" && record.marker === marker) dropTempRecord(repo, name)
    return true
  })
  return left
}

function create(repo: string, path: string, full: string, check: RemoteCheck, asked: Asked): number {
  // 폴더를 먼저 새로 만들어 자리를 맡는다. 같은 이름으로 함께 부른 다른 호출은 여기서 멈추고, 서로의 워크트리를 되돌리지 않는다
  mkdirSync(dirname(path), { recursive: true })
  try {
    mkdirSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    return exists(path, { reason: "같은 이름의 폴더가 방금 생겼다", action: "다른 이름을 준다" })
  }
  const marker = randomUUID()
  try {
    const made = git(repo, ["worktree", "add", "--detach", path, full])
    if (made.code !== 0) throw new Error(`워크트리를 만들지 못했다(종료 코드 ${made.code}): ${made.stderr.trim()}`)
    writeMarker(path, marker)
    writeTempRecord(repo, {
      name: asked.name,
      path,
      sha: full,
      on_remote: check.on === true,
      at: new Date().toISOString(),
      session: sessionId(),
      run: asked.run,
      reason: asked.reason,
      until: asked.until,
      marker,
    })
  } catch (error) {
    const left = undo(repo, asked.name, path, marker)
    if (left.length) console.log(next(`TEMP-WORKTREE-LEFT ${path}: ${left.join(", ")}`, WORKTREE_NEXT))
    process.stderr.write(`${next(`temp-worktree: ${(error as Error).message}`, WORKTREE_NEXT)}\n${left.length ? "만든 것을 다 되돌리지 못했다" : "만든 것을 모두 되돌렸다"}\n`)
    return 1
  }
  console.log(`TEMP-WORKTREE ${path} ${full}`)
  if (check.on === null) console.log(`꺼낸 커밋이 원격에 있는지 확인하지 못해 없던 것으로 적었다: ${check.why}`)
  console.log(`의존성은 이 워크트리 안에서 lockfile 로 설치한다. 끝나는 조건은 ${shownUntil(asked.until)} 이다. 그 전에 다 썼으면 git worktree remove ${path} 로 지운다`)
  return 0
}

async function add(repo: string, asked: Asked): Promise<number> {
  const path = tempPath(repo, asked.name)
  const used = taken(repo, asked.name, path)
  if (used) return exists(path, used)
  const problem = await untilProblem(repo, asked.until)
  if (problem) {
    console.log(withNext(`TEMP-WORKTREE-REFUSED ${problem.reason}`, problem.action))
    return 1
  }
  const unread = fetchRemoteHeads(repo)
  const commit = commitOf(repo, asked, unread === null)
  if ("why" in commit) {
    process.stderr.write(`temp-worktree: ${commit.why}${unread === null ? "" : `. ${unread}`}\n`)
    return 1
  }
  const { full } = commit
  return create(repo, path, full, unread === null ? commitOnRemote(repo, full) : { on: null, why: unread }, asked)
}

function required(values: Record<string, unknown>, key: string, how: string): string {
  const value = oneLine(String(values[key] ?? ""))
  if (!value) throw new Usage(`--${key} 가 필요하다. ${how}`)
  return value
}

export async function main(argv: string[]): Promise<number> {
  const usage = (message: string): number => {
    process.stderr.write(`temp-worktree: ${message}\n${USAGE}\n다음: orch worktree temp-add --help 로 옵션을 확인한다\n`)
    return 2
  }
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS }).values
  } catch (e) {
    return usage((e as Error).message)
  }
  if (values.help) {
    console.log(renderHelp(TEMP_ADD))
    return 0
  }
  const repoArg = values.repo ?? "."
  const problem = repoArgProblem(repoArg)
  if (problem) {
    process.stderr.write(`temp-worktree: ${problem}\n`)
    return 2
  }
  let asked: Asked
  try {
    const named = tempName(values.name ?? "")
    if ("problem" in named) throw new Usage(named.problem)
    asked = {
      name: named.name,
      sha: required(values, "sha", "꺼낼 커밋의 40자리 해시나 브랜치, 태그를 준다"),
      until: parseUntil(required(values, "for", "이 워크트리를 언제까지 쓰는지 PR 번호나 dispatch id 로 준다")),
      reason: required(values, "reason", "무엇에 쓰는지 한 줄로 준다"),
      run: values.run || null,
    }
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    return usage(e.message)
  }
  return add(mainCheckout(real(repoArg)), asked)
}

// 직접 실행할 때만 돈다. 테스트는 main 을 함수로 부른다
if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      process.stderr.write(`temp-worktree: ${(error as Error).message}\n`)
      process.exitCode = 1
    },
  )
}
