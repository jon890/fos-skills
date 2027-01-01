import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { join, sep } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { checked, Denied } from "../../dashboard/board-data/plan.ts"
import type { CheckoutHint } from "../coordinator/main-coordinator.ts"
import { liveDeps, readRegisteredMains, type OpenMainDeps } from "../../dashboard/board-repos/read.ts"
import { approvalsFile } from "../board/approvals.ts"
import { approvalRoot, boardOwner, boardPath } from "../board/board-file.ts"
import { loadConfig } from "../config.ts"
import { mainCheckout } from "../git.ts"
import { pathOf } from "../paths.ts"
import { WORK_FOLDER_NAMES } from "../work-folder.ts"

function checkout(root: string) {
  if (realpathSync(root) !== root || mainCheckout(root) !== root) throw new Denied()
  accessSync(root, constants.R_OK | constants.X_OK)
  for (const name of WORK_FOLDER_NAMES) checked(root, join(root, name), true)
  const stat = statSync(root, { bigint: true })
  return [String(stat.dev), String(stat.ino)]
}

function readable(root: string, file: string) {
  if (!checked(root, file)) return false
  accessSync(file, constants.R_OK)
  return true
}

export function runtimeAccess(root: string) {
  const identity = checkout(root)
  readable(root, pathOf("config", root))
  const configured = loadConfig(root).finish?.board
  const board = boardPath(root)
  const owner = board.startsWith(root + sep) ? root : configured ? boardOwner(board) : null
  if (!owner) throw new Denied()
  const ownerIdentity = owner === root ? identity : checkout(owner)
  if (!readable(owner, board) && configured) throw new Denied()
  const home = approvalRoot(root)
  if (home !== owner && home !== root) throw new Denied()
  approvalsFile(root).read((file) => readable(home, file))
  return { identity, ownerIdentity, board, owner, home }
}

// 등록 목록은 남겨 두되 읽을 수 없는 대상에는 경로를 주지 않는다.
export function runtimeSource(deps?: OpenMainDeps, hint?: CheckoutHint) {
  const read = readRegisteredMains(deps ?? liveDeps(hint))
  if (!read.ok) return read
  return {
    ok: true as const,
    ...(read.selected ? { selected: true as const } : {}),
    repos: read.repos.map((row) => {
      try {
        return { ...row, access: runtimeAccess(row.root) }
      } catch {
        return { ...row, access: null }
      }
    }),
  }
}

export type RuntimeSource = ReturnType<typeof runtimeSource>

if (parentPort && process.argv[1] === import.meta.filename) parentPort.postMessage(runtimeSource(undefined, workerData?.hint))
