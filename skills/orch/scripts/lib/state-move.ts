// orch 루트 하나의 상태를 새 배치(store/)로 옮기고, 옛 배치(state/)로 되돌리고, 도중에 죽은 일을 이어서 끝낸다.
// 설계: docs/features/orch/state-layout/design.md 「실패와 일관성」. 배치와 상태 구간은 lib/state-layout.ts 가 맡는다.
//
// 부르는 곳은 셋이다. 상주 루프의 틱(loop/state-move-tick.ts), 되돌리는 명령(paths/state-layout-command.ts),
//   죽은 옮기기를 만난 상태 구간(lib/state-layout.ts 의 enter). 옮겨도 되는지의 조건은 lib/layout/move-check.ts 가 본다.
//
// 파일(모두 <orch 루트>/store-gate/ 아래). 형식은 옆의 schema 파일이 정의한다:
//   mover.lock   옮기는 프로세스의 잠금(state-mover-lock.schema.ts)
//   move.json    진행 기록(state-move.schema.ts)
//   last.json    마지막 결과와, 옮기지 못하고 있는 이유(state-move-last.schema.ts)
//   hold.json    되돌린 시각과 이유(state-move-hold.schema.ts)
//
// 옮기는 차례. 모두 같은 파일시스템의 이름 바꾸기다:
//   진행 기록을 쓰고 열려 있던 구간이 끝나기를 기다린다 → 조건을 다시 본다 → 이름마다 파일 수, 크기, 줄 수를 진행 기록에 적는다
//   → state 를 state.moving 으로 바꾸고 그 자리에 표지 파일을 만든다 → 이름마다 store.moving/<폴더>/ 로 옮긴다
//   → 로그 경로를 고친다 → 다시 세어 비교한다 → store.moving 을 store 로 바꾼다
// 되돌리는 차례는 store 를 store.moving 으로 바꾸고 이름마다 state.moving/ 으로 옮긴 뒤 state 로 바꾸는 것이다.
//   두 방향이 같은 목록(entries)을 쓰므로 어느 지점에서든 방향만 바꿔 되돌릴 수 있다.
// 지키는 것:
//   - 단계마다 다시 해도 결과가 같다. 어느 지점에서 죽어도 다음 프로세스가 진행 기록과 남은 폴더만 보고 끝낸다
//   - 옮긴 뒤 수가 다르거나 옮기다 오류가 나면 되돌린다. 되돌리는 중에는 방향을 다시 바꾸지 않고, 수가 달라도 끝까지 간다
//   - mover.lock 은 실패해도 놓는다. 살아 있는 프로세스가 쥔 채 남으면 아무도 이어서 끝내지 못한다
//   - 없앨 파일을 휴지통으로 옮기지 못하면 unknown/ 에 남긴다. 다른 볼륨의 휴지통에는 복사한 뒤 지운다

import { randomUUID } from "node:crypto"
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { realPath } from "./fs.ts"
import { peek, reclaimDead, release, tryTake } from "./owner-lock.ts"
import { alive, sameProcess } from "./process.ts"
import { folderOf, isWholeFolder, MARKER_TEXT, UNKNOWN, type Layout } from "./state-folders.ts"
import { parseHold, type Hold } from "./state-move-hold.schema.ts"
import { parseLast, type LastFile, type MoveResult } from "./state-move-last.schema.ts"
import { parseMove, type Count, type Entry, type LatePlace, type MoveRecord } from "./state-move.schema.ts"

export type { LastFile, MoveOutcome, MoveResult, Pending } from "./state-move-last.schema.ts"
export type MoveAnswer = { kind: "done"; result: MoveResult } | { kind: "deferred"; reason: string }

export type MoveOptions = {
  to: Layout
  trash: string
  // 내용을 넘겨받아 없애도 되는 이름. 넘기지 못한 것은 unknown/ 에 남는다
  handedOver?: readonly string[]
  // 열린 구간이 모두 끝난 뒤 조건을 다시 본다. 이유를 내면 물러난다. 상태를 읽으려면 lib/state-layout.ts 의 inMoverSection 안에서 읽는다
  recheck?: () => string | null
  waitMs?: number
}

