// 스크립트의 main 을 테스트 프로세스 안에서 부른다. 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20).
//
// 호출마다 환경 변수, 작업 폴더, 시계(now), stdout과 stderr 를 바꾸고 끝나면 되돌린다. process.exit 는 그 호출의 종료 코드로 받는다.
// script-server-main.ts 의 요청 처리와 같은 규칙을 서버 없이 이 프로세스에서 돈다.
//   env 는 지금 환경 위에 덮는다. 값이 undefined 인 키는 지운다
//   main 이 결과 줄을 낸 뒤 exitCode 만 정하고 돌아오면 그 값을 종료 코드로 쓴다
//
// lib/proc.ts 의 run 과 runAsync 는 기본으로 거절한다. 종료 코드 127 과 stderr 한 줄로 답하고 argv 를 spawned 에 남긴다.
// 테스트가 spawned 가 비었는지 보면 제품 코드가 몰래 자식을 띄우지 않았는지 확인된다. 가짜 git 이나 ps 가 필요하면 runner 로 준다.
// fixtures/in-process.ts 의 callMain 은 스크립트 경로로 main 을 찾아 부르고 자식 실행은 그대로 둔다.
// 이 도우미는 부를 함수를 받고 자식 실행을 막는다. 테스트가 main 앞뒤로 GitHub 메모리 모델 같은 감싸기를 직접 둘 때 쓴다.
// 호출은 하나씩 돈다. 앞 호출이 끝나기 전에 부르면 끝날 때까지 기다린다. 환경과 출력을 프로세스 전체에서 바꾸기 때문이다.

// lib/proc 를 거치지 않는 실행도 막는다.
//   git 을 직접 띄우는 가벼운 모듈(modules/kit/git-exec.ts 의 gitExec, 보드 위치를 찾는 gitTop)은 테스트가 withGitExec 로 따로 주지 않았으면
//   run 과 같은 runner 로 보낸다. argv 는 ['git', ...인자] 이고, 답하지 않으면 거절로 spawned 에 남는다
//   그 밖에 node:child_process 를 직접 부르면 호출 안에서 예외를 던지고, 호출이 끝난 뒤 inProcess 도 예외로 끝나 테스트가 실패한다.
//   호출 동안 child_process 의 실행 함수를 감싸 둔다. 감싸기는 이 호출의 비동기 흐름에만 걸리고, runner 와 asyncRunner 안은 풀어 둔다

import { AsyncLocalStorage } from 'node:async_hooks'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'

import { GIT_EXEC_KEY, withGitExec } from '../../../../modules/kit/git-exec.ts'
import type { GitExec } from '../../../../modules/kit/git-exec.ts'
import { resetEntry } from '../fixtures/entry-reset.ts'
import { withRun, withRunAsync } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult, Runner } from '../../scripts/lib/proc.ts'

export type InProcessResult = { code: number; stdout: string; stderr: string; spawned: string[][] }
export type InProcessOptions = {
  env?: Record<string, string | undefined>
  cwd?: string
  now?: number
  // run 과 runAsync 가 부를 가짜. 모르는 명령은 refuse 로 넘기면 거절로 남는다
  runner?: (argv: string[], opts: RunOptions, refuse: Runner) => RunResult
  // runAsync 만 부를 가짜. 다른 orch 스크립트의 main 을 같은 프로세스에서 기다릴 때 쓴다(fixtures/orch-script-inproc.ts). 없으면 runner 로 간다
  asyncRunner?: (argv: string[], opts: RunOptions, sync: Runner) => Promise<RunResult>
  // stdout 과 stderr 를 받지 않고 그대로 둔다. 여러 테스트에 걸쳐 오래 도는 호출에 쓴다.
  // node --test 는 테스트 결과를 자식의 stdout 으로 보내므로, 오래 가로채면 그동안의 결과 보고가 사라진다
  passOutput?: boolean
}

const exited = Symbol('in-process-exit')
let queue: Promise<unknown> = Promise.resolve()

// 호출 동안 lib/proc 밖에서 띄우려 한 실행이다. 호출의 비동기 흐름에서만 값이 있다
const directs = new AsyncLocalStorage<string[][]>()
// 감싸기만 하고 띄우지 않으므로 import 대신 내장 모듈을 직접 받는다. check-no-process-tests.ts 는 child_process 의 값 import 를 띄우는 것으로 센다
const childProcess = process.getBuiltinModule('node:child_process')
const gitExecs = (globalThis as unknown as Record<symbol, AsyncLocalStorage<GitExec> | undefined>)[Symbol.for(GIT_EXEC_KEY)]
const SPAWNERS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const
type Spawner = (...args: unknown[]) => unknown

// exec 꼴은 명령 한 줄, 나머지는 실행 파일과 인자 배열을 받는다
function describe(name: string, args: unknown[]): string[] {
  const [file, rest] = args
  const head = typeof file === 'string' ? file : String(file)
  if (name === 'exec' || name === 'execSync') return [head]
  return Array.isArray(rest) ? [head, ...rest.map(String)] : [head]
}

function guarded(name: string, real: Spawner): Spawner {
  return function (this: unknown, ...args: unknown[]) {
    const direct = directs.getStore()
    if (!direct) return real.apply(this, args)
    const argv = describe(name, args)
    direct.push(argv)
    throw new Error(`같은 프로세스 실행은 lib/proc 밖에서 프로세스를 띄우지 않는다(${name}): ${argv.join(' ')}`)
  }
}

