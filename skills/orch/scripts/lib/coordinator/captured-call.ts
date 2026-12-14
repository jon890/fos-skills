// 자식 프로세스로 띄우던 짧은 orch 스크립트를 같은 프로세스의 함수로 부르는 경계다.
// 결과는 자식 실행과 같은 꼴(RunResult: code, stdout, stderr, timedOut)이라 부르는 쪽의 해석을 바꾸지 않는다.
//
//   출력     부르는 동안 그 호출의 흐름에서 process.stdout, stderr 에 쓴 글을 결과로 모은다. 다른 흐름의 글은 원래대로 나간다.
//            worker/send-to-worker.ts 의 sendToWorker 와 같은 방식이다
//   시간     timeoutMs 는 예전에 자식을 끊던 한도다. lib/proc.ts 의 withRunDeadline 으로 그 안의 명령 실행이 남은 시간만 쓴다.
//            한도를 넘기면 124 와 timedOut 이다. 스크립트가 한도 오류를 잡아 다른 코드로 끝내도 시간이 지났으면 같게 본다
//   메인 가드 자식이 받던 것처럼 우회 영수증을 승계하고(withInProcessChild), 호출이 남긴 영수증 환경 변수는 끝나면 되돌린다
//
// callCaptured 는 동기 스크립트용이고 callCapturedAsync 는 async 스크립트용이다. action 은 스크립트의 종료 코드를 낸다.
// 스크립트의 마지막 예외 처리(stderr 한 줄과 1)는 action 안에 둔다. 스크립트마다 그 줄의 꼴이 다르다.
import { AsyncLocalStorage } from 'node:async_hooks'
import { RECEIPT_ENV, withInProcessChild } from './main-guard-context.ts'
import { RunDeadline, type RunResult, withRunDeadline } from '../proc.ts'

type Capture = { stdout: string; stderr: string }
const captures = new AsyncLocalStorage<Capture>()
let installed = false

function install(): void {
  if (installed) return
  installed = true
  for (const [stream, key] of [
    [process.stdout, 'stdout'],
    [process.stderr, 'stderr'],
  ] as const) {
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      const capture = captures.getStore()
      if (!capture) return write(chunk, ...rest)
      capture[key] += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8')
      const done = rest.find((value) => typeof value === 'function') as (() => void) | undefined
      done?.()
      return true
    }) as typeof stream.write
  }
}

type Started = { capture: Capture; deadline: number; receipt: string | undefined }

function start(timeoutMs: number): Started {
  install()
  return { capture: { stdout: '', stderr: '' }, deadline: performance.now() + timeoutMs, receipt: process.env[RECEIPT_ENV] }
}

function restore(started: Started): void {
  if (started.receipt === undefined) delete process.env[RECEIPT_ENV]
  else process.env[RECEIPT_ENV] = started.receipt
}

function finish(started: Started, code: number): RunResult {
  const timedOut = code === 124 || performance.now() >= started.deadline
  return { code: timedOut ? 124 : code, stdout: started.capture.stdout, stderr: started.capture.stderr, timedOut }
}

export function callCaptured(action: () => number, opts: { timeoutMs: number }): RunResult {
  const started = start(opts.timeoutMs)
  let code: number
  try {
    code = captures.run(started.capture, () => withInProcessChild(() => withRunDeadline(started.deadline, action)))
  } catch (e) {
    if (!(e instanceof RunDeadline)) throw e
    code = 124
  } finally {
    restore(started)
  }
  return finish(started, code)
}

export async function callCapturedAsync(action: () => Promise<number>, opts: { timeoutMs: number }): Promise<RunResult> {
  const started = start(opts.timeoutMs)
  let code: number
  try {
    code = await captures.run(started.capture, () => withInProcessChild(() => withRunDeadline(started.deadline, action)))
  } catch (e) {
    if (!(e instanceof RunDeadline)) throw e
    code = 124
  } finally {
    restore(started)
  }
  return finish(started, code)
}