const DROPPED = ["review-fallback", "review-fallback.json", "board-decisions.json", "wait", "no-wait", "heavy-slot"]
const LEGACY_NOTICES = ["loop-events", "loop-events.jsonl"]
const LOG_RECORDS = ["merge/auto-merge.json", "merge/bot-prs.json"]
const LOG_DIRS = ["auto-merge", "bot-prs"]
const WRITING = "write.tmp"
const KEEP = ["store", "store-gate", "state.moving", "store.moving"]

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ")

// 테스트가 폴더를 바꾼 직후마다 끼어드는 자리
let probe: ((step: string) => void) | null = null

export function withMoveProbe<T>(work: (step: string) => void, action: () => T): T {
  probe = work
  try {
    return action()
  } finally {
    probe = null
  }
}

// 작업 폴더의 이름을 바꾸는 lib/layout/folder-move.ts 도 쓴다
export function step<T>(name: string, work: () => T): T {
  const result = work()
  probe?.(name)
  return result
}

type Places = Record<"root" | "gate" | "move" | "last" | "hold" | "lock" | "state" | "store" | "stateMoving" | "storeMoving", string>

function placesOf(root: string): Places {
  const gate = join(root, "store-gate")
  return {
    root,
    gate,
    move: join(gate, "move.json"),
    last: join(gate, "last.json"),
    hold: join(gate, "hold.json"),
    lock: join(gate, "mover.lock"),
    state: join(root, "state"),
    store: join(root, "store"),
    stateMoving: join(root, "state.moving"),
    storeMoving: join(root, "store.moving"),
  }
}

function kindOf(target: string): "dir" | "file" | null {
  const stat = lstatSync(target, { throwIfNoEntry: false })
  return stat ? (stat.isDirectory() ? "dir" : "file") : null
}

// 임시 파일을 store-gate 에 두고 이름을 바꾼다. 상태 폴더에 임시 파일을 남기지 않으려는 것이다. mover.lock 을 쥔 쪽만 부른다
function put(at: Places, target: string, text: string): void {
  const temporary = join(at.gate, WRITING)
  writeFileSync(temporary, text)
  renameSync(temporary, target)
}

function writeRecord(at: Places, record: MoveRecord): void {
  step("진행 기록", () => put(at, at.move, `${JSON.stringify(record)}\n`))
}

// 없거나 깨진 파일은 null 이다
function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

// 상태를 옮기거나 되돌리는 일이 끝나지 않았는지
export function moveUnfinished(root: string): boolean {
  const at = placesOf(root)
  return [at.move, at.stateMoving, at.storeMoving].some((path) => existsSync(path))
}

export const readLast = (root: string): LastFile => parseLast(readJson(placesOf(root).last))

export const readHold = (root: string): Hold | null => {
  const file = placesOf(root).hold
  return existsSync(file) ? parseHold(readJson(file)) : null
}

// mover.lock 을 쥔 프로세스가 살아 있는지. 시작 시각도 비교한다. 맥이 다시 켜져 다른 프로세스가 그 pid 를 물려받으면 아무도 이어 하지 못한다
export function moverAlive(owner: string): boolean {
  const [, pid, origin] = /^(\d+) (?:(\d+)-)?/.exec(owner) ?? []
  if (pid === undefined) return false
  return origin === undefined ? alive(Number(pid)) : sameProcess(Number(pid), Number(origin))
}

// mover.lock 을 잡고 돌린다. 다른 프로세스가 쥐었으면 null 을 낸다. 쥔 프로세스가 죽었으면 회수한다.
// 작업 폴더의 이름을 바꾸는 일(lib/layout/folder-move.ts)도 이 잠금을 쥐어 상태 옮기기와 함께 돌지 않는다. 그때는 잠금도 함께 움직여, 놓을 자리(places)를 모두 본다
export function holdMover<T>(lock: string, work: () => T, places: readonly string[] = [lock]): { value: T } | null {
  try {
    mkdirSync(dirname(lock))
  } catch (error) {
    if (codeOf(error) !== "EEXIST") throw error
  }
  const token = `${process.pid} ${Math.round(performance.timeOrigin)}-${randomUUID()}`
  let taken = tryTake(lock, token)
  if (!taken) {
    const seen = peek(lock)
    if (seen !== null && (moverAlive(seen.owner) || !reclaimDead(lock, seen))) return null
    taken = tryTake(lock, token)
  }
  if (!taken) return null
  try {
    return { value: work() }
  } finally {
    for (const place of places) release(place, token, token.split(" ")[1])
  }
}

