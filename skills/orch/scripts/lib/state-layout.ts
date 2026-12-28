// orch 상태 파일의 자리를 한 곳에서 정한다. 다른 모듈은 상태 폴더의 경로를 만들지 않고 여기서 받는다.
// 설계: docs/features/orch/state-layout/design.md.
//
// 배치는 둘이다. orch 루트마다 따로 정하고, `.orch/state` 의 종류로 구분한다(layoutAt).
//   옛 배치  <orch 루트>/state/<이름>
//   새 배치  <orch 루트>/store/<폴더>/<이름>. 폴더는 아래 표가 정한다. state 자리에는 옮겼다고 적은 파일이 있다
// 옮기기와 되돌리기는 lib/state-move.ts 가 한다. 여기서는 죽은 옮기기를 만났을 때 이어 하기만 부른다.
//
// 상태 구간(readState, writeState):
//   경로는 콜백이 받는 at() 으로만 만든다. 파일을 읽고 고쳐 쓰는 한 묶음을 구간 하나에 넣는다. 경로를 밖으로 내보내면 오류다.
//   구간 사이에 배치가 바뀔 수 있어, 오래 도는 명령도 구간마다 다시 판단한다. 경로를 변수나 모듈에 기억하지 않는다.
//   구간 안에서는 네트워크를 부르거나 오래 쥐는 잠금을 기다리지 않는다. 그 잠금은 풀 때 구간을 새로 열어 경로를 다시 구한다.
//   콜백은 동기다. Promise 를 돌려주면 오류다.
//   readState 는 상태가 없으면 아무것도 만들지 않는다. at() 은 옛 배치의 없는 경로를 내므로 읽는 쪽은 "파일 없음" 으로 다룬다.
//   writeState 는 루트와 그 이름이 들 폴더를 만든다. 새로 만들었으면 git 이 루트를 무시하게 한다.
//   읽기 실패를 빈 값으로 바꾸는 try 는 구간 안에 둔다. 구간 밖에 두면 "옮기는 중" 이 "기록 없음" 으로 읽힌다.
//
// 옮기는 쪽과 겹치지 않는 방법:
//   구간은 store-gate/ 에 자기 표시를 만든 뒤 진행 기록 store-gate/move.json 을 본다. 있으면 표시를 지우고 기다린다.
//   옮기는 쪽은 진행 기록을 먼저 만들고 표시가 없어지기를 기다린다. 서로 자기 것을 만든 뒤 상대를 보므로 함께 진행하지 않는다.
//   표시의 이름은 state-section-mark.schema.ts 가 정의한다. 죽은 프로세스가 남긴 표시는 pid 와 시작 시각으로 구분한다.
//   한 프로세스에서 겹친 구간은 바깥 구간의 표시와 배치를 함께 쓴다.
//   작업 폴더의 이름(.orch, .foreman)도 바뀔 수 있다. 기다릴 때마다, 표시를 만든 직후, 표시를 만들지 못했을 때 lib/folder-place.ts 로 다시 정하고,
//     달라졌으면 만든 표시를 지우고 지금 자리에서 처음부터 한다. 표시 없이 읽었으면 읽은 뒤에도 보고, 달라졌으면 다시 읽는다.
//   옮기는 프로세스는 store-gate/mover.lock(lib/owner-lock.ts)을 쥔다. 진행 기록이 있는데 쥔 쪽이 죽었으면 이 구간이 이어서 끝내고 연다.
//   잠금은 StateFile 의 release 로 놓는다. 놓을 때 구간을 열지 못하면 기억해 두고, 이 프로세스가 그 루트의 다음 구간을 열 때 먼저 놓는다.
//     그대로 두면 살아 있는 자기 pid 가 잠금에 남아 아무도 회수하지 못하고, 끝난 일의 결과 대신 놓기 오류가 나간다.
//     한 번 한도까지 기다린 루트에서는 뒤의 놓기가 다시 기다리지 않는다. 오래 자는 명령은 releaseLeftLocks 로 자는 동안에도 놓는다.
//   폴더에 쓸 권한이 없는 읽기(읽기 전용 샌드박스)는 표시 없이 진행 기록만 보고 읽는다.
//
// 오류(StateUnavailable): 기다리는 한도(명령 30초, 훅 2초. limitStateWait)를 넘으면 STATE-MOVING, 배치를 알 수 없으면 STATE-LAYOUT 으로
//   시작하는 글이다. 아무도 잡지 않으면 그 글을 stdout 에 내고 1 로 끝난다.

