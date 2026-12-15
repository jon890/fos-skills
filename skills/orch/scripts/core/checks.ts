// CI 롤업에서 지금 실행을 고르고 실패, 진행 중, 미등장 체크를 판단한다.

import type { RequiredRule } from './config-keys.ts'

// 실패로 보는 체크 실행의 결론과 커밋 상태 값이다.
export const FAILED_CONCLUSIONS: readonly string[] = ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']
export const FAILED_STATES: readonly string[] = ['FAILURE', 'ERROR']

export type CiCheck = { name: string; status: string | null; conclusion: string | null; url: string | null }
export type CiState = { state: 'passed' | 'failed' | 'pending'; checks: CiCheck[] }

function field(row: Record<string, unknown>, key: string): string | null {
  const value = row[key]
  return typeof value === 'string' ? value : null
}

// 롤업 행의 이름. 체크 실행은 name, 커밋 상태는 context 다.
export function checkName(row: Record<string, unknown>): string | null {
  return field(row, 'name') ?? field(row, 'context')
}

function failedRow(row: Record<string, unknown>): boolean {
  return FAILED_CONCLUSIONS.includes(field(row, 'conclusion') ?? '') || FAILED_STATES.includes(field(row, 'state') ?? '')
}

// 체크 실행은 status 가 COMPLETED 가 아니면, 커밋 상태는 state 가 PENDING 이나 EXPECTED 면 아직이다
function pendingRow(row: Record<string, unknown>): boolean {
  const state = field(row, 'state')
  return (field(row, 'status') ?? 'COMPLETED') !== 'COMPLETED' || state === 'PENDING' || state === 'EXPECTED'
}

// ciState 가 낸 체크가 실패인가. status 는 체크 실행의 status 나 커밋 상태의 state 다. 체크 실행의 status 에는 FAILURE, ERROR 가 없다
export function failedCheck(check: CiCheck): boolean {
  return FAILED_CONCLUSIONS.includes(check.conclusion ?? '') || FAILED_STATES.includes(check.status ?? '')
}

// 실패한 체크가 모두 CANCELLED 인가. 코디네이터가 CI 를 일부러 취소하면 코드 실패가 아니라서 worker 에게 고치라고 보내지 않는다
export function cancelledOnly(failed: readonly CiCheck[]): boolean {
  return failed.length > 0 && failed.every((check) => check.conclusion === 'CANCELLED' && !FAILED_STATES.includes(check.status ?? ''))
}

// gh 는 commits(last:1) 의 롤업을 낸다. HEAD 와 같은 응답에서 읽고 도중의 push 는 호출자가 막는다.
// 같은 워크플로와 이름의 더 새 실행이 확인되면 이전 실행을 뺀다. 시각을 모르면 실패를 숨기지 않는다.
// runs(headRuns 의 실행 목록)를 주면 새 실행에 밀려 취소된 실행의 체크는 다른 행을 빼지 못한다. 그 실행의 always() 후속 job 은
// 새 실행의 job 보다 늦게 시작할 수 있다. 취소 판정은 같은 이름을 줄이기 전 롤업에서 후속 실행의 결과가 들어왔는지 확인한다.
// 앞 run 을 재실행하면 실행 결론이 새 attempt 의 것이라 cancelled 가 아니고, 시작 시각으로 고른다.
export function currentChecks(rollup: unknown, head?: string, runs: readonly HeadRun[] = []): Record<string, unknown>[] {
  const rows = headCheckRows(rollup, head)
  const workflow = (row: Record<string, unknown>): string | null => {
    const flat = field(row, 'workflowName')
    if (flat) return flat
    const suite = row.checkSuite as { workflowRun?: { workflow?: { name?: unknown } } } | null
    const name = suite?.workflowRun?.workflow?.name
    return typeof name === 'string' && name ? name : null
  }
  const sameSource = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => {
    const left = workflow(a),
      right = workflow(b)
    return (left !== null && left === right) || (left === null && right === null && !!field(a, 'context') && !!field(b, 'context'))
  }
  const started = (row: Record<string, unknown>): number => {
    const value = field(row, 'startedAt') ?? ''
    return value.startsWith('0001-') ? Number.NaN : Date.parse(value)
  }
  const superseded = (row: Record<string, unknown>): boolean => cancelledRow(row, runs) && newerRuns(row, runs).length > 0
  const latest = rows.filter((row) => !rows.some((newer) => sameSource(row, newer) && !!checkName(row) && checkName(newer) === checkName(row) && started(newer) > started(row) && !superseded(newer)))
  return runs.length > 0 ? supersedeCancelled(latest, runs, rows) : latest
}

