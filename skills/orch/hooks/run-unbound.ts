// SessionStart: 저장소의 Run 이 Orca 에 있고 다른 에이전트가 살아 있지 않을 때 빈 코디네이터 자리를 이어받는다.
// worker 이거나 다른 Run 에 묶여 있거나 확인에 실패하면 수동 명령을 알린다. 세션 시작은 계속한다.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { vacantCoordinator, liveTerminal, type TerminalFact } from '../scripts/core/main-coordinator.ts'
import { mainCheckout } from '../scripts/lib/git.ts'
import { terminalFacts } from '../scripts/lib/main-coordinator.ts'
import { readRebindRun, runRebindCommand, runRebindTarget, RUN_LOOKUP_NOTICE } from '../scripts/lib/main-guard.ts'
import { orcaJson } from '../scripts/lib/orca.ts'
import { withOwnerLock } from '../scripts/lib/owner-lock.ts'
import { pathOf } from '../scripts/lib/paths.ts'

// Orca 가 터미널 핸들을 추가 확인할 수 있어 SessionStart 의 10초 제한에 여유를 둔다.
const LIMIT_MS = 6_000
const deadline = Date.now() + LIMIT_MS
const timeout = () => Math.max(1, deadline - Date.now())

function currentRun(terminal: string | null): string | null | undefined {
  const current = orcaJson<{ run?: { id?: unknown } | null; runId?: unknown }>(
    ['orchestration', 'run-current', ...(terminal ? ['--from', terminal] : [])], { timeoutMs: timeout() },
  )
  if (!current.ok) return undefined
  const run = current.data?.run?.id ?? current.data?.runId
  if (typeof run === 'string' && run) return run
  return current.data?.run === null || current.data?.runId === null ? null : undefined
}

function canCoordinate(terminal: string, run: string): boolean {
  // --peek 는 메시지를 읽음으로 표시하지 않고 이 터미널의 Dispatch 문맥을 돌려준다.
  const checked = orcaJson<{ dispatchId?: unknown; runId?: unknown }>(
    ['orchestration', 'check', '--terminal', terminal, '--peek', '--types', 'question'], { timeoutMs: timeout() },
  )
  return checked.ok && checked.data?.dispatchId === null && (checked.data.runId === null || checked.data.runId === run)
}

type WorkerRow = {
  agentTerminalHandle?: string | null
  resource?: { terminalHandle?: string | null }
  terminalState?: string
  projection?: { host?: { kind?: string }; liveness?: { verdict?: string } }
}

function noOtherAgents(run: string, terminal: string, terminals: ReadonlyMap<string, TerminalFact>): boolean {
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    if (Date.now() >= deadline) return false
    const page = orcaJson<{ workers?: WorkerRow[]; page?: { nextCursor?: string | null; hasMore?: boolean }; warnings?: unknown[] }>(
      ['orchestration', 'worker-list', '--run', run, '--include-remote', '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])],
      { timeoutMs: timeout() },
    )
    if (!page.ok || !Array.isArray(page.data?.workers) || page.data.warnings?.length) return false
    for (const row of page.data.workers) {
      if (!row || !Object.hasOwn(row, 'agentTerminalHandle') || !row.projection?.host?.kind) return false
      const handles = [row.agentTerminalHandle, row.resource?.terminalHandle].filter((value): value is string => !!value)
      if (handles.includes(terminal) || liveTerminal(handles, terminals) || row.projection.liveness?.verdict === 'live') return false
      if (row.projection.host.kind !== 'local' && row.terminalState !== 'released' &&
          row.projection.liveness?.verdict !== 'dead') return false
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
    return withOwnerLock(join(pathOf('state', repo), 'run-rebind.lock'), () => {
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
      const handles = [fresh.coordinator, still.registeredTerminal === terminal ? null : still.registeredTerminal]
        .filter((value): value is string => !!value)
      if (!vacantCoordinator(handles, terminal, terminals) || !noOtherAgents(run, terminal, terminals) || Date.now() >= deadline) return manual
      if (!canCoordinate(terminal, run) || Date.now() >= deadline) return manual
      const result = orcaJson<unknown>(['orchestration', 'run-use', '--id', run, '--from', terminal], { timeoutMs: timeout() })
      return result.ok ? `RUN-REBOUND ${run} 이 터미널에 다시 묶었다.` : manual
    }, { waitMs: 0 })
  } catch {
    return manual
  }
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8')) as { hook_event_name?: unknown; cwd?: unknown }
  if (input?.hook_event_name === 'SessionStart') {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd()
    const line = notice(mainCheckout(cwd))
    if (line) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line },
      }) + '\n')
    }
  }
} catch {
  // 세션 시작을 막지 않는다
}
