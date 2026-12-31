// Orca CLI 호출의 한 벌이다. 실행 파일은 ORCA 환경 변수, 없으면 orca 다. ORCA_CLI_COMMAND 는 읽지 않는다.
// PATH 의 orca 가 두 맥 경계의 래퍼면 래퍼 프로세스 없이 이 프로세스에서 판정한다. 불러오면 등록되는 multi-mac/orca-direct.ts 가 맡는다.
//
// `orca orchestration worker-list` 를 부르는 쪽이 알아야 할 동작(worker-list --help 와 실제 Orca 에서 확인했다):
//   - --run 없이 부르면 부른 터미널에 묶인 Run 의 worker 만 온다. 응답의 scope.source 는 bound 다.
//     모든 Run 을 받았을 때만 all 이고, --run 을 주면 flag 다.
//   - ORCA_TERMINAL_HANDLE 을 환경에서 빼도 범위는 넓어지지 않는다. 그 변수가 없으면 Orca CLI 가 작업 디렉터리의
//     활성 터미널로 호출자를 정한다. 그래서 이 모듈은 그 변수를 빼는 방식으로 범위를 다루지 않는다.
//     모든 Run 의 최신 목록이 필요한 lib/worker/newest-dispatches.ts 만 터미널 변수를 모두 빼고 / 에서 부르며, 답이 all 인지 확인한다.
//   - 한 번에 100행까지 온다. --limit 100 으로 부르고 page.nextCursor 가 있으면 --cursor <값> 으로 끝까지 이어 읽는다.
//     첫 페이지만 읽으면 다른 worker 를 놓친다.
//
// `orca orchestration ...` 는 Orca 1.4.246 부터 --full 없이 부르면 에이전트용으로 줄인 보기를 낸다(2026-11-02 실측).
// 줄인 보기는 키 이름이 다르고(worker.stage 대신 stage, from_handle 대신 from) 판정에 쓰는 값(dispatchStatus, workerState,
// resource, thread_id, created_at, run_id)을 빼며 본문을 200자로 자른다. orch 는 전체 기록의 키를 읽으므로
// orchestration 명령에는 늘 withFull 로 --full 을 붙인다. 붙이지 않으면 값이 빈 채로 판정이 엇나간다
// (띄운 worker 의 단계를 읽지 못해 abandon 하고 다시 띄우거나, 살아 있는 dispatch 를 끝난 것으로 본다).
//
// 제목, 본문, 질문처럼 자유로운 글은 무엇으로 시작하든 값으로 넘어가야 한다. Orca(1.4.320)는 `--` 로 시작하는 다음 인자를
// 값이 아니라 옵션으로 읽어 `Unknown flag` 로 거절한다. 원격 인스턴스 경계 판정(lib/distribution/multi-mac-policy.ts 의 orcaCall)은
// `-` 하나로 시작하는 다음 인자도 값으로 읽지 않는다. 그래서 값이 `-` 로 시작하면 `--이름=값` 한 인자로 합치고,
// 그 밖의 값은 두 인자 그대로 둔다. 부르는 쪽은 늘 두 인자로 적고 withFull 이나 orca() 를 거친다.

import "./multi-mac/orca-direct.ts"
import { resolve, sep } from "node:path"
import { shQuote } from "./py.ts"
import { isObject, objectOr } from "../core/json.ts"
import { noteRejection } from "./orca-rejected-flags.ts"
import { run, runAsync, watchFailures } from "./proc.ts"
import type { RunOptions, RunResult } from "./proc.ts"
import { hasFrom, pickLiveHandle, readConnected, rememberHandle, runToRebind, senderRejection, type ListedRun } from "./terminal-rebind.ts"

export function orcaBin(): string {
  return process.env.ORCA || "orca"
}

// orca() 를 거치지 않고 orcaBin() 을 run, runAsync 로 바로 부르는 호출의 거절도 함께 적는다
watchFailures({ bin: orcaBin, seen: noteRejection })

// 값이 자유로운 글인 Orca 옵션
const TEXT_OPTIONS: ReadonlySet<string> = new Set(["--subject", "--body", "--question", "--options"])

