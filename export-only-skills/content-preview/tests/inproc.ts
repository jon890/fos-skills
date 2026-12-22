// 명령을 자식 프로세스 없이 이 프로세스에서 부른다. 테스트가 node 를 띄우지 않게 하려는 것이다(사용자 결정 2026-12-14).
// 내보내는 스킬의 테스트라 Node 내장 모듈과 이 스킬의 scripts 만 쓴다.
//
// node 로 스크립트를 부르는 명령([process.execPath, <스크립트>, ...인자])은 그 스크립트의 main 을 부른다.
//   - 심볼릭 링크로 부르면 node 처럼 실체 경로의 스크립트를 부른다.
//   - 스크립트 옆이나 한 단계 위의 io.ts 에 useIo 로 출력, 표준 입력, 자식 실행을 끼운다. 스크립트가 다시 띄우는 자식도 이 실행기로 온다.
//   - 환경 변수와 작업 폴더는 부르는 동안만 process.env 와 process.chdir 로 바꾸고 되돌린다.
//   - main 이 던지면 node 처럼 종료 코드 1 과 stderr 의 스택, 끝의 버전 줄로 낸다.
// 그 밖의 명령은 commands 의 가짜가 받는다. 표면 이름(경로 그대로, 없으면 basename)으로 찾고, 함수면 명령과 환경을 받아 가짜를 고른다.
// 고른 가짜가 없으면 띄우지 못한 것(ENOENT)이다. 함수는 node 로 부르는 스크립트 경로도 먼저 받아, 가짜 스크립트를 대신 부를 수 있다.
// 프로세스 경계(shebang, 인자 전달, 실행 권한)는 확인하지 못한다. 그 동작은 운영체제가 맡는다고 본다.

import { existsSync, realpathSync } from "node:fs"
import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process"
import { createRequire } from "node:module"
import { basename, dirname, join, resolve } from "node:path"

export type Result = { code: number | null; stdout: string; stderr: string }
export type CommandCall = { cwd: string; env: NodeJS.ProcessEnv; input: string }
export type CommandResult = { status: number | null; stdout?: string | Buffer; stderr?: string | Buffer; signal?: NodeJS.Signals | null }
export type Command = (args: string[], call: CommandCall) => CommandResult
export type Commands = Record<string, Command> | ((command: string, env: NodeJS.ProcessEnv) => Command | undefined)

type Io = { write?: (fd: 1 | 2, text: string) => void; stdin?: () => Buffer; spawnSync?: unknown }
type IoModule = { useIo(next: Io): Io }
type Script = { main(argv: string[]): number }
type Sink = (fd: 1 | 2, chunk: string | Buffer) => void
type Stream = "pipe" | "inherit" | "ignore"

const require = createRequire(import.meta.url)

function ioOf(script: string): IoModule {
  for (const dir of [dirname(script), dirname(dirname(script))]) {
    const io = join(dir, "io.ts")
    if (existsSync(io)) return require(io) as IoModule
  }
  throw new Error(`io.ts 를 찾지 못했다: ${script}`)
}

function streams(stdio: SpawnSyncOptions["stdio"]): [Stream, Stream, Stream] {
  if (typeof stdio === "string") return [stdio, stdio, stdio] as [Stream, Stream, Stream]
  const list = (stdio ?? []) as (string | undefined)[]
  return [0, 1, 2].map((i) => (list[i] ?? "pipe") as Stream) as [Stream, Stream, Stream]
}

// 한 번 부르는 자리. sink 는 inherit 으로 받은 부모의 출력이고, stdin 은 부모의 표준 입력이다
type Frame = { sink: Sink; stdin: () => Buffer; commands: Commands }

