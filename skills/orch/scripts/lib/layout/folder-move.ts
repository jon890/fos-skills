// 작업 폴더의 이름을 .orch 에서 .foreman 으로 바꾸고, 되돌리고, 도중에 죽은 일을 끝낸다.
// 설계: docs/features/orch/foreman-folder/design.md 「이동 단계」 「되돌리기」. 어느 폴더를 쓸지는 lib/folder-place.ts, 옮겨도 되는지는 lib/layout/folder-check.ts 가 본다.
//
// 파일(모두 <작업 폴더>/store-gate/ 아래). 형식은 옆의 schema 파일이 정의한다:
//   mover.lock        옮기는 프로세스의 잠금. 상태 옮기기(lib/state-move.ts)와 함께 쓴다
//   folder-move.json  진행 기록. 있는 동안 모든 명령이 기다린다
//   root.json         이동 표시
//   folder-last.json  마지막 결과
//   folder-hold.json  되돌린 저장소의 보류
//   folder-wait.json  자동 이동을 기다린 시각과 알림 여부
//   folder-ask.json   상주 루프에 맡긴 일
//   late-<시각>/       옮길 자리에 누가 만든 폴더. 지우지 않고 여기 둔다(lib/cleanup/late-records.ts 가 읽는다)
//
// 옮기는 차례. 폴더의 내용은 고치지 않고 이름만 바꾼다:
//   ready 를 적고 사용 표시가 없어지기를 기다린다 → 조건을 다시 본다 → work 를 적는다 → 무시 줄을 더하고 .foreman 의 추적 파일을 .orch 로 모으고 이동 표시를 쓴다
//   → .orch 를 .foreman 으로 바꾼다 → .orch 자리에 표지 파일을 만든다 → 결과를 적고 진행 기록을 지운다
// 되돌리는 차례:
//   보류와 ready 를 적고 기다린다 → 조건을 다시 본다(물러나면 여기서 적은 보류를 지운다) → work 를 적는다 → 표지를 지우고 .foreman 을 .orch 로 바꾼다
//   → 추적 파일을 git 이 추적하는 자리에 둔다 → 결과를 적고 이동 표시와 진행 기록을 지운다
// 죽은 일(finishDead)은 진행 기록이 있는 폴더와 stage 만 보고 정한다. 이름을 바꾸기 전에 죽은 옮기기는 이어 하지 않고 돌려놓는다.
//   다음 명령은 2초만 쓸 수 있는 훅일 수 있어 조건을 다시 볼 수 없고, 그사이 옛 버전이 .orch 에서 일을 시작했을 수 있다.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { parseFolderWait, type FolderWait } from "./folder-wait.schema.ts"
import { parseFolderAsk, type FolderAsk } from "./folder-ask.schema.ts"
import type { FolderHold } from "./folder-hold.schema.ts"
import { parseFolderResult, type FolderResult } from "./folder-last.schema.ts"
import type { FolderMark } from "./folder-mark.schema.ts"
import { parseFolderMove, type FolderMoveRecord } from "./folder-move.schema.ts"
import { FOLDER_MARKER_TEXT, folderState, StateUnavailable, trackedIn, unavailable, untrackedIn, waitBriefly, withHeldFolder, workFolder, isWorktree } from "../folder-place.ts"
import { inside, realPath } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { peek } from "../owner-lock.ts"
import { ignoreFolders } from "../paths.ts"
import { holdMover, moverAlive, step, waitForSections } from "../state-move.ts"
import { GATE } from "../usage-mark.ts"
import { FOLDER_LAST as LAST, FOLDER_MARK, FOLDER_RECORD, NEW_FOLDER, OLD_FOLDER, WORK_FOLDER_NAMES, type WorkFolderName } from "../work-folder.ts"

export type { FolderAsk, FolderResult }
export type FolderAnswer = { kind: "done"; result: FolderResult } | { kind: "deferred"; reason: string }

