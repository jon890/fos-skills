// 쥔 프로세스의 생존으로 판정하는 잠금. 쥔 프로세스가 살아 있으면 오래돼도 넘겨받지 않는다.
// work-board 의 withFileLock 은 수정 시각이 30초를 넘으면 살아 있는 쓰기의 잠금도 넘겨받아, 오래 걸리는 쓰기(보드 명령)가 겹쳤다(PR 558 리뷰).
//
// 잠금은 디렉터리 하나다. 안의 owner 파일에 `<pid> <프로세스 시작 시각(epoch ms)>-<무작위 토큰>` 을 둔다. 옛 버전은 시작 시각 없이 `<pid> <무작위 토큰>` 을 쓰고,
// 두 꼴을 서로 읽는다. pid 가 살아 있어도 그 프로세스가 잠금의 주인보다 늦게 시작했으면 pid 를 다시 받은 다른 프로세스라 죽은 잠금이다(holderAlive). 잠금의 모든 바뀜은 디렉터리 rename 하나로만 한다.
//   잡기: owner 를 쓴 임시 디렉터리(<잠금>.new-<토큰>)를 잠금 이름으로 rename 한다. 잠금이 있으면 비어 있지 않아 rename 이 실패한다.
//     그래서 내용이 빈 잠금이 보이는 순간이 없다
//   회수: owner 의 pid 가 죽었거나 owner 가 깨졌으면 잠금을 그 잠금만의 묘비 이름(<잠금>.dead-<owner 와 inode 의 해시>)으로 rename 한다.
//     같은 죽은 잠금을 둘이 함께 읽어도 먼저 옮긴 쪽만 성공한다. 늦은 쪽은 묘비가 이미 있어(비어 있지 않은 디렉터리) rename 이 실패하므로,
//     그 사이 새 주인이 잡은 잠금을 옮기지 않는다. 잠금 경로가 비는 것은 죽은 잠금을 옮긴 직후뿐이다(PR 558 리뷰의 회수 경합)
//   주인을 자세히 적기: exact 를 주면 잠금 안의 holders 파일에 쥔 프로세스를 시계와 관계없는 값과 함께 적는다(lib/holder.ts). 이 파일이 있으면 owner 대신 이것으로 판정한다.
//     쥔 프로세스가 띄운 명령의 그룹도 주인으로 더할 수 있다. 쥔 쪽만 혼자 죽고 명령이 일을 계속하는 동안 다음 쪽이 같은 일을 겹쳐 하지 않게 하려는 것이다
//   놓기: owner 가 내 토큰일 때 잠금을 <잠금>.released-<토큰> 으로 rename 한 뒤 지운다
// 묘비와 남은 임시 디렉터리는 한 시간이 지나면 다음 잡기가 지운다. 묘비는 회수한 시각부터 센다. 회수가 그보다 오래 멈추면 막지 못한다.
// waitMs 안에 잡지 못하면 OwnerLockBusy 를 던진다. 부르는 쪽은 실패로 끝내고 잠금 없이 넘어가지 않는다.
//
// tryTake, release, peek, reclaimDead 는 프로세스가 사는 동안 쥐는 PR 실행권(lib/queue/pr-claim.ts)도 쓴다. owner 의 내용과
// 쥔 쪽이 살아 있는지의 판정은 부르는 쪽이 정하고, 디렉터리 rename 규칙만 여기 것을 쓴다.

import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { asStateFile, type StateFile } from "./fs.ts"
import { holderOf, holderRunning, parseHolder, type Holder } from "./holder.ts"
import { alive, sameProcess } from "./process.ts"

export class OwnerLockBusy extends Error {}

export const LEFTOVER_MS = 60 * 60 * 1000

export type Seen = { owner: string; key: string }

