#!/usr/bin/env node
import { localPreflight } from "../lib/pr/guarded-write.ts"
// 정리에서 남길 워크트리를 이유와 함께 표시한다. 표시는 git worktree lock 이라 git 도 삭제를 거부한다.
// 다른 도구가 건 lock 도 표시로 본다. 표시한 워크트리는 루프 정리, cleanup worktree, cleanup discard 가 모두 남긴다.
//
// 사용법:
//     keep-worktree.ts <경로> --reason <이유> (--until <조건> | --forever)             표시한다. 이미 orch 가 건 표시가 있으면 이유와 조건을 바꾼다
//     keep-worktree.ts --release <경로> --reason <이유> (--until <조건> | --forever)   누가 건 표시든 풀고 새로 표시한 것으로 바꾼다
//     keep-worktree.ts --release <경로>                                                표시를 푼다
//     keep-worktree.ts                                                                 표시 목록
//
// --until 도 --forever 도 없으면 표시하지 않는다. 조건 없는 표시가 까닭이 사라진 뒤에도 남아 워크트리가 쌓였다(2026-12-28).
// orch 가 건 표시인지는 관리 기록으로만 안다. 조건 없이 하던 때의 표시와 다른 도구의 lock 은 구분되지 않아 둘 다 바꾸지 않고 거절하고, --release 를 함께 준 명령을 알린다.
// 바꾸기는 잠금 파일을 한 번에 바꿔치기해, 실패해도 표시가 풀린 채로 남지 않는다(lib/cleanup/keep-records.ts 의 replaceKeep).
// --until 을 주면 그 조건이 찼을 때 상주 루프의 정리가 표시를 푼다(steps/keep-marks.ts). 조건의 형식은 lib/cleanup/keep-until.ts 가 갖는다.
// 조건과 --forever 는 표시한 뒤 관리 기록(lib/cleanup/keep-records.ts)에 적는다. 적지 못하면 표시는 남기고, 조건으로는 풀리지 않는다고 알리고 1 로 끝난다.
// 표시할 때 이미 찼거나 찰 수 없는 조건은 거절한다. 틀린 PR 번호는 읽지 못한 것과 구분되지 않아 뒤에는 알릴 수 없다.
//
// 종료 코드: 0 했다, 1 못 했거나 NOT-MAIN 거절, 2 사용법 오류

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { waitTimeMs } from "../core/step-ready.ts"
import { expandArgs } from "../lib/args.ts"
import type { KeepUntil } from "../lib/cleanup/keep-records.schema.ts"
import { CHANGED, lockNow, readKeep, recordKeep, replaceKeep, requireSame, withKeepLock, type LockFile } from "../lib/cleanup/keep-records.ts"
import { hasTag, lockText, parseUntil, untilText, type Until } from "../lib/cleanup/keep-until.ts"
import { mergeWaitReference } from "../core/board-pr-reference.ts"
import { editRemoteKeep, parseRemoteUntil, readRemoteKeep, remotePrState, type RemoteKeepUntil } from "../lib/cleanup/remote-keep.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { realPath } from "../lib/fs.ts"
import { git, mainCheckout } from "../lib/git.ts"
import { apiTarget } from "../lib/github/gh.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { KEEP } from "../lib/help/cleanup.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { oneLine } from "../lib/output.ts"
import { orchWord } from "../lib/commands.ts"
import { shQuote } from "../lib/py.ts"
import { keepMarkReason, lockedWorktrees, worktrees } from "./steps/shared.ts"

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  reason: { type: "string" },
  until: { type: "string" },
  forever: { type: "boolean" },
  release: { type: "string" },
  pr: { type: "string" },
  "release-pr": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const

const out = (line: string) => process.stdout.write(`${line}\n`)
const err = (line: string) => process.stderr.write(`${line}\n`)

// 사람에게 보일 표시의 글
function markText(reason: string, until: Until): string {
  return `${reason} (풀리는 조건: ${untilText(until)})`
}

