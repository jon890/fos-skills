// 머지 전 검사(gate-memory-run.ts 의 runGate)와 머지 큐(merge-queue-run.ts 의 runQueue)를 테스트 프로세스 안에서 부른다.
// 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20). 예전에는 두 실행기를 node 자식으로 띄웠다.
//
// env 는 자식에 넘기던 것과 같은 전체 환경을 받는다. 지금 환경에 있고 env 에 없는 키는 호출 동안 지운다.
// bins 는 제품 코드가 run, runAsync 로 부르는 명령을 이름(argv[0] 의 basename)으로 대신한다.
//   문자열이면 가짜 실행 파일 본문이다. fixtures/node-body.ts 가 이 프로세스에서 돌린다
//   함수면 그 함수가 결과를 낸다
// bins 에 없으면 아래 기본 가짜가 답한다. 실제 실행 결과와 같은 꼴이다.
//   ps -p      fake-ps.ts. 실행권과 잠금이 주인의 생존을 확인할 때 부른다
//   ps -Ao     떠 있는 머지 큐 프로세스가 없다
//   jq         머지 큐가 체크 시각을 고르는 두 식(queue/steps/model.ts)을 같은 뜻의 함수로 푼다. golden-inproc.ts 의 jqFilter 와 같다
// runInherit(머지 전 명령 `PR:명령`, 정리 명령)도 같은 bins 로 돌리고 출력은 이 호출의 출력에 쓴다.
// git 을 직접 부르는 가벼운 모듈(modules/kit/git-exec.ts 의 gitExec, 보드 위치 찾기)도 같은 run 으로 넘겨 bins 의 git 이 답한다.
// 저장소 핸들러(.orch/hooks/<이벤트>.ts)는 opts.hooks 의 함수가 답한다(lib/coordinator/events.ts 의 withHookExec). 키는 핸들러 파일 이름이다.
// bins 에 없는 그 밖의 명령은 in-process.ts 가 거절하고, 이 도우미는 그 argv 를 담아 실패시킨다. 제품 코드가 몰래 프로세스를 띄우면 테스트가 알아챈다.

import { basename } from 'node:path'
import { runBody } from '../fixtures/node-body.ts'
import { runGate } from '../fixtures/gate-memory-run.ts'
import { runQueue } from '../fixtures/merge-queue-run.ts'
import { withHookExec } from '../../scripts/lib/coordinator/events.ts'
import type { HookExec } from '../../scripts/lib/coordinator/events.ts'
import { withGitExec } from '../../../../modules/kit/git-exec.ts'
import { run, withRunInherit } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { RUNNING_SINCE_JQ, SETTLED_JQ } from '../../scripts/queue/steps/model.ts'
import { fakePs } from './fake-ps.ts'
import { inProcess } from './in-process.ts'

export type Done = { code: number | null; stdout: string; stderr: string }
export type Bin = string | ((argv: string[], opts: RunOptions) => RunResult)
export type Bins = Record<string, Bin>
// 핸들러 가짜. stdin 으로 받던 입력(JSON 글)과 환경을 받는다
type HookResult = { code: number; stdout?: string; stderr?: string; timedOut?: boolean }
export type HookFake = (input: string, env: NodeJS.ProcessEnv, cwd: string) => HookResult | Promise<HookResult>
export type CallOptions = { cwd?: string; hooks?: Record<string, HookFake> }

// 전체 환경을 in-process.ts 의 덮어쓰기 꼴로 바꾼다. 지금 환경에만 있는 키는 undefined 로 지운다
export function overlayEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const overlay: Record<string, string | undefined> = { ...env }
  for (const key of Object.keys(process.env)) if (!(key in env)) overlay[key] = undefined
  return overlay
}

type Check = { status?: string; state?: string; startedAt?: string; completedAt?: string }
const result = (code: number, stdout = '', stderr = ''): RunResult => ({ code, stdout, stderr, timedOut: false })

// jq 는 문자열을 코드 포인트 순으로 비교한다
function jqFilter(expr: string, input: string): string | null {
  const rows = (JSON.parse(input) as { statusCheckRollup: Check[] }).statusCheckRollup
  const max = (values: string[]) => values.reduce((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b)) >= 0 ? a : b))
  const min = (values: string[]) => values.reduce((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b)) <= 0 ? a : b))
  if (expr === SETTLED_JQ) {
    const times = rows.map((row) => row.completedAt ?? row.startedAt ?? '')
    return times.length === 0 || times.some((at) => at === '' || at.startsWith('0001-')) ? '' : max(times)
  }
  if (expr === RUNNING_SINCE_JQ) {
    const times = rows
      .filter((row) => (row.status ?? 'COMPLETED') !== 'COMPLETED' || (row.state ?? '') === 'PENDING')
      .map((row) => row.startedAt ?? '')
      .filter((at) => at !== '' && !at.startsWith('0001-'))
    return times.length === 0 ? '' : min(times)
  }
  return null
}

