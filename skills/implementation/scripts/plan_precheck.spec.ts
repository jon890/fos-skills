// plan_precheck 가 읽지 못한 답과 보지 못한 변경을 진행 가능으로 내지 않는지 본다. 기본 판정은 ../tests/plan-precheck.spec.ts 에 있다.
// 프로세스를 띄우지 않는다. git 은 메모리 가짜가 받고, 가짜가 흉내 내지 않는 실제 git 의 기본 출력(이름 바꿈 묶기, 경로 따옴표)은 아래 realGit 이 더한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, describe, test } from "node:test"
import { type Command, type CommandCall, type CommandResult, runInProcess } from "../tests/inproc.ts"
import { MemoryGit } from "./kit/git-memory.ts"

const COMMAND = [process.execPath, join(import.meta.dirname, "plan_precheck.ts")]
const PENDING = "진행 가능. status=pending phase=1/1"

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

const quoted = (path: string) => (/^[ -~]*$/.test(path) ? path : `"${[...Buffer.from(path)].map((b) => (b < 0x80 ? String.fromCharCode(b) : `\\${b.toString(8)}`)).join("")}"`)

// 실제 git 은 --no-renames 가 없으면 지움과 더함을 이름 바꿈 하나로 묶고, core.quotePath 를 끄지 않으면 한글 경로를 따옴표로 감싼다
function realGit(memory: MemoryGit, args: string[], call: CommandCall): CommandResult {
  const run = (list: string[]) => {
    const done = memory.run(list, { cwd: call.cwd, env: call.env, input: call.input })
    return { status: done.code, stdout: done.stdout, stderr: done.stderr }
  }
  // 이름 바꿈의 [옛 경로, 새 경로]
  const renames = (...revs: string[]) => [...run(["diff", "--name-status", "-z", "-M", ...revs]).stdout.matchAll(/R100\0([^\0]+)\0([^\0]+)\0/g)].map((m) => [m[1], m[2]])
  const done = run(args)
  const show = args.includes("core.quotePath=false") ? (path: string) => path : quoted
  const paired = !args.includes("--no-renames")
  if (args.includes("diff") && args.includes("--name-only")) {
    const gone = paired ? renames(args.at(-1)!).map(([from]) => from) : []
    const names = done.stdout.split("\n").filter((path) => path && !gone.includes(path))
    return { ...done, stdout: names.map((path) => `${show(path)}\n`).join("") }
  }
  if (args.includes("log") && args.includes("--name-only")) {
    const blocks = done.stdout.split(/^commit /m).slice(1)
    const kept = blocks.map((block) => {
      const [sha, ...rest] = block.split("\n")
      const gone = paired ? renames(`${sha}^`, sha).map(([from]) => from) : []
      return { sha, names: rest.filter((path) => path && !gone.includes(path)) }
    })
    return { ...done, stdout: kept.map(({ sha, names }) => (names.length ? `commit ${sha}\n\n${names.map((path) => `${show(path)}\n`).join("")}` : "")).join("") }
  }
  return done
}

