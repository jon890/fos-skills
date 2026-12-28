// 저장소와 홈이 쓰는 작업 폴더를 정한다. 설계: docs/features/orch/foreman-folder/design.md 「폴더 판단」.
//
// folderState 는 표의 줄을 그대로 낸다. 기다리지도 던지지도 않아, 지워도 되는지 보는 정리와 상태 구간이 쓴다.
// workFolder 는 쓸 이름을 낸다. 옮기는 중이면 한도까지 기다리고, 정할 수 없으면 두 경로와 이유를 담은 StateUnavailable 을 던진다.
//   빈 기록으로 읽으면 살아 있는 worker 를 끝난 것으로 보거나 두 번째 기록을 만들기 때문이다.
// main 은 주 checkout 이나 홈이다. 워크트리는 worktreeFolder 를 쓴다. 부를 때마다 다시 정하므로 결과를 변수나 모듈에 기억하지 않는다.
//
// 비용: 새 폴더가 없는 저장소는 파일 확인 세 번이고 git 을 띄우지 않는다. git 은 두 폴더가 함께 있을 때 추적 파일을 가리려고만 부른다.
// 옮기기와 되돌리기는 lib/layout/folder-move.ts 가 한다. 여기서는 옮기던 프로세스가 죽은 이동을 만났을 때 이어서 끝내기만 부른다.

import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { git, mainCheckout } from "./git.ts"
import { FOLDER_LAST, FOLDER_MARK, FOLDER_RECORD, isWorkFolderName, NEW_FOLDER, OLD_FOLDER, otherFolderName, type WorkFolderName } from "./work-folder.ts"

// 옮긴 저장소의 .orch 자리에 두는 표지 파일의 글. 옛 버전이 그 자리에 폴더를 다시 만들지 못하게 막는다
export const FOLDER_MARKER_TEXT = `orch 작업 폴더를 ${NEW_FOLDER} 으로 옮겼다. 이 파일은 옛 버전이 ${OLD_FOLDER} 폴더를 다시 만들지 못하게 막는다. 지우지 않는다.\n`

// 추적하지 않으면 도구의 자료로 보는 이름. 보드, 상태, 대기 목록이다
const TOOL_DATA = ["board.json", "state", "store", "state.moving", "store.moving", join("queue", "launch-wait.json")]

export type FolderState = { kind: "use"; name: WorkFolderName } | { kind: "moving"; record: string } | { kind: "blocked"; reason: string }

export class StateUnavailable extends Error {}

// 읽지 못한 것을 「없음」 으로 바꾸는 catch 의 첫 줄에 둔다. 폴더를 정하지 못한 저장소를 비었다고 보고 쓰거나 띄우지 않게 한다
export function rethrowUnavailable(error: unknown): void {
  if (error instanceof StateUnavailable) throw error
}

// 아무도 잡지 않은 StateUnavailable 은 호출 위치 대신 그 글만 낸다. 이미 처리하는 쪽(테스트 실행기)이 있으면 맡긴다
export function unavailable(message: string): StateUnavailable {
  if (process.listenerCount("uncaughtException") === 0) {
    process.on("uncaughtException", (error) => {
      if (error instanceof StateUnavailable) process.stdout.write(`${error.message}\n`)
      else process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
      process.exit(1)
    })
  }
  return new StateUnavailable(message)
}

let defaultWaitMs = 30_000

// 제한 시간이 짧은 훅이 시작할 때 한 번 부른다
export function limitStateWait(ms = 2_000): void {
  defaultWaitMs = ms
}

export const stateWaitMs = (): number => defaultWaitMs

const pauseCell = new Int32Array(new SharedArrayBuffer(4))

export function waitBriefly(): void {
  Atomics.wait(pauseCell, 0, 0, 20)
}

// 이 프로세스가 저장소마다 이동을 기다린 시간(ms). 멈춘 이동을 부르는 곳마다 다시 기다리지 않고 앞의 답을 쓴다.
// 이동이 풀린 것을 보면 지운다. 보지 못한 사이 다음 이동이 시작됐으면 진행 기록이 달라 처음부터 기다린다
const waited = new Map<string, { ms: number; record: string }>()

