// 보드 저장소. 보드 파일(board.json)을 읽고, 잠금 안에서 동작 목록을 한 번에 적용하고, 저장한다.
// 보드 파일을 쓰는 코드는 이 파일 하나다. 동작 적용 규칙은 ops.ts, 잠금 규약(5초 대기, 30초 넘은 잠금 넘겨받기)은
// modules/file-lock.ts 와 docs/adr/029-board-write-lock.md 가 소유한다. 설계: docs/features/board/board-store/design.md, ADR-044.
//
// transact 의 차례(설계 「잠금 안의 차례」):
//   1. 잠금을 잡는다. waitMs(기본 5초) 안에 못 잡으면 busy 로 거절한다.
//   2. 파일 바이트를 읽어 해시를 남기고 정규화한다. 파일이 없으면 빈 보드다.
//   3. 계획 함수에 보드의 깊은 사본을 준다. { refuse } 를 돌려주면 쓰지 않고 그 거절이다.
//   4. 동작을 앞에서부터 같은 메모리 보드에 적용한다. 되돌린 PR 의 자동 반영과 동작의 거절은 메모리 보드를 버리고 거절한다(at 은 동작 순번).
//   5. 자동 반영 표시(auto)가 있는 동작은 적용 직전 모습을 남기고 적용 뒤 auto-undo 기록을 쓴다.
//   6. 바뀐 동작이 하나라도 있으면 updatedAt 과 바뀐 항목의 stepAt 을 찍고, 사본을 남기는 동작이 있으면 <보드 파일>.bak 를 남긴다.
//      모든 동작이 바뀐 것 없음이면 저장하지 않고 saved: false 다.
//   7. recompute(기본 참)면 저장 직전에 바이트를 다시 읽어 2의 해시와 비교한다. 다르거나 잠금 표지가 사라졌으면
//      잠금을 풀고 1부터 다시 한다(앞 시도의 경고는 버린다). 다시 하기는 두 번까지이고, 세 번째도 다르면 conflict 로 거절한다.
//      recompute 가 거짓(CLI)이면 비교하지 않고, 표지가 사라졌으면 lost 로 거절한다.
//   저장하지 않은 트랜잭션이 이번에 만든 빈 폴더는 지운다. 예상하지 못한 예외는 잠금을 풀고 그대로 던진다.
//
// 계획 함수(PurePlan)의 제약: 동기 함수이고 같은 트랜잭션에서 여러 번 불릴 수 있다. 그래서 바깥 상태를 바꾸지 않는다
//   (gh 호출, 파일 쓰기, 카운터 증가 금지). 받은 보드는 사본이라 고쳐도 저장소의 보드와 다음 시도에 남지 않는다.
//
// 저장 꼴: 임시 파일에 json.dump(indent=1, ensure_ascii=False) 꼴(한 칸 들여쓰기, 한글 그대로, 끝 줄바꿈 없음)로 쓰고,
//   잠금 표지를 확인한 뒤 이름을 바꾼다. 창은 잠금 없이 읽으므로 반쯤 쓴 파일을 보지 않는다.
//   숫자는 JS number 로 다시 쓴다. 1.0 은 1 이 되고 2^53 을 넘는 정수는 바뀐다.
//
// CLI(extensions/work-board/bin/board.ts)는 recompute 를 끄고 부른다. 출력과 종료 코드를 그대로 두라는 스펙 REQ3 때문이다.
//
// 파일의 형식과 읽기 정규화는 board.schema.ts 가 정한다. 옛 형식(items 객체, status 'goal')은 읽지 않고 format.ts 의 안내로 예외를 던진다.

import { createHash } from "node:crypto"
import { copyFileSync, existsSync, readFileSync, renameSync, rmdirSync, unlinkSync } from "node:fs"
import { dirname } from "node:path"
import { writeFileAtomic } from "../kit/atomic-write.ts"
import { refuseRealHomeInTest } from "../kit/real-home-guard.ts"
import { LockTimeout, withFileLock, type Lock } from "../file-lock.ts"
import { stampCompletion } from "./history-policy.ts"
import { parseBoard } from "./board.schema.ts"
import { applyOp, autoRefusal, backsUp, find, localIso, recordAuto, snapshot, stepKey, type Board, type BoardOp, type OpValue, type Refusal, type Warning } from "./ops.ts"
import { existsMoved, readMoved } from "../../skills/orch/scripts/lib/folder-paths.ts"
import { makeFolder } from "../../skills/orch/scripts/lib/folder-place.ts"
import { withFolderFile } from "../../skills/orch/scripts/lib/usage-mark.ts"