const withMover = <T>(at: Places, work: () => T): { value: T } | null => holdMover(at.lock, work)

// 못 옮기고 있는 이유나 알림 표시를 고친다. 다른 프로세스가 옮기는 중이면 고치지 않고 false 다
export function updateLast(root: string, change: (last: LastFile) => LastFile): boolean {
  const at = placesOf(root)
  return withMover(at, () => put(at, at.last, `${JSON.stringify(change(readLast(root)))}\n`)) !== null
}

// 옛 배치인 저장소의 자동 옮기기를 끈다. 다른 프로세스가 옮기는 중이거나 그사이 새 배치가 됐으면 끄지 않고 false
export function holdOld(root: string): boolean {
  const at = placesOf(root)
  const kept = withMover(at, () => {
    if (existsSync(at.move) || kindOf(at.store) !== null) return false
    if (!existsSync(at.hold)) put(at, at.hold, `${JSON.stringify({ at: new Date().toISOString(), reason: null })}\n`)
    return true
  })
  return kept?.value === true
}

// 자동 옮기기를 다시 켠다. 꺼져 있지 않았으면 false
export function removeHold(root: string): boolean {
  const at = placesOf(root)
  if (!existsSync(at.hold)) return false
  if (withMover(at, () => rmSync(at.hold, { force: true })) === null) throw new Error("다른 프로세스가 상태를 옮기는 중이다")
  return true
}

function filesUnder(target: string): string[] {
  if (kindOf(target) !== "dir") return [target]
  return readdirSync(target, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
}

function valuesIn(value: unknown): number {
  if (typeof value !== "object" || value === null) return 1
  return 1 + Object.values(value).reduce((sum: number, one) => sum + valuesIn(one), 0)
}

function linesIn(file: string): number {
  const data = readFileSync(file)
  let lines = 0
  for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, at + 1)) lines += 1
  return lines
}

function countOf(target: string, place: string): Count | null {
  if (kindOf(target) === null) return null
  const files = filesUnder(target)
  if (LOG_RECORDS.includes(place)) {
    try {
      return { files: files.length, values: valuesIn(JSON.parse(readFileSync(target, "utf8"))) }
    } catch {
      /* 깨진 기록은 경로를 고치지 않으므로 크기를 비교한다 */
    }
  }
  const count: Count = { files: files.length, bytes: files.reduce((sum, file) => sum + lstatSync(file).size, 0) }
  if (place.startsWith("records/")) {
    count.lines = files.filter((file) => file.endsWith(".jsonl")).reduce((sum, file) => sum + linesIn(file), 0)
  }
  return count
}

function difference(name: string, before: Count, now: Count | null): string | null {
  if (now === null) return `${name}: 없어졌다`
  const labels = { files: "파일", bytes: "바이트", lines: "줄", values: "값" } as const
  const changed = (Object.keys(labels) as (keyof typeof labels)[]).filter((key) => before[key] !== now[key])
  return changed.length === 0 ? null : `${name}: ${changed.map((key) => `${labels[key]} ${before[key] ?? "?"} → ${now[key] ?? "?"}`).join(", ")}`
}

const under = (names: readonly string[], name: string): boolean => names.some((one) => name === one || name.startsWith(`${one}.`))

// 쓰지 않는 이름을 하나 낸다. 두 폴더에 같은 이름이 있으면(.DS_Store 처럼) 뒤의 것을 바꿔 덮어쓰지 않는다
function freeName(name: string, used: (name: string) => boolean): string {
  if (!used(name)) return name
  for (let n = 2; ; n++) if (!used(`${name}.${n}`)) return `${name}.${n}`
}

