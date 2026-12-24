// 끝난 dispatch 의 세션을 다시 여는 일을 한 번에 하나만 하게 하는 잠금. `orch worker resume` 과 끝난 dispatch 에 보내는 후속 지시가 함께 쓴다.
// 끝난 dispatch 에 Orca send 를 보내면 Orca 는 같은 세션을 `--resume` 으로 연 새 터미널과 새 Task, dispatch 를 만든다.
// 이어 띄우기와 겹치면 한 대화가 터미널 둘에서 돈다(2026-12-24 fos-assistant 에서 상주 루프의 충돌 알림과 두 번 겹쳤다).
//
// 자리: <orch 루트>/state/resume/<dispatch>/lock. 내용은 { pid, origin, startedAt, terminal } 이고 요청 폴더 형식은 lib/launch/resume.ts 가 갖는다.
// origin 은 쥔 프로세스의 시작 시각(epoch ms), startedAt 은 잠금을 만든 시각이다. pid 를 다시 받은 다른 프로세스를 주인으로 보지 않는 데 쓴다.
// 옛 버전의 잠금에는 origin 이 없다. 그때는 startedAt 보다 늦게 시작한 프로세스를 다른 프로세스로 본다(lib/owner-lock.ts 의 holderAlive).
// 이미 있으면 그 pid 가 살아 있거나 그 terminal 이 열려 있을 때 거부한다. 둘 다 아니면 옛 폴더를 비우고 새로 잡는다.
// 낡은 잠금의 회수는 reclaim 파일을 잡은 실행 하나만 하고, 잡은 뒤 잠금을 다시 읽어 판정한다.
// 지우기 직전에는 판정한 그 잠금인지 다시 본다. 판정하는 사이 앞 실행이 놓고 다른 실행이 새로 잡았을 수 있다. 그 실행은 reclaim 을 보지 않는다.
// 두 실행이 같은 낡은 잠금을 읽고 차례로 지우면 뒤 실행이 앞 실행의 새 잠금까지 지워 같은 세션을 둘이 띄운다(PR #359 리뷰).
// 잠금은 내용을 다 쓴 임시 파일을 link 로 옮겨 만들고 rename 으로만 바꾼다. 내용이 빈 잠금이 보이면 다른 실행이 죽은 잠금으로 보고 함께 잡는다.
// 옛 버전은 빈 파일을 만든 뒤 내용을 쓴다. 방금 만든 읽지 못할 잠금은 쓰는 중으로 보고 거부한다.
// lib/owner-lock.ts 를 쓰지 않는 까닭: 그 회수는 묘비가 남아 있어야 안전한데, 이어 띄우기는 끝나면 요청 폴더를 묘비째 지운다.
//
// 내보내는 것:
//     takeResumeLock     요청 폴더의 잠금을 잡는다. 잡으면 null, 아니면 이유와 다음 명령이다
//     setLockTerminal    이 실행이 연 터미널을 적는다. 이 실행이 끝나도 그 터미널이 열려 있는 동안 잠금이 남는다
//     dropResumeLock     이 프로세스가 쥔 잠금을 놓는다. 요청 파일을 함께 지울 때도 잠금은 마지막에 지운다
//     resumeRunning      그 dispatch 를 이어 띄우거나 후속 지시를 보내는 실행이 지금 살아 있는가
//     holdFollowUp       후속 지시를 보내는 동안 resume 과 relaunch 를 막는다. 다른 실행이 잡고 있으면 이유다

import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { objectOr } from "../../core/json.ts"
import { holderAlive } from "../owner-lock.ts"
import { shQuote } from "../py.ts"
import { stateFile, writeState } from "../state-layout.ts"
import { terminalRows } from "../worker/sessions.ts"
import { lockRelaunch, unlockRelaunch } from "./relaunch-hold.ts"
import { LOCK } from "./resume.ts"

type Json = Record<string, unknown>
export type LockRefusal = { reason: string; next: string; code: number }

const RECLAIM = "reclaim"
// 옛 버전이 잠금을 만들고 내용을 쓰기 전일 수 있는 시간
const FRESH_MS = 2_000

const text = (value: unknown): string => (typeof value === "string" ? value : "")
const heldAlive = (lock: Json): boolean => typeof lock.pid === "number" && holderAlive(lock.pid, Date.parse(text(lock.startedAt)), typeof lock.origin === "number" ? lock.origin : undefined)

export function openHandles(): Set<string> {
  return new Set(
    terminalRows()
      .filter((t) => t.connected !== false && t.status !== "exited")
      .map((t) => text(t.handle))
      .filter(Boolean),
  )
}

function tryLock(dir: string, name: string): boolean {
  const code = (error: unknown) => (error as NodeJS.ErrnoException).code
  for (;;) {
    const fresh = join(dir, `${name}.new-${randomUUID()}`)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(fresh, JSON.stringify({ pid: process.pid, origin: Math.round(performance.timeOrigin), startedAt: new Date().toISOString(), terminal: null }))
      linkSync(fresh, join(dir, name))
      return true
    } catch (error) {
      if (code(error) === "EEXIST") return false
      // 앞 실행이 놓으면서 폴더를 지웠거나 회수가 임시 파일을 치웠다
      if (code(error) !== "ENOENT") throw error
    } finally {
      rmSync(fresh, { force: true })
    }
  }
}

function parsed(raw: string): Json {
  try {
    return objectOr(JSON.parse(raw))
  } catch {
    // 깨진 파일은 pid 와 터미널이 없는 것으로 본다
    return {}
  }
}

