// `orch worker relaunch` 가 다시 띄우는 동안 그 워크트리를 정리에서 지키는 표시.
//
// 다시 띄우기는 옛 dispatch 를 abandon 한 뒤 새 dispatch 를 띄운다. 그 사이에는 그 경로의 dispatch 가 모두 끝난 상태라,
// cleanup 의 「PR 없이 끝난 워크트리」(cleanup/steps/worktrees.ts)가 워크트리와 지시서를 지울 수 있다(2026-11-19 실측).
// 새 dispatch 가 뜨면 살아 있는 dispatch 가 워크트리를 지키므로 표시를 지운다. 띄우지 못하면 표시를 남겨 다시 부를 때까지 지킨다.
//
// 위치: <orch 루트>/state/relaunch-hold/<옛 dispatch>.json. 형식은 relaunch-hold.schema.ts 가 정의한다.
// 표시는 HOLD_MS(24시간) 동안만 듣는다. 다시 띄우기를 포기하고 잊어도 정리가 영영 막히지 않게 하려는 것이다.
//
// 내보내는 것:
//     holdRelaunch     표시를 쓴다. 실패하면 던진다
//     releaseRelaunch  표시를 지운다. 없어도 통과한다
//     releaseRelaunchesAt  그 워크트리를 지키는 표시를 모두 지운다. 새 worker 가 떴을 때 쓴다. 실패한 다시 띄우기를 새 dispatch 로 이어 띄우면 옛 dispatch 의 표시도 남아 있다
//     relaunchHoldAt   그 워크트리를 지키는 아직 유효한 표시. 없으면 null
//     holdUnreadable   표시 파일은 있는데 읽지 못하면 true. HOLD_MS 가 지난 파일은 듣지 않는 표시라 세지 않는다
//     lockRelaunch     dispatch 하나에 relaunch 실행 하나만 돌게 하는 잠금(<orch 루트>/state/relaunch-lock/<dispatch>.lock).
//                      잡으면 null, 다른 실행이 살아 있으면 그 pid 다. 잡기와 pid 가 죽은 잠금의 회수는 lib/owner-lock.ts 의 rename 규칙을 쓴다.
//                      여러 실행이 같은 죽은 잠금을 함께 읽어도 하나만 회수하고, 늦은 실행은 새 주인의 잠금을 지우지 않는다.
//                      잠금의 형식은 relaunch-lock.schema.ts 가 정의한다
//     unlockRelaunch   잠금을 놓는다. 이 프로세스가 잡은 잠금일 때만 놓는다

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { namesIn, realPath, textOf } from "../fs.ts"
import { holderAlive, LEFTOVER, LEFTOVER_MS, modifiedAt, peek, reclaimDead, release, tryTake } from "../owner-lock.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseRelaunchHold, type RelaunchHold } from "./relaunch-hold.schema.ts"
import { livePathOr } from "../folder-paths.ts"

const DIR = "relaunch-hold"
export const HOLD_MS = 24 * 60 * 60 * 1000

function fileOf(repo: string, dispatch: string): StateFile | null {
  // dispatch id 가 경로 조각이 되므로 한 단계 이름일 때만 쓴다(lib/launch/launched.ts 와 같은 규칙)
  if (!/^[\w.-]+$/.test(dispatch) || dispatch.startsWith(".")) return null
  return stateFile(repo, DIR, `${dispatch}.json`)
}

export function holdRelaunch(repo: string, hold: Omit<RelaunchHold, "at">, now = new Date()): void {
  const file = fileOf(repo, hold.dispatch)
  if (!file) throw new Error(`dispatch id 를 파일 이름으로 쓸 수 없다: ${hold.dispatch}`)
  file.write((path) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileAtomic(path, `${JSON.stringify({ ...hold, worktree: realPath(hold.worktree), at: now.toISOString() })}\n`)
  })
}

export function releaseRelaunch(repo: string, dispatch: string): void {
  const file = fileOf(repo, dispatch)
  file?.read((path) => rmSync(path, { force: true }))
}

