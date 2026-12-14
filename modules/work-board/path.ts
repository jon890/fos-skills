import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BOARD_PATHS } from './locations.ts'

export { BOARD_PATHS } from './locations.ts'

// 받은 폴더가 속한 git 작업 트리의 최상위. git 밖이면 '' 다
export function gitTop(cwd: string): string {
  const done = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return done.status === 0 ? (done.stdout ?? '').trim() : ''
}

// 테스트가 git 을 띄우지 않고 작업 트리 최상위를 정해 넣는 자리다. action 이 끝날 때까지 바꾼다.
// action 이 Promise 를 돌려주면 그 Promise 가 끝날 때 되돌린다. 프로세스 전체 값이라 겹쳐 도는 호출은 같은 값을 본다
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
  if (result instanceof Promise)
    return result.finally(() => {
      topOf = before
    }) as T
  topOf = before
  return result
}

// 호출한 git 작업 트리의 최상위. git 밖에서는 세션의 홈 보드를 쓴다.
export function boardRoot(cwd: string, home: string = homedir()): string {
  return topOf(cwd) || home
}

// 루트 아래 보드 파일. BOARD_PATHS 순서로 있는 첫 파일이고, 없으면 새 위치다
export function boardPathIn(root: string): string {
  const paths = BOARD_PATHS.map((path) => join(root, path))
  return paths.find((path) => existsSync(path)) ?? paths[0]
}

export function defaultBoardPath(cwd: string, home?: string): string {
  return boardPathIn(boardRoot(cwd, home))
}
