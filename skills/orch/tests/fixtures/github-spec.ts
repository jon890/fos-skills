// 테스트가 GitHub 메모리 모델 명세(MemorySpec)를 파일로 주고받는 도우미다. 명세로 메모리 모델을 만드는 memoryOf 도 여기 둔다.
// 이 파일은 프로세스를 띄우지 않는다. 명세를 프로세스 실행기로 돌리는 쪽은 github-memory-main.ts 다.
// 실행기는 withMemorySpec 으로 명세 파일을 매 호출 읽어 withGitHub 로 감싸고, 끝나면 포트 호출을 JSON 줄로 호출 기록 파일에 붙인다.
// 테스트가 호출 사이에 명세 파일을 바꾸면 다음 호출이 바뀐 상태를 본다. 메모리 모델이 바꾼 상태(머지, 브랜치 갱신)는 명세에 돌려 쓰지 않는다.
// 바뀐 상태를 보려면 호출 기록(memoryCalls)의 메서드와 인자를 본다.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { ghTickOffline } from '../../scripts/lib/github/gh-tick.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts, PrListQuery } from '../../scripts/lib/github/port.ts'
import { MemoryGitHub } from './github-memory-model.ts'
import type { MemoryFailure, MemoryMethod, MemoryState } from './github-memory-model.ts'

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


// skipped 는 그 호출 때 틱에 GitHub 연결 실패 표시가 있었는지다. gh 를 거치는 메서드는 이때 실행 없이 건너뛴다. pid 는 호출한 프로세스다
export type MemoryCall = { method: string; args: unknown[]; skipped: boolean; pid: number }

export function writeMemorySpec(file: string, spec: MemorySpec): void {
  writeFileSync(file, JSON.stringify(spec))
}

export function readMemorySpec(file: string): MemorySpec {
  return JSON.parse(readFileSync(file, 'utf8')) as MemorySpec
}

// 호출 기록 파일의 포트 호출. 파일이 없으면 빈 목록이다
export function memoryCalls(file: string): MemoryCall[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as MemoryCall)
}

// pr list 의 행(number 가 있는 객체)을 state.prs 로 옮긴다. 번호가 열쇠이고 number 칸은 메모리 모델이 다시 붙인다
export function prsState(rows: readonly Record<string, unknown>[]): Record<string, PrFacts> {
  return Object.fromEntries(rows.map(({ number, ...facts }) => [String(number), facts]))
}

// GITHUB_MEMORY(명세 파일)가 있으면 그 명세의 메모리 모델로 action 을 돌린다. GITHUB_MEMORY_CALLS 가 있으면 포트 호출을 거기에 붙인다
export function withMemorySpec<T>(env: NodeJS.ProcessEnv, action: () => T): T {
  const file = env.GITHUB_MEMORY
  if (!file) return action()
  const memory = memoryOf(readMemorySpec(file))
  // 메모리 모델은 호출을 적은 뒤 틱의 연결 실패 표시를 보고 건너뛴다. 그 순간의 표시를 호출마다 같이 남긴다
  const skipped: boolean[] = []
  memory.onEveryCall(() => { skipped[memory.calls.length - 1] = ghTickOffline() })
  const record = () => {
    if (!env.GITHUB_MEMORY_CALLS) return
    appendFileSync(env.GITHUB_MEMORY_CALLS, memory.calls.map((call, i) =>
      JSON.stringify({ method: call.method, args: call.args, skipped: skipped[i] ?? false, pid: process.pid }) + '\n').join(''))
  }
  let result: T
  try {
    result = withGitHub(memory, action)
  } catch (e) {
    record()
    throw e
  }
  if (result instanceof Promise) return result.finally(record) as T
  record()
  return result
}
