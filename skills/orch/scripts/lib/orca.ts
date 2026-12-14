// Orca CLI 호출의 한 벌이다. 실행 파일은 ORCA 환경 변수, 없으면 orca 다. ORCA_CLI_COMMAND 는 읽지 않는다.
//
// `orca orchestration worker-list` 를 부르는 쪽이 알아야 할 동작(worker-list --help 와 실제 Orca 에서 확인했다):
//   - --run 없이 부르면 부른 터미널에 묶인 Run 의 worker 만 온다. 응답의 scope.source 는 bound 다.
//     모든 Run 을 받았을 때만 all 이고, --run 을 주면 flag 다.
//   - ORCA_TERMINAL_HANDLE 을 환경에서 빼도 범위는 넓어지지 않는다. 그 변수가 없으면 Orca CLI 가 작업 디렉터리의
//     활성 터미널로 호출자를 정한다. 그래서 이 모듈은 그 변수를 빼는 방식으로 범위를 다루지 않는다.
//   - 한 번에 100행까지 온다. --limit 100 으로 부르고 page.nextCursor 가 있으면 --cursor <값> 으로 끝까지 이어 읽는다.
//     첫 페이지만 읽으면 다른 worker 를 놓친다.
//
// `orca orchestration ...` 는 Orca 1.4.246 부터 --full 없이 부르면 에이전트용으로 줄인 보기를 낸다(2026-11-02 실측).
// 줄인 보기는 키 이름이 다르고(worker.stage 대신 stage, from_handle 대신 from) 판정에 쓰는 값(dispatchStatus, workerState,
// resource, thread_id, created_at, run_id)을 빼며 본문을 200자로 자른다. orch 는 전체 기록의 키를 읽으므로
// orchestration 명령에는 늘 withFull 로 --full 을 붙인다. 붙이지 않으면 값이 빈 채로 판정이 엇나간다
// (띄운 worker 의 단계를 읽지 못해 abandon 하고 다시 띄우거나, 살아 있는 dispatch 를 끝난 것으로 본다).

import { resolve, sep } from 'node:path'
import { shQuote } from './py.ts'
import { isObject, objectOr } from '../core/json.ts'
import { run } from './proc.ts'
import type { RunOptions, RunResult } from './proc.ts'

export function orcaBin(): string {
  return process.env.ORCA || 'orca'
}

// orchestration 명령이면 --full 을 붙인 인자를 낸다. 실행 파일을 뺀 인자를 받는다. 이미 있으면 그대로 둔다
export function withFull(args: string[]): string[] {
  if (args[0] !== 'orchestration' || args.includes('--full')) return args
  return [...args, '--full']
}

export function orca(args: string[], opts?: RunOptions): RunResult {
  const current = args[0] === 'orchestration' && args[1] === 'run-current'
  const preflight = current ? terminalHandleHint(opts, true) : ''
  if (preflight) return { code: 1, stdout: '', stderr: preflight, timedOut: false }
  const done = run([orcaBin(), ...withFull(args)], opts)
  if (args[0] === 'orchestration' && /consumer_fenced/.test(done.stdout + done.stderr)) {
    let failed = done.code !== 0
    try {
      failed ||= objectOr(JSON.parse(done.stdout)).ok === false
    } catch {
      /* 일반 stderr 오류도 처리한다 */
    }
    const hint = failed ? terminalHandleHint(opts, false) : ''
    if (hint) return { ...done, stderr: `${failureDetail(done.stdout, done.stderr)}\n${hint}` }
  }
  return done
}

function connectedTerminals(opts?: RunOptions): Record<string, unknown>[] | null {
  const listed = run([orcaBin(), 'terminal', 'list', '--limit', '10000', '--json'], { ...opts, timeoutMs: 3_000 })
  if (listed.code !== 0) return null
  let body: Record<string, unknown>
  try {
    body = objectOr(JSON.parse(listed.stdout))
  } catch {
    return null
  }
  const result = objectOr(body.result)
  if (body.ok !== true || !Array.isArray(result.terminals) || result.truncated) return null
  return result.terminals.filter(isObject).filter((r) => typeof r.handle === 'string' && !!r.handle && r.connected === true && r.orphaned !== true)
}

function paneTerminals(rows: Record<string, unknown>[], pane?: string): Record<string, unknown>[] {
  if (!pane) return []
  return rows.filter((r) => typeof r.tabId === 'string' && typeof r.leafId === 'string' && `${r.tabId}:${r.leafId}` === pane)
}

export function agentPaneTerminal(): { handle: string; worktreePath: string | null } | null {
  const pane = process.env.ORCA_AGENT_PANE
  if (!pane) return null
  const rows = paneTerminals(connectedTerminals() ?? [], pane)
  if (rows.length !== 1) return null
  const row = rows[0]
  return { handle: String(row.handle), worktreePath: typeof row.worktreePath === 'string' ? row.worktreePath : null }
}

