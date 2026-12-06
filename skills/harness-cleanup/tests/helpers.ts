// harness-cleanup 명령 경계 테스트의 공용 helper. 임시 폴더, 명령 실행, 임시 git 저장소, 「명령 경계」 상수를 둔다.
// 이 스킬은 팀으로 내보내지 않아 modules/testkit 을 쓴다.
//
// 「명령 경계」 상수(IMPL)가 구현을 가린다. 테스트 사례는 이 상수만 보고 명령을 부르고, 구현을 바꿀 때 이 상수만 바꾼다.

import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runCommand } from '../../../modules/testkit/command.ts'
import { git, gitEnv } from '../../../modules/testkit/git.ts'
import { tempDir } from '../../../modules/testkit/temp.ts'

export const SCRIPTS_DIR = join(import.meta.dirname, '..', 'scripts')

// 명령 경계. 실행기와 확장자다
export const IMPL = { argv: [process.execPath], ext: '.ts' }

export type Result = { code: number | null; stdout: string; stderr: string }

export function command(name: string): string[] {
  return [...IMPL.argv, join(SCRIPTS_DIR, `${name}${IMPL.ext}`)]
}

// 테스트를 띄운 사람의 실제 홈이다. 이 값이 자식에 그대로 가면 바꿔 준다
const REAL_HOME = process.env.HOME
let emptyHome = ''

// 명령이 실제 홈을 읽지 않게 HOME 을 빈 임시 폴더로 바꾼다.
// check_references 는 홈의 .claude/plugins 를 끝까지 훑는다. 개발자 맥에서는 항목이 수십만 개라 한 번에 20초가 넘게 걸리고,
// 결과도 그 맥에 깔린 플러그인에 따라 달라진다. 테스트가 HOME 을 직접 정했으면(homeEnv) 그대로 둔다.
// HOME 이 없는 경우를 테스트하려면 run 대신 runCommand 를 직접 쓴다.
function isolateHome(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.HOME !== undefined && env.HOME !== REAL_HOME) return env
  if (!emptyHome || !existsSync(emptyHome)) emptyHome = tempDir('hc-home-')
  const isolated: NodeJS.ProcessEnv = { ...env, HOME: emptyHome }
  // 실제 홈과 함께 물려받은 Claude 설정 폴더도 뺀다. 테스트가 따로 준 값은 둔다
  if (isolated.CLAUDE_CONFIG_DIR !== undefined && isolated.CLAUDE_CONFIG_DIR === process.env.CLAUDE_CONFIG_DIR) delete isolated.CLAUDE_CONFIG_DIR
  return isolated
}

export function run(name: string, args: string[] = [], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): Result {
  const argv = command(name)
  const done = runCommand([...argv, ...args], { cwd: opts.cwd, env: isolateHome(opts.env ?? gitEnv()), input: opts.input })
  return { code: done.code, stdout: done.stdout, stderr: done.stderr }
}

export function write(path: string, text = '', mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
  return path
}

export class Repo {
  readonly root: string
  constructor(prefix = 'hc-', gitInit = false) {
    this.root = tempDir(prefix)
    if (gitInit) git(this.root, ['init', '-q', '-b', 'main'])
  }
  file(rel: string, text = ''): string {
    return write(join(this.root, rel), text)
  }
  link(rel: string, target: string): void {
    mkdirSync(dirname(join(this.root, rel)), { recursive: true })
    symlinkSync(target, join(this.root, rel))
  }
  git(...args: string[]): string {
    return git(this.root, args)
  }
  commitAll(message = 'c'): void {
    this.git('add', '-A')
    this.git('commit', '-q', '-m', message)
  }
  run(name: string, args: string[] = [], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Result {
    return run(name, args, { cwd: opts.cwd ?? this.root, env: opts.env })
  }
}

// HOME 을 가짜로 바꾼 환경. 설치된 스킬 이름과 홈 경로 검사가 이 홈을 본다
export function homeEnv(home: string): NodeJS.ProcessEnv {
  return gitEnv({ ...process.env, HOME: home, CLAUDE_CONFIG_DIR: undefined } as NodeJS.ProcessEnv)
}
