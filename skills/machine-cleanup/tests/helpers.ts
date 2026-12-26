// machine-cleanup 명령 경계 테스트의 공용 helper. 임시 홈, 가짜 실행 파일, 명령 실행, 임시 git 저장소를 둔다.
// 이 스킬은 팀으로 내보내지 않아 modules/testkit 을 쓴다.
//
// 명령은 프로세스로 띄우지 않고 host.ts 의 runMain 으로 이 프로세스 안에서 부른다. 명령이 부르는 외부 명령도 프로세스가 아니다.
// gh, docker, colima 같은 것은 PATH 맨 앞 폴더의 가짜 실행 파일(testkit fake-bin)을 inproc-bin 으로 평가하고,
// git 은 메모리 가짜(testkit git-memory), du 는 host.ts 의 같은 프로세스 판이다.
// 자식의 PATH 는 가짜 폴더와 git, du 자리표시 폴더뿐이다. 이 머신의 docker, gh, colima 가 섞이지 않는다.

import fs, { mkdirSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { delimiter, dirname, join } from "node:path"
import { fakeBin, linkBin, type FakeBin, type FakeRule } from "../../../modules/testkit/fake-bin.ts"
import { MemoryGit } from "../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../modules/testkit/temp.ts"
import type { Host } from "../scripts/io.ts"
import { duBuiltin, registerBuiltin, runMain, runMainAsync, type Builtin, type Result } from "./host.ts"

export { SCRIPTS_DIR, type Result } from "./host.ts"

// 이 프로세스의 모든 임시 저장소가 함께 쓰는 git 메모리 가짜. 저장소 폴더가 테스트마다 달라 섞이지 않는다
export const memoryGit = new MemoryGit()

export type Tool = "git" | "du"

export function write(path: string, text = "", mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
  return path
}

// fn 을 부르는 동안 dir 의 목록 읽기만 list 로 바꾼다
function withListing<T>(dir: string, list: (names: string[]) => string[], fn: () => T): T {
  const real = fs.readdirSync
  fs.readdirSync = ((path: string, ...rest: unknown[]) => {
    const names = () => (real as (...args: unknown[]) => unknown)(path, ...rest)
    return path === dir ? list(names() as string[]) : names()
  }) as typeof real
  syncBuiltinESMExports()
  try {
    return fn()
  } finally {
    fs.readdirSync = real
    syncBuiltinESMExports()
  }
}

// fn 을 부르는 동안 dir 의 목록 읽기만 EACCES 로 실패시킨다. 권한 비트로 막으면 root 에서는 읽힌다
export const withUnreadable = <T>(dir: string, fn: () => T): T =>
  withListing(
    dir,
    () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    },
    fn,
  )

// fn 을 부르는 동안 dir 의 목록에 이미 사라진 항목 ghost 를 더한다
export const withGhost = <T>(dir: string, fn: () => T): T => withListing(dir, (names) => [...names, "ghost"], fn)

// fn 을 부르는 동안 path 를 지우는 호출만 EPERM 으로 실패시킨다
export function withUndeletable<T>(path: string, fn: () => T): T {
  const real = fs.rmSync
  fs.rmSync = ((target: string, options?: fs.RmOptions) => {
    if (target === path) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
    real(target, options)
  }) as typeof real
  syncBuiltinESMExports()
  try {
    return fn()
  } finally {
    fs.rmSync = real
    syncBuiltinESMExports()
  }
}

// fn 을 부르는 동안 path 의 lstat 만 code 로 실패시킨다. 항목은 그대로 있다
export function withUnstatable<T>(path: string, fn: () => T, code = "EACCES"): T {
  const real = fs.lstatSync
  fs.lstatSync = ((target: string, ...rest: unknown[]) => {
    if (target === path) throw Object.assign(new Error(code), { code })
    return (real as (...args: unknown[]) => unknown)(target, ...rest)
  }) as typeof real
  syncBuiltinESMExports()
  try {
    return fn()
  } finally {
    fs.lstatSync = real
    syncBuiltinESMExports()
  }
}