function callScript(script: string, args: string[], frame: Frame, call: { cwd: string; env: NodeJS.ProcessEnv }): number {
  const io = ioOf(script)
  const saved = io.useIo({ write: frame.sink, stdin: frame.stdin, spawnSync: fakeSpawn(frame) })
  const savedEnv = process.env
  const savedCwd = process.cwd()
  process.env = { ...call.env }
  process.chdir(call.cwd)
  try {
    const module = require(script) as Script
    return module.main(args)
  } catch (error) {
    frame.sink(2, `${(error as Error)?.stack ?? String(error)}\n\nNode.js ${process.version}\n`)
    return 1
  } finally {
    process.chdir(savedCwd)
    process.env = savedEnv
    io.useIo(saved)
  }
}

// child_process.spawnSync 를 대신한다. 결과의 stdout 과 stderr 는 encoding 이 있으면 문자열, 없으면 Buffer 다
function fakeSpawn(parent: Frame) {
  return (command: string, args: readonly string[] = [], options: SpawnSyncOptions = {}): SpawnSyncReturns<string | Buffer> => {
    const [inMode, outMode, errMode] = streams(options.stdio)
    const out: Buffer[] = []
    const err: Buffer[] = []
    const sink: Sink = (fd, chunk) => {
      const mode = fd === 1 ? outMode : errMode
      if (mode === "pipe") (fd === 1 ? out : err).push(Buffer.from(chunk))
      else if (mode === "inherit") parent.sink(fd, chunk)
    }
    const input = inMode === "inherit" ? parent.stdin() : Buffer.from(options.input === undefined ? "" : (options.input as string | Buffer))
    const call = { cwd: resolve(options.cwd ? String(options.cwd) : process.cwd()), env: (options.env ?? process.env) as NodeJS.ProcessEnv }
    let status: number | null
    let signal: NodeJS.Signals | null = null
    let error: Error | undefined
    const lookup = (name: string) => (typeof parent.commands === "function" ? parent.commands(name, call.env) : (parent.commands[name] ?? parent.commands[basename(name)]))
    const script = command === process.execPath && args[0] && !args[0].startsWith("-") ? resolve(call.cwd, args[0]) : null
    const fake = script ? (typeof parent.commands === "function" ? lookup(script) : undefined) : lookup(command)
    if (script && !fake) {
      status = callScript(realpathSync(script), args.slice(1), { sink, stdin: () => input, commands: parent.commands }, call)
    } else if (fake) {
      const done = fake(script ? args.slice(1) : [...args], { ...call, input: input.toString("utf8") })
      if (done.stdout) sink(1, done.stdout)
      if (done.stderr) sink(2, done.stderr)
      status = done.status
      signal = done.signal ?? null
    } else {
      status = null
      error = Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: "ENOENT" })
    }
    const encode = (chunks: Buffer[], mode: Stream) => (mode !== "pipe" ? null : options.encoding && options.encoding !== "buffer" ? Buffer.concat(chunks).toString("utf8") : Buffer.concat(chunks))
    const stdout = encode(out, outMode) as string | Buffer
    const stderr = encode(err, errMode) as string | Buffer
    return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status, signal, ...(error ? { error } : {}) }
  }
}

// 스크립트의 함수를 main 없이 바로 부르는 테스트가 io.ts 의 useIo 에 끼울 spawnSync. inherit 출력은 이 프로세스의 출력으로 보낸다
export function inProcessSpawn(commands: Commands) {
  return fakeSpawn({ sink: (fd, chunk) => (fd === 1 ? process.stdout : process.stderr).write(chunk), stdin: () => Buffer.alloc(0), commands })
}

// argv 를 실행한 결과. 맨 바깥 호출의 출력은 모두 모아 돌려준다
export function runInProcess(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; commands?: Commands } = {}): Result {
  const out: Buffer[] = []
  const err: Buffer[] = []
  const frame: Frame = { sink: (fd, chunk) => (fd === 1 ? out : err).push(Buffer.from(chunk)), stdin: () => Buffer.from(opts.input ?? ""), commands: opts.commands ?? {} }
  const done = fakeSpawn(frame)(argv[0], argv.slice(1), { cwd: opts.cwd, env: opts.env ?? process.env, stdio: "inherit" })
  if (done.error) throw done.error
  return { code: done.signal ? null : done.status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }
}