export type FolderMoveOptions = {
  to: "new" | "old"
  // 사용 표시가 모두 없어진 뒤 조건을 다시 본다. 이유를 내면 아무것도 바꾸지 않고 물러난다. 이 안에서는 상태를 읽어도 자기 진행 기록을 기다리지 않는다
  recheck?: () => string | null
  waitMs?: number
}

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ")
const denied = (error: unknown): boolean => ["EACCES", "EPERM", "EROFS"].includes(codeOf(error) ?? "")

function kindOf(path: string): "dir" | "file" | null {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return stat ? (stat.isDirectory() ? "dir" : "file") : null
}

const gateOf = (main: string, name: WorkFolderName): string => join(main, name, GATE)

// ---- 작은 파일들 ----

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

// 임시 파일을 store-gate 에 두고 이름을 바꾼다. mover.lock 을 쥔 쪽만 부른다
function put(main: string, name: WorkFolderName, rel: string, value: unknown): void {
  const temporary = join(gateOf(main, name), "folder.tmp")
  writeFileSync(temporary, `${JSON.stringify(value)}\n`)
  renameSync(temporary, join(main, name, rel))
}

const WAIT = `${GATE}/folder-wait.json`
const HOLD = `${GATE}/folder-hold.json`
const ASK = `${GATE}/folder-ask.json`

export const readFolderResult = (main: string, name: WorkFolderName): FolderResult | null => parseFolderResult(readJson(join(main, name, LAST)))
// 이 저장소를 한 번이라도 옮긴 적이 있는지
export const everMoved = (main: string, name: WorkFolderName): boolean => existsSync(join(main, name, LAST))
export const folderHeld = (main: string, name: WorkFolderName): boolean => existsSync(join(main, name, HOLD))
export const readFolderAsk = (main: string, name: WorkFolderName): FolderAsk | null => parseFolderAsk(readJson(join(main, name, ASK)))

// 다른 프로세스가 옮기는 중이면 고치지 않고 false 다
function change(main: string, name: WorkFolderName, work: () => void): boolean {
  if (kindOf(join(main, name)) !== "dir") return false
  return holdMover(join(gateOf(main, name), "mover.lock"), work) !== null
}

export const readFolderWait = (main: string): FolderWait | null => parseFolderWait(readJson(join(main, OLD_FOLDER, WAIT)))

export function resetFolderWait(main: string): void {
  if (existsSync(join(main, OLD_FOLDER, WAIT))) updateFolderWait(main, () => null)
}

const clearWait = (main: string, name: WorkFolderName) => rmSync(join(main, name, WAIT), { force: true })

// 보류와 같은 잠금 안에서 읽고 쓴다. 이동하거나 보류한 뒤 옛 시각을 되살리지 않는다.
export function updateFolderWait(main: string, update: (before: FolderWait | null) => FolderWait | null): void {
  change(main, OLD_FOLDER, () => {
    const next = folderHeld(main, OLD_FOLDER) ? null : update(readFolderWait(main))
    if (next) put(main, OLD_FOLDER, WAIT, next)
    else clearWait(main, OLD_FOLDER)
  })
}

export function markFolderNotified(main: string, name: WorkFolderName, at: string): boolean {
  return change(main, name, () => {
    const last = readFolderResult(main, name)
    if (last?.at === at) put(main, name, LAST, { ...last, notified: true } satisfies FolderResult)
  })
}

export function setFolderHold(main: string, name: WorkFolderName, on: boolean): boolean {
  return change(main, name, () => {
    if (!on) rmSync(join(main, name, HOLD), { force: true })
    else {
      if (!folderHeld(main, name)) putHold(main, name)
      clearWait(main, name)
    }
  })
}

const putHold = (main: string, name: WorkFolderName): void => put(main, name, HOLD, { at: new Date().toISOString() } satisfies FolderHold)