// 지금 잠금의 owner 와 묘비 이름에 쓸 key. 잠금이 없으면 null.
// inode 를 읽고 owner 를 읽는 사이에 잠금이 놓이고 새 주인이 잡을 수 있다. 그때 앞 잠금의 inode 와 읽지 못한 owner 로 key 를 만들면
// 회수가 새 주인의 잠금을 옮긴다(PR 568 리뷰). 그래서 owner 를 읽은 뒤 inode 가 그대로인지 다시 보고, 바뀌었으면 처음부터 읽는다.
// owner 를 읽지 못한 잠금은 한 번 더 읽어도 같을 때만 깨진 잠금으로 본다. afterStat 은 테스트가 그 사이에 끼어드는 자리다
export function peek(lock: string, afterStat?: () => void): Seen | null {
  const ino = (): number | null => {
    try {
      return statSync(lock).ino
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
      throw e
    }
  }
  let unread = false
  for (;;) {
    const before = ino()
    if (before === null) return null
    afterStat?.()
    afterStat = undefined
    let owner: string | null = null
    try {
      owner = readFileSync(join(lock, "owner"), "utf8")
    } catch {
      /* 깨졌거나 그 사이 놓였다 */
    }
    if (ino() !== before) {
      unread = false
      continue
    }
    if (owner === null && !unread) {
      unread = true
      continue
    }
    return {
      owner: owner ?? "",
      key: createHash("sha1")
        .update(`${owner ?? ""}\0${before}`)
        .digest("hex")
        .slice(0, 16),
    }
  }
}

// 시작 시각을 비교할 때 두는 여유. ps 의 시각은 초 단위고 맥이 시계를 맞추면 어긋날 수 있다(lib/process.ts 의 sameProcess 와 같은 값)
export const START_SLACK_MS = 60_000

// 잠금에 적힌 pid 가 아직 그 잠금의 주인인지. 잠금을 만든 시각(lockedAt, epoch ms)이나 적어 둔 주인의 시작 시각(origin)보다 늦게 시작한
// 프로세스는 pid 를 다시 받은 다른 프로세스다. 시각을 모르거나 ps 로 확인하지 못하면 주인으로 본다. 잘못 회수하면 잠금을 둘이 쥔다.
// 만든 지 START_SLACK_MS 가 안 된 잠금은 ps 를 부르지 않는다. 짧게 겹친 잠금마다 프로세스를 더 띄우지 않게 한다
export function holderAlive(pid: number, lockedAt: number, origin = lockedAt): boolean {
  if (!alive(pid)) return false
  if (!(Date.now() - lockedAt >= START_SLACK_MS)) return true
  return pid === process.pid ? performance.timeOrigin <= origin + START_SLACK_MS : sameProcess(pid, origin)
}

// 파일이나 폴더의 수정 시각(epoch ms). 없으면 NaN
export function modifiedAt(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Number.NaN
}

function held(lock: string, seen: Seen): boolean {
  const found = /^(\d+) (?:(\d{13})-)?\S+$/.exec(seen.owner.trim())
  if (found === null) return false
  const holders = readHolders(lock)
  if (holders) return holders === "unread" || holders.some(holderRunning)
  return holderAlive(Number(found[1]), modifiedAt(lock), found[2] === undefined ? undefined : Number(found[2]))
}

// 머리 주석의 「주인을 자세히 적기」. 파일이 없거나 형식이 다르면 null, 있는데 읽지 못하면 unread 다
function readHolders(lock: string): Holder[] | "unread" | null {
  let text: string
  try {
    text = readFileSync(join(lock, "holders"), "utf8")
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "unread"
  }
  try {
    const rows = (JSON.parse(text) as unknown[]).map(parseHolder)
    return rows.length > 0 && rows.every((row) => row !== null) ? rows : null
  } catch {
    return null
  }
}

// 머리 주석의 「회수」. 본 죽은 잠금을 내가 옮겼으면 true
export function reclaimDead(lock: string, seen: Seen): boolean {
  const tomb = `${lock}.dead-${seen.key}`
  try {
    renameSync(lock, tomb)
  } catch {
    return false
  }
  // 묘비는 옮긴 시각부터 센다. 수정 시각을 그대로 두면 오래 남은 죽은 잠금의 묘비를 회수 직후 sweepLeftovers 가 지웠다(PR 558 리뷰)
  const now = new Date()
  try {
    utimesSync(tomb, now, now)
  } catch {
    /* 이미 지웠다. 아래 sweepLeftovers 는 ctime 도 본다 */
  }
  return true
}

