// 요청 닫기와 세션 마무리가 쓰는 지식 후보 읽기. 후보 폴더와 보드를 읽어 core/knowledge-harvest.ts 의 순수 함수에 넘긴다.
// 날짜 변환(이 머신의 달력 날짜, 한국 시간 06시 경계)은 여기서 하고 core 에는 날짜 문자열만 넘긴다.
// 요청 모듈이 이 파일을 부르므로 lib/records/knowledge.ts, request/, lib/coordinator/requests.ts, lib/cleanup/ 을 import 하지 않는다(설계 「책임과 경계」).

import { boardWorkerRows } from '../../core/board-workers.ts'
import { chosenLine, type HarvestLine, todayCandidates, workerCandidateLines, type WorkerSpan } from '../../core/knowledge-harvest.ts'
import { boardItemObject } from '../board/board.ts'
import { boardPath } from '../board/board-file.ts'
import { realPath } from '../fs.ts'
import { knowledgeDir, scan } from './knowledge-read.ts'
import { nightDate } from './night-log.ts'
import { localDate } from './study.ts'

function validDate(value: unknown): Date | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

// 보드 항목의 worker 가 일하던 기간에 적은 후보 줄. 보드나 후보 폴더를 읽지 못하면 빈 목록이다(설계 「실패와 일관성」)
export function requestWorkerLines(repo: string, boardItem: string, now: Date): HarvestLine[] {
  try {
    const item = boardItemObject(realPath(boardPath(repo)), boardItem)
    if (item === null) return []
    const spans: WorkerSpan[] = []
    for (const row of boardWorkerRows(item)) {
      const at = validDate(row.at)
      if (at === null) continue
      const ended = validDate(row.endedAt)
      spans.push({ worktree: row.worktree, from: localDate(at), to: localDate(ended ?? now) })
    }
    if (spans.length === 0) return []
    return workerCandidateLines(scan(knowledgeDir(repo)).candidates, spans)
  } catch {
    return []
  }
}

// 코디네이터가 고른 후보 줄. 없는 id 나 뺀 후보면 그 id 로 실패다
export function chosenLines(repo: string, ids: readonly string[]): { ok: true; lines: HarvestLine[] } | { ok: false; id: string } {
  if (ids.length === 0) return { ok: true, lines: [] }
  const byId = new Map(scan(knowledgeDir(repo)).candidates.map((c) => [c.id, c]))
  const lines: HarvestLine[] = []
  for (const id of ids) {
    const candidate = byId.get(id)
    const line = candidate ? chosenLine(candidate) : null
    if (line === null) return { ok: false, id }
    lines.push({ id, line })
  }
  return { ok: true, lines }
}

// 세션 마무리의 오늘 후보. 한국 시간 06시 경계의 날과 이 머신의 달력 날 둘 다 센다. 읽기 실패는 예외로 던진다
export function todayKnowledge(repo: string, now: Date): ReturnType<typeof todayCandidates> {
  const dates = [...new Set([nightDate(now), localDate(now)])]
  return todayCandidates(scan(knowledgeDir(repo)).candidates, dates)
}
