// orch 가 쓰는 보드 경로: 명시 값, finish.board, work-board 기본 위치 순서다.
// finish.board 가 옛 위치(.omc/...)를 가리키는데 그 파일이 없고 같은 루트의 .orch/board.json 이 있으면 새 파일을 쓴다.
// 옛 설정을 그대로 둔 저장소를 다른 저장소에서 띄울 때 보드를 못 읽던 일을 막는다. staleBoardSetting 이 고칠 설정을 알린다.
// config 가 paths 를 읽으므로 설정을 읽는 경로 함수는 이 모듈에 둔다.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BOARD_PATHS, defaultBoardPath } from '../../../../modules/work-board/path.ts'
import { FIELDS } from '../../../../modules/work-board/item.ts'
import type { AutoFlag, BoardOp, Fields } from '../../../../modules/work-board/ops.ts'
import { ConfigError, loadConfig } from './config.ts'
import { real } from './fs.ts'
import { mainCheckout } from './git.ts'

export const BOARD_BIN = fileURLToPath(new URL('../../../../extensions/work-board/bin/board.ts', import.meta.url))

export function staleBoardWrite(command: string[], result: { code: number; stderr: string }): boolean {
  // PR 줄 지문(--if-pr-rev)과 설계 반영(--if-design)이 어긋난 거절도 같은 뜻이다
  return ['--if-rev', '--if-pr-rev', '--if-design'].some((flag) => command.includes(flag)) && result.code === 1 &&
    result.stderr.split('\n').some((line) => [' 의 줄이', ' 의 PR 줄이', ' 의 설계 반영이'].some((what) => line.endsWith(`읽은 뒤 ${command[1]}${what} 바뀌어 저장하지 않았다. 다시 읽어 판정한다`)))
}

// orch 가 만든 board.ts 명령 인자를 보드 저장소의 동작으로 옮긴다. argv 를 만드는 함수(core/milestones.ts, core/feature-link.ts,
// lib/feature-advance.ts 따위)를 PR3 이 동작을 바로 만드는 함수로 바꿀 때까지의 이음새다(docs/features/board-store/design.md).
// orch 가 실제로 만드는 꼴만 받는다. 모르는 명령이나 옵션은 예외다. 조용히 버리면 동작이 빠진 채 저장된다.
// 지문 옵션(--if-rev, --if-pr-rev, --if-design)은 버린다. orch 는 잠금 안에서 읽은 보드로 계획 함수를 다시 부르므로 지문이 필요 없다(설계 DECISION7)
const VALUE_FLAGS = new Set([...FIELDS, 'detail', 'auto', 'auto-extend', 'if-rev', 'if-pr-rev', 'if-design', 'dispatch', 'done', 'status', 'add', 'pr-rows', 'design', 'pr-row', 'repo', 'report'])
const BOOLEAN_FLAGS = new Set(['fill', 'final', 'clear'])
const GUARD_FLAGS = new Set(['if-rev', 'if-pr-rev', 'if-design'])
const STATUS_WORDS = new Set(['decide', 'doing', 'wait', 'done'])
// id 를 포함한 위치 인자의 최대 수. 없는 명령은 id 하나다
const POSITIONALS: Record<string, number> = { set: 2, step: 2, 'step-edit': 3, 'worker-add': 2, 'worker-end': 2 }

export function boardOp(argv: string[]): BoardOp {
  const fail = (): never => { throw new Error(`board 동작으로 옮기지 못했다: ${argv.join(' ')}`) }
  const [cmd, ...rest] = argv
  const positionals: string[] = []
  const values = new Map<string, string[]>()
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]
    if (!word.startsWith('--')) { positionals.push(word); continue }
    const eq = word.indexOf('=')
    const name = eq < 0 ? word.slice(2) : word.slice(2, eq)
    if (BOOLEAN_FLAGS.has(name) && eq < 0) { values.set(name, ['']); continue }
    if (!VALUE_FLAGS.has(name)) fail()
    const value = eq < 0 ? rest[++i] : word.slice(eq + 1)
    if (value === undefined) fail()
    if (!GUARD_FLAGS.has(name)) values.set(name, [...(values.get(name) ?? []), value])
  }
  const one = (name: string): string | undefined => values.get(name)?.at(-1)
  const has = (name: string): boolean => values.has(name)
  const used = new Set<string>()
  const take = (name: string): string | undefined => { used.add(name); return one(name) }
  const fields = (): Fields => {
    const out: Fields = {}
    for (const field of FIELDS) if (has(field)) { used.add(field); out[field] = one(field) }
    return out
  }
  const autoValue = take('auto') ?? take('auto-extend')
  const auto: AutoFlag | undefined = autoValue === undefined ? undefined : (() => {
    const match = /^([a-z]+):(\d+)$/.exec(autoValue)
    return match ? { kind: match[1], pr: match[2], extend: has('auto-extend') } : fail()
  })()
  const id = positionals[0] ?? fail()
  const at = (n: number): string => positionals[n] ?? fail()
  let op: BoardOp
  switch (cmd) {
    case 'set': {
      const status = positionals[1]
      if (positionals.length > 2 || (status !== undefined && !STATUS_WORDS.has(status))) fail()
      used.add('detail'); used.add('fill')
      op = { kind: 'set', id, auto, status, fields: fields(), detail: values.get('detail'), fill: has('fill') || undefined }
      break
    }
    case 'step': op = { kind: 'step', id, auto, number: at(1) }; break
    case 'step-edit': op = { kind: 'step-edit', id, auto, number: at(1), text: at(2) }; break
    case 'worker-add': op = { kind: 'worker-add', id, auto, role: at(1), fields: fields() as Fields & { worktree: string }, dispatch: take('dispatch') }; break
    case 'worker-end': {
      const result = at(1)
      if (result !== 'done' && result !== 'lost') fail()
      used.add('clear')
      op = { kind: 'worker-end', id, auto, result: result as 'done' | 'lost', dispatch: take('dispatch'), worktree: take('worktree'), clear: has('clear') || undefined }
      break
    }
    case 'worker-link': op = { kind: 'worker-link', id, auto, worktree: take('worktree') ?? fail(), pr: take('pr') ?? fail() }; break
    case 'feature-advance':
      used.add('final')
      op = { kind: 'feature-advance', id, auto, status: take('status') ?? fail(), done: take('done') ?? fail(), pr: take('pr'), report: take('report'), add: take('add'),
        final: has('final') || undefined, feature: take('feature'), featureRepo: take('feature-repo'), prRows: take('pr-rows'), design: take('design'), prRow: take('pr-row'), repo: take('repo'), guard: {} }
      break
    case 'pr-row-merge': op = { kind: 'pr-row-merge', id, auto, pr: take('pr') ?? fail(), repo: take('repo') }; break
    case 'pr-rows-apply': op = { kind: 'pr-rows-apply', id, auto, prRows: take('pr-rows') ?? fail(), design: take('design') ?? fail(), pr: take('pr') }; break
    default: return fail()
  }
  if (positionals.length > (POSITIONALS[cmd] ?? 1)) fail()
  for (const name of values.keys()) if (!used.has(name)) fail()
  return op
}

export function boardOps(commands: string[][]): BoardOp[] {
  return commands.map(boardOp)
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
