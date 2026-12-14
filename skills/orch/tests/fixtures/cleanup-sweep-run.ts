// 호출별 프로세스 격리를 유지하고 동기 명령 가짜만 공통 평가기로 보낸다.
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main, reportError } from '../../scripts/cleanup/cleanup-sweep.ts'
import { asyncRun, statefulRun } from './cleanup-stateful-run.ts'
import { withRunAsync } from '../../scripts/lib/proc.ts'
import { withCleanupGitHub } from './cleanup-github.ts'
export { statefulRun } from './cleanup-stateful-run.ts'

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  // GitHub 는 FAKE_STATE 의 정리 메모리 모델이 답한다(cleanup-github.ts)
  withRunAsync(asyncRun, () => withCleanupGitHub(process.env, async () => main(process.argv.slice(2), statefulRun))).then(
    (code) => { process.exitCode = code },
    reportError,
  )
}
