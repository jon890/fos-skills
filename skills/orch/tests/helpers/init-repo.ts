// orch init 테스트(init-propose.spec.ts, init-apply.spec.ts)의 임시 저장소와 대역 gh. 프로세스를 띄우지 않는다.
// 저장소는 git 메모리 가짜(modules/testkit/git-memory.ts)다. origin(github.com/o/r)과 origin/HEAD(main)를 갖지만 네트워크에 닿지 않는다.
// 작업 파일은 디스크에 쓰고 커밋은 메모리에 둔다. 가짜가 모르는 `ls-files` 는 이 도우미가 커밋한 파일 목록으로 답한다(테스트는 커밋을 더하지 않는다).
// gh 는 GH 환경 변수의 이름(fake-gh)을 실행기가 받아 답한다. 응답은 rules 로 정한다.
// 체크 이름의 JSON 배열이면 그 목록, plan 이면 요금제 제한 403, fail 이면 일반 실패다. 부른 인자는 log 파일에 한 줄씩 남긴다.
// orch init 은 이 프로세스에서 부른다(in-process.ts). 진입점이 띄우는 참고 파일 생성기도 이 프로세스에서 부른다(reference-inproc.ts).
// 그 밖의 자식 실행은 거절로 남고, 도우미가 spawned 가 비었는지 본다.
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as entry } from "../../bin/orch.ts"
import { main as init } from "../../scripts/init/orch-init.ts"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import { startScript } from "./entry-start.ts"
import { inProcess } from "./in-process.ts"
import { withInprocReference } from "./reference-inproc.ts"

export const SCRIPTS = fileURLToPath(new URL("../../scripts", import.meta.url))
export const TEMPLATE = fileURLToPath(new URL("../../templates/spec-common.md", import.meta.url))
const URL_ORIGIN = "https://github.com/o/r.git"
const GH = "fake-gh"

const made: string[] = []

export function cleanupRepos(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export type Repo = { dir: string; gh: string; log: string; tmp: string; git: MemoryGit; tracked: string[] }
export type Done = { status: number; stdout: string; stderr: string }

const answer = (code: number, stdout: string, stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

// files 는 저장소 상대경로에서 내용으로 가는 객체다. 모두 커밋해 Git 이 추적하게 한다
export function makeRepo(files: Record<string, string>, opts: { orch?: { config?: unknown; spec?: string } } = {}): Repo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-init-")))
  made.push(root)
  const dir = join(root, "repo")
  const seed = join(root, "seed")
  const tmp = join(root, "tmp")
  mkdirSync(dir)
  mkdirSync(seed)
  mkdirSync(tmp)
  const git = new MemoryGit()
  const must = (args: string[], cwd = root) => {
    const done = git.run(args, { cwd })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
  }
  // 씨앗 저장소에 커밋해 origin 에 올리고, 저장소는 origin 을 clone 해 origin/HEAD 가 main 을 가리키게 한다
  must(["init", "-q", "-b", "main", seed])
  const all = { "README.md": "# 저장소\n", ...files }
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(dirname(join(seed, file)), { recursive: true })
    writeFileSync(join(seed, file), text)
  }
  must(["add", "-A"], seed)
  must(["commit", "-q", "-m", "init"], seed)
  must(["init", "-q", "--bare", join(root, "origin.git")])
  git.route(URL_ORIGIN, join(root, "origin.git"))
  must(["remote", "add", "origin", URL_ORIGIN], seed)
  must(["push", "-q", "origin", "main"], seed)
  must(["clone", "-q", URL_ORIGIN, dir])
  if (opts.orch) {
    mkdirSync(join(dir, ".orch", "specs"), { recursive: true })
    writeFileSync(join(dir, ".git", "info", "exclude"), "/.orch/\n")
    if (opts.orch.config !== undefined) writeFileSync(join(dir, ".orch", "config.json"), `${JSON.stringify(opts.orch.config, null, 2)}\n`)
    if (opts.orch.spec !== undefined) writeFileSync(join(dir, ".orch", "specs", "spec-common.md"), opts.orch.spec)
  }
  return { dir, gh: GH, log: join(root, "gh.log"), tmp, git, tracked: Object.keys(all).sort() }
}

// git 은 메모리 가짜, gh 는 rules 로 답하는 대역이다
function runner(repo: Repo, rules: string) {
  return (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === GH) {
      appendFileSync(repo.log, `${argv.slice(1).join(" ")}\n`)
      if (rules === "plan") return answer(1, "", "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)")
      if (rules === "fail") return answer(1, "", "HTTP 401: Bad credentials")
      return answer(0, `${rules}\n`)
    }
    if (argv[0] !== "git") return refuse(argv, opts)
    const at = argv.indexOf("ls-files")
    if (at >= 0) {
      const args = argv.slice(at + 1)
      if (args.length === 1 && args[0] === "-z") return answer(0, repo.tracked.map((file) => `${file}\0`).join(""))
      const path = args.at(-1)
      if (args[0] === "--error-unmatch" && path) return answer(repo.tracked.includes(relative(repo.dir, resolve(repo.dir, path))) ? 0 : 1, "")
    }
    return repo.git.run(argv.slice(1), { cwd: opts.cwd })
  }
}

function env(repo: Repo): Record<string, string | undefined> {
  return {
    GH: repo.gh,
    ORCH_OUTPUT: "",
    ORCH_DIR: undefined,
    ORCH_CONTEXT: undefined,
    ORCH_ENTRY_HOP: undefined,
    ORCH_SCRIPTS_DIR: SCRIPTS,
    CLAUDE_CONFIG_DIR: join(repo.tmp, "no-profile"),
    SPEC_TEMPLATE: TEMPLATE,
  }
}

async function call(repo: Repo, action: () => Promise<number>, rules: string): Promise<Done> {
  const result = await withInprocReference(() => inProcess(action, { cwd: repo.dir, env: env(repo), runner: runner(repo, rules) }))
  assert.deepEqual(result.spawned, [], "자식 프로세스를 띄우지 않는다")
  return { status: result.code, stdout: result.stdout, stderr: result.stderr }
}

// 진입점(bin/orch.ts)을 거쳐 orch init 을 부른다. 진입점이 고른 스크립트의 main 을 이 프로세스에서 부른다
export function orchInit(repo: Repo, args: string[], rules = "[]"): Promise<Done> {
  return call(repo, () => entry(["init", ...args], startScript), rules)
}

// 스크립트의 main 을 바로 부른다. 진입점의 문맥 채우기와 참고 파일 확인을 건너뛴다
export function initScript(repo: Repo, args: string[], rules = "[]"): Promise<Done> {
  return call(repo, () => init(["--repo", repo.dir, ...args]), rules)
}

export function readMaybe(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

// 제안을 확인 파일 초안으로 받아 고친 뒤 파일로 쓴다
export async function draftWith(repo: Repo, rules: string, edit: (draft: Record<string, any>) => void): Promise<string> {
  const file = join(repo.tmp, `confirm-${Math.random().toString(36).slice(2)}.json`)
  const done = await initScript(repo, ["--out", file], rules)
  if (done.status !== 0) throw new Error(done.stderr)
  const draft = JSON.parse(readFileSync(file, "utf8"))
  edit(draft)
  writeFileSync(file, JSON.stringify(draft))
  return file
}

export function trackedChanges(repo: Repo): string {
  return repo.git.run(["status", "--porcelain"], { cwd: repo.dir }).stdout
}