function joinDashText(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (TEXT_OPTIONS.has(args[i]) && args[i + 1]?.startsWith("-")) out.push(`${args[i]}=${args[++i]}`)
    else out.push(args[i])
  }
  return out
}

// Orca 에 넘길 꼴로 고친다. 실행 파일을 뺀 인자를 받는다. `-` 로 시작하는 글은 합치고(머리 주석),
// orchestration 명령에는 --full 을 한 번 붙인다
export function withFull(args: string[]): string[] {
  const joined = joinDashText(args)
  if (joined[0] !== "orchestration" || joined.includes("--full")) return joined
  return [...joined, "--full"]
}

// `--from` 을 받는 orchestration 명령(Orca 1.4.321 의 `orca agent-context --json`). 없는 명령에 붙이면 `Unknown flag --from` 으로 거절된다.
// 나머지 명령의 명의는 ORCA_TERMINAL_HANDLE 로만 준다
const TAKES_FROM: ReadonlySet<string> = new Set(
  "ask deny dispatch dispatch-show gate-create gate-list gate-resolve reply run-create run-current run-use send task-create task-list task-update worker-start".split(" "),
)

// asTerminal 은 그 터미널 명의로 한 번만 부른다. 거절돼도 핸들을 바꾸거나, run-use 로 Run 을 옮기거나, 다시 보내지 않는다.
// `--from` 을 받지 않는 명령에서 `--from` 대신 쓴다
export type OrcaOptions = RunOptions & { asTerminal?: string }

// orca() 와 비동기 조회가 같은 인자를 쓰게 한다. 다시 묶기는 orca() 에만 있다
function prepareOrca(
  given: string[],
  options?: OrcaOptions,
): {
  args: string[]
  asTerminal: string | undefined
  call: { args: string[]; opts?: RunOptions; handle?: string }
  argv: string[]
} {
  const { asTerminal, ...rest } = options ?? {}
  const opts: RunOptions | undefined = asTerminal ? { ...rest, env: { ...rest.env, ORCA_TERMINAL_HANDLE: asTerminal } } : options
  // 아래의 --from, --run 확인이 `-` 로 시작하는 글을 옵션으로 읽지 않게 먼저 합친다
  const args = joinDashText(given)
  const call = asTerminal ? { args, opts } : steerRunCurrent(args, opts)
  return { args, asTerminal, call, argv: [orcaBin(), ...withFull(call.args)] }
}

export function orca(given: string[], options?: OrcaOptions): RunResult {
  const { args, asTerminal, call, argv } = prepareOrca(given, options)
  const previous = process.env.ORCA_TERMINAL_HANDLE
  const done = run(argv, call.opts)
  if (!senderRejection(done.stdout, done.stderr, done.code)) {
    if (call.handle) rememberHandle(call.handle)
    return done
  }
  // 루프와, 이미 명의를 정한 호출은 핸들을 바꾸거나 다시 보내지 않는다.
  if (asTerminal || process.env.ORCH_LOOP_BOUND || hasFrom(args)) return withHandleHint(done, call.opts)
  return rebindAndRetry(call.args, call.opts, previous) ?? withHandleHint(done, call.opts)
}

// pane 이 환경 핸들과 다르면 run-current 를 그 창의 핸들로 부른다. 거절되기 전에는 run-use 하지 않는다.
function steerRunCurrent(args: string[], opts?: RunOptions): { args: string[]; opts?: RunOptions; handle?: string } {
  if (args[0] !== "orchestration" || args[1] !== "run-current" || hasFrom(args) || process.env.ORCH_LOOP_BOUND) return { args, opts }
  const env = { ...process.env, ...opts?.env }
  // 작업 폴더만 맞는 터미널은 거절된 뒤에 고친다. 창을 모르면 목록을 묻지 않는다.
  if (!env.ORCA_AGENT_PANE && !env.ORCA_PANE_KEY) return { args, opts }
  const cwd = opts?.cwd ?? process.cwd()
  const pick = pickLiveHandle(readConnected(opts), env, cwd)
  if (pick.kind !== "replace" || pick.via !== "pane") return { args, opts }
  return {
    args: [...args, "--from", pick.handle],
    opts: { ...opts, env: { ...opts?.env, ORCA_TERMINAL_HANDLE: pick.handle } },
    handle: pick.handle,
  }
}

