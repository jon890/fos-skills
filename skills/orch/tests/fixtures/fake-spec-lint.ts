// 테스트가 launch-worker 의 main 에 넣는 지시서 검사 함수다(launch-worker.ts 의 SpecLint).
// launch-worker 를 같은 프로세스에서 부르는 fixture 가 호출마다 환경 변수로 고른다. 테스트 파일과 fixture 가 다른 프로세스라 함수를 직접 넘기지 못한다.
//   LAUNCH_FAKE_LINT 가 없으면 진짜 lintSpecs 다.
//   있으면 그 JSON(`{"findings": [...], "usage"?: "<이유>", "log"?: true}`)의 발견 목록을 낸다. usage 가 있으면 spec-lint 의 사용법 오류(검사하지 못함)를 던진다.
//   log 가 참이고 FAKE_LOG 가 있으면 받은 옵션을 `lint <JSON>` 한 줄로 남긴다. recommend 는 함수라 그 1등 값으로 바꿔 적는다.
import { appendFileSync } from 'node:fs'
import { lintSpecs, UsageError, type Finding, type LintOptions } from '../../scripts/spec/spec-lint.ts'
import type { SpecLint } from '../../scripts/worker/launch-worker.ts'

export const FAKE_LINT_ENV = 'LAUNCH_FAKE_LINT'

type FakeLint = { findings: Finding[]; usage?: string; log?: boolean }

// 가짜 검사가 남긴 옵션 한 줄. recommend 는 1등 값이다
export type LoggedLint = Omit<LintOptions, 'recommend'> & { recommend: unknown }

export function fakeLintValue(findings: Finding[], opts: { usage?: string; log?: boolean } = {}): string {
  return JSON.stringify({ findings, ...opts } satisfies FakeLint)
}

export function specLintFromEnv(env: NodeJS.ProcessEnv = process.env): SpecLint {
  const value = env[FAKE_LINT_ENV]
  if (!value) return lintSpecs
  const fake = JSON.parse(value) as FakeLint
  const log = fake.log ? env.FAKE_LOG : undefined
  return (options) => {
    if (log) appendFileSync(log, `lint ${JSON.stringify({ ...options, recommend: options.recommend?.(options.repo, '') ?? null })}\n`)
    if (fake.usage !== undefined) throw new UsageError(fake.usage)
    return fake.findings
  }
}
