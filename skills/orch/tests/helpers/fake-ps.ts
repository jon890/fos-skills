// 프로세스의 시작 시각과 명령줄을 묻는 ps 에 답하는 가짜(lib/process.ts 의 identity). 자식 프로세스를 띄우지 않는다.
// `ps -p <pid> -o ...` 꼴(옵션 순서는 상관없다)만 받는다. 살아 있는 pid 에는 pid 마다 고정된 한 줄로, 없는 pid 에는 1 로 답한다.
// 명령줄은 `node test-process-<pid>` 다. 루프 프로세스(orch-loop)로 보이지 않는다. 그 밖의 명령은 refuse 로 넘긴다.
// 실행권(lib/queue/pr-claim.ts)과 잠금이 주인의 생존을 확인할 때 쓴다.
import { basename } from 'node:path'
import type { RunOptions, RunResult, Runner } from '../../scripts/lib/proc.ts'

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function fakePs(refuse: Runner): Runner {
  return (argv: string[], opts: RunOptions = {}): RunResult => {
    const at = argv.indexOf('-p')
    if (basename(argv[0]) !== 'ps' || at < 0) return refuse(argv, opts)
    const pid = Number(argv[at + 1])
    if (!Number.isInteger(pid) || !alive(pid)) return { code: 1, stdout: '', stderr: '', timedOut: false }
    const start = argv.includes('lstart=') ? 'Mon Dec 14 00:00:00 2026 ' : ''
    return { code: 0, stdout: `${start}node test-process-${pid}\n`, stderr: '', timedOut: false }
  }
}
