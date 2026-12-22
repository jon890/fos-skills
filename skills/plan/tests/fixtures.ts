// plan 명령 경계 테스트의 실행과 계획 폴더 도우미. 상수와 임시 파일 함수는 test-data.ts 에서 가져온다.
// 프로세스를 띄우지 않는다. node 로 부르는 스크립트는 이 프로세스에서 main 을 부르고(inproc.ts), git 은 useGit 으로 정한 명령이 받는다.
// 기본 git 은 커밋 없는 저장소만 다루는 가짜(empty-git.ts)다. 커밋과 브랜치가 필요한 테스트는 helpers.ts 의 git 메모리 가짜를 쓴다.
// 내보내는 스킬의 테스트라 Node 내장 모듈과 이 스킬의 파일만 쓴다.

import { join } from "node:path"
import { emptyGit } from "./empty-git.ts"
import { type Command, runInProcess } from "./inproc.ts"
import { tempDir, VERIFY, write } from "./test-data.ts"

export * from "./test-data.ts"

let gitCommand: Command = emptyGit
let otherCommand: (name: string) => Command | undefined = () => undefined

// 스크립트와 Repo.git 이 부를 git 을 정한다
export function useGit(command: Command): void {
  gitCommand = command
}

// git 밖의 명령 가운데 run 의 commands 에 없는 것을 받을 명령을 정한다. 정하지 않으면 띄우지 못한 것(ENOENT)이다
export function useOtherCommands(find: (name: string) => Command | undefined): void {
  otherCommand = find
}

export type Result = { code: number | null; stdout: string; stderr: string }

// 개발자 환경의 설정이 결과를 바꾸지 않게 git 설정을 고정하고 테스트 러너 표지를 지운다
export function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return {
    ...env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...extra,
  }
}

// node 로 부르는 스크립트는 이 프로세스에서 main 을 부른다. 스크립트가 띄우는 git 은 useGit 으로 정한 명령이, 나머지는 commands 가 받는다
export function run(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; args?: string[]; commands?: Record<string, Command> } = {}): Result {
  // inproc 은 node 로 부르는 스크립트 경로도 먼저 묻는다. 스크립트는 가짜로 바꾸지 않고 이 프로세스에서 부르게 둔다
  const script = (name: string) => name === process.execPath || /\.(?:ts|mts|js|mjs)$/.test(name)
  const commands = (name: string) => opts.commands?.[name] ?? (name === "git" ? gitCommand : script(name) ? undefined : otherCommand(name))
  return runInProcess([...argv, ...(opts.args ?? [])], { cwd: opts.cwd ?? process.cwd(), env: opts.env ?? baseEnv(), input: opts.input, commands })
}

// 임시 저장소. 파일을 쓰고 git 을 부른다
export class Repo {
  readonly root: string
  constructor(prefix = "plan-repo-", init = false) {
    this.root = tempDir(prefix)
    if (init) this.initGit()
  }
  file(rel: string, text = ""): string {
    return write(join(this.root, rel), text)
  }
  git(...args: string[]): string {
    const done = gitCommand(args, { cwd: this.root, env: baseEnv(), input: "" })
    if (done.status !== 0) throw new Error(`git ${args.join(" ")} 실패: ${String(done.stderr ?? "")}`)
    return String(done.stdout ?? "")
  }
  initGit(): void {
    this.git("init", "--quiet", "-b", "main")
  }
  run(argv: string[], args: string[] = [], opts: { env?: NodeJS.ProcessEnv; input?: string; commands?: Record<string, Command> } = {}): Result {
    return run(argv, { cwd: this.root, args, ...opts })
  }
}

export type Entry = [rel: string, action: string]
export type Phase = { work?: string; command?: string; entries?: Entry[]; extra?: string; evidence?: string }

