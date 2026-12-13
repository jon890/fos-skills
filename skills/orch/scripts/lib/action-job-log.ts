// Actions job 로그. 옛 gh 가 --allow-escape-sequences 를 모르면 그 옵션 없이 다시 읽는다(lib/github/gh-port.ts 의 checks.jobLog).
import { github } from './github/port.ts'
import type { RunResult } from './proc.ts'

export function readJobLog(cwd: string, host: string, slug: string, job: number | string): RunResult {
  const got = github().checks.jobLog({ host, slug }, job, { cwd })
  if (got.ok) return { code: 0, stdout: got.value, stderr: '', timedOut: false }
  return { code: got.failure.code, stdout: got.failure.stdout, stderr: got.failure.stderr, timedOut: got.failure.kind === 'timeout' }
}
