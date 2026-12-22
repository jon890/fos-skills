// browser-driver 테스트의 공용 helper. 임시 폴더, 가짜 백엔드, 드라이버 호출을 둔다.
// 이 폴더는 browser 스킬과 함께 내보내므로 거기서 테스트가 돈다. 그래서 Node 내장 모듈만 import 한다(modules/testkit 을 쓰지 않는다).
//
// 자식 프로세스를 띄우지 않는다(docs/contributing.md 「테스트에서 프로세스를 띄우지 않기」).
// 드라이버는 main 함수로 부르고, 백엔드(ego-browser, orca, cmux, agent-browser) 호출은 Runtime.spawn 에 넣은 메모리 가짜가 받는다.
// 가짜 실행 파일은 드라이버가 PATH 에서 백엔드를 찾을 수 있게 빈 파일로만 둔다. 규칙과 호출 기록은 메모리에 있다.
// 홈과 설정 폴더는 임시 폴더이고, 드라이버가 보는 PATH 는 가짜 폴더 하나(와 필요하면 /usr/bin:/bin)뿐이다.
//
// 시간 초과, 신호, 자식 종료 같은 운영체제 동작은 보지 않는다. spawnSync 에 넘기는 옵션과 그 결과를 해석하는 판단만 본다(process-timeout.spec.ts).

import type { SpawnSyncOptions, SpawnSyncReturns, spawnSync } from "node:child_process"
import assert from "node:assert/strict"
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from "node:worker_threads"
import { main } from "../browser_driver.ts"
import type { Runtime } from "../driver/runtime.ts"

export const DRIVER_DIR = realpathSync(join(import.meta.dirname, ".."))
const ENTRY_NAME = "browser_driver.ts"

// 드라이버 진입의 main. 다른 자리에 복사한 드라이버(설치 캐시 배치)는 entryIn 으로 그 사본의 main 을 받는다
export type Main = (argv: string[], runtime?: Runtime) => number
// 사본의 모듈을 읽어 그 main 을 낸다. Node 가 모듈 경로를 실체로 풀므로 링크로 줘도 CLI 처럼 실체 자리의 모듈이다
export const entryAt = async (file: string): Promise<Main> => (await import(pathToFileURL(file).href)).main as Main
export const entryIn = (dir: string): Promise<Main> => entryAt(join(dir, ENTRY_NAME))

export type Result = { code: number | null; stdout: string; stderr: string }
export type T = { after(fn: () => void): void }

// ── 가짜 백엔드 ──
// rules: 위에서부터 보고 args 가 argv 에 모두 들어 있는 첫 규칙을 쓴다. args 가 없는 규칙은 늘 맞는다. 맞는 규칙이 없으면 아무것도 내지 않고 0 이다.
//   stdout, stderr, code   낼 것
//   stdoutFile             이 파일의 내용을 stdout 으로 낸다(바이트 그대로)
//   prelude                stdin 으로 받은 스크립트 앞에 붙여 Node 스크립트로 돌리고 그 stdout 을 낸다(ego 용, runScript)
//   readStdin              false 면 stdin 을 읽지 않는다(기록의 stdin 이 빈다)
// 호출마다 {argv, stdin} 을 기록한다.
export type FakeRule = { args?: string[]; stdout?: string; stdoutFile?: string; stderr?: string; code?: number; prelude?: string; readStdin?: boolean }
export type FakeCall = { argv: string[]; stdin: string }
export type Fake = { path: string; calls(): FakeCall[]; setRules(rules: FakeRule[]): void }
type FakeState = { rules: FakeRule[]; calls: FakeCall[] }

// 실행 파일 경로마다 규칙과 기록이다. 드라이버 사본(entryIn)도 같은 spawn 을 받으므로 모듈 하나에 둔다
const fakes = new Map<string, FakeState>()

export function fake(dir: string, name: string, rules: FakeRule[] = []): Fake {
  const path = join(dir, name)
  mkdirSync(dirname(path), { recursive: true })
  // 드라이버의 which 가 찾는 실행 파일 자리다. 실행하지 않으므로 본문은 없다
  writeFileSync(path, "", { mode: 0o755 })
  const state: FakeState = { rules, calls: [] }
  fakes.set(path, state)
  return {
    path,
    calls: () => state.calls.map((call) => ({ argv: [...call.argv], stdin: call.stdin })),
    setRules: (next) => {
      state.rules = next
    },
  }
}

