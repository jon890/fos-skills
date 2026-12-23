// 보드의 첫 미완료 단계와 알림 기록. worker·PR 목록은 틱에서 받은 값만 쓴다.
// 알림 기록은 보드 파일마다 하나다: <머신 폴더>/step-ready.json 의 { boards: { <보드 실경로>: { notices } } }.
// 여러 저장소의 루프가 finish.board 로 같은 보드를 보면 저장소마다 기록이 따로라 같은 단계 알림이 루프 수만큼 갔다(2026-11-20 OCR).
// 잠금 안에서 읽고, 보내고, 쓴다. 그 보드의 기록이 아직 없으면 저장소의 옛 기록(state/step-ready.json)에서 이어받는다.
// 보드 파일이 없어진 기록은 쓸 때 지운다.
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { machineDir } from "../machine/machine.ts"
import { itemBusy } from "../../core/auto-advance.ts"
import { isObject } from "../../core/json.ts"
import type { ReadyNotice, ReadyStep } from "../../core/step-ready.ts"
import { firstPendingStep, mayHaveStepMark, pastEvidence } from "./auto-advance.ts"
import { prNumbers, readBoard } from "../board/board.ts"
import type { BoardItem } from "../../core/board.ts"
import { boardPath } from "../board/board-file.ts"
import { openRows, worktreeOf } from "../../core/movement.ts"
import { pathOf } from "../paths.ts"
import { stepLaunches } from "./step-launches.ts"
import { prRowsOf, rowMerged, rowReady } from "../../../../../modules/work-board/pr-rows.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { followStageLine } from "../../core/feature-stages.ts"
import { parseEvidence } from "../../core/evidence.ts"

export type LiveSteps = { paths: Set<string>; dispatches: Set<string> }
export type OpenStepPrs = Array<{ number: string; branch: string }>
export function liveSteps(rows: Record<string, unknown>[]): LiveSteps {
  const live: LiveSteps = { paths: new Set(), dispatches: new Set() }
  for (const row of openRows(rows)) {
    const path = worktreeOf(row)
    if (path) live.paths.add(path)
    live.dispatches.add(String(row.dispatchId))
  }
  return live
}

export function boardReadySteps(repo: string, live: LiveSteps | null, branches: Map<string, string>, prs: OpenStepPrs | null): ReadyStep[] {
  const file = boardPath(repo)
  const items = readBoard(file)
  return [
    ...items.map((item) => {
      const step = item.status === "done" || !mayHaveStepMark(item) ? null : firstPendingStep(file, item)
      // 앞 사건이 끝난 기능 단계 줄은 worker·PR 과 상관없이 한 번 알린다. 아직이면 끝난 뒤에 알린다
      const once = step?.mark === "auto" && followStageLine(step.text)
      const done = once ? pastEvidence(file, items, item) : null
      const early = done !== null && !parseEvidence(step!.body).every((evidence) => (evidence.kind === "event" || evidence.kind === "report") && done(evidence, step!.text))
      const launches = step?.mark === "auto" && !once ? stepLaunches(repo, item.id, step.key) : []
      const text = (key: string) => (typeof item[key] === "string" ? (item[key] as string).trim() || null : null)
      const busy = !once && live && prs ? itemBusy({ worktree: text("worktree"), branch: text("branch"), pr: [...prNumbers(item.pr)] }, launches, live, branches, prs) : null
      return {
        id: item.id,
        active: ["doing", "wait"].includes(String(item.status)),
        done: item.status === "done",
        step: early ? null : (step?.key ?? null),
        mark: step?.mark ?? null,
        busy,
        launched: launches.length > 0,
        once,
      }
    }),
    ...items.flatMap(rowNotices),
  ]
}

