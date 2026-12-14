// launch-worker 의 main 을 부르는 프로세스 안에서 돌리는 도우미다. 테스트가 launch-worker 를 자식 프로세스로 띄우지 않게 한다.
// 결과는 자식 실행과 같은 꼴(code, stdout, stderr)이다. 실제 진입점처럼 main 이 던진 오류는 reportError 가 출력과 종료 코드로 바꾼다.
// 부르는 동안 process.env 를 env 로 바꾸고 cwd 로 옮긴 뒤 끝나면 되돌린다. 프로세스 전체 상태를 바꾸므로 한 번에 하나만 부른다.
// 진입점 계약(인자 해석, 종료 코드, 셸)은 launch-worker-checks.spec.ts 의 「CLI 와 함수 진입점 대응」 이 실제 실행으로 본다.
import { main, reportError, type SpecLint } from '../../scripts/worker/launch-worker.ts'
import { callCapturedAsync } from '../../scripts/lib/coordinator/captured-call.ts'
import type { AsyncRunner, RunResult, Runner } from '../../scripts/lib/proc.ts'
import { runAsync } from '../../scripts/lib/proc.ts'
import { resetEntry } from '../fixtures/entry-reset.ts'
import { specLintFromEnv } from '../fixtures/fake-spec-lint.ts'

export type InProcessLaunch = {
  env: NodeJS.ProcessEnv
  cwd?: string
  // 지시서 검사. 없으면 env 의 LAUNCH_FAKE_LINT 로 고른다(fake-spec-lint.ts). 그것도 없으면 진짜 검사다
  lint?: SpecLint
  runner?: Runner
  asyncRunner?: AsyncRunner
  timeoutMs?: number
}

export async function launchInProcess(argv: string[], opts: InProcessLaunch): Promise<RunResult> {
  const savedEnv = { ...process.env }
  const savedCwd = process.cwd()
  const savedExitCode = process.exitCode
  for (const key of Object.keys(process.env)) delete process.env[key]
  for (const [key, value] of Object.entries(opts.env)) if (value !== undefined) process.env[key] = value
  if (opts.cwd) process.chdir(opts.cwd)
  try {
    resetEntry()
    const lint = opts.lint ?? specLintFromEnv(opts.env)
    const execute = (opts.asyncRunner ?? runAsync) as typeof runAsync
    return await callCapturedAsync(
      async () => {
        process.exitCode = undefined
        try {
          return await main(argv, opts.runner, execute, lint)
        } catch (error) {
          reportError(error)
          return Number(process.exitCode ?? 1)
        }
      },
      { timeoutMs: opts.timeoutMs ?? 120_000 },
    )
  } finally {
    process.exitCode = savedExitCode
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, savedEnv)
    process.chdir(savedCwd)
  }
}