function listOld(at: Places, handedOver: readonly string[]): Entry[] {
  return readdirSync(at.state)
    .sort()
    .map((name) => {
      const folder = folderOf(name)
      // 한 폴더가 곧 이름인 것(gh)에 글자가 붙은 이름은 그 폴더 안에 넣지 않는다
      const place = isWholeFolder(name) ? name : `${folder === null || isWholeFolder(folder) ? UNKNOWN : folder}/${name}`
      const count = countOf(join(at.state, name), place)!
      const removed = under(DROPPED, name) || under(handedOver, name) || (LEGACY_NOTICES.includes(name) && count.files === 0)
      return { old: name, new: place, ...(removed ? { removed } : {}), ...count }
    })
}

function listNew(at: Places): Entry[] {
  const places = readdirSync(at.store)
    .sort()
    .flatMap((folder) => (isWholeFolder(folder) || kindOf(join(at.store, folder)) !== "dir" ? [folder] : readdirSync(join(at.store, folder)).map((name) => `${folder}/${name}`)))
  const used = new Set<string>()
  return places.map((place) => {
    const old = freeName(basename(place), (name) => used.has(name))
    used.add(old)
    return { old, new: place, ...countOf(join(at.store, place), place)! }
  })
}

// 이미 옮겼으면 아무것도 하지 않는다
function shift(from: string, to: string): void {
  if (kindOf(from) === null) return
  mkdirSync(dirname(to), { recursive: true })
  step("이름 옮기기", () => renameSync(from, to))
}

function toTrash(at: Places, record: MoveRecord, entry: Entry): void {
  const from = join(at.stateMoving, entry.old)
  const to = join(record.trash, entry.old)
  if (kindOf(from) === null) return
  try {
    mkdirSync(record.trash, { recursive: true })
    // 복사를 마친 뒤 지우다가 죽었으면 원본만 마저 지운다
    if (kindOf(to) === null) {
      try {
        step("휴지통", () => renameSync(from, to))
        return
      } catch (error) {
        if (codeOf(error) !== "EXDEV") throw error
      }
      rmSync(`${to}.part`, { recursive: true, force: true })
      step("휴지통 복사", () => cpSync(from, `${to}.part`, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true }))
      step("휴지통", () => renameSync(`${to}.part`, to))
    }
    step("휴지통 원본", () => rmSync(from, { recursive: true, force: true }))
  } catch {
    delete entry.removed
    writeRecord(at, record)
  }
}

// 자동 머지와 봇 PR 기록에 적힌 로그의 절대경로를 고친다. 문자열만 바꿔 파일의 형식을 그대로 둔다
function fixLogPaths(at: Places, base: string, record: MoveRecord): void {
  const [from, to] = record.direction === "new" ? ["state", "store/merge"] : ["store/merge", "state"]
  const root = realPath(at.root)
  for (const place of LOG_RECORDS) {
    const entry = record.entries!.find((one) => one.new === place)
    if (!entry || entry.values === undefined) continue
    const file = join(base, record.direction === "new" ? entry.new : entry.old)
    let text: string
    const found = new Map<string, string>()
    const visit = (value: unknown): void => {
      if (typeof value === "string") {
        for (const dir of LOG_DIRS) {
          const cut = value.lastIndexOf(`/${from}/${dir}/`)
          if (cut > 0 && realPath(value.slice(0, cut)) === root) found.set(value, `${value.slice(0, cut)}/${to}${value.slice(cut + from.length + 1)}`)
        }
      } else if (typeof value === "object" && value !== null) Object.values(value).forEach(visit)
    }
    try {
      text = readFileSync(file, "utf8")
      visit(JSON.parse(text))
    } catch {
      // 읽지 못하면 고치지 않는다. 없어졌거나 깨졌으면 아래 비교가 찾는다
      continue
    }
    if (found.size === 0) continue
    for (const [before, after] of found) text = text.replaceAll(JSON.stringify(before), JSON.stringify(after))
    step("로그 경로", () => put(at, file, text))
  }
}