// null 이면 맡긴 일을 지운다
export function setFolderAsk(main: string, name: WorkFolderName, ask: FolderAsk | null): boolean {
  return change(main, name, () => (ask === null ? rmSync(join(main, name, ASK), { force: true }) : put(main, name, ASK, ask)))
}

// ---- 진행 기록 ----

const readRecord = (main: string, name: WorkFolderName): FolderMoveRecord | null => parseFolderMove(readJson(join(main, name, FOLDER_RECORD)))

function writeRecord(main: string, name: WorkFolderName, record: FolderMoveRecord): void {
  step("진행 기록", () => put(main, name, FOLDER_RECORD, record))
}

function dropRecord(main: string, name: WorkFolderName): void {
  rmSync(join(gateOf(main, name), "folder.tmp"), { force: true })
  step("진행 기록 지우기", () => rmSync(join(main, name, FOLDER_RECORD), { force: true }))
}

// 진행 기록이 있는 폴더의 이름
function recordPlace(main: string): WorkFolderName | null {
  const state = folderState(main)
  return state.kind === "moving" ? (basename(dirname(dirname(state.record))) as WorkFolderName) : null
}

const newRecord = (direction: FolderMoveRecord["direction"]): FolderMoveRecord => ({ version: 1, direction, stage: "ready", started_at: new Date().toISOString(), tracked: [], late: [] })

// ---- 파일 옮기기 ----

// 안에 파일이 없는 폴더를 지운다. .DS_Store 는 파일로 세지 않는다. 다른 파일이 있으면 그 폴더는 남는다
function dropEmpty(dir: string): void {
  if (kindOf(dir) !== "dir") return
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) dropEmpty(join(dir, entry.name))
  dropBare(dir)
}

// 하위 폴더는 비어 있어도 남긴다
function dropBare(dir: string): void {
  if (kindOf(dir) !== "dir") return
  const left = readdirSync(dir)
  if (left.some((name) => name !== ".DS_Store")) return
  for (const name of left) rmSync(join(dir, name), { force: true })
  rmdirSync(dir)
}

// 폴더 기준 경로의 파일을 다른 이름의 폴더로 옮긴다. 이미 옮겼으면 아무것도 하지 않고, 받을 자리에 파일이 있으면 던진다
function carry(main: string, rel: string, from: WorkFolderName, to: WorkFolderName): void {
  const [source, target] = [join(main, from, rel), join(main, to, rel)]
  if (kindOf(source) === null) return
  if (kindOf(target) !== null) throw new Error(`같은 파일이 ${source} 와 ${target} 에 함께 있다`)
  mkdirSync(dirname(target), { recursive: true })
  step("추적 파일", () => renameSync(source, target))
}

// 추적 파일을 .foreman 으로 돌려놓고, 그래서 빈 .orch 쪽 폴더를 지운다. 빈 hooks 나 bin 이 남으면 추적 폴더를 거기로 찾는다.
// 파일만 옮기고 죽었을 수 있어 이미 옮긴 파일의 폴더도 본다
function returnTracked(main: string, files: readonly string[]): void {
  const old = join(main, OLD_FOLDER)
  for (const rel of files) {
    if (kindOf(join(main, NEW_FOLDER, rel)) === null) carry(main, rel, OLD_FOLDER, NEW_FOLDER)
    for (let dir = dirname(join(old, rel)); dir !== old; dir = dirname(dir)) dropBare(dir)
  }
}

function untrackedFiles(main: string, name: WorkFolderName, dir = ""): string[] {
  const tracked = new Set(trackedIn(main, name))
  const walk = (rel: string): string[] =>
    readdirSync(join(main, name, rel), { withFileTypes: true }).flatMap((entry) => {
      const path = rel ? `${rel}/${entry.name}` : entry.name
      return entry.isDirectory() ? walk(path) : tracked.has(path) ? [] : [path]
    })
  return walk(dir)
}

