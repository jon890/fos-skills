#!/usr/bin/env node
// 정리에서 남길 워크트리를 이유와 함께 표시한다. 표시는 git worktree lock 이라 git 도 삭제를 거부한다.
// 다른 도구가 건 lock 도 표시로 본다. 표시한 워크트리는 루프 정리, cleanup worktree, cleanup discard 가 모두 남긴다.
//
// 사용법:
//     keep-worktree.ts <경로> --reason <이유> [--until <조건>]   표시한다
//     keep-worktree.ts --release <경로>                          표시를 푼다
//     keep-worktree.ts                                           표시 목록
//
// --until 을 주면 그 조건이 찼을 때 상주 루프의 정리가 표시를 푼다(steps/keep-marks.ts). 조건의 형식은 lib/cleanup/keep-until.ts 가 갖는다.
// 조건은 표시한 뒤 관리 기록(lib/cleanup/keep-records.ts)에 적는다. 적지 못하면 표시는 남기고, 조건으로는 풀리지 않는다고 알리고 1 로 끝난다.
// 표시할 때 이미 찼거나 찰 수 없는 조건은 거절한다. 틀린 PR 번호는 읽지 못한 것과 구분되지 않아 뒤에는 알릴 수 없다.
//
// 종료 코드: 0 했다, 1 못 했거나 NOT-MAIN 거절, 2 사용법 오류

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { waitTimeMs } from "../core/step-ready.ts"
import { expandArgs } from "../lib/args.ts"
import type { KeepUntil } from "../lib/cleanup/keep-records.schema.ts"
import { readKeep, recordKeep } from "../lib/cleanup/keep-records.ts"
import { hasTag, lockText, parseUntil, untilText, type Until } from "../lib/cleanup/keep-until.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { realPath } from "../lib/fs.ts"
import { git, mainCheckout } from "../lib/git.ts"
import { apiTarget } from "../lib/github/gh.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { KEEP } from "../lib/help/cleanup.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { oneLine } from "../lib/output.ts"
import { keepMarkReason, lockedWorktrees, worktrees } from "./steps/shared.ts"

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  reason: { type: "string" },
  until: { type: "string" },
  release: { type: "string" },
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
  const { pr } = until
  const view = jsonResult<{ state?: unknown; url?: unknown }>(github().pulls.viewJson(String(pr), "state,url", { cwd: repo, refresh: true, lookup: "number-one" }))
  const { state, url } = view.ok && view.data ? view.data : {}
  if (state === "MERGED" || state === "CLOSED") return `PR #${pr} 은 이미 ${state === "MERGED" ? "머지됐다" : "머지하지 않고 닫혔다"}`
  const ref = typeof url === "string" ? apiTarget(url) : null
  if (state !== "OPEN" || !ref) return `PR #${pr} 의 상태를 읽지 못했다. 번호가 맞는지 보고 다시 하거나, --until 없이 표시한다`
  return { pr, ...ref }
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
  const release = values.release !== undefined
  const given = release ? values.release! : positionals[0]
  const reason = values.reason?.trim()
  const until = values.until === undefined ? null : parseUntil(values.until.trim())
  const misused =
    positionals.length > 1 || (release && (positionals.length > 0 || reason !== undefined)) || (!release && given === undefined && reason !== undefined) || (!release && given !== undefined && !reason)
  if (misused) {
    err(usageError(KEEP, "keep-worktree: 표시는 경로와 --reason, 풀기는 --release <경로> 다"))
    return 2
  }
  if (values.until !== undefined && (release || !reason || !until)) {
    err(usageError(KEEP, "keep-worktree: --until 은 표시할 때만 주고, 값은 `PR #N 머지` 나 `YYYY-MM-DD HH:MM`(이 컴퓨터 시각)이다"))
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
  if (!release && marked !== undefined) {
    err(`keep-worktree: 이미 ${keepMarkReason(marked)} 이다. 이유를 바꾸려면 --release 뒤 다시 표시한다: ${target}`)
    return 1
  }
  const checked = until && checkedUntil(repo, until)
  if (typeof checked === "string") {
    err(`keep-worktree: 표시하지 않았다. ${checked}`)
    return 1
  }
  const lock = release ? "" : lockText(reason!, checked)
  const done = git(repo, release ? ["worktree", "unlock", target] : ["worktree", "lock", "--reason", lock, target])
  if (done.code !== 0) {
    err(`keep-worktree: ${done.stderr.trim()}`)
    return 1
  }
  if (checked) {
    try {
      recordKeep(repo, target, reason!, checked)
    } catch (e) {
      out(`남김 표시했다 ${target}: ${reason}`)
      err(`keep-worktree: 풀리는 조건을 기록하지 못했다(${oneLine((e as Error).message)}). 표시는 남았고 조건이 차도 저절로 풀리지 않는다. 조건을 걸려면 --release 뒤 다시 표시한다: ${target}`)
      return 1
    }
  }
  out(release ? `남김 표시를 풀었다 ${target}` : `남김 표시했다 ${target}: ${checked ? markText(reason!, checked) : reason}`)
  return 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
