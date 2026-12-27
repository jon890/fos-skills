#!/usr/bin/env node
// 남은 작업이 있는 워크트리나 브랜치를 버린다. 사람이 사라질 것을 보고 --confirm <지문> 을 줄 때만 지운다.
// 사용법과 옵션은 lib/help/cleanup.ts 의 DISCARD 가 갖는다(`orch cleanup discard --help`). 조건과 삭제 순서는
// docs/features/orch/orphan-cleanup/design.md 의 "명령" 이 갖는다.
//
// 주 checkout, 기준 브랜치, release/*, 열린 PR 의 base 는 지우지 않는다. 주인, 남김 표시, 사용 중, 확인 실패가 있어도 지우지 않는다.
// 커밋 안 된 변경, 기준에 없는 커밋, 남길 무시 파일은 미리 보기에 낸 뒤 지운다. stash 는 지우지 않는다. 프로세스는 끄지 않는다.
//
// 임시 워크트리(브랜치 없는 워크트리에서 리뷰와 검증 워크트리를 뺀 것)도 받는다. 커밋은 기준 대신 원격에 없는 것을 보이고, 브랜치는 지울 것이 없다.
// 기다려도 풀리지 않는 모름(빈 reflog, 깨진 기록, 표식만 남음)은 그 사실을 보이고 확인을 받아 지운다. 다른 모름과 끝나지 않은 생성 기록의 조건은 거부한다.
//
// --ended 는 PR 이 끝난 임시 워크트리를 모은다(discard-ended.ts). 판정, 지문, 삭제는 이 파일의 것을 함께 쓴다.
//
// 종료 코드: 0 미리 보였거나 지웠다, 1 거부했거나 못 지웠다, 2 사용법 오류

