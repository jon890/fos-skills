// 보드의 첫 미완료 단계와 알림 기록. worker·PR 목록은 틱에서 받은 값만 쓴다.
// 시각 대기를 푼 단계도 같은 파일에 적는다(step-ready.schema.ts 의 ReleasedStep). 표시 없는 단계는 이 기록이 있을 때만 알린다.
// 알림 기록은 보드 파일마다 하나다: <머신 폴더>/step-ready.json(형식은 step-ready.schema.ts).
// 여러 저장소의 루프가 finish.board 로 같은 보드를 보면 저장소마다 기록이 따로라 같은 단계 알림이 루프 수만큼 갔다(2026-11-20 OCR).
// 잠금 안에서 읽고, 보내고, 쓴다. 그 보드의 기록이 아직 없으면 저장소의 옛 기록(state/step-ready.json)에서 이어받는다.
// 보드 파일이 없어진 기록은 쓸 때 지운다.
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import type { ClearWaitChange } from "../../../../../modules/work-board/ops.ts"
import { hideEventTag, parseEventTag, stageTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"
import { dirname, join, resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { machineDir } from "../machine/machine.ts"
import { itemBusy } from "../../core/auto-advance.ts"
import type { ReadyStep } from "../../core/step-ready.ts"
import { firstPendingStep, mayHaveStepMark, pastEvidence } from "./auto-advance.ts"
import { itemSteps, prNumbers, readBoard } from "../board/board.ts"
import type { BoardItem } from "../../core/board.ts"
import type { BoardStep } from "../../core/board-details.ts"
import { boardPath } from "../board/board-file.ts"
import { followLinks, ignoredPrs } from "../board/board-unmatched.ts"
import { eventNumbers } from "../board/milestones.ts"
import { openRows, worktreeOf } from "../../core/movement.ts"
import { savedText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { stepLaunches } from "./step-launches.ts"
import { parseBoardNotices, parseLegacyNotices, parseReleased, type Notices, type ReleasedStep, type StepReadyRecords } from "./step-ready.schema.ts"
import { prRowsOf, rowMerged, rowReady } from "../../../../../modules/work-board/pr-rows.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { followStageLine } from "../../core/feature-stages.ts"
import { parseEvidence } from "../../core/evidence.ts"
import { keyPath, livePath, unsettled } from "../folder-paths.ts"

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
  // 읽지 못하면 제외한 PR 이 없는 것으로 본다. 열린 PR 이 있으면 바쁘다고 보아 단계를 띄우지 않는 쪽이다
  const links = followLinks(repo)
  const untold = readReleased(file).filter((row) => !row.told)
  return [
    ...items.map((item) => {
      const released = untold.filter((row) => row.item === item.id)
      const step = item.status === "done" || (!mayHaveStepMark(item) && released.length === 0) ? null : firstPendingStep(file, item)
      // 시각 대기가 풀려 할 차례가 된 표시 없는 단계. 사건 단계는 그 사건이 끝내므로 아니다
      const plain =
        step !== null &&
        parseStepMark(step.text)?.mark === null &&
        !eventNumbers(item).has(step.number) &&
        stageTag(step.text) === null &&
        !parseEventTag(step.text) &&
        released.some((row) => row.step === releasedBody(step.text))
      // 앞 사건이 끝난 기능 단계 줄은 worker·PR 과 상관없이 한 번 알린다. 아직이면 끝난 뒤에 알린다
      const once = step?.mark === "auto" && followStageLine(step.text)
      const done = once ? pastEvidence(file, items, item) : null
      const early = done !== null && !parseEvidence(step!.body).every((evidence) => (evidence.kind === "event" || evidence.kind === "report") && done(evidence, step!.text))
      const launches = step?.mark === "auto" && !once ? stepLaunches(repo, item.id, step.key) : []
      const text = (key: string) => (typeof item[key] === "string" ? (item[key] as string).trim() || null : null)
      // 항목에서 제외한 PR 은 열려 있어도 세지 않는다
      const ignored = ignoredPrs(repo, item, links)
      const open = prs?.filter((pr) => !ignored.has(pr.number))
      const busy = !once && live && open ? itemBusy({ worktree: text("worktree"), branch: text("branch"), pr: [...prNumbers(item.pr)] }, launches, live, branches, open) : null
      return {
        id: item.id,
        active: ["doing", "wait"].includes(String(item.status)),
        done: item.status === "done",
        step: early ? null : (step?.key ?? null),
        mark: plain ? ("plain" as const) : (step?.mark ?? null),
        busy,
        launched: launches.length > 0,
        once,
      }
    }),
    ...items.flatMap(rowNotices),
  ]
}

// 푼 단계를 알아보는 글. 번호, 표시, 사건 꼬리표를 뗀다
export function releasedBody(text: string): string {
  const shown = hideEventTag(text)
  return parseStepMark(shown)?.body ?? shown
}

export function readReleased(board: string): ReleasedStep[] {
  return parseReleased(readStored(readyFile()))[boardKey(board)] ?? []
}

// 시각 대기를 푼 단계 가운데 pr 의 머지가 끝내지 않는 것의 번호. 시각이 지나 할 차례가 된 일은 머지만으로 했다고 볼 수 없다.
// 푼 뒤에 띄운 그 PR 의 worker 가 맡았다고 적은 단계(feature-steps, todo-steps)는 뺀다
export function releasedHeld(released: ReleasedStep[], item: Record<string, unknown>, steps: BoardStep[], pr: string): Set<number> {
  const rows = boardWorkerRows(item).filter((row) => (row.role === "impl" || row.role === "follow") && prNumbers(row.pr).has(pr))
  const assigned = (row: Record<string, unknown>): number[] =>
    [
      ...String(row["feature-steps"] ?? "").split(","),
      ...String(row["todo-steps"] ?? "")
        .split(",")
        .map((pair) => pair.split("=")[1]),
    ].map(Number)
  const held = (step: BoardStep) =>
    released.some((one) => one.item === item.id && one.step === releasedBody(step.text) && !rows.some((row) => Date.parse(String(row.at)) >= one.at && assigned(row).includes(step.number)))
  return new Set(steps.filter((step) => !step.done && held(step)).map((step) => step.number))
}

// 끝난 항목과 끝난 단계의 기록을 뺀다. 남겨 두면 같은 글로 새로 더한 단계까지 푼 단계로 본다
function stillOpen(board: string, rows: ReleasedStep[]): ReleasedStep[] {
  const open = new Map(
    readBoard(board).map((item) => [
      item.id,
      new Set(
        item.status === "done"
          ? []
          : itemSteps(item)
              .filter((step) => !step.done)
              .map((step) => releasedBody(step.text)),
      ),
    ]),
  )
  return rows.filter((row) => open.get(row.item)?.has(row.step))
}

// 동기화가 틱마다 끝난 단계의 푼 기록을 지운다. 지울 것이 없으면 잠그지 않는다
export function pruneReleased(board: string): void {
  const rows = readReleased(board)
  if (rows.length === 0 || stillOpen(board, rows).length === rows.length) return
  const file = readyFile()
  const key = boardKey(board)
  withFileLock(
    file,
    () => {
      const stored = readStored(file)
      const released = parseReleased(stored)
      released[key] = stillOpen(board, released[key] ?? [])
      writeStored(file, stored === null ? {} : parseBoardNotices(stored), released, key)
    },
    { waitMs: 5_000, staleMs: 10 * 60_000 },
  )
}

// 방금 시각 대기를 푼 단계를 적는다. told 는 따로 알릴 것이 없는 단계([auto], [ask] 는 그 표시의 알림이 간다)다. 같은 단계를 다시 풀면 푼 시각을 새로 적는다.
// 끝난 항목과 끝난 단계의 옛 기록은 이때 지운다
export function recordReleased(board: string, added: Omit<ReleasedStep, "at">[], now: number): void {
  if (added.length === 0) return
  const file = readyFile()
  mkdirSync(dirname(file), { recursive: true })
  const key = boardKey(board)
  withFileLock(
    file,
    () => {
      const stored = readStored(file)
      const boards = stored === null ? {} : parseBoardNotices(stored)
      const released = parseReleased(stored)
      const same = (a: { item: string; step: string }, b: { item: string; step: string }) => a.item === b.item && a.step === b.step
      released[key] = [...stillOpen(board, released[key] ?? []).filter((row) => !added.some((one) => same(one, row))), ...added.map((one) => ({ ...one, at: now }))]
      writeStored(file, boards, released)
    },
    // 보드 잠금 안에서 부른다. 알림을 보내는 다른 루프를 오래 기다리면 보드를 쓰는 다른 명령이 밀린다
    { waitMs: 5_000, staleMs: 10 * 60_000 },
  )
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

const legacyFile = (repo: string) => stateFile(repo, "step-ready.json")
export const readyFile = (): string => join(machineDir(), "step-ready.json")

// 보드 하나의 기록을 찾는 키. 폴더 이름이 바뀌어도 같은 보드면 같다
export function boardKey(board: string): string {
  try {
    return keyPath(realpathSync(board))
  } catch {
    return keyPath(resolve(board))
  }
}

// 키가 가리키는 보드가 아직 있는지. 그 저장소의 폴더를 정하지 못하면 있는 것으로 보아 기록을 지우지 않는다.
// 보드 잠금 안에서도 부르므로 이동이 끝나기를 기다리지 않는다
export function boardKept(key: string): boolean {
  try {
    return unsettled(key) || existsSync(livePath(key))
  } catch {
    return true
  }
}

// 저장소의 옛 기록. 보드 기록이 없을 때 한 번 이어받는다
export function readLegacyNotices(repo: string): Notices {
  const text = savedText(legacyFile(repo))
  return text === null ? {} : parseLegacyNotices(JSON.parse(text))
}

// 파일이 없으면 null 이다
function readStored(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

// 보드 파일이 없어진 기록은 쓰지 않는다. key 는 지금 쓰는 보드라 남긴다
function writeStored(file: string, boards: Record<string, Notices>, released: Record<string, ReleasedStep[]>, key?: string): void {
  const kept = <T>(all: Record<string, T>) => Object.entries(all).filter(([one]) => one === key || boardKept(one))
  const records: StepReadyRecords = {
    boards: Object.fromEntries(kept(boards).map(([one, notices]) => [one, { notices }])),
    released: Object.fromEntries(kept(released).filter(([, rows]) => rows.length > 0)),
  }
  writeFileAtomic(file, JSON.stringify(records) + "\n")
}

export function readBoardNotices(file: string): Record<string, Notices> {
  const body = readStored(file)
  return body === null ? {} : parseBoardNotices(body)
}

// 보드의 앞 기록을 받아 새 기록을 내는 일을 잠금 안에서 돌린다. 같은 보드를 보는 다른 루프는 기다렸다가 이 기록을 본다.
// 표시 없는 단계의 알림(mark plain)은 알림 기록에 두지 않고 푼 단계의 기록에 알렸다고 적는다. 그래서 잠금 밖에서 읽은 단계는
// untold 로 걸러, 그 사이 다른 루프가 알린 plain 을 다시 보내지 않는다
export function withBoardNotices(repo: string, board: string, work: (previous: Notices, untold: (steps: ReadyStep[]) => ReadyStep[]) => Notices, useLegacy = true): void {
  const file = readyFile()
  mkdirSync(dirname(file), { recursive: true })
  const key = boardKey(board)
  withFileLock(
    file,
    () => {
      const stored = readStored(file)
      const boards = stored === null ? {} : parseBoardNotices(stored)
      const released = parseReleased(stored)
      const untold = (steps: ReadyStep[]) =>
        steps.filter((one) => one.mark !== "plain" || (released[key] ?? []).some((row) => !row.told && row.item === one.id && row.step === releasedBody(one.step ?? "")))
      const records = work(boards[key] ?? (useLegacy ? readLegacyNotices(repo) : {}), untold)
      for (const [id, notice] of Object.entries(records)) {
        if (notice.mark !== "plain") continue
        const body = releasedBody(notice.step)
        released[key] = (released[key] ?? []).map((row) => (row.item === id && row.step === body ? { ...row, told: true } : row))
        delete records[id]
      }
      writeStored(file, { ...boards, [key]: records }, released, key)
    },
    { waitMs: 15_000, staleMs: 10 * 60_000 },
  )
}

export function remapReadyNotices(repo: string, board: string, changes: readonly ClearWaitChange[], useLegacy: boolean): void {
  if (!changes.length || (!existsSync(readyFile()) && !(useLegacy && legacyFile(repo).read(existsSync)))) return
  withBoardNotices(
    repo,
    board,
    (previous) => {
      const next = { ...previous }
      for (const { id, step } of changes) {
        const notice = previous[id]
        if (notice?.step === hideEventTag(step.was)) next[id] = { ...notice, step: hideEventTag(step.now) }
      }
      return next
    },
    useLegacy,
  )
}
