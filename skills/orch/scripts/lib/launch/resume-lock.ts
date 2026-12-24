// 끝난 dispatch 의 세션을 다시 여는 일을 한 번에 하나만 하게 하는 잠금. `orch worker resume` 과 끝난 dispatch 에 보내는 후속 지시가 함께 쓴다.
// 끝난 dispatch 에 Orca send 를 보내면 Orca 는 같은 세션을 `--resume` 으로 연 새 터미널과 새 Task, dispatch 를 만든다.
// 이어 띄우기와 겹치면 한 대화가 터미널 둘에서 돈다(2026-12-24 fos-assistant 에서 상주 루프의 충돌 알림과 두 번 겹쳤다).
//
// 자리: <orch 루트>/state/resume/<dispatch>/lock. 내용은 { pid, startedAt, terminal } 이고 요청 폴더 형식은 lib/launch/resume.ts 가 갖는다.
// 이미 있으면 그 pid 가 살아 있거나 그 terminal 이 열려 있을 때 거부한다. 둘 다 아니면 옛 폴더를 비우고 새로 잡는다.
// 낡은 잠금의 회수는 reclaim 파일(O_EXCL)을 잡은 실행 하나만 하고, 잡은 뒤 잠금을 다시 읽어 판정한다.
// 두 실행이 같은 낡은 잠금을 읽고 차례로 지우면 뒤 실행이 앞 실행의 새 잠금까지 지워 같은 세션을 둘이 띄운다(PR #359 리뷰).
//
// 내보내는 것:
//     takeResumeLock     요청 폴더의 잠금을 잡는다. 잡으면 null, 아니면 이유와 다음 명령이다
//     setLockTerminal    이 실행이 연 터미널을 적는다. 이 실행이 끝나도 그 터미널이 열려 있는 동안 잠금이 남는다
//     holdFollowUp       후속 지시를 보내는 동안 resume 과 relaunch 를 막는다. 다른 실행이 잡고 있으면 이유다

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { objectOr } from "../../core/json.ts"
import { alive } from "../process.ts"
import { shQuote } from "../py.ts"
import { stateFile, writeState } from "../state-layout.ts"
import { terminalRows } from "../worker/sessions.ts"
import { lockRelaunch, unlockRelaunch } from "./relaunch-hold.ts"
import { LOCK } from "./resume.ts"

type Json = Record<string, unknown>
export type LockRefusal = { reason: string; next: string; code: number }

const RECLAIM = "reclaim"

const text = (value: unknown): string => (typeof value === "string" ? value : "")
const pidAlive = (pid: unknown): boolean => typeof pid === "number" && alive(pid)

export function openHandles(): Set<string> {
  return new Set(
    terminalRows()
      .filter((t) => t.connected !== false && t.status !== "exited")
      .map((t) => text(t.handle))
      .filter(Boolean),
  )
}

function tryLock(file: string): boolean {
  try {
    const fd = openSync(file, "wx")
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), terminal: null }))
    closeSync(fd)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    return false
  }
}

function readJson(file: string): Json {
  try {
    return objectOr(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    // 쓰다 만 파일은 pid 와 터미널이 없는 것으로 본다
    return {}
  }
}

export function takeResumeLock(dir: string): LockRefusal | null {
  const file = join(dir, LOCK)
  mkdirSync(dir, { recursive: true })
  if (tryLock(file)) return null
  const guard = join(dir, RECLAIM)
  if (!tryLock(guard)) {
    const other = readJson(guard)
    return pidAlive(other.pid)
      ? { reason: "다른 실행이 낡은 잠금을 정리하고 있다", next: "그 실행이 끝난 뒤 같은 명령", code: 3 }
      : { reason: `낡은 잠금을 정리하던 실행이 끝나지 않고 사라졌다(${guard})`, next: `앞 실행의 터미널이 남지 않았는지 확인하고 rm ${shQuote(guard)} 뒤 같은 명령`, code: 3 }
  }
  try {
    // 회수 권한을 잡은 뒤의 잠금이 판정 대상이다. 그사이 다른 실행이 새로 잡았을 수 있다
    const held = readJson(file)
    const terminal = text(held.terminal)
    let open: Set<string>
    try {
      open = openHandles()
    } catch (error) {
      return { reason: `터미널 목록을 읽지 못했다: ${(error as Error).message}`, next: "orca 상태를 확인한 뒤 같은 명령", code: 1 }
    }
    if (pidAlive(held.pid) || (terminal && open.has(terminal))) {
      return {
        reason: `앞 실행이 진행 중이거나 결과 터미널 ${terminal || "-"} 이 열려 있다`,
        next: terminal ? `orca terminal read --terminal ${shQuote(terminal)} --screen 로 확인하고, 에이전트가 붙어 있으면 그 터미널로 잇는다` : "앞 실행이 끝날 때까지 기다린 뒤 같은 명령",
        code: 3,
      }
    }
    for (const name of readdirSync(dir)) if (name !== RECLAIM) rmSync(join(dir, name), { recursive: true, force: true })
    return tryLock(file) ? null : { reason: "잠금을 잡지 못했다", next: "같은 명령", code: 3 }
  } finally {
    rmSync(guard, { force: true })
  }
}

export function setLockTerminal(dir: string, terminal: string): void {
  const file = join(dir, LOCK)
  const held = objectOr(JSON.parse(readFileSync(file, "utf8")))
  writeFileSync(file, JSON.stringify({ ...held, terminal }))
}

function dropResumeLock(dir: string): void {
  const file = join(dir, LOCK)
  if (readJson(file).pid !== process.pid) return
  rmSync(file, { force: true })
  try {
    rmdirSync(dir)
  } catch {
    // 다른 파일이 남았으면 폴더를 둔다
  }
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
      stateFile(repo, "resume", dispatch).release(dropResumeLock)
      unlockRelaunch(repo, dispatch)
    },
  }
}