function recordStamp(main: string): string {
  const state = folderState(main)
  const stat = state.kind === "moving" ? statSync(state.record, { throwIfNoEntry: false }) : undefined
  return stat ? `${stat.ino} ${stat.mtimeMs}` : ""
}

// 옮기던 프로세스가 죽었으면 이어서 끝내거나 물러나게 하고 true 다(lib/layout/folder-move.ts 의 finishDead).
// 그 모듈은 멈춘 이동을 만났을 때만 읽는다. 이 파일은 Bash 훅마다 읽혀, 위에서 import 하면 모든 명령의 시작이 느려진다
function finishDead(main: string): boolean {
  const { createRequire } = process.getBuiltinModule("node:module")
  const move = createRequire(import.meta.url)("./layout/folder-move.ts") as typeof import("./layout/folder-move.ts")
  return move.finishDead(main)
}

// 이동을 잠깐 기다린다. 이 프로세스가 이미 한도만큼 기다렸으면 기다리지 않고 false 다
export function waitForMove(main: string, waitMs: number): boolean {
  if (finishDead(main)) return true
  const record = recordStamp(main)
  const before = waited.get(main)
  const spent = before?.record === record ? before.ms : 0
  if (spent >= waitMs) return false
  const started = Date.now()
  waitBriefly()
  waited.set(main, { ms: spent + Math.max(1, Date.now() - started), record })
  return true
}

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code

function kindOf(path: string): "dir" | "file" | null {
  let stat
  try {
    stat = statSync(path, { throwIfNoEntry: false })
  } catch (error) {
    if (codeOf(error) === "ENOTDIR") return null
    throw error
  }
  return stat ? (stat.isDirectory() ? "dir" : "file") : null
}

const exists = (path: string): boolean => kindOf(path) !== null

// ---- 추적 파일 ----

const indexMemo = new Map<string, { stamp: string; files: ReadonlySet<string> }>()

// 두 작업 폴더에서 git 이 추적하는 파일(주 checkout 기준 경로). git 밖의 폴더면 비었고, 저장소인데 읽지 못했으면 그 이유다.
// 색인 파일이 그대로면 앞 답을 쓴다. 옛 브랜치를 꺼낸 저장소에서 구간마다 git 을 띄우지 않게 하려는 것이다
function listTracked(main: string): ReadonlySet<string> | { problem: string } {
  const index = statSync(join(main, ".git", "index"), { throwIfNoEntry: false, bigint: true })
  const stamp = index ? `${index.ino} ${index.size} ${index.mtimeNs}` : null
  const memo = indexMemo.get(main)
  if (memo && memo.stamp === stamp) return memo.files
  const listed = git(main, ["ls-files", "-z", "--", OLD_FOLDER, NEW_FOLDER])
  if (listed.code !== 0) {
    indexMemo.delete(main)
    return exists(join(main, ".git")) ? { problem: `git 의 추적 목록을 읽지 못했다(${listed.stderr.trim().split("\n")[0] || `종료 코드 ${listed.code}`})` } : new Set()
  }
  const files = new Set(listed.stdout.split("\0").filter(Boolean))
  if (stamp === null) indexMemo.delete(main)
  else indexMemo.set(main, { stamp, files })
  return files
}

// 폴더를 고르는 판단이 쓴다. 읽지 못하면 없는 것으로 본다. 그러면 추적하지 않는 자료로 보여 막는 쪽이 된다
function trackedFiles(main: string): ReadonlySet<string> {
  const listed = listTracked(main)
  return "problem" in listed ? new Set() : listed
}

// 추적 목록을 읽지 못한 이유. 옮기는 쪽은 빈 목록과 구분해야 한다. 추적 파일이 없는 것으로 보면 git 이 추적하는 자리를 벗어난다
export function trackedProblem(main: string): string | null {
  const listed = listTracked(main)
  return "problem" in listed ? listed.problem : null
}

