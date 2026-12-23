// 보드 창이 자기 터미널이 worker 인지 60초마다 다시 볼 때 쓰는 조회. 첫 조회와 버튼을 누를 때의 전체 조회는 승인 모듈(board/approvals.ts)이 맡는다.
//
// Run 에 묶인 세션은 worker-list 로 전체를 한 번에 받지 못해 Run 마다 orca 를 부른다. 세션마다 따로 하면 세션 수 x Run 수만큼
// 프로세스가 늘어 맥의 CPU 를 다 쓴다(2026-12-23 실측: Run 97개, 30초에 orca 426번). 그래서 worker 터미널 목록을 한 세션만 만들고 이 맥의 세션이 함께 쓴다.
//
// 파일(머신 폴더 worker-terminals/)
//     <orca 실행 파일의 해시>.json   { at, handles }. SNAPSHOT_MS 안이면 다시 조회하지 않는다
//     <같은 해시>.claim              목록을 만드는 세션이 있다는 표시. CLAIM_MS 가 지났으면 남이 가져간다
// 다른 세션이 만드는 중이면 기다리지 않고 직전 목록으로 답한다. 직전 목록도 없으면 이 터미널만 직접 조회한다.
// 목록이 낡아 worker 가 된 것을 늦게 알아도, 버튼을 누르면 전체 조회가 막는다.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { objectOr } from "../../core/json.ts"
import { machineDir } from "../machine/machine.ts"
import { orcaBin } from "../orca.ts"
import { ACTIVE_STATE, LIVE_STATES, allWorkerHandles, lookupWorkerTerminals } from "../worker/worker-terminal.ts"

export const SNAPSHOT_MS = 5 * 60_000
export const CLAIM_MS = 60_000
type Answer = { worker: boolean | null; timeout: boolean }
type Snapshot = { at: number; handles: string[] }

function readSnapshot(file: string): Snapshot | null {
  try {
    const { at, handles } = objectOr(JSON.parse(readFileSync(file, "utf8")))
    return typeof at === "number" && Array.isArray(handles) ? { at, handles: handles.filter((h): h is string => typeof h === "string") } : null
  } catch {
    return null
  }
}

// 목록을 만들 차례를 잡으면 true. 만들던 세션이 죽어 남은 표시는 지우고 다시 잡는다
function claim(file: string, now: number): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 })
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

// worker 를 모르면(null) timeout 이 그 까닭이 Orca 조회 시간 초과인지 알린다
export async function checkLiveWorkerTerminal(handle: string, now = Date.now()): Promise<Answer> {
  const dir = join(machineDir(), "worker-terminals")
  const base = join(dir, createHash("sha256").update(orcaBin()).digest("hex").slice(0, 16))
  const answer = (snapshot: Snapshot): Answer => ({ worker: snapshot.handles.includes(handle), timeout: false })
  const last = readSnapshot(`${base}.json`)
  if (last && now >= last.at && now - last.at < SNAPSHOT_MS) return answer(last)
  let claimed = false
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    claimed = claim(`${base}.claim`, now)
  } catch {
    /* 머신 폴더에 쓰지 못하면 아래에서 이 터미널만 조회한다 */
  }
  if (!claimed) return last ? answer(last) : direct(handle)
  try {
    const listed = await allWorkerHandles()
    if (!listed.ok) return { worker: null, timeout: listed.timeout }
    const made: Snapshot = { at: now, handles: [...listed.handles] }
    const temp = `${base}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(made), { mode: 0o600 })
    renameSync(temp, `${base}.json`)
    return answer(made)
  } finally {
    rmSync(`${base}.claim`, { force: true })
  }
}

async function direct(handle: string): Promise<Answer> {
  const result = await lookupWorkerTerminals([handle], { states: [ACTIVE_STATE, ...LIVE_STATES] })
  return result.ok ? { worker: result.found.has(handle), timeout: false } : { worker: null, timeout: result.timeout }
}