export { fieldOf, itemObject, itemView, stepsOf } from "./ops.ts"
export type { Board, BoardOp, Item, OpValue, Refusal, RefusalKind, Warning, WarningKind } from "./ops.ts"

export type Plan = BoardOp[] | { refuse: Refusal }
// 같은 트랜잭션에서 여러 번 불릴 수 있다. 바깥 상태를 바꾸지 않는다(머리 주석)
export type PurePlan = (board: Board) => Plan
// pause 는 잠금을 기다리는 함수다(modules/file-lock.ts 의 LockOptions.pause). 테스트가 잠금 다툼을 한 프로세스 안에서 재현하는 자리다
// beforeSave 는 잠금과 사본을 확인한 뒤 보드 파일을 교체하기 직전에 부른다. 보드 교체 실패와 재시도를 견디는 쓰기만 한다.
export type TxOptions = { waitMs?: number; recompute?: boolean; now?: () => Date; pause?: (ms: number) => void; beforeSave?: (outcomes: readonly OpOutcome[]) => void }
export type OpOutcome = { op: BoardOp; changed: boolean; value?: OpValue }
export type TxResult = { ok: true; saved: boolean; outcomes: OpOutcome[]; warnings: Warning[] } | { ok: false; refusal: Refusal; warnings: Warning[] }

// 다시 하기 한도. 처음 시도 뒤 두 번까지 다시 한다
const RETRIES = 2

// 잠그지 않는다. 파일이 없으면 예외다. 경로를 구한 뒤 보드가 있는 저장소의 작업 폴더를 옮겼으면 지금 자리에서 읽는다
export function readBoard(file: string): Board {
  return parseBoard(readMoved(file), file)
}

// 파일이 없으면 빈 보드다. CLI 의 읽기 명령이 쓴다
export function readBoardOrEmpty(file: string): Board {
  return existsMoved(file) ? readBoard(file) : { items: [] }
}

