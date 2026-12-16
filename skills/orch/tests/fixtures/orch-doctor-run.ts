// GITHUB_MEMORY(명세 파일)가 있으면 GitHub 는 그 메모리 모델이 답한다(github-spec.ts 의 withMemorySpec)
import { main, reportError } from '../../scripts/doctor/orch-doctor.ts'
import { run, type Runner } from '../../scripts/lib/proc.ts'
import { createStatefulRun } from './stateful-run.ts'
import { withMemorySpec } from './github-spec.ts'

export const doctorRunner = (fallback: Runner) => createStatefulRun({
  resolveCommand(argv, env) {
    if (argv[0] === env.ORCA && !env.FAKE_SLEEP) return argv[0]
    if (argv[0] === env.PS) return argv[0]
    return undefined
  },
}, fallback)

export async function serve(argv: string[]): Promise<number> {
  // 실제 진입점처럼 main 이 던진 오류는 reportError 가 출력과 종료 코드로 바꾼다
  try {
    return await withMemorySpec(process.env, () => main(argv, run))
  } catch (error) {
    process.exitCode = undefined
    reportError(error)
    return Number(process.exitCode ?? 1)
  }
}
