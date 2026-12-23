// 자동 반영 알림(docs/features/board/board-follow/design.md 「반영 알림」). 루프 보드 단계가 board-sync 뒤에 부른다(loop/steps/board.ts).
//
// 보드 항목의 되돌리기 기록(auto-undo, board.ts 의 「자동 반영 기록」)마다 주 Run 에 한 번 알린다.
// 기본 전송은 DIGEST 로 모은다(lib/coordinator/notice-digest.ts 의 DIGEST_KINDS). 반영이 맞는지는 사람이 보드에서 확인하고, 바로 깨울 일이 아니다.
//   BOARD-AUTO <id> <종류> PR #<N> <끝낸 단계> -> <더한 단계>, 되돌리기: orch board undo <id>
// PR 줄이 있는 항목은 머지됨이 된 줄(`PR1 저장`)을 끝낸 단계 자리에, 새로 생긴 줄을 더한 단계 자리에 함께 적는다.
// 끝낸 단계는 before 에서 끝나지 않았고 after 에서 끝난 줄, 더한 단계는 before 에 없던 줄이다. 여럿이면 `; ` 로 붙이고 없으면 `-` 다.
// 알림은 보드의 기록에서 만든다. 그래서 board-sync 가 쓴 기록이든 루프 밖의 finish-pr 이 쓴 기록이든 다음 틱에 같은 꼴로 알린다.
// 맡는 저장소: lib/advance/wait-events.ts 의 waitLines 와 같다. dispatch 있는 worker 줄이 있으면 그 dispatch 를 띄운 저장소, 없으면 보드 파일이 든 저장소다.
//   어느 쪽도 이 저장소가 아니면 알리지 않는다.
// 한 번 알림 기록: <머신 폴더>/board-auto-notified.json 의 { "<보드 실경로>#<id>": "<종류>:<PR>@<at>" }. 파일 옆 잠금 안에서 읽고, 보내고, 쓴다.
//   적은 값과 다르면 새 반영이다. at 은 초 단위라 같은 초에 다른 PR 의 반영이 와도 종류와 PR 로 가린다. 보낸 뒤에 적어, 잃는 것보다 한 번 더 받는 쪽을 택한다. 보드에 없는 항목의 값은 쓸 때 지운다.
// 전송 실패는 sendNotice 가 NOTICE-FAIL 로 남기고, 그 항목만 적지 않아 다음 틱에 다시 보낸다.

import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { isObject } from "../../core/json.ts"
import { boardOwnership, readBoard } from "./board.ts"
import { mainCheckout } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { boardRepo } from "../coordinator/main-guard.ts"
import { sendNotice } from "../coordinator/run-notice.ts"

type Line = { text: string; done: boolean }
type Side = { lines?: Record<string, unknown>; fields?: Record<string, unknown> }
export type AutoRecord = { kind: string; pr: string; at: string; before?: Side; after?: Side }

export const autoNoticeFile = (): string => join(machineDir(), "board-auto-notified.json")

const isLine = (value: unknown): value is Line => isObject(value) && typeof value.text === "string"