// PR 줄의 알림(docs/features/board/board-feature-pr-rows 의 REQ6, REQ8). 줄마다 기록의 열쇠가 따로라 병렬로 차례가 된 줄을 각각 알린다.
//   - 앞 PR 이 모두 머지된 미머지 줄: 줄이 생긴 직후와 앞 줄이 머지된 뒤에 같은 판정으로 걸린다. 묻지 않고 띄울 일이라 auto 로 알린다. worker 는 코디네이터가 띄운다
//   - 표에서 빠졌지만 끝나지 않은 PR 이 걸려 남긴 줄: 그 PR 을 닫을지는 사람이 정한다
//   - 배정된 줄이 표에서 없어진 worker: 이후 PR 을 다른 줄에 추측해 붙이지 않으므로 다시 배정해야 한다
function rowNotices(item: BoardItem): ReadyStep[] {
  const rows = prRowsOf(item)
  if (rows.length === 0 || item.status === "done") return []
  const active = ["doing", "wait"].includes(String(item.status))
  const base = { id: item.id, active, done: false, mark: "ask" as const, busy: null, launched: false }
  const prs = (numbers: { number: number }[]) => numbers.map((pr) => `#${pr.number}`).join(", ")
  return [
    ...rows
      .filter((row) => row.number !== null && rowReady(rows, row))
      .map((row) => ({ ...base, mark: "auto" as const, once: true, key: `${item.id}#${row.id}`, step: `PR${row.number} ${row.name}` })),
    ...rows
      .filter((row) => row.number === null && !rowMerged(row))
      .map((row) => ({
        ...base,
        key: `${item.id}#${row.id}#kept`,
        kind: "BOARD-PR-ROW-KEPT",
        step: `${row.name} ${prs(row.prs)}: 새 PR 나눔 표에 없는 줄이다. 열린 PR 을 닫을지 정한다. 닫았으면 orch board pr-row ${item.id} --row-id ${row.id} --drop 으로 줄을 치운다`,
      })),
    ...boardWorkerRows(item)
      .filter((worker) => worker["pr-row-lost"] && worker.status === "working")
      .map((worker) => ({
        ...base,
        key: `${item.id}@${worker.worktree}#lost`,
        kind: "BOARD-PR-ROW-UNASSIGNED",
        step: `${worker.worktree}: 배정된 PR 줄이 표에서 빠졌다. orch board pr-row ${item.id} <번호> --assign ${worker.worktree} 로 다시 배정한다`,
      })),
  ]
}

const legacyFile = (repo: string) => join(pathOf("state", repo), "step-ready.json")
export const readyFile = (): string => join(machineDir(), "step-ready.json")
export function boardKey(board: string): string {
  try {
    return realpathSync(board)
  } catch {
    return resolve(board)
  }
}

// 저장소의 옛 기록. 보드 기록이 없을 때 한 번 이어받는다
export function readLegacyNotices(repo: string): Record<string, ReadyNotice> {
  let body: unknown
  try {
    body = JSON.parse(readFileSync(legacyFile(repo), "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
  if (!isObject(body) || !isObject(body.notices)) throw new Error("다음 단계 알림 기록이 객체가 아니다")
  return parseNotices(body.notices)
}

function parseNotices(raw: Record<string, unknown>): Record<string, ReadyNotice> {
  const notices: Record<string, ReadyNotice> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (
      !isObject(value) ||
      typeof value.step !== "string" ||
      !["auto", "ask"].includes(String(value.mark)) ||
      typeof value.at !== "number" ||
      !Number.isFinite(value.at) ||
      (value.again !== null && (typeof value.again !== "number" || !Number.isFinite(value.again)))
    ) {
      throw new Error(`다음 단계 알림 기록을 읽지 못했다: ${id}`)
    }
    notices[id] = value as ReadyNotice
  }
  return notices
}

export function readBoardNotices(file: string): Record<string, Record<string, ReadyNotice>> {
  let body: unknown
  try {
    body = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
  if (!isObject(body) || !isObject(body.boards)) throw new Error("다음 단계 알림 기록이 객체가 아니다")
  const boards: Record<string, Record<string, ReadyNotice>> = {}
  for (const [key, value] of Object.entries(body.boards)) {
    if (!isObject(value) || !isObject(value.notices)) throw new Error(`다음 단계 알림 기록을 읽지 못했다: ${key}`)
    boards[key] = parseNotices(value.notices)
  }
  return boards
}

// 보드의 앞 기록을 받아 새 기록을 내는 일을 잠금 안에서 돌린다. 같은 보드를 보는 다른 루프는 기다렸다가 이 기록을 본다
export function withBoardNotices(repo: string, board: string, work: (previous: Record<string, ReadyNotice>) => Record<string, ReadyNotice>): void {
  const file = readyFile()
  mkdirSync(dirname(file), { recursive: true })
  const key = boardKey(board)
  withFileLock(
    file,
    () => {
      const boards = readBoardNotices(file)
      const records = work(boards[key] ?? readLegacyNotices(repo))
      const kept = Object.fromEntries(
        Object.entries(boards)
          .filter(([one]) => one !== key && existsSync(one))
          .map(([one, notices]) => [one, { notices }]),
      )
      writeFileAtomic(file, JSON.stringify({ boards: { ...kept, [key]: { notices: records } } }) + "\n")
    },
    { waitMs: 15_000, staleMs: 10 * 60_000 },
  )
}