// .orch 자리에 누가 만든 폴더를 base 의 store-gate/late-<시각>/ 으로 치운다. 옛 버전이 쓴 기록일 수 있어 지우지 않는다.
// 옛 브랜치를 꺼내 생긴 추적 파일은 그 자리에 두고 나머지만 치운다. 자리를 먼저 진행 기록에 적어, 치운 직후 죽어도 어디 있는지 알린다
function setAside(main: string, base: WorkFolderName, record: FolderMoveRecord): void {
  const old = join(main, OLD_FOLDER)
  if (!untrackedIn(main, OLD_FOLDER)) {
    dropEmpty(old)
    return
  }
  let place = `${GATE}/late-${Date.now()}`
  for (let n = 2; kindOf(join(main, base, place)) !== null; n++) place = `${GATE}/late-${Date.now()}-${n}`
  record.late.push(place)
  writeRecord(main, base, record)
  const target = join(main, base, place)
  if (trackedIn(main, OLD_FOLDER).every((rel) => kindOf(join(old, rel)) === null)) {
    step("늦게 생긴 폴더", () => renameSync(old, target))
    return
  }
  for (const rel of untrackedFiles(main, OLD_FOLDER)) {
    mkdirSync(dirname(join(target, rel)), { recursive: true })
    step("늦게 생긴 파일", () => renameSync(join(old, rel), join(target, rel)))
  }
}

function finish(main: string, name: WorkFolderName, record: FolderMoveRecord): FolderResult {
  const late = setAsidePlaces(main, name, record)
  const result: FolderResult = { at: new Date().toISOString(), outcome: name === NEW_FOLDER ? "moved" : "reverted", late, notified: false }
  clearWait(main, name)
  step("결과", () => put(main, name, LAST, result))
  rmSync(join(main, name, ASK), { force: true })
  if (name === OLD_FOLDER) step("이동 표시 지우기", () => rmSync(join(main, name, FOLDER_MARK), { force: true }))
  dropRecord(main, name)
  return result
}

// 이름을 바꾼 뒤의 일. 다시 해도 결과가 같다
function finishNew(main: string, record: FolderMoveRecord): FolderResult {
  const old = join(main, OLD_FOLDER)
  for (;;) {
    const kind = kindOf(old)
    if (kind === "file") break
    if (kind === "dir") {
      setAside(main, NEW_FOLDER, record)
      // 추적 파일만 남은 폴더는 옛 브랜치를 꺼낸 것이라 표지를 두지 않는다(「폴더 판단」)
      if (kindOf(old) === "dir" && !untrackedIn(main, OLD_FOLDER)) break
      continue
    }
    try {
      step("표지 파일", () => writeFileSync(old, FOLDER_MARKER_TEXT, { flag: "wx" }))
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error
    }
  }
  return finish(main, NEW_FOLDER, record)
}

function finishOld(main: string, record: FolderMoveRecord): FolderResult {
  returnTracked(main, trackedIn(main, NEW_FOLDER))
  return finish(main, OLD_FOLDER, record)
}

function renameBack(main: string, record: FolderMoveRecord): void {
  const [old, fresh] = [join(main, OLD_FOLDER), join(main, NEW_FOLDER)]
  for (;;) {
    const kind = kindOf(old)
    if (kind === "file") step("표지 파일 지우기", () => rmSync(old))
    else if (kind === "dir") {
      setAside(main, NEW_FOLDER, record)
      if (kindOf(old) === "dir" && !untrackedIn(main, OLD_FOLDER)) throw new Error(`옛 브랜치를 꺼내 ${old} 에 추적 파일이 있다. 다른 브랜치를 꺼낸 뒤 다시 부른다`)
      continue
    }
    try {
      step("이름 되돌리기", () => renameSync(fresh, old))
      return
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error) ?? "")) throw error
    }
  }
}

// 이름을 바꾸기 전에 물러난다. 모은 추적 파일을 돌려놓는다
function undo(main: string, record: FolderMoveRecord): void {
  step("이동 표시 지우기", () => rmSync(join(main, OLD_FOLDER, FOLDER_MARK), { force: true }))
  returnTracked(main, record.tracked)
  dropRecord(main, OLD_FOLDER)
}