function compare(base: string, record: MoveRecord): string[] {
  return record.entries!.flatMap((entry) => {
    if (entry.removed) return []
    const found = difference(entry.old, entry, countOf(join(base, record.direction === "new" ? entry.new : entry.old), entry.new))
    return found === null ? [] : [found]
  })
}

// 늦게 생긴 것의 이름과 둘 자리를 치우기 전에 진행 기록에 적는다. 적은 직후 죽으면 이어 할 때 다시 적으므로, 겹친 것과 쓰지 않은 자리는 finish 가 뺀다
function noteLate(at: Places, record: MoveRecord, found: LatePlace[]): void {
  record.late.push(...found.map(({ name }) => name))
  record.late_places = [...(record.late_places ?? []), ...found]
  writeRecord(at, record)
}

// 옛 버전이 옮기는 동안 다시 만든 state 폴더를 치운다
function setAsideLate(at: Places, record: MoveRecord, base: string): void {
  const name = `late-${Date.now()}`
  const files = filesUnder(at.state).map((file) => file.slice(at.state.length + 1))
  noteLate(
    at,
    record,
    files.map((file) => ({ name: file, place: `${name}/${file}` })),
  )
  mkdirSync(base, { recursive: true })
  step("다시 생긴 폴더", () => renameSync(at.state, join(base, name)))
}

function placeMarker(at: Places, record: MoveRecord): void {
  for (;;) {
    const kind = kindOf(at.state)
    if (kind === "dir") {
      setAsideLate(at, record, join(kindOf(at.store) === null ? at.storeMoving : at.store, "unknown"))
      continue
    }
    if (kind === "file" && readFileSync(at.state, "utf8") === MARKER_TEXT) return
    try {
      step("표지 파일", () => writeFileSync(at.state, MARKER_TEXT, { flag: kind === null ? "wx" : "w" }))
      return
    } catch (error) {
      if (codeOf(error) !== "EEXIST" && codeOf(error) !== "EISDIR") throw error
    }
  }
}

function forward(at: Places, record: MoveRecord): void {
  placeMarker(at, record)
  if (kindOf(at.stateMoving) !== null) {
    for (const entry of record.entries!) {
      if (entry.removed) toTrash(at, record, entry)
      if (!entry.removed) shift(join(at.stateMoving, entry.old), join(at.storeMoving, entry.new))
    }
    // 목록을 만든 뒤 생긴 것
    for (const name of readdirSync(at.stateMoving)) {
      const dir = join(at.storeMoving, "unknown")
      const place = freeName(name, (one) => kindOf(join(dir, one)) !== null)
      noteLate(at, record, [{ name, place }])
      shift(join(at.stateMoving, name), join(dir, place))
    }
    mkdirSync(at.storeMoving, { recursive: true })
    step("빈 폴더", () => rmdirSync(at.stateMoving))
  }
  fixLogPaths(at, at.storeMoving, record)
  record.diff = compare(at.storeMoving, record)
  if (record.diff.length > 0) throw new Error("옮긴 뒤 파일 수나 크기가 옮기기 전과 다르다")
  step("새 배치", () => renameSync(at.storeMoving, at.store))
}

function backward(at: Places, record: MoveRecord): void {
  if (kindOf(at.storeMoving) !== null) {
    mkdirSync(at.stateMoving, { recursive: true })
    for (const entry of record.entries!) if (!entry.removed) shift(join(at.storeMoving, entry.new), join(at.stateMoving, entry.old))
    for (const folder of readdirSync(at.storeMoving)) {
      const dir = join(at.storeMoving, folder)
      const names = kindOf(dir) === "dir" && !isWholeFolder(folder) ? readdirSync(dir).map((name) => `${folder}/${name}`) : [folder]
      for (const place of names)
        shift(
          join(at.storeMoving, place),
          join(
            at.stateMoving,
            freeName(basename(place), (one) => kindOf(join(at.stateMoving, one)) !== null),
          ),
        )
      if (kindOf(dir) === "dir") step("빈 폴더", () => rmdirSync(dir))
    }
    step("빈 폴더", () => rmdirSync(at.storeMoving))
  }
  if (!record.compared) {
    fixLogPaths(at, at.stateMoving, record)
    record.diff.push(...compare(at.stateMoving, record).map((line) => `되돌린 뒤 ${line}`))
    record.compared = true
    writeRecord(at, record)
  }
  for (;;) {
    const kind = kindOf(at.state)
    if (kind === "dir") setAsideLate(at, record, at.stateMoving)
    else if (kind === "file") step("표지 파일", () => unlinkSync(at.state))
    try {
      step("옛 배치", () => renameSync(at.stateMoving, at.state))
      return
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error) ?? "")) throw error
    }
  }
}