// 거절된 호출을 살아 있는 터미널 하나로 한 번만 다시 보낸다. 그 터미널이 이미 맞으면 진짜 거절이라 다시 보내지 않는다.
function rebindAndRetry(args: string[], opts: RunOptions | undefined, previous: string | undefined): RunResult | null {
  const cwd = opts?.cwd ?? process.cwd()
  const quick = { ...opts, timeoutMs: 3_000 }
  const rows = readConnected(quick)
  const pick = pickLiveHandle(rows, { ...process.env, ...opts?.env, ORCA_TERMINAL_HANDLE: previous }, cwd)
  if (pick.kind !== "replace") return null
  const handle = pick.handle
  const connected = new Set((rows ?? []).map((row) => String(row.handle)))
  const candidate = runToRebind(listedRuns(quick, handle), args, handle, connected, { cwd, previous })
  const child = { ...opts, env: { ...opts?.env, ORCA_TERMINAL_HANDLE: handle } }
  // 목록만으로는 worker 와 dispatch 를 모른다. 그 터미널이 이미 다른 Run 에 묶여 있으면 run-use 하지 않는다.
  const runId = candidate && !replacementHeld(quick, handle, candidate) ? candidate : null
  if (runId) run([orcaBin(), ...withFull(["orchestration", "run-use", "--id", runId, "--from", handle, "--json"])], quick)
  if (!runId && hasFrom(args)) return null
  rememberHandle(handle)
  const named = hasFrom(args) || args[0] !== "orchestration" || !TAKES_FROM.has(args[1])
  const retry = named ? args : [...args, "--from", handle]
  return run([orcaBin(), ...withFull(retry)], child)
}

function envelopeResult(done: RunResult): Record<string, unknown> | null {
  if (done.code !== 0) return null
  try {
    const body = objectOr(JSON.parse(done.stdout))
    if (body.ok !== true) return null
    return objectOr(body.result)
  } catch {
    return null
  }
}

// 교체 터미널의 현재 Run. 실패하거나 묶인 Run 을 못 읽으면 undefined 라서 run-use 하지 않는다.
function currentRunOf(opts: RunOptions, handle: string): string | null | undefined {
  const result = envelopeResult(run([orcaBin(), ...withFull(["orchestration", "run-current", "--from", handle, "--json"])], opts))
  if (!result) return undefined
  const nested = objectOr(result.run)
  const id = nested.id ?? result.runId
  if (typeof id === "string" && id) return id
  if (result.run === null || result.runId === null) return null
  return undefined
}

// --peek 는 메시지를 읽음 처리하지 않고 이 터미널의 dispatch 를 돌려준다. 조회가 실패하면 undefined.
function dispatchOf(opts: RunOptions, handle: string): { id: string | null; run: string | null } | undefined {
  const result = envelopeResult(run([orcaBin(), ...withFull(["orchestration", "check", "--terminal", handle, "--peek", "--types", "question", "--json"])], opts))
  if (!result) return undefined
  const id = typeof result.dispatchId === "string" ? result.dispatchId.trim() : ""
  const bound = typeof result.runId === "string" ? result.runId.trim() : ""
  return { id: id || null, run: bound || null }
}

// 이 터미널이 그 Run 의 worker 인지. 목록을 끝까지 확인하지 못하면 undefined 라서 run-use 하지 않는다.
function terminalWorksOn(opts: RunOptions, handle: string, runId: string): boolean | undefined {
  const seen = new Set<string>()
  let cursor: string | null = null
  for (let page = 0; page < 20; page++) {
    const args = ["orchestration", "worker-list", "--run", runId, "--limit", "100", ...(cursor ? ["--cursor", cursor] : []), "--json"]
    const result = envelopeResult(run([orcaBin(), ...withFull(args)], opts))
    const workers = result?.workers
    if (!result || !Array.isArray(workers) || (Array.isArray(result.warnings) && result.warnings.length > 0)) return undefined
    for (const row of workers) {
      if (!isObject(row) || !Object.hasOwn(row, "agentTerminalHandle")) return undefined
      if (row.agentTerminalHandle === handle || objectOr(row.resource).terminalHandle === handle) return true
    }
    const info = objectOr(result.page)
    const next = info.nextCursor
    if (next === undefined || next === null || next === "") return info.hasMore === true ? undefined : false
    if (typeof next !== "string" || seen.has(next)) return undefined
    seen.add(next)
    cursor = next
  }
  return undefined
}