// ---- 죽은 일 ----

// mover.lock 을 쥐고 부른다. 다른 프로세스가 먼저 끝냈으면 할 일이 없다
function settle(main: string): void {
  const name = recordPlace(main)
  if (name === null) return
  const record = readRecord(main, name)
  // 진행 기록은 한 번에 바꿔 쓰므로 깨지지 않는다. 그래도 읽지 못하면 지금 이름을 그대로 쓰게 마무리한다
  if (record === null) return name === NEW_FOLDER ? void finishNew(main, newRecord("new")) : undo(main, { ...newRecord("new"), tracked: trackedIn(main, NEW_FOLDER) })
  if (record.stage === "ready") return dropRecord(main, name)
  if (record.direction === "new") {
    if (name === OLD_FOLDER) undo(main, record)
    else finishNew(main, record)
    return
  }
  if (name === NEW_FOLDER) renameBack(main, record)
  finishOld(main, record)
}

const lockPlaces = (main: string): string[] => WORK_FOLDER_NAMES.map((name) => join(gateOf(main, name), "mover.lock"))

function stuck(main: string, error: unknown): StateUnavailable {
  const path = (error as NodeJS.ErrnoException).path
  const why = denied(error)
    ? `이 명령에는 ${path ?? main} 에 쓸 권한이 없다. 권한을 고치거나 샌드박스 밖에서 같은 명령을 다시 부르면 이어서 끝낸다. 옛 위치로 되돌리려면 그 뒤에 orch paths folder revert 를 부른다`
    : `${messageOf(error)}. 이 이유를 없앤 뒤 같은 명령을 다시 부르면 이어서 끝낸다`
  return unavailable(`STATE-MOVING ${main} 의 작업 폴더 이름을 바꾸던 일이 끝나지 않았다. 읽거나 쓰지 않았다. ${why}`)
}

// 옮기던 프로세스가 죽었으면 이어서 끝내거나 물러나게 하고 true, 아직 살아 있으면 false 다. 끝내지 못하면 이유를 담은 StateUnavailable 을 던진다.
// 이름이 바뀌거나 잠금을 놓는 순간과 겹칠 수 있어, 이어서 세 번 죽은 것으로 보일 때만 한다
export function finishDead(main: string): boolean {
  let name: WorkFolderName | null = null
  for (let looks = 0; looks < 3; looks++) {
    if (looks > 0) waitBriefly()
    name = recordPlace(main)
    if (name === null) return true
    if (moverAlive(peek(join(gateOf(main, name), "mover.lock"))?.owner ?? "")) return false
  }
  try {
    holdMover(join(gateOf(main, name!), "mover.lock"), () => settle(main), lockPlaces(main))
    return true
  } catch (error) {
    // 확인하는 사이 다른 프로세스가 이름을 바꿨다
    if (recordPlace(main) !== name) return true
    throw error instanceof StateUnavailable ? error : stuck(main, error)
  }
}

// ---- 옮기기와 되돌리기 ----

function moveNew(main: string, record: FolderMoveRecord): FolderAnswer {
  try {
    record.stage = "work"
    record.tracked = trackedIn(main, NEW_FOLDER).filter((rel) => kindOf(join(main, NEW_FOLDER, rel)) !== null)
    writeRecord(main, OLD_FOLDER, record)
    const seen = step("무시 줄", () => ignoreFolders(main))
    if (seen !== null) throw new Error(seen)
    for (const rel of record.tracked) carry(main, rel, NEW_FOLDER, OLD_FOLDER)
    step("이동 표시", () => put(main, OLD_FOLDER, FOLDER_MARK, { moved_at: record.started_at } satisfies FolderMark))
    dropEmpty(join(main, NEW_FOLDER))
    step("이름 바꾸기", () => renameSync(join(main, OLD_FOLDER), join(main, NEW_FOLDER)))
  } catch (error) {
    try {
      undo(main, record)
    } catch (failed) {
      throw stuck(main, failed)
    }
    return { kind: "deferred", reason: `옮기지 못해 원래대로 돌려놓았다: ${messageOf(error)}` }
  }
  try {
    return { kind: "done", result: finishNew(main, record) }
  } catch (error) {
    throw stuck(main, error)
  }
}

