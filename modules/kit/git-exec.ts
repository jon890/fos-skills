// git 을 직접 띄우는 가벼운 모듈(보드 위치 찾기, 비공개 낱말 검사)이 쓰는 git 실행 한 벌이다.
// orch 명령은 lib/proc.ts 의 run 으로 git 을 부르고, 테스트는 withRun 으로 바꿔 끼운다.
// 이 파일을 쓰는 모듈은 훅과 work-board 확장도 불러오므로 proc.ts(설치본 경고를 내는 bundle.ts 를 함께 부른다)를 쓰지 않는다.
// 테스트는 withGitExec 로 실행 함수를 바꿔 끼운다. 주입은 이 호출에서 시작한 비동기 흐름에만 적용한다.
// 주입 자리는 globalThis 의 Symbol.for(GIT_EXEC_KEY) 에 둔다. Node 내장 모듈만 써야 하는 lib/private-words.ts(훅이 사본을 부른다)는
// 이 파일을 불러오지 못해 같은 열쇠로 같은 자리를 찾는다. 두 파일의 열쇠를 바꾸면 함께 바꾼다.
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawnSync } from 'node:child_process'

export const GIT_EXEC_KEY = 'fos-skills.git-exec'

export type GitExecOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; maxBuffer?: number }
export type GitExecResult = { code: number; stdout: string; stderr: string }
export type GitExec = (args: string[], opts: GitExecOptions) => GitExecResult

const slot = globalThis as unknown as Record<symbol, AsyncLocalStorage<GitExec> | undefined>
const execs = (slot[Symbol.for(GIT_EXEC_KEY)] ??= new AsyncLocalStorage<GitExec>())

export function withGitExec<T>(exec: GitExec, action: () => T): T {
  return execs.run(exec, action)
}

// args 는 git 뒤의 인자다. 띄우지 못하면 code 는 127 이다
export function gitExec(args: string[], opts: GitExecOptions = {}): GitExecResult {
  const injected = execs.getStore()
  if (injected) return injected(args, opts)
  const done = spawnSync('git', args, { cwd: opts.cwd, env: opts.env, input: opts.input, maxBuffer: opts.maxBuffer, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  if (done.error && (done.error as NodeJS.ErrnoException).code === 'ENOENT') return { code: 127, stdout: '', stderr: String(done.error.message) }
  return { code: done.status ?? 1, stdout: done.stdout ?? '', stderr: done.stderr ?? '' }
}
