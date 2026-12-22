// harness-cleanup 명령 테스트의 공용 helper. 임시 폴더, 명령 실행, 임시 git 저장소를 둔다.
// 이 스킬은 팀으로 내보내지 않아 modules/testkit 을 쓴다.
//
// 명령은 프로세스를 띄우지 않고 각 스크립트의 main 을 이 프로세스 안에서 부른다(사용자 결정 2026-12-14).
//   출력      io.ts 의 withSeams 로 stdout, stderr 를 모은다. main 의 반환값이 종료 코드다. 던지면 1 이고 오류를 stderr 에 둔다
//   cwd, env  부르는 동안만 process.chdir 과 process.env 를 바꾼다
//   git       공용 git 메모리 가짜(memoryGit) 가 받는다. 실제 git 처럼 PATH 에 git 이 없으면 ENOENT 다
//   node      run_checks 가 node 로 다른 검사를 부르면 그 검사의 main 을 다시 이 방법으로 부른다
//   그 밖     sh, bash, zsh 같은 명령은 테스트가 opts.shell 로 준 가짜가 받는다. 주지 않았으면 던진다
// 프로세스 경계(실제 node 가 그 파일을 실행하고 종료 코드를 넘기는 것)는 isMain 한 줄이라 확인하지 않는다.

import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process"
import { accessSync, constants, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { MemoryGit } from "../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { withSeams } from "../scripts/io.ts"
import { main as checkDuplication } from "../scripts/check_duplication.ts"
import { main as checkEnforcement } from "../scripts/check_enforcement.ts"
import { main as checkFacts } from "../scripts/check_facts.ts"
import { main as checkReferences } from "../scripts/check_references.ts"
import { main as checkRenameDrift } from "../scripts/check_rename_drift.ts"
import { main as checkSkillStructure } from "../scripts/check_skill_structure.ts"
import { main as collectTargets } from "../scripts/collect_targets.ts"
import { main as extractSkillUsage } from "../scripts/extract_skill_usage.ts"
import { main as findAxisCandidates } from "../scripts/find_axis_candidates.ts"
import { main as findTestRequirements } from "../scripts/find_test_requirements.ts"
import { main as modelFitSignals } from "../scripts/model_fit_signals.ts"
import { main as renderSession } from "../scripts/render_session.ts"
import { main as runChecks } from "../scripts/run_checks.ts"
import { main as runDocSnippets } from "../scripts/run_doc_snippets.ts"

export const SCRIPTS_DIR = join(import.meta.dirname, "..", "scripts")

const MAINS: Record<string, (argv: string[]) => number> = {
  check_duplication: checkDuplication,
  check_enforcement: checkEnforcement,
  check_facts: checkFacts,
  check_references: checkReferences,
  check_rename_drift: checkRenameDrift,
  check_skill_structure: checkSkillStructure,
  collect_targets: collectTargets,
  extract_skill_usage: extractSkillUsage,
  find_axis_candidates: findAxisCandidates,
  find_test_requirements: findTestRequirements,
  model_fit_signals: modelFitSignals,
  render_session: renderSession,
  run_checks: runChecks,
  run_doc_snippets: runDocSnippets,
}

export type Result = { code: number | null; stdout: string; stderr: string }

// 가짜 셸이 받는 호출과 돌려줄 결과. command 는 부른 이름 그대로다(`/bin/sh`, `bash`)
export type ShellCall = { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }
export type ShellResult = { code?: number; stdout?: string; stderr?: string }
export type Shell = (call: ShellCall) => ShellResult

export type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; shell?: Shell }

// 이 테스트 파일의 모든 저장소를 담는 git 메모리 가짜
export const memoryGit = new MemoryGit()

// 테스트를 띄운 사람의 실제 홈이다. 이 값이 그대로 가면 바꿔 준다
const REAL_HOME = process.env.HOME
let emptyHome = ""

// 명령이 실제 홈을 읽지 않게 HOME 을 빈 임시 폴더로 바꾼다.
// check_references 는 홈의 .claude/plugins 를 끝까지 훑는다. 개발자 맥에서는 항목이 수십만 개라 오래 걸리고,
// 결과도 그 맥에 깔린 플러그인에 따라 달라진다. 테스트가 HOME 을 직접 정했으면(homeEnv) 그대로 둔다.
function isolateHome(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.HOME !== undefined && env.HOME !== REAL_HOME) return env
  if (!emptyHome || !existsSync(emptyHome)) emptyHome = tempDir("hc-home-")
  const isolated: NodeJS.ProcessEnv = { ...env, HOME: emptyHome }
  // 실제 홈과 함께 물려받은 Claude 설정 폴더도 뺀다. 테스트가 따로 준 값은 둔다
  if (isolated.CLAUDE_CONFIG_DIR !== undefined && isolated.CLAUDE_CONFIG_DIR === process.env.CLAUDE_CONFIG_DIR) delete isolated.CLAUDE_CONFIG_DIR
  return isolated
}

// process.env 를 같은 객체 그대로 비우고 채운다. 새 객체로 바꾸면 os.homedir 이 보는 실제 환경이 바뀌지 않는다
// next 가 process.env 자신이어도 되게 먼저 복사한다
function replaceEnv(next: NodeJS.ProcessEnv): void {
  const entries = Object.entries(next)
  for (const key of Object.keys(process.env)) delete process.env[key]
  for (const [key, value] of entries) if (value !== undefined) process.env[key] = value
}