// 셸 핸들을 자동으로 바꾸거나 실패한 쓰기를 다시 보내지 않는다.
function terminalHandleHint(opts: RunOptions | undefined, exactOnly: boolean): string {
  const env = { ...process.env, ...opts?.env }
  const handle = env.ORCA_TERMINAL_HANDLE
  if (!handle || (exactOnly && !env.ORCA_AGENT_PANE && !env.ORCA_PANE_KEY)) return ''
  const rows = connectedTerminals(opts)
  if (!rows) return ''
  const agent = paneTerminals(rows, env.ORCA_AGENT_PANE)
  const exact = agent.length ? agent : paneTerminals(rows, env.ORCA_PANE_KEY)
  if (exact.length === 1) {
    if (exact[0].handle === handle) return ''
    return `TERMINAL-HANDLE-MISMATCH 셸 핸들 ${handle} 은 현재 창의 핸들이 아니다. 현재 창: ${exact[0].handle}. export ORCA_TERMINAL_HANDLE=${shQuote(String(exact[0].handle))} 로 고친 뒤 다시 실행한다`
  }
  if (exactOnly) return ''
  const cwd = resolve(opts?.cwd ?? process.cwd())
  const candidates = rows.filter((r) => typeof r.worktreePath === 'string' && (cwd === resolve(r.worktreePath) || cwd.startsWith(resolve(r.worktreePath) + sep)))
  if (!candidates.length) return 'TERMINAL-HANDLE-CHECK 셸 핸들과 현재 창의 연결을 확인하지 못했다. orca terminal list --limit 10000 --json 으로 현재 창의 핸들을 확인한다'
  return `TERMINAL-HANDLE-CHECK 셸 핸들 ${handle} 과 현재 창이 다를 수 있다. 작업 폴더의 핸들 후보: ${candidates.map((r) => r.handle).join(', ')}. orca terminal list --limit 10000 --json 으로 현재 창을 확인하고 ORCA_TERMINAL_HANDLE 을 고친다`
}

function brief(text: string): string {
  const line = text.trim()
  return line.length > 500 ? `${line.slice(0, 500)}...` : line
}

// --json 을 붙여 부르고 응답 봉투의 result 를 data 로 낸다. 봉투 전체가 아니다.
// 시간 초과여도 온전한 ok: true 와 result 가 있으면 성공이다. 그 밖의 비정상 종료는 실패이며,
// 시간 초과 실패에는 재조회 판단용 timedOut 을 붙인다. 종료 코드 124 만으로 시간 초과를 추측하지 않는다.
// rejected 는 시간 초과가 아닌데 파싱한 봉투가 ok: false 인 경우다. 종료 코드만 있거나 출력이 깨지면 붙이지 않는다.
export function orcaJson<T>(args: string[], opts?: RunOptions): { ok: true; data: T } | { ok: false; error: string; timedOut?: boolean; rejected?: boolean } {
  const command = `orca ${args.join(' ')}`
  const { done, envelope, parsed } = readEnvelope(args, opts)
  const envelopeObject = parsed && isObject(envelope) ? envelope : null
  const rejected = !done.timedOut && envelopeObject?.ok === false
  const completed = done.timedOut && envelopeObject?.ok === true && 'result' in envelopeObject
  if (done.code !== 0 && !completed) {
    const stderr = done.stderr
      .split('\n')
      .filter((line) => !line.startsWith('STALE-BUNDLE '))
      .join('\n')
    const detail = [brief(done.stdout), brief(stderr)].filter(Boolean).join(' ')
    return { ok: false, ...(done.timedOut ? { timedOut: true } : {}), ...(rejected ? { rejected: true } : {}), error: `${command} 가 종료 코드 ${done.code} 로 끝났다: ${detail}` }
  }
  if (!parsed) return { ok: false, error: `${command} 의 출력이 JSON 이 아니다: ${brief(done.stdout)}` }
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    return { ok: false, error: `${command} 의 응답이 봉투 객체가 아니다` }
  }
  const body = envelope as { ok?: unknown; result?: unknown; error?: unknown }
  if (body.ok === false) return { ok: false, rejected: true, error: `${command} 가 실패를 알렸다: ${brief([JSON.stringify(body.error ?? null), done.stderr].filter(Boolean).join(' '))}` }
  if (!('result' in body)) return { ok: false, error: `${command} 의 응답에 result 가 없다` }
  return { ok: true, data: body.result as T }
}

// Orca 에 등록된 저장소의 외부 워크트리 표시 설정(`orca repo show` 의 externalWorktreeVisibility). 못 읽으면 빈 문자열이다.
// `git worktree add` 로 만든 워크트리는 Orca 에게 외부 워크트리다. 이 값이 hide 면 Orca 가 숨겨 worker-start 가 그 경로를 찾지 못한다.
export function repoVisibility(repo: string): string {
  const got = orcaJson<{ repo?: { externalWorktreeVisibility?: unknown } } | null>(['repo', 'show', '--repo', `path:${repo}`])
  if (!got.ok) return ''
  const value = got.data?.repo?.externalWorktreeVisibility
  return typeof value === 'string' ? value : ''
}

