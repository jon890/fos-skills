// machine-cleanup 명령을 프로세스 없이 이 프로세스 안에서 부르는 도우미. 테스트는 프로세스를 띄우지 않는다(사용자 결정 2026-12-14).
//
// runMain 은 scripts/<이름>.ts 의 main(argv) 를 부르고 종료 코드와 출력을 돌려준다. 부르는 동안만
//   - process.env 와 작업 폴더를 주어진 값으로 바꾼다
//   - scripts/io.ts 의 교체 자리(setHost)에 아래 가짜를 끼운다. 출력과 표준 입력은 메모리, 기다림은 가상 시계다
//   - 명령이 띄우려는 자식 프로세스는 fakeSpawn 이 대신한다
//
// fakeSpawn 이 명령을 고르는 순서
//   1. `/bin/sh -c 'exec "$@" 2>&1' sh 명령...`(runText 의 mergeStderr)은 감싼 명령을 부르고 표준 오류를 표준 출력에 합친다
//   2. `node scripts/<이름>.ts ...` 는 그 스크립트의 main 을 runMain 으로 부른다
//   3. PATH(자식에게 줄 env 의 PATH)에서 찾은 파일이 builtin 으로 등록됐으면 그 함수다(git 메모리 가짜, du)
//   4. node shebang 파일(testkit 의 가짜 실행 파일)이면 inproc-bin 으로 평가한다
//   5. 찾지 못하면 실제 spawnSync 처럼 ENOENT 오류다. 찾았는데 위에 해당하지 않으면 테스트 실수로 보고 던진다
// 프로세스 경계(인자 전달, 시간 초과로 죽이기, 신호)는 운영체제가 맡는다고 보고 확인하지 않는다.

import { existsSync, lstatSync, readdirSync, statSync } from "node:fs"
import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process"
import { createRequire } from "node:module"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { evalNodeBin, isNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { type Host, restoreHost, setHost } from "../scripts/io.ts"

export const SCRIPTS_DIR = join(import.meta.dirname, "..", "scripts")

export type Result = { code: number | null; stdout: string; stderr: string }
export type BuiltinCall = { args: string[]; cwd: string; env: NodeJS.ProcessEnv; input: Buffer | null }
// timeout 이 true 면 시간 초과로 죽은 것처럼 돌려준다
export type BuiltinReply = { code?: number; stdout?: string | Buffer; stderr?: string; timeout?: boolean }
export type Builtin = (call: BuiltinCall) => BuiltinReply

const require = createRequire(import.meta.url)
const builtins = new Map<string, Builtin>()

// 경로 하나에 함수를 건다. PATH 에 둔 자리표시 파일의 경로를 쓴다
export function registerBuiltin(path: string, fn: Builtin): void {
  builtins.set(resolve(path), fn)
}

const MERGE = ["-c", 'exec "$@" 2>&1', "sh"]

function findOnPath(command: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
  if (command.includes("/")) {
    const path = isAbsolute(command) ? command : resolve(cwd, command)
    return existsSync(path) ? path : null
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, command)
    try {
      if (!statSync(candidate).isDirectory()) return candidate
    } catch {
      continue
    }
  }
  return null
}

const enoent = (command: string, args: string[]): SpawnSyncReturns<Buffer> => {
  const error = Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: "ENOENT", errno: -2, syscall: `spawnSync ${command}`, path: command, spawnargs: args })
  return { pid: 0, output: [null, null, null] as never, stdout: null as never, stderr: null as never, status: null, signal: null, error }
}

function reply(r: { code: number; stdout: Buffer; stderr: Buffer; timeout?: boolean }, options: SpawnSyncOptions, merge: boolean, output: (fd: 1 | 2, text: string) => void): SpawnSyncReturns<Buffer> {
  let stdout = r.stdout
  let stderr = r.stderr
  if (merge) {
    stdout = Buffer.concat([stdout, stderr])
    stderr = Buffer.alloc(0)
  }
  // 자식에게 물려준 출력은 부른 쪽의 출력으로 간다
  const stdio = Array.isArray(options.stdio) ? options.stdio : [options.stdio, options.stdio, options.stdio]
  if (stdio[1] === "inherit") {
    output(1, stdout.toString())
    stdout = Buffer.alloc(0)
  }
  if (stdio[2] === "inherit") {
    output(2, stderr.toString())
    stderr = Buffer.alloc(0)
  }
  if (r.timeout) {
    const error = Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT", errno: -60 })
    return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status: null, signal: "SIGKILL", error }
  }
  return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status: r.code, signal: null }
}

