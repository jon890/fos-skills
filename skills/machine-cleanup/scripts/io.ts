// 이 폴더의 명령이 함께 쓰는 출력, 진입 판정, 파일 읽기, 자식 프로세스 실행.
// 출력은 자식 프로세스와 같은 fd 에 쓰므로 순서가 바뀌지 않게 동기로 쓴다.
//
// 바꿔 끼우는 자리(setHost). 테스트가 명령의 main 을 같은 프로세스에서 부를 때 쓴다. 운영에서는 쓰지 않는다.
//   spawn   자식 프로세스 실행. 끝날 때까지 기다리는 실행은 모두 spawnProcess 를 거친다
//   pipe    열어 둔 채 입출력을 주고받는 자식 프로세스. lib/session.ts 의 셸 연결만 openPipe 로 쓴다
//   output  표준 출력과 표준 오류에 쓰기(write)
//   stdin   표준 입력 읽기(readInput 의 `-`)
//   sleep   기다리기(sleep)
//   clock   흐른 시간을 재는 초 단위 시계(clock). sleep 과 함께 바꾸면 기다림 없이 시간 초과를 확인한다

import { spawn, spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process"
import { accessSync, closeSync, constants as fsConstants, openSync, readFileSync, readSync, statSync } from "node:fs"
import { returncode, writeFd } from "./kit/io.ts"
import { normalizeNewlines, PY_SPACE as PY_SPACE_CLASS } from "./kit/py.ts"
import { osErrorMessage, pyRepr } from "./pylike.ts"

export { returncode } from "./kit/io.ts"
export { isMain } from "./kit/is-main.ts"

export type Spawn = (command: string, args: string[], options: SpawnSyncOptions) => SpawnSyncReturns<Buffer>
// 열어 둔 자식 프로세스. onExit 는 출력이 모두 온 뒤 한 번 불린다
export type Pipe = {
  write(text: string): void
  end(): void
  kill(): void
  onStdout(fn: (bytes: Buffer) => void): void
  onStderr(fn: (bytes: Buffer) => void): void
  onExit(fn: (code: number | null, error: Error | null) => void): void
}
export type Host = {
  spawn: Spawn
  pipe: (command: string, args: string[]) => Pipe
  output: ((fd: 1 | 2, text: string) => void) | null
  stdin: () => Buffer
  sleep: (seconds: number) => void
  clock: () => number
}

const realSleep = (seconds: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000)

// start 는 자식을 띄운다. 이 함수의 테스트만 가짜 자식을 준다
export function realPipe(command: string, args: string[], start: typeof spawn = spawn): Pipe {
  const child = start(command, args, { stdio: ["pipe", "pipe", "pipe"] })
  let failure: Error | null = null
  child.on("error", (error) => {
    failure = error
  })
  // 자식이 먼저 끝나면 쓰기가 EPIPE 로 실패한다. 끝난 이유는 onExit 가 알린다
  // 파일을 더 열 수 없으면(EMFILE) spawn 은 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤 error 를 낸다.
  // 부르는 쪽은 바로 write 를 부르므로 던지지 않고, 이유는 역시 onExit 가 알린다
  child.stdin?.on("error", () => {})
  return {
    write: (text) => void child.stdin?.write(text),
    end: () => void child.stdin?.end(),
    kill: () => {
      child.kill("SIGKILL")
      // 자식이 띄운 명령이 출력을 쥐고 있어도 기다리지 않는다
      child.stdout?.destroy()
      child.stderr?.destroy()
    },
    onStdout: (fn) => void child.stdout?.on("data", fn),
    onStderr: (fn) => void child.stderr?.on("data", fn),
    onExit: (fn) => void child.on("close", (code) => fn(code, failure)),
  }
}

const REAL_HOST: Host = { spawn: spawnSync as Spawn, pipe: realPipe, output: null, stdin: () => readFileSync(0), sleep: realSleep, clock: () => performance.now() / 1000 }
let host: Host = REAL_HOST

// 바꿔 끼운다. 주지 않은 자리는 실제 동작이다. 앞의 자리를 돌려준다
export function setHost(next: Partial<Host> | null): Host {
  const before = host
  host = { ...REAL_HOST, ...next }
  return before
}

export function restoreHost(before: Host): void {
  host = before
}

// 흐른 시간을 재는 시계(초). performance.now() / 1000 이다
export function clock(): number {
  return host.clock()
}

// child_process.spawnSync 와 같다
export function spawnProcess(command: string, args: string[], options: SpawnSyncOptions): SpawnSyncReturns<Buffer> {
  return host.spawn(command, args, options)
}

export function openPipe(command: string, args: string[]): Pipe {
  return host.pipe(command, args)
}

export function write(fd: 1 | 2, text: string): void {
  if (host.output) return host.output(fd, text)
  writeFd(fd, text)
}

// open(path, encoding="utf-8").read(). 줄바꿈을 \n 으로 바꾸고 잘못된 바이트는 던진다(UnicodeDecodeError 는 ValueError 다)
export function readTextStrict(path: string): string {
  return normalizeNewlines(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)))
}

