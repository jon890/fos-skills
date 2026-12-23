// 보드 창이 자기 터미널이 worker 인지 60초마다 다시 볼 때 쓰는 조회. 첫 조회와 버튼을 누를 때의 전체 조회는 승인 모듈(board/approvals.ts)이 맡는다.
//
// Run 에 묶인 세션은 worker-list 로 전체를 한 번에 받지 못해 Run 마다 orca 를 부른다. 세션마다 따로 하면 세션 수 x Run 수만큼
// 프로세스가 늘어 맥의 CPU 를 다 쓴다(2026-12-23 실측: Run 97개, 30초에 orca 426번). 그래서 worker 터미널 목록을 한 세션만 만들고 이 맥의 세션이 함께 쓴다.
//
// 파일(머신 폴더 worker-terminals/)
//     <orca 실행 파일의 해시>.json   { at, handles, failedAt, timeout }. at 은 목록을 만든 시각이고 만든 적이 없으면 0 이다.
//                                    failedAt 은 그 뒤 만들지 못한 시각, timeout 은 그 까닭이 시간 초과인지다. 성공하면 failedAt 은 0 이다
//     <같은 해시>.claim              목록을 만드는 세션이 적은 표시. CLAIM_MS 가 지났으면 만들던 세션이 죽은 것으로 보고 다음 세션이 가져간다
//
// 답하는 차례
//     1. 목록이 SNAPSHOT_MS 안이거나 RETRY_MS 안에 실패했으면 orca 를 부르지 않는다
//     2. 아니면 한 세션이 새로 만든다. 다른 세션은 직전 목록으로 답하고, 쓸 목록이 없으면 끝날 때까지 WAIT_MS 까지 기다린다
//     직전 목록은 MAX_AGE_MS 까지만 쓴다. 그보다 낡았으면 모름(null)이다. 만들지 못한 세션도 같은 규칙으로 답한다
//     머신 폴더에 쓰지 못하면 이 터미널만 직접 조회한다
// 목록이 낡아 worker 가 된 것을 늦게 알아도, 버튼을 누르면 전체 조회가 막는다.
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { objectOr } from "../../core/json.ts"
import { machineDir } from "../machine/machine.ts"
import { orcaBin } from "../orca.ts"
import { ACTIVE_STATE, LIVE_STATES, allWorkerHandles, lookupWorkerTerminals } from "../worker/worker-terminal.ts"

export const SNAPSHOT_MS = 5 * 60_000
export const MAX_AGE_MS = 15 * 60_000
export const RETRY_MS = 2 * 60_000
export const CLAIM_MS = 60_000
// 창은 이 명령을 40초에 끊는다(work-board 의 SELF_TIMEOUT_MS)
const WAIT_MS = 30_000
const POLL_MS = 500

type Answer = { worker: boolean | null; timeout: boolean }
type Snapshot = { at: number; handles: string[]; failedAt: number; timeout: boolean }
type Deps = { clock?: () => number; sleep?: (ms: number) => Promise<void> }

function readSnapshot(file: string): Snapshot | null {
  try {
    const { at, handles, failedAt, timeout } = objectOr(JSON.parse(readFileSync(file, "utf8")))
    if (typeof at !== "number" || typeof failedAt !== "number" || !Array.isArray(handles)) return null
    return { at, handles: handles.filter((h): h is string => typeof h === "string"), failedAt, timeout: timeout === true }
  } catch {
    return null
  }
}

// 저장하지 못해도 얻은 답은 쓴다. 다음 세션이 다시 만들 뿐이다
function save(file: string, snapshot: Snapshot): void {
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(snapshot), { mode: 0o600 })
    renameSync(temp, file)
  } catch {
    rmSync(temp, { force: true })
  }
}

// 목록을 만들 차례를 잡으면 true
function claim(file: string, token: string, now: number): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, token, { flag: "wx", mode: 0o600 })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    try {
      if (now - statSync(file).mtimeMs < CLAIM_MS) return false
      rmSync(file, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return false
}

// 다른 세션이 가져간 표시는 지우지 않는다
function release(file: string, token: string): void {
  try {
    if (readFileSync(file, "utf8") === token) rmSync(file, { force: true })
  } catch {
    /* 이미 없다 */
  }
}

const within = (now: number, at: number, limit: number) => now >= at && now - at < limit

// worker 를 모르면(null) timeout 이 그 까닭이 Orca 조회 시간 초과인지 알린다
export async function checkLiveWorkerTerminal(handle: string, deps: Deps = {}): Promise<Answer> {
  const clock = deps.clock ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const dir = join(machineDir(), "worker-terminals")
  const base = join(dir, createHash("sha256").update(orcaBin()).digest("hex").slice(0, 16))
  const file = `${base}.json`
  const usable = (s: Snapshot | null): boolean => s !== null && within(clock(), s.at, MAX_AGE_MS)
  const answer = (s: Snapshot | null): Answer => (s !== null && usable(s) ? { worker: s.handles.includes(handle), timeout: false } : { worker: null, timeout: s?.timeout ?? false })
  const settled = (s: Snapshot | null): boolean => s !== null && (within(clock(), s.at, SNAPSHOT_MS) || within(clock(), s.failedAt, RETRY_MS))

  let last = readSnapshot(file)
  if (settled(last)) return answer(last)
  const token = randomUUID()
  let claimed: boolean
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    claimed = claim(`${base}.claim`, token, clock())
  } catch {
    return direct(handle)
  }
  if (!claimed) {
    for (const until = clock() + WAIT_MS; !usable(last) && !settled(last) && clock() < until; last = readSnapshot(file)) await sleep(POLL_MS)
    return answer(last)
  }
  try {
    // 차례를 잡기 직전에 다른 세션이 끝냈을 수 있다
    last = readSnapshot(file)
    if (settled(last)) return answer(last)
    const listed = await allWorkerHandles()
    const made: Snapshot = listed.ok
      ? { at: clock(), handles: [...listed.handles], failedAt: 0, timeout: false }
      : { at: last?.at ?? 0, handles: last?.handles ?? [], failedAt: clock(), timeout: listed.timeout }
    save(file, made)
    return answer(made)
  } finally {
    release(`${base}.claim`, token)
  }
}

async function direct(handle: string): Promise<Answer> {
  const result = await lookupWorkerTerminals([handle], { states: [ACTIVE_STATE, ...LIVE_STATES] })
  return result.ok ? { worker: result.found.has(handle), timeout: false } : { worker: null, timeout: result.timeout }
}