// 고른 터미널이 이미 Run, dispatch, worker 에 속하면 true. 확인하지 못해도 true 다.
function replacementHeld(opts: RunOptions, handle: string, candidate: string): boolean {
  const current = currentRunOf(opts, handle)
  if (current === undefined || current) return true
  const dispatch = dispatchOf(opts, handle)
  if (!dispatch || dispatch.id) return true
  if (dispatch.run && dispatch.run !== candidate) return true
  return terminalWorksOn(opts, handle, candidate) !== false
}

function listedRuns(opts: RunOptions, handle: string): ListedRun[] | null {
  const as = { ...opts, env: { ...opts.env, ORCA_TERMINAL_HANDLE: handle } }
  const listed: ListedRun[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  for (let page = 0; page < 20; page++) {
    const args = ["orchestration", "run-list", "--limit", "100", ...(cursor ? ["--cursor", cursor] : []), "--json"]
    const done = run([orcaBin(), ...withFull(args)], as)
    let body: Record<string, unknown>
    try {
      body = objectOr(JSON.parse(done.stdout))
    } catch {
      return null
    }
    const result = objectOr(body.result)
    if (done.code !== 0 || body.ok !== true || !Array.isArray(result.runs)) return null
    for (const row of result.runs) {
      if (!isObject(row) || typeof row.id !== "string" || !row.id) continue
      const coordinator = row.coordinator_handle
      listed.push({ id: row.id, coordinator: typeof coordinator === "string" && coordinator ? coordinator : null })
    }
    const next = result.nextCursor
    if (next === undefined || next === null || next === "") return listed
    if (typeof next !== "string" || seen.has(next)) return null
    seen.add(next)
    cursor = next
  }
  return null
}

function connectedTerminals(opts?: RunOptions): Record<string, unknown>[] | null {
  return readConnected(opts)
}

function withHandleHint(done: RunResult, opts?: RunOptions): RunResult {
  const hint = terminalHandleHint(opts)
  if (!hint) return done
  return { ...done, stderr: `${failureDetail(done.stdout, done.stderr)}\n${hint}` }
}

function paneTerminals(rows: Record<string, unknown>[], pane?: string): Record<string, unknown>[] {
  if (!pane) return []
  return rows.filter((r) => typeof r.tabId === "string" && typeof r.leafId === "string" && `${r.tabId}:${r.leafId}` === pane)
}

export function agentPaneTerminal(): { handle: string; worktreePath: string | null; agentIdentity: string | null } | null {
  const pane = process.env.ORCA_AGENT_PANE
  if (!pane) return null
  const rows = paneTerminals(connectedTerminals() ?? [], pane)
  if (rows.length !== 1) return null
  const row = rows[0]
  return {
    handle: String(row.handle),
    worktreePath: typeof row.worktreePath === "string" ? row.worktreePath : null,
    agentIdentity: typeof row.agentIdentity === "string" ? row.agentIdentity : null,
  }
}

// 터미널을 하나로 못 고를 때 안내만 한다. 하나면 orca() 가 핸들을 고치고 한 번 다시 보낸다.
function terminalHandleHint(opts: RunOptions | undefined): string {
  const env = { ...process.env, ...opts?.env }
  const handle = env.ORCA_TERMINAL_HANDLE
  if (!handle) return ""
  const rows = connectedTerminals(opts)
  if (!rows) return ""
  const agent = paneTerminals(rows, env.ORCA_AGENT_PANE)
  const exact = agent.length ? agent : paneTerminals(rows, env.ORCA_PANE_KEY)
  if (exact.length === 1) {
    if (exact[0].handle === handle) return ""
    return `TERMINAL-HANDLE-MISMATCH 셸 핸들 ${handle} 은 현재 창의 핸들이 아니다. 현재 창: ${exact[0].handle}. export ORCA_TERMINAL_HANDLE=${shQuote(String(exact[0].handle))} 로 고친 뒤 다시 실행한다`
  }
  const cwd = resolve(opts?.cwd ?? process.cwd())
  const candidates = rows.filter((r) => typeof r.worktreePath === "string" && (cwd === resolve(r.worktreePath) || cwd.startsWith(resolve(r.worktreePath) + sep)))
  if (!candidates.length) return "TERMINAL-HANDLE-CHECK 셸 핸들과 현재 창의 연결을 확인하지 못했다. orca terminal list --limit 10000 --json 으로 현재 창의 핸들을 확인한다"
  return `TERMINAL-HANDLE-CHECK 셸 핸들 ${handle} 과 현재 창이 다를 수 있다. 작업 폴더의 핸들 후보: ${candidates.map((r) => r.handle).join(", ")}. orca terminal list --limit 10000 --json 으로 현재 창을 확인하고 ORCA_TERMINAL_HANDLE 을 고친다`
}

function brief(text: string): string {
  const line = text.trim()
  return line.length > 500 ? `${line.slice(0, 500)}...` : line
}

// Orca 오류 봉투의 `code: message` 한 줄. 봉투가 아니면 빈 문자열이다
function errorHead(envelope: unknown): string {
  const error = objectOr(objectOr(envelope).error)
  const parts = [error.code, error.message].filter((part): part is string => typeof part === "string" && part !== "")
  return parts.join(": ").replace(/\s+/g, " ")
}

// orca 를 실행하지 않고 끝난 결과인가. 두 맥 경계의 거부(126)와 실행 파일 없음(127)이다.
// 자식이 스스로 126 이나 127 로 끝날 수도 있어, 띄우지 않은 쪽이 쓰는 문구(multi-mac/orca-wrapper.ts 의 route 와 launchError, proc.ts 의 spawnFailure)까지 본다
function neverRan(done: RunResult): boolean {
  if (done.timedOut || (done.code !== 126 && done.code !== 127) || done.stdout.trim()) return false
  const first = done.stderr.split("\n").find((line) => !line.startsWith("STALE-BUNDLE ")) ?? ""
  return first.startsWith("orch 두 맥 경계: ") || first.startsWith(`${orcaBin()} 를 실행하지 못했다: `)
}

type OrcaData<T> = { ok: true; data: T } | { ok: false; error: string; timedOut?: boolean; rejected?: boolean; rejectionCode?: string; notRun?: boolean }

function readStdout(done: RunResult): { envelope: unknown; parsed: boolean } {
  try {
    return { envelope: JSON.parse(done.stdout), parsed: true }
  } catch {
    return { envelope: null, parsed: false }
  }
}

// 응답 봉투의 result 를 data 로 낸다. 봉투 전체가 아니다.
// 시간 초과여도 온전한 ok: true 와 result 가 있으면 성공이다. 그 밖의 비정상 종료는 실패이며,
// 시간 초과 실패에는 재조회 판단용 timedOut 을 붙인다. 종료 코드 124 만으로 시간 초과를 추측하지 않는다.
// rejected 는 Orca 가 동작을 거절한 경우다. 시간 초과, 깨진 응답, 열기 결과를 모른다는 봉투는 거절로 보지 않는다.
// notRun 은 orca 를 실행하지 않고 끝난 경우다(neverRan). 쓰기 명령이면 아무것도 바뀌지 않았다.
function interpretOrcaJson<T>(args: string[], done: RunResult, envelope: unknown, parsed: boolean): OrcaData<T> {
  const command = `orca ${args.join(" ")}`
  const envelopeObject = parsed && isObject(envelope) ? envelope : null
  // 이유가 보낸 글 뒤에만 있으면 첫 줄이나 앞부분만 보는 호출자에게 잘린다. Orca 의 코드와 메시지는 맨 앞에도 둔다
  const head = errorHead(envelope)
  const lead = head ? `${head}. ` : ""
  const code = objectOr(envelopeObject?.error).code
  const rejected = !done.timedOut && envelopeObject?.ok === false && code !== "agent_session_operation_unknown"
  const rejection = rejected ? { rejected: true, ...(typeof code === "string" ? { rejectionCode: code } : {}) } : {}
  const completed = done.timedOut && envelopeObject?.ok === true && "result" in envelopeObject
  if (done.code !== 0 && !completed) {
    const stderr = done.stderr
      .split("\n")
      .filter((line) => !line.startsWith("STALE-BUNDLE "))
      .join("\n")
    const detail = [brief(done.stdout), brief(stderr)].filter(Boolean).join(" ")
    return {
      ok: false,
      ...(done.timedOut ? { timedOut: true } : {}),
      ...rejection,
      ...(neverRan(done) ? { notRun: true } : {}),
      error: `${lead}${command} 가 종료 코드 ${done.code} 로 끝났다: ${detail}`,
    }
  }
  if (!parsed) return { ok: false, error: `${command} 의 출력이 JSON 이 아니다: ${brief(done.stdout)}` }
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    return { ok: false, error: `${command} 의 응답이 봉투 객체가 아니다` }
  }
  const body = envelope as { ok?: unknown; result?: unknown; error?: unknown }
  if (body.ok === false) return { ok: false, ...rejection, error: `${lead}${command} 가 실패를 알렸다: ${brief([JSON.stringify(body.error ?? null), done.stderr].filter(Boolean).join(" "))}` }
  if (!("result" in body)) return { ok: false, error: `${command} 의 응답에 result 가 없다` }
  return { ok: true, data: body.result as T }
}

