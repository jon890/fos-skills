import { github, withGitHub } from '../../scripts/lib/github/port.ts'
import { MemoryGitHub } from './github-memory-model.ts'
// 고정 입력 기록의 실행 갈래. 명령의 main(argv, runner) 을 테스트 프로세스에서 부르고 바깥 명령 응답을 함수로 준다.
// 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20). gh() 에 넘긴 (args, opts) 를 차례로 ghCalls 에 남긴다(설계 "호출 수 비교").
// main 은 withRun(runner) 안에서 부른다. runner 를 받지 않는 명령도 바깥 명령 응답을 함수로 받는다.
//   rules  명령 이름마다 규칙 목록. 규칙 고르기는 modules/testkit/fake-bin.ts 의 matchRule 이다
//   calls  인자를 남길 명령 이름. 받은 인자를 호출 순서대로 calls 에 남긴다
// 규칙에 없는 명령은 goldenFallback 이 답한다. 고정 입력 사례가 부르는 꼴만 안다. 모르는 명령은 거절하고 refused 에 남긴다.
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { GitExec } from '../../../../modules/kit/git-exec.ts'
import { matchRule } from '../../../../modules/testkit/fake-bin.ts'
import type { FakeRule } from '../../../../modules/testkit/fake-bin.ts'
import { withGhTrace } from '../../scripts/lib/github/gh.ts'
import type { GhCallRecord } from '../../scripts/lib/github/gh.ts'
import { withRunAsync } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult, Runner } from '../../scripts/lib/proc.ts'
import { RUNNING_SINCE_JQ, SETTLED_JQ } from '../../scripts/queue/steps/model.ts'
import { fakePs } from '../helpers/fake-ps.ts'
import { inprocAsyncRunner } from './orch-script-inproc.ts'

// times 가 있으면 그 규칙은 그만큼 맞은 뒤 건너뛴다. 조회 차례에 따라 바뀌는 답(머지 전 OPEN, 뒤 MERGED)을 꾸민다
export type GoldenRule = FakeRule & { timedOut?: boolean; times?: number }

export type GoldenCall = { rules: Record<string, GoldenRule[]>; calls?: string[] }
export type GoldenTrace = { code: number; ghCalls: unknown[]; calls: Record<string, string[][]>; refused: string[][] }

const result = (code: number, stdout = '', stderr = ''): RunResult => ({ code, stdout, stderr, timedOut: false })
const NOT_REPO = 'fatal: not a git repository (or any of the parent directories): .git\n'

type Check = { status?: string; state?: string; startedAt?: string; completedAt?: string }

// 머지 큐가 jq 로 거르는 두 식(queue/steps/model.ts)을 같은 뜻의 함수로 푼다. jq 는 문자열을 코드 포인트 순으로 비교한다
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

// 규칙에 없는 명령의 응답. 실제 실행 결과와 같은 꼴이다.
//   ps -Ao     떠 있는 프로세스가 없다. ps -p 는 fake-ps.ts 가 답한다
//   node       정리와 보드 동기화 자리(CLEANUP_SWEEP, BOARD_SYNC)의 빈 스크립트는 출력 없이 0 으로 끝난다.
//              runAsync 로 띄우는 orch 스크립트(보드 따라가기)는 goldenMain 이 그 main 을 같은 프로세스에서 부른다(orch-script-inproc.ts)
//   bash -c    --threads-cmd 로 준 `echo 0`
//   jq         jqFilter 가 아는 식
//   git        규칙이 없는 사례의 저장소는 .git/HEAD 만 있어 git 저장소가 아니다
function goldenFallback(refused: string[][]): Runner {
  const ps = fakePs((argv) => (argv.includes('-Ao') ? result(0) : refuse(argv)))
  function refuse(argv: string[]): RunResult {
    refused.push(argv)
    return result(127, '', `고정 입력 실행은 프로세스를 띄우지 않는다: ${argv.join(' ')}\n`)
  }
  return (argv, opts = {}) => {
    const name = basename(argv[0])
    if (name === 'ps') return ps(argv, opts)
    if (name === 'perl' && argv.at(-1) === 'print Time::HiRes::clock_gettime(Time::HiRes::CLOCK_UPTIME_RAW())') return result(0, '100')
    if (argv[0] === process.execPath && argv.some((arg) => arg.endsWith('.ts'))) return result(0)
    if (name === 'bash' && argv[1] === '-c' && argv[2] === 'echo 0') return result(0, '0\n')
    if (name === 'jq' && argv[1] === '-r') {
      const out = jqFilter(argv[2], String(opts.input ?? ''))
      if (out !== null) return result(0, `${out}\n`)
    }
    if (name === 'git') return result(128, '', NOT_REPO)
    return refuse(argv)
  }
}