// 치우기로 적은 자리 가운데 실제로 치운 것
const setAsidePlaces = (main: string, name: WorkFolderName, record: FolderMoveRecord): string[] => [...new Set(record.late)].filter((place) => kindOf(join(main, name, place)) !== null)

// 물러나면 진행 기록과 함께 사라질, 치운 폴더의 자리
function asideText(main: string, record: FolderMoveRecord): string {
  const places = setAsidePlaces(main, NEW_FOLDER, record).map((place) => join(main, NEW_FOLDER, place))
  return places.length === 0 ? "" : `. 그사이 옛 버전이 ${OLD_FOLDER} 에 만든 파일을 따로 뒀다: ${places.join(", ")}`
}

function moveOld(main: string, record: FolderMoveRecord): FolderAnswer {
  try {
    record.stage = "work"
    writeRecord(main, NEW_FOLDER, record)
    renameBack(main, record)
  } catch (error) {
    // 이름이 그대로면 새 위치를 계속 쓴다. 지운 표지는 다음 명령이 다시 만든다
    try {
      dropRecord(main, NEW_FOLDER)
    } catch (failed) {
      throw stuck(main, failed)
    }
    return { kind: "deferred", reason: `되돌리지 못해 그대로 두었다: ${messageOf(error)}${asideText(main, record)}` }
  }
  try {
    return { kind: "done", result: finishOld(main, record) }
  } catch (error) {
    throw stuck(main, error)
  }
}

// hold 면 보류를 먼저 적는다. 물러날 때 여기서 적은 것만 지워, 사용자가 취소한 되돌리기가 보류를 남기지 않는다.
// 진행 기록을 쓰고, 도는 구간이 끝나기를 기다리고, 조건을 다시 본 뒤 work 를 한다. 진행 기록이 있는 동안 새 명령은 시작하지 못한다
function withRecord<T>(main: string, name: WorkFolderName, record: FolderMoveRecord, options: Omit<FolderMoveOptions, "to"> & { hold?: boolean }, work: () => T): { value: T } | { reason: string } {
  const gate = gateOf(main, name)
  const done = holdMover(
    join(gate, "mover.lock"),
    (): { value: T } | { reason: string } => {
      const holds = options.hold === true && !folderHeld(main, name)
      const withdraw = (reason: string) => {
        if (holds) rmSync(join(main, name, HOLD), { force: true })
        dropRecord(main, name)
        return { reason }
      }
      try {
        if (holds) putHold(main, name)
        writeRecord(main, name, record)
        const reason = waitForSections(gate, options.waitMs ?? 5_000) ?? withHeldFolder(main, name, () => options.recheck?.() ?? null)
        if (reason !== null) return withdraw(reason)
      } catch (error) {
        return withdraw(`시작하지 못했다: ${messageOf(error)}`)
      }
      return { value: work() }
    },
    lockPlaces(main),
  )
  return done?.value ?? { reason: "다른 프로세스가 작업 폴더나 상태를 옮기는 중이다" }
}