// --json 을 붙여 부르고 응답 봉투의 result 를 data 로 낸다. 계약은 interpretOrcaJson 이다.
export function orcaJson<T>(args: string[], opts?: OrcaOptions): OrcaData<T> {
  const { done, envelope, parsed } = readEnvelope(args, opts)
  return interpretOrcaJson(args, done, envelope, parsed)
}

export function terminalResult<T>(args: string[], done: RunResult): OrcaData<T> {
  const { envelope, parsed } = readStdout(done)
  return interpretOrcaJson(args, done, envelope, parsed)
}

// orcaJson 과 같은 봉투를 비동기로 읽는다. 거절돼도 핸들을 다시 묶지 않는다.
// 상주 루프는 ORCH_LOOP_BOUND 라 orca() 도 거절 뒤에 다시 묶지 않으므로, 루프의 조회 결과는 같다.
export async function orcaJsonAsync<T>(args: string[], opts?: OrcaOptions): Promise<OrcaData<T>> {
  const { argv, call } = prepareOrca([...args, "--json"], opts)
  const done = await runAsync(argv, call.opts)
  const { envelope, parsed } = readStdout(done)
  return interpretOrcaJson(args, done, envelope, parsed)
}

// Orca 에 등록된 저장소의 외부 워크트리 표시 설정(`orca repo show` 의 externalWorktreeVisibility). 못 읽으면 빈 문자열이다.
// `git worktree add` 로 만든 워크트리는 Orca 에게 외부 워크트리다. 이 값이 hide 면 Orca 가 숨겨 worker-start 가 그 경로를 찾지 못한다.
export function repoVisibility(repo: string): string {
  const got = orcaJson<{ repo?: { externalWorktreeVisibility?: unknown } } | null>(["repo", "show", "--repo", `path:${repo}`])
  if (!got.ok) return ""
  const value = got.data?.repo?.externalWorktreeVisibility
  return typeof value === "string" ? value : ""
}

