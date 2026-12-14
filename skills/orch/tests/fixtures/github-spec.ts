// 테스트가 GitHub 메모리 모델 명세(github-memory-main.ts 의 MemorySpec)를 파일로 주고받는 도우미다.
// 실행기는 withMemorySpec 으로 명세 파일을 매 호출 읽어 withGitHub 로 감싸고, 끝나면 포트 호출을 JSON 줄로 호출 기록 파일에 붙인다.
// 테스트가 호출 사이에 명세 파일을 바꾸면 다음 호출이 바뀐 상태를 본다. 메모리 모델이 바꾼 상태(머지, 브랜치 갱신)는 명세에 돌려 쓰지 않는다.
// 바뀐 상태를 보려면 호출 기록(memoryCalls)의 메서드와 인자를 본다.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { ghTickOffline } from '../../scripts/lib/github/gh-tick.ts'
import { withGitHub } from '../../scripts/lib/github/port.ts'
import type { PrFacts } from '../../scripts/lib/github/types.ts'
import { memoryOf } from './github-memory-main.ts'
import type { MemorySpec } from './github-memory-main.ts'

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