// 머리 주석의 「잡기」. token 은 owner 파일에 쓸 내용, id 는 임시 디렉터리 이름에 붙일 나만의 값이다
export function tryTake(lock: string, token: string, id: string = randomUUID()): boolean {
  const fresh = `${lock}.new-${id}`
  mkdirSync(fresh, { recursive: true })
  writeFileSync(join(fresh, "owner"), token)
  try {
    renameSync(fresh, lock)
    return true
  } catch (e) {
    rmSync(fresh, { recursive: true, force: true })
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOTEMPTY" || code === "EEXIST" || code === "EISDIR" || code === "ENOTDIR") return false
    throw e
  }
}

// 머리 주석의 「놓기」. owner 가 내가 쓴 내용일 때만 놓는다. suffix 는 놓는 디렉터리 이름에 붙일 나만의 값이다
export function release(lock: string, owner: string, suffix: string): void {
  if (peek(lock)?.owner !== owner) return
  const gone = `${lock}.released-${suffix}`
  try {
    renameSync(lock, gone)
    rmSync(gone, { recursive: true, force: true })
  } catch {
    /* 이미 없다 */
  }
}

export const LEFTOVER = /\.(dead|new|released)-/

function sweepLeftovers(lock: string): void {
  const dir = dirname(lock)
  const name = basename(lock)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!/^\.(dead|new|released)-/.test(entry.slice(name.length)) || !entry.startsWith(name)) continue
    const path = join(dir, entry)
    try {
      // rename 은 ctime 을 새로 적는다. 수정 시각과 둘 중 늦은 쪽부터 센다
      const stat = statSync(path)
      if (Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) > LEFTOVER_MS) rmSync(path, { recursive: true, force: true })
    } catch {
      /* 다른 실행이 지웠다 */
    }
  }
}

// lock 이 상태 파일의 손잡이면 시도할 때와 놓을 때마다 경로를 다시 구한다. work 는 그 사이에 돈다.
// work 가 Promise 를 돌려주면 끝날 때까지 잠금을 쥔다(lib/flock.ts 의 locked 와 같다).
// work 는 띄운 명령의 그룹 번호와 명령줄의 글을 주인으로 함께 적는 함수를 받는다(머리 주석의 「주인을 자세히 적기」). 다시 부르면 앞의 명령을 대신한다. 명령이 일을 시작하기 전에 부른다.
// 끝났을 때 그 그룹이 남아 있으면 잠금을 놓지 않는다. 그룹이 끝난 뒤 다음 쪽이 회수한다
export function withOwnerLock<T>(lock: string | StateFile, work: (shareWith: (pid: number, command: string) => void) => T, opts: { waitMs?: number; pollMs?: number; exact?: boolean } = {}): T {
  const file = asStateFile(lock)
  const { waitMs = 5000, pollMs = 50 } = opts
  const token = `${process.pid} ${Math.round(performance.timeOrigin)}-${randomUUID()}`
  const started = Date.now()
  const pause = new Int32Array(new SharedArrayBuffer(4))
  // 잡았으면 null, 다시 해 볼 만하면 "retry", 다른 쪽이 쥐었으면 그 잠금이다
  const attempt = (path: string): Seen | "retry" | null => {
    mkdirSync(dirname(path), { recursive: true })
    if (tryTake(path, token)) {
      sweepLeftovers(path)
      return null
    }
    const seen = peek(path)
    return seen === null || (!held(path, seen) && reclaimDead(path, seen)) ? "retry" : seen
  }
  for (;;) {
    const seen = file.write(attempt)
    if (seen === null) break
    if (seen === "retry") continue
    if (Date.now() - started >= waitMs) {
      throw new OwnerLockBusy(`잠금을 ${waitMs / 1000}초 안에 잡지 못했다: ${lock} (쥔 쪽: ${seen.owner.trim() || "알 수 없음"})`)
    }
    Atomics.wait(pause, 0, 0, pollMs)
  }
  let shared: Holder | undefined
  const free = () => {
    if (shared && holderRunning(shared)) return
    file.release((path) => release(path, token, token.split(" ")[1]))
  }
  const writeHolders = () => file.write((path) => writeFileAtomic(join(path, "holders"), JSON.stringify([holderOf(process.pid), ...(shared ? [shared] : [])])))
  const shareWith = (pid: number, command: string) => {
    shared = holderOf(pid, command)
    writeHolders()
  }
  let result: T
  try {
    if (opts.exact) writeHolders()
    result = work(shareWith)
  } catch (e) {
    free()
    throw e
  }
  if (result instanceof Promise) return result.finally(free) as T
  free()
  return result
}