// 검사기가 요구하는 절을 갖춘 phase 본문. 사례가 보는 작업 항목, 검증 명령, 변경 파일만 바꾼다
export function phaseText(p: Phase = {}): string {
  const entries = p.entries ?? []
  const rows = entries.map(([rel, action]) => `| \`${rel}\` | ${action} |`).join("\n")
  return (
    `## 목표\n앱\n**범위 외**: 배포\n\n## 컨텍스트\n**근거 문서**: ${p.evidence ?? "`docs/flow.md`"}\n\n` +
    `## 작업 항목\n${p.work ?? "### 1. 작업"}\n\n## 검증\n\`\`\`bash\n${p.command ?? "pytest"}\n\`\`\`\n\n` +
    `## 변경 파일\n| 파일 | 변경 |\n| --- | --- |\n${rows}\n${p.extra ?? ""}`
  )
}

export function indexJson(name: string, count: number, extra: Record<string, unknown> = {}): string {
  const phases = Array.from({ length: count }, (_, i) => ({ number: i + 1, file: `phase-${String(i + 1).padStart(2, "0")}.md`, execution_profile: "standard" }))
  return JSON.stringify({ name, total_phases: count, phases, ...extra })
}

// 계획 폴더를 만든다. 반환은 폴더의 저장소 상대 경로다
export function writePlan(repo: Repo, name: string, phases: Phase[], opts: { tasksDir?: string; index?: Record<string, unknown> } = {}): string {
  const dir = `${opts.tasksDir ?? "tasks"}/${name}`
  phases.forEach((phase, i) => repo.file(`${dir}/phase-${String(i + 1).padStart(2, "0")}.md`, phaseText(phase)))
  repo.file(`${dir}/index.json`, indexJson(name, phases.length, opts.index))
  return dir
}

export type Verified = { code: number | null; violations: string[]; warnings: string[]; stdout: string; stderr: string; summary: string }

// verify_task 의 출력을 위반, 경고, 끝 줄로 나눈다
export function verify(repo: Repo, args: string[]): Verified {
  const r = repo.run(VERIFY, args)
  const lines = r.stdout.split("\n").filter((line) => line !== "")
  const summary = lines.find((line) => /^위반 \d+건, 경고 \d+건$/.test(line)) ?? ""
  const rest = lines.filter((line) => line !== summary)
  return {
    code: r.code,
    violations: rest.filter((line) => !line.startsWith("경고: ")),
    warnings: rest.filter((line) => line.startsWith("경고: ")).map((line) => line.slice("경고: ".length)),
    stdout: r.stdout,
    stderr: r.stderr,
    summary,
  }
}

export type Extra = Partial<Phase> & { files?: Record<string, string>; git?: boolean; text?: (phase: string) => string; args?: string[] }

// 한 phase 를 만들어 --audit 로 검사한다. 구현 전 파일 상태는 대조하지 않아 phase 본문의 규칙만 보인다.
// extra.files 는 저장소에 미리 둘 파일, extra.text 는 만든 phase 본문을 고치는 함수다
export function inspect(work: string, command: string, entries: Entry[], extra: Extra = {}): Verified {
  const repo = new Repo()
  repo.file("docs/flow.md")
  for (const [rel, text] of Object.entries(extra.files ?? {})) repo.file(rel, text)
  if (extra.git) repo.initGit()
  const plan = "plan1-x"
  const { files: _files, git: _git, text, args, ...phase } = extra
  const dir = writePlan(repo, plan, [{ work, command, entries, ...phase }])
  if (text) repo.file(`${dir}/phase-01.md`, text(phaseText({ work, command, entries, ...phase })))
  return verify(repo, [plan, "--audit", ...(args ?? [])])
}

export type Kind = "test" | "other" | "unknown"

// 검증 절의 명령 줄이 테스트 실행으로 읽히는지 본다. unknown 은 판정하지 못한 실행기다
export function kind(command: string, files: Record<string, string> = {}): Kind {
  const result = inspect("### 1. 문서", command, [["docs/a.md", "수정"]], { files })
  if (result.warnings.some((w) => w.includes("판정하지 못한"))) return "unknown"
  return result.violations.some((line) => line.includes("검증 절에 테스트 실행 명령이 없다")) ? "other" : "test"
}