export function headCheckRows(rollup: unknown, head?: string): Record<string, unknown>[] {
  return (Array.isArray(rollup) ? rollup : [])
    .filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && !Array.isArray(row))
    .filter((row) => !head || !field(row, 'headSha') || field(row, 'headSha') === head)
}

// 같은 HEAD 의 Actions 워크플로 실행이다. GET repos/<slug>/actions/runs?head_sha=<HEAD> 의 workflow_runs 에서 읽는다.
// conclusion 은 실행의 결론(cancelled 같은 소문자 값)이다. 아직 끝나지 않았으면 null 이고 읽지 않았으면 없다
export type HeadRun = { id: number; workflowId: number; status: string; conclusion?: string | null; updatedAt?: string }

// 체크의 Actions run id 와 job id. URL 이 Actions 실행이 아니면 null 이다
export function actionsIds(url: string | null): { run: number; job: number | null } | null {
  const match = /\/actions\/runs\/([0-9]+)(?:\/job\/([0-9]+))?/u.exec(url ?? '')
  return match ? { run: Number(match[1]), job: match[2] ? Number(match[2]) : null } : null
}

// 롤업에 취소되거나 실패한 Actions 체크가 있는가. 있을 때만 실행 목록을 읽어 조회를 아낀다.
// 실패한 체크도 본다. 새 실행에 밀려 취소된 실행의 always() 후속 job 은 CANCELLED 가 아니라 FAILURE 로 끝난다
export function hasCancelled(rows: unknown): boolean {
  return (
    Array.isArray(rows) &&
    rows.some(
      (row) =>
        typeof row === 'object' &&
        row !== null &&
        FAILED_CONCLUSIONS.includes(field(row as Record<string, unknown>, 'conclusion') ?? '') &&
        actionsIds(field(row as Record<string, unknown>, 'detailsUrl')) !== null,
    )
  )
}

// 같은 HEAD 의 워크플로 실행 목록 응답(actions/runs?head_sha=)을 읽는다. 꼴이 다르면 null 이고 부르는 쪽은 취소를 그대로 실패로 센다.
// gh 인자와 캐시 열쇠는 lib/github/gh-port.ts 의 checks.headRuns 가 만든다
export function parseHeadRuns(data: unknown): HeadRun[] | null {
  const list = (data as { workflow_runs?: unknown } | null)?.workflow_runs
  if (!Array.isArray(list)) return null
  return list.flatMap((run: Record<string, unknown>) =>
    Number.isSafeInteger(run.id) && Number.isSafeInteger(run.workflow_id)
      ? [
          {
            id: Number(run.id),
            workflowId: Number(run.workflow_id),
            status: typeof run.status === 'string' ? run.status : '',
            conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
            ...(typeof run.updated_at === 'string' ? { updatedAt: run.updated_at } : {}),
          },
        ]
      : [],
  )
}

// 이 체크가 속한 실행. Actions 체크가 아니거나 실행 목록에 없으면 undefined 다
function ownRun(row: Record<string, unknown>, runs: readonly HeadRun[]): HeadRun | undefined {
  const ids = actionsIds(field(row, 'detailsUrl'))
  return ids ? runs.find((run) => run.id === ids.run) : undefined
}

// 이 취소 체크와 같은 워크플로의 더 새 실행. 실행 목록에 자기 run 이 없으면 빈 목록이다
function newerRuns(row: Record<string, unknown>, runs: readonly HeadRun[]): HeadRun[] {
  const own = ownRun(row, runs)
  if (!own) return []
  return runs.filter((run) => run.workflowId === own.workflowId && run.id > own.id)
}

// 체크 자체가 취소됐거나, 체크가 속한 실행이 취소됐는가. 취소된 실행의 always() 후속 job 은 체크 결론이 FAILURE 라도 실행 결론은 cancelled 다
function cancelledRow(row: Record<string, unknown>, runs: readonly HeadRun[]): boolean {
  return field(row, 'conclusion') === 'CANCELLED' || ownRun(row, runs)?.conclusion === 'cancelled'
}

