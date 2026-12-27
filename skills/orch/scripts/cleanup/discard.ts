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
// --ended 는 PR 이 끝난 임시 워크트리를 모은다(discard-ended.ts). 하나를 버릴 때의 판정, 지문, 삭제는 steps/discard-target.ts 에 있고 둘이 함께 쓴다.
//
// 종료 코드: 0 미리 보였거나 지웠다, 1 거부했거나 못 지웠다, 2 사용법 오류

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { orchWord } from "../lib/commands.ts"
import { LookupError, sessionBase } from "../lib/cleanup/ownership.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { realPath } from "../lib/fs.ts"
import { defaultBase, git as gitIn, mainCheckout } from "../lib/git.ts"
import { DISCARD } from "../lib/help/cleanup.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { NO_LIMIT_MS } from "../lib/proc.ts"
import { shQuote } from "../lib/py.ts"
import { discardEnded } from "./discard-ended.ts"
import { announce, confirmation, describe, inspect, isDir, locked, Refused, remove, type Seen, type Where } from "./steps/discard-target.ts"
import { worktrees } from "./steps/shared.ts"

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  base: { type: "string" },
  confirm: { type: "string" },
  ended: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

const out = (line: string) => process.stdout.write(`${line}\n`)
const err = (line: string) => process.stderr.write(`${line}\n`)
const git = (repo: string, ...args: string[]) => gitIn(repo, args, { timeoutMs: NO_LIMIT_MS })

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

function preview(repo: string, base: string, target: Seen, given: string): void {
  describe(repo, base, target, out)
  out("stash 는 지우지 않는다")
  out(`버리려면: ${orchWord()} cleanup discard ${shQuote(target.path ?? target.branch)} --repo ${shQuote(repo)} --confirm ${confirmation(target)}${given}`)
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