// target 이 추적하지 않는 파일이거나 그런 파일을 하나라도 담은 폴더인지. 빈 폴더와 .DS_Store 는 세지 않는다
function hasUntracked(main: string, target: string, tracked: () => ReadonlySet<string>): boolean {
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat || basename(target) === ".DS_Store") return false
  if (stat.isDirectory()) return readdirSync(target).some((name) => hasUntracked(main, join(target, name), tracked))
  return !tracked().has(relative(main, target).split(sep).join("/"))
}

export const untrackedIn = (main: string, name: WorkFolderName, rel = ""): boolean => hasUntracked(main, join(main, name, rel), () => trackedFiles(main))

// 그 폴더에서 git 이 추적하는 파일의 폴더 기준 경로. 작업 트리에 없는 것도 든다. 목록을 읽지 못하면 던진다
export function trackedIn(main: string, name: WorkFolderName): string[] {
  const listed = listTracked(main)
  if ("problem" in listed) throw new Error(listed.problem)
  return [...listed].filter((file) => file.startsWith(`${name}/`)).map((file) => file.slice(name.length + 1))
}

// 도구의 자료(보드, 상태, 대기 목록)가 있는지. 추적 파일만 있는 폴더와 구분한다
export const hasToolData = (main: string, name: WorkFolderName): boolean => TOOL_DATA.some((rel) => untrackedIn(main, name, rel))

// ---- 판단 ----

export function folderState(main: string): FolderState {
  const old = join(main, OLD_FOLDER)
  const fresh = join(main, NEW_FOLDER)
  for (;;) {
    const oldKind = kindOf(old)
    if (oldKind === "dir" && exists(join(old, FOLDER_RECORD))) return { kind: "moving", record: join(old, FOLDER_RECORD) }
    const freshKind = kindOf(fresh)
    if (freshKind === "dir" && exists(join(fresh, FOLDER_RECORD))) return { kind: "moving", record: join(fresh, FOLDER_RECORD) }
    const moved = freshKind === "dir" && exists(join(fresh, FOLDER_MARK))
    // 되돌리는 이름 바꾸기가 두 확인 사이에 끝나면 둘 다 없는 것으로 보인다. 옛 자리를 한 번 더 본다
    if (oldKind === null && exists(old)) continue
    const blocked = (why: string): FolderState => ({ kind: "blocked", reason: `${old} 와 ${fresh} 가운데 어느 폴더를 쓸지 정할 수 없다. ${why}` })
    if (moved) {
      if (oldKind === "dir" && untrackedIn(main, OLD_FOLDER)) return blocked(`${NEW_FOLDER} 으로 옮긴 뒤 ${OLD_FOLDER} 폴더에 추적하지 않는 파일이 생겼다`)
      return { kind: "use", name: NEW_FOLDER }
    }
    if (freshKind === "dir" && hasToolData(main, NEW_FOLDER)) return blocked(`${NEW_FOLDER} 에 도구의 자료가 있는데 이동 표시(${FOLDER_MARK})가 없다`)
    if (oldKind === "file") return blocked(`${OLD_FOLDER} 가 폴더가 아니고 ${NEW_FOLDER} 에 이동 표시(${FOLDER_MARK})가 없다`)
    return { kind: "use", name: OLD_FOLDER }
  }
}

// 표지가 없으면 옛 버전이 옛 자리에 폴더를 만들 수 있다. 쓸 권한이 없으면 그대로 읽는다
function placeMarker(main: string): void {
  try {
    writeFileSync(join(main, OLD_FOLDER), FOLDER_MARKER_TEXT, { flag: "wx" })
  } catch (error) {
    if (!["EEXIST", "EACCES", "EPERM", "EROFS"].includes(codeOf(error) ?? "")) throw error
  }
}

// 이 프로세스가 사용 표시를 둔 폴더. 표시가 있는 동안에는 이름이 바뀌지 않아, 그 안의 코드가 이동을 기다리다 서로 멈추지 않게 한다
const held = new Map<string, WorkFolderName>()

