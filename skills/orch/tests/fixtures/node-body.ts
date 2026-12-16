// 가짜 실행 파일의 본문(writeNodeBin 에 넘기던 CommonJS node 코드)을 이 프로세스에서 돌린다. 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20).
//
// 본문이 보는 것은 실행 파일로 띄웠을 때와 같다.
//   process.argv  [node, argv[0], ...argv.slice(1)]. 그래서 본문의 process.argv.slice(2) 가 받은 인자다
//   process.env   지금 환경 위에 opts.env 를 덮은 것. 값이 undefined 인 키는 지운다
//   출력          console, process.stdout.write, process.stderr.write, require('node:fs').writeSync(1 이나 2) 를 결과로 모은다
//   입력          require('node:fs').readFileSync(0) 과 process.stdin 의 data 한 덩어리는 opts.input 이다
//   종료          process.exit(code) 나 process.exitCode. 본문이 던진 예외는 종료 코드 1 과 stderr 다
// 동기 본문만 돈다. 비동기 출력, 신호, 자식 생명주기는 이 도우미의 범위가 아니다.
// 본문이 require('node:child_process') 를 부르면 거절한다. 가짜가 몰래 실제 프로세스를 띄우지 않게 하려는 것이다.
// fixtures/stateful-run.ts 의 평가기는 실행 파일 경로에서 본문을 읽는다. 이 도우미는 본문 문자열을 받는다.

import * as fs from 'node:fs'
import { Console } from 'node:console'
import { createRequire } from 'node:module'
import { Writable } from 'node:stream'
import type { RunOptions, RunResult } from '../../scripts/lib/proc.ts'

const require = createRequire(import.meta.url)
const compiled = new Map<string, Function>()

export function runBody(body: string, argv: string[], opts: RunOptions = {}, modules: Record<string, unknown> = {}): RunResult {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env }
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key]
  let stdout = ''
  let stderr = ''
  const exited = Symbol('fake-exit')
  const output = (fd: number, data: string | Uint8Array): number => {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString()
    if (fd === 1) stdout += text
    else if (fd === 2) stderr += text
    else return fs.writeSync(fd, data as string)
    return Buffer.byteLength(text)
  }
  const fakeFs = {
    ...fs,
    writeSync: output,
    readFileSync: ((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (file === 0 || file === '/dev/stdin') {
        const input = typeof opts.input === 'string' ? opts.input : Buffer.from(opts.input ?? '').toString()
        return options === undefined ? Buffer.from(input) : input
      }
      return (fs.readFileSync as (f: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(file, options)
    }) as typeof fs.readFileSync,
  }
  const fake = {
    argv: [process.execPath, argv[0], ...argv.slice(1)],
    env,
    execPath: process.execPath,
    platform: process.platform,
    pid: process.pid,
    ppid: process.pid,
    cwd: () => opts.cwd ?? process.cwd(),
    stdin: {
      on(event: string, receive: (chunk: Buffer) => void) {
        if (event === 'data' && opts.input) receive(Buffer.from(opts.input))
        return this
      },
    },
    stdout: { write: (data: string) => { output(1, data); return true } },
    stderr: { write: (data: string) => { output(2, data); return true } },
    exitCode: 0 as number | undefined,
    exit(code?: number): never {
      fake.exitCode = code ?? fake.exitCode
      throw exited
    },
  }
  const stream = (fd: number) => new Writable({ write(data, _encoding, done) { output(fd, data); done() } })
  const console = new Console({ stdout: stream(1), stderr: stream(2), colorMode: false })
  const load = (name: string) => {
    if (Object.hasOwn(modules, name)) return modules[name]
    if (name === 'node:fs' || name === 'fs') return fakeFs
    if (name === 'node:child_process' || name === 'child_process') throw new Error('가짜 실행 파일 본문은 프로세스를 띄우지 않는다')
    return require(name)
  }
  try {
    const source = body.replace(/^#![^\n]*\n/, '')
    let fn = compiled.get(source)
    if (!fn) {
      fn = new Function('require', 'process', 'console', source)
      compiled.set(source, fn)
    }
    fn(load, fake, console)
  } catch (error) {
    if (error !== exited) {
      fake.exitCode = 1
      stderr += `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
    }
  }
  return { code: Number(fake.exitCode ?? 0), stdout, stderr, timedOut: false }
}
