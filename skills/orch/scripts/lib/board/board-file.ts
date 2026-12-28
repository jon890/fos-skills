// orch 가 쓰는 보드 경로: 명시 값, finish.board, work-board 기본 위치 순서다.
// finish.board 가 옛 위치(.omc/...)를 가리키는데 그 파일이 없고 같은 루트의 작업 폴더에 board.json 이 있으면 새 파일을 쓴다.
// 옛 설정을 그대로 둔 저장소를 다른 저장소에서 띄울 때 보드를 못 읽던 일을 막는다. staleBoardSetting 이 고칠 설정을 알린다.
// config 가 paths 를 읽으므로 설정을 읽는 경로 함수는 이 모듈에 둔다.
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import { boardPathIn, boardRootOf, LEGACY_BOARD_FILES, defaultBoardPath } from "../../../../../modules/work-board/path.ts"
import type { BoardOp } from "../../../../../modules/work-board/ops.ts"
import { transact, type PurePlan, type TxOptions, type TxResult } from "../../../../../modules/work-board/store.ts"
import { ConfigError, loadConfig } from "../config.ts"
import { livePath } from "../folder-paths.ts"
import { real } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { rethrowUnavailable } from "../folder-place.ts"

// orch 가 보드를 쓰는 입구. 보드 저장소의 transact 를 부르고, board.ts CLI 가 내던 글(stdout 의 결과 JSON 한 줄,
// stderr 의 경고와 거절 글, 종료 코드 0/1)을 함께 돌려준다. 호출부가 사람에게 보이던 글과 종료 코드를 그대로 낼 수 있게 하려는 것이다.
// 갈래는 글이 아니라 result.refusal.kind 로 나눈다(docs/features/board/board-store/design.md 「거절과 경고의 종류」).
// stdout 은 동작마다 결과 값이 있으면 JSON 한 줄이다. 동작 하나면 CLI 와 같다.
// 잠금 대기는 waitMs, 없으면 BOARD_LOCK_WAIT_MS(CLI 와 같은 환경 변수), 없으면 5초다.
export type BoardWrite = { result: TxResult; code: number; stdout: string; stderr: string }
// 테스트가 쓰기 직전에 끼어드는 자리. 예전 테스트가 가짜 board 명령으로 하던 일을 프로세스 없이 한다.
// before 는 transact 앞에서 불린다. 보드 파일을 직접 고치면 읽은 뒤 다른 프로세스가 고친 상황이 되고, TxResult 를 돌려주면 그 결과로 거절을 흉내 낸다.
// 운영 코드는 이 값을 두지 않는다
export const boardWriteSeam: { before?: (file: string, plan: BoardOp[] | PurePlan) => TxResult | void } = {}

export function writeBoard(file: string, plan: BoardOp[] | PurePlan, opts: Pick<TxOptions, "waitMs" | "beforeSave"> = {}): BoardWrite {
  const injected = boardWriteSeam.before?.(file, plan)
  if (injected) return { result: injected, ...boardText(injected) }
  const given = process.env.BOARD_LOCK_WAIT_MS
  const waitMs = opts.waitMs ?? (given !== undefined && /^\d+$/.test(given) && Number.isSafeInteger(Number(given)) ? Number(given) : 5000)
  let result: TxResult
  // 보드 파일이 깨졌거나 읽지 못하는 예외는 CLI 처럼 「board.ts: <이유>」 거절 글과 종료 코드 1 로 돌려준다
  try {
    result = transact(file, Array.isArray(plan) ? () => plan : plan, { waitMs, beforeSave: opts.beforeSave })
  } catch (e) {
    result = { ok: false, refusal: { kind: "invalid", message: `board.ts: ${(e as Error).message}` }, warnings: [] }
  }
  return { result, ...boardText(result) }
}