import { randomUUID } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { blockedText, folderNow, folderState, movingText, startFolder, StateUnavailable, stateWaitMs, unavailable, waitBriefly, waitForMove, withHeldFolder } from "./folder-place.ts"
import { asStateFile, plainFile, type StateFile } from "./fs.ts"
import { mainCheckout } from "./git.ts"
import { peek } from "./owner-lock.ts"
import { ensureIgnored, givenRoot } from "./paths.ts"
import { folderOf, isWholeFolder, MARKER_TEXT, type Layout, type StateName } from "./state-folders.ts"
import { moverAlive, resumeMove } from "./state-move.ts"
import { isWorkFolderName, otherFolderName, type WorkFolderName } from "./work-folder.ts"

export { asStateFile, plainFile, type StateFile }
export { limitStateWait, StateUnavailable } from "./folder-place.ts"
export { folderOf, MARKER_TEXT, RETIRED_NAMES, STATE_FOLDERS, type Layout, type StateFolder, type StateName } from "./state-folders.ts"

const OLD_DIR = "state"
const NEW_DIR = "store"
const GATE = "store-gate"
// orch 루트 바로 아래에서 상태가 쓰는 이름. 오래된 폴더를 옮기는 정리(cleanup/handoff-cleanup.ts)가 건드리지 않는다
export const STATE_ROOT_NAMES: readonly string[] = [OLD_DIR, NEW_DIR, GATE, `${OLD_DIR}.moving`, `${NEW_DIR}.moving`]

// 문자열은 저장소다. dir 은 ORCH_DIR 대신 쓸 값이고 빈 문자열이면 기본 .orch 다. root 는 orch 루트를 바로 준다
export type StatePlace = string | { repo: string; dir?: string } | { root: string }

export type StateSection = {
  // 이름의 지금 경로. 이름은 위 표의 것이고, 폴더 안의 파일은 뒤에 붙인다
  at(name: StateName, ...rest: string[]): string
  // 상태 폴더가 이미 있는지
  exists: boolean
  layout: Layout
}

export type SectionOptions = { waitMs?: number }

// 루트를 정하는 근거. 기본 위치면 주 checkout 만 기억하고 폴더 이름은 쓸 때마다 다시 본다. ORCH_DIR 로 정한 위치는 이름이 바뀌지 않는다
// spelled 는 ORCH_DIR 이 기본 위치를 다른 글자로 적은 꼴이다. 이름이 같은 동안 그 글자를 쓴다
type Anchor = { main: string; spelled?: string } | { fixed: string }

function anchorOf(place: StatePlace): Anchor {
  if (typeof place === "object" && "root" in place) {
    // 저장소의 작업 폴더를 바로 준 꼴이다. 받은 뒤에 이름이 바뀌었을 수 있다
    return isWorkFolderName(basename(place.root)) ? { main: dirname(place.root) } : { fixed: place.root }
  }
  const [repo, dir] = typeof place === "string" ? [place, undefined] : [place.repo, place.dir]
  const main = mainCheckout(repo)
  const given = givenRoot(main, dir ?? process.env.ORCH_DIR)
  if (given === null) return { main }
  return given.moves ? { main, spelled: given.root } : { fixed: given.root }
}

// 같은 루트를 가리키는 두 꼴이 구간 하나를 함께 쓰게 하는 열쇠
const anchorKey = (anchor: Anchor): string => ("main" in anchor ? anchor.main : isWorkFolderName(basename(anchor.fixed)) ? dirname(anchor.fixed) : anchor.fixed)