type GhAnswer = { stdout?: string; code?: number }

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plan-precheck-")))
  roots.push(root)
  const gh: { open: GhAnswer; merged: GhAnswer } = { open: { stdout: "[]\n" }, merged: { stdout: "[]\n" } }
  const ghCommand: Command = (args) => {
    const found = gh[args[args.indexOf("--state") + 1] as "open" | "merged"]
    return { status: found.code ?? 0, stdout: found.stdout ?? "" }
  }
  const memory = new MemoryGit()
  // 가짜가 흉내 내지 않는 답을 테스트가 직접 정한다. null 이면 realGit 이 받는다
  const hook: { git: (args: string[], call: CommandCall) => CommandResult | null } = { git: () => null }
  const gitCommand: Command = (args, call) => hook.git(args, call) ?? realGit(memory, args, call)
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  }
  const repo = join(root, "repo")
  const gitAt = (cwd: string, args: string[]) => {
    const done = memory.run(args, { cwd, env })
    assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const git = (...args: string[]) => gitAt(repo, args)
  gitAt(root, ["init", "-q", "--bare", "-b", "main", join(root, "origin.git")])
  mkdirSync(repo)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", join(root, "origin.git"))
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true })
    writeFileSync(join(repo, rel), text)
  }
  const index = (dir: string, extra: Record<string, unknown> = {}) => write(`${dir}/index.json`, JSON.stringify({ status: "pending", current_phase: 1, total_phases: 1, ...extra }))
  const commit = (message: string) => {
    git("add", "-A")
    git("commit", "-q", "-m", message)
  }
  write("src/app.ts", "export const app = 1\n")
  commit("initial")
  git("push", "-q", "origin", "main")
  const run = (...args: string[]) => runInProcess([...COMMAND, ...args], { env, commands: { git: gitCommand, gh: ghCommand } })
  // plan001 을 이 저장소에서 확인한다
  const check = (...args: string[]) => run("plan001", "--repo", repo, "--base", "main", ...args)
  // plan001-x 브랜치에 계획서를 올린 상태
  const planBranch = (dir = "tasks/plan001-x") => {
    git("checkout", "-q", "-b", "plan001-x")
    index(dir)
    commit("plan")
    git("push", "-q", "origin", "plan001-x")
  }
  return { root, repo, git, write, index, commit, run, check, planBranch, gh, hook }
}

describe("구현 변경", () => {
  test("코드를 docs 로 옮긴 커밋도 구현 변경이다", () => {
    const s = setup()
    s.planBranch()
    mkdirSync(join(s.repo, "docs"))
    s.git("mv", "src/app.ts", "docs/app.ts")
    s.commit("move")
    s.git("push", "-q", "origin", "plan001-x")
    const done = s.check()
    assert.deepEqual([done.code, done.stdout], [1, "plan001-x: 사용자 결정이 필요하다.\n  - 브랜치에 이미 구현 변경이 있다: src/app.ts\n"])
  })

  test("원격에 계획서만 있어도 아직 올리지 않은 로컬 구현 커밋을 본다", () => {
    const s = setup()
    s.planBranch()
    s.write("src/new.ts", "x\n")
    s.commit("impl")
    const done = s.check()
    assert.deepEqual([done.code, done.stdout], [1, "plan001-x: 사용자 결정이 필요하다.\n  - 브랜치에 이미 구현 변경이 있다: src/new.ts\n"])
    assert.equal(s.check("--branch", "plan001-x", "--resume").code, 0)
  })

  test("이름이 origin/main 인 로컬 브랜치를 기준으로 삼지 않는다", () => {
    const s = setup()
    s.planBranch()
    s.write("src/new.ts", "x\n")
    s.commit("impl")
    s.git("push", "-q", "origin", "plan001-x")
    s.git("branch", "origin/main")
    const done = s.check()
    assert.deepEqual([done.code, done.stdout], [1, "plan001-x: 사용자 결정이 필요하다.\n  - 브랜치에 이미 구현 변경이 있다: src/new.ts\n"])
  })

  test("로컬과 원격에 같은 구현 변경이 있으면 한 번만 적는다", () => {
    const s = setup()
    s.planBranch()
    s.write("src/new.ts", "x\n")
    s.commit("impl")
    s.git("push", "-q", "origin", "plan001-x")
    assert.deepEqual(JSON.parse(s.check("--json").stdout).branch.impl_files, ["src/new.ts"])
  })
})