// 저장소가 Orca 에 등록됐는지. `orca repo show` 가 repo_not_found 로 답하면 false, 읽지 못하면(Orca 가 꺼짐 같은 것) null 이다.
// 등록되지 않은 저장소의 워크트리는 Orca 가 알아보지 못해 worker-start 가 실패한다(2026-11-20 OCR.Metering).
export function repoRegistered(repo: string): boolean | null {
  const { done, envelope } = readEnvelope(["repo", "show", "--repo", `path:${repo}`])
  const body = objectOr(envelope)
  if (done.code === 0 && body.ok === true) return true
  return objectOr(body.error).code === "repo_not_found" ? false : null
}

// hide 일 때 사용자가 고를 조치. 설정은 사용자가 바꾼다. 명령이 스스로 바꾸면 사용자가 숨겨 둔 다른 워크트리까지 드러난다.
export function repoVisibilityActions(repo: string): string {
  return ["  1) Orca 화면에서 그 워크트리를 등록한다", `  2) orca repo set --repo path:${repo} --external-worktree-visibility show`].join("\n")
}

// 응답 봉투를 읽는 곳은 하나다. 호출자는 결과 반환과 예외 처리 중 기존 계약을 고른다.
function readEnvelope(args: string[], opts?: OrcaOptions): { done: RunResult; envelope: unknown; parsed: boolean } {
  const done = orca([...args, "--json"], opts)
  return { done, ...readStdout(done) }
}