// 지금 루트. 폴더 이름을 바꾸는 중이면 null 이다
function rootNow(anchor: Anchor): string | null {
  if ("fixed" in anchor) return anchor.fixed
  const name = folderNow(anchor.main)
  if (name === null) return null
  return anchor.spelled !== undefined && basename(anchor.spelled) === name ? anchor.spelled : join(anchor.main, name)
}

function repoGone(place: StatePlace, root: string): boolean {
  const repo = typeof place === "string" ? place : "repo" in place ? place.repo : null
  return repo !== null && root.startsWith(resolve(repo) + sep) && !existsSync(repo)
}

// 저장소를 주 checkout 의 실경로로 바꾼 자리. 루트가 그 아래라, 링크나 워크트리나 하위 폴더를 그대로 두면 저장소가 사라진 뒤 repoGone 이 알아보지 못한다
function mainPlace(place: StatePlace): StatePlace {
  if (typeof place === "string") return mainCheckout(place)
  return "repo" in place ? { ...place, repo: mainCheckout(place.repo) } : place
}

function ignoreRoot(place: StatePlace): void {
  if (typeof place === "string") ensureIgnored(place)
  else if ("repo" in place) ensureIgnored(place.repo, place.dir)
}

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code
const denied = (error: unknown): boolean => ["EACCES", "EPERM", "EROFS"].includes(codeOf(error) ?? "")

function kindOf(path: string): "dir" | "file" | null {
  const stat = statSync(path, { throwIfNoEntry: false })
  return stat ? (stat.isDirectory() ? "dir" : "file") : null
}

// 루트의 배치. 진행 기록은 부르는 쪽이 먼저 본다. 표지 파일이 없는 새 배치면 다시 만든다
function layoutAt(root: string): Layout {
  for (const name of [`${OLD_DIR}.moving`, `${NEW_DIR}.moving`]) {
    if (existsSync(join(root, name))) {
      throw unavailable(`STATE-LAYOUT ${join(root, name)} 이 남아 있는데 옮기기 진행 기록이 없다. 상태를 읽거나 쓰지 않았다. 이 폴더와 옆의 state, store 를 사람이 확인한다`)
    }
  }
  const old = kindOf(join(root, OLD_DIR))
  const fresh = kindOf(join(root, NEW_DIR))
  if (fresh === null && old !== "file") return "old"
  if (fresh === "dir" && old === "file") return "new"
  if (fresh === "dir" && old === null) {
    try {
      writeFileSync(join(root, OLD_DIR), MARKER_TEXT, { flag: "wx" })
    } catch (error) {
      if (codeOf(error) !== "EEXIST" && !denied(error)) throw error
    }
    return "new"
  }
  const word = (kind: "dir" | "file" | null) => (kind === null ? "없음" : kind === "dir" ? "폴더" : "파일")
  throw unavailable(`STATE-LAYOUT ${root} 의 상태 배치를 알 수 없다(state: ${word(old)}, store: ${word(fresh)}). 상태를 읽거나 쓰지 않았다. 두 자리를 사람이 확인한다`)
}

const markPrefix = `${process.pid}-${Math.round(performance.timeOrigin)}-${randomUUID().slice(0, 8)}`
let marks = 0

function createMark(gate: string): string {
  const mark = join(gate, `${markPrefix}-${marks++}`)
  closeSync(openSync(mark, "wx"))
  return mark
}

// 표시를 만든 직후 이름이 바뀌었으면 표시도 새 폴더로 함께 옮겨졌다. 그대로 두면 이 프로세스가 끝날 때까지 다음 이동이 기다린다
function leave(mark: string | null): void {
  if (mark === null) return
  const gate = dirname(mark)
  const root = dirname(gate)
  const roots = isWorkFolderName(basename(root)) ? [root, join(dirname(root), otherFolderName(basename(root) as WorkFolderName))] : [root]
  for (const at of roots) {
    try {
      unlinkSync(join(at, GATE, basename(mark)))
      return
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "")) throw error
    }
  }
}