describe("gh 의 답", () => {
  // CLICOLOR_FORCE=1 이면 gh 는 JSON 에 색을 넣는다
  for (const [name, stdout] of [
    ["비었으면", ""],
    ["색이 든 JSON 이면", "\x1b[1;37m[\x1b[m\n\x1b[1;37m]\x1b[m\n"],
    ["배열이 아니면", "null\n"],
  ]) {
    test(`열린 PR 의 답이 ${name} 2`, () => {
      const s = setup()
      s.planBranch()
      s.gh.open = { stdout }
      const done = s.check()
      assert.deepEqual([done.code, done.stdout, done.stderr], [2, "", "검사를 돌리지 못했다: gh pr list 의 결과가 올바른 JSON 이 아니다\n"])
    })

    test(`재개할 때 머지된 PR 의 답이 ${name} 2`, () => {
      const s = setup()
      s.planBranch()
      s.gh.merged = { stdout }
      const done = s.check("--branch", "plan001-x", "--resume")
      assert.deepEqual([done.code, done.stdout, done.stderr], [2, "", "검사를 돌리지 못했다: 재개할 브랜치의 PR 결과가 올바른 JSON 이 아니다\n"])
    })
  }
})

describe("index.json 의 내용", () => {
  for (const text of ["[]", '"pending"', "1", "null"]) {
    test(`로컬 index.json 이 객체가 아닌 ${text} 이면 2`, () => {
      const s = setup()
      s.planBranch()
      s.write("tasks/plan001-x/index.json", text)
      const done = s.check()
      assert.deepEqual([done.code, done.stdout], [2, ""])
      assert.match(done.stderr, /^검사를 돌리지 못했다: .*plan001-x\/index\.json 를 읽지 못했다: /)
    })
  }

  test("브랜치에만 있는 index.json 이 객체가 아니어도 2", () => {
    const s = setup()
    s.git("checkout", "-q", "-b", "plan001-x")
    s.write("tasks/plan001-x/index.json", "[]")
    s.commit("plan")
    s.git("push", "-q", "origin", "plan001-x")
    s.git("checkout", "-q", "main")
    const done = s.run("plan001-x", "--repo", s.repo, "--base", "main")
    assert.equal(done.code, 2, done.stdout)
    assert.match(done.stderr, /plan001-x 의 index\.json 을 읽지 못했다: /)
  })
})

describe("계획 폴더의 자리", () => {
  const implement = (s: ReturnType<typeof setup>) => {
    s.write("src/new.ts", "x\n")
    s.commit("impl")
    s.git("push", "-q", "origin", "plan001-x")
  }

  // check-ignore 가 무시한다고(종료 코드 0) 답하는 경로를 git 2.43 의 답대로 정한다. 가짜는 예외 규칙과 추적 여부를 읽지 않는다
  const folder = (path: string) => path === "tasks/"
  for (const [name, ignored] of [
    ["`tasks/*` 의 예외 규칙으로", folder],
    // 폴더 규칙이 파일에는 맞지 않아서, 파일에 / 를 붙여 물으면 무시한다고 답한다
    ["`tasks/**` 의 예외 규칙으로", (path: string) => folder(path) || path.endsWith("index.json/")],
    ["`tasks/` 를 무시하고 git add -f 로", (path: string, args: string[]) => path === "tasks" || folder(path) || args.includes("--no-index")],
  ] as [string, (path: string, args: string[]) => boolean][]) {
    test(`${name} 추적하는 계획서는 원격 브랜치를 본다`, () => {
      const s = setup()
      s.planBranch()
      implement(s)
      s.hook.git = (args) => (args[0] === "check-ignore" ? { status: ignored(args.at(-1)!.slice(s.repo.length + 1), args) ? 0 : 1 } : null)
      const done = s.check()
      assert.deepEqual([done.code, done.stdout], [1, "plan001-x: 사용자 결정이 필요하다.\n  - 브랜치에 이미 구현 변경이 있다: src/new.ts\n"])
    })
  }

  test("이름이 .. 으로 시작하는 저장소 안 폴더는 저장소 밖이 아니다", () => {
    const s = setup()
    s.planBranch("..plans/plan001-x")
    implement(s)
    const done = s.check("--tasks-dir", "..plans")
    assert.deepEqual([done.code, done.stdout], [1, "plan001-x: 사용자 결정이 필요하다.\n  - 브랜치에 이미 구현 변경이 있다: src/new.ts\n"])
  })

  test("./ 로 시작하는 --tasks-dir 와 --docs-dir 의 문서는 구현이 아니다", () => {
    const s = setup()
    s.planBranch()
    s.write("docs/schema.json", "{}\n")
    s.commit("docs")
    s.git("push", "-q", "origin", "plan001-x")
    const done = s.check("--tasks-dir", "./tasks", "--docs-dir", "./docs")
    assert.deepEqual([done.code, done.stdout], [0, `plan001-x: ${PENDING}\n`])
  })

  test("링크를 거친 절대 경로는 계획을 지워 폴더가 없어도 저장소 안이다", () => {
    const s = setup()
    s.index("tasks/plan001-x")
    s.commit("add")
    s.git("rm", "-r", "-q", "tasks/plan001-x")
    s.commit("delete")
    rmSync(join(s.repo, "tasks"), { recursive: true, force: true })
    const link = join(s.root, "link")
    symlinkSync(s.repo, link)
    const done = s.run("plan001", "--repo", link, "--base", "main", "--tasks-dir", join(link, "tasks"))
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stdout, /`plan001-x` 은 커밋 [0-9a-f]+ 에서 지운 계획서다/)
  })
})

