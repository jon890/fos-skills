// 알림 main 의 호출별 프로세스 격리는 유지하고 orca 가짜만 함수로 실행한다. GitHub 는 메모리 모델이다.
//   FAKE_PRS  열린 PR 목록(pr list 의 답) JSON 파일. 호출마다 읽는다
//   GH_FAILS  있으면 모든 GitHub 호출이 실패한다
// 로그인 계정은 me 다.
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main, reportError } from '../../scripts/queue/notify-conflicts.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery } from '../../scripts/lib/github/types.ts'
import { createStatefulRun } from './stateful-run.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure } from './github-memory-model.ts'

class ConflictsGitHub extends MemoryGitHub {
  constructor() {
    super({ user: 'me' })
  }

  protected override failureOf(): MemoryFailure | undefined {
    return process.env.GH_FAILS ? { kind: 'exit', code: 1 } : undefined
  }

  protected override listRows(_query: PrListQuery): PrFacts[] {
    return JSON.parse(fs.readFileSync(process.env.FAKE_PRS!, 'utf8')) as PrFacts[]
  }
}

// orca 가짜만 같은 프로세스에서 평가한다. git 은 실제로 띄운다(이 진입점을 자식으로 띄우는 notify-conflicts.spec.ts 가 실제 git 저장소를 쓴다)
const statefulRun = createStatefulRun({ resolveCommand: (argv, env) => (argv[0] === env.ORCA ? argv[0] : undefined) })

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  withGitHub(new ConflictsGitHub(), () => main(process.argv.slice(2), statefulRun)).then(
    (code) => { process.exitCode = code },
    reportError,
  )
}