// PATH 에서 실행 파일을 찾는다. 실제 spawn 이 ENOENT 를 내는지와 같은 판단이다
function found(command: string, env: NodeJS.ProcessEnv): boolean {
  const candidates = command.includes("/") ? [command] : (env.PATH ?? "/usr/bin:/bin").split(":").map((dir) => join(dir || ".", command))
  return candidates.some((file) => {
    try {
      if (statSync(file).isDirectory()) return false
      accessSync(file, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

function spawnResult(code: number, stdout: string, stderr: string, encoding: SpawnSyncOptions["encoding"]): SpawnSyncReturns<Buffer | string> {
  const text = encoding && encoding !== "buffer"
  const out = text ? stdout : Buffer.from(stdout)
  const err = text ? stderr : Buffer.from(stderr)
  return { pid: 0, output: [null, out, err], stdout: out, stderr: err, status: code, signal: null }
}

function fakeSpawn(shell: Shell | undefined) {
  return (command: string, args: string[], options: SpawnSyncOptions): SpawnSyncReturns<Buffer | string> => {
    const env = { ...(options.env ?? process.env) }
    const cwd = String(options.cwd ?? process.cwd())
    if (!found(command, env)) {
      const error = Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: "ENOENT", errno: -2, syscall: `spawnSync ${command}`, path: command })
      return { pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: null, signal: null, error }
    }
    if (basename(command) === "git") {
      const input = options.input === undefined ? undefined : String(options.input)
      const done = memoryGit.run(args, { cwd, env, input })
      return spawnResult(done.code, done.stdout, done.stderr, options.encoding)
    }
    if (command === process.execPath) {
      const name = basename(args[0]).replace(/\.ts$/, "")
      const done = run(name, args.slice(1), { cwd, env, shell })
      return spawnResult(done.code ?? 1, done.stdout, done.stderr, options.encoding)
    }
    if (!shell) throw new Error(`테스트가 가짜를 주지 않은 명령이다: ${command} ${args.join(" ")}`)
    const done = shell({ command, args, cwd, env })
    return spawnResult(done.code ?? 0, done.stdout ?? "", done.stderr ?? "", options.encoding)
  }
}

// 스크립트의 함수를 직접 부를 때 그 안의 git 호출도 메모리 가짜로 보낸다
export function inProcess<T>(fn: () => T, opts: { shell?: Shell } = {}): T {
  return withSeams({ spawn: fakeSpawn(opts.shell) }, fn)
}

export function run(name: string, args: string[] = [], opts: RunOptions = {}): Result {
  const main = MAINS[name]
  if (!main) throw new Error(`모르는 명령이다: ${name}`)
  const savedEnv = { ...process.env }
  const savedCwd = process.cwd()
  let stdout = ""
  let stderr = ""
  let code: number
  replaceEnv(isolateHome(opts.env ?? process.env))
  try {
    if (opts.cwd) process.chdir(opts.cwd)
    code = withSeams(
      {
        write: (fd, text) => {
          if (fd === 1) stdout += text
          else stderr += text
        },
        spawn: fakeSpawn(opts.shell),
      },
      () => main(args),
    )
  } catch (error) {
    // 실제 프로세스에서 잡히지 않은 오류는 stderr 에 남고 종료 코드 1 이다
    stderr += `${error instanceof Error ? error.stack : String(error)}\n`
    code = 1
  } finally {
    process.chdir(savedCwd)
    replaceEnv(savedEnv)
  }
  return { code, stdout, stderr }
}

export function write(path: string, text = "", mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
  return path
}

// 실행 권한만 있는 빈 파일로 PATH 폴더를 만든다. 명령이 그 이름을 찾는지만 본다. 실제로 실행되지는 않는다
export function fakeBin(names: string[]): string {
  const dir = tempDir("hc-bin-")
  for (const name of names) write(join(dir, name), "", 0o755)
  return dir
}

export class Repo {
  readonly root: string
  constructor(prefix = "hc-", gitInit = false) {
    this.root = tempDir(prefix)
    if (gitInit) this.git("init", "-q", "-b", "main")
  }
  file(rel: string, text = ""): string {
    return write(join(this.root, rel), text)
  }
  link(rel: string, target: string): void {
    mkdirSync(dirname(join(this.root, rel)), { recursive: true })
    symlinkSync(target, join(this.root, rel))
  }
  // 메모리 가짜의 git. 실패하면 던지고, 성공하면 stdout 을 trim 해 돌려준다
  git(...args: string[]): string {
    const done = memoryGit.run(args, { cwd: this.root })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")} 실패 (종료 ${done.code}): ${done.stderr}`)
    return done.stdout.trim()
  }
  commitAll(message = "c"): void {
    this.git("add", "-A")
    this.git("commit", "-q", "-m", message)
  }
  run(name: string, args: string[] = [], opts: RunOptions = {}): Result {
    return run(name, args, { ...opts, cwd: opts.cwd ?? this.root })
  }
}

// HOME 을 가짜로 바꾼 환경. 설치된 스킬 이름과 홈 경로 검사가 이 홈을 본다
export function homeEnv(home: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: undefined } as NodeJS.ProcessEnv
}
