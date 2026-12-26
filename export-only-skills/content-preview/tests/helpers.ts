// content-preview 명령 경계 테스트의 공용 helper. 임시 폴더, 명령 실행, 가짜 실행 파일을 둔다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다. 실제 브라우저와 드라이버에는 닿지 않는다.
// 명령은 프로세스를 띄우지 않고 inproc.ts 로 main 을 부른다. node 밖 명령은 아래 가짜가 받는다.

import { accessSync, appendFileSync, chmodSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { runInProcess, type CommandCall, type Commands, type Result } from "./inproc.ts"

export type { Result } from "./inproc.ts"
type T = { after(fn: () => void): void }

export const SKILL_DIR = join(import.meta.dirname, "..")
export const SCRIPTS_DIR = join(SKILL_DIR, "scripts")

const roots: string[] = []
process.on("exit", () => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

export function tempDir(prefix: string, t?: T): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  t?.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// commands 를 주지 않으면 linkFake 와 placeFake 로 놓은 가짜를 PATH 와 경로로 찾는다
export function run(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; commands?: Commands } = {}): Result {
  const env = { ...(opts.env ?? process.env) }
  delete env.NODE_TEST_CONTEXT
  return runInProcess(argv, { cwd: opts.cwd ?? process.cwd(), env, input: opts.input, commands: opts.commands ?? fakeCommands() })
}

export function write(path: string, text: string, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, mode)
  return path
}

// 가짜 실행 파일. 테스트는 디스크에 실행 파일 자리(공용 빈 파일의 심볼릭 링크)를 두고, 명령을 부르면 inproc.ts 가 이 파일의 JS 가짜를 부른다.
// 자리를 두는 것은 제품 코드가 PATH 와 실행 권한으로 후보를 고르기 때문이다. 자리의 내용은 실행되지 않는다.
// 동작은 환경 변수로 정한다. FAKE_LOG 에 호출 기록을 남긴다.
export type Reply = { status: number; stdout?: string }
export type Fake = (args: string[], call: CommandCall) => Reply

// 호출마다 `<이름> <인자들> BD=<BROWSER_DRIVER>` 를 남긴다. 이름은 불린 경로의 basename 이다
function logCall(name: string, args: string[], call: CommandCall): void {
  if (call.env.FAKE_LOG) appendFileSync(call.env.FAKE_LOG, `${basename(name)} ${args.join(" ")} BD=${call.env.BROWSER_DRIVER ?? ""}\n`)
}

const APPS: [string, string][] = [
  ['process "Google Chrome"', "CHROME"],
  ['process "Microsoft Edge"', "EDGE"],
  ['process "Brave Browser"', "BRAVE"],
  ['process "Safari"', "SAFARI"],
]

const FAKES: Record<string, (name: string) => Fake> = {
  dooray: () => (args, call) => {
    if (call.env.FAKE_LOG) appendFileSync(call.env.FAKE_LOG, `${args.join(" ")}\n`)
    return { status: Number(call.env.FAKE_DOORAY_RC || 0), stdout: `${call.env.FAKE_DOORAY_JSON ?? ""}\n` }
  },
  uname: (name) => (args, call) => {
    logCall(name, args, call)
    return { status: 0, stdout: `${call.env.FAKE_UNAME || "Darwin"}\n` }
  },
  open: (name) => (args, call) => {
    logCall(name, args, call)
    return { status: Number(call.env.OPEN_RC || 0) }
  },
  "xdg-open": (name) => (args, call) => {
    logCall(name, args, call)
    return { status: Number(call.env.XDG_RC || 0) }
  },
  // 스크립트(stdin)를 FAKE_OSA_IN 에 모으고 앱 이름에 맞는 응답을 낸다
  osascript: (name) => (args, call) => {
    logCall(name, args, call)
    if (call.env.FAKE_OSA_IN) appendFileSync(call.env.FAKE_OSA_IN, `${call.input}\n=====\n`)
    const app = APPS.find(([needle]) => call.input.includes(needle))
    return { status: 0, stdout: `${(app && call.env[app[1]]) || "absent"}\n` }
  },
}

// 자리 파일은 프로세스에서 한 번만 만들고 자리마다 심볼릭 링크로 놓는다
let placeholder: string | undefined

function placeholderFile(): string {
  return (placeholder ??= write(join(tempDir("content-preview-fakes-"), "fake"), "#!/bin/sh\nexit 0\n", 0o755))
}

// 경로로 정한 가짜(드라이버, 가짜 check.ts). 경로 그대로 찾는다
const byPath = new Map<string, Fake>()

// path 에 가짜 실행 파일(kind: uname, open, xdg-open, osascript, dooray)의 자리를 놓는다. 이미 있으면 바꾼다. PATH 의 이름으로 찾는다
export function linkFake(path: string, kind: keyof typeof FAKES): string {
  return placeFake(path, FAKES[kind](path))
}

// path 에 handler 로 답하는 가짜의 자리를 놓는다. 경로 그대로 찾는다(드라이버, node 로 부르는 가짜 check.ts)
export function placeFake(path: string, handler: Fake): string {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  symlinkSync(placeholderFile(), path)
  byPath.set(path, handler)
  return path
}

const isExecutable = (path: string) => {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// 실제 실행처럼 이름은 env.PATH 에서 실행 권한이 있는 첫 파일을 찾는다. 찾은 파일이 가짜 자리가 아니면(시스템 명령) 띄우지 못한 것으로 본다.
// 경로는 그 자리의 가짜를 부른다. extra 는 이름으로 먼저 찾는 가짜다(git 처럼 테스트가 답을 정하는 명령)
export function fakeCommands(extra: Record<string, Fake> = {}): Commands {
  return (command, env) => {
    if (extra[command]) return extra[command]
    if (command.includes("/")) return existsSync(command) ? byPath.get(command) : undefined
    for (const dir of (env.PATH ?? "").split(":")) {
      const found = join(dir || ".", command)
      if (isExecutable(found)) return byPath.get(found)
    }
    return undefined
  }
}

export function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

// 스킬의 scripts 폴더를 <root>/skills/content-preview/scripts 로 복사한다.
// 스크립트가 자기 위치에서 위로 올라가며 tools/ 와 형제 스킬을 찾으므로 배치를 임시 폴더에 만든다
export function copyScripts(root: string): string {
  const dest = join(root, "skills", "content-preview", "scripts")
  cpSync(SCRIPTS_DIR, dest, { recursive: true, filter: (src) => !src.includes("__pycache__") })
  return dest
}
