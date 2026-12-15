// orch 스크립트가 다른 orch 스크립트(`node <scripts>/<경로>.ts ...`)를 자식으로 띄우는 자리에서, 그 자식도 GitHub 메모리 모델로 돌게 하는 실행기다(설계 DECISION8).
// 비동기 실행기(runAsync 자리)는 그 모듈의 main 을 지금 프로세스의 같은 withGitHub 안에서 부른다. 출력은 받아 결과로 돌려준다.
// 동기 자리(run)는 모듈을 동기로 불러올 수 없다. 그 자식은 github-memory-main.ts 나 memory-main.ts 로 띄운다.
// orch 스크립트가 아닌 명령은 base 실행기로 넘긴다.
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runAsync } from '../../scripts/lib/proc.ts'
import type { AsyncRunner, RunOptions, RunResult } from '../../scripts/lib/proc.ts'
import { testReport } from '../helpers/in-process.ts'

const SCRIPTS = fileURLToPath(new URL('../../scripts/', import.meta.url))

// orch 스크립트를 띄우는 argv 면 [스크립트, 인자] 다. node 옵션(--disable-warning 등)은 건너뛴다
function scriptOf(argv: string[]): [string, string[]] | null {
  if (argv[0] !== process.execPath && argv[0] !== 'node') return null
  const at = argv.findIndex((arg, i) => i > 0 && !arg.startsWith('--'))
  if (at < 0) return null
  const script = resolve(argv[at])
  return script.startsWith(SCRIPTS) && script.endsWith('.ts') ? [script, argv.slice(at + 1)] : null
}

// 같은 프로세스에서 main 을 부른다. cwd 와 환경, 출력은 호출 동안만 바꾼다
async function callMain(script: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const module = await import(pathToFileURL(script).href) as { main: (argv: string[]) => number | Promise<number> }
  const savedCwd = process.cwd()
  const savedEnv = { ...process.env }
  const out = process.stdout.write
  const err = process.stderr.write
  let stdout = ''
  let stderr = ''
  const text = (data: string | Uint8Array) => typeof data === 'string' ? data : Buffer.from(data).toString()
  // node --test 의 결과 보고는 가로채지 않는다(helpers/in-process.ts 의 testReport). 가로채면 그동안 끝난 테스트의 보고가 사라진다
  process.stdout.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
    if (testReport(data)) return out.call(process.stdout, data, ...(rest as []))
    stdout += text(data)
    return true
  }) as typeof out
  process.stderr.write = ((data: string | Uint8Array) => { stderr += text(data); return true }) as typeof err
  const savedExitCode = process.exitCode
  try {
    if (opts.cwd) process.chdir(opts.cwd)
    for (const [key, value] of Object.entries(opts.env ?? {})) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    const code = await module.main(args)
    return { code, stdout, stderr, timedOut: false }
  } catch (e) {
    return { code: 1, stdout, stderr: stderr + String((e as Error)?.stack ?? e) + '\n', timedOut: false }
  } finally {
    process.stdout.write = out
    process.stderr.write = err
    process.exitCode = savedExitCode
    process.chdir(savedCwd)
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
    Object.assign(process.env, savedEnv)
  }
}

export function inprocAsyncRunner(base: AsyncRunner = runAsync): AsyncRunner {
  return (argv, opts) => {
    const found = scriptOf(argv)
    return found ? callMain(found[0], found[1], opts) : base(argv, opts)
  }
}