// 루트를 정하고 표시를 만든다. 읽을 상태가 없거나, 쓸 권한이 없는 폴더를 읽을 때는 표시가 null 이다
function enter(anchor: Anchor, place: StatePlace, write: boolean, waitMs: number): { root: string; mark: string | null } {
  const started = Date.now()
  let orphan = 0
  const rest = (message: () => string): void => {
    if (Date.now() - started >= waitMs) throw unavailable(message())
    waitBriefly()
  }
  for (;;) {
    const root = rootNow(anchor)
    if (root === null) {
      if (!waitForMove(anchorKey(anchor), waitMs)) throw unavailable(folderMoving(anchor, waitMs))
      continue
    }
    const gate = join(root, GATE)
    const move = join(gate, "move.json")
    let mark: string | null = null
    try {
      mark = createMark(gate)
    } catch (error) {
      if (rootNow(anchor) !== root) continue
      // orch 루트 자리가 폴더가 아니면 읽을 상태가 없다
      if (!write && codeOf(error) === "ENOTDIR") return { root, mark: null }
      if (codeOf(error) === "ENOENT") {
        if (!write && !STATE_ROOT_NAMES.some((name) => existsSync(join(root, name)))) return { root, mark: null }
        // 저장소가 사라졌으면 그 안의 상태 폴더로 저장소를 다시 만들지 않는다
        if (repoGone(place, root)) throw error
        try {
          makeGate(anchor, root, gate)
        } catch (failed) {
          if (rootNow(anchor) !== root) continue
          if (write || !denied(failed)) throw failed
          return { root, mark: null }
        }
        ignoreRoot(place)
        continue
      }
      if (write || !denied(error)) throw error
    }
    // 표시를 만드는 사이 이름이 바뀌었거나 바꾸는 중이면 물러난다. 바꾸는 쪽은 이 표시를 기다린다
    let now: string | null
    try {
      now = rootNow(anchor)
    } catch (error) {
      leave(mark)
      throw error
    }
    if (now !== root) {
      leave(mark)
      continue
    }
    if (!existsSync(move)) return { root, mark }
    leave(mark)
    // 옮기는 쪽이 마치며 잠금을 놓는 순간과 겹칠 수 있어, 이어서 세 번 죽은 것으로 보일 때만 이어 한다
    orphan = moverAlive(peek(join(gate, "mover.lock"))?.owner ?? "") ? 0 : orphan + 1
    if (orphan > 2) {
      try {
        resumeMove(root)
      } catch (error) {
        const why = denied(error) ? "이 명령에는 상태 폴더에 쓸 권한이 없다. 샌드박스 밖에서 같은 명령을 부르면 이어서 옮긴다" : error instanceof Error ? error.message : String(error)
        throw unavailable(`STATE-MOVING ${root} 의 상태를 옮기던 프로세스가 끝나기 전에 죽었고, 이어서 끝내지 못했다. ${why}`)
      }
      orphan = 0
      continue
    }
    rest(() => `STATE-MOVING ${root} 의 상태를 옮기는 중이다. ${waitMs / 1000}초를 기다리고 그만뒀다. 잠시 뒤 다시 부른다`)
  }
}

function folderMoving(anchor: Anchor, waitMs: number): string {
  const state = folderState(anchorKey(anchor))
  return state.kind === "blocked" ? blockedText(state.reason) : movingText(state.kind === "moving" ? state.record : anchorKey(anchor), waitMs)
}

// 기본 위치의 최상위 폴더는 startFolder 만 만든다. 이름이 바뀌는 사이면 ENOENT 로 끝나 처음부터 다시 정한다
function makeGate(anchor: Anchor, root: string, gate: string): void {
  if ("fixed" in anchor) {
    mkdirSync(gate, { recursive: true })
    return
  }
  if (!existsSync(root)) startFolder(anchor.main)
  try {
    mkdirSync(gate)
  } catch (error) {
    if (codeOf(error) !== "EEXIST") throw error
  }
}

// 이름이 든 폴더의 경로. gh/ 는 폴더 이름이 곧 상태 이름이라 한 번만 쓴다
function baseOf(root: string, layout: Layout, name: string): string {
  if (layout === "old") return join(root, OLD_DIR)
  const folder = folderOf(name)
  if (folder === null) throw new Error(`상태 표에 없는 이름: ${name}`)
  return isWholeFolder(name) ? join(root, NEW_DIR) : join(root, NEW_DIR, folder)
}

