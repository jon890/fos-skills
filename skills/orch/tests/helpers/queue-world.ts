// 머지 전 검사(gate-memory-run.ts 의 runGate)와 머지 큐(merge-queue-run.ts 의 serve)를 테스트 프로세스 안에서 부른다.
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
// bins 에 없는 그 밖의 명령은 in-process.ts 가 거절하고, 이 도우미는 그 argv 를 담아 실패시킨다. 제품 코드가 몰래 프로세스를 띄우면 테스트가 알아챈다.

import { basename } from 'node:path'
import { runBody } from '../fixtures/node-body.ts'
import { runGate } from '../fixtures/gate-memory-run.ts'
import { serve } from '../fixtures/merge-queue-run.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { RUNNING_SINCE_JQ, SETTLED_JQ } from '../../scripts/queue/steps/model.ts'
import { fakePs } from './fake-ps.ts'
import { inProcess } from './in-process.ts'

export type Done = { code: number | null; stdout: string; stderr: string }
export type Bin = string | ((argv: string[], opts: RunOptions) => RunResult)
export type Bins = Record<string, Bin>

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

export async function callIn(action: () => Promise<number> | number, env: NodeJS.ProcessEnv, bins: Bins = {}, cwd?: string): Promise<Done> {
  const r = await inProcess(action, { env: overlayEnv(env), cwd, runner: binRunner(bins) })
  if (r.spawned.length) throw new Error(`가짜가 없는 명령을 띄우려 했다: ${r.spawned.map((argv) => argv.join(' ')).join(' | ')}\n${r.stderr}`)
  return { code: r.code, stdout: r.stdout, stderr: r.stderr }
}

export function gateIn(argv: string[], env: NodeJS.ProcessEnv, bins: Bins = {}): Promise<Done> {
  return callIn(() => runGate(argv), env, bins)
}

export function queueIn(argv: string[], env: NodeJS.ProcessEnv, bins: Bins = {}): Promise<Done> {
  return callIn(() => serve(argv), env, bins)
}