// 기록에 적을 조건. PR 이면 상태를 답한 저장소를 함께 적는다. 이 조건으로 표시하면 안 되면 그 이유를 글로 낸다
function checkedUntil(repo: string, until: Until): KeepUntil | string {
  if ("at" in until) return waitTimeMs(until.at)! <= Date.now() ? `이미 지난 시각이다: ${until.at}` : until
  if ("forever" in until) return until
  const { pr } = until
  const view = jsonResult<{ state?: unknown; url?: unknown }>(github().pulls.viewJson(String(pr), "state,url", { cwd: repo, refresh: true, lookup: "number-one" }))
  const { state, url } = view.ok && view.data ? view.data : {}
  if (state === "MERGED" || state === "CLOSED") return `PR #${pr} 은 이미 ${state === "MERGED" ? "머지됐다" : "머지하지 않고 닫혔다"}`
  const ref = typeof url === "string" ? apiTarget(url) : null
  if (state !== "OPEN" || !ref) return `PR #${pr} 의 상태를 읽지 못했다. 번호가 맞는지 보고 다시 하거나, --until 에 날짜를 준다`
  return { pr, ...ref }
}

// 조건 없이 표시하려 할 때 보이는 예
const NEEDS_END = [
  "keep-worktree: 언제까지 남길지 --until 이나 --forever 가운데 하나를 준다",
  '  끝이 있으면: orch cleanup keep <워크트리> --reason "머지 뒤 측정을 다시 본다" --until "PR #12 머지"  (날짜는 --until "2027-01-31 18:00")',
  '  끝이 없으면: orch cleanup keep <워크트리> --reason "날마다 도는 확인 폴더" --forever',
].join("\n")

function closedBranchPr(repo: string, n: number) {
  const got = jsonResult<{ state?: unknown; headRefName?: unknown; headRefOid?: unknown; isCrossRepository?: unknown; body?: unknown; url?: unknown }>(
    github().pulls.viewJson(n, "state,headRefName,headRefOid,isCrossRepository,body,url", { cwd: repo, repoFromCwd: true, cache: false, refresh: true, lookup: "number-one" }),
  )
  if (!got.ok) throw new Error(got.error)
  const { state, headRefName: name, headRefOid: tip, isCrossRepository, body, url } = got.data ?? {}
  const ref = typeof url === "string" ? apiTarget(url) : null
  if (state !== "CLOSED" || isCrossRepository !== false || typeof name !== "string" || !name || typeof tip !== "string" || !tip || typeof body !== "string" || !ref) {
    throw new Error("이 저장소에서 머지 없이 닫힌 PR 의 브랜치와 본문을 확인하지 못했다")
  }
  return { ref, name, tip, body }
}

function checkRemoteUntil(repo: string, n: number, until: RemoteKeepUntil): void {
  if ("at" in until && Date.parse(until.at) <= Date.now()) throw new Error("이미 지난 시각이다")
  if (!("prs" in until)) return
  if (until.prs.includes(n)) throw new Error("지금 닫힌 PR 자신의 머지를 기다리는 조건은 쓸 수 없다")
  const states = until.prs.map((number) => ({ number, state: remotePrState(repo, number) }))
  for (const { number, state } of states) {
    if (state === "CLOSED") throw new Error(`PR #${number} 이 머지 없이 닫혔다`)
    if (state !== "OPEN" && state !== "MERGED") throw new Error(`기다리는 PR #${number} 의 상태를 읽지 못했다`)
  }
  if (states.every(({ state }) => state === "MERGED")) throw new Error("기다리는 PR 이 모두 머지됐다")
}