describe("기준 브랜치에 머지됐는지", () => {
  test("git 이 브랜치 목록에 색을 넣어도 머지된 계획을 재개하지 않는다", () => {
    const s = setup()
    s.planBranch()
    s.git("push", "-q", "origin", "plan001-x:main")
    // color.ui=always 일 때 git 2.43 의 `branch --remotes` 출력이다
    s.hook.git = (args) => (args[0] === "branch" ? { status: 0, stdout: "  \x1b[31morigin/main\x1b[m\n" } : null)
    const done = s.check("--branch", "plan001-x", "--resume")
    assert.deepEqual([done.code, done.stdout], [1, "plan001-x: 사용자 결정이 필요하다.\n  - 이미 기준 브랜치에 머지된 계획은 재개하지 않는다\n"])
  })
})

describe("로컬에 없는 계획서", () => {
  test("이름이 한글인 지운 계획서를 이력에서 찾는다", () => {
    const s = setup()
    s.index("tasks/plan001-로그인")
    s.commit("add")
    s.git("rm", "-r", "-q", "tasks/plan001-로그인")
    s.commit("delete")
    const done = s.check()
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stdout, /^plan001-로그인: .*\n {2}- `plan001-로그인` 은 커밋 [0-9a-f]+ 에서 지운 계획서다/)
  })

  test("지운 커밋에서 비슷한 계획서를 더해도 지운 것으로 찾는다", () => {
    const s = setup()
    s.index("tasks/plan001-x")
    s.commit("add")
    s.git("rm", "-r", "-q", "tasks/plan001-x")
    s.index("tasks/plan002-y")
    s.commit("replace")
    const done = s.check()
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stdout, /`plan001-x` 은 커밋 [0-9a-f]+ 에서 지운 계획서다/)
  })

  test("병합 커밋으로 머지한 브랜치에서 지운 계획서를 찾는다", () => {
    const s = setup()
    s.git("checkout", "-q", "-b", "work")
    s.index("tasks/plan001-x")
    s.commit("add")
    s.git("rm", "-r", "-q", "tasks/plan001-x")
    s.commit("delete")
    s.git("checkout", "-q", "main")
    s.git("merge", "-q", "--no-ff", "-m", "merge", "work")
    s.git("branch", "-q", "-D", "work")
    // 병합 앞뒤로 계획서가 없으면 실제 git 은 --full-history 없이 합쳐진 쪽 이력을 따라가지 않는다
    s.hook.git = (args) => (args.includes("log") && !args.includes("--full-history") ? { status: 0, stdout: "" } : null)
    const done = s.check()
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stdout, /`plan001-x` 은 커밋 [0-9a-f]+ 에서 지운 계획서다/)
  })
})
