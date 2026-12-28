// 자동 반영 알림(docs/features/board/board-follow/design.md 「반영 알림」). 루프 보드 단계가 board-sync 뒤에 부른다(loop/steps/board.ts).
//
// 보드 항목의 되돌리기 기록(auto-undo, board.ts 의 「자동 반영 기록」)마다 주 Run 에 한 번 알린다.
// 머지로 단계를 끝내 항목까지 닫았으면 바로 알린다. 나머지는 DIGEST 로 모은다(lib/coordinator/notice-digest.ts 의 DIGEST_KINDS).
//   BOARD-AUTO <id> <종류> PR #<N> <끝낸 단계> -> <더한 단계>, 되돌리기: orch board undo <id>
// PR 줄이 있는 항목은 머지됨이 된 줄(`PR1 저장`)을 끝낸 단계 자리에, 새로 생긴 줄을 더한 단계 자리에 함께 적는다.
// 끝낸 단계는 before 에서 끝나지 않았고 after 에서 끝난 줄, 더한 단계는 before 에 없던 줄이다. 여럿이면 `; ` 로 붙이고 없으면 `-` 다.
// 알림은 보드의 기록에서 만든다. 그래서 board-sync 가 쓴 기록이든 루프 밖의 finish-pr 이 쓴 기록이든 다음 틱에 같은 꼴로 알린다.
// orch board audit --apply 의 기록(audit)은 알리지 않는다. 부른 세션이 그 출력으로 이미 안다.
// 맡는 저장소: dispatch 있는 worker 줄이 있으면 그 가운데 하나라도 띄운 저장소, 없으면 보드 파일이 든 저장소다.
//   사건 대기(lib/advance/wait-events.ts)와 달리 여러 저장소가 띄운 항목은 먼저 본 저장소가 알린다. 아래 기록을 함께 써서 두 번 알리지 않는다.
//   어느 쪽도 이 저장소가 아니면 알리지 않는다.
// 한 번 알림 기록: <머신 폴더>/board-auto-notified.json(형식은 board-auto-notified.schema.ts). 파일 옆 잠금 안에서 읽고, 보내고, 쓴다.
// 전송 실패는 sendNotice 가 NOTICE-FAIL 로 남기고, 그 항목만 적지 않아 다음 틱에 다시 보낸다.

import { existsSync, readFileSync, realpathSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { parseEventTag, stageTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"
import type { BoardStep } from "../../core/board.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { eventNumbers } from "../../core/milestones.ts"
import { isObject } from "../../core/json.ts"
import { boardOwnership, itemSteps, readBoard } from "./board.ts"
import { mergeWaitStep, stepPrs } from "./board-ops.ts"
import { mainCheckout } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { boardRepo } from "../coordinator/main-guard.ts"
import { sendNotice } from "../coordinator/run-notice.ts"
import { parseAutoNotified, type AutoNotified } from "./board-auto-notified.schema.ts"
import { keyPath } from "../folder-paths.ts"

type Line = { text: string; done: boolean }
type Side = { lines?: Record<string, unknown>; fields?: Record<string, unknown> }
export type AutoRecord = { kind: string; pr: string; at: string; before?: Side; after?: Side }

export const autoNoticeFile = (): string => join(machineDir(), "board-auto-notified.json")

const isLine = (value: unknown): value is Line => isObject(value) && typeof value.text === "string"

// 대기를 푼 줄은 바꾸기 전 조건을, 글에 PR 번호만 있는 줄은 현재 보드를 본다. 바뀌지 않은 줄은 되돌리기 기록에 없다.
function remainingWork(item: Record<string, unknown>, record: AutoRecord, steps: BoardStep[]): string[] {
  if (record.kind !== "merge" || item.status === "done") return []
  const events = eventNumbers(item)
  return steps.flatMap((step) => {
    if (step.done || events.has(step.number) || stageTag(step.text) || parseEventTag(step.text)) return []
    const was = record.before?.lines?.[step.number]
    const now = record.after?.lines?.[step.number]
    const released = isLine(was) && isLine(now) && now.text === step.text && mergeWaitStep({ ...was, number: step.number }, record.pr)
    if (!released && (parseStepMark(step.text)?.mark || !stepPrs(step).includes(record.pr))) return []
    return [`${step.text} (끝났으면 orch board step ${item.id} ${step.number} done)`]
  })
}

// 알림 한 줄. 줄 열쇠 rest:<칸>(단계가 아닌 줄)는 단계가 아니라 보지 않는다
function autoNotice(id: string, record: AutoRecord, item?: Record<string, unknown>): { text: string; now: boolean; pending: boolean } {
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
  const steps = item ? itemSteps(item) : []
  const now = closed.length > 0 && (rowsAfter.status === "done" || item?.status === "done")
  // 합친 항목 등은 마지막 단계가 끝난 다음 틱에 닫힌다. 사람이 끝낼 일이 남아 있으면 완료를 더 알리지 않는다.
  const pending = !now && closed.length > 0 && item?.status === "doing" && steps.length > 0 && steps.every((step) => step.done)
  const left = item ? remainingWork(item, record, steps) : []
  const result = now ? ", 항목 완료" : left.length ? `, 남은 일 ${list(left)}` : ""
  return { text: `BOARD-AUTO ${id} ${record.kind} PR #${record.pr} ${list(closed)} -> ${list(added)}${result}, 되돌리기: orch board undo ${id}`, now, pending }
}

export function autoNoticeLine(id: string, record: AutoRecord): string {
  return autoNotice(id, record).text
}

function readNotified(file: string): AutoNotified {
  return existsSync(file) ? parseAutoNotified(JSON.parse(readFileSync(file, "utf8"))) : {}
}

export type Send = (kind: string, pr: number | null, text: string, run: string | null, now: boolean) => void

// 맡는 저장소의 항목 가운데 새 기록이 있는 항목마다 알린다. 보낸 항목 id 목록을 돌려준다
export function notifyAuto(repo: string, board: string, run: string | null, send: Send = (kind, pr, text, target, now) => sendNotice(kind, pr, text, target, repo, now)): string[] {
  if (!run || !existsSync(board)) return []
  const items = readBoard(board) as Record<string, unknown>[]
  const recorded = items.filter((item) => isObject(item["auto-undo"]) && typeof (item["auto-undo"] as AutoRecord).at === "string" && (item["auto-undo"] as AutoRecord).kind !== "audit")
  const real = keyPath(realpathSync(board))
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
        const pending = `${stamp}:steps-done`
        if (notified[key] === stamp || (notified[key] === pending && item.status !== "done") || !mine(item)) continue
        try {
          const notice = autoNotice(id, record, item)
          send("BOARD-AUTO", Number(record.pr) || null, notice.text, run, notice.now)
          notified[key] = notice.pending ? pending : stamp
        } catch {
          continue
        }
        sent.push(id)
        changed = true
      }
      if (changed) {
        writeFileAtomic(file, JSON.stringify(notified))
      }
    },
    { waitMs: 0, staleMs: 180_000 },
  )
  return sent
}