export function withHeldFolder<T>(main: string, name: WorkFolderName, work: () => T): T {
  const before = held.get(main)
  held.set(main, name)
  try {
    return work()
  } finally {
    if (before === undefined) held.delete(main)
    else held.set(main, before)
  }
}

export const movingText = (record: string, waitMs: number): string =>
  `STATE-MOVING 작업 폴더의 이름을 바꾸는 중이다(${record}). ${waitMs / 1000}초를 기다리고 그만뒀다. 잠시 뒤 다시 부른다. 계속 나오면 옮기던 프로세스가 죽은 것이다. 옮기던 버전의 orch 로 다시 부르면 이어서 끝낸다`

export const blockedText = (reason: string): string => `STATE-FOLDER ${reason}. 읽거나 쓰지 않았고 두 자리를 그대로 뒀다. 어느 쪽이 맞는지 확인해 정리한 뒤 다시 부른다`

// 이 프로세스가 사용 표시를 둔 저장소인지
export const holdsFolder = (main: string): boolean => held.has(main)

// 지금 쓸 이름. 옮기는 중이면 null 이고, 정할 수 없으면 던진다
export function folderNow(main: string): WorkFolderName | null {
  const own = held.get(main)
  if (own !== undefined) return own
  const state = folderState(main)
  if (state.kind === "blocked") throw unavailable(blockedText(state.reason))
  if (state.kind === "moving") return null
  waited.delete(main)
  if (state.name === NEW_FOLDER && !exists(join(main, OLD_FOLDER))) placeMarker(main)
  return state.name
}

export function workFolder(main: string, waitMs = defaultWaitMs): WorkFolderName {
  for (;;) {
    const name = folderNow(main)
    if (name !== null) return name
    if (waitForMove(main, waitMs)) continue
    const state = folderState(main)
    if (state.kind === "moving") throw unavailable(movingText(state.record, waitMs))
  }
}

// 자동으로 지우면 안 되는 이유. 지워도 되면 null 이다. 기록을 읽지 못한 채 비었다고 보면 살아 있는 worker 의 것을 지운다
export function folderDoubt(repo: string): string | null {
  try {
    const state = folderState(mainCheckout(repo))
    if (state.kind === "use") return null
    return state.kind === "moving" ? `작업 폴더의 이름을 바꾸는 중이다(${state.record})` : state.reason
  } catch (error) {
    return `작업 폴더를 판단하지 못했다: ${(error as Error).message}`
  }
}

const skipped = new Map<string, string>()

// 여러 저장소를 훑는 코드가 다른 저장소 하나를 볼 때 쓴다. 그 저장소의 폴더를 정하지 못하면 기다리지 않고 undefined 를 낸다.
// 한 저장소가 막혔다고 나머지까지 멈추지 않게 하려는 것이다. 건너뛴 저장소와 이유는 한 줄로 알리고, 같은 이유는 한 프로세스에서 한 번만 낸다.
// 끝까지 찾지 못했을 때 「없다」 로 답하는 함수는 onSkip 으로 이유를 받아, 건너뛴 저장소가 있으면 모른다고 답한다
export function visitOther<T>(repo: string, work: () => T, onSkip?: (why: string) => void): T | undefined {
  let why = folderDoubt(repo)
  if (why === null) {
    try {
      const result = work()
      skipped.delete(repo)
      return result
    } catch (error) {
      if (!(error instanceof StateUnavailable)) throw error
      why = error.message
    }
  }
  if (skipped.get(repo) !== why) process.stderr.write(`REPO-SKIP ${repo} 를 보지 않고 건너뛴다. ${why}\n`)
  skipped.set(repo, why)
  onSkip?.(why)
  return undefined
}

// 옛 이름으로 되돌린 저장소인지. 새 이름을 가리키는 옛 설정(ORCH_DIR)을 옮기지 않은 채 새 이름을 쓰던 저장소와 구분한다
export function folderReverted(main: string): boolean {
  if (exists(join(main, NEW_FOLDER, FOLDER_MARK))) return false
  try {
    const last = JSON.parse(readFileSync(join(main, OLD_FOLDER, FOLDER_LAST), "utf8")) as { outcome?: unknown } | null
    return last?.outcome === "reverted"
  } catch {
    return false
  }
}

