// 보드의 worker 줄을 새 dispatch 로 바꾼다. worker 를 새 dispatch 로 다시 띄운 명령(takeover 의 Run 옮기기, worker resume)이 쓴다.
// 줄이 옛 dispatch 를 가리키면 옛 것이 failed 로 닫힐 때 새 dispatch 가 성공해도 끊김으로 남는다(2026-12-05 fos-assistant 의 끊김 15줄).
// 보드가 없거나 옛 dispatch 의 줄이 없으면 아무것도 하지 않는다. 바꾸지 못하면 이유 한 줄을 돌려주고, 그 밖에는 null 이다.

import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { boardWorkerRows } from '../core/board-workers.ts'
import { BOARD_BIN, readBoard } from './board.ts'
import { boardPath } from './board-file.ts'
import { oneLine } from './output.ts'
import { NO_LIMIT_MS, run, scriptCommand } from './proc.ts'

export function relinkBoard(repo: string, worktree: string, branch: string | null, before: string, after: string): string | null {
  const file = boardPath(repo)
  if (!existsSync(file)) return null
  let items
  try { items = readBoard(file) } catch (e) { return `보드를 읽지 못했다: ${oneLine(String(e))}` }
  for (const item of items) {
    const row = boardWorkerRows(item).find((r) => r.dispatch === before)
    if (!row) continue
    const bin = process.env.BOARD_BIN || BOARD_BIN
    const done = run(scriptCommand(bin, ['worker-add', String(item.id), row.role, '--worktree', basename(worktree), ...(branch ? ['--branch', branch] : []), '--dispatch', after, '--file', file]), { timeoutMs: NO_LIMIT_MS })
    return done.code === 0 ? null : `보드 ${String(item.id)} 의 worker 줄을 새 dispatch ${after} 로 바꾸지 못했다: ${oneLine(done.stderr || done.stdout)}`
  }
  return null
}
