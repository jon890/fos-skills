// 상주 루프가 틱 사이에 상태를 새 배치로 옮기고 결과를 알린다. 옮기는 일은 lib/state-move.ts, 조건과 잠금은 lib/layout/move-check.ts 가 맡는다.
// 설계: docs/features/orch/state-layout/design.md
//
// 부르는 때: 틱 자식과 느린 틱이 모두 끝났고 스스로 다시 뜰 일이 없을 때(loop/lifecycle.ts). 모두 동기라 도는 동안 생존 타이머와 로그가 끼어들지 않는다.
// 하는 일(루트마다 따로. 한쪽이 실패해도 다른 쪽은 한다):
//   1. 아직 알리지 않은 결과가 있으면 알린다. 다른 명령이 이어서 끝낸 결과도 여기서 나간다. 보내지 못하면 다음 틱에 다시 보낸다
//   2. 옛 배치이고 조건이 맞으면 옛 루프 알림을 Run 에 넘긴 뒤 옮긴다
//   3. 못 옮기면 이유를 last.json 에 적고, 24시간이 지나면 하루 한 번 알린다. 세션 때문이면 다시 열 세션의 작업 폴더를 함께 적는다
//
// 알림: STATE-MOVED(옮겼다), STATE-REVERTED(되돌렸다), STATE-MOVE-WAIT(24시간 넘게 못 옮겼다)

import { existsSync } from "node:fs"
import { migrateLegacyNotices } from "../cleanup/legacy-notices.ts"
import { boardKey, readBoardNotices, readyFile } from "../lib/advance/step-ready.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { run } from "../lib/proc.ts"
import { readState, stateFile } from "../lib/state-layout.ts"
import { moveWhenIdle, oldSessions, processTable, whyNotMove, rootOf, type Place, type Process } from "../lib/layout/move-check.ts"
import { layoutOf, placesOf, resultText, trashOf } from "../lib/layout/move-report.ts"
import { readHold, readLast, updateLast, type LastFile } from "../lib/state-move.ts"

export type StateMoveHost = {
  // 등록된 Run 에 보낸다. 한 곳에라도 보냈으면 true
  notify: (kind: string, text: string) => boolean
  log: (line: string) => void
  now?: () => Date
  look?: () => Process[] | null
}

const WAIT_NOTICE_MS = 24 * 60 * 60 * 1000

export function moveStateTick(repo: string, host: StateMoveHost): void {
  for (const place of placesOf(repo)) {
    try {
      tick(place, host)
    } catch (error) {
      host.log(`STATE-MOVE-FAIL ${rootOf(place)}: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ")}`)
    }
  }
}

function tick(place: Place, host: StateMoveHost): void {
  const root = rootOf(place)
  // 죽은 옮기기가 있으면 구간을 열면서 이어서 끝낸다
  if (!existsSync(root) || !readState(place, (state) => state.exists)) return
  report(root, host)
  if (layoutOf(root) !== "old" || readHold(root) !== null) return
  const look = host.look ?? processTable
  const table = look()
  let reason = whyNotMove(place, table)
  if (reason === null) {
    if (place.dir === undefined) migrateLegacyNotices(place.repo, trashOf(place.repo), true, host.log)
    const answer = moveWhenIdle(place, { to: "new", trash: trashOf(place.repo), handedOver: handedOver(place) }, look)
    if (answer.kind === "done") {
      host.log(resultText(root, answer.result))
      report(root, host)
      return
    }
    reason = answer.reason
  }
  waiting(root, reason, table, host)
}

function report(root: string, host: StateMoveHost): void {
  const { result } = readLast(root)
  if (!result || result.notified) return
  if (!host.notify(result.outcome === "moved" ? "STATE-MOVED" : "STATE-REVERTED", resultText(root, result))) return
  updateLast(root, (last) => (last.result?.at === result.at ? { ...last, result: { ...last.result, notified: true } } : last))
}

function waiting(root: string, reason: string, table: Process[] | null, host: StateMoveHost): void {
  const now = (host.now ?? (() => new Date()))()
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
  const before = readLast(root).pending
  const pending: NonNullable<LastFile["pending"]> = { since: before?.since ?? now.toISOString(), reason, notified_on: before?.notified_on ?? null }
  if (now.getTime() - Date.parse(pending.since) >= WAIT_NOTICE_MS && pending.notified_on !== day) {
    if (host.notify("STATE-MOVE-WAIT", `${root} 의 상태 파일을 24시간 넘게 옮기지 못했다. 이유: ${reason}${sessionsText(table)}`)) pending.notified_on = day
  }
  if (before?.reason !== reason) host.log(`STATE-MOVE-WAIT ${root}: ${reason}`)
  if (JSON.stringify(before) !== JSON.stringify(pending)) updateLast(root, (last) => ({ ...last, pending }))
}

// 다시 열 세션마다 pid, 까닭, 작업 폴더
function sessionsText(table: Process[] | null): string {
  const sessions = table === null ? [] : oldSessions(table)
  if (sessions.length === 0) return ""
  const cwd = new Map<string, string>()
  const done = run(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", sessions.map((one) => one.pid).join(",")], { timeoutMs: 10_000 })
  let pid = ""
  for (const line of done.stdout.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1)
    else if (line.startsWith("n")) cwd.set(pid, line.slice(1))
  }
  const shown = sessions.slice(0, 10).map((one) => `pid ${one.pid} ${cwd.get(String(one.pid)) ?? "작업 폴더를 모른다"}(${one.why})`)
  return `. 다시 열 세션: ${shown.join("; ")}${sessions.length > 10 ? ` 외 ${sessions.length - 10}개` : ""}`
}

// 머신 폴더의 기록이 이 저장소의 보드를 이어받았으면 옛 다음 단계 알림을 없애도 된다(lib/advance/step-ready.ts)
function handedOver(place: Place): string[] {
  try {
    if (!stateFile(place, "step-ready.json").read(existsSync)) return []
    return boardKey(boardPath(place.repo)) in readBoardNotices(readyFile()) ? ["step-ready.json"] : []
  } catch {
    return []
  }
}
