// docs-audit 명령을 자식 프로세스 없이 이 프로세스에서 부른다. 테스트가 node 와 git 을 띄우지 않게 하려는 것이다(사용자 결정 2026-12-14).
// 내보내는 스킬의 테스트라 Node 내장 모듈과 이 스킬의 scripts 만 쓴다.
//
// main 을 부르는 동안 text.ts 의 useIo 로 출력과 표준 입력을 모으고, 작업 폴더를 process.chdir 로 바꿨다가 되돌린다.
// 명령이 띄우는 자식은 두 가지만 받는다.
//   - git: 아래 fakeGit 이 디스크의 파일로 답한다. 받지 않는 꼴은 던진다.
//   - node <scripts 의 명령>: 그 명령의 main 을 같은 방식으로 부른다(run_static_check 가 static_check 를 부른다).

import { readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, join, relative, resolve, sep } from "node:path"
import { main as findingsMain } from "../scripts/findings.ts"
import { main as runStaticMain } from "../scripts/run_static_check.ts"
import { main as staticMain } from "../scripts/static_check.ts"
import { useIo } from "../scripts/text.ts"

export type Result = { code: number; stdout: string; stderr: string }
type Spawned = { status: number; stdout: string | Buffer; stderr: string }

// 가짜 저장소의 HEAD. 실제 git 의 커밋 id 와 꼴만 같다
export const HEAD = "0123456789abcdef0123456789abcdef01234567"

const MAINS: Record<string, (argv: string[]) => number> = {
  "findings.ts": findingsMain,
  "run_static_check.ts": runStaticMain,
  "static_check.ts": staticMain,
}

// 저장소 루트(git init 한 폴더). 이 목록에 없는 폴더는 git 저장소 밖이다
const repos = new Set<string>()

export function markRepo(root: string): void {
  repos.add(realpathSync(root))
}

function repoOf(cwd: string): string | undefined {
  const here = realpathSync(cwd)
  return [...repos].find((root) => here === root || here.startsWith(root + sep))
}

// 루트 .gitignore 의 줄. 이름 그대로와 `*` 만 읽는다
function ignored(root: string): (path: string) => boolean {
  let rules: RegExp[] = []
  try {
    rules = readFileSync(join(root, ".gitignore"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => new RegExp(`^${line.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`))
  } catch {
    // .gitignore 가 없다
  }
  return (path) => rules.some((rule) => rule.test(path) || rule.test(basename(path)))
}

// 저장소의 파일 경로(루트 기준, / 구분). .git 은 뺀다. git 처럼 바이트 순서로 늘어놓는다
function files(root: string): string[] {
  const out: string[] = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else out.push(relative(root, full).split(sep).join("/"))
    }
  }
  visit(root)
  return out.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
}

// 명령이 부르는 git 의 꼴만 받는다: rev-parse --show-toplevel, rev-parse HEAD, ls-files -co -z --exclude-standard -- <경로나 *.md>
export function fakeGit(args: string[], cwd: string): Spawned {
  const root = repoOf(cwd)
  if (!root) return { status: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n" }
  const line = args.join(" ")
  if (line === "rev-parse --show-toplevel") return { status: 0, stdout: `${root}\n`, stderr: "" }
  if (line === "rev-parse HEAD") return { status: 0, stdout: `${HEAD}\n`, stderr: "" }
  if (line.startsWith("ls-files -co -z --exclude-standard -- ") && args.length === 6) {
    const spec = args[5]
    const prefix = relative(root, resolve(cwd)).split(sep).join("/")
    const skip = ignored(root)
    const scope = spec === "*.md" ? null : spec.replace(/\/+$/, "")
    const listed = files(root)
      .filter((path) => !skip(path))
      .map((path) => (prefix ? (path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : null) : path))
      .filter((path): path is string => path !== null)
      .filter((path) => scope === null || path === scope || path.startsWith(`${scope}/`))
      .filter((path) => scope !== null || path.endsWith(".md"))
    return { status: 0, stdout: Buffer.from(listed.map((path) => `${path}\0`).join("")), stderr: "" }
  }
  throw new Error(`테스트가 정하지 않은 git 호출: git ${line}`)
}

// 명령 하나를 부른다. script 는 scripts 의 파일 이름이다
export function run(script: string, args: string[], opts: { cwd: string; input?: string }): Result {
  const main = MAINS[script]
  if (!main) throw new Error(`모르는 명령: ${script}`)
  const out = { 1: "", 2: "" }
  const spawn = (command: string, argv: string[], options?: { encoding?: string }): Spawned => {
    if (command === "git") {
      const done = fakeGit(argv, process.cwd())
      return options?.encoding && Buffer.isBuffer(done.stdout) ? { ...done, stdout: done.stdout.toString("utf8") } : done
    }
    if (command === process.execPath && MAINS[basename(argv[0] ?? "")]) {
      const done = run(basename(argv[0]), argv.slice(1), { cwd: process.cwd() })
      return { status: done.code, stdout: done.stdout, stderr: done.stderr }
    }
    throw new Error(`테스트가 정하지 않은 실행: ${command} ${argv.join(" ")}`)
  }
  const previous = useIo({ write: (fd, text) => void (out[fd] += text), stdin: () => Buffer.from(opts.input ?? ""), spawnSync: spawn as never })
  const savedCwd = process.cwd()
  process.chdir(opts.cwd)
  try {
    return { code: main(args), stdout: out[1], stderr: out[2] }
  } finally {
    process.chdir(savedCwd)
    useIo(previous)
  }
}