function fallback(argv: string[], opts: RunOptions, refuse: (argv: string[]) => RunResult): RunResult {
  const name = basename(argv[0])
  if (name === 'ps') return argv.includes('-Ao') ? result(0) : fakePs(refuse)(argv, opts)
  if (name === 'jq' && argv[1] === '-r') {
    const out = jqFilter(argv[2], String(opts.input ?? ''))
    if (out !== null) return result(0, `${out}\n`)
  }
  return refuse(argv)
}

export function binRunner(bins: Bins) {
  return (argv: string[], opts: RunOptions, refuse: (argv: string[]) => RunResult): RunResult => {
    const name = basename(argv[0])
    const bin = bins[name]
    if (bin === undefined) return fallback(argv, opts, refuse)
    return typeof bin === 'string' ? runBody(bin, argv, opts) : bin(argv, opts)
  }
}

// runInherit 자리. in-process.ts 가 건 실행 함수(run)로 돌리고 출력을 그대로 쓴다
async function inherit(argv: string[], opts: RunOptions): Promise<{ code: number; timedOut: boolean }> {
  const r = run(argv, opts)
  process.stdout.write(r.stdout)
  process.stderr.write(r.stderr)
  return { code: r.code, timedOut: r.timedOut }
}

// `bash -c <명령>` 의 가짜. 명령 글로 commands 에서 찾고, 없으면 `echo <낱말>`, `exit N`, `true` 만 안다.
// commands 의 함수는 환경을 받아 결과를 내거나, 아무것도 내지 않으면 출력 없이 0 이다
export function shell(commands: Record<string, (env: NodeJS.ProcessEnv, cwd?: string) => RunResult | void> = {}): Bin {
  return (argv, opts) => {
    if (argv[1] !== '-c') throw new Error(`모르는 bash 호출: ${argv.join(' ')}`)
    const command = argv[2] ?? ''
    const known = commands[command]
    if (known) return known({ ...process.env, ...opts.env }, opts.cwd) ?? result(0)
    const echo = /^echo (.*)$/.exec(command)
    if (echo) return result(0, `${echo[1]}\n`)
    const exit = /^exit (\d+)$/.exec(command)
    if (exit) return result(Number(exit[1]))
    if (command === 'true') return result(0)
    throw new Error(`모르는 셸 명령: ${command}`)
  }
}

function hookExec(hooks: Record<string, HookFake>): HookExec {
  return async (argv, opts) => {
    const file = basename(argv.at(-1) ?? '')
    const fake = hooks[file]
    if (!fake) throw new Error(`가짜가 없는 핸들러: ${argv.join(' ')}`)
    const done = await fake(opts.input, opts.env, opts.cwd)
    return { ...done, stdout: done.stdout ?? '', stderr: done.stderr ?? '' }
  }
}

export async function callIn(action: () => Promise<number> | number, env: NodeJS.ProcessEnv, bins: Bins = {}, opts: CallOptions = {}): Promise<Done> {
  const gitExec = (args: string[], call: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string }) => run(['git', ...args], call)
  const wrapped = () => withGitExec(gitExec, () => withHookExec(hookExec(opts.hooks ?? {}), () => withRunInherit(inherit, action)))
  const r = await inProcess(wrapped, { env: overlayEnv(env), cwd: opts.cwd, runner: binRunner(bins) })
  if (r.spawned.length) throw new Error(`가짜가 없는 명령을 띄우려 했다: ${r.spawned.map((argv) => argv.join(' ')).join(' | ')}\n${r.stderr}`)
  return { code: r.code, stdout: r.stdout, stderr: r.stderr }
}

export function gateIn(argv: string[], env: NodeJS.ProcessEnv, bins: Bins = {}, opts: CallOptions = {}): Promise<Done> {
  return callIn(() => runGate(argv), env, bins, opts)
}

export function queueIn(argv: string[], env: NodeJS.ProcessEnv, bins: Bins = {}, opts: CallOptions = {}): Promise<Done> {
  return callIn(() => runQueue(argv), env, bins, opts)
}