export function releaseRelaunchesAt(repo: string, worktree: string): void {
  for (let hold = relaunchHoldAt(repo, worktree); hold; hold = relaunchHoldAt(repo, worktree)) {
    const file = fileOf(repo, hold.dispatch)
    if (!file || !file.read(existsSync)) return
    file.read((path) => rmSync(path))
  }
}

export function holdUnreadable(repo: string, dispatch: string, now = Date.now()): boolean {
  const file = fileOf(repo, dispatch)
  if (!file) return false
  const stat = file.read((path) => statSync(path, { throwIfNoEntry: false }))
  if (!stat || now - stat.mtimeMs > HOLD_MS) return false
  try {
    const hold = parseRelaunchHold(JSON.parse(textOf(file) ?? ""))
    return !hold || !Number.isFinite(Date.parse(hold.at))
  } catch {
    return file.read(existsSync)
  }
}

export function relaunchHoldAt(repo: string, worktree: string, now = Date.now()): RelaunchHold | null {
  const target = realPath(worktree)
  for (const name of namesIn(stateFile(repo, DIR)).sort()) {
    if (!name.endsWith(".json")) continue
    const text = textOf(stateFile(repo, DIR, name))
    if (text === null) continue
    let hold: RelaunchHold | null
    try {
      hold = parseRelaunchHold(JSON.parse(text))
    } catch {
      continue
    }
    if (!hold) continue
    const at = Date.parse(hold.at)
    if (!Number.isFinite(at) || now - at > HOLD_MS) continue
    if (hold.worktree !== target && hold.worktree !== worktree) continue
    return { ...hold, spec: livePathOr(hold.spec) }
  }
  return null
}

const LOCK_DIR = "relaunch-lock"

function lockFile(repo: string, dispatch: string): StateFile {
  if (!/^[\w.-]+$/.test(dispatch) || dispatch.startsWith(".")) throw new Error(`dispatch id 를 파일 이름으로 쓸 수 없다: ${dispatch}`)
  return stateFile(repo, LOCK_DIR, `${dispatch}.lock`)
}

// 이 프로세스가 잡은 잠금의 owner. 놓을 때 내 것인지 본다
const held = new Map<string, string>()
const heldKey = (repo: string, dispatch: string): string => `${realPath(repo)}\0${dispatch}`

// 옛 버전이 만든 잠금 파일의 pid. 폴더이거나 없으면 null
function oldHolder(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

// 회수한 잠금의 묘비와 놓다 만 폴더를 한 시간 뒤에 지운다. 묘비는 늦은 실행의 회수를 막으므로 바로 지우지 않는다
function sweep(file: string): void {
  const [dir, name] = [dirname(file), basename(file)]
  for (const entry of readdirSync(dir)) {
    if (!entry.startsWith(name) || !LEFTOVER.test(entry.slice(name.length))) continue
    const path = join(dir, entry)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (stat && Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) > LEFTOVER_MS) rmSync(path, { recursive: true, force: true })
  }
}

export function lockRelaunch(repo: string, dispatch: string): number | null {
  const token = `${process.pid} ${randomUUID()}`
  return lockFile(repo, dispatch).write((file) => {
    mkdirSync(dirname(file), { recursive: true })
    for (;;) {
      if (tryTake(file, token)) {
        held.set(heldKey(repo, dispatch), token)
        sweep(file)
        return null
      }
      const seen = peek(file)
      if (seen === null) continue
      const pid = Number(/^(\d+) \S+$/.exec(seen.owner.trim())?.[1] ?? oldHolder(file))
      // 잠금을 만든 뒤에 시작한 프로세스는 같은 pid 를 다시 받은 다른 프로세스다
      if (holderAlive(pid, modifiedAt(file))) return pid
      reclaimDead(file, seen)
    }
  })
}

export function unlockRelaunch(repo: string, dispatch: string): void {
  const key = heldKey(repo, dispatch)
  const token = held.get(key)
  if (!token) return
  held.delete(key)
  lockFile(repo, dispatch).release((file) => release(file, token, token.split(" ")[1]))
}