import { createHash } from "node:crypto"
import { existsSync, realpathSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { orchWord } from "../lib/commands.ts"
import { deleteBranch } from "../lib/cleanup/delete-branch.ts"
import { closeTerminal, holderRows, idleShellVerdict, orcaTerminals } from "../lib/cleanup/idle-shells.ts"
import { CHECKS, type CheckName } from "../lib/cleanup/orphan-judge.ts"
import { dropTempRecord } from "../lib/cleanup/temp-records.ts"
import { appendHistory, loadEntries, saveEntries, withOrphanLock } from "../lib/cleanup/orphan-record.ts"
import { allWorkers, LookupError, rowHandles, sessionBase, type WorkerRow } from "../lib/cleanup/ownership.ts"
import { fire } from "../lib/coordinator/events.ts"
import { github } from "../lib/github/port.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { realPath } from "../lib/fs.ts"
import { defaultBase, git as gitIn, mainCheckout } from "../lib/git.ts"
import { DISCARD } from "../lib/help/cleanup.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { NO_LIMIT_MS, run } from "../lib/proc.ts"
import { cwdHolders } from "../lib/process.ts"
import { shQuote } from "../lib/py.ts"
import { LIVE_DISPATCH } from "../lib/worker/workers.ts"
import { collectOrphans, countsAsOwn, hiddenFiles, ownCandidates, statusEntries, unread, type Target } from "./steps/orphan-collect.ts"
import { stoppedContent } from "./remove-worktree.ts"
import { discardEnded } from "./discard-ended.ts"
import { forgetLookups, hasCommit, lookupOf } from "./steps/prs.ts"
import { worktrees, type Pr } from "./steps/shared.ts"
import { releaseDispatches } from "./steps/terminals.ts"

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  base: { type: "string" },
  confirm: { type: "string" },
  ended: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

// 빈 셸을 닫은 뒤 그 셸이 끝나기를 기다리는 시간(초)
const IDLE_GRACE = 10
// 버리는 폴더 줄에 이름을 적는 수
const DROPPED_SHOWN = 10

const out = (line: string) => process.stdout.write(`${line}\n`)
const err = (line: string) => process.stderr.write(`${line}\n`)
const git = (repo: string, ...args: string[]) => gitIn(repo, args, { timeoutMs: NO_LIMIT_MS })
const rows = (text: string) => text.split("\n").filter(Boolean)

export class Refused extends Error {}

type Where = { path: string } | { branch: string }

// content 는 멈춘 git 작업의 내용(stoppedContent). 없으면 null 이다
export type Seen = Target & { content: string | null }

export function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

// 받은 값이 워크트리 경로인지 브랜치 이름인지 정한다. 워크트리가 쓰는 브랜치는 그 워크트리를 대상으로 삼는다
function locate(repo: string, given: string): Where {
  // 주 checkout 을 뺀 워크트리의 [경로, 브랜치]
  const listed = worktrees(repo).map(([tree, branch]) => [realPath(tree), branch])
  const path = isDir(given) ? realPath(given) : null
  if (path === realPath(repo)) throw new Refused("주 checkout 은 버리지 않는다")
  const tree = path ? listed.find(([at]) => at === path) : undefined
  if (path && tree) return { path }
  if (git(repo, "rev-parse", "--verify", "-q", `refs/heads/${given}^{commit}`).code !== 0) {
    throw new Refused(`이 저장소의 워크트리도 로컬 브랜치도 아니다: ${given}`)
  }
  if (git(repo, "branch", "--show-current").stdout.trim() === given) throw new Refused("주 checkout 이 쓰는 브랜치는 버리지 않는다")
  const using = listed.find(([, branch]) => branch === given)
  return using ? { path: using[0] } : { branch: given }
}

// 지금 상태를 새로 읽는다. 버리면 안 되는 이유가 있으면 Refused 를 던진다.
// workers 는 모든 Run 의 worker 행이다. 여럿을 미리 볼 때만 cached(allWorkers) 를 넘기고, 지울 때는 늘 새로 읽는다
export async function inspect(repo: string, base: string, where: Where, workers: () => Promise<WorkerRow[]> = allWorkers): Promise<Seen> {
  forgetLookups()
  const branch = "branch" in where ? where.branch : git(where.path, "branch", "--show-current").stdout.trim()
  // 브랜치가 없으면 임시 워크트리다. 브랜치를 지우지 않으므로 기준과 열린 PR 의 base 를 보지 않는다
  if (branch === base || branch.startsWith("release/")) throw new Refused(`기준 브랜치와 release/* 는 버리지 않는다: ${branch}`)
  const bases = branch ? lookupOf(repo).openBases() : new Set<string>()
  if (!bases) throw new Refused("열린 PR 의 base 를 읽지 못했다")
  if (bases.has(branch)) throw new Refused(`열린 PR 의 base 브랜치다: ${branch}`)
  const collected = await collectOrphans({ repo, base, allWorkers: workers, only: where })
  if (!collected.ok) throw new Refused(collected.reason)
  const target = collected.targets[0]
  if (!target) throw new Refused(branch ? "대상을 찾지 못했다" : "리뷰나 검증 워크트리는 대상이 아니다. 끝나면 orch cleanup sweep 이 지운다")
  if (target.verdict.kind === "owned" || target.verdict.kind === "marked") throw new Refused(target.verdict.reasons.join(", "))
  const names = Object.keys(CHECKS) as CheckName[]
  const stopped = names.flatMap((name) => {
    const check = target.checks[name]
    if (check?.state === "unknown") return target.stuck.includes(check.reason) ? [] : [check.reason]
    // 남은 작업(work)은 사람이 버리겠다고 한 것이라 막지 않는다
    return check?.state === "block" && CHECKS[name] !== "work" ? [check.reason] : []
  })
  const missing = names.filter((name) => !target.checks[name])
  if (stopped.length) throw new Refused([...new Set(stopped)].join(", "))
  if (target.temp?.unread) throw new Refused(target.temp.unread)
  if (missing.length) throw new Refused(`확인하지 않은 것이 있다: ${missing.join(", ")}`)
  // 지문이 없으면 다 읽지 못한 것이다. 남은 작업에 가려져 위에서 걸리지 않았을 수 있다
  if (!target.fingerprint) throw new Refused(`내용을 모두 읽지 못했다${target.checks.commits?.state === "pass" ? "" : ` (${target.checks.commits?.reason})`}`)
  // 위의 기준과 열린 PR 의 base 확인은 처음 읽은 브랜치로 했다
  if (target.branch !== branch) throw new Refused("워크트리의 브랜치가 바뀌었다. 다시 실행한다")
  const content = target.path ? stoppedContent(target.path) : { value: null }
  if ("failed" in content) throw new Refused(withNext(`멈춘 git 작업의 내용을 읽지 못했다 (${content.failed})`, "같은 명령을 다시 실행한다"))
  return { ...target, content: content.value }
}

type Emit = (line: string) => void

function listed(emit: Emit, title: string, items: string[]): void {
  if (!items.length) return
  emit(`${title} ${items.length}개:`)
  // 이름을 보지 못한 것이 지워지지 않게 모두 낸다
  for (const item of items) emit(`  ${item}`)
}

// 이름만으로 버리는 판단이 틀렸으면 지우기 전에 알 수 있게 폴더를 한 줄로 낸다
function droppedLine(emit: Emit, dirs: string[]): void {
  if (!dirs.length) return
  const shown = dirs.slice(0, DROPPED_SHOWN).map((dir) => `${dir}/`)
  const rest = dirs.length - shown.length
  emit(`다시 만들 수 있어 버리는 폴더: ${shown.join(", ")}${rest ? ` 외 ${rest}개` : ""}`)
}

// 미리 보기에 낼 git 출력. 읽지 못한 것을 "사라질 것이 없다" 로 보이지 않게 거부한다
export function shown(what: string, dir: string, ...args: string[]): string {
  const done = git(dir, ...args)
  if (done.code !== 0) throw new Refused(withNext(`${what}을 읽지 못했다 (${done.stderr.trim().split("\n")[0]})`, "같은 명령을 다시 실행한다"))
  return done.stdout
}

// 임시 워크트리의 커밋을 제목과 함께 준 차례대로 낸다
function commitLines(repo: string, shas: readonly string[]): string[] {
  return shas.flatMap((sha) => rows(shown("원격에 없는 커밋", repo, "log", "-1", "--format=%h %s", sha)))
}

// 미리 보기를 확인했다는 값. 임시 워크트리는 미리 보기의 내용이 원격의 상태로도 달라지므로 그것을 섞는다.
// 멈춘 git 작업이 있으면 그 내용도 섞는다. 이름이 같은 다른 작업으로 바뀐 것을 모르고 지우지 않으려는 것이다.
// 유예를 세는 지문에 넣으면 조회 결과나 작업의 내용이 달라질 때마다 하루를 다시 센다
export function confirmation({ fingerprint, temp, autostash, stuck, checks, droppedDirs, content }: Seen): string {
  if (!temp && content === null) return fingerprint
  const seen: unknown[] = temp ? [fingerprint, temp.left, temp.rest, autostash.length ? autostash : null, stuck, checks.changes, droppedDirs] : [fingerprint]
  if (content !== null) seen.push(content)
  return createHash("sha256").update(JSON.stringify(seen)).digest("hex").slice(0, 16)
}

// 무엇이 사라지는지 한 줄씩 낸다
export function describe(repo: string, base: string, target: Seen, emit: Emit): void {
  const { temp, autostash } = target
  const commits = temp ? commitLines(repo, temp.left) : rows(shown("기준에 없는 커밋", repo, "log", "--format=%h %s", `origin/${base}..refs/heads/${target.branch}`))
  const unchecked = temp ? commitLines(repo, temp.rest) : []
  const status = target.path ? shown("커밋 안 된 파일", target.path, "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none") : ""
  const flagged = target.path ? shown("status 에 안 보이게 표시한 파일", target.path, "ls-files", "-v", "-z") : ""
  const name = temp ? `${target.path} (임시 워크트리${temp.record ? `, ${temp.record.reason}` : ""})` : target.path ? `${target.path} (브랜치 ${target.branch})` : `브랜치 ${target.branch}`
  emit(`버릴 대상: ${name}, 끝 커밋 ${target.tip.slice(0, 12)}`)
  for (const reason of target.stuck) emit(`확인할 수 없는 것: ${reason}`)
  if ((temp || target.stopped) && target.checks.changes?.state === "block") emit(`남은 작업: ${target.checks.changes.reason}`)
  if (target.sequence) listed(emit, `멈춘 ${target.sequence.name} 의 차례`, target.sequence.steps)
  listed(emit, temp ? "원격에 없는 커밋" : "기준에 없는 커밋", commits)
  listed(emit, "원격에 있는지 확인하지 못한 커밋", unchecked)
  // 빈 값도 치워 둔 변경이 있다는 뜻이라, 아래에서 읽지 못해 거부하게 둔다
  for (const stash of autostash) {
    // 둘째 부모는 index 다. git add 한 뒤 작업 파일만 되돌린 변경은 거기에만 있다
    const changed = (to: string) => rows(shown("멈춘 작업이 치워 둔 변경", repo, "-c", "core.quotePath=false", "diff", "--name-only", `${stash}^1`, to))
    emit(`멈춘 작업이 치워 둔 변경: autostash ${stash}`)
    listed(emit, "치워 둔 파일", [...new Set([...changed(stash), ...changed(`${stash}^2`)])])
  }
  if (target.path) {
    listed(
      emit,
      "커밋 안 된 파일",
      statusEntries(status).map((entry) => entry.line),
    )
    listed(emit, "status 에 안 보이게 표시한 파일", hiddenFiles(flagged))
    listed(emit, "함께 지워지는 남길 무시 파일", target.keptIgnored)
    droppedLine(emit, target.droppedDirs)
  }
}

function preview(repo: string, base: string, target: Seen, given: string): void {
  describe(repo, base, target, out)
  out("stash 는 지우지 않는다")
  out(`버리려면: ${orchWord()} cleanup discard ${shQuote(target.path ?? target.branch)} --repo ${shQuote(repo)} --confirm ${confirmation(target)}${given}`)
}

function pause(): void {
  const done = run(["sleep", "1"])
  if (done.code !== 0) throw new Error(`sleep 1 이 종료 코드 ${done.code} 로 끝났다: ${done.stderr.trim()}`)
}

function cwdUsers(path: string): number[] {
  const found = cwdHolders(path)
  if (!found.ok) throw new Refused("cwd 프로세스 조회 실패")
  return found.holders.map((h) => h.pid)
}

// 그 워크트리의 Orca 빈 셸을 닫고 프로세스가 빠지기를 기다린다
async function closeShells(path: string): Promise<void> {
  const all = orcaTerminals()
  if (all === null) throw new Refused("터미널 목록 조회 실패")
  const terminals = all.map((t) => (typeof t.worktreePath === "string" ? { ...t, worktreePath: realPath(t.worktreePath) } : t))
  if (!terminals.some((t) => t.worktreePath === path)) {
    if (cwdUsers(path).length) throw new Refused("그 경로를 쓰는 프로세스가 있다")
    return
  }
  const holders = holderRows(cwdUsers(path).map(String))
  if (holders === null) throw new Refused("프로세스 조회 실패")
  const live = (await allWorkers()).filter((row) => LIVE_DISPATCH.has(String(row.dispatchStatus)))
  const verdict = idleShellVerdict({ path, terminals, holders, claimed: new Set(live.flatMap((row) => [...rowHandles(row)])) })
  if ("keep" in verdict) throw new Refused(verdict.keep)
  for (const handle of verdict.close) {
    if (!closeTerminal(handle)) throw new Refused(`터미널을 닫지 못했다: ${handle}`)
    out(`빈 셸 터미널 닫음 ${handle}`)
  }
  for (let waited = 0; cwdUsers(path).length; waited++) {
    if (waited >= IDLE_GRACE) throw new Refused("터미널을 닫은 뒤에도 그 경로를 쓰는 프로세스가 남았다")
    pause()
  }
}

function unchanged(target: Seen, confirm: string): Seen {
  if (confirmation(target) !== confirm) throw new Refused("미리 본 뒤 내용이 바뀌었다. --confirm 없이 다시 보고 확인한다")
  return target
}

// 삭제 직전에는 캐시 없이 열린 PR 을 다시 본다. 읽지 못했거나 이 브랜치의 것인지 모르는 PR 이 있어도 남긴다.
// 임시 워크트리는 거기 띄운 worker 의 브랜치를 본다. 생성 기록의 PR 은 inspect 가 늘 캐시 없이 조회한다
function freshOpenPr(repo: string, base: string, target: Target): void {
  const asked = target.heads.flatMap(({ branch, tip }) => ownCandidates(repo, base, branch).map(([name, exact]) => ({ name, exact, tip })))
  for (const { name, exact, tip } of asked) {
    const query = { state: "open", head: name, fields: "number,headRefName,state,headRefOid,isCrossRepository", limit: 100 } as const
    const found = github().pulls.list(query, { cwd: repo, cache: false, refresh: true, repoFromCwd: true })
    if (!found.ok || !Array.isArray(found.value)) throw new Refused("열린 PR 을 다시 읽지 못했다")
    const open = (found.value as Pr[]).filter((pr) => pr.state === "OPEN").map((pr) => ({ pr, belongs: countsAsOwn(repo, tip, pr, exact) }))
    if (open.some(({ belongs }) => belongs === "own")) throw new Refused(`열린 PR 이 있다: ${name}`)
    const unsure = open.find(({ belongs }) => belongs === "unknown")?.pr
    if (unsure) {
      const fetch = hasCommit(repo, String(unsure.headRefOid ?? ""))
        ? "얕은 클론이면 `git fetch --unshallow` 로 이력을 받고"
        : `\`git fetch origin refs/pull/${unsure.number}/head\` 가 되는지 확인하고`
      throw new Refused(withNext(`열린 ${unread(repo, unsure).replace(/^(PR #\d+)/, `$1(${name})`)}. 이 브랜치의 것인지 몰라 지우지 않는다`, `${fetch} 같은 명령을 다시 실행한다`))
    }
  }
}

// 지운 뒤에 기록을 쓰지 못하는 일이 없게 먼저 읽어 본다
function readableRecord(repo: string): void {
  try {
    loadEntries(repo)
  } catch (e) {
    throw new Refused(`주인 없는 대상 기록을 읽지 못한다: ${(e as Error).message.split("\n")[0]}`)
  }
}

function record(repo: string, target: Target, deleted: boolean): void {
  try {
    appendHistory(repo, [
      {
        at: new Date().toISOString(),
        event: "discarded",
        key: target.key,
        branch: target.branch,
        tip: target.tip,
        reason: [...target.verdict.reasons, ...(deleted ? [] : ["브랜치 남김"])].join(", "),
        path: target.path,
        ignored: target.keptIgnored,
      },
    ])
    if (target.temp?.record) dropTempRecord(repo, target.temp.record.name)
    const entries = loadEntries(repo)
    delete entries[target.key]
    if (deleted && target.branch) delete entries[`branch:${target.branch}`]
    saveEntries(repo, entries)
  } catch (e) {
    // 지우기는 끝났다. 남은 뒷일(이벤트, dispatch 반납)은 이어 간다
    err(`cleanup discard: 기록을 쓰지 못했다 (끝 커밋 ${target.tip}): ${(e as Error).message}`)
  }
}

// 지운 워크트리를 저장소 핸들러에 알린다. 지우기는 끝났으므로 실패해도 결과를 바꾸지 않는다
export async function announce(repo: string, base: string, removed: string[], skipped: { path: string; reason: string }[] = []): Promise<void> {
  try {
    await fire("after-cleanup", { removed, skipped }, { repo, base, run: null, out })
  } catch (e) {
    err(`cleanup discard: after-cleanup 을 내지 못했다: ${(e as Error).message}`)
  }
}

export type RemoveSteps = {
  // 지문 말고 더 볼 것. 저장소 핸들러를 부르기 전과 지우기 직전에 부르고, 지우면 안 되면 Refused 를 던진다
  recheck?: (target: Seen) => void
  // 워크트리를 지운 뒤에 한 번 부른다
  removed: (path: string) => Promise<void>
}

// 지문이 confirm 과 같을 때만 하나를 지운다. 막히면 Refused 를 던진다. 돌려주는 값은 종료 코드다
export async function remove(repo: string, base: string, where: Where, confirm: string, { recheck = () => {}, removed: announced }: RemoveSteps): Promise<number> {
  readableRecord(repo)
  const again = async () => unchanged(await inspect(repo, base, where), confirm)
  let target = await again()
  const path = target.path
  recheck(target)
  if (path) {
    const verdict = await fire("before-cleanup", { worktree: path, branch: target.branch }, { repo, base, run: null, out })
    if (verdict.result !== "pass" && verdict.result !== "none") throw new Refused("저장소 핸들러 거부")
    await again()
    await closeShells(path)
    // gh 를 부르는 동안 생긴 파일을 잃지 않게, 상태를 읽는 확인을 삭제 바로 앞에 둔다
    freshOpenPr(repo, base, target)
    recheck(target)
    target = await again()
    // --force 한 번은 남김 표시(lock)한 워크트리를 지우지 않는다
    const removed = git(repo, "worktree", "remove", "--force", path)
    if (removed.code !== 0) throw new Refused(removed.stderr.trim().split("\n")[0])
    out(`removed ${path}`)
  } else freshOpenPr(repo, base, target)
  const done = target.temp ? null : deleteBranch(repo, target.branch, target.tip)
  // 다른 실행이 먼저 지웠어도 버리려던 것은 없어졌다. 임시 워크트리는 지울 브랜치가 없다
  const deleted = done === null || done.kind === "deleted" || done.kind === "gone"
  if (done === null) out(`HEAD 였던 커밋 ${target.tip}`)
  else if (done.kind === "deleted") out(`deleted branch ${target.branch} (${target.tip})`)
  else out(done.kind === "gone" ? `브랜치 이미 없음 ${target.branch}` : `브랜치 남김 ${target.branch}: ${done.reason}`)

  record(repo, target, deleted)

  if (path) await announced(path)
  if (target.lost.length) {
    try {
      releaseDispatches(
        (await allWorkers()).filter((row) => target.lost.includes(String(row.dispatchId))),
        true,
        out,
        "",
      )
    } catch (e) {
      if (!(e instanceof LookupError)) throw e
      err(`cleanup discard: dispatch ${target.lost.join(", ")} 를 반납하지 못했다: ${e.message}`)
    }
  }
  return deleted ? 0 : 1
}

// 루프의 판정과 겹치지 않게 잠금을 잡고 지운다
export async function locked(repo: string, work: () => Promise<number>): Promise<number> {
  const done = await withOrphanLock(repo, work)
  if (!done) throw new Refused("다른 실행이 주인 없는 대상을 판정하고 있다. 잠시 뒤 다시 한다")
  return done.value
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch (e) {
    err(usageError(DISCARD, `discard: ${(e as Error).message}`))
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    out(renderHelp(DISCARD))
    return 0
  }
  if (values.ended && positionals.length) {
    err(usageError(DISCARD, "discard: --ended 는 끝난 것을 스스로 모으므로 워크트리 경로나 브랜치와 함께 쓰지 않는다"))
    return 2
  }
  if ((positionals.length !== 1 && !values.ended) || values.confirm === "") {
    err(usageError(DISCARD, values.ended ? "discard: --confirm 에 미리 보기가 낸 지문을 준다" : "discard: 워크트리 경로나 브랜치 하나가 필요하다"))
    return 2
  }
  const [given] = positionals
  // 준 옵션을 안내하는 명령에도 그대로 붙인다
  const carried = [values.base ? ` --base ${shQuote(values.base)}` : "", values["not-main"] ? ` --not-main ${shQuote(values["not-main"])}` : ""].join("")
  const repo = mainCheckout(values.repo ?? (given !== undefined && isDir(given) ? given : process.cwd()))
  try {
    if (values.ended) {
      const guard = guardWrite(repo, "cleanup discard", values["not-main"], {})
      return guard.code !== 0 ? guard.code : await discardEnded(repo, values.base || (defaultBase(repo) ?? "main"), values.confirm, carried)
    }
    const where = locate(repo, given)
    const path = "path" in where ? where.path : undefined
    const guard = guardWrite(repo, "cleanup discard", values["not-main"], path ? { worktree: path } : {})
    if (guard.code !== 0) return guard.code
    const session = path ? sessionBase(path) : null
    if (session) throw new Refused(session)
    const base = values.base || (defaultBase(repo) ?? "main")
    if (values.confirm === undefined) {
      preview(repo, base, await inspect(repo, base, where), carried)
      return 0
    }
    return await locked(repo, () => remove(repo, base, where, values.confirm!, { removed: (path) => announce(repo, base, [path]) }))
  } catch (e) {
    if (!(e instanceof Refused || e instanceof LookupError)) throw e
    out(`거부: ${e.message}`)
    return 1
  }
}

export function reportError(e: unknown): void {
  err(`discard: ${(e as Error)?.stack ?? String(e)}`)
  process.exitCode = 1
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, reportError)
}
