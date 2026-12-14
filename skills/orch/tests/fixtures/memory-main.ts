// 스크립트를 GitHub 메모리 모델 안에서 띄우는 실행기다. gh 실행 파일을 띄우지 않는다.
//   node memory-main.ts <스크립트> [인자...]
// process.argv 를 `node <스크립트> [인자...]` 로 바꾸고 메모리 모델 안에서 스크립트 모듈을 import 한다.
//   main 을 내보내는 스크립트(import.meta.main 으로 지키는 스크립트)는 그 main(인자) 를 불러 종료 코드로 삼는다.
//   main 을 내보내지 않고 import 되자마자 도는 스크립트(board-release.ts, handoff-cleanup.ts 같은 것)는 스크립트가 정한 process.exitCode 다.
// 메모리 모델은 환경 변수로 고른다.
//   GITHUB_ISSUES_STATE  이슈 상태 파일(issues-github.ts 의 FileIssuesGitHub). 자식 프로세스와 두 맥이 같은 파일을 함께 쓴다
//   GITHUB_MEMORY        명세 파일(github-memory-main.ts 의 MemorySpec). handoff 칸이 있으면 handoff-cleanup 테스트의 모델(HandoffGitHub)이다
//   둘 다 없으면 빈 메모리 모델이다
// 포트 호출은 GITHUB_MEMORY_CALLS 에 JSON 줄({method, args, pid})로 붙는다. GITHUB_MEMORY_DELAY_MS 가 있으면 포트 호출마다 그만큼 멈춘다(멈춘 gh 를 흉내 낸다).
// 스크립트가 skills/orch 안의 .ts 를 node 로 다시 띄우면(run, runAsync) 그 자식도 이 실행기로 띄워 같은 모델을 읽게 한다.
// 포트를 거치지 않은 gh 호출은 argv 를 FAKE_GH_CALLS 에 적고 종료 코드 97 로 끝난다.
import { appendFileSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery } from '../../scripts/lib/github/port.ts'
import { runAsync, runProcess, withRun, withRunAsync } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { memoryOf } from './github-memory-main.ts'
import type { MemorySpec } from './github-memory-main.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure } from './github-memory-model.ts'
import { withIssuesGitHub } from './issues-github.ts'

const SELF = fileURLToPath(import.meta.url)
const ORCH = fileURLToPath(new URL('../../', import.meta.url))

// handoff-cleanup 테스트의 옛 가짜 gh 와 같은 뜻의 모델
//   open    열린 PR 의 head 이름 목록
//   states  PR 번호마다 상태. 없는 번호는 OPEN 이다(옛 가짜 gh 가 모든 번호에 답했다)
//   merged  head 이름마다 머지 시각. 머지된 PR 목록(--state merged --head)의 mergedAt 이다
//   fails   모든 호출이 실패한다
export type HandoffModel = { open?: string[]; states?: Record<string, string>; merged?: Record<string, string>; fails?: boolean }

class HandoffGitHub extends MemoryGitHub {
  private readonly model: HandoffModel

  constructor(model: HandoffModel) {
    super()
    this.model = model
  }

  protected override failureOf(): MemoryFailure | undefined {
    return this.model.fails ? { kind: 'exit', code: 1 } : undefined
  }

  protected override pr(n: number | string): PrFacts | undefined {
    return { state: this.model.states?.[String(n)] ?? 'OPEN' }
  }

  protected override listRows(query: PrListQuery): PrFacts[] | number | undefined {
    if (query.state === 'merged' && query.head !== undefined) {
      const at = this.model.merged?.[query.head]
      return at ? [{ mergedAt: at }] : []
    }
    return (this.model.open ?? []).map((headRefName) => ({ headRefName }))
  }
}

// skills/orch 안의 .ts 를 node 로 띄우는 argv 면 이 실행기를 끼운 argv 다
function relaunched(argv: string[]): string[] {
  const script = argv[0] === process.execPath ? argv.slice(1).find((arg) => !arg.startsWith('--')) : undefined
  if (!script || !script.endsWith('.ts') || !resolve(script).startsWith(ORCH) || resolve(script) === SELF) return argv
  const at = argv.indexOf(script)
  return [...argv.slice(0, at), SELF, ...argv.slice(at)]
}

function confined(argv: string[], opts?: RunOptions): RunResult {
  const gh = process.env.GH
  if (basename(argv[0]) === 'gh' || (gh !== undefined && argv[0] === gh)) {
    if (process.env.FAKE_GH_CALLS) appendFileSync(process.env.FAKE_GH_CALLS, argv.slice(1).join(' ') + '\n')
    return { code: 97, stdout: '', stderr: `메모리 모델 실행기는 gh 를 띄우지 않는다: ${argv.slice(1).join(' ')}\n`, timedOut: false }
  }
  return runProcess(relaunched(argv), opts)
}

const [script, ...args] = process.argv.slice(2)
if (!script) throw new Error('사용법: memory-main.ts <스크립트> [인자...]')
const file = resolve(script)
process.argv = [process.argv[0], file, ...args]

const issues = process.env.GITHUB_ISSUES_STATE
const spec = process.env.GITHUB_MEMORY ? JSON.parse(readFileSync(process.env.GITHUB_MEMORY, 'utf8')) as MemorySpec & { handoff?: HandoffModel } : { state: {} }
const memory = spec.handoff ? new HandoffGitHub(spec.handoff) : memoryOf(spec)
const delay = Number(process.env.GITHUB_MEMORY_DELAY_MS ?? 0)
if (delay > 0) memory.onEveryCall(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay) })

const run = async (): Promise<void> => {
  const module = await import(pathToFileURL(file).href) as { main?: (argv: string[]) => number | Promise<number> }
  if (typeof module.main === 'function') process.exitCode = await module.main(args)
  // import.meta.main 으로 지키는 스크립트가 main 을 내보내지 않으면 아무것도 돌지 않는다. 조용히 0 으로 끝나지 않게 알린다
  else if (/\bimport\.meta\.main\b/.test(readFileSync(file, 'utf8'))) throw new Error(`${file} 는 import.meta.main 으로 지키므로 main 을 내보내야 memory-main.ts 로 띄울 수 있다`)
}
const sandboxed = () => withRun(confined, () => withRunAsync((argv, opts) => runAsync(relaunched(argv), opts), run))
const record = () => {
  if (issues || !process.env.GITHUB_MEMORY_CALLS || memory.calls.length === 0) return
  appendFileSync(process.env.GITHUB_MEMORY_CALLS, memory.calls.map((call) => JSON.stringify({ method: call.method, args: call.args, pid: process.pid }) + '\n').join(''))
}
try {
  await (issues ? withIssuesGitHub(issues, sandboxed) : withGitHub(memory, sandboxed))
} finally {
  record()
}
