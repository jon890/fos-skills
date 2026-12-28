import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { gitExec } from "../kit/git-exec.ts"
import { isWorktree, workFolder } from "../../skills/orch/scripts/lib/folder-place.ts"
import { mainCheckout } from "../../skills/orch/scripts/lib/git.ts"
import { isWorkFolderName } from "../../skills/orch/scripts/lib/work-folder.ts"
import { BOARD_NAME, LEGACY_BOARD_FILES } from "./locations.ts"

export { LEGACY_BOARD_FILES } from "./locations.ts"

// 받은 폴더가 속한 git 작업 트리의 최상위. git 밖이면 '' 다. git 은 modules/kit/git-exec.ts 로 불러 테스트가 withGitExec 로 바꿔 끼운다
export function gitTop(cwd: string): string {
  const done = gitExec(["rev-parse", "--show-toplevel"], { cwd })
  return done.code === 0 ? done.stdout.trim() : ""
}

// 테스트가 git 을 띄우지 않고 작업 트리 최상위를 정해 넣는 자리다. action 이 돌려준 Promise 가 끝날 때까지 바꿔 둔다.
// 비동기 action 동안에는 다른 호출도 같은 finder 를 본다. 테스트는 호출을 하나씩 돌린다(orch 의 tests/helpers/in-process.ts)
let topOf: (cwd: string) => string = gitTop

export function withGitTop<T>(finder: (cwd: string) => string, action: () => T): T {
  const before = topOf
  topOf = finder
  let result: T
  try {
    result = action()
  } catch (e) {
    topOf = before
    throw e
  }
  if (result instanceof Promise) {
    return result.finally(() => {
      topOf = before
    }) as T
  }
  topOf = before
  return result
}

// 호출한 git 작업 트리의 최상위. git 밖에서는 세션의 홈 보드를 쓴다.
export function boardRoot(cwd: string, home: string = homedir()): string {
  return topOf(cwd) || home
}

// 루트 아래 보드 파일. 옛 위치(LEGACY_BOARD_FILES)는 읽지 않는다. 워크트리의 폴더 이름은 주 checkout 을 따른다
export function boardPathIn(root: string): string {
  return join(root, workFolder(isWorktree(root) ? mainCheckout(root) : root), BOARD_NAME)
}

// `<루트>/<작업 폴더>/board.json` 꼴인 보드 파일의 루트. 다른 꼴이면 null 이다
export function boardRootOf(file: string): string | null {
  const folder = dirname(resolve(file))
  return basename(file) === BOARD_NAME && isWorkFolderName(basename(folder)) ? dirname(folder) : null
}

// 새 보드가 없는데 루트 아래 옛 위치에 남은 첫 보드 파일. 옮길 자리를 알릴 때 쓰고, 없으면 null 이다
export function legacyBoardIn(root: string): string | null {
  if (existsSync(boardPathIn(root))) return null
  return LEGACY_BOARD_FILES.map((path) => join(root, path)).find((path) => existsSync(path)) ?? null
}

export function defaultBoardPath(cwd: string, home?: string): string {
  return boardPathIn(boardRoot(cwd, home))
}
