// node 로 쓴 가짜 실행 파일(가짜 orca 같은 것)을 새 프로세스 없이 이 프로세스 안에서 평가한다.
// 테스트가 띄운 명령이 가짜를 수백 번 부르면 node 시작 비용이 파일 시간의 큰 몫이 된다. 같은 원본을 평가하므로 가짜의 뜻은 그대로다.
//
// 평가할 수 있는 원본: 첫 줄이 node shebang 이고 require 를 쓰는 동기 스크립트(CommonJS)다.
//   - process.argv, process.env, process.exit, process.exitCode, process.stdout/stderr.write, process.cwd(), console 을 가짜로 준다.
//   - require('node:fs') 의 writeSync(1|2) 는 출력으로 모으고, readFileSync(0) 은 input 을 준다. 그 밖의 fs 호출은 진짜다.
//   - process.stdin 의 data 와 end 이벤트는 원본이 끝난 뒤 input 을 한 번에 넘겨 부른다(줄 단위로 읽는 가짜 서버 같은 것).
//   - 타이머나 Promise 로 출력을 미루는 원본, 자식에게 stdio 를 물려주는 원본은 평가하지 않는다. 그런 가짜는 프로세스로 띄운다.
// 프로세스 경계(인자 전달, 종료 코드, stdout 꼴)는 평가로 확인하지 못한다. 그 확인은 가짜를 실제로 띄우는 테스트가 맡는다.

import fs from "node:fs"
import { Console } from "node:console"
import { Writable } from "node:stream"
import { createRequire } from "node:module"
import { resolve } from "node:path"

export type InprocResult = { code: number; stdout: string; stderr: string; timedOut: false }
export type InprocOptions = { cwd?: string; env?: Record<string, string | undefined>; input?: string }

type Compiled = (require: NodeJS.Require, process: unknown, module: { exports: unknown }, exports: unknown, console: Console) => void

class Exit {
  readonly code: number
  constructor(code: number) {
    this.code = code
  }
}

const NODE_SHEBANG = /^#!(?:\/usr\/bin\/env node|\S*\/node)\s*\n/
const compiled = new Map<string, Compiled>()

// 첫 줄이 node shebang 인 파일이면 true. 읽지 못하면 false 다
export function isNodeBin(file: string): boolean {
  try {
    return NODE_SHEBANG.test(fs.readFileSync(file, "utf8").slice(0, 200))
  } catch {
    return false
  }
}

function compile(file: string): Compiled {
  const source = fs.readFileSync(file, "utf8")
  const key = `${file}\0${source}`
  let fn = compiled.get(key)
  if (!fn) {
    // shebang 줄은 빈 줄로 바꿔 오류 줄 번호를 원본과 맞춘다
    fn = new Function("require", "process", "module", "exports", "console", source.replace(NODE_SHEBANG, "\n")) as Compiled
    compiled.set(key, fn)
  }
  return fn
}