// 저장소가 Orca 에 등록됐는지. `orca repo show` 가 repo_not_found 로 답하면 false, 읽지 못하면(Orca 가 꺼짐 같은 것) null 이다.
// 등록되지 않은 저장소의 워크트리는 Orca 가 알아보지 못해 worker-start 가 실패한다(2026-11-20 OCR.Metering).
export function repoRegistered(repo: string): boolean | null {
  const { done, envelope } = readEnvelope(['repo', 'show', '--repo', `path:${repo}`])
  const body = objectOr(envelope)
  if (done.code === 0 && body.ok === true) return true
  return objectOr(body.error).code === 'repo_not_found' ? false : null
}

// hide 일 때 사용자가 고를 조치. 설정은 사용자가 바꾼다. 명령이 스스로 바꾸면 사용자가 숨겨 둔 다른 워크트리까지 드러난다.
export function repoVisibilityActions(repo: string): string {
  return ['  1) Orca 화면에서 그 워크트리를 등록한다', `  2) orca repo set --repo path:${repo} --external-worktree-visibility show`].join('\n')
}

// 응답 봉투를 읽는 곳은 하나다. 호출자는 결과 반환과 예외 처리 중 기존 계약을 고른다.
function readEnvelope(args: string[], opts?: RunOptions): { done: RunResult; envelope: unknown; parsed: boolean } {
  const done = orca([...args, '--json'], opts)
  try {
    return { done, envelope: JSON.parse(done.stdout), parsed: true }
  } catch {
    return { done, envelope: null, parsed: false }
  }
}

// 실패 출력을 한 줄로 만든다. Orca 의 오류 봉투({ ok: false, error: { code, message } })면 `code: message` 이고,
// stderr 가 message 에 없는 말을 하면 뒤에 붙인다. 봉투가 아니면 stdout 과 stderr 를 한 줄로 합친다. 300자까지다.
// 줄바꿈으로 잘린 `{` 만 보이지 않게 하려는 것이다(2026-11-16 send-to-worker 의 「orca orchestration send 실패: {」)
export function failureDetail(stdout: string, stderr: string): string {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
  let error: Record<string, unknown> = {}
  try {
    error = objectOr(objectOr(JSON.parse(stdout)).error)
  } catch {
    /* 봉투가 아니다 */
  }
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? flat(error.message) : ''
  const head = [code, message].filter(Boolean).join(': ')
  const extra = flat(stderr)
  const text = !head ? flat(stdout + stderr) : extra && !(message && extra.includes(message)) ? `${head} ${extra}` : head
  return Array.from(text).slice(0, 300).join('')
}

// send-to-worker 가 쓰던 엄격한 ok 검사와 오류 본문을 보존한다.
export function orcaJsonOrThrow(args: string[], options: { failure?: (message: string, structured: boolean) => Error; run?: RunOptions } = {}): Record<string, any> {
  const { done, envelope } = readEnvelope(args, options.run)
  const body = objectOr(envelope)
  if (done.code !== 0 || !isObject(envelope) || !body.ok) {
    const detail = failureDetail(done.stdout, done.stderr)
    const message = `orca ${args.slice(0, 2).join(' ')} 실패: ${detail}`
    throw options.failure ? options.failure(message, body.ok === false && !!objectOr(body.error).code) : new Error(message)
  }
  return objectOr(body.result)
}

// 기존 호출자의 종료 코드·결과·예외 계약을 같은 닫기 명령에 연결한다.
type CloseOptions = RunOptions & { checkResponse?: boolean; extraArgs?: string[] }
type OrcaResult = { ok: true; data: unknown } | { ok: false; error: string }
type OrcaFailure = (message: string, structured: boolean) => Error
export function closeTerminal(handle: string, options: CloseOptions & { mode: 'result' }): OrcaResult
export function closeTerminal(handle: string, options: CloseOptions & { mode: 'throw'; failure?: OrcaFailure }): Record<string, any>
export function closeTerminal(handle: string, options?: CloseOptions): boolean
export function closeTerminal(handle: string, options: CloseOptions & { mode?: 'result' | 'throw'; failure?: OrcaFailure } = {}): boolean | OrcaResult | Record<string, any> {
  const { checkResponse = true, extraArgs = [], mode, failure, ...runOptions } = options
  const args = ['terminal', 'close', '--terminal', handle, ...extraArgs]
  if (mode === 'result') return orcaJson(args, runOptions)
  if (mode === 'throw') return orcaJsonOrThrow(args, { failure, run: runOptions })
  return checkResponse ? orcaJson(args, runOptions).ok : orca([...args, '--json'], runOptions).code === 0
}