// `-` 이면 표준 입력, 아니면 파일을 strict UTF-8 로 읽는다. sys.stdin.read() 또는 open(path, encoding="utf-8").read() 와 같다
export function readInput(path: string): string {
  const bytes = path === "-" ? host.stdin() : readFileSync(path)
  return normalizeNewlines(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
}

// 파일의 앞 maxLines 줄. open(path, encoding="utf-8", errors="replace") 를 줄 단위로 읽는 것과 같다. 줄바꿈은 \n, \r, \r\n 이다
export function readFirstLines(path: string, maxLines: number): string[] {
  const fd = openSync(path, "r")
  try {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
    const chunk = Buffer.alloc(65536)
    let text = ""
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      text += decoder.decode(chunk.subarray(0, n), { stream: true })
      // 줄바꿈이 maxLines 개 넘게 모이면 충분하다. 끝이 \r 이면 \r\n 의 앞쪽일 수 있어 하나 더 본다
      if ((text.match(/\r\n|[\n\r]/g) ?? []).length > maxLines) break
    }
    text += decoder.decode()
    const lines = normalizeNewlines(text).split("\n")
    if (lines[lines.length - 1] === "") lines.pop()
    return lines.slice(0, maxLines)
  } finally {
    closeSync(fd)
  }
}

const DEFAULT_PATH = "/usr/bin:/bin"

// shutil.which. PATH 가 비어 있으면 못 찾고, 없으면 기본 경로를 쓴다
export function which(name: string): string | null {
  const path = process.env.PATH ?? DEFAULT_PATH
  if (!path) return null
  for (const dir of path.split(":")) {
    const candidate = `${dir || "."}/${name}`
    try {
      if (!statSync(candidate).isDirectory()) {
        accessSync(candidate, fsConstants.X_OK)
        return candidate
      }
    } catch {
      continue
    }
  }
  return null
}

// 폭을 코드 포인트 수로 센 str.ljust, rjust
export function ljust(text: string, width: number): string {
  const n = [...text].length
  return n >= width ? text : text + " ".repeat(width - n)
}

export function rjust(text: string, width: number): string {
  const n = [...text].length
  return n >= width ? text : " ".repeat(width - n) + text
}

// subprocess.run(argv, capture_output=True, text=True, timeout=...) 의 결과. 시간 초과와 실행 실패는 던지지 않고 failure 로 돌려준다
export type RunResult = { code: number; stdout: string; stderr: string; failure: "timeout" | "oserror" | null; message: string }

export type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; timeoutSec?: number; closeStdin?: boolean; mergeStderr?: boolean }

const STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
// ps 는 남의 프로세스 명령줄을 그대로 낸다. 깨진 글자가 든 프로세스 하나 때문에 조사가 멈추지 않게 바꿔 읽는다
const LOSSY = new TextDecoder("utf-8", { ignoreBOM: true })

export function runText(argv: string[], opts: RunOptions = {}): RunResult {
  const command = opts.mergeStderr ? ["/bin/sh", "-c", 'exec "$@" 2>&1', "sh", ...argv] : argv
  // timeout=0 은 Python 에서 바로 시간 초과다. Node 에서 0 은 제한 없음이라 1ms 로 바꾼다
  const timeout = opts.timeoutSec === undefined ? undefined : Math.max(1, Math.round(opts.timeoutSec * 1000))
  const done = spawnProcess(command[0], command.slice(1), {
    cwd: opts.cwd,
    env: opts.env,
    timeout,
    killSignal: "SIGKILL",
    stdio: [opts.closeStdin ? "ignore" : "inherit", "pipe", "pipe"],
    maxBuffer: 1 << 30,
  })
  if (done.error) {
    const code = (done.error as NodeJS.ErrnoException).code
    if (code === "ETIMEDOUT") {
      return { code: -9, stdout: "", stderr: "", failure: "timeout", message: `Command '[${argv.map(pyRepr).join(", ")}]' timed out after ${opts.timeoutSec} seconds` }
    }
    return {
      code: 127,
      stdout: "",
      stderr: "",
      failure: "oserror",
      message: osErrorMessage(done.error, opts.cwd !== undefined && code === "ENOENT" && opts.cwd !== "" && !statOk(opts.cwd) ? opts.cwd : argv[0]),
    }
  }
  const decoder = argv[0] === "ps" ? LOSSY : STRICT
  return {
    code: returncode(done),
    stdout: normalizeNewlines(decoder.decode(done.stdout)),
    stderr: normalizeNewlines(decoder.decode(done.stderr)),
    failure: null,
    message: "",
  }
}

function statOk(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

// time.sleep(seconds)
export function sleep(seconds: number): void {
  if (seconds < 0) throw new Error("sleep length must be non-negative")
  if (seconds > 0) host.sleep(seconds)
}

// str.rstrip()
const TRAILING_SPACE = new RegExp(`${PY_SPACE_CLASS}+$`)

export function rstrip(text: string): string {
  return text.replace(TRAILING_SPACE, "")
}

// subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, timeout=...). 시간 초과와 실행 실패는 종료 코드 124 와 오류 문장이다
export function gitRun(repo: string, args: string[], opts: { timeoutSec?: number; env?: NodeJS.ProcessEnv } = {}): RunResult {
  const done = runText(["git", "-C", repo, ...args], { timeoutSec: opts.timeoutSec ?? 30, env: opts.env })
  return done.failure ? { code: 124, stdout: "", stderr: done.message, failure: done.failure, message: done.message } : done
}

// subprocess.run(argv, capture_output=True, timeout=..., stdin=DEVNULL).returncode == 0. 출력은 읽지 않는다
export function runOk(argv: string[], timeoutSec = 60): boolean {
  const done = spawnProcess(argv[0], argv.slice(1), { timeout: Math.max(1, Math.round(timeoutSec * 1000)), killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 30 })
  return !done.error && done.status === 0
}