// lib/proc.ts 를 거치지 않는 git 실행(modules/kit/git-exec.ts 의 gitExec, lib/private-words.ts)의 응답. 보드 위치 찾기와 비공개 낱말 검사가 부른다.
// 고정 입력의 저장소는 git 저장소가 아니므로(위 goldenFallback 의 git) rev-parse 는 실제 git 과 같은 실패로 답한다. 다른 git 은 거절하고 refused 에 남긴다
function goldenGitExec(refused: string[][]): GitExec {
  return (args) => {
    if (args[0] === 'rev-parse') return { code: 128, stdout: '', stderr: NOT_REPO }
    refused.push(['git', ...args])
    return { code: 127, stdout: '', stderr: `고정 입력 실행은 프로세스를 띄우지 않는다: git ${args.join(' ')}\n` }
  }
}

// 명령 스크립트의 main 을 부른다. 환경, 작업 폴더, 출력은 부르는 쪽(in-process.ts 의 inProcess)이 맡는다.
// 비동기 실행(runAsync, orca 조회 같은 것)도 같은 규칙으로 답하도록 inProcess 의 runner 로 넘길 함수를 함께 만든다.
// gitExec 는 withGitExec 로 끼울 git 실행이다(goldenGitExec)
export function goldenRunner(input: GoldenCall): { runner: (argv: string[], opts: RunOptions) => RunResult; gitExec: GitExec; trace: Omit<GoldenTrace, 'code'> } {
  const recorded = new Set(input.calls ?? [])
  const trace: Omit<GoldenTrace, 'code'> = { ghCalls: [], calls: Object.fromEntries([...recorded].map((name) => [name, []])), refused: [] }
  const rules = structuredClone(input.rules)
  const fallback = goldenFallback(trace.refused)
  const runner = (argv: string[], opts: RunOptions = {}): RunResult => {
    const name = basename(argv[0])
    if (recorded.has(name)) trace.calls[name].push(argv.slice(1))
    const own = rules[name]
    if (!own) return fallback(argv, opts)
    const live = own.filter((rule) => rule.times === undefined || rule.times > 0)
    const rule = (matchRule(live, argv.slice(1)) ?? {}) as GoldenRule
    if (rule.times !== undefined) rule.times -= 1
    return { code: rule.code ?? 0, stdout: rule.stdout ?? '', stderr: rule.stderr ?? '', timedOut: rule.timedOut ?? false }
  }
  return { runner, gitExec: goldenGitExec(trace.refused), trace }
}

// 함수 옵션(ttlSeconds)은 값으로 남길 수 없어 이름만 남긴다
function record(calls: unknown[]) {
  return (call: GhCallRecord): void => {
    calls.push(JSON.parse(JSON.stringify(call, (_key, value: unknown) => (typeof value === 'function' ? '<fn>' : value))))
  }
}

export async function goldenMain(script: string, args: string[], runner: Runner, ghCalls: unknown[]): Promise<number> {
  const module = (await import(pathToFileURL(script).href)) as { main: (argv: string[], run: Runner) => Promise<number> | number }
  const nested = inprocAsyncRunner(async (argv, opts) => runner(argv, opts))
  return withGitHub({...github(),writeDecision:new MemoryGitHub().writeDecision},()=>withGhTrace(record(ghCalls), () => withRunAsync(nested, () => module.main(args, runner))))
}