// spawnSync 가 PATH 에서 명령을 찾는 것과 같은 순서로 실행 파일을 찾는다
function locate(command: string, pathVar: string | undefined): string | null {
  const ok = (file: string) => {
    try {
      if (!statSync(file).isFile()) return false
      accessSync(file, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  if (command.includes("/")) return ok(command) ? command : null
  for (const dir of (pathVar ?? "").split(delimiter)) {
    const file = join(dir || ".", command)
    if (ok(file)) return file
  }
  return null
}

// 실행 파일이 없을 때 spawnSync 가 내는 오류와 같은 꼴이다
function enoent(command: string, argv: string[]): Error {
  return Object.assign(new Error(`spawnSync ${command} ENOENT`), { errno: -2, code: "ENOENT", syscall: `spawnSync ${command}`, path: command, spawnargs: argv })
}

type SpawnOut = SpawnSyncReturns<Buffer>
const spawnResult = (status: number | null, stdout: Buffer | string, stderr: Buffer | string, error?: Error): SpawnOut => {
  const out = Buffer.from(stdout)
  const err = Buffer.from(stderr)
  return { pid: 0, output: [null, out, err], stdout: out, stderr: err, status, signal: null, ...(error ? { error } : {}) }
}

// stdin 은 options.input 이 있으면 그것, 없으면(드라이버가 stdin 을 물려줄 때) inherited 다
function fakeSpawn(inherited: string): typeof spawnSync {
  return ((command: string, argv: readonly string[] = [], options: SpawnSyncOptions = {}) => {
    const args = [...argv]
    const file = locate(command, options.env?.PATH)
    if (file === null) return spawnResult(null, "", "", enoent(command, args))
    const state = fakes.get(file)
    if (!state) return spawnResult(null, "", "", new Error(`테스트 가짜로 만들지 않은 실행 파일을 불렀다: ${file}`))
    const reads = state.rules.some((rule) => rule.readStdin !== false)
    const stdin = reads ? (options.input === undefined ? inherited : String(options.input)) : ""
    state.calls.push({ argv: args, stdin })
    const rule = state.rules.find((r) => !r.args || r.args.every((a) => args.includes(a))) ?? {}
    if (rule.prelude !== undefined) {
      const done = runScript(rule.prelude + stdin, options.env ?? {})
      return done.status !== 0 ? spawnResult(done.status, "", done.stderr) : spawnResult(0, done.stdout, "")
    }
    const stdout = Buffer.concat([rule.stdoutFile ? readFileSync(rule.stdoutFile) : Buffer.alloc(0), Buffer.from(rule.stdout ?? "")])
    return spawnResult(rule.code ?? 0, stdout, rule.stderr ?? "")
  }) as typeof spawnSync
}

// ── ego 스크립트 실행 ──
// ego-browser 는 stdin 의 Node 스크립트를 돌린다. 스크립트는 top-level await 를 쓰므로 비동기 함수로 감싸 worker 스레드에서 돌리고,
// 드라이버의 동기 호출이 끝날 때까지 Atomics.wait 로 기다린다. 프로세스가 아니라 같은 프로세스의 스레드다.
// 스크립트의 process 는 env, stdout.write, stderr.write, on('exit'), exit, exitCode 만 있는 대역이다.
// 잡지 못한 오류는 Node 처럼 stderr 에 스택을 쓰고 1 로 끝난다.
const WORKER = `
const { parentPort } = require('node:worker_threads')
const AsyncFunction = (async () => {}).constructor
const show = (e) => (e instanceof Error ? (e.stack ?? e.message) : String(e)) + '\\n'
process.on('unhandledRejection', () => {})
parentPort.once('message', ({ port, flag }) => {
  port.on('message', async ({ source, env }) => {
    let out = ''
    let err = ''
    const exits = []
    const EXIT = Symbol('exit')
    const proc = {
      env,
      exitCode: undefined,
      stdout: { write: (s) => ((out += String(s)), true) },
      stderr: { write: (s) => ((err += String(s)), true) },
      on: (event, fn) => (event === 'exit' && exits.push(fn), proc),
      once: (event, fn) => (event === 'exit' && exits.push(fn), proc),
      exit: (code) => {
        if (code !== undefined) proc.exitCode = code
        throw EXIT
      },
    }
    let status = 0
    try {
      await new AsyncFunction('process', source)(proc)
      status = proc.exitCode ?? 0
    } catch (e) {
      if (e === EXIT) status = proc.exitCode ?? 0
      else {
        err += show(e)
        status = 1
      }
    }
    for (const fn of exits) {
      try {
        fn(status)
      } catch (e) {
        err += show(e)
        status = 1
      }
    }
    port.postMessage({ status, stdout: out, stderr: err })
    Atomics.store(flag, 0, 1)
    Atomics.notify(flag, 0)
  })
})
`
const SCRIPT_LIMIT_MS = 30_000
let scripts: { port: MessagePort; flag: Int32Array } | null = null

export function runScript(source: string, env: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  if (!scripts) {
    const worker = new Worker(WORKER, { eval: true })
    worker.unref()
    const { port1, port2 } = new MessageChannel()
    const flag = new Int32Array(new SharedArrayBuffer(4))
    worker.postMessage({ port: port2, flag }, [port2])
    scripts = { port: port1, flag }
  }
  const { port, flag } = scripts
  Atomics.store(flag, 0, 0)
  port.postMessage({ source, env: { ...env } })
  if (Atomics.wait(flag, 0, 0, SCRIPT_LIMIT_MS) === "timed-out") throw new Error(`ego 가짜 스크립트가 ${SCRIPT_LIMIT_MS}ms 안에 끝나지 않았다`)
  const reply = receiveMessageOnPort(port)
  if (!reply) throw new Error("ego 가짜 스크립트의 결과를 받지 못했다")
  return reply.message
}

// ── 임시 폴더 ──
const folders: string[] = []
process.on("exit", () => {
  for (const dir of folders) rmSync(dir, { recursive: true, force: true })
})

export function tempDir(t?: T, prefix = "bd-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  folders.push(dir)
  t?.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function write(path: string, text: string | Uint8Array = "", mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
  return path
}

// 이름을 주지 않은 환경변수는 드라이버에게 넘기지 않는다(undefined 로 지운다)
export type EnvChange = Record<string, string | undefined>

// ── 샌드박스 ──
// PATH 는 가짜 폴더 하나다. systemPath 가 참이면 /usr/bin:/bin 을 뒤에 붙인다
export class Box {
  readonly root: string
  readonly home: string
  readonly bin: string
  readonly claude: string
  readonly config: string
  systemPath = false
  env: EnvChange

  constructor(t?: T) {
    this.root = tempDir(t)
    this.home = join(this.root, "home")
    this.bin = join(this.root, "bin")
    this.claude = join(this.root, "claude")
    this.config = join(this.root, "browser.config.json")
    mkdirSync(this.home, { recursive: true })
    mkdirSync(this.bin, { recursive: true })
    this.env = {
      HOME: this.home,
      CLAUDE_CONFIG_DIR: this.claude,
      BROWSER_CONFIG: this.config,
      LANG: "en_US.UTF-8",
      PYTHONIOENCODING: "utf-8",
      // ego 스크립트의 반환값 표식에 붙는 무작위 값을 고정한다. 기록한 스크립트와 가짜 출력이 같은 표식을 쓴다
      BROWSER_EGO_MARK_NONCE: "test",
    }
  }

  fake(name: string, rules: FakeRule[] = []): Fake {
    return fake(this.bin, name, rules)
  }

  setConfig(data: unknown): string {
    return write(this.config, typeof data === "string" ? data : JSON.stringify(data))
  }

  childEnv(extra: EnvChange = {}): NodeJS.ProcessEnv {
    const merged: EnvChange = { ...this.env, PATH: this.bin + (this.systemPath ? `${delimiter}/usr/bin${delimiter}/bin` : ""), ...extra }
    const out: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(merged)) if (value !== undefined) out[key] = value
    return out
  }

  // 드라이버의 main 을 부른다. entry 를 주면 다른 자리의 사본(entryIn)을 부른다.
  // input 은 드라이버가 백엔드에 물려주는 stdin 이고, cwd 는 그동안 process.chdir 로 옮겨 둔다(상대 경로 해석)
  run(args: string[], extra: EnvChange = {}, opts: { entry?: Main; input?: string; cwd?: string } = {}): Result {
    let stdout = ""
    let stderr = ""
    const before = process.cwd()
    if (opts.cwd) process.chdir(opts.cwd)
    try {
      const code = (opts.entry ?? main)(args, {
        env: this.childEnv(extra),
        spawn: fakeSpawn(opts.input ?? ""),
        write(fd, text) {
          if (fd === 1) stdout += text
          else stderr += text
        },
      })
      return { code, stdout, stderr }
    } finally {
      if (opts.cwd) process.chdir(before)
    }
  }
}

// ego 가 stdout 에 쓰는 반환값 표식과 업데이트 알림 표식
export const MARKER = "<<<browser-driver-result:test>>>"
export const NOTICE = "[ego-browser:notice]"
export const egoOut = (value: string): string => `\n${MARKER}\n${value}`
// 지금 스크립트가 내는 형식. 반환값 끝을 표식으로 막는다
export const END_MARKER = "<<<browser-driver-result-end:test>>>"
export const egoOutEnd = (value: string, after = ""): string => `\n${MARKER}\n${value}\n${END_MARKER}\n${after}`

// ── 기록한 출력과 비교 ──
// fixtures/<파일> 은 {키: 출력} JSON 이다. 옛 구현이 낸 글자를 그대로 적어 두고 구현이 바뀌어도 같은 글자가 나오는지 본다.
// UPDATE_GOLDEN=1 로 돌리면 현재 구현의 출력으로 덮어쓴다. 구현을 바꾼 뒤에는 쓰지 않는다(옛 출력이 기준이다).
export function golden(file: string, key: string, actual: string): void {
  const path = join(DRIVER_DIR, "tests", "fixtures", file)
  const data: Record<string, string> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}
  if (process.env.UPDATE_GOLDEN === "1") {
    data[key] = actual
    write(path, `${JSON.stringify(Object.fromEntries(Object.entries(data).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1)}\n`)
    return
  }
  assert.ok(key in data, `${file} 에 ${key} 가 없다`)
  assert.equal(actual, data[key], key)
}

// 임시 폴더 이름처럼 실행마다 다른 경로를 자리표시자로 바꾼다
export function mask(text: string, ...roots: string[]): string {
  let out = text
  roots.forEach((root, i) => {
    out = out.split(root).join(`<ROOT${i}>`)
  })
  return out
}
