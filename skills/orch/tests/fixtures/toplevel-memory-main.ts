// main 을 내보내지 않고 불러올 때 바로 도는 스크립트(handoff-cleanup.ts, adopt-sessions.ts)를 GitHub 메모리 모델로 돌리는 실행기다.
//   node toplevel-memory-main.ts <스크립트> [인자...]
// github-memory-main.ts 와 같이 GITHUB_MEMORY 명세로 메모리 모델을 만들고, process.argv 를 스크립트를 바로 띄운 것처럼 바꾼 뒤
// withGitHub 안에서 스크립트 모듈을 불러온다. 모듈의 최상위 await 가 끝나면 종료 코드는 모듈이 정한 process.exitCode 다.
// gh 실행 파일은 띄우지 않고 argv 만 FAKE_GH_CALLS 에 남긴다. 포트 호출은 `<메서드> <인자>` 줄로 GITHUB_MEMORY_CALLS 에 쓴다.
// 명세에 handoff 칸이 있으면 handoff-cleanup 테스트의 옛 가짜 gh 와 같은 뜻의 모델(HandoffGitHub)을 쓴다.
//   open    열린 PR 의 head 이름 목록
//   states  PR 번호마다 상태. 없는 번호는 OPEN 이다(옛 가짜 gh 가 모든 번호에 답했다)
//   merged  head 이름마다 머지 시각. 머지된 PR 목록(--state merged --head)의 mergedAt 이다
//   fails   모든 호출이 실패한다
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryGitHub } from '../../scripts/lib/github/memory.ts'
import type { MemoryFailure } from '../../scripts/lib/github/memory.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery } from '../../scripts/lib/github/port.ts'
import { runProcess, withRun } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { memoryOf } from './github-memory-main.ts'
import type { MemorySpec } from './github-memory-main.ts'
import { portCallLine } from './github-memory.ts'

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

function confined(argv: string[], opts?: RunOptions): RunResult {
  const gh = process.env.GH
  if (basename(argv[0]) === 'gh' || (gh !== undefined && argv[0] === gh)) {
    if (process.env.FAKE_GH_CALLS) appendFileSync(process.env.FAKE_GH_CALLS, argv.slice(1).join(' ') + '\n')
    return { code: 97, stdout: '', stderr: `메모리 모델 실행기는 gh 를 띄우지 않는다: ${argv.slice(1).join(' ')}\n`, timedOut: false }
  }
  return runProcess(argv, opts)
}

const [script, ...args] = process.argv.slice(2)
if (!script) throw new Error('사용법: toplevel-memory-main.ts <스크립트> [인자...]')
const spec = JSON.parse(readFileSync(process.env.GITHUB_MEMORY!, 'utf8')) as MemorySpec & { handoff?: HandoffModel }
const memory = spec.handoff ? new HandoffGitHub(spec.handoff) : memoryOf(spec)
process.argv = [process.argv[0], resolve(script), ...args]
try {
  await withRun(confined, () => withGitHub(memory, () => import(pathToFileURL(resolve(script)).href)))
} finally {
  if (process.env.GITHUB_MEMORY_CALLS) writeFileSync(process.env.GITHUB_MEMORY_CALLS, memory.calls.map((call) => portCallLine(call) + '\n').join(''))
}
