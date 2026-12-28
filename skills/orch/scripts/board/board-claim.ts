// 보드 항목에 연결한 GitHub 이슈의 맡음, 놓음을 하고 보드의 맡은 쪽 표시(claim 칸)를 이슈 판정에 맞춘다.
// 판정과 댓글 꼴은 lib/distribution/claims.ts, 사용법은 `orch board claim --help` 다.
//
// 사용법:
//     board-claim.ts claim <항목> [--check] [--repo DIR] [--board PATH]
//     board-claim.ts unclaim <항목> [--repo DIR] [--board PATH]
//
//     claim           이 맥이 맡겠다고 알린다. 맡은 쪽이 없거나 이 맥으로 넘기는 중이면 맡음 댓글을 달고 담당자에 자기 계정을 더한다.
//                     이미 맡았으면 댓글 없이 성공한다. 다른 쪽이 맡았거나 거의 동시에 진 맡음이면 실패하고 지금 맡은 쪽을 알린다
//     claim --check   댓글을 달지 않고 판정만 해 보드 표시를 맞춘다
//     unclaim         이 맥이 맡은 이슈를 놓는다. 놓음 댓글을 달고 담당자에서 자기 계정을 뺀다
//
// 짧은 출력: `CLAIM <항목> <표시 글>`(--check 는 CLAIM-CHECK), 실패는 `CLAIM-REFUSED <항목> <이유>`, 놓음은 `RELEASED <항목>`.
//   보드 표시가 이슈 판정과 달랐으면 `CLAIM-DIFF <항목> 보드 "<옛 글>" → 이슈 "<새 글>"` 을 먼저 낸다.
// 종료 코드: 0 성공, 1 거절되거나 GitHub 나 보드를 읽고 쓰지 못했다, 2 사용법 오류

import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { boardPath } from "../lib/board/board-file.ts"
import { readBoard } from "../lib/board/board.ts"
import { claimContext, claimIssue, claimText, ClaimError, formalClaims, readClaims, releaseIssue, syncClaim as syncClaimLines, withClaimLock, type ClaimState } from "../lib/distribution/claims.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { boardHelp, boardUsage, CLAIM_NEXT } from "../lib/help/board.ts"
import { withNext } from "../lib/help/next.ts"

const usage = (action: string | undefined) => `사용법: ${boardUsage(action) || ["claim", "unclaim"].map(boardUsage).join("\n        ")}`

function syncClaim(board: string, id: string, item: Record<string, unknown>, state: Pick<ClaimState, "holder" | "pending">): void {
  for (const line of syncClaimLines(board, id, item, state)) process.stdout.write(line + "\n")
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { ...MAIN_GUARD_OPTIONS, repo: { type: "string" }, board: { type: "string" }, check: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    })
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${usage(undefined)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(`${boardHelp(positionals[0], ["claim", "unclaim"])}\n`)
    return 0
  }
  const [action, id] = positionals
  if (!["claim", "unclaim"].includes(action) || !id || positionals.length > 2 || (values.check && action !== "claim")) {
    process.stderr.write(`${usage(action)}\n`)
    return 2
  }
  const repo = resolve(values.repo ?? ".")
  const board = values.board ? resolve(values.board) : boardPath(repo)
  if (!values.check) {
    const guard = guardWrite(boardRepo(repo, board), `board ${action}`, values["not-main"])
    if (guard.code !== 0) return guard.code
  }
  try {
    const item = readBoard(board).find((row) => row.id === id) as Record<string, unknown> | undefined
    if (!item) throw new ClaimError(`보드에 항목이 없다: ${id}`)
    const ctx = claimContext(repo, item.issue)
    if (values.check) {
      const state = formalClaims(readClaims(ctx).state, { login: ctx.login, mac: ctx.self.id })
      syncClaim(board, id, item, state)
      process.stdout.write(`CLAIM-CHECK ${id} ${claimText(state)}\n`)
      return 0
    }
    const result = action === "claim" ? await claimIssue(ctx) : await withClaimLock(item.issue, () => releaseIssue(ctx))
    syncClaim(board, id, item, result.state)
    if (!result.ok) {
      process.stdout.write(`${withNext(`CLAIM-REFUSED ${id} ${result.reason}`, CLAIM_NEXT)}\n`)
      return 1
    }
    process.stdout.write(action === "claim" ? `CLAIM ${id} ${claimText(result.state)}${result.note ? ` (${result.note})` : ""}\n` : `RELEASED ${id}\n`)
    return 0
  } catch (e) {
    process.stdout.write(`${withNext(`CLAIM-REFUSED ${id} ${(e as Error).message}`, CLAIM_NEXT)}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