function bytesOf(file: string): Buffer | null {
  try {
    return readFileSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

const hashOf = (bytes: Buffer | null): string => (bytes === null ? "없음" : createHash("sha256").update(bytes).digest("hex"))

const AGAIN = Symbol("again")

// 작업 폴더의 이름을 바꾸는 중이면 끝날 때까지 기다리고, 그동안 지금 자리의 보드를 읽고 고친다. 다른 저장소의 루프도 이 보드를 고친다
export function transact(file: string, plan: PurePlan, opts: TxOptions = {}): TxResult {
  // 폴더와 잠금 파일을 만들기 전에 본다
  refuseRealHomeInTest(file)
  return withFolderFile(file, (live) => transactAt(live, plan, opts))
}

function transactAt(file: string, plan: PurePlan, opts: TxOptions): TxResult {
  const recompute = opts.recompute ?? true
  const now = opts.now ?? (() => new Date())
  const dir = dirname(file)
  const made = makeFolder(dir)
  let saved = false
  try {
    for (let attempt = 0; ; attempt++) {
      let result: TxResult | typeof AGAIN
      try {
        result = withFileLock(file, (lock) => once(file, lock, plan, recompute, now, opts.beforeSave), { waitMs: opts.waitMs ?? 5000, ...(opts.pause ? { pause: opts.pause } : {}) })
      } catch (error) {
        if (!(error instanceof LockTimeout)) throw error
        return { ok: false, refusal: { kind: "busy", message: error.message }, warnings: [] }
      }
      if (result !== AGAIN) {
        saved = result.ok && result.saved
        return result
      }
      if (attempt >= RETRIES) {
        return { ok: false, refusal: { kind: "conflict", message: `보드 파일이 저장 직전에 계속 바뀌어 저장하지 않았다: ${file}` }, warnings: [] }
      }
    }
  } finally {
    if (!saved && made) {
      let current = dir
      for (;;) {
        try {
          rmdirSync(current)
        } catch {
          break
        }
        if (current === made) break
        current = dirname(current)
      }
    }
  }
}

// 잠금 안의 시도 하나. 저장 직전에 파일이나 잠금이 바뀌었으면 AGAIN 이다
function once(file: string, lock: Lock, plan: PurePlan, recompute: boolean, now: () => Date, beforeSave: TxOptions["beforeSave"]): TxResult | typeof AGAIN {
  const bytes = bytesOf(file)
  const hash = hashOf(bytes)
  const board: Board = bytes === null ? { items: [] } : parseBoard(bytes.toString("utf8"), file)
  const planned = plan(structuredClone(board))
  if (!Array.isArray(planned)) return { ok: false, refusal: planned.refuse, warnings: [] }
  const warnings: Warning[] = []
  const outcomes: OpOutcome[] = []
  const finished = new Map(board.items.filter((item) => item.status === "done").map((item) => [item, item.completedAt ?? item.stepAt]))
  const before = new Map(board.items.map((item) => [item, stepKey(item)]))
  for (const [at, op] of planned.entries()) {
    const undone = autoRefusal(op, board)
    if (undone) return { ok: false, refusal: { ...undone, at }, warnings }
    const target = op.id === undefined ? undefined : find(board, op.id)
    const pre = op.auto && target ? snapshot(target) : null
    const result = applyOp(op, board, now())
    for (const warning of result.warnings) warnings.push({ ...warning, at })
    if (!result.ok) return { ok: false, refusal: { ...result.refusal, at }, warnings }
    if (op.auto && pre && target && board.items.includes(target)) recordAuto(target, pre, op.auto, now())
    outcomes.push({ op, changed: result.changed, ...(result.value === undefined ? {} : { value: result.value }) })
  }
  if (!outcomes.some((one) => one.changed)) return { ok: true, saved: false, outcomes, warnings }
  const stamp = localIso(now())
  board.updatedAt = stamp
  for (const item of board.items) {
    if (finished.has(item) && typeof finished.get(item) === "string") item.completedAt = finished.get(item)
    stampCompletion(item, finished.has(item), stamp)
    if (before.get(item) !== stepKey(item)) item.stepAt = stamp
  }
  const backup = outcomes.some((one) => backsUp(one.op, one.value))
  if (recompute && (hashOf(bytesOf(file)) !== hash || !lock.held())) return AGAIN
  const onWarning = (warning: Warning) => {
    warnings.push(warning)
  }
  if (!saveBoard(file, board, lock, backup, onWarning, () => beforeSave?.(outcomes))) {
    if (recompute) return AGAIN
    return { ok: false, refusal: { kind: "lost", message: `보드 잠금을 다른 프로세스가 넘겨받아 쓰지 않았다: ${lock.file}` }, warnings }
  }
  return { ok: true, saved: true, outcomes, warnings }
}

// 임시 파일에 쓰고 이름을 바꾼다. 쓰기 직전에 잠금의 표지를 확인한다. 표지가 없으면 쓰지 않고 false 다.
// 사본(backup)은 이름을 바꾸기 전 파일을 <보드 파일>.bak 으로 남긴다. 사본 옮기기 실패는 저장을 막지 않고 경고로 알린다
export function saveBoard(path: string, board: unknown, lock: { held(): boolean }, backup = false, onWarning: (warning: Warning) => void = () => {}, beforeRename?: () => void): boolean {
  const backupTmp = `${path}.bak.${process.pid}.tmp`
  try {
    let hasBackup = false
    const saved = writeFileAtomic(path, JSON.stringify(board, null, 1), {
      beforeRename: () => {
        if (!lock.held()) return false
        hasBackup = backup && existsSync(path)
        if (hasBackup) copyFileSync(path, backupTmp)
        beforeRename?.()
        return lock.held()
      },
    })
    if (!saved) return false
    if (hasBackup) {
      try {
        renameSync(backupTmp, `${path}.bak`)
      } catch (error) {
        onWarning({ kind: "backup", message: `보드는 저장했지만 사본을 옮기지 못했다: ${(error as Error).message}` })
      }
    }
    return true
  } finally {
    try {
      unlinkSync(backupTmp)
    } catch (error) {
      // oxlint-disable-next-line eslint/no-unsafe-finally -- 임시 파일 삭제 실패는 호출자에게 알려야 한다.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
}