function seenRunIds(rows: readonly Record<string, unknown>[]): Set<number> {
  const seen = new Set<number>()
  for (const row of rows) {
    const id = actionsIds(field(row, 'detailsUrl'))?.run
    if (id !== undefined) seen.add(id)
  }
  return seen
}

// 끝난 새 실행의 체크가 롤업에 하나도 없으면 참이다. 롤업을 실행 목록보다 먼저 읽어 그 결과가 아직 없다
export function rollupMissesCompletedRun(rows: readonly Record<string, unknown>[], runs: readonly HeadRun[]): boolean {
  if (runs.length === 0) return false
  const seen = seenRunIds(rows)
  return rows.some((row) => cancelledRow(row, runs) && newerRuns(row, runs).some((run) => run.status === 'completed' && !seen.has(run.id)))
}

// 취소된 Actions 체크가 같은 워크플로의 더 새 실행(run id 가 더 큰 실행)에 밀렸으면 실패로 세지 않는다.
// 실행이 취소됐으면 그 실행의 체크는 결론과 관계없이 같은 판정을 받는다. always() 후속 job 의 FAILURE 도 새 실행 결과로 대신한다.
// 새 실행은 동시 실행 제한으로 대기하는 동안 체크 행이 아직 없고, `matrix` 체크는 취소되면 이름이 펼쳐지지 않아 이름으로는 짝을 찾지 못한다.
// 새 실행이 아직 끝나지 않았거나, 끝났는데도 그 체크가 롤업에 없으면 진행 중으로 바꿔 기다린다.
// 끝났고 그 체크가 롤업에 있을 때만 뺀다. 끝난 상태만 보고 빼면 롤업이 앞선 동안 실패를 놓친다.
export function supersedeCancelled(rows: readonly Record<string, unknown>[], runs: readonly HeadRun[], rollup = rows): Record<string, unknown>[] {
  if (runs.length === 0) return [...rows]
  const seen = seenRunIds(rollup)
  return rows.flatMap((row) => {
    if (!cancelledRow(row, runs)) return [row]
    const newer = newerRuns(row, runs)
    if (newer.length === 0) return [row]
    const waiting = newer.some((run) => run.status !== 'completed' || !seen.has(run.id))
    return waiting ? [{ ...row, status: 'QUEUED', conclusion: null }] : []
  })
}

// 막는 SKIPPED 인가. skippedFails 는 SKIPPED 를 통과로 보지 않을 체크 이름이다(requiredFor 가 정한다)
function skippedBlocked(name: string | null, conclusion: string | null, skippedFails: readonly string[]): boolean {
  return conclusion === 'SKIPPED' && name !== null && skippedFails.includes(name)
}

// 실패 줄에 붙이는 체크 이름과 결론. 예: `size-label(CANCELLED), merge-hold(FAILURE)`. 이름이 없는 체크는 적지 않는다.
// skippedFails 에 든 체크의 SKIPPED 도 실패로 적는다
export function failedNames(checks: readonly CiCheck[], allowFail: readonly string[] = [], skippedFails: readonly string[] = []): string {
  return checks
    .filter((check) => check.name && (failedCheck(check) || skippedBlocked(check.name, check.conclusion, skippedFails)) && !allowFail.includes(check.name))
    .map((check) => `${check.name}(${check.conclusion ?? check.status ?? '?'})`)
    .join(', ')
}

// 체크 실패 이유 줄. 머지 전 검사와 머지 큐가 같은 문구를 낸다. 끝에 실패 job 로그의 오류 줄을 볼 명령을 안내한다.
// 예: `실패한 체크 1 개: size-label(CANCELLED). 실패 로그는 orch ci log 12 로 본다`
export function failedChecksText(count: number, checks: readonly CiCheck[] | null, allowFail: readonly string[] | undefined, pr: string | number, skippedFails: readonly string[] = []): string {
  const names = checks ? failedNames(checks, allowFail, skippedFails) : ''
  return `실패한 체크 ${count} 개${names ? `: ${names}` : ''}. 실패 로그는 orch ci log ${pr} 로 본다`
}

type CheckOptions = {
  required: readonly string[]
  allowFail?: readonly string[]
  allowNoChecks: boolean
  // SKIPPED 로 끝나면 통과가 아니라 실패로 셀 체크 이름. 기본은 GitHub 처럼 SKIPPED 를 통과로 본다
  skippedFails?: readonly string[]
}