// 가상 시계(초). sleep 과 외부 명령이 시계를 앞으로 돌린다. 기다리지 않고 시간 초과 판단을 확인한다
let virtualNow = 1000

const toBuffer = (value: string | Buffer | undefined): Buffer => (value === undefined ? Buffer.alloc(0) : Buffer.isBuffer(value) ? value : Buffer.from(value))

function fakeSpawn(output: (fd: 1 | 2, text: string) => void) {
  return (command: string, args: string[], options: SpawnSyncOptions): SpawnSyncReturns<Buffer> => {
    // 외부 명령 한 번은 1ms 걸린다고 본다. 시간 상한 0 이 다음 시도를 막는 판단을 확인할 수 있다
    virtualNow += 0.001
    let argv = [command, ...args]
    let merge = false
    if (command === "/bin/sh" && MERGE.every((a, i) => args[i] === a)) {
      argv = args.slice(MERGE.length)
      merge = true
    }
    const env = (options.env ?? process.env) as NodeJS.ProcessEnv
    const cwd = options.cwd ? resolve(String(options.cwd)) : process.cwd()
    const input = options.input === undefined ? null : Buffer.from(options.input as Uint8Array)
    if (argv[0] === process.execPath && argv[1]?.startsWith(SCRIPTS_DIR)) {
      const name = argv[1].slice(SCRIPTS_DIR.length + 1).replace(/\.ts$/, "")
      const done = runMain(name, argv.slice(2), { cwd, env, input: input?.toString() })
      return reply({ code: done.code ?? 1, stdout: Buffer.from(done.stdout), stderr: Buffer.from(done.stderr) }, options, merge, output)
    }
    const path = findOnPath(argv[0], cwd, env)
    if (path === null) return enoent(argv[0], argv.slice(1))
    const builtin = builtins.get(resolve(path))
    if (builtin) {
      const r = builtin({ args: argv.slice(1), cwd, env, input })
      return reply({ code: r.code ?? 0, stdout: toBuffer(r.stdout), stderr: toBuffer(r.stderr), timeout: r.timeout }, options, merge, output)
    }
    if (isNodeBin(path)) {
      const done = evalNodeBin([path, ...argv.slice(1)], { cwd, env, input: input?.toString() })
      return reply({ code: done.code, stdout: Buffer.from(done.stdout), stderr: Buffer.from(done.stderr) }, options, merge, output)
    }
    throw new Error(`테스트가 등록하지 않은 실행 파일을 부르려 했다: ${path}`)
  }
}

export type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; pipe?: Host["pipe"] }

type Main = (argv: string[]) => number | Promise<number>

// 명령을 부르는 동안의 환경과 교체 자리. finish 가 되돌리고 결과를 만든다
function enter(opts: RunOptions) {
  const out = { stdout: "", stderr: "" }
  const output = (fd: 1 | 2, text: string) => {
    if (fd === 1) out.stdout += text
    else out.stderr += text
  }
  const savedEnv = { ...process.env }
  const savedCwd = process.cwd()
  const savedExitCode = process.exitCode
  if (opts.env) {
    // opts.env 가 process.env 자신일 수 있어(자식이 환경을 물려받는 경우) 먼저 복사한다
    const next = { ...opts.env }
    for (const key of Object.keys(process.env)) delete process.env[key]
    for (const [key, value] of Object.entries(next)) if (value !== undefined) process.env[key] = value
  }
  if (opts.cwd) process.chdir(opts.cwd)
  const before = setHost({
    spawn: fakeSpawn(output),
    pipe:
      opts.pipe ??
      (() => {
        throw new Error("테스트가 셸 연결을 등록하지 않았다")
      }),
    output,
    stdin: () => Buffer.from(opts.input ?? ""),
    sleep: (seconds) => {
      virtualNow += seconds
    },
    clock: () => virtualNow,
  })
  const failed = (error: unknown): number => {
    out.stderr += `${(error as Error)?.stack ?? String(error)}\n`
    return 1
  }
  const finish = (code: number): Result => {
    restoreHost(before)
    process.chdir(savedCwd)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, savedEnv)
    process.exitCode = savedExitCode
    return { code, ...out }
  }
  return { failed, finish }
}

