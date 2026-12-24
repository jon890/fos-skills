// 파일 경로 판정의 한 벌이다. 실경로, 파일 여부, 하위 경로 판정을 orch 모듈이 같은 규칙으로 쓰게 한다.

import { randomBytes } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { claimFile, claimStale, LockTimeout, peekLock, replaceStale, withFileLock, type LockOptions } from "../../../../modules/file-lock.ts"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"

// 실경로. 없거나 읽지 못하면 절대경로로만 바꾼다.
// native 는 OS 의 realpath 다. 대소문자를 가리지 않는 macOS 디스크에서 폴더의 실제 이름을 준다. JS 판은 준 글자를 그대로 두어 lsof 의 경로와 어긋난다
export function real(target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    return resolve(target)
  }
}

// 없는 경로도 실경로로 바꾼다. 있는 앞부분까지 실경로로 풀고 나머지를 붙인다. native 를 쓰는 이유는 real 과 같다.
export function realPath(target: string): string {
  const full = resolve(target)
  try {
    return realpathSync.native(full)
  } catch {
    const parent = dirname(full)
    return parent === full ? full : join(realPath(parent), basename(full))
  }
}

// 따라간 끝이 보통 파일인지. 없거나 읽지 못하면 false.
export function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

// target 이 root 자신이거나 그 아래인지. 문자열로만 비교하므로 실경로 비교가 필요하면 부르는 쪽이 둘 다 바꿔 넘긴다.
// root 가 sep 로 끝나도(예: /) 한 번만 붙여 비교한다.
export function inside(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

// 같은 폴더에서 완성한 파일을 rename 한다. 실패하면 원본과 권한을 지키고 임시 파일만 치운다.
export function atomicWrite(target: string, text: string, rename: typeof renameSync = renameSync): void {
  const stat = lstatSync(target)
  if (!stat.isFile()) throw new Error(`일반 파일만 바꿀 수 있다 (${target})`)
  const mode = stat.mode & 0o7777
  // umask 가 지운 비트까지 되돌리려고 이름을 바꾸기 전에 chmod 한다
  writeFileAtomic(target, text, { mode, rename, beforeRename: (temporary) => chmodSync(temporary, mode) })
}

// 경로가 바뀔 수 있는 파일 하나의 손잡이. 경로 대신 넘기거나 쥐고 있어도 되고, 쓸 때마다 콜백으로 지금 경로를 받는다.
// 오래 쥐는 잠금과 파일을 인자로 받는 함수가 쓴다. 상태 파일의 손잡이는 lib/state-layout.ts 의 stateFile 이 만든다
export type StateFile = {
  read<T>(work: (path: string) => T): T
  write<T>(work: (path: string) => T): T
  // 쥔 잠금을 놓는다. 상태 구간을 열지 못하면 오류를 내지 않고, 이 프로세스가 다음 구간을 열 때 work 를 부른다(lib/state-layout.ts)
  release(work: (path: string) => void, options?: { waitMs?: number }): void
  // 이름 뒤에 suffix 를 붙인 옆 파일(`.lock`)의 손잡이
  beside(suffix: string): StateFile
  // 사람에게 보일 지금 경로. 읽지 못하면 이름만 낸다
  toString(): string
}

// 경로가 바뀌지 않는 파일(머신 폴더의 잠금, 사용자가 옵션으로 준 파일)의 손잡이
export function plainFile(path: string): StateFile {
  return { read: (work) => work(path), write: (work) => work(path), release: (work) => work(path), beside: (suffix) => plainFile(path + suffix), toString: () => path }
}

// 파일의 내용. 없거나 읽지 못하면 null 이다. 상태를 옮기는 중이라 구간을 열지 못한 오류는 그대로 올라간다
export function textOf(file: StateFile): string | null {
  return file.read((path) => {
    try {
      return readFileSync(path, "utf8")
    } catch {
      return null
    }
  })
}

// 파일의 내용. 없으면 null 이고 다른 까닭으로 읽지 못하면 던진다
export function savedText(file: StateFile): string | null {
  return file.read((path) => {
    try {
      return readFileSync(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  })
}

// JSON 파일의 값. 없거나 깨졌으면 null 이다
export function jsonOf(file: StateFile): unknown {
  const text = textOf(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 폴더를 만들고 옆 파일에 쓴 뒤 이름을 바꾼다. 쓰는 도중에 끊겨도 앞 내용이 남는다
export function saveText(file: StateFile, text: string): void {
  file.write((path) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileAtomic(path, text)
  })
}

type LockWork<T> = Parameters<typeof withFileLock<T>>
type HeldLock = Parameters<LockWork<unknown>[1]>[0]

// 폴더를 만들고 파일을 잠근 채 work 를 부른다. 잠금은 구간 안에서 잡고 놓으므로 work 는 로컬 파일 작업만 한다
export function withStateLock<T>(file: StateFile, work: (path: string, lock: HeldLock) => T, options?: LockWork<T>[2]): T {
  return file.write((path) => {
    mkdirSync(dirname(path), { recursive: true })
    return withFileLock(path, (lock) => work(path, lock), options)
  })
}

function sleepFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// 네트워크를 부르는 work 를 위한 잠금이다. 잠금 파일과 넘겨받는 규칙은 modules/file-lock.ts 의 withFileLock 과 같아 서로 막는다.
// 구간은 잡을 때와 놓을 때만 연다. 그사이 배치가 바뀌어도 놓을 때 지금 자리의 잠금을 푼다. work 안의 파일도 손잡이로 읽고 쓴다
export function withLongStateLock<T>(file: StateFile, work: () => T, options: LockOptions = {}): T {
  const { waitMs = 5000, staleMs = 30_000, pollMs = 50, pause = sleepFor } = options
  const lock = file.beside(".lock")
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`
  const started = Date.now()
  let claim: string | undefined
  const attempt = (path: string): boolean => {
    mkdirSync(dirname(path), { recursive: true })
    try {
      writeFileSync(path, token, { flag: "wx" })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    const seen = peekLock(path, staleMs)
    if (!seen?.stale || !claimStale(path, seen, token) || !replaceStale(path, seen, token)) return false
    claim = seen.key
    return true
  }
  while (!lock.write(attempt)) {
    const left = waitMs - (Date.now() - started)
    if (left <= 0) throw new LockTimeout(`파일 잠금을 ${waitMs / 1000}초 안에 잡지 못했다: ${lock}`)
    pause(Math.min(pollMs, left))
  }
  try {
    return work()
  } finally {
    lock.release((path) => {
      if (textOf(plainFile(path)) !== token) return
      if (claim) rmSync(claimFile(path, claim), { force: true })
      rmSync(path)
    })
  }
}

// 폴더 안의 이름. 없거나 읽지 못하면 빈 목록이다
export function namesIn(dir: StateFile): string[] {
  return dir.read((path) => {
    try {
      return readdirSync(path)
    } catch {
      return []
    }
  })
}

export function asStateFile(file: string | StateFile): StateFile {
  return typeof file === "string" ? plainFile(file) : file
}
