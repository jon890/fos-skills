// 낡은 ORCA_TERMINAL_HANDLE 을 이 창의 터미널로 맞춘다.
//
// 세션을 다시 열면 셸의 핸들이 죽은 터미널을 가리켜 orchestration 이 no_active_sender_terminal 로 거절한다.
// consumer_fenced 도 그 핸들이 지금 창이 아닐 때 같은 원인일 수 있다.
// 연결된 터미널이 하나(pane 이 하나이거나, 없으면 이 작업 폴더의 터미널이 하나)일 때만 그 핸들을 고른다.
// 여럿이면 고르지 않는다. 다른 살아 있는 터미널이 Run 을 맡고 있으면 run-use 로 옮기지 않는다.
// 고른 터미널이 이미 어떤 Run 의 코디네이터여도 그 연결을 끊지 않는다.
// 상주 루프 프로세스(ORCH_LOOP_BOUND)는 여기서 묶지 않는다. 루프의 호출 명의는 프로세스가 나온 터미널이라,
// 루프가 run-use 로 Run 을 옮기면 루프 자신이 거절된다.
import { appendFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { isObject, objectOr } from '../core/json.ts'
import { run, type RunOptions } from './proc.ts'
import { shQuote } from './py.ts'

const REJECTED = new Set(['no_active_sender_terminal', 'consumer_fenced'])

export type ListedRun = { id: string; coordinator: string | null }
export type HandlePick = { kind: 'replace' | 'match'; handle: string; via: 'pane' | 'worktree' } | { kind: 'ambiguous' | 'none' }

// 실패 봉투의 코드다. 성공 본문에 그 낱말이 있어도 실패가 아니다.
export function senderRejection(stdout: string, stderr: string, exitCode: number): string | null {
  let code = ''
  let ok: unknown
  try {
    const body = objectOr(JSON.parse(stdout))
    ok = body.ok
    const errorCode = objectOr(body.error).code
    if (typeof errorCode === 'string') code = errorCode
  } catch {
    ok = undefined
  }
  if (!(exitCode !== 0 || ok === false)) return null
  if (REJECTED.has(code)) return code
  if (exitCode === 0) return null
  const blob = `${stdout}\n${stderr}`
  if (/\bno_active_sender_terminal\b/.test(blob)) return 'no_active_sender_terminal'
  if (/\bconsumer_fenced\b/.test(blob)) return 'consumer_fenced'
  return null
}

export function senderRejectedText(text: string): boolean {
  return /\b(?:no_active_sender_terminal|consumer_fenced)\b/.test(text)
}

export function hasFrom(args: string[]): boolean {
  const end = args.indexOf('--')
  const head = end === -1 ? args : args.slice(0, end)
  return head.some((arg) => arg === '--from' || arg.startsWith('--from='))
}

function paneOf(row: Record<string, unknown>): string {
  return typeof row.tabId === 'string' && typeof row.leafId === 'string' ? `${row.tabId}:${row.leafId}` : ''
}

function covers(root: string, worktree: string): boolean {
  const base = resolve(worktree)
  return root === base || root.startsWith(base + sep)
}

function relate(handle: string, current: string | undefined, via: 'pane' | 'worktree'): HandlePick {
  return { kind: handle === current ? 'match' : 'replace', handle, via }
}

// rows 가 null 이면 목록을 믿지 않는다. pane 이 하나면 그 핸들, 없으면 작업 폴더 터미널이 하나일 때만 고른다.
export function pickLiveHandle(rows: Record<string, unknown>[] | null, env: NodeJS.ProcessEnv, cwd: string): HandlePick {
  if (!rows) return { kind: 'none' }
  const pane = env.ORCA_AGENT_PANE || env.ORCA_PANE_KEY || ''
  if (pane) {
    const exact = rows.filter((row) => paneOf(row) === pane)
    if (exact.length > 1) return { kind: 'ambiguous' }
    if (exact.length === 1) return relate(String(exact[0].handle), env.ORCA_TERMINAL_HANDLE, 'pane')
  }
  const root = resolve(cwd)
  const candidates = rows.filter((row) => typeof row.worktreePath === 'string' && covers(root, row.worktreePath))
  if (candidates.length > 1) return { kind: 'ambiguous' }
  if (candidates.length === 1) return relate(String(candidates[0].handle), env.ORCA_TERMINAL_HANDLE, 'worktree')
  return { kind: 'none' }
}

export function readConnected(opts?: RunOptions): Record<string, unknown>[] | null {
  const listed = run([process.env.ORCA || 'orca', 'terminal', 'list', '--limit', '10000', '--json'], { ...opts, timeoutMs: 3_000 })
  if (listed.code !== 0) return null
  try {
    const body = objectOr(JSON.parse(listed.stdout))
    const result = objectOr(body.result)
    if (body.ok !== true || !Array.isArray(result.terminals) || result.truncated) return null
    return result.terminals.filter(isObject).filter((row) => typeof row.handle === 'string' && !!row.handle && row.connected === true && row.orphaned !== true)
  } catch {
    return null
  }
}

// 환경의 핸들과 다른 살아 있는 터미널이 하나일 때 그 핸들. 같거나 여럿이거나 목록을 모르면 null.
export function replacementHandle(cwd: string, opts?: RunOptions): string | null {
  const pick = pickLiveHandle(readConnected(opts), process.env, cwd)
  return pick.kind === 'replace' ? pick.handle : null
}

function namedRun(args: string[]): string | null {
  const verb = args[1]
  const flag = verb === 'run-show' || verb === 'run-use' ? '--id' : '--run'
  const end = args.indexOf('--')
  const head = end === -1 ? args : args.slice(0, end)
  for (let index = 0; index < head.length; index++) {
    if (head[index] === flag && head[index + 1] && !head[index + 1].startsWith('-')) return head[index + 1]
    const assigned = head[index].startsWith(`${flag}=`) ? head[index].slice(flag.length + 1) : ''
    if (assigned) return assigned
  }
  return null
}

function reclaimable(coordinator: string | null, liveHandle: string, connected: ReadonlySet<string>): boolean {
  if (!coordinator) return true
  if (coordinator === liveHandle) return false
  return !connected.has(coordinator)
}

// 다시 묶을 Run 하나. 명령이 Run 을 가리키면 그 Run 만 보고, 아니면 빈자리나 죽은 코디네이터가 하나일 때만 고른다.
// 고른 터미널이 이미 코디네이터인 Run 이 있으면 묶지 않는다. 그 Run 의 연결과 worker 보고가 끊긴다.
// runs 가 null 이면 목록을 모르는 것이라 묶지 않는다.
export function runToRebind(runs: ListedRun[] | null, args: string[], liveHandle: string, connected: ReadonlySet<string>): string | null {
  if (!runs) return null
  if (runs.some((row) => row.coordinator === liveHandle)) return null
  const open = (row: ListedRun) => row.id && reclaimable(row.coordinator, liveHandle, connected)
  const named = namedRun(args)
  if (named) {
    const row = runs.find((item) => item.id === named)
    return row && open(row) ? named : null
  }
  const candidates = runs.filter(open)
  return candidates.length === 1 ? candidates[0].id : null
}

// 이 프로세스와, Claude 가 이후 Bash 에 넣는 세션 파일에 핸들을 남긴다. 값이 같을 때는 파일을 다시 쓰지 않는다.
export function rememberHandle(handle: string, target = process.env.CLAUDE_ENV_FILE): void {
  const changed = process.env.ORCA_TERMINAL_HANDLE !== handle
  process.env.ORCA_TERMINAL_HANDLE = handle
  if (!changed || !target) return
  try {
    appendFileSync(target, `export ORCA_TERMINAL_HANDLE=${shQuote(handle)}\n`)
  } catch {
    // 세션 파일에 못 적어도 이 프로세스의 핸들은 고친다
  }
}

// SessionStart 가 이후 Bash 에 남길 안내. 핸들을 바꿨을 때만 줄을 낸다.
export function adoptSessionHandle(cwd: string, target = process.env.CLAUDE_ENV_FILE): string | null {
  const pick = pickLiveHandle(readConnected(), process.env, cwd)
  if (pick.kind !== 'replace') return null
  const previous = process.env.ORCA_TERMINAL_HANDLE || '-'
  rememberHandle(pick.handle, target)
  return `TERMINAL-REBOUND ${previous} ${pick.handle}`
}
