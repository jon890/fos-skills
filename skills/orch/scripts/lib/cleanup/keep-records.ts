// 남김 표시의 조건을 적은 관리 기록과 git 의 잠금 파일을 읽고 쓴다. 형식은 keep-records.schema.ts 가 정의한다.
// 이유 글은 누구나 적을 수 있어, 조건은 이 기록에서만 읽는다. 기록이 지금 잠금 파일의 것이 아니면 조건 없는 표시로 다룬다.
// 이미 건 표시의 이유와 조건은 잠금 파일을 새 파일로 한 번에 바꿔치기한다(replaceKeep). git 으로 풀고 다시 걸면 그 사이에 표시가 없고, 다시 걸지 못하면 풀린 채로 남는다.
// 자리: 워크트리의 등록 자리(<공용 git 폴더>/worktrees/<이름>). git 이 표시할 때 만드는 locked 파일의 옆이다.

import { closeSync, fstatSync, openSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { parseKeepRecord, type KeepRecord, type KeepUntil } from "./keep-records.schema.ts"
import { git } from "../git.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { lockText } from "./keep-until.ts"
import { gitPlace } from "./worktree-refs.ts"

export const KEEP_FILE = "orch-keep-until.json"

export const CHANGED = "그 사이 표시가 바뀌었거나 풀렸다"

const lockedFile = (place: string): string => join(place, "locked")

// 잠금 파일을 알아볼 값. 풀고 다시 걸면 이유가 같아도 바뀐다
export type LockFile = { ino: string; mtime_ns: string; text: string }

// 글과 알아볼 값은 연 파일 하나에서 읽는다. 사이에 다시 걸어도 두 잠금의 값이 섞이지 않는다
function readLockFile(file: string): LockFile {
  const fd = openSync(file, "r")
  try {
    const { ino, mtimeNs } = fstatSync(fd, { bigint: true })
    return { ino: String(ino), mtime_ns: String(mtimeNs), text: readFileSync(fd, "utf8").trimEnd() }
  } finally {
    closeSync(fd)
  }
}

function placeOf(repo: string, path: string): string {
  const place = gitPlace(repo, path, true)
  if (place === null) throw new Error("워크트리의 git 폴더를 찾지 못했다")
  return place
}

const matches = (lock: LockFile, path: string, record: KeepRecord): boolean =>
  record.path === path && record.ino === lock.ino && record.mtime_ns === lock.mtime_ns && lockText(record.reason, record.until) === lock.text

// 지금 표시의 잠금 파일. 표시가 없으면 null 이고, 읽지 못하면 던진다
export function lockNow(repo: string, path: string): LockFile | null {
  const place = gitPlace(repo, path, true)
  try {
    return place === null ? null : readLockFile(lockedFile(place))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

const sameLock = (a: LockFile | null, b: LockFile | null): boolean => a?.ino === b?.ino && a?.mtime_ns === b?.mtime_ns && a?.text === b?.text

// withKeepLock 안에서, 잠금을 얻기 전에 읽은 표시(seen)가 그대로인지 본다. 기다리는 사이 다른 명령이 바꿨으면 던진다
export function requireSame(repo: string, path: string, seen: LockFile | null): void {
  if (!sameLock(lockNow(repo, path), seen)) throw new Error(CHANGED)
}

// 같은 저장소의 keep 이 표시와 기록을 고치는 일을 한 번에 하나만 돌게 한다. 다른 명령이 쥐고 있으면 기다리고, 끝내 잡지 못하면 던진다.
// 잠금은 공용 git 폴더에 둔다. worktrees/ 안에 두면 git 이 깨진 등록으로 본다
export function withKeepLock<T>(repo: string, work: () => T): T {
  const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (common.code !== 0) throw new Error("저장소의 git 폴더를 찾지 못했다")
  return withOwnerLock(join(common.stdout.trim(), "orch-keep.lock"), work)
}

// 방금 건 표시의 기록을 적는다. 쓰지 못하거나 잠금이 그 표시의 것이 아니면 던진다
export function recordKeep(repo: string, path: string, reason: string, until: KeepUntil): void {
  const place = placeOf(repo, path)
  writeRecord(place, readLockFile(lockedFile(place)), { path, reason, until })
}

// 쓴 글을 돌려준다
function writeRecord(place: string, lock: LockFile, kept: Pick<KeepRecord, "path" | "reason" | "until">): string {
  const record: KeepRecord = { ...kept, ino: lock.ino, mtime_ns: lock.mtime_ns }
  if (!matches(lock, kept.path, record)) throw new Error(CHANGED)
  const text = `${JSON.stringify(record)}\n`
  writeFileAtomic(join(place, KEEP_FILE), text)
  return text
}

// 지금 있는 표시의 이유와 조건을 한 번에 바꾼다. old 는 부르는 쪽이 바꾸기로 정할 때 읽은 표시다. 지금 표시가 그것이 아니면 바꾸지 않는다.
// 새 잠금 파일을 옆에 다 쓰고, 그 파일의 기록을 적은 뒤, 이름을 바꿔 덮는다. 어느 단계가 실패해도 표시는 풀리지 않는다. 실패하면 앞의 기록을 되돌리고 던진다.
// 한계: 다른 도구는 이 잠금을 모른다. 마지막 확인과 이름 바꾸기 사이의 순간에 git 으로 풀고 다시 걸면 그 표시를 덮는다
// 한계: 기록을 쓰고 이름을 바꾸기 앞에 프로세스가 죽으면 앞의 표시는 남고 조건만 읽지 못한다. `keep --release` 에 이유와 조건을 함께 주면 되돌린다
export function replaceKeep(repo: string, path: string, old: LockFile | null, reason: string, until: KeepUntil): void {
  withKeepLock(repo, () => replaceLocked(placeOf(repo, path), path, old, reason, until))
}

function replaceLocked(place: string, path: string, old: LockFile | null, reason: string, until: KeepUntil): void {
  const file = lockedFile(place)
  const seen = currentLock(file)
  if (!sameLock(seen, old)) throw new Error(CHANGED)
  const before = recordText(place)
  let written: string | null = null
  try {
    writeFileAtomic(file, `${lockText(reason, until)}\n`, {
      beforeRename: (temporary) => {
        // 이름을 바꿔도 inode 와 바뀐 시각은 그대로다
        written = writeRecord(place, readLockFile(temporary), { path, reason, until })
        if (!sameLock(currentLock(file), seen)) throw new Error(CHANGED)
      },
    })
  } catch (e) {
    if (written !== null) restoreRecord(place, written, before)
    throw e
  }
}

function currentLock(file: string): LockFile {
  try {
    return readLockFile(file)
  } catch (e) {
    throw (e as NodeJS.ErrnoException).code === "ENOENT" ? new Error(CHANGED) : e
  }
}

// 지금 기록이 이 명령이 쓴 것(written)일 때만 앞의 글(before)로 되돌린다. 다른 명령이 쓴 기록은 그 표시의 조건이라 건드리지 않는다.
// 되돌리지 못하면 앞의 표시가 조건 없는 표시로 남는다. 알리는 것은 부르는 쪽이 기록을 다시 읽어 한다
function restoreRecord(place: string, written: string, before: string | null): void {
  try {
    if (recordText(place) !== written) return
    if (before === null) rmSync(join(place, KEEP_FILE), { force: true })
    else writeFileAtomic(join(place, KEEP_FILE), before)
  } catch {
    // 바꾸지 못한 까닭을 알리는 것이 먼저다
  }
}

// 기록 파일의 글. 파일이 없으면 null 이고, 다른 까닭으로 읽지 못하면 던진다
function recordText(place: string): string | null {
  try {
    return readFileSync(join(place, KEEP_FILE), "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

function parsed(text: string | null): KeepRecord | null {
  try {
    return text === null ? null : parseKeepRecord(JSON.parse(text))
  } catch {
    return null
  }
}

// 표시한 때(ms)와, 지금 잠금 파일에 맞는 기록. 기록이 없거나 깨졌거나 맞지 않으면 record 가 null 이다.
// unread 는 이번에 읽지 못해 기록이 있는지 모른다는 것이다. 부르는 쪽은 풀지도 알리지도 않고 다음 차례를 기다린다
export function readKeep(repo: string, path: string): { lockedAt: number | null; record: KeepRecord | null; unread: boolean } {
  let lockedAt: number | null = null
  try {
    const place = placeOf(repo, path)
    const lock = readLockFile(lockedFile(place))
    lockedAt = Number(BigInt(lock.mtime_ns) / 1_000_000n)
    const record = parsed(recordText(place))
    return { lockedAt, record: record && matches(lock, path, record) ? record : null, unread: false }
  } catch {
    return { lockedAt, record: null, unread: true }
  }
}

// 지금 잠금이 앞서 판정한 기록의 것인지. 풀기 바로 앞에서 본다. 읽지 못하면 아니라고 본다
export function sameKeep(repo: string, record: KeepRecord): boolean {
  try {
    return matches(readLockFile(lockedFile(placeOf(repo, record.path))), record.path, record)
  } catch {
    return false
  }
}
