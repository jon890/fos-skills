// orch 가 쓰는 보드 경로: 명시 값, finish.board, work-board 기본 위치 순서다.
// finish.board 가 옛 위치(.omc/...)를 가리키는데 그 파일이 없고 같은 루트의 .orch/board.json 이 있으면 새 파일을 쓴다.
// 옛 설정을 그대로 둔 저장소를 다른 저장소에서 띄울 때 보드를 못 읽던 일을 막는다. staleBoardSetting 이 고칠 설정을 알린다.
// config 가 paths 를 읽으므로 설정을 읽는 경로 함수는 이 모듈에 둔다.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BOARD_PATHS, defaultBoardPath } from '../../../../modules/work-board/path.ts'
import { ConfigError, loadConfig } from './config.ts'
import { real } from './fs.ts'
import { mainCheckout } from './git.ts'

export const BOARD_BIN = fileURLToPath(new URL('../../../../extensions/work-board/bin/board.ts', import.meta.url))

export function staleBoardWrite(command: string[], result: { code: number; stderr: string }): boolean {
  // PR 줄 지문(--if-pr-rev)과 설계 반영(--if-design)이 어긋난 거절도 같은 뜻이다
  return ['--if-rev', '--if-pr-rev', '--if-design'].some((flag) => command.includes(flag)) && result.code === 1 &&
    result.stderr.split('\n').some((line) => [' 의 줄이', ' 의 PR 줄이', ' 의 설계 반영이'].some((what) => line.endsWith(`읽은 뒤 ${command[1]}${what} 바뀌어 저장하지 않았다. 다시 읽어 판정한다`)))
}

export function boardPath(repo: string, explicit?: string | null): string {
  let value = explicit
  if (!value) {
    const configured = loadConfig(repo).finish?.board
    if (configured !== undefined && typeof configured !== 'string') throw new ConfigError('finish.board 는 문자열이어야 한다')
    value = configured as string | undefined
  }
  if (!value) return defaultBoardPath(real(repo))
  const path = resolveBoardSetting(repo, value)
  return explicit ? path : movedBoard(path) ?? path
}

// 옛 위치의 보드 파일이 없고 같은 루트에 새 위치(BOARD_PATHS[0]) 파일이 있으면 그 경로, 아니면 null
function movedBoard(path: string): string | null {
  if (existsSync(path)) return null
  const root = legacyBoardRoot(path)
  if (!root) return null
  const fresh = join(root, BOARD_PATHS[0])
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
  if (typeof configured !== 'string' || !configured) return null
  const fresh = movedBoard(resolveBoardSetting(repo, configured))
  return fresh ? [configured, fresh] : null
}

export function resolveBoardSetting(repo: string, value: string): string {
  const expanded = value === '~' ? homedir() : value.startsWith('~/') ? join(homedir(), value.slice(2)) : value
  return isAbsolute(expanded) ? expanded : join(mainCheckout(repo), expanded)
}

// 절대경로 끝에 옛 위치가 있으면 보드를 담는 루트를 돌려준다.
export function legacyBoardRoot(file: string): string | null {
  const absolute = resolve(file)
  for (const path of BOARD_PATHS.slice(1)) {
    if (absolute.endsWith(sep + path)) return resolve(absolute.slice(0, -path.length))
  }
  return null
}
