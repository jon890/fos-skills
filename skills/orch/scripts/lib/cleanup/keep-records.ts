// 남김 표시의 조건을 적은 관리 기록과 git 의 잠금 파일을 읽고 쓴다. 형식은 keep-records.schema.ts 가 정의한다.
// 이유 글은 누구나 적을 수 있어, 조건은 이 기록에서만 읽는다. 기록이 지금 잠금 파일의 것이 아니면 조건 없는 표시로 다룬다.
// 자리: 워크트리의 등록 자리(<공용 git 폴더>/worktrees/<이름>). git 이 표시할 때 만드는 locked 파일의 옆이다.

import { closeSync, fstatSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { parseKeepRecord, type KeepRecord, type KeepUntil } from "./keep-records.schema.ts"
import { lockText } from "./keep-until.ts"
import { gitPlace } from "./worktree-refs.ts"

export const KEEP_FILE = "orch-keep-until.json"

type LockFile = { ino: string; mtime_ns: string; text: string }

// 글과 알아볼 값은 연 파일 하나에서 읽는다. 사이에 다시 걸어도 두 잠금의 값이 섞이지 않는다
function readLockFile(place: string): LockFile {
  const fd = openSync(join(place, "locked"), "r")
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

// 방금 건 표시의 기록을 적는다. 쓰지 못하거나 잠금이 그 표시의 것이 아니면 던진다
export function recordKeep(repo: string, path: string, reason: string, until: KeepUntil): void {
  const place = placeOf(repo, path)
  const lock = readLockFile(place)
  const record: KeepRecord = { path, reason, until, ino: lock.ino, mtime_ns: lock.mtime_ns }
  if (!matches(lock, path, record)) throw new Error("그 사이 표시가 바뀌었다")
  writeFileAtomic(join(place, KEEP_FILE), `${JSON.stringify(record)}\n`)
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
    const lock = readLockFile(place)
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
    return matches(readLockFile(placeOf(repo, record.path)), record.path, record)
  } catch {
    return false
  }
}