// 알림 한 줄. 줄 열쇠 rest:<칸>(단계가 아닌 줄)는 단계가 아니라 보지 않는다
export function autoNoticeLine(id: string, record: AutoRecord): string {
  const before = record.before?.lines ?? {}
  const after = record.after?.lines ?? {}
  const numbers = Object.keys(after)
    .filter((key) => !key.startsWith("rest"))
    .sort((a, b) => Number(a) - Number(b))
  const closed = numbers.flatMap((key) => {
    const was = before[key]
    const now = after[key]
    return isLine(was) && isLine(now) && !was.done && now.done ? [now.text] : []
  })
  const added = numbers.flatMap((key) => ((before[key] === null || before[key] === undefined) && isLine(after[key]) ? [(after[key] as Line).text] : []))
  // PR 줄(되돌리기 기록의 칸 `pr-row:<줄 id>`)도 같은 자리에 적는다. 머지됨이 된 줄은 끝낸 쪽, 새로 생긴 줄은 더한 쪽이다
  const rowsBefore = record.before?.fields ?? {}
  const rowsAfter = record.after?.fields ?? {}
  // 기록에는 줄의 고정 값만 남는다(modules/work-board/pr-rows.ts 의 rowCore). 걸린 PR 이 모두 머지됐으면 머지된 줄이다
  const merged = (row: Record<string, unknown>) => Array.isArray(row.prs) && row.prs.length > 0 && row.prs.every((pr) => isObject(pr) && pr.merged === true)
  const label = (row: Record<string, unknown>) => `${typeof row.number === "number" ? `PR${row.number} ` : ""}${String(row.name ?? "")}`
  for (const key of Object.keys(rowsAfter).filter((one) => one.startsWith("pr-row:"))) {
    const was = rowsBefore[key]
    const now = rowsAfter[key]
    if (!isObject(now)) continue
    if (!isObject(was)) added.push(label(now))
    else if (merged(now) && !merged(was)) closed.push(label(now))
  }
  const list = (texts: string[]) => texts.join("; ") || "-"
  return `BOARD-AUTO ${id} ${record.kind} PR #${record.pr} ${list(closed)} -> ${list(added)}, 되돌리기: orch board undo ${id}`
}

function readNotified(file: string): Record<string, string> {
  if (!existsSync(file)) return {}
  const body: unknown = JSON.parse(readFileSync(file, "utf8"))
  if (!isObject(body)) throw new Error("자동 반영 알림 기록이 객체가 아니다")
  return Object.fromEntries(Object.entries(body).filter(([, value]) => typeof value === "string")) as Record<string, string>
}

export type Send = (kind: string, pr: number | null, text: string, run: string | null) => void

// 맡는 저장소의 항목 가운데 새 기록이 있는 항목마다 알린다. 보낸 항목 id 목록을 돌려준다
export function notifyAuto(repo: string, board: string, run: string | null, send: Send = (kind, pr, text, target) => sendNotice(kind, pr, text, target, repo)): string[] {
  if (!run || !existsSync(board)) return []
  const items = readBoard(board) as Record<string, unknown>[]
  const recorded = items.filter((item) => isObject(item["auto-undo"]) && typeof (item["auto-undo"] as AutoRecord).at === "string")
  const real = realpathSync(board)
  const file = autoNoticeFile()
  if (!recorded.length && !existsSync(file)) return []
  const { ownItems } = boardOwnership(repo, items)
  const here = mainCheckout(repo)
  const holder = boardRepo(repo, board)
  const mine = (item: Record<string, unknown>): boolean => {
    const id = String(item.id)
    if (ownItems.has(id)) return true
    if (boardWorkerRows(item).some((row) => row.dispatch)) return false
    return holder === here
  }
  mkdirSync(dirname(file), { recursive: true })
  const sent: string[] = []
  withFileLock(
    file,
    () => {
      const notified = readNotified(file)
      const ids = new Set(items.map((item) => String(item.id)))
      let changed = false
      for (const key of Object.keys(notified)) {
        if (key.startsWith(`${real}#`) && !ids.has(key.slice(real.length + 1))) {
          delete notified[key]
          changed = true
        }
      }
      for (const item of recorded) {
        const id = String(item.id)
        const record = item["auto-undo"] as AutoRecord
        const key = `${real}#${id}`
        const stamp = `${record.kind}:${record.pr}@${record.at}`
        if (notified[key] === stamp || !mine(item)) continue
        try {
          send("BOARD-AUTO", Number(record.pr) || null, autoNoticeLine(id, record), run)
        } catch {
          continue
        }
        notified[key] = stamp
        sent.push(id)
        changed = true
      }
      if (changed) {
        const tmp = `${file}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(notified))
        renameSync(tmp, file)
      }
    },
    { waitMs: 0, staleMs: 180_000 },
  )
  return sent
}
