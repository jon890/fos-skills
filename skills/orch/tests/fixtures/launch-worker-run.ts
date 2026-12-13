// 함수 평가에는 timeoutMs·input·maxBuffer 를 적용하지 않는다.
// 이 fixture의 Orca 가짜는 동기 본문만 허용한다. Orca 호출의 timeoutMs는 함수 평가에 적용하지 않는다.
// Orca의 비동기 동작·시간 제한은 실제 CLI와 lib-proc 회귀로 검증한다.
// shell·외부 도구와 실행 옵션이 있는 spec 호출은 실제 실행으로 넘긴다.
// launch 의 호출별 격리는 fixture 자식이 맡는다. hook·shell·외부 도구는 실제 실행한다.
// Orca 가짜는 동기 본문이고 spec 명령의 main은 동기 출력만 하므로 함수로 호출한다.
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main, reportError } from '../../scripts/worker/launch-worker.ts'
import { main as specLine } from '../../scripts/spec/spec-line.ts'
import { runAsync, scriptCommand, withRunAsync } from '../../scripts/lib/proc.ts'
import type { RunResult } from '../../scripts/lib/proc.ts'
import { createStatefulAsyncRun, createStatefulRun } from './stateful-run.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import { memoryOf } from './github-memory-main.ts'
import type { MemorySpec } from './github-memory-main.ts'
import { resetEntry } from './entry-reset.ts'

const fakeOrca = { resolveCommand: (argv: string[], env: NodeJS.ProcessEnv) => argv[0] === env.ORCA ? argv[0] : undefined }
export const statefulRun = createStatefulRun(fakeOrca)
// 같은 프로세스에서 평가하지 못한 orca 는 runAsync 로 실제로 띄운다(동기 실행으로 이벤트 루프를 멈추지 않는다)
const statefulAsyncRun = createStatefulAsyncRun(fakeOrca)

// 동기 main만 지원한다. 출력 수집은 await 없이 끝나고 예외가 나도 바로 복구한다.
export function captureMain(main: (argv: string[]) => number, argv: string[]): RunResult {
  const out = process.stdout.write
  const err = process.stderr.write
  let stdout = ''
  let stderr = ''
  process.stdout.write = ((data: string | Uint8Array) => { stdout += typeof data === 'string' ? data : Buffer.from(data).toString(); return true }) as typeof out
  process.stderr.write = ((data: string | Uint8Array) => { stderr += typeof data === 'string' ? data : Buffer.from(data).toString(); return true }) as typeof err
  try {
    return { code: main(argv), stdout, stderr, timedOut: false }
  } catch (error) {
    return { code: 1, stdout, stderr: stderr + `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`, timedOut: false }
  } finally {
    process.stdout.write = out
    process.stderr.write = err
  }
}

const SPEC_LINE = fileURLToPath(new URL('../../scripts/spec/spec-line.ts', import.meta.url))

export const asyncRun: typeof runAsync = async (argv, opts = {}) => {
  const env = { ...process.env, ...opts.env }
  if (argv[0] === env.ORCA) return statefulAsyncRun(argv, opts)
  for (const [script, main] of [[SPEC_LINE, specLine]] as const) {
    const command = scriptCommand(script, [])
    // spec 호출에는 실행 옵션이 없다. 별도 env/cwd/시간·출력 제한을 요구하면 실제 실행한다.
    if (Object.keys(opts).length === 0 && command.every((arg, index) => argv[index] === arg)) return captureMain(main, argv.slice(command.length))
  }
  return runAsync(argv, opts)
}

// GITHUB_MEMORY 가 있으면 GitHub 포트를 그 파일로 만든 메모리 모델로 바꾼다(github-memory-main.ts 의 MemorySpec). 리뷰 PR 조회 사례가 쓴다
function withMemory<T>(action: () => Promise<T>): Promise<T> {
  const file = process.env.GITHUB_MEMORY
  if (!file) return action()
  return withGitHub(memoryOf(JSON.parse(fs.readFileSync(file, 'utf8')) as MemorySpec), action)
}

// script-server.ts 가 같은 프로세스에서 부르는 진입점이다
export async function serve(argv: string[]): Promise<number> {
  resetEntry()
  // 실제 진입점처럼 main 이 던진 오류는 reportError 가 출력과 종료 코드로 바꾼다
  try {
    // lib 이 runAsync 를 직접 부르는 Orca 조회(ownership.ts 등)도 가짜 orca 를 같은 프로세스에서 평가한다
    return await withMemory(() => withRunAsync(asyncRun, () => main(argv, statefulRun, asyncRun)))
  } catch (error) {
    process.exitCode = undefined
    reportError(error)
    return Number(process.exitCode ?? 1)
  }
}

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  withMemory(() => withRunAsync(asyncRun, () => main(process.argv.slice(2), statefulRun, asyncRun))).then(
    (code) => { process.exitCode = code },
    reportError,
  )
}
