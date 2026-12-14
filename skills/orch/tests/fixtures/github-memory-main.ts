// 스크립트의 main 을 GitHub 포트의 메모리 모델로 돌리는 같은 프로세스 실행기다. gh 실행 파일을 띄우지 않는다.
//   node github-memory-main.ts <스크립트> [인자...]
// GITHUB_MEMORY 파일의 { state, failures?, currentPr?, lists? } 로 MemoryGitHub 를 만든다.
//   state 는 MemoryState 의 일부(prs 같은 칸), failures 는 메서드마다 failNext 로 넣을 실패 목록, currentPr 은 번호 없는 pr view 가 고를 PR 이다.
//   lists 는 pr list 조건마다 줄 답(rows)이나 실패(failure)다. 조건의 칸이 모두 같은 첫 항목을 쓰고, 맞는 항목이 없으면 PR 사실에서 고른다.
// 스크립트의 main(argv) 를 withRun(gh 가둠 실행기, () => withGitHub(memory, ...)) 안에서 부른다.
// 가둠 실행기는 gh argv 를 FAKE_GH_CALLS 에 적고 종료 코드 97 로 끝낸다. 다른 명령은 실제로 실행한다.
// 끝나면 메모리 모델의 호출을 `<메서드> <인자>` 줄(github-memory.ts 의 portCallLine)로 GITHUB_MEMORY_CALLS 에 쓰고, 종료 코드는 main 의 값이다.
// 사용법 오류처럼 GitHub 에 닿지 않는 사례는 이 실행기 대신 스크립트를 직접 띄운다.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryGitHub } from '../../scripts/lib/github/memory.ts'
import type { MemoryFailure, MemoryMethod, MemoryState } from '../../scripts/lib/github/memory.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery } from '../../scripts/lib/github/port.ts'
import { runProcess, withRun } from '../../scripts/lib/proc.ts'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { portCallLine } from './github-memory.ts'

// cwd 가 있으면 그 폴더에서 부른 pr list 에만 답한다(저장소마다 다른 열린 PR)
export type ListAnswer = { query: Partial<PrListQuery>; cwd?: string; rows?: PrFacts[]; failure?: MemoryFailure }
export type MemorySpec = {
  state: Partial<MemoryState>
  failures?: Partial<Record<MemoryMethod, MemoryFailure[]>>
  currentPr?: string
  lists?: ListAnswer[]
}

class SpecGitHub extends MemoryGitHub {
  private readonly lists: ListAnswer[]
  // 지금 답하는 pr list 의 cwd. 호출 기록(onEveryCall)이 답(listRows)보다 먼저 돈다
  private listCwd: string | undefined

  constructor(spec: MemorySpec) {
    super({ ...spec.state, ...(spec.currentPr === undefined ? {} : { currentPr: spec.currentPr }) })
    this.lists = spec.lists ?? []
    this.onEveryCall((method, args) => {
      if (method === 'pulls.list') this.listCwd = (args[1] as { cwd?: string } | undefined)?.cwd
      const failure = method === 'pulls.list' ? this.answerOf(args[0] as PrListQuery)?.failure : undefined
      if (failure) this.failNext(method, failure)
    })
  }

  private answerOf(query: PrListQuery): ListAnswer | undefined {
    return this.lists.find((answer) => (answer.cwd === undefined || answer.cwd === this.listCwd) &&
      Object.entries(answer.query).every(([key, value]) => query[key as keyof PrListQuery] === value))
  }

  protected override listRows(query: PrListQuery): PrFacts[] | number | undefined {
    return this.answerOf(query)?.rows ?? super.listRows(query)
  }
}

export function memoryOf(spec: MemorySpec): MemoryGitHub {
  const memory = new SpecGitHub(spec)
  for (const [method, failures] of Object.entries(spec.failures ?? {})) {
    for (const failure of failures ?? []) memory.failNext(method as MemoryMethod, failure)
  }
  return memory
}

// gh 는 띄우지 않고 argv 만 남긴다. 포트를 거치지 않은 gh 호출이 있으면 테스트가 FAKE_GH_CALLS 로 알아챈다
function confined(argv: string[], opts?: RunOptions): RunResult {
  const gh = process.env.GH
  if (basename(argv[0]) === 'gh' || (gh !== undefined && argv[0] === gh)) {
    if (process.env.FAKE_GH_CALLS) appendFileSync(process.env.FAKE_GH_CALLS, argv.slice(1).join(' ') + '\n')
    return { code: 97, stdout: '', stderr: `메모리 모델 실행기는 gh 를 띄우지 않는다: ${argv.slice(1).join(' ')}\n`, timedOut: false }
  }
  return runProcess(argv, opts)
}

async function run(): Promise<number> {
  const [script, ...args] = process.argv.slice(2)
  if (!script) throw new Error('사용법: github-memory-main.ts <스크립트> [인자...]')
  const memory = memoryOf(JSON.parse(readFileSync(process.env.GITHUB_MEMORY!, 'utf8')) as MemorySpec)
  const module = await import(pathToFileURL(resolve(script)).href) as { main: (argv: string[]) => number | Promise<number> }
  try {
    return await withRun(confined, () => withGitHub(memory, () => module.main(args)))
  } finally {
    if (process.env.GITHUB_MEMORY_CALLS) writeFileSync(process.env.GITHUB_MEMORY_CALLS, memory.calls.map((call) => portCallLine(call) + '\n').join(''))
  }
}

if (import.meta.main) {
  run().then(
    (code) => { process.exitCode = code },
    (error) => { console.error(error); process.exitCode = 1 },
  )
}
