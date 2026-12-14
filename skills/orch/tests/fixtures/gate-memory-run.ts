// `orch queue gate`(queue/gate.ts)를 GitHub 포트의 메모리 모델로 돌린다. gh 실행 파일을 띄우지 않는다.
// FAKE_STATE 의 가짜 상태 JSON 을 memoryFromFakeState 로 옮기고 withGitHub(memory, () => main(argv, runner)) 를 부른다.
// runner 는 git 만 가짜(statefulRun)로 넘긴다. gh argv 를 받으면 FAKE_GH_CALLS 에 적고 종료 코드 97 로 끝낸다.
// 테스트는 FAKE_GH_CALLS 가 비었는지(가짜 gh 호출 0번) 단언한다. 메모리 모델의 호출은 한 줄에 하나씩 `메서드 이름<탭>인자 JSON` 으로 FAKE_PORT_CALLS 에 적고,
// 머지 큐 실행기와 같은 `<메서드> <인자>` 줄(merge-queue-run.ts 의 logPortCalls)로 FAKE_LOG 에도 적는다.
// --threads-cmd 'echo N' 의 N 을 PR 의 미해결 스레드 수로 쓴다. 다른 명령은 시작할 때 한 번 bash 로 돌려 그 출력이나 실패를 스레드 조회의 답으로 쓴다.
// GATE_REAL_GIT=1 이면 git 도 바깥 실행 함수(proc.ts 의 currentRunner)로 넘긴다. 직접 실행이면 실제 git 이고, 테스트가 in-process.ts 로 부르면 그 테스트의 가짜(git 메모리 가짜)다.
// bash 로 도는 스레드 명령도 같은 바깥 실행 함수로 넘긴다.
// FAKE_NOW 가 있으면 Date.now 를 그 시각으로 고정한다. 끝나면 바뀐 가짜 상태를 FAKE_STATE 에 되돌려 쓴다.
import * as fs from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import { currentRunner } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { main } from '../../scripts/queue/gate.ts'
import { fakeStateFromMemory, memoryFromFakeState } from './github-memory.ts'
import { logPortCalls, statefulRun } from './merge-queue-run.ts'

export async function runGate(argv: string[]): Promise<number> {
  if (process.env.FAKE_NOW) {
    const now = Date.parse(process.env.FAKE_NOW)
    Date.now = () => now
  }
  const outer = currentRunner()
  const stateFile = process.env.FAKE_STATE!
  const at = argv.indexOf('--threads-cmd')
  const command = at >= 0 ? argv[at + 1] ?? '' : ''
  let threads = /^echo (\S*)$/.exec(command)?.[1] ?? null
  let threadsFailed: RunResult | null = null
  if (command && threads === null) {
    const done = outer(['bash', '-c', command])
    if (done.code === 0) threads = done.stdout.trim()
    else threadsFailed = done
  }
  const memory = memoryFromFakeState(JSON.parse(fs.readFileSync(stateFile, 'utf8')), threads)
  logPortCalls(memory)
  if (threadsFailed) {
    const { code, stdout, stderr } = threadsFailed
    memory.onEveryCall((method) => { if (method === 'pulls.unresolvedThreads') memory.failNext(method, { kind: 'exit', code, stdout, stderr }) })
  }
  const git = process.env.GATE_REAL_GIT === '1' ? outer : statefulRun(process.env.MERGE_QUEUE_FAKE_GIT === '1', outer)
  const runner = (args: string[], opts?: RunOptions): RunResult => {
    if (basename(args[0]) === 'gh') {
      if (process.env.FAKE_GH_CALLS) fs.appendFileSync(process.env.FAKE_GH_CALLS, args.slice(1).join(' ') + '\n')
      return { code: 97, stdout: '', stderr: `메모리 모델 실행기는 gh 를 띄우지 않는다: ${args.slice(1).join(' ')}\n`, timedOut: false }
    }
    return git(args, opts)
  }
  try {
    return await withGitHub(memory, () => main(argv, runner))
  } finally {
    fs.writeFileSync(stateFile, JSON.stringify(fakeStateFromMemory(memory)))
    if (process.env.FAKE_PORT_CALLS) {
      fs.appendFileSync(process.env.FAKE_PORT_CALLS, memory.calls.map((call) => `${call.method}\t${JSON.stringify(call.args)}\n`).join(''))
    }
  }
}

if (import.meta.main || (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  runGate(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (error) => { console.error(error); process.exitCode = 1 },
  )
}