// fn 을 부르는 동안 path 의 실제 경로만 읽지 못하게 한다
export function withoutRealpath<T>(path: string, fn: () => T): T {
  const real = fs.realpathSync.native
  fs.realpathSync.native = ((target: string, ...rest: unknown[]) => {
    if (target === path) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    return (real as (...args: unknown[]) => unknown)(target, ...rest)
  }) as typeof real
  try {
    return fn()
  } finally {
    fs.realpathSync.native = real
  }
}

// 임시 홈과 가짜 실행 파일 폴더. env 의 PATH 는 가짜 폴더와 도구(git, du) 자리표시 폴더뿐이다
export class Sandbox {
  readonly root: string
  readonly home: string
  readonly fakes: string
  readonly tools: string

  constructor(prefix = "mc-", tools: Tool[] = ["git", "du"]) {
    this.root = tempDir(prefix)
    this.home = join(this.root, "home")
    this.fakes = join(this.root, "fakes")
    this.tools = join(this.root, "tools")
    mkdirSync(this.home, { recursive: true })
    mkdirSync(this.fakes, { recursive: true })
    mkdirSync(this.tools, { recursive: true })
    for (const name of tools) {
      if (name !== "git" && name !== "du") throw new Error(`Sandbox 가 아는 도구는 git 과 du 뿐이다: ${name}`)
      const path = write(join(this.tools, name), "", 0o755)
      registerBuiltin(path, name === "git" ? ({ args, cwd, env }) => memoryGit.run(args, { cwd, env }) : duBuiltin)
    }
  }

  fake(name: string, rules: FakeRule[], opts: { recordEnv?: string[] } = {}): FakeBin {
    return fakeBin(this.fakes, name, rules, opts)
  }

  // 가짜 폴더에 함수로 대신하는 명령을 둔다. 메모리 git 을 감싸 부르는 사이에 상태를 바꾸는 경우에 쓴다
  builtin(name: string, fn: Builtin): string {
    const path = write(join(this.fakes, name), "", 0o755)
    registerBuiltin(path, fn)
    return path
  }

  // 본문을 직접 쓰는 가짜 실행 파일(호출 사이에 상태가 바뀌는 경우)
  script(name: string, body: string): string {
    return linkBin(this.fakes, name, body)
  }

  env(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    return {
      PATH: [this.fakes, this.tools].join(delimiter),
      HOME: this.home,
      LANG: "C",
      LC_ALL: "C",
      PYTHONUTF8: "1",
      TZ: "UTC",
      ...extra,
    }
  }

  run(name: string, args: string[] = [], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): Result {
    return runMain(name, args, { cwd: opts.cwd, env: opts.env ?? this.env(), input: opts.input })
  }

  // 셸 연결을 쓰는 비동기 명령. pipe 는 server-helpers.ts 의 가짜 서버가 준다
  runAsync(name: string, args: string[], opts: { env?: NodeJS.ProcessEnv; pipe: Host["pipe"] }): Promise<Result> {
    return runMainAsync(name, args, { env: opts.env ?? this.env(), pipe: opts.pipe })
  }
}

// 메모리 git 을 부르고 실패하면 던진다. 출력의 끝 줄바꿈을 뗀다
export function gitOk(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const done = memoryGit.run(args, { cwd, env })
  if (done.code !== 0) throw new Error(`git ${args.join(" ")} 실패(${done.code}): ${done.stderr}`)
  return done.stdout.replace(/\n$/, "")
}

// 임시 git 저장소(메모리 git). 커밋은 빈 커밋이고 필요하면 날짜를 고정한다
export class Repo {
  readonly dir: string
  constructor(dir: string, init = true) {
    this.dir = dir
    mkdirSync(dir, { recursive: true })
    if (init) this.git("init", "-q", "-b", "main")
  }
  git(...args: string[]): string {
    return gitOk(this.dir, args)
  }
  commit(message: string, epoch?: number): string {
    const env = epoch === undefined ? {} : { GIT_COMMITTER_DATE: `${epoch} +0000`, GIT_AUTHOR_DATE: `${epoch} +0000` }
    gitOk(this.dir, ["commit", "-q", "--allow-empty", "-m", message], env)
    return this.git("rev-parse", "HEAD")
  }
  has(branch: string): boolean {
    return memoryGit.run(["rev-parse", "-q", "--verify", `refs/heads/${branch}`], { cwd: this.dir }).code === 0
  }
}

export const lines = (text: string): string[] => text.split("\n")