function readJson(file: string): Json {
  try {
    return parsed(readFileSync(file, "utf8"))
  } catch {
    return {}
  }
}

// 잠금 파일 하나를 알아볼 값과 내용. 시각을 보고 읽는 사이에 없어진 것도 없는 것이다
type Seen = { ino: number; mtimeMs: number; raw: string }

function lockSeen(file: string): Seen | null {
  const made = statSync(file, { throwIfNoEntry: false })
  if (!made) return null
  let raw = ""
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    // 읽지 못하는 잠금은 내용이 깨진 것으로 본다
  }
  return { ino: made.ino, mtimeMs: made.mtimeMs, raw }
}

export function takeResumeLock(dir: string): LockRefusal | null {
  const file = join(dir, LOCK)
  if (tryLock(dir, LOCK)) return null
  const guard = join(dir, RECLAIM)
  if (!tryLock(dir, RECLAIM)) {
    const other = readJson(guard)
    return heldAlive(other)
      ? { reason: "다른 실행이 낡은 잠금을 정리하고 있다", next: "그 실행이 끝난 뒤 같은 명령", code: 3 }
      : { reason: `낡은 잠금을 정리하던 실행이 끝나지 않고 사라졌다(${guard})`, next: `앞 실행의 터미널이 남지 않았는지 확인하고 rm ${shQuote(guard)} 뒤 같은 명령`, code: 3 }
  }
  try {
    // 회수 권한을 잡은 뒤의 잠금이 판정 대상이다. 그사이 다른 실행이 새로 잡았을 수 있다
    const lost: LockRefusal = { reason: "다른 실행이 먼저 잠금을 잡았다", next: "그 실행이 끝난 뒤 같은 명령", code: 3 }
    const made = lockSeen(file)
    // 그사이 앞 실행이 놓았다. 폴더를 비우면 새로 잡은 실행의 잠금까지 지운다
    if (!made) return tryLock(dir, LOCK) ? null : lost
    const held = parsed(made.raw)
    if (held.pid === undefined && Date.now() - made.mtimeMs < FRESH_MS) return { ...lost, reason: "다른 실행이 방금 잠금을 만들고 있다" }
    const terminal = text(held.terminal)
    let open: Set<string>
    try {
      open = openHandles()
    } catch (error) {
      return { reason: `터미널 목록을 읽지 못했다: ${(error as Error).message}`, next: "orca 상태를 확인한 뒤 같은 명령", code: 1 }
    }
    if (heldAlive(held) || (terminal && open.has(terminal))) {
      return {
        reason: `앞 실행이 진행 중이거나 결과 터미널 ${terminal || "-"} 이 열려 있다`,
        next: terminal ? `orca terminal read --terminal ${shQuote(terminal)} --screen 로 확인하고, 에이전트가 붙어 있으면 그 터미널로 잇는다` : "앞 실행이 끝날 때까지 기다린 뒤 같은 명령",
        code: 3,
      }
    }
    const now = lockSeen(file)
    if (!now) return tryLock(dir, LOCK) ? null : lost
    if (now.ino !== made.ino || now.mtimeMs !== made.mtimeMs || now.raw !== made.raw) return lost
    // 잠금을 마지막에 지운다. 먼저 지우면 새로 잡은 실행이 쓴 요청 파일까지 지울 수 있다
    for (const name of readdirSync(dir)) if (name !== RECLAIM && name !== LOCK) rmSync(join(dir, name), { recursive: true, force: true })
    rmSync(file, { force: true })
    return tryLock(dir, LOCK) ? null : lost
  } finally {
    rmSync(guard, { force: true })
  }
}

export function setLockTerminal(dir: string, terminal: string): void {
  const file = join(dir, LOCK)
  const held = objectOr(JSON.parse(readFileSync(file, "utf8")))
  writeFileAtomic(file, JSON.stringify({ ...held, terminal }))
}

export function dropResumeLock(dir: string, clear = false): void {
  const file = join(dir, LOCK)
  if (readJson(file).pid !== process.pid) return
  if (clear) for (const name of readdirSync(dir)) if (name !== LOCK && !name.startsWith(RECLAIM)) rmSync(join(dir, name), { recursive: true, force: true })
  rmSync(file, { force: true })
  try {
    rmdirSync(dir)
  } catch {
    // 다른 파일이 남았으면 폴더를 둔다
  }
}

export function resumeRunning(repo: string, dispatch: string): boolean {
  return stateFile(repo, "resume", dispatch).read((dir) => heldAlive(readJson(join(dir, LOCK))))
}

export function holdFollowUp(repo: string, dispatch: string): { ok: true; release: () => void } | { ok: false; reason: string; next: string } {
  const relaunching = lockRelaunch(repo, dispatch)
  if (relaunching !== null) return { ok: false, reason: `다른 실행(pid ${relaunching})이 ${dispatch} 를 다시 띄우고 있다`, next: "그 실행이 끝난 뒤 같은 명령" }
  let refused: LockRefusal | null
  try {
    refused = writeState(repo, (state) => takeResumeLock(state.at("resume", dispatch)))
  } catch (error) {
    unlockRelaunch(repo, dispatch)
    throw error
  }
  if (refused) {
    unlockRelaunch(repo, dispatch)
    return { ok: false, reason: `${dispatch} 를 이어 띄우는 잠금이 남아 있다: ${refused.reason}`, next: refused.next }
  }
  return {
    ok: true,
    release: () => {
      stateFile(repo, "resume", dispatch).release((dir) => dropResumeLock(dir))
      unlockRelaunch(repo, dispatch)
    },
  }
}