// 작업 폴더의 이름을 바꾸거나 되돌린다. 물러나면 아무것도 바뀌지 않는다. 바꾼 뒤의 일을 끝내지 못하면 던지고, 다음 명령이 이어서 끝낸다.
// 폴더가 옮길 수 있는 모양인지는 부르는 쪽이 lib/layout/folder-check.ts 로 본다
export function moveFolder(main: string, options: FolderMoveOptions): FolderAnswer {
  const from = options.to === "new" ? OLD_FOLDER : NEW_FOLDER
  const state = folderState(main)
  if (state.kind !== "use" || state.name !== from || kindOf(join(main, from)) !== "dir") return { kind: "deferred", reason: `${join(main, from)} 이 지금 쓰는 작업 폴더가 아니다` }
  const record = newRecord(options.to)
  const done = withRecord(main, from, record, { ...options, hold: options.to === "old" }, () => (options.to === "new" ? moveNew(main, record) : moveOld(main, record)))
  return "reason" in done ? { kind: "deferred", reason: done.reason } : done.value
}

// ---- 워크트리의 폴더 ----

// 워크트리에서 저장소와 따로 옮기는 폴더
export const WORKTREE_PARTS = ["worker-specs", "scratch"] as const

// 워크트리의 worker-specs 와 scratch 를 name 폴더로 옮긴다. 양쪽에 있으면 합치지 않고 남긴다. 옮긴 것이 있으면 true 다.
// 이름 바꾸기 한 번이라 도중에 멈춘 상태가 없다. 그 워크트리에 살아 있는 worker 가 없을 때만 부른다. worker 가 받은 경로가 사라진다
export function moveParts(top: string, name: WorkFolderName): boolean {
  let moved = false
  for (const from of WORK_FOLDER_NAMES) {
    if (from === name) continue
    for (const part of WORKTREE_PARTS) {
      const [source, target] = [join(top, from, part), join(top, name, part)]
      if (kindOf(source) !== "dir" || kindOf(target) !== null || kindOf(join(top, name)) === "file") continue
      mkdirSync(join(top, name), { recursive: true })
      step("워크트리 폴더", () => renameSync(source, target))
      moved = true
    }
    if (moved) dropEmpty(join(top, from))
  }
  return moved
}

// 옮길 것이 남은 워크트리인지
export const partsLeft = (top: string, name: WorkFolderName): boolean =>
  WORK_FOLDER_NAMES.some((from) => from !== name && WORKTREE_PARTS.some((part) => kindOf(join(top, from, part)) === "dir" && kindOf(join(top, name, part)) === null))

// 기존 워크트리에 worker 를 띄우기 전에 그 워크트리를 먼저 옮긴다. 남은 터미널이 없는 것을 확인하고 부른다. 상주 루프의 이동은 도는 띄우기가 있으면 기다려 겹치지 않는다.
// 지시서가 이 워크트리 안에 있으면 이미 만든 첫 지시 줄의 경로가 사라지므로 그대로 둔다. 두 이름을 모두 읽어 worker 는 그대로 일한다
export function movePartsBeforeLaunch(top: string, spec: string): void {
  if (!isWorktree(top) || inside(realPath(spec), realPath(top))) return
  try {
    moveParts(top, workFolder(mainCheckout(top)))
  } catch (error) {
    if (error instanceof StateUnavailable) throw error
    /* 옮기지 못해도 옛 이름의 폴더를 그대로 쓴다 */
  }
}

// 저장소의 명령을 모두 멈춰 두고 워크트리의 폴더를 옮긴다. 진행 기록을 쓴 뒤 조건을 다시 봐, 지시서의 경로를 이미 구한 띄우기와 겹치지 않는다. 옮긴 워크트리를 낸다
export function movePartsHeld(main: string, name: WorkFolderName, tops: readonly string[], recheck: () => string | null): { moved: string[] } | { reason: string } {
  const done = withRecord(main, name, newRecord("parts"), { recheck }, () => {
    const moved: string[] = []
    for (const top of tops) {
      try {
        if (moveParts(top, name)) moved.push(top)
      } catch {
        /* 한 워크트리를 옮기지 못해도 나머지는 옮긴다. 두 이름을 모두 읽으므로 남아도 된다 */
      }
    }
    dropRecord(main, name)
    return moved
  })
  return "reason" in done ? done : { moved: done.value }
}