// 모듈을 읽을 때 한 번 감싼다. ESM 의 이름 import(import { spawnSync } from 'node:child_process')도 syncBuiltinESMExports 로 감싼 함수를 본다
function installGuard(): void {
  const cp = childProcess as unknown as Record<string, Spawner & { [promisify.custom]?: Spawner }>
  for (const name of SPAWNERS) {
    const real = cp[name]
    const wrapped = guarded(name, real) as Spawner & { [promisify.custom]?: Spawner }
    // exec 와 execFile 의 promisify 꼴({ stdout, stderr } 로 끝난다)도 같은 감싸기를 거친다
    const custom = real[promisify.custom]
    if (custom) wrapped[promisify.custom] = guarded(name, custom)
    cp[name] = wrapped
  }
  syncBuiltinESMExports()
}
installGuard()

const text = (data: string | Uint8Array) => (typeof data === 'string' ? data : Buffer.from(data).toString())

// node --test 가 파일을 자식으로 돌릴 때(NODE_TEST_CONTEXT=child-v8) 실행기가 stdout 으로 보내는 결과 보고 묶음이다.
// 머리 2바이트(ff 0f), 길이 4바이트, v8 직렬화 머리(ff 0f) 꼴이다. 호출 동안 가로채면 보고가 사라지고 호출의 출력에 섞이므로 그대로 흘려보낸다.
// 호출이 환경 변수를 비울 수 있어 모듈을 읽을 때 한 번 본다
const TEST_CHILD = process.env.NODE_TEST_CONTEXT === 'child-v8'
export function testReport(data: string | Uint8Array): boolean {
  return TEST_CHILD && typeof data !== 'string' && data.length > 8 && data[0] === 0xff && data[1] === 0x0f && data[6] === 0xff && data[7] === 0x0f
}

// write(data, cb) 꼴의 콜백을 부른다
function done(rest: unknown[]): void {
  const callback = rest.find((value) => typeof value === 'function') as (() => void) | undefined
  if (callback) queueMicrotask(callback)
}

async function once(action: () => Promise<number> | number, opts: InProcessOptions): Promise<InProcessResult> {
  const savedEnv = { ...process.env }
  const savedCwd = process.cwd()
  const savedNow = Date.now
  const realExit = process.exit
  const out = process.stdout.write
  const err = process.stderr.write
  const spawned: string[][] = []
  let stdout = ''
  let stderr = ''
  let code: number | null = null
  const refuse: Runner = (argv) => {
    spawned.push(argv)
    return { code: 127, stdout: '', stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(' ')}\n`, timedOut: false }
  }
  const direct: string[][] = []
  // 테스트가 준 가짜는 감싸기 밖에서 돈다. 가짜가 고정 입력을 만들려고 실제 실행을 써도 막지 않는다
  const runner: Runner = (argv, runOpts = {}) => directs.exit(() => (opts.runner ? opts.runner(argv, runOpts, refuse) : refuse(argv)))
  // 테스트가 withGitExec 로 이미 준 실행이 있으면 그대로 둔다
  const gitAnswer: GitExec | undefined = gitExecs?.getStore()
    ? undefined
    : (args, gitOpts) => {
        const done = runner(['git', ...args], { cwd: gitOpts.cwd, env: gitOpts.env, input: gitOpts.input, maxBuffer: gitOpts.maxBuffer })
        return { code: done.code, stdout: done.stdout, stderr: done.stderr }
      }
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (opts.cwd) process.chdir(opts.cwd)
  if (opts.now !== undefined) Date.now = () => opts.now as number
  if (!opts.passOutput) {
    process.stdout.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
      if (testReport(data)) return out.call(process.stdout, data, ...(rest as []))
      stdout += text(data)
      done(rest)
      return true
    }) as typeof out
    process.stderr.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
      stderr += text(data)
      done(rest)
      return true
    }) as typeof err
  }
  process.exitCode = undefined
  process.exit = ((value?: number) => {
    code = value ?? Number(process.exitCode ?? 0)
    throw exited
  }) as typeof process.exit
  resetEntry()
  try {
    const asyncRunner = opts.asyncRunner
    const call = () => withRun(runner, () => withRunAsync(async (argv, runOpts = {}) => (asyncRunner ? directs.exit(() => asyncRunner(argv, runOpts, runner)) : runner(argv, runOpts)), action))
    code = await directs.run(direct, () => (gitAnswer ? withGitExec(gitAnswer, call) : call()))
  } catch (error) {
    if (error !== exited) {
      code = 1
      stderr += `${(error as Error)?.stack ?? String(error)}\n`
    }
  } finally {
    process.exit = realExit
    process.stdout.write = out
    process.stderr.write = err
    Date.now = savedNow
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
    Object.assign(process.env, savedEnv)
    try {
      process.chdir(savedCwd)
    } catch {
      process.chdir('/')
    }
    // 진입 신호를 되돌린 환경으로 다시 읽는다. 이 호출의 ORCH_OUTPUT 이 뒤의 테스트에 남지 않게 한다
    resetEntry()
  }
  if (code === null) code = Number(process.exitCode ?? 0)
  process.exitCode = undefined
  // 제품 코드가 예외를 삼켜도 테스트가 알게 한다
  if (direct.length) {
    const lines = direct.map((argv) => `  ${argv.join(' ')}`).join('\n')
    throw new Error(`같은 프로세스 실행 중 lib/proc 밖에서 프로세스를 띄우려 했다. lib/proc 의 run 이나 modules/kit/git-exec.ts 의 gitExec 로 부르게 고친다\n${lines}`)
  }
  return { code, stdout, stderr, spawned }
}

export function inProcess(action: () => Promise<number> | number, opts: InProcessOptions = {}): Promise<InProcessResult> {
  const next = queue.then(() => once(action, opts))
  queue = next.catch(() => undefined)
  return next
}
