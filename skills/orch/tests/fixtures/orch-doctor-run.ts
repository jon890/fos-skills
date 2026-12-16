// doctor 의 호출별 격리와 실제 git·hook 을 유지한다. 지연 orca 는 실제 실행으로 보낸다.
// GITHUB_MEMORY(명세 파일)가 있으면 GitHub 는 그 메모리 모델이 답한다(github-spec.ts 의 withMemorySpec)
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main, reportError } from '../../scripts/doctor/orch-doctor.ts'
import { runProcess } from '../../scripts/lib/proc.ts'
import { resetEntry } from './entry-reset.ts'
import { createStatefulRun } from './stateful-run.ts'
import { withMemorySpec } from './github-spec.ts'

export const statefulRun = createStatefulRun({
  resolveCommand(argv, env) {
    if (argv[0] === env.ORCA && !env.FAKE_SLEEP) return argv[0]
    if (argv[0] === env.PS) return argv[0]
    return undefined
  },
}, runProcess)

// script-server.ts 가 같은 프로세스에서 부르는 진입점이다
export async function serve(argv: string[]): Promise<number> {
  resetEntry()
  // 실제 진입점처럼 main 이 던진 오류는 reportError 가 출력과 종료 코드로 바꾼다
  try {
    return await withMemorySpec(process.env, () => main(argv, statefulRun))
  } catch (error) {
    process.exitCode = undefined
    reportError(error)
    return Number(process.exitCode ?? 1)
  }
}

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  withMemorySpec(process.env, () => main(process.argv.slice(2), statefulRun)).then(
    (code) => { process.exitCode = code },
    reportError,
  )
}
