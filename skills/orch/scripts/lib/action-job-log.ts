import { gh } from './gh.ts'
import type { RunResult } from './proc.ts'

export function readJobLog(cwd: string, host: string, slug: string, job: number | string): RunResult {
  return gh(['api', '--allow-escape-sequences', '--hostname', host, `repos/${slug}/actions/jobs/${job}/logs`], { cwd, cache: false })
}