const loadMain = (name: string): Main => (require(join(SCRIPTS_DIR, `${name}.ts`)) as { main: Main }).main

// scripts/<name>.ts 의 main 을 부른다. 처리하지 못한 예외는 실제 node 처럼 종료 코드 1 과 표준 오류의 스택이다
export function runMain(name: string, argv: string[], opts: RunOptions = {}): Result {
  const main = loadMain(name)
  const scope = enter(opts)
  let code: number
  try {
    const done = main(argv)
    if (typeof done !== "number") throw new Error(`${name} 은 비동기 명령이다. runMainAsync 로 부른다`)
    code = done
  } catch (error) {
    code = scope.failed(error)
  }
  return scope.finish(code)
}

// 명령이 아니라 함수 하나를 같은 환경에서 부른다. value 는 함수가 돌려준 값이다
export function withHost<T>(fn: () => T, opts: RunOptions = {}): Result & { value: T } {
  const scope = enter(opts)
  let value: T
  try {
    value = fn()
  } catch (error) {
    scope.finish(1)
    throw error
  }
  return { ...scope.finish(0), value }
}

// 셸 연결을 쓰는 비동기 명령. 환경이 프로세스 전체에 걸리므로 한 번에 하나만 부른다
export async function runMainAsync(name: string, argv: string[], opts: RunOptions = {}): Promise<Result> {
  const { main } = (await import(pathToFileURL(join(SCRIPTS_DIR, `${name}.ts`)).href)) as { main: Main }
  const scope = enter(opts)
  let code: number
  try {
    code = await main(argv)
  } catch (error) {
    code = scope.failed(error)
  }
  return scope.finish(code)
}

// du -s 의 같은 프로세스 판. 파일 블록 수로 크기를 센다(-k 는 KiB, -h 는 사람이 읽는 꼴). -x 는 받기만 한다
export const duBuiltin: Builtin = ({ args, cwd }) => {
  const flags = new Set<string>()
  const paths: string[] = []
  for (const a of args) {
    if (a.startsWith("-")) for (const ch of a.slice(1)) flags.add(ch)
    else paths.push(a)
  }
  if (!flags.has("s")) throw new Error(`du 가짜는 -s 만 받는다: du ${args.join(" ")}`)
  let stdout = ""
  let stderr = ""
  let code = 0
  for (const path of paths) {
    const full = resolve(cwd, path)
    if (!existsSync(full)) {
      stderr += `du: ${path}: No such file or directory\n`
      code = 1
      continue
    }
    const kb = Math.ceil(diskBytes(full, new Set()) / 1024)
    stdout += `${flags.has("h") ? human(kb) : kb}\t${path}\n`
  }
  return { code, stdout, stderr }
}

function diskBytes(path: string, seen: Set<string>): number {
  const st = lstatSync(path)
  const key = `${st.dev}:${st.ino}`
  if (seen.has(key)) return 0
  seen.add(key)
  let total = st.blocks * 512
  if (st.isDirectory()) for (const name of readdirSync(path)) total += diskBytes(join(path, name), seen)
  return total
}

function human(kb: number): string {
  const units = ["K", "M", "G", "T"]
  let value = kb
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  if (value === 0) return "0B"
  return value < 10 ? `${(Math.ceil(value * 10) / 10).toFixed(1)}${units[unit]}` : `${Math.ceil(value)}${units[unit]}`
}
