// pr-review 명령 테스트의 공용 helper. 명령의 main 을 이 프로세스에서 부르고, 자식 프로세스(gh, ssh, git)는 메모리 가짜로 대신한다.
// 프로세스를 띄우지 않는다(docs/contributing.md 의 "테스트에서 프로세스를 띄우지 않기"). 스크립트는 io.ts 의 host 로만 운영체제에 닿는다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다. GitHub 에는 닿지 않는다.

import fs, { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { host, write as emit, type Spawn, type Spawned, type Stdio } from "../scripts/io.ts"
import { main as threadsMain } from "../scripts/review_threads.ts"

// then 은 규칙이 고른 뒤 출력 전에 돈다(브랜치를 바꾸는 gh pr checkout, 다음 호출의 규칙을 바꾸는 submit 용)
export type Rule = { match?: string[]; stdout?: string; stderr?: string; code?: number; then?: () => void }
export type Call = { argv: string[]; ghHost: string | null; cwd: string }
export type Result = { code: number | null; stdout: string; stderr: string }
export type Main = (args: string[]) => number
// 가짜 명령 하나의 답. env 는 그 호출이 받은 환경이다
export type Answer = { code?: number; stdout?: string; stderr?: string }
export type Handler = (argv: string[], env: NodeJS.ProcessEnv) => Answer

export function tempDir(prefix: string, t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function writeBody(dir: string, name: string, text: string): string {
  const file = join(dir, name)
  writeFileSync(file, text)
  return file
}

// 가짜 답을 stdio 꼴에 맞춘다. inherit 는 명령의 출력 자리(fd 1, 2)에 그대로 쓴다. 실제 자식이 fd 를 물려받는 것과 같다
function deliver(answer: Answer, opts: { stdout: Stdio; stderr: Stdio }): Spawned {
  const take = (fd: 1 | 2, mode: Stdio, text = "") => {
    if (mode === "inherit" && text) emit(fd, text)
    return mode === "pipe" ? Buffer.from(text) : Buffer.alloc(0)
  }
  return { code: answer.code ?? 0, stdout: take(1, opts.stdout, answer.stdout), stderr: take(2, opts.stderr, answer.stderr) }
}

export function fakeSpawn(handler: Handler): Spawn {
  return (argv, opts) => deliver(handler(argv, opts.env ?? process.env), opts)
}

// 프로세스를 띄우지 않는다. 가짜가 모르는 명령이면 실행 파일을 못 찾은 것처럼 던진다
const NO_SPAWN: Handler = (argv) => {
  throw Object.assign(new Error(`테스트에서 프로세스를 띄우지 않는다: ${argv.join(" ")}`), { code: "ENOENT" })
}

// main 을 부르고 fd 1, 2 에 쓴 바이트와 종료 코드를 낸다. env 는 그동안의 process.env, input 은 표준 입력이다
export function call(t: TestContext, main: Main, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string; spawn?: Handler } = {}): Result {
  const out: Buffer[] = []
  const err: Buffer[] = []
  const real = fs.writeSync
  const writes = t.mock.method(fs, "writeSync", (fd: number, buf: Buffer | string, ...rest: unknown[]) => {
    if (fd !== 1 && fd !== 2) return (real as (...a: unknown[]) => number)(fd, buf, ...rest)
    const bytes = Buffer.from(buf)
    ;(fd === 1 ? out : err).push(bytes)
    return bytes.length
  })
  const spawns = t.mock.method(host, "spawn", fakeSpawn(opts.spawn ?? NO_SPAWN))
  const stdin = t.mock.method(host, "stdin", () => Buffer.from(opts.input ?? ""))
  syncBuiltinESMExports()
  const savedEnv = process.env
  const savedCwd = process.cwd()
  if (opts.env) process.env = { ...opts.env }
  if (opts.cwd) process.chdir(opts.cwd)
  let code: number
  try {
    code = main(args)
  } finally {
    process.env = savedEnv
    process.chdir(savedCwd)
    for (const mock of [writes, spawns, stdin]) mock.mock.restore()
    syncBuiltinESMExports()
  }
  return { code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }
}

// gh, ssh 처럼 규칙으로 답하는 가짜. 인자가 match 의 낱말을 모두 가진(같거나 품은) 첫 규칙으로 답하고 받은 인자를 남긴다
function ruled(rules: Rule[]) {
  let current = rules
  const log: Call[] = []
  const answer = (args: string[], env: NodeJS.ProcessEnv): Answer => {
    log.push({ argv: args, ghHost: env.GH_HOST ?? null, cwd: process.cwd() })
    const rule = current.find((r) => !r.match || r.match.every((m) => args.includes(m) || args.some((a) => a.includes(m)))) ?? {}
    rule.then?.()
    return rule
  }
  return { setRules: (next: Rule[]) => (current = next), calls: () => [...log], answer }
}

// 이 명령들이 git 에 묻는 것만 아는 가짜 저장소. origin 이 null 이면 리모트가 없다. status 는 `git status --short` 의 줄이다
function fakeGit(origin: string | null) {
  const state = {
    origin,
    branch: "main",
    status: [] as string[],
    // 이름이 있는 다른 원격의 푸시 주소와 git config 값
    remotes: {} as Record<string, string>,
    config: {} as Record<string, string>,
    // HEAD 가 포함하는 커밋과, 그 커밋 뒤에 쌓인 `git log --oneline` 줄
    contains: [] as string[],
    ahead: [] as string[],
  }
  const answer = (args: string[]): Answer => {
    const key = args.join(" ")
    if (key === "remote get-url origin") return state.origin === null ? { code: 2, stderr: "error: No such remote 'origin'\n" } : { stdout: `${state.origin}\n` }
    if (key === "status --porcelain" || key === "status --short") return { stdout: state.status.map((line) => `${line}\n`).join("") }
    if (key === "branch --show-current") return { stdout: `${state.branch}\n` }
    if (args[0] === "config" && args[1] === "--get") return args[2] in state.config ? { stdout: `${state.config[args[2]]}\n` } : { code: 1 }
    if (key.startsWith("remote get-url --push --all ")) {
      const url = args[4] === "origin" ? state.origin : state.remotes[args[4]]
      return url ? { stdout: `${url}\n` } : { code: 2, stderr: "error: No such remote\n" }
    }
    if (key.startsWith("merge-base --is-ancestor ") && args[3] === "HEAD") return { code: state.contains.includes(args[2]) ? 0 : 1 }
    if (key.startsWith("log --oneline --first-parent ") && args[3].endsWith("..HEAD")) return { stdout: state.ahead.map((line) => `${line}\n`).join("") }
    throw new Error(`가짜 git 이 모르는 명령: git ${key}`)
  }
  return { state, answer }
}

const THREADS = join(import.meta.dirname, "..", "scripts", "review_threads.ts")

// 임시 폴더(root)와 가짜 gh, ssh, git. origin 을 주면 그 주소의 리모트를 건다. null 이면 리모트가 없다.
// exec 는 GH_HOST 를 지운 환경에서 main 을 부른다. collect_review 가 띄우는 `node review_threads.ts` 는 그 main 을 이 프로세스에서 부른다
export function setup(t: TestContext, opts: { origin?: string | null } = {}) {
  const root = tempDir("pr-review-", t)
  const gh = ruled([])
  const ssh = ruled([{ stdout: "hostname github.com\n" }])
  const git = fakeGit(opts.origin === undefined ? "git@github.com:o/r.git" : opts.origin)
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.GH_HOST
  const spawn: Handler = (argv, callEnv) => {
    const [command, ...args] = argv
    if (command === "gh") return gh.answer(args, callEnv)
    if (command === "ssh") return ssh.answer(args, callEnv)
    if (command === "git") return git.answer(args)
    if (command === process.execPath && args[0] === THREADS) {
      const saved = process.env
      process.env = { ...callEnv }
      try {
        return { code: threadsMain(args.slice(1)) }
      } finally {
        process.env = saved
      }
    }
    return NO_SPAWN(argv, callEnv)
  }
  const exec = (main: Main, args: string[], extra: NodeJS.ProcessEnv = {}, input?: string) => call(t, main, args, { env: { ...env, ...extra }, input, cwd: root, spawn })
  const write = (name: string, text: string) => writeBody(root, name, text)
  return { root, env, gh, ssh, git: git.state, exec, write }
}

// GraphQL 응답 꾸러미
export function threadsResponse(flags: boolean[], total?: number, patch: (node: Record<string, unknown>, index: number) => void = () => {}): string {
  const nodes = flags.map((resolved, i) => {
    const node: Record<string, unknown> = {
      id: `T${i}`,
      isResolved: resolved,
      isOutdated: false,
      path: "a.py",
      line: i,
      comments: { nodes: [{ author: { login: "bot" }, body: "x" }] },
    }
    patch(node, i)
    return node
  })
  return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: total ?? nodes.length, nodes } } } } })
}