// PR 의 라벨과 바뀐 파일(옛 경로 포함)에 맞는 queue.required_rules 규칙의 체크 이름. 순서는 규칙 순서이고 겹치지 않는다.
// labels 나 files 가 null 이면 그 값을 읽지 않은 것이고, 그 값을 조건에 쓰는 규칙은 맞지 않는다
export function rulesRequire(rules: readonly RequiredRule[], labels: readonly string[] | null, files: readonly string[] | null): string[] {
  const names = new Set<string>()
  for (const rule of rules) {
    if (rule.label !== null && !(labels ?? []).includes(rule.label)) continue
    if (rule.paths !== null && !(files ?? []).some((file) => rule.paths?.some((path) => path.test(file)))) continue
    for (const name of rule.require) names.add(name)
  }
  return [...names]
}

// 판정에 쓸 필수 체크와 SKIPPED 를 막을 체크. 규칙이 더한 체크는 blockSkipped 와 상관없이 SKIPPED 를 막는다(라벨로 일부러 돌리려는 체크라서다).
// blockSkipped(queue.block_skipped_required)를 켜면 base 필수 체크의 SKIPPED 도 막는다
export function requiredFor(base: readonly string[], ruled: readonly string[], blockSkipped: boolean): { required: string[]; skippedFails: string[] } {
  const required = [...new Set([...base, ...ruled])]
  return { required, skippedFails: blockSkipped ? required : [...new Set(ruled)] }
}

// 실패를 허용할 체크. 필수 체크(규칙이 더한 것 포함)는 실패를 허용하지 않아 빼낸다.
// 머지 큐는 명령줄의 필수 체크가 허용 목록에 있으면 멈추지만, 규칙이 더한 체크는 라벨과 바뀐 파일을 읽은 뒤에야 알 수 있다
export function allowedFailures(allowFail: readonly string[], required: readonly string[]): string[] {
  return allowFail.filter((name) => !required.includes(name))
}

export function judgeChecks(rows: readonly Record<string, unknown>[], options: CheckOptions) {
  const { required, allowFail, allowNoChecks, skippedFails = [] } = options
  const failed: string[] = []
  const allowedFailed: string[] = []
  const seen = new Set<string>()
  let pending = 0
  const checks = rows.map((row) => {
    const name = checkName(row)
    const conclusion = field(row, 'conclusion')
    if (name !== null) seen.add(name)
    if (failedRow(row) || skippedBlocked(name, conclusion, skippedFails)) {
      if (name !== null && allowFail?.includes(name)) allowedFailed.push(name)
      else failed.push(name ?? '')
    }
    if (pendingRow(row)) pending++
    return {
      name: name ?? '',
      status: field(row, 'status') ?? field(row, 'state'),
      conclusion,
      url: field(row, 'detailsUrl') ?? field(row, 'targetUrl'),
    }
  })
  const missing = required.filter((name) => !seen.has(name))
  const none = rows.length === 0
  const state: CiState['state'] = failed.length > 0 ? 'failed' : pending > 0 || missing.length > 0 || (none && !allowNoChecks) ? 'pending' : 'passed'
  return { state, failed, allowedFailed, pending, missing, none, checks }
}

// runs 는 headRuns 의 실행 목록이다. 주면 새 실행에 밀려 취소된 체크를 supersedeCancelled 로 다시 판정한다
export function ciState(rollup: unknown, required: readonly string[], head?: string, allowNoChecks = false, runs: readonly HeadRun[] = []): CiState {
  const rows = currentChecks(rollup, head, runs)
  const { state, checks } = judgeChecks(rows, { required, allowNoChecks })
  return { state, checks }
}

// 루프의 최신화는 필수 체크만 본다. 필수 체크 이름이 비면 나타난 체크를 모두 본다.
export function requiredCiState(rollup: unknown, required: readonly string[], head?: string, allowNoChecks = false, runs: readonly HeadRun[] = []): CiState['state'] {
  const rows = currentChecks(rollup, head, runs)
  const wanted = new Set(required)
  const selected = wanted.size === 0 ? rows : rows.filter((row) => wanted.has(checkName(row) ?? ''))
  return judgeChecks(selected, { required, allowNoChecks }).state
}
