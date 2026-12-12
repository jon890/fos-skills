import { gh } from './gh.ts'
import type { RunResult } from './proc.ts'

export function readJobLog(cwd: string, host: string, slug: string, job: number | string): RunResult {
  const endpoint = ['--hostname', host, `repos/${slug}/actions/jobs/${job}/logs`]
  const options = { cwd, cache: false }
  const result = gh(['api', '--allow-escape-sequences', ...endpoint], options)
  if (result.code !== 0 && /^unknown flag: --allow-escape-sequences\s*$/im.test(result.stderr)) {
    return gh(['api', ...endpoint], options)
  }
  return result
}