// 이 프로세스에서 열린 구간의 루트와 배치. 표시를 만든 구간만 든다. 열쇠는 anchorKey 다
const openSections = new Map<string, { root: string; layout: Layout }>()

// 놓지 못한 잠금. 루트마다 다음 구간이 놓는다
const unreleased = new Map<string, { anchor: Anchor; works: Array<(state: StateSection) => void> }>()
// 놓으려다 한도까지 기다린 루트. 구간이 한 번 열리면 지운다
const waitedOut = new Set<string>()

function releaseLeft(key: string, state: StateSection): void {
  const left = unreleased.get(key)
  if (!left) return
  unreleased.delete(key)
  for (const release of left.works) {
    try {
      release(state)
    } catch {
      /* 이미 없거나 다른 쪽이 회수했다 */
    }
  }
}

function section<T>(place: StatePlace, write: boolean, work: (state: StateSection) => T, options: SectionOptions, anchor = anchorOf(place)): T {
  const key = anchorKey(anchor)
  const outer = openSections.get(key)
  if (outer) return inSection(place, write, work, anchor, outer.root, outer.layout)
  for (;;) {
    const { root, mark } = enter(anchor, place, write, options.waitMs ?? stateWaitMs())
    try {
      const layout = layoutAt(root)
      if (mark === null) {
        const result = inSection(place, write, work, anchor, root, layout)
        // 표시 없이 읽는 사이 이름이 바뀌었으면 빈 폴더를 읽었을 수 있다
        if (rootNow(anchor) === root) return result
        continue
      }
      openSections.set(key, { root, layout })
      const run = () => inSection(place, write, work, anchor, root, layout, true)
      return "main" in anchor ? withHeldFolder(anchor.main, basename(root) as WorkFolderName, run) : run()
    } finally {
      if (mark !== null) {
        openSections.delete(key)
        leave(mark)
      }
    }
  }
}

function inSection<T>(place: StatePlace, write: boolean, work: (state: StateSection) => T, anchor: Anchor, root: string, layout: Layout, marked = false): T {
  const given: string[] = []
  const state: StateSection = {
    at(name, ...rest) {
      if (folderOf(name) === null) throw new Error(`상태 표에 없는 이름: ${name}. lib/state-layout.ts 의 STATE_FOLDERS 에 더한다`)
      const base = baseOf(root, layout, name)
      if (write && mkdirSync(base, { recursive: true }) !== undefined) ignoreRoot(place)
      const path = join(base, name, ...rest)
      given.push(path)
      return path
    },
    get exists() {
      return kindOf(join(root, layout === "old" ? OLD_DIR : NEW_DIR)) === "dir"
    },
    layout,
  }
  if (marked) {
    waitedOut.delete(anchorKey(anchor))
    releaseLeft(anchorKey(anchor), state)
  }
  const result = work(state)
  if (result instanceof Promise) throw new Error("상태 구간의 콜백은 동기여야 한다")
  if (typeof result === "string" && given.some((path) => result === path || result.startsWith(path + sep))) {
    throw new Error("상태 경로를 구간 밖으로 내보냈다. 다른 프로세스에 넘길 때만 handOverStatePath 를 쓴다")
  }
  return result
}

// 옮기는 프로세스가 조건을 다시 볼 때 쓴다. 자기 진행 기록을 기다리지 않고 구간을 열게 한다
export function inMoverSection<T>(root: string, layout: Layout, work: () => T): T {
  const key = anchorKey(anchorOf({ root }))
  openSections.set(key, { root, layout })
  try {
    return work()
  } finally {
    openSections.delete(key)
  }
}

export function readState<T>(place: StatePlace, work: (state: StateSection) => T, options: SectionOptions = {}): T {
  return section(place, false, work, options)
}

export function writeState<T>(place: StatePlace, work: (state: StateSection) => T, options: SectionOptions = {}): T {
  return section(place, true, work, options)
}