// 저장소의 작업 폴더를 적은 ORCH_DIR 이 이동과 되돌리기를 따라 움직이는 자리인지. 옮긴 적 없는 저장소의 .foreman 은 사용자가 정한 다른 위치다.
// orch 명령(lib/paths.ts 의 givenRoot)과 훅(hooks/lib/repo-config.ts)이 같은 설정을 읽게 함께 쓴다
export function followsMove(root: string): boolean {
  if (basename(root) === OLD_FOLDER) return true
  return basename(root) === NEW_FOLDER && (exists(join(root, FOLDER_MARK)) || folderReverted(dirname(root)))
}

// ---- 폴더 만들기 ----

// 새 저장소를 시작한다. 주 checkout 바로 아래의 작업 폴더는 이 함수만 만든다. 다른 곳이 만들면 옮기는 사이 옛 자리에 폴더가 다시 생긴다.
// 이미 있으면 만들지 않는다. 다시 판단하는 것은 부르는 쪽이 한다. mkdir -p 처럼 처음 만든 폴더를 낸다
export function startFolder(main: string): string | undefined {
  const state = folderState(main)
  if (state.kind !== "use" || exists(join(main, state.name))) return undefined
  const fresh = join(main, NEW_FOLDER)
  // 추적 파일만 있는 새 폴더는 추적 파일 PR 을 먼저 받은 저장소라 알리지 않는다
  if (exists(fresh) && (kindOf(fresh) === "file" || untrackedIn(main, NEW_FOLDER))) process.stderr.write(`orch: ${fresh} 를 다른 도구가 쓰고 있어 ${join(main, OLD_FOLDER)} 에 시작한다\n`)
  return mkdirSync(join(main, state.name), { recursive: true })
}

// ORCH_DIR 이 그 폴더를 직접 가리키는지
function givenByEnv(folder: string): boolean {
  const given = process.env.ORCH_DIR
  if (!given) return false
  const parent = dirname(folder)
  const path = resolve(parent, given === "~" || given.startsWith("~/") ? join(homedir(), given.slice(2)) : given)
  if (path === folder) return true
  try {
    return basename(path) === basename(folder) && realpathSync(dirname(path)) === realpathSync(parent)
  } catch {
    return false
  }
}

// mkdir -p 를 대신한다. 저장소의 작업 폴더 안이면 최상위는 startFolder 로만 만든다. 처음 만든 폴더를 낸다.
// 이름이 바뀌는 순간에 mkdir -p 로 만들면 옛 자리에 작업 폴더가 다시 생긴다. 그때는 ENOENT 로 끝난다
export function makeFolder(dir: string): string | undefined {
  const full = resolve(dir)
  const parts = full.split(sep)
  const at = parts.findIndex((part, i) => i > 0 && isWorkFolderName(part))
  const main = parts.slice(0, at).join(sep) || sep
  if (at < 0 || isWorktree(main)) return mkdirSync(full, { recursive: true })
  let current = join(main, parts[at])
  let first: string | undefined
  if (!exists(current)) {
    const state = folderState(main)
    // ORCH_DIR 이 새 이름을 직접 가리킨 저장소다. 옮긴 폴더가 아니다. ORCH_DIR 없이 온 새 이름은 되돌리기 전에 구한 경로라 만들지 않는다
    if (state.kind === "use" && state.name === OLD_FOLDER && parts[at] === NEW_FOLDER && givenByEnv(current) && !folderReverted(main)) return mkdirSync(full, { recursive: true })
    first = startFolder(main)
  }
  for (const part of parts.slice(at + 1)) {
    current = join(current, part)
    try {
      mkdirSync(current)
      first ??= current
    } catch (error) {
      if (codeOf(error) !== "EEXIST" || kindOf(current) !== "dir") throw error
    }
  }
  return first
}

// ---- 추적 파일과 워크트리의 자리 ----

