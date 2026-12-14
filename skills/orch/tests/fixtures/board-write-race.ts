// 보드 저장소에 쓰기 직전에 "읽은 뒤 다른 사람이 글을 고친" 상황을 재현한다. 예전에는 가짜 board 명령(board-race.ts)이 하던 일이다.
// 통째 저장(detail 을 주는 set)이 든 쓰기마다 그 항목의 첫 줄을 고친다. once 는 첫 통째 저장만, always 는 매번 고치고, error 는 일반 실패로 거절한다.
// refuse-link 는 줄에 PR 을 연결하는 쓰기(worker-link)만 거절한다. 예전의 가짜 board 명령이 worker-link 에서 실패하던 경우다.
// 같은 프로세스의 쓰기는 raceWrites 로, 자식 프로세스의 쓰기는 NODE_OPTIONS 의 --import 로 board-write-race-preload.ts 를 넣어 재현한다
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import type { BoardOp } from '../../../../modules/work-board/ops.ts'
import { readBoardOrEmpty } from '../../../../modules/work-board/store.ts'
import { boardWriteSeam } from '../../scripts/lib/board/board-file.ts'
import { opArgs } from '../../scripts/lib/board/board-ops.ts'

export type RaceMode = 'once' | 'always' | 'error' | 'refuse-link'

// calls 는 쓰기마다 넘긴 동작이다. log 를 주면 쓰기마다 동작의 명령 꼴(opArgs) 목록을 JSON 한 줄로 남긴다(자식 프로세스의 확인용)
export function raceWrites(mode: RaceMode = 'once', log?: string): { calls: BoardOp[][]; restore: () => void } {
  const calls: BoardOp[][] = []
  let writes = 0
  boardWriteSeam.before = (file, plan) => {
    const planned = Array.isArray(plan) ? plan : plan(readBoardOrEmpty(file))
    const ops = Array.isArray(planned) ? planned : []
    calls.push(ops)
    if (log) appendFileSync(log, `${JSON.stringify(ops.map(opArgs))}\n`)
    if (mode === 'refuse-link') return ops.some((op) => op.kind === 'worker-link') ? { ok: false, refusal: { kind: 'invalid', message: '거절' }, warnings: [] } : undefined
    const rewrite = ops.find((op) => op.kind === 'set' && op.detail !== undefined)
    if (!rewrite) return
    if (mode === 'error') return { ok: false, refusal: { kind: 'invalid', message: '일반 쓰기 실패' }, warnings: [] }
    if (mode === 'always' || writes === 0) {
      const board = JSON.parse(readFileSync(file, 'utf8'))
      const rows = Array.isArray(board.items) ? board.items : Object.values(board.items)
      const item = rows.find((row: { id: string }) => row.id === rewrite.id)
      const line = item.details[0]
      const text = `1. 사용자가 고친 글 ${writes}`
      item.details[0] = typeof line === 'string' ? text : { ...line, text }
      writeFileSync(file, JSON.stringify(board))
    }
    writes++
  }
  return { calls, restore: () => { delete boardWriteSeam.before } }
}