// 놓지 못한 잠금이 있으면 기다리지 않고 한 번 놓아 본다. 아직 남았으면 true 다
export function releaseLeftLocks(): boolean {
  for (const [key, { anchor }] of unreleased) {
    try {
      section({ root: key }, false, () => {}, { waitMs: 0 }, anchor)
    } catch {
      /* 아직 옮기는 중이다. 다음에 다시 본다 */
    }
  }
  return unreleased.size > 0
}

const RELEASE_EVERY_MS = 30_000

// 오래 자는 명령의 대기. 놓지 못한 잠금이 있으면 자기 전과 30초마다 놓아 본다. 그대로 자면 다른 명령이 그 잠금을 끝까지 기다린다
export async function restReleasing(ms: number, sleep: (ms: number) => Promise<unknown>): Promise<void> {
  let left = ms
  while (releaseLeftLocks() && left > RELEASE_EVERY_MS) {
    await sleep(RELEASE_EVERY_MS)
    left -= RELEASE_EVERY_MS
  }
  await sleep(left)
}

function withSuffix(name: StateName, rest: string[], suffix: string): [StateName, ...string[]] {
  if (rest.length === 0) return [`${name}${suffix}` as StateName]
  return [name, ...rest.slice(0, -1), `${rest.at(-1)}${suffix}`]
}

// 상태 파일의 손잡이(lib/fs.ts 의 StateFile). 쓸 때마다 구간을 새로 열어 지금 경로를 받는다.
// 주 checkout 과 ORCH_DIR 은 만들 때 한 번만 구한다. 프로세스가 끝날 때 잠금을 놓는 코드는 git 을 부를 수 없다. 폴더 이름은 쓸 때마다 본다
export function stateFile(given: StatePlace, name: StateName, ...rest: string[]): StateFile {
  const place = mainPlace(given)
  return fileAt(place, anchorOf(place), name, rest)
}

function fileAt(place: StatePlace, anchor: Anchor, name: StateName, rest: string[]): StateFile {
  const key = anchorKey(anchor)
  return {
    read: (work) => section(place, false, (state) => work(state.at(name, ...rest)), {}, anchor),
    write: (work) => section(place, true, (state) => work(state.at(name, ...rest)), {}, anchor),
    release(work, options = {}) {
      try {
        section(place, false, (state) => work(state.at(name, ...rest)), waitedOut.has(key) ? { waitMs: 0 } : options, anchor)
      } catch (error) {
        if (!(error instanceof StateUnavailable)) throw error
        waitedOut.add(key)
        const left = unreleased.get(key)?.works ?? []
        unreleased.set(key, { anchor, works: [...left, (state) => work(state.at(name, ...rest))] })
      }
    },
    beside: (suffix) => {
      const [next, ...inner] = withSuffix(name, rest, suffix)
      return fileAt(place, anchor, next, inner)
    },
    // 로그와 오류 글에 보이는 용도다. 구간을 열지 못하면 이름만 내므로 파일 작업에 쓰지 않는다. 그때는 handOverStatePath 를 쓴다
    toString() {
      try {
        return section(place, false, (state) => [state.at(name, ...rest)], {}, anchor)[0]
      } catch {
        return [name, ...rest].join("/")
      }
    },
  }
}

// 다른 프로세스에 넘기거나 사람에게 보일 지금 경로. 구간이 끝나면 옮겨질 수 있어 이 경로를 기억해 두고 읽거나 쓰지 않는다.
// 써도 되는 파일은 lib/state-layout.spec.ts 의 HAND_OVER 목록이 정한다
export function handOverStatePath(place: StatePlace, name: StateName, ...rest: string[]): string {
  return readState(place, (state) => [state.at(name, ...rest)])[0]
}

// `state/<옛 이름>[/<안의 경로>]` 에서 state/ 를 뺀 것의 지금 경로(orch paths). 표에 없는 이름이면 null
export function resolveOldName(repo: string, name: string): string | null {
  const [first, ...rest] = name.split("/").filter(Boolean)
  if (first === undefined || folderOf(first) === null || rest.includes("..")) return null
  return handOverStatePath(repo, first as StateName, ...rest)
}