// TxResult 를 board.ts CLI 의 글로 바꾼다. busy 글은 CLI 처럼 「보드 잠금을」 로 쓴다
export function boardText(result: TxResult): { code: number; stdout: string; stderr: string } {
  const warnings = result.warnings.map((warning) => `${warning.message}\n`).join("")
  if (!result.ok) {
    const message = result.refusal.kind === "busy" ? result.refusal.message.replace("파일 잠금을", "보드 잠금을") : result.refusal.message
    return { code: 1, stdout: "", stderr: `${warnings}${message}\n` }
  }
  const stdout = result.outcomes.flatMap((one) => (one.value ? [`${JSON.stringify(one.value)}\n`] : [])).join("")
  return { code: 0, stdout, stderr: warnings }
}

export function boardPath(repo: string, explicit?: string | null): string {
  let value = explicit
  if (!value) {
    const configured = loadConfig(repo).finish?.board
    if (configured !== undefined && typeof configured !== "string") throw new ConfigError("finish.board 는 문자열이어야 한다")
    value = configured as string | undefined
  }
  if (!value) return defaultBoardPath(real(repo))
  const path = resolveBoardSetting(repo, value)
  return explicit ? path : (movedBoard(path) ?? path)
}

// finish.board 를 설정한 저장소의 승인 카드가 쓰는 루트. 보드창은 보드가 있는 루트의 store/board/approvals.json
// (옛 배치면 state/approvals.json)을 읽으므로, 카드도 그 루트에 저장해야 창에 보인다. 설정이 없거나 깨졌거나 보드 위치가 `<루트>/.orch/board.json` 꼴이 아니면 repo 를 그대로 쓴다.
// 보드가 있는 저장소의 폴더를 정하지 못하면 던진다. repo 로 바꾸면 카드가 없는 것으로 보고 새 승인 파일을 만든다
export function approvalRoot(repo: string): string {
  try {
    const configured = loadConfig(repo).finish?.board
    if (typeof configured !== "string" || !configured) return repo
    const file = boardPath(repo)
    return boardRootOf(file) ?? legacyBoardRoot(file) ?? repo
  } catch (error) {
    rethrowUnavailable(error)
    return repo
  }
}

// 보드 파일이 있는 저장소의 주 checkout. 보드가 git 저장소 밖에 있으면 주인 저장소를 정할 수 없어 null 이다.
export function boardOwner(file: string): string | null {
  const absolute = resolve(file)
  const root = boardRootOf(absolute) ?? legacyBoardRoot(absolute) ?? dirname(absolute)
  if (!existsSync(root)) return null
  const main = mainCheckout(root)
  return existsSync(join(main, ".git")) ? main : null
}

// 옛 위치의 보드 파일이 없고 같은 루트의 작업 폴더에 보드가 있으면 그 경로, 아니면 null
function movedBoard(path: string): string | null {
  if (existsSync(path)) return null
  const root = legacyBoardRoot(path)
  if (!root) return null
  const fresh = boardPathIn(root)
  return existsSync(fresh) ? fresh : null
}

// finish.board 가 없는 옛 위치를 가리켜 새 위치를 대신 읽으면 [설정 값, 읽은 경로], 아니면 null
export function staleBoardSetting(repo: string): [string, string] | null {
  let configured: unknown
  try {
    configured = loadConfig(repo).finish?.board
  } catch {
    return null
  }
  if (typeof configured !== "string" || !configured) return null
  const fresh = movedBoard(resolveBoardSetting(repo, configured))
  return fresh ? [configured, fresh] : null
}

export function resolveBoardSetting(repo: string, value: string): string {
  const expanded = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value
  // 보드가 있는 저장소의 폴더를 옮겼으면 설정이나 인자의 경로는 옛 이름일 수 있다
  return livePath(isAbsolute(expanded) ? expanded : join(mainCheckout(repo), expanded))
}

// 절대경로 끝에 옛 위치가 있으면 보드를 담는 루트를 돌려준다.
export function legacyBoardRoot(file: string): string | null {
  const absolute = resolve(file)
  for (const path of LEGACY_BOARD_FILES) {
    if (absolute.endsWith(sep + path)) return resolve(absolute.slice(0, -path.length))
  }
  return null
}
