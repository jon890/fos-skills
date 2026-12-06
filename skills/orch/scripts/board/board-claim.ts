// 보드 항목에 연결한 GitHub 이슈의 맡음, 놓음을 하고 보드의 맡은 쪽 표시(claim 칸)를 이슈 판정에 맞춘다.
// 판정과 댓글 꼴은 lib/claims.ts, 동작 안내는 references/multi-mac.md 「맡음과 인계」 가 소유한다.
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

import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { boardPath } from '../lib/board-file.ts'
import { BOARD_BIN, readBoard } from '../lib/board.ts'
import { claimContext, claimIssue, claimText, ClaimError, readClaims, releaseIssue, type ClaimState } from '../lib/claims.ts'
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from '../lib/main-guard.ts'
import { run, scriptCommand } from '../lib/proc.ts'

const USAGE = '사용법: board-claim.ts (claim <항목> [--check] | unclaim <항목>) [--repo DIR] [--board PATH]'

// 보드의 claim 칸을 판정 글로 맞추고, 달랐으면 차이 줄을 낸다
export function syncClaim(board: string, id: string, item: Record<string, unknown>, state: Pick<ClaimState, 'holder' | 'pending'>): void {
  const text = claimText(state)
  const old = typeof item.claim === 'string' ? item.claim : ''
  if (old === text) return
  if (old) process.stdout.write(`CLAIM-DIFF ${id} 보드 "${old}" → 이슈 "${text}"\n`)
  const done = run(scriptCommand(process.env.BOARD_BIN || BOARD_BIN, ['set', id, '--claim', text, '--file', board]))
  if (done.code !== 0) throw new ClaimError(`보드 표시를 고치지 못했다: ${done.stderr.trim()}`)
}

function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { ...MAIN_GUARD_OPTIONS, repo: { type: 'string' }, board: { type: 'string' }, check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const [action, id] = positionals
  if (!['claim', 'unclaim'].includes(action) || !id || positionals.length > 2 || (values.check && action !== 'claim')) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const repo = resolve(values.repo ?? '.')
  const board = values.board ? resolve(values.board) : boardPath(repo)
  if (!values.check) {
    const guard = guardWrite(boardRepo(repo, board), `board ${action}`, values['not-main'])
    if (guard.code !== 0) return guard.code
  }
  try {
    const item = readBoard(board).find((row) => row.id === id) as Record<string, unknown> | undefined
    if (!item) throw new ClaimError(`보드에 항목이 없다: ${id}`)
    const ctx = claimContext(repo, item.issue)
    if (values.check) {
      const { state } = readClaims(ctx)
      syncClaim(board, id, item, state)
      process.stdout.write(`CLAIM-CHECK ${id} ${claimText(state)}\n`)
      return 0
    }
    const result = action === 'claim' ? claimIssue(ctx) : releaseIssue(ctx)
    syncClaim(board, id, item, result.state)
    if (!result.ok) {
      process.stdout.write(`CLAIM-REFUSED ${id} ${result.reason}\n`)
      return 1
    }
    process.stdout.write(action === 'claim' ? `CLAIM ${id} ${claimText(result.state)}${result.note ? ` (${result.note})` : ''}\n` : `RELEASED ${id}\n`)
    return 0
  } catch (e) {
    process.stdout.write(`CLAIM-REFUSED ${id} ${(e as Error).message}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