// 늦게 생긴 것이 끝난 배치에서 실제로 있는 자리. 되돌리면 unknown/ 의 것도 state/ 바로 아래로 간다
function latePlaces(at: Places, record: MoveRecord): LatePlace[] {
  const base = record.direction === "new" ? "store/unknown" : "state"
  const places = new Map((record.late_places ?? []).map(({ name, place }) => [`${base}/${place}`, name]))
  return [...places].filter(([place]) => kindOf(join(at.root, place)) !== null).map(([place, name]) => ({ name, place }))
}

function finish(at: Places, record: MoveRecord): MoveResult {
  const kept = record.entries!.filter((entry) => !entry.removed)
  const sum = (key: "files" | "bytes" | "lines") => kept.reduce((total, entry) => total + (entry[key] ?? 0), 0)
  const now = new Date()
  const result: MoveResult = {
    at: now.toISOString(),
    outcome: record.direction === "new" ? "moved" : record.reason === null ? "reverted" : "rolled-back",
    reason: record.reason,
    ms: now.getTime() - Date.parse(record.started_at),
    files: sum("files"),
    bytes: sum("bytes"),
    lines: sum("lines"),
    // 스스로 되돌렸으면 휴지통으로 가기 전에 멈춘 이름은 옛 위치에 그대로 있다
    removed: record.entries!.filter((entry) => entry.removed && (record.direction === "new" || kindOf(join(at.state, entry.old)) === null)).map((entry) => entry.old),
    trash: record.trash,
    unknown: kept.filter((entry) => entry.new.startsWith("unknown/")).map((entry) => entry.old),
    late: [...new Set(record.late)],
    late_places: latePlaces(at, record),
    diff: record.diff,
    notified: false,
  }
  if (record.direction === "old") step("자동 옮기기 끄기", () => put(at, at.hold, `${JSON.stringify({ at: result.at, reason: record.reason })}\n`))
  step("결과", () => put(at, at.last, `${JSON.stringify({ result } satisfies LastFile)}\n`))
  rmSync(join(at.gate, WRITING), { force: true })
  step("진행 기록 지우기", () => rmSync(at.move, { force: true }))
  return result
}

function carryOn(at: Places, record: MoveRecord): MoveResult {
  if (record.direction === "new") {
    try {
      forward(at, record)
      return finish(at, record)
    } catch (error) {
      // 새 배치가 됐으면 결과를 적다가 실패한 것이다. 되돌리지 않고 다음 명령이 마무리한다
      if (kindOf(at.store) !== null) throw error
      record.direction = "old"
      record.reason = messageOf(error)
      writeRecord(at, record)
    }
  }
  backward(at, record)
  return finish(at, record)
}

// 진행 기록을 보고 남은 일을 끝낸다. 시작 전에 죽었으면 진행 기록만 지우고 null 이다. mover.lock 을 쥐고 부른다
function resume(at: Places): MoveResult | null {
  if (!existsSync(at.move)) return null
  const record = parseMove(readJson(at.move))
  if (kindOf(at.stateMoving) !== null || kindOf(at.storeMoving) !== null) {
    if (!record?.entries) throw new Error("진행 기록을 읽지 못했다. state.moving, store.moving 과 store-gate/move.json 을 사람이 확인한다")
    return carryOn(at, record)
  }
  const layout: Layout = kindOf(at.store) !== null ? "new" : "old"
  if (record?.entries && record.direction === layout) {
    if (layout === "new") placeMarker(at, record)
    return finish(at, record)
  }
  step("진행 기록 지우기", () => rmSync(at.move, { force: true }))
  return null
}