function keepRemote(n: number, from: string, notMain: string | undefined, mark: { reason: string; until: RemoteKeepUntil } | null): number {
  const repo = mainCheckout(from)
  const guard = guardWrite(repo, "cleanup keep", notMain)
  if (guard.code !== 0) return guard.code
  try {
    const first = closedBranchPr(repo, n)
    const current = readRemoteKeep(first.body)
    if (current && "error" in current) throw new Error(`${current.error}. PR 본문의 표시 줄을 확인한다`)
    if (!current && !mark) throw new Error("남김 표시가 없다")
    if (mark) checkRemoteUntil(repo, n, mark.until)
    const body = editRemoteKeep(first.body, current, mark)
    withKeepLock(repo, () => {
      // 같은 저장소의 명령은 잠금으로 순서를 정한다. 웹이나 다른 컴퓨터에서 이미 바꾼 본문도 덮지 않는다.
      const last = closedBranchPr(repo, n)
      if (last.body !== first.body || last.tip !== first.tip || last.name !== first.name || last.ref.host !== first.ref.host || last.ref.slug !== first.ref.slug) {
        throw new Error("확인하는 사이 PR 이 바뀌었다. 지금 본문을 확인하고 다시 실행한다")
      }
      localPreflight({ kind: "body", cwd: repo, repo: last.ref, number: n })
      const done = jsonResult(github().pulls.edit(last.ref, n, { body }, { cwd: repo }))
      if (!done.ok) throw new Error(done.error)
    })
    out(mark ? `남김 표시했다 PR #${n} (${first.name}): ${mark.reason}` : `남김 표시를 풀었다 PR #${n} (${first.name})`)
    return 0
  } catch (e) {
    err(`cleanup keep: PR #${n} 의 표시를 바꾸지 못했다 (${oneLine((e as Error).message)})`)
    return 1
  }
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch (e) {
    err(usageError(KEEP, `keep-worktree: ${(e as Error).message}`))
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    out(renderHelp(KEEP))
    return 0
  }
  if (values.until?.split(",").some((condition) => mergeWaitReference(condition.trim())?.repo)) {
    err(usageError(KEEP, "남김 표시는 표시를 건 저장소의 PR 만 기다릴 수 있다. --until 에는 그 저장소의 PR 번호나 시각을 적는다"))
    return 2
  }
  const pr = values.pr ?? values["release-pr"]
  if (pr !== undefined) {
    const n = Number(pr)
    const reason = values.reason?.trim()
    const releasePr = values["release-pr"] !== undefined
    const until = values.forever ? ({ forever: true } as const) : parseRemoteUntil(values.until?.trim() ?? "")
    const mixed = positionals.length || values.release !== undefined || (releasePr && (values.pr !== undefined || values.reason !== undefined || values.until !== undefined || values.forever))
    if (mixed || !/^[1-9]\d*$/.test(pr) || !Number.isSafeInteger(n) || (!releasePr && (!reason || /[\r\n]/.test(reason) || !until || (values.forever && values.until !== undefined)))) {
      err(usageError(KEEP, "PR 에 표시하려면 --pr 번호와 --reason, --until 또는 --forever 를 준다. 풀려면 --release-pr 번호를 준다"))
      return 2
    }
    return keepRemote(n, values.repo ?? process.cwd(), values["not-main"], releasePr ? null : { reason: reason!, until: until! })
  }
  const release = values.release !== undefined
  const given = release ? values.release! : positionals[0]
  const reason = values.reason?.trim()
  const until: Until | null = values.forever ? { forever: true } : values.until === undefined ? null : parseUntil(values.until.trim())
  const misused =
    positionals.length > 1 || (release && (positionals.length > 0 || reason === "")) || (!release && given === undefined && reason !== undefined) || (!release && given !== undefined && !reason)
  if (misused) {
    err(usageError(KEEP, "keep-worktree: 표시는 경로와 --reason, 풀기는 --release <경로> 다"))
    return 2
  }
  if (values.until !== undefined && values.forever) {
    err(usageError(KEEP, "keep-worktree: --until 과 --forever 는 함께 주지 않는다"))
    return 2
  }
  if ((values.until !== undefined || values.forever) && (!reason || !until)) {
    err(usageError(KEEP, "keep-worktree: --until 과 --forever 는 --reason 과 함께 표시할 때만 준다. --until 의 값은 `PR #N 머지` 나 `YYYY-MM-DD HH:MM`(이 컴퓨터 시각)이다"))
    return 2
  }
  if (reason && !until) {
    err(usageError(KEEP, NEEDS_END))
    return 2
  }
  if (reason && hasTag(reason)) {
    err(usageError(KEEP, "keep-worktree: --reason 에 `[orch-until:` 을 적지 않는다. 조건은 --until 로 준다"))
    return 2
  }
  const target = given === undefined ? null : realPath(given)
  // 폴더가 사라진 표시도 풀 수 있게, 경로에서 저장소를 찾지 못하면 --repo 나 작업 폴더를 본다
  const from = target && existsSync(target) ? target : (values.repo ?? process.cwd())
  const repo = mainCheckout(from)
  // 바꾸거나 풀기로 정한 표시. 목록보다 먼저 읽어, 그 뒤에 바뀐 것은 잠금을 얻은 뒤의 확인이 알아본다
  let seen: LockFile | null = null
  try {
    if (target !== null) seen = lockNow(repo, target)
  } catch (e) {
    err(`keep-worktree: 지금 표시를 읽지 못했다(${oneLine((e as Error).message)}): ${target}`)
    return 1
  }
  const marks = lockedWorktrees(repo)
  if (!marks) {
    err(`keep-worktree: git worktree 목록을 읽지 못했다: ${repo}`)
    return 1
  }
  if (target === null) {
    if (!marks.size) out("남김 표시한 워크트리가 없다")
    for (const [path, lock] of marks) {
      const { record } = readKeep(repo, path)
      out(`${path}  ${(record ? markText(record.reason, record.until) : lock) || "(이유 없음)"}`)
    }
    return 0
  }
  if (!worktrees(repo).some(([path]) => realPath(path) === target)) {
    err(`keep-worktree: 이 저장소의 워크트리가 아니거나 주 checkout 이다: ${target}`)
    return 1
  }
  const guard = guardWrite(repo, "cleanup keep", values["not-main"], { worktree: target })
  if (guard.code !== 0) return guard.code
  const marked = marks.get(target)
  if (release && marked === undefined) {
    err(`keep-worktree: 남김 표시가 없다: ${target}`)
    return 1
  }
  // 누가 건 표시든 바꾸는 명령
  const again = `${orchWord()} cleanup keep --release ${shQuote(target)} --repo ${shQuote(repo)} --reason <이유> --until <조건>`
  const now = marked === undefined ? null : readKeep(repo, target)
  // 기다리는 사이 다른 명령이 표시를 바꿨을 때 이어서 할 일
  const next = (e: unknown): string => {
    if ((e as Error).message !== CHANGED) return ""
    const place = `--release ${shQuote(target)} --repo ${shQuote(repo)}`
    return `\n다음: ${orchWord()} cleanup keep --repo ${shQuote(repo)} 로 지금 표시를 본다. 그래도 ${reason ? `바꾸려면 ${again}` : `풀려면 ${orchWord()} cleanup keep ${place}`}`
  }
  if (reason && !release && now && !now.record) {
    const why = now.unread ? "관리 기록을 읽지 못해" : "조건 없이 하던 때의 표시거나 다른 도구의 lock 이라, orch 가 건 것인지 확인할 수 없어"
    err(
      `keep-worktree: 이미 ${keepMarkReason(marked!)} 이다. ${why} 바꾸지 않았다: ${target}\n다음: ${now.unread ? "다시 실행한다" : `바꿔도 되는 표시면 ${again} (끝이 없으면 --until 대신 --forever)`}`,
    )
    return 1
  }
  const checked = until && checkedUntil(repo, until)
  if (typeof checked === "string") {
    err(`keep-worktree: ${now ? "표시를 바꾸지 않았다. 앞의 표시는 그대로다" : "표시하지 않았다"}. ${checked}`)
    return 1
  }
  if (checked && now) {
    try {
      replaceKeep(repo, target, seen, reason!, checked)
    } catch (e) {
      const lost = now.record && !readKeep(repo, target).record
      err(
        `keep-worktree: 표시를 바꾸지 못했다(${oneLine((e as Error).message)}). ${lost ? "앞의 조건이 차도 저절로 풀리지 않는다. 표시 목록을 보고 다시 실행한다" : "앞의 표시는 건드리지 않았다"}: ${target}${next(e)}`,
      )
      return 1
    }
    out(`남김 표시를 바꿨다 ${target}: ${markText(reason!, checked)}. 앞의 표시: ${now.record ? markText(now.record.reason, now.record.until) : marked || "(이유 없음)"}`)
    return 0
  }
  const write = (): number => {
    requireSame(repo, target, seen)
    const done = git(repo, checked ? ["worktree", "lock", "--reason", lockText(reason!, checked), target] : ["worktree", "unlock", target])
    if (done.code !== 0) {
      err(`keep-worktree: ${done.stderr.trim()}`)
      return 1
    }
    if (checked) {
      try {
        recordKeep(repo, target, reason!, checked)
      } catch (e) {
        out(`남김 표시했다 ${target}: ${reason}`)
        err(`keep-worktree: 풀리는 조건을 기록하지 못했다(${oneLine((e as Error).message)}). 표시는 남았고 조건이 차도 저절로 풀리지 않는다. 다음: ${again}`)
        return 1
      }
    }
    out(checked ? `남김 표시했다 ${target}: ${markText(reason!, checked)}` : `남김 표시를 풀었다 ${target}`)
    return 0
  }
  try {
    return withKeepLock(repo, write)
  } catch (e) {
    err(`keep-worktree: ${checked ? "표시하지 않았다" : "표시를 풀지 않았다"}(${oneLine((e as Error).message)}): ${target}${next(e)}`)
    return 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
