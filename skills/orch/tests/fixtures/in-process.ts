// orch 스크립트의 main 을 테스트 프로세스 안에서 부른다. 실제 프로세스를 띄우지 않는다(사용자 결정 2026-12-14).
// 호출마다 cwd, 환경 변수, stdout·stderr 를 바꾸고 끝나면 되돌린다(script-server-main.ts 의 요청 처리와 같다).
// 환경의 GITHUB_ISSUES_STATE 가 있으면 GitHub 는 그 상태 파일의 메모리 모델이다(issues-github.ts).
// 같은 프로세스에서 동시에 부르지 않는다(환경과 cwd 를 바꾼다).
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resetEntry } from './entry-reset.ts'
import { withIssuesGitHub } from './issues-github.ts'

export type Called = { status: number; stdout: string; stderr: string }

const exited = Symbol('in-process-exit')

// 호출마다 새 모듈 주소를 만드는 번호
const loads = { count: 0 }

// main 을 내보내는 스크립트는 main(argv) 를 부른다. 내보내지 않고 import 되자마자 도는 스크립트(board-edit.ts 같은 것)는
// process.argv 를 `node <스크립트> [인자...]` 로 바꾸고 호출마다 새 주소(?call=N)로 다시 불러 최상위 코드를 돌린다
export async function callMain(script: string, argv: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }): Promise<Called> {
  const givenEnv = { ...opts.env }
  const href = pathToFileURL(script).href
  const source = readFileSync(script, 'utf8')
  const exported = /export (?:async )?function main\b/.test(source)
  const main = exported
    ? ((await import(href)) as { main: (argv: string[]) => number | Promise<number> }).main
    : async () => {
      const savedArgv = process.argv
      process.argv = [process.argv[0], script, ...argv]
      try {
        await import(`${href}?call=${++loads.count}`)
      } finally {
        process.argv = savedArgv
      }
      return Number(process.exitCode ?? 0)
    }
  const savedEnv = { ...process.env }
  const savedCwd = process.cwd()
  const out = process.stdout.write
  const err = process.stderr.write
  const realExit = process.exit
  let stdout = ''
  let stderr = ''
  let code: number | null = null
  for (const key of Object.keys(process.env)) delete process.env[key]
  for (const [key, value] of Object.entries(givenEnv)) if (value !== undefined) process.env[key] = value
  process.chdir(opts.cwd)
  // node --test 의 자식은 결과를 stdout 에 이진(Buffer)으로 보낸다. 글만 받고 이진은 그대로 흘려 실행기의 보고를 깨지 않는다
  process.stdout.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof data !== 'string') return (out as (...a: unknown[]) => boolean).call(process.stdout, data, ...rest)
    stdout += data
    return true
  }) as typeof out
  process.stderr.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof data !== 'string') return (err as (...a: unknown[]) => boolean).call(process.stderr, data, ...rest)
    stderr += data
    return true
  }) as typeof err
  process.exitCode = undefined
  process.exit = ((value?: number) => { code = value ?? Number(process.exitCode ?? 0); throw exited }) as typeof process.exit
  try {
    resetEntry()
    const state = process.env.GITHUB_ISSUES_STATE
    code = await (state ? withIssuesGitHub(state, () => main(argv)) : main(argv))
  } catch (error) {
    if (error !== exited) {
      code = 1
      stderr += `${(error as Error)?.stack ?? String(error)}\n`
    }
  } finally {
    process.exit = realExit
    process.stdout.write = out
    process.stderr.write = err
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, savedEnv)
    process.chdir(savedCwd)
  }
  if (code === null) code = Number(process.exitCode ?? 0)
  process.exitCode = undefined
  return { status: code, stdout, stderr }
}