// 실패 출력을 한 줄로 만든다. Orca 의 오류 봉투({ ok: false, error: { code, message } })면 `code: message` 이고,
// stderr 가 message 에 없는 말을 하면 뒤에 붙인다. 봉투가 아니면 stdout 과 stderr 를 한 줄로 합친다. 300자까지다.
// 줄바꿈으로 잘린 `{` 만 보이지 않게 하려는 것이다(2026-11-16 send-to-worker 의 「orca orchestration send 실패: {」)
export function failureDetail(stdout: string, stderr: string): string {
  const flat = (text: string) => text.replace(/\s+/g, " ").trim()
  let error: Record<string, unknown> = {}
  try {
    error = objectOr(objectOr(JSON.parse(stdout)).error)
  } catch {
    /* 봉투가 아니다 */
  }
  const code = typeof error.code === "string" ? error.code : ""
  const message = typeof error.message === "string" ? flat(error.message) : ""
  const head = [code, message].filter(Boolean).join(": ")
  const extra = flat(stderr)
  const text = !head ? flat(stdout + stderr) : extra && !(message && extra.includes(message)) ? `${head} ${extra}` : head
  return Array.from(text).slice(0, 300).join("")
}

// send-to-worker 가 쓰던 엄격한 ok 검사와 오류 본문을 보존한다.
export function orcaJsonOrThrow(args: string[], options: { failure?: (message: string, structured: boolean) => Error; run?: RunOptions } = {}): Record<string, any> {
  const { done, envelope } = readEnvelope(args, options.run)
  const body = objectOr(envelope)
  if (done.code !== 0 || !isObject(envelope) || !body.ok) {
    const detail = failureDetail(done.stdout, done.stderr)
    const message = `orca ${args.slice(0, 2).join(" ")} 실패: ${detail}`
    throw options.failure ? options.failure(message, body.ok === false && !!objectOr(body.error).code) : new Error(message)
  }
  return objectOr(body.result)
}

// 기존 호출자의 종료 코드·결과·예외 계약을 같은 닫기 명령에 연결한다.
type CloseOptions = RunOptions & { checkResponse?: boolean; extraArgs?: string[] }
type OrcaResult = { ok: true; data: unknown } | { ok: false; error: string }
type OrcaFailure = (message: string, structured: boolean) => Error

export function closeTerminal(handle: string, options: CloseOptions & { mode: "result" }): OrcaResult
export function closeTerminal(handle: string, options: CloseOptions & { mode: "throw"; failure?: OrcaFailure }): Record<string, any>
export function closeTerminal(handle: string, options?: CloseOptions): boolean
export function closeTerminal(handle: string, options: CloseOptions & { mode?: "result" | "throw"; failure?: OrcaFailure } = {}): boolean | OrcaResult | Record<string, any> {
  const { checkResponse = true, extraArgs = [], mode, failure, ...runOptions } = options
  const args = ["terminal", "close", "--terminal", handle, ...extraArgs]
  if (mode === "result") return orcaJson(args, runOptions)
  if (mode === "throw") return orcaJsonOrThrow(args, { failure, run: runOptions })
  return checkResponse ? orcaJson(args, runOptions).ok : orca([...args, "--json"], runOptions).code === 0
}