// argv[0] 의 가짜 실행 파일을 평가하고 run 과 같은 꼴의 결과를 낸다. 시간 제한은 보지 않는다.
export function evalNodeBin(argv: string[], opts: InprocOptions = {}): InprocResult {
  const file = resolve(argv[0])
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...opts.env })) if (value !== undefined) env[key] = value
  let stdout = ""
  let stderr = ""
  // 처음 부른 process.exit. 진짜 프로세스는 거기서 끝나므로 가짜가 try/catch 나 finally 로 받아도 뒤 출력과 종료 코드를 바꾸지 않는다
  let exited: Exit | undefined
  const write = (fd: unknown, text: unknown): boolean => {
    if (exited) return true
    const chunk = typeof text === "string" ? text : Buffer.from(text as Uint8Array).toString("utf8")
    if (fd === 1) stdout += chunk
    else stderr += chunk
    return true
  }
  const fakeFs = Object.create(fs, {
    writeSync: {
      // 쓴 바이트 수를 돌려준다. 가짜가 바이트 단위로 나눠 쓰는 꼴(buf.subarray(writeSync(fd, buf)))이면 글자 수로는 한글을 다시 쓴다
      value: (fd: number, data: unknown, ...rest: unknown[]) =>
        fd === 1 || fd === 2
          ? (write(fd, data), typeof data === "string" ? Buffer.byteLength(data) : (data as Uint8Array).byteLength)
          : (fs.writeSync as (...a: unknown[]) => number)(fd, data, ...rest),
    },
    readFileSync: {
      value: (target: unknown, ...rest: unknown[]) => (target === 0 || target === "/dev/stdin" ? (opts.input ?? "") : (fs.readFileSync as (...a: unknown[]) => unknown)(target, ...rest)),
    },
  })
  const realRequire = createRequire(file)
  const fakeRequire = Object.assign((id: string) => (id === "node:fs" || id === "fs" ? fakeFs : realRequire(id)), realRequire) as NodeJS.Require
  // 원본이 등록한 표준 입력 이벤트. 평가가 끝난 뒤 input 으로 부른다
  const listeners: { data: ((chunk: string) => void)[]; end: (() => void)[] } = { data: [], end: [] }
  const fakeStdin = {
    on(event: string, listener: (chunk: string) => void) {
      if (event === "data") listeners.data.push(listener)
      else if (event === "end") listeners.end.push(listener as () => void)
      return fakeStdin
    },
    setEncoding: () => fakeStdin,
    resume: () => fakeStdin,
  }
  const fakeProcess = Object.create(process, {
    argv: { value: [process.execPath, file, ...argv.slice(1)] },
    env: { value: env },
    exitCode: { value: undefined as number | undefined, writable: true },
    exit: {
      value: (code?: number) => {
        exited ??= new Exit(code ?? fakeProcess.exitCode ?? 0)
        throw exited
      },
    },
    stdout: { value: { write: (text: unknown) => write(1, text), isTTY: false } },
    stderr: { value: { write: (text: unknown) => write(2, text), isTTY: false } },
    stdin: { value: fakeStdin },
    cwd: { value: () => resolve(opts.cwd ?? process.cwd()) },
  })
  const module = { exports: {} }
  let code: number
  try {
    // console.log 도 가짜 출력으로 모은다. 진짜 console 은 이 프로세스의 stdout 에 쓴다
    const stream = (fd: number) =>
      new Writable({
        write(chunk, _encoding, done) {
          write(fd, chunk)
          done()
        },
      })
    const fakeConsole = new Console({ stdout: stream(1), stderr: stream(2), colorMode: false })
    compile(file)(fakeRequire, fakeProcess, module, module.exports, fakeConsole)
    if (!exited && (listeners.data.length || listeners.end.length)) {
      // 표준 입력이 비면 data 는 오지 않고 end 만 온다
      if (opts.input) for (const listener of listeners.data) listener(opts.input)
      for (const listener of listeners.end) listener()
    }
    code = exited?.code ?? fakeProcess.exitCode ?? 0
  } catch (e) {
    if (exited) code = exited.code
    else {
      stderr += `${(e as Error)?.stack ?? String(e)}\n`
      code = 1
    }
  }
  return { code, stdout, stderr, timedOut: false }
}

// bins 에 든 경로(realpath 기준이 아닌 그대로의 경로)를 argv[0] 으로 부르면 평가하고, 나머지는 fallback 에 넘기는 실행 함수를 낸다
export function inprocRunner<R>(bins: Iterable<string>, fallback: (argv: string[], opts?: InprocOptions) => R): (argv: string[], opts?: InprocOptions) => R | InprocResult {
  const set = new Set([...bins].map((bin) => resolve(bin)))
  return (argv, opts) => (argv.length && set.has(resolve(argv[0])) ? evalNodeBin(argv, opts) : fallback(argv, opts))
}
