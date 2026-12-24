import { itemById } from "../../core/board-details.ts"
import { boardPath, staleBoardSetting } from "../board/board-file.ts"
import { readBoard } from "../board/board.ts"
import { startCheck, syncClaim } from "../distribution/claims.ts"
import { activeHandoff, lockFile } from "../distribution/handoff-records.ts"
import { locked } from "../flock.ts"

// 지시서의 보드 항목이 이슈를 연결했으면 맡음을 판정하고 보드의 맡은 쪽 표시를 이슈에 맞춘다. 시작을 막을 이유가 있으면 그 글, 없으면 null.
// 띄우기(worker/launch-worker.ts)와 클라우드 시작(lib/cloud/dispatch.ts)이 함께 쓴다. say 는 경고와 맡음 표시 줄을 낼 곳이다.
// 인계 송신과 같은 잠금(lib/distribution/handoff-records.ts 의 lockFile) 안에서 판정한다. 보드를 읽지 못하면 이슈를 알 수 없어 경고하고 지금처럼 시작한다
export async function claimStartRefusal(repo: string, id: string | undefined, say: { out: (line: string) => void; err: (line: string) => void }): Promise<string | null> {
  const { out, err } = say
  if (!id) return null
  const board = boardPath(repo)
  const stale = staleBoardSetting(repo)
  if (stale) err(`경고: ${repo} 의 설정 finish.board(${stale[0]})에 파일이 없어 ${stale[1]} 를 읽는다. 코디네이터가 그 저장소의 finish.board 를 고치거나 지운다(orch doctor 의 MISSING-BOARD)`)
  const read = () => itemById(readBoard(board), id) as Record<string, unknown> | undefined
  let item: Record<string, unknown> | undefined
  try {
    item = read()
  } catch (e) {
    err(`경고: 보드를 읽지 못해 맡음 확인 없이 시작한다: ${(e as Error).message}`)
    return null
  }
  // 합치기 전의 id 로 물었으면 흡수한 항목의 맡음과 인계를 본다
  if (item) id = String(item.id)
  if (!item?.issue) {
    // 이슈가 없는 항목도 인계 준비 표시(preparing)는 있을 수 있다. 표시가 있는 동안 새 작업을 시작하지 않는다
    try {
      const active = activeHandoff(repo, id)
      return active ? `${id} 는 맥 사이 인계(${active})를 준비하는 중이라 새 작업을 보류한다. 거두려면 orch board handoff ${id} --prepare --cancel` : null
    } catch (e) {
      return `${id} 의 인계 기록을 읽지 못해 시작하지 않는다: ${(e as Error).message}`
    }
  }
  return locked(lockFile(repo), () => {
    const now = read() ?? item!
    let active: string | null
    try {
      active = activeHandoff(repo, id, now.issue)
    } catch (e) {
      return `${id} 의 인계 기록을 읽지 못해 시작하지 않는다: ${(e as Error).message}`
    }
    const verdict = startCheck(repo, now, active)
    if (verdict.state) {
      try {
        for (const line of syncClaim(board, id, now, verdict.state)) out(line)
      } catch (e) {
        err(`경고: ${(e as Error).message}`)
      }
    }
    return verdict.ok ? null : verdict.reason
  })
}
