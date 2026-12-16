// launch-worker 를 같은 프로세스에서 돌리는 fixture 다. Orca 가짜는 동기 본문이라 함수로 평가한다.
// 함수 평가에는 timeoutMs, input, maxBuffer 를 적용하지 않는다. Orca 의 비동기 동작과 시간 제한은 실제 CLI와 lib-proc 회귀로 검증한다.
// 지시서 검사는 호출마다 LAUNCH_FAKE_LINT 로 고른다(fake-spec-lint.ts). 없으면 진짜 검사다.
import * as fs from 'node:fs'
import { main, reportError } from '../../scripts/worker/launch-worker.ts'
import { run, runAsync } from '../../scripts/lib/proc.ts'
import { createStatefulRun } from './stateful-run.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import { memoryOf } from './github-spec.ts'
import type { MemorySpec } from './github-spec.ts'
import { withIssuesGitHub } from './issues-github.ts'
import { specLintFromEnv } from './fake-spec-lint.ts'

export const launchRunner = (fallback: typeof run) => createStatefulRun({
  resolveCommand: (argv, env) => [env.ORCA, env.CODEX_BIN, env.GROK_BIN].includes(argv[0]) ? argv[0] : undefined,
}, fallback)

// GITHUB_MEMORY 가 있으면 GitHub 포트를 그 파일로 만든 메모리 모델로 바꾼다. 리뷰 PR 조회 사례가 쓴다.
// GITHUB_ISSUES_STATE 가 있으면 그 상태 파일의 이슈 메모리 모델이다(issues-github.ts). 기능 이슈 사례가 쓴다
function withMemory<T>(action: () => Promise<T>): Promise<T> {
  const issues = process.env.GITHUB_ISSUES_STATE
  if (issues) return withIssuesGitHub(issues, action)
  const file = process.env.GITHUB_MEMORY
  if (!file) return action()
  return withGitHub(memoryOf(JSON.parse(fs.readFileSync(file, 'utf8')) as MemorySpec), action)
}

export async function serve(argv: string[]): Promise<number> {
  // 실제 진입점처럼 main 이 던진 오류는 reportError 가 출력과 종료 코드로 바꾼다
  try {
    return await withMemory(() => main(argv, undefined, runAsync, specLintFromEnv()))
  } catch (error) {
    process.exitCode = undefined
    reportError(error)
    return Number(process.exitCode ?? 1)
  }
}