// 죽은 옮기기를 이어서 끝낸다. 다른 프로세스가 먼저 잡았으면 아무것도 하지 않는다
export function resumeMove(root: string): void {
  const at = placesOf(root)
  withMover(at, () => resume(at))
}

const pause = new Int32Array(new SharedArrayBuffer(4))
const POLL_MS = 10

// 지금 열린 구간이 모두 끝나기를 기다린다. 죽은 프로세스의 표시는 지운다. 진행 기록을 쓴 뒤 생긴 표시는 스스로 물러나므로 보지 않는다
export function waitForSections(gate: string, waitMs: number): string | null {
  let open = readdirSync(gate).filter((name) => /^\d+-\d+-/.test(name))
  const started = Date.now()
  for (;;) {
    open = open.filter((name) => {
      const [pid, origin] = name.split("-").map(Number)
      if (!existsSync(join(gate, name))) return false
      if (sameProcess(pid, origin)) return true
      rmSync(join(gate, name), { force: true })
      return false
    })
    if (open.length === 0) return null
    if (Date.now() - started >= waitMs) return `상태를 쓰는 명령이 ${waitMs / 1000}초 안에 끝나지 않았다(pid ${[...new Set(open.map((name) => name.split("-")[0]))].join(", ")})`
    Atomics.wait(pause, 0, 0, POLL_MS)
  }
}

function addKeepLines(at: Places): void {
  const file = join(at.root, ".keep")
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  const lines = new Set(text.split(/\r?\n/).map((line) => line.trim()))
  const missing = KEEP.filter((name) => !lines.has(name))
  if (missing.length > 0) step(".keep", () => put(at, file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`))
}

// 지금 배치에서 옮길 수 없는 이유
function notMovable(at: Places, to: Layout): string | null {
  const state = kindOf(at.state)
  const store = kindOf(at.store)
  if (state === "dir" && store !== null) return "state 와 store 가 함께 있다. 사람이 확인한다"
  if (to === "old") return store === "dir" ? null : "이미 옛 배치다"
  if (store !== null) return "이미 새 배치다"
  if (state === "dir") return null
  return state === null ? "옮길 상태가 없다" : `${at.state} 이 실제 폴더가 아니다`
}

// 상태를 옮기거나 되돌린다. 옮길 수 없으면 아무것도 바꾸지 않고 이유를 낸다. 되돌리기(to: "old")는 끝나면 자동 옮기기를 끈다
export function moveState(root: string, options: MoveOptions): MoveAnswer {
  const at = placesOf(root)
  const deferred = (reason: string): MoveAnswer => ({ kind: "deferred", reason })
  const done = withMover(at, (): MoveAnswer => {
    resume(at)
    const blocked = notMovable(at, options.to)
    if (blocked !== null) return deferred(blocked)
    const started = new Date()
    const stamp = started.toISOString().replace(/\D/g, "").slice(0, 14)
    const trash = join(options.trash, `orch-state-${basename(dirname(at.root))}-${stamp}-${randomUUID().slice(0, 8)}`)
    const record: MoveRecord = { version: 1, direction: options.to, started_at: started.toISOString(), reason: null, trash, late: [], diff: [] }
    const withdraw = (reason: string): MoveAnswer => {
      rmSync(at.move, { force: true })
      return deferred(reason)
    }
    try {
      writeRecord(at, record)
      const reason = waitForSections(at.gate, options.waitMs ?? 5_000) ?? options.recheck?.() ?? null
      if (reason !== null) return withdraw(reason)
      if (options.to === "new") addKeepLines(at)
      record.entries = options.to === "new" ? listOld(at, options.handedOver ?? []) : listNew(at)
      writeRecord(at, record)
      if (options.to === "new") step("옛 폴더", () => renameSync(at.state, at.stateMoving))
      else step("새 폴더", () => renameSync(at.store, at.storeMoving))
    } catch (error) {
      return withdraw(`옮기기를 시작하지 못했다: ${messageOf(error)}`)
    }
    return { kind: "done", result: carryOn(at, record) }
  })
  return done?.value ?? deferred("다른 프로세스가 상태를 옮기는 중이다")
}
