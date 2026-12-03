// script-server.ts 가 띄우는 서버 본체다. fixture 의 serve(argv) 를 요청마다 부른다.
// 사용법: script-server-main.ts <fixture 경로> <요청 폴더>
//
// 요청마다 cwd, 환경 변수, 시계(now 가 있으면 Date.now), stdout·stderr 를 바꾸고 끝나면 되돌린다.
// process.exit 는 그 요청의 종료 코드로 받는다. 서버는 부모(테스트 프로세스)가 사라지면 끝난다.

import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [fixture, dir] = process.argv.slice(2)
const { serve } = await import(pathToFileURL(fixture).href) as { serve: (argv: string[]) => Promise<number> }
const parent = process.ppid
const exited = Symbol('script-server-exit')
const realExit = process.exit.bind(process)

process.setMaxListeners(0)
process.on('exit', () => { try { writeFileSync(join(dir, 'exited'), '') } catch { /* 폴더가 지워졌다 */ } })
// 요청 밖에서 남은 비동기 작업이 던진 예외는 다음 요청을 막지 않게 기록만 한다
process.on('uncaughtException', (error) => appendFileSync(join(dir, 'server.log'), `${error?.stack ?? String(error)}\n`))
process.on('unhandledRejection', (error) => appendFileSync(join(dir, 'server.log'), `${(error as Error)?.stack ?? String(error)}\n`))

type Request = { argv: string[]; env: Record<string, string>; cwd: string; now: number | null }

async function handle(request: Request): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: false }> {
  const savedEnv = { ...process.env }
  const savedCwd = process.cwd()
  const savedNow = Date.now
  const out = process.stdout.write
  const err = process.stderr.write
  let stdout = ''
  let stderr = ''
  let code: number | null = null
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, request.env)
  process.chdir(request.cwd)
  if (request.now !== null) Date.now = () => request.now as number
  const text = (data: string | Uint8Array) => typeof data === 'string' ? data : Buffer.from(data).toString()
  process.stdout.write = ((data: string | Uint8Array, ...rest: unknown[]) => { stdout += text(data); done(rest); return true }) as typeof out
  process.stderr.write = ((data: string | Uint8Array, ...rest: unknown[]) => { stderr += text(data); done(rest); return true }) as typeof err
  process.exitCode = undefined
  process.exit = ((value?: number) => { code = value ?? Number(process.exitCode ?? 0); throw exited }) as typeof process.exit
  try {
    code = await serve(request.argv)
  } catch (error) {
    if (error !== exited) {
      code = 1
      stderr += `${(error as Error)?.stack ?? String(error)}\n`
    }
  } finally {
    process.exit = realExit
    process.stdout.write = out
    process.stderr.write = err
    Date.now = savedNow
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, savedEnv)
    try { process.chdir(savedCwd) } catch { process.chdir('/') }
  }
  // 결과 줄을 낸 뒤에 exitCode 만 정하고 끝나는 스크립트가 있다
  if (code === null) code = Number(process.exitCode ?? 0)
  process.exitCode = undefined
  return { code, stdout, stderr, timedOut: false }
}

// write(data, cb) 꼴의 콜백을 부른다
function done(rest: unknown[]): void {
  const callback = rest.find((value) => typeof value === 'function') as (() => void) | undefined
  if (callback) queueMicrotask(callback)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

for (;;) {
  if (!existsSync(dir) || !alive(parent) || process.ppid !== parent) realExit(0)
  const next = readdirSync(dir).filter((name) => /^req-\d+\.json$/.test(name)).sort((a, b) => Number(a.slice(4, -5)) - Number(b.slice(4, -5)))[0]
  if (!next) {
    await new Promise((resolve) => setTimeout(resolve, 2))
    continue
  }
  const file = join(dir, next)
  const request = JSON.parse(readFileSync(file, 'utf8')) as Request
  unlinkSync(file)
  const result = await handle(request)
  const response = join(dir, next.replace('req-', 'res-'))
  writeFileSync(`${response}.tmp`, JSON.stringify(result))
  renameSync(`${response}.tmp`, response)
}
