// 루프 자식의 진입점 이름을 유지하며 지연 orca 는 실제 실행으로 보낸다.
// GITHUB_MEMORY 가 있으면 GitHub 포트를 그 명세의 메모리 모델로 바꾼다. 서버 호출과 실제로 띄운 진입점이 같다.
// --foreground --once 는 틱 자식을 새 node 로 띄우지 않고 이 프로세스에서 돌린다(inProcessTick). 잠금과 loop.json 은 부모의 실제 pid 로 쓴다.
// 틱 자식의 프로세스 경계(종료 코드, 신호, preload)를 보는 테스트는 orch-loop.ts 를 직접 띄운다.
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { orchContext, orchOutput, takeEntrySignals } from '../../scripts/lib/bundle.ts'
import type { RunResult } from '../../scripts/lib/proc.ts'
import type { TickRunner } from '../../scripts/loop/lifecycle.ts'
import { main, reportError } from '../../scripts/loop/orch-loop.ts'
import { setLogFile } from '../../scripts/loop/steps/shared.ts'
import { createStatefulRun } from './stateful-run.ts'
import { withMemorySpec } from './github-spec.ts'

export const statefulRun = createStatefulRun({
  resolveCommand(argv, env) {
    if (![env.GH, env.ORCA, env.PS].filter(Boolean).includes(argv[0])) return undefined
    if (argv[0] === env.ORCA && env.FAKE_DIR && fs.existsSync(`${env.FAKE_DIR}/orca.json`)) {
      try {
        const state = JSON.parse(fs.readFileSync(`${env.FAKE_DIR}/orca.json`, 'utf8'))
        if (state.sleep || state.slow_run_current) return undefined
      } catch {
        // 깨진 상태의 오류도 실제 가짜 자식이 명령 실패로 돌려주게 한다.
        return undefined
      }
    }
    return argv[0]
  },
})

const SELF = fileURLToPath(import.meta.url)

// 틱 자식을 이 프로세스에서 돌린다. 새 프로세스였다면 비어 있을 값(로그 파일, 진입 신호)을 비우고, 출력을 받아 결과로 낸다.
// 잡지 않은 예외는 진입점의 reportError 처럼 stdout 의 오류 줄과 종료 코드 1 이 된다. 시간 한도와 그룹 신호는 보지 않는다
export const inProcessTick: TickRunner = async (args) => {
  const savedLog = setLogFile(null)
  const savedContext = orchContext()
  const savedOutput = orchOutput()
  takeEntrySignals()
  const out = process.stdout.write
  const err = process.stderr.write
  let stdout = ''
  let stderr = ''
  const text = (data: string | Uint8Array) => typeof data === 'string' ? data : Buffer.from(data).toString()
  // write(data, cb) 꼴로 출력이 비기를 기다리는 호출(lib/proc.ts 의 runInherit)이 있어 콜백도 부른다
  const done = (rest: unknown[]) => {
    const callback = rest.find((value) => typeof value === 'function') as (() => void) | undefined
    if (callback) queueMicrotask(callback)
  }
  process.stdout.write = ((data: string | Uint8Array, ...rest: unknown[]) => { stdout += text(data); done(rest); return true }) as typeof out
  process.stderr.write = ((data: string | Uint8Array, ...rest: unknown[]) => { stderr += text(data); done(rest); return true }) as typeof err
  const savedExitCode = process.exitCode
  let code: number
  try {
    code = await main(args, statefulRun, SELF)
  } catch (e) {
    reportError(e)
    code = 1
  } finally {
    process.stdout.write = out
    process.stderr.write = err
    process.exitCode = savedExitCode
    setLogFile(savedLog)
    process.env.ORCH_CONTEXT = Object.entries(savedContext).map(([key, value]) => `${key}=${value}`).join(' ')
    process.env.ORCH_OUTPUT = savedOutput
    takeEntrySignals()
  }
  return { code, stdout, stderr, timedOut: false } satisfies RunResult
}

// LOOP_CHILD_TICK 이 있으면 --once 도 틱 자식을 새 node 로 띄운다(preload 로 틱 자식의 종료 코드를 바꾸는 테스트)
const tickRunner = (argv: string[]) => argv.includes('--once') && !process.env.LOOP_CHILD_TICK ? inProcessTick : undefined

// 호출 하나가 거는 프로세스 처리기. 서버에서는 프로세스가 끝나지 않아 호출이 끝날 때 떼어 낸다
const PROCESS_EVENTS = ['exit', 'SIGTERM', 'SIGINT', 'SIGHUP', 'uncaughtException', 'unhandledRejection'] as const

// script-server.ts 가 같은 프로세스에서 부르는 진입점. --tick 과 --foreground --once 처럼 프로세스 수명에 기대지 않는 호출만 넘긴다.
// --foreground --once 는 틱도 이 프로세스에서 돌고(inProcessTick), 호출이 건 exit 처리기(잠금 풀기)를 프로세스가 끝날 때처럼 부른다.
// 잠금과 loop.json 에는 서버의 pid 가 적힌다. 같은 pid 를 다시 쓰면 안 되는 잠금 테스트와 신호 테스트는 실제로 띄운다
export const serve = async (argv: string[]): Promise<number> => {
  const before = new Map(PROCESS_EVENTS.map((event) => [event, new Set(process.listeners(event))]))
  try {
    // GitHub 는 GITHUB_MEMORY 명세의 메모리 모델이 답한다(github-spec.ts). 호출마다 명세를 다시 읽는다
    return await withMemorySpec(process.env, () => main(argv, statefulRun, SELF, tickRunner(argv)))
  } finally {
    for (const event of PROCESS_EVENTS) {
      for (const listener of process.listeners(event)) {
        if (before.get(event)!.has(listener)) continue
        process.removeListener(event, listener as (...args: unknown[]) => void)
        if (event === 'exit') (listener as (code: number) => void)(0)
      }
    }
    setLogFile(null)
  }
}

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === SELF)) {
  const argv = process.argv.slice(2)
  withMemorySpec(process.env, () => main(argv, statefulRun, SELF, tickRunner(argv))).then(
    (code) => { process.exitCode = code },
    reportError,
  )
}
