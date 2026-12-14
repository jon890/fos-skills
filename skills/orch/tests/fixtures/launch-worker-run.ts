// launch-worker 를 같은 프로세스에서 돌리는 fixture 다. Orca 가짜는 동기 본문이라 함수로 평가한다.
// 함수 평가에는 timeoutMs, input, maxBuffer 를 적용하지 않는다. Orca 의 비동기 동작과 시간 제한은 실제 CLI와 lib-proc 회귀로 검증한다.
// 첫 지시 줄(spec-line)은 launch-worker 가 함수로 부른다. shell·외부 도구는 실제 실행한다.
// 지시서 검사는 호출마다 LAUNCH_FAKE_LINT 로 고른다(fake-spec-lint.ts). 없으면 진짜 검사다.
// launch 의 호출별 격리는 fixture 자식이 맡는다.
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main, reportError } from '../../scripts/worker/launch-worker.ts'
import { runAsync, withRunAsync } from '../../scripts/lib/proc.ts'
import { createStatefulAsyncRun, createStatefulRun } from './stateful-run.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import { memoryOf } from './github-memory-main.ts'
import type { MemorySpec } from './github-memory-main.ts'
import { resetEntry } from './entry-reset.ts'
import { withIssuesGitHub } from './issues-github.ts'
import { specLintFromEnv } from './fake-spec-lint.ts'

const fakeOrca = { resolveCommand: (argv: string[], env: NodeJS.ProcessEnv) => argv[0] === env.ORCA ? argv[0] : undefined }
export const statefulRun = createStatefulRun(fakeOrca)
// 같은 프로세스에서 평가하지 못한 orca 는 runAsync 로 실제로 띄운다(동기 실행으로 이벤트 루프를 멈추지 않는다)
const statefulAsyncRun = createStatefulAsyncRun(fakeOrca)

export const asyncRun: typeof runAsync = async (argv, opts = {}) => {
  const env = { ...process.env, ...opts.env }
  if (argv[0] === env.ORCA) return statefulAsyncRun(argv, opts)
  return runAsync(argv, opts)
}

// GITHUB_MEMORY 가 있으면 GitHub 포트를 그 파일로 만든 메모리 모델로 바꾼다(github-memory-main.ts 의 MemorySpec). 리뷰 PR 조회 사례가 쓴다.
// GITHUB_ISSUES_STATE 가 있으면 그 상태 파일의 이슈 메모리 모델이다(issues-github.ts). 기능 이슈 사례가 쓴다
function withMemory<T>(action: () => Promise<T>): Promise<T> {
  const issues = process.env.GITHUB_ISSUES_STATE
  if (issues) return withIssuesGitHub(issues, action)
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
    return await withMemory(() => withRunAsync(asyncRun, () => main(argv, statefulRun, asyncRun, specLintFromEnv())))
  } catch (error) {
    process.exitCode = undefined
    reportError(error)
    return Number(process.exitCode ?? 1)
  }
}

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  withMemory(() => withRunAsync(asyncRun, () => main(process.argv.slice(2), statefulRun, asyncRun, specLintFromEnv()))).then(
    (code) => { process.exitCode = code },
    reportError,
  )
}