// kindOf 와 같지만 링크를 따라가지 않는다. 링크는 file 이다
function linkKind(path: string): "dir" | "file" | null {
  let stat
  try {
    stat = lstatSync(path, { throwIfNoEntry: false })
  } catch (error) {
    if (codeOf(error) === "ENOTDIR") return null
    throw error
  }
  return stat ? (stat.isDirectory() ? "dir" : "file") : null
}

// 작업 폴더 안의 상위 폴더 가운데 git 이 추적하는 링크가 있는지. git 의 목록에는 링크만 있고 그 안의 파일은 없다
function inTrackedLink(main: string, under: string, tracked: ReadonlySet<string>): boolean {
  const parts = under.split("/")
  return parts.some((_, i) => {
    const parent = parts.slice(0, i).join("/")
    return i > 1 && tracked.has(parent) && linkKind(join(main, parent)) === "file"
  })
}

// 추적할 수 있는 파일(overlay.md, config.json, specs/spec-common.md, hooks/, bin/)의 지금 자리. 이름을 옮기는 PR 을 받은 때와 폴더를 옮긴 때가 달라
// 추적 파일만 다른 이름의 폴더에 있을 수 있다. 있는 쪽을 내고, 양쪽에 있으면 던진다. 폴더(hooks, bin)는 한쪽에만 있을 때만 그쪽이다.
// 추적하지 않는 파일도 드는 specs 는 폴더로 묻지 않고 spec-common.md 만 묻는다
export function trackedPath(main: string, rel: string, name: WorkFolderName = workFolder(main)): string {
  const here = join(main, name, rel)
  const there = join(main, otherFolderName(name), rel)
  // 링크는 가리키는 곳이 아니라 링크 자체로 본다. 끊긴 링크를 없는 것으로 보면 설정이 없다고 읽고 기본 보드에 쓴다. git 도 링크를 파일 하나로 추적한다
  const thereKind = linkKind(there)
  if (thereKind === null) return here
  const under = relative(main, there).split(sep).join("/")
  const tracked = trackedFiles(main)
  if (!inTrackedLink(main, under, tracked) && (thereKind === "file" ? !tracked.has(under) : ![...tracked].some((file) => file.startsWith(`${under}/`)))) return here
  if (linkKind(here) === null) return there
  if (kindOf(there) === "dir") return here
  throw unavailable(blockedText(`같은 파일이 ${here} 와 ${there} 에 함께 있다`))
}

// 주 checkout 의 .git 은 폴더이고 워크트리의 .git 은 파일이다
export const isWorktree = (top: string): boolean => kindOf(join(top, ".git")) === "file"

// 워크트리의 part(worker-specs, scratch)를 둔 작업 폴더 이름. 주 checkout 의 이름을 따르고, 다른 이름의 폴더에만 있으면 그쪽이다.
// 양쪽에 있으면 합치지 않고 주 checkout 의 이름을 쓴다. 워크트리의 폴더는 주 checkout 과 따로 옮겨진다
export function worktreeFolder(top: string, part: string): WorkFolderName {
  const name = workFolder(mainCheckout(top))
  const other = otherFolderName(name)
  return !exists(join(top, name, part)) && exists(join(top, other, part)) ? other : name
}

// 저장소가 이 도구를 쓰는지. 폴더를 정하지 못해도 쓰는 저장소다. 훅이 보호를 풀지 않게 하려는 것이다.
// 옮기지 않은 채 새 폴더만 있으면, 추적하는 설정이나 오버레이가 있을 때만 이 도구의 폴더로 본다
export function usesWorkFolder(main: string): boolean {
  if (kindOf(join(main, OLD_FOLDER)) === "dir") return true
  if (kindOf(join(main, NEW_FOLDER)) !== "dir") return false
  const state = folderState(main)
  if (state.kind !== "use" || state.name === NEW_FOLDER) return true
  return ["config.json", "overlay.md"].some((rel) => exists(join(main, NEW_FOLDER, rel)) && trackedFiles(main).has(`${NEW_FOLDER}/${rel}`))
}
