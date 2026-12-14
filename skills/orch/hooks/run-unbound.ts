// SessionStart: 저장소의 Run 이 Orca 에 있고 그 Run 의 코디네이터 터미널이 살아 있지 않을 때 빈 코디네이터 자리를 이어받는다.
// 살아 있는 worker 는 묶기를 막지 않는다. worker 는 Run 으로 보고하므로 새 코디네이터가 그 보고를 받는다.
// 이 터미널이 worker 이거나 다른 Run 에 묶여 있거나 확인에 실패하면 수동 명령을 알린다. 세션 시작은 계속한다.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { vacantCoordinator } from '../scripts/core/main-coordinator.ts'
import { mainCheckout } from '../scripts/lib/git.ts'
import { terminalFacts } from '../scripts/lib/coordinator/main-coordinator.ts'
import { readRebindRun, runRebindCommand, runRebindTarget, RUN_LOOKUP_NOTICE } from '../scripts/lib/coordinator/main-guard.ts'
import { orcaJson } from '../scripts/lib/orca.ts'
import { withOwnerLock } from '../scripts/lib/owner-lock.ts'
import { pathOf } from '../scripts/lib/paths.ts'
import { directRun } from './shell-text.ts'

// Orca 가 터미널 핸들을 추가 확인할 수 있어 SessionStart 의 10초 제한에 여유를 둔다.
const LIMIT_MS = 6_000
// 훅 한 번의 마감 시각. main 이 부를 때마다 다시 정한다
let deadline = Date.now() + LIMIT_MS
const timeout = () => Math.max(1, deadline - Date.now())

function currentRun(terminal: string | null): string | null | undefined {
  const current = orcaJson<{ run?: { id?: unknown } | null; runId?: unknown }>(['orchestration', 'run-current', ...(terminal ? ['--from', terminal] : [])], { timeoutMs: timeout() })
  if (!current.ok) return undefined
  const run = current.data?.run?.id ?? current.data?.runId
  if (typeof run === 'string' && run) return run
  return current.data?.run === null || current.data?.runId === null ? null : undefined
}

function canCoordinate(terminal: string, run: string): boolean {
  // --peek 는 메시지를 읽음으로 표시하지 않고 이 터미널의 Dispatch 문맥을 돌려준다.
  const checked = orcaJson<{ dispatchId?: unknown; runId?: unknown }>(['orchestration', 'check', '--terminal', terminal, '--peek', '--types', 'question'], { timeoutMs: timeout() })
  return checked.ok && checked.data?.dispatchId === null && (checked.data.runId === null || checked.data.runId === run)
}

type WorkerRow = {
  agentTerminalHandle?: string | null
  resource?: { terminalHandle?: string | null }
}

// 이 터미널이 그 Run 의 worker 행으로 나오면 false. 다른 worker 의 생존은 보지 않는다. 목록을 다 읽지 못해도 false 다.
function notWorkerOfRun(run: string, terminal: string): boolean {
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    if (Date.now() >= deadline) return false
    const page = orcaJson<{ workers?: WorkerRow[]; page?: { nextCursor?: string | null; hasMore?: boolean }; warnings?: unknown[] }>(
      ['orchestration', 'worker-list', '--run', run, '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])],
      { timeoutMs: timeout() },
    )
    if (!page.ok || !Array.isArray(page.data?.workers) || page.data.warnings?.length) return false
    for (const row of page.data.workers) {
      if (!row || !Object.hasOwn(row, 'agentTerminalHandle')) return false
      if (row.agentTerminalHandle === terminal || row.resource?.terminalHandle === terminal) return false
    }
    cursor = page.data.page?.nextCursor ?? null
    if (cursor === null) return page.data.page?.hasMore !== true
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) return false
    seen.add(cursor)
  } while (cursor)
  return false
}

function notice(repo: string): string | null {
  if (!runRebindTarget(repo, null)) return null
  const terminal = process.env.ORCA_TERMINAL_HANDLE || null
  const current = currentRun(terminal)
  const target = runRebindTarget(repo, current ?? null)
  if (!target) return null
  const { run } = target
  const shown = readRebindRun(run, timeout())
  const command = (result: typeof shown) => `RUN-UNBOUND ${run} 다시 묶기: ${runRebindCommand(repo, run, result)}`
  const manual = command(shown)
  if (shown.kind === 'unknown') return `${manual}\n${RUN_LOOKUP_NOTICE}`
  if (shown.kind === 'missing') return manual
  if (terminal && shown.coordinator === terminal && current === run) return null
  if (!terminal || current === undefined || (current !== null && current !== run)) return manual

  try {
    return withOwnerLock(
      join(pathOf('state', repo), 'run-rebind.lock'),
      () => {
        // 잠금을 잡은 뒤 다시 확인한다. 먼저 묶은 세션이 코디네이터로 나타나면 여기서 멈춘다.
        if (Date.now() >= deadline) return manual
        const bound = currentRun(terminal)
        if (bound === undefined || (bound !== null && bound !== run)) return manual
        const fresh = readRebindRun(run, timeout())
        if (fresh.kind === 'unknown') return `${manual}\n${RUN_LOOKUP_NOTICE}`
        if (fresh.kind === 'missing') return command(fresh)
        if (fresh.coordinator === terminal && bound === run) return null
        const still = runRebindTarget(repo, bound)
        if (still?.run !== run) return manual
        const terminals = terminalFacts(timeout())
        if (typeof terminals === 'string' || !terminals.get(terminal)?.connected) return manual
        // 막 시작한 코디네이터는 아직 agentIdentity 가 없을 수 있다. 연결된 코디네이터는 그대로 둔다.
        if (fresh.coordinator && terminals.get(fresh.coordinator)?.connected) return manual
        const handles = [fresh.coordinator, still.registeredTerminal === terminal ? null : still.registeredTerminal].filter((value): value is string => !!value)
        if (!vacantCoordinator(handles, terminal, terminals) || !notWorkerOfRun(run, terminal) || Date.now() >= deadline) return manual
        if (!canCoordinate(terminal, run) || Date.now() >= deadline) return manual
        const result = orcaJson<unknown>(['orchestration', 'run-use', '--id', run, '--from', terminal], { timeoutMs: timeout() })
        return result.ok ? `RUN-REBOUND ${run} 이 터미널에 다시 묶었다.` : manual
      },
      { waitMs: 0 },
    )
  } catch {
    return manual
  }
}

// 훅 입력을 읽어 알릴 줄이 있으면 SessionStart 문맥으로 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput: () => string = () => readFileSync(0, 'utf8')): number {
  deadline = Date.now() + LIMIT_MS
  try {
    const input = JSON.parse(readInput()) as { hook_event_name?: unknown; cwd?: unknown }
    if (input?.hook_event_name === 'SessionStart') {
      const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd()
      const line = notice(mainCheckout(cwd))
      if (line) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line },
          }) + '\n',
        )
      }
    }
  } catch {
    // 세션 시작을 막지 않는다
  }
  return 0
}

if (directRun(import.meta)) main()
