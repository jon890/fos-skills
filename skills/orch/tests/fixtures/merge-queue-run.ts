// 큐의 판정 함수는 별도 환경에서 실행하고 GitHub 는 메모리 모델, git 가짜는 같은 프로세스의 함수로 부른다.
// 실제 CLI 와 신호 경계 테스트는 merge_queue.ts 를 직접 실행한다. GitHub 에 닿지 않는 사례(사용법, 신호, 종료 코드)만 그렇게 본다.
//
// serve 와 직접 실행 갈래는 FAKE_STATE 의 가짜 상태를 memoryFromFakeState 로 옮겨 withGitHub(memory, () => main(argv, runner)) 를 부른다.
// 포트 호출은 한 줄에 하나씩 `<메서드> <인자>`(github-memory.ts 의 portCallLine)로 FAKE_LOG 에 적는다. 끝나면 바뀐 가짜 상태를 FAKE_STATE 에 되돌려 쓴다.
// 포트를 거치지 않은 gh 호출은 argv 를 FAKE_GH_CALLS 에 적고 종료 코드 97 로 끝난다. 테스트는 그 파일이 비었는지 본다.
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ghPort } from '../../scripts/lib/github/gh-port.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import { main, onSignal } from '../../scripts/queue/merge_queue.ts'
import { runProcess } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { FAKE_GIT } from './merge-queue-fakes.ts'
import { resetEntry } from './entry-reset.ts'
import { fakeStateFromMemory, memoryFromFakeState, portCallLine } from './github-memory.ts'
import type { FakeStateGitHub } from './github-memory.ts'

const require = createRequire(import.meta.url)
const gitBody = new Function('require', 'process', FAKE_GIT)

// 가짜 git 은 실행 파일과 같은 본문에 argv, 환경, 출력, 종료 경계만 제공한다. 상태 파일은 실제로 쓴다.
// gh 는 띄우지 않는다. 포트를 거치지 않은 gh 호출이라 종료 코드 97 로 끝낸다
export function statefulRun(fakeGit: boolean) {
  return (argv: string[], opts: RunOptions = {}): RunResult => {
    const command = basename(argv[0])
    if (command === 'gh') return { code: 97, stdout: '', stderr: `머지 큐 실행기는 gh 를 띄우지 않는다: ${argv.slice(1).join(' ')}\n`, timedOut: false }
    if (!(command === 'git' && fakeGit)) return runProcess(argv, opts)
    let stdout = ''
    let stderr = ''
    let code = 0
    const exited = Symbol('fake-exit')
    const fakeFs = {
      ...fs,
      writeSync(fd: number, data: string | Uint8Array) {
        const text = typeof data === 'string' ? data : Buffer.from(data).toString()
        if (fd === 1) stdout += text
        else if (fd === 2) stderr += text
        else throw new Error(`가짜 출력 파일 번호: ${fd}`)
        return Buffer.byteLength(text)
      },
    }
    try {
      gitBody((name: string) => name === 'node:fs' ? fakeFs : require(name), {
        argv: [process.execPath, argv[0], ...argv.slice(1)],
        env: { ...process.env, ...opts.env },
        exit(status = 0) { code = status; throw exited },
      })
    } catch (error) {
      if (error !== exited) {
        code = 1
        stderr += `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
      }
    }
    return { code, stdout, stderr, timedOut: false }
  }
}

// 포트를 거치지 않은 gh argv 를 FAKE_GH_CALLS 에 적는다(statefulRun 이 97 로 끝낸다). git 은 fakeGit 이면 가짜다
export function portRunner(fakeGit: boolean) {
  const run = statefulRun(fakeGit)
  return (argv: string[], opts?: RunOptions): RunResult => {
    if (basename(argv[0]) === 'gh' && process.env.FAKE_GH_CALLS) fs.appendFileSync(process.env.FAKE_GH_CALLS, argv.slice(1).join(' ') + '\n')
    return run(argv, opts)
  }
}

// 메모리 모델의 호출을 FAKE_LOG 에 호출 차례대로 바로 적는다. 가짜 gh 와 git 의 줄과 섞여도 차례가 맞는다
export function logPortCalls(memory: FakeStateGitHub): void {
  const log = process.env.FAKE_LOG
  if (!log) return
  memory.onEveryCall(() => {
    const call = memory.calls.at(-1)
    if (call) fs.appendFileSync(log, portCallLine(call) + '\n')
  })
}

// 가짜 상태 파일을 메모리 모델로 열어 action 을 돌리고, 끝나면 바뀐 상태를 되돌려 쓴다
export async function withFakeState<T>(threads: string | null, action: (memory: FakeStateGitHub) => Promise<T>): Promise<T> {
  const stateFile = process.env.FAKE_STATE!
  const memory = memoryFromFakeState(JSON.parse(fs.readFileSync(stateFile, 'utf8')), threads, stateFile)
  logPortCalls(memory)
  try {
    return await withGitHub(memory, () => action(memory))
  } finally {
    fs.writeFileSync(stateFile, JSON.stringify(fakeStateFromMemory(memory)))
  }
}

// 마지막 --threads-cmd 가 'echo N' 이면 N 이다. 다른 명령은 null 이라 스레드 조회마다 그 명령을 gh 구현처럼 bash 로 돌린다
function threadsOf(argv: string[]): string | null {
  const at = argv.lastIndexOf('--threads-cmd')
  return at >= 0 ? /^echo (\S*)$/.exec(argv[at + 1] ?? '')?.[1] ?? null : null
}

function runQueue(argv: string[]): Promise<number> {
  const threads = threadsOf(argv)
  return withFakeState(threads, (memory) => {
    if (threads === null) memory.pulls = { ...memory.pulls, unresolvedThreads: ghPort.pulls.unresolvedThreads }
    return main(argv, portRunner(process.env.MERGE_QUEUE_FAKE_GIT === '1'))
  })
}

// script-server.ts 가 같은 프로세스에서 부르는 진입점이다. 가짜 git 사용 여부는 호출의 환경으로 정한다
export async function serve(argv: string[]): Promise<number> {
  resetEntry()
  return runQueue(argv)
}

// 직접 실행하면 진입점처럼 신호 처리기를 건다. 신호 테스트가 메모리 모델로 큐를 띄워 끊는다
if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  runQueue(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (error) => { console.error(error); process.exitCode = 1 },
  )
}
