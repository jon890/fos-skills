// lib/git.ts 의 판단(주 checkout 찾기, --repo 검사, 기준 브랜치, merge-tree 충돌)을 git 메모리 가짜로 본다. git 을 띄우지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { after, before, describe, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { conflicts, defaultBase, mainCheckout, repoArgProblem } from "./git.ts"
import { withRun, type RunOptions, type RunResult } from "./proc.ts"

let tmp: string
let origin: string
let repo: string
let mem: MemoryGit
// 가짜가 받은 git 호출 수. 기억을 쓰면 늘지 않는다
let calls = 0

// 연결 워크트리의 .git 파일이 가리키는 gitdir 이 없으면 실제 git 은 저장소를 읽지 못한다. 메모리 가짜는 이 경우를 모르므로 여기서 답한다
function brokenGitdir(dir: string): string | null {
  for (let current = dir; ; current = dirname(current)) {
    const dotGit = join(current, ".git")
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) return null
      const gitdir = readFileSync(dotGit, "utf8")
        .replace(/^gitdir: /, "")
        .trim()
      return existsSync(gitdir) ? null : gitdir
    }
    if (dirname(current) === current) return null
  }
}

function runner(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] !== "git") throw new Error(`git 밖의 명령을 불렀다: ${argv.join(" ")}`)
  calls++
  const args = argv.slice(1)
  const at = args.indexOf("-C")
  const cwd = at >= 0 ? args[at + 1] : (opts.cwd ?? process.cwd())
  const broken = isAbsolute(cwd) && existsSync(cwd) ? brokenGitdir(realpathSync(cwd)) : null
  if (broken) return { code: 128, stdout: "", stderr: `fatal: not a git repository: ${broken}\n`, timedOut: false }
  return mem.run(args, { cwd: opts.cwd })
}

const inGit = <T>(fn: () => T): T => withRun(runner, fn)

function sh(cwd: string, ...args: string[]): string {
  const done = mem.run(["-C", cwd, ...args])
  assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stderr}`)
  return done.stdout.trim()
}

function commitFile(branch: string, file: string, body: string) {
  sh(repo, "checkout", "-q", "-b", branch, "trunk")
  writeFileSync(join(repo, file), body)
  sh(repo, "add", file)
  sh(repo, "commit", "-q", "-m", `${branch} ${file}`)
}

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-git-")))
  origin = join(tmp, "origin.git")
  repo = join(tmp, "repo")
  mem = new MemoryGit()
  // 기본 브랜치를 main 이 아닌 trunk 로 두어 defaultBase 가 main 을 가정하지 않고 origin/HEAD 를 읽는지 본다.
  sh(tmp, "init", "-q", "--bare", "-b", "trunk", origin)
  sh(tmp, "clone", "-q", origin, repo)
  writeFileSync(join(repo, "a.txt"), "line\n")
  sh(repo, "add", "a.txt")
  sh(repo, "commit", "-q", "-m", "init")
  sh(repo, "push", "-q", "-u", "origin", "trunk")
  sh(repo, "remote", "set-head", "origin", "trunk")
  commitFile("one", "a.txt", "one\n")
  commitFile("two", "a.txt", "two\n")
  commitFile("other", "b.txt", "b\n")
  sh(repo, "checkout", "-q", "trunk")
})

after(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe("defaultBase", () => {
  test("origin/HEAD 에서 origin/ 을 뗀 브랜치 이름을 낸다", () => {
    assert.equal(
      inGit(() => defaultBase(repo)),
      "trunk",
    )
  })

  test("origin/HEAD 가 없는 저장소는 null 이다", () => {
    const lone = join(tmp, "lone")
    sh(tmp, "init", "-q", "-b", "main", lone)
    assert.equal(
      inGit(() => defaultBase(lone)),
      null,
    )
  })
})

describe("repoArgProblem", () => {
  test("작업 트리와 그 하위 폴더는 받는다", () => {
    mkdirSync(join(repo, "sub"), { recursive: true })
    assert.equal(
      inGit(() => repoArgProblem(repo)),
      null,
    )
    assert.equal(
      inGit(() => repoArgProblem(join(repo, "sub"))),
      null,
    )
  })

  test("없는 경로가 owner/name 모양이면 로컬 경로라고 알린다", () => {
    const cwd = process.cwd()
    process.chdir(tmp)
    try {
      const got = inGit(() => repoArgProblem("jon890/fos-assistant"))
      assert.match(got ?? "", /디렉터리가 아니다: jon890\/fos-assistant/)
      assert.match(got ?? "", /--repo 는 로컬 경로다/)
    } finally {
      process.chdir(cwd)
    }
  })

  test("없는 절대 경로, 파일, git 밖 폴더, bare 저장소는 이유를 낸다. 경로 모양이면 owner/name 안내는 없다", () => {
    const plain = join(tmp, "plain")
    mkdirSync(plain, { recursive: true })
    const file = join(tmp, "file.txt")
    writeFileSync(file, "x\n")
    inGit(() => {
      assert.match(repoArgProblem(join(tmp, "missing")) ?? "", /디렉터리가 아니다/)
      assert.match(repoArgProblem(file) ?? "", /디렉터리가 아니다/)
      assert.match(repoArgProblem(plain) ?? "", /git 작업 트리가 아니다/)
      assert.match(repoArgProblem(origin) ?? "", /git 작업 트리가 아니다/)
      assert.doesNotMatch(repoArgProblem(join(tmp, "missing")) ?? "", /owner\/name/)
      assert.doesNotMatch(repoArgProblem("./missing/dir") ?? "", /owner\/name/)
    })
  })
})

describe("mainCheckout", () => {
  test("워크트리에서 부르면 주 checkout 이다", () => {
    const wt = join(tmp, "wt")
    sh(repo, "worktree", "add", "-q", "-b", "feat", wt, "trunk")
    assert.equal(
      inGit(() => mainCheckout(wt)),
      repo,
    )
    assert.equal(
      inGit(() => mainCheckout(repo)),
      repo,
    )
  })

  test("주 checkout 의 하위 폴더에서 불러도 주 checkout 이다", () => {
    const sub = join(repo, "sub")
    mkdirSync(sub, { recursive: true })
    assert.equal(
      inGit(() => mainCheckout(sub)),
      repo,
    )
  })

  test("bare 저장소는 그 폴더다", () => {
    assert.equal(
      inGit(() => mainCheckout(origin)),
      origin,
    )
  })

  test("git 밖 폴더는 그 폴더다", () => {
    const outside = join(tmp, "outside")
    mkdirSync(outside)
    assert.equal(
      inGit(() => mainCheckout(outside)),
      outside,
    )
  })

  // 아래는 같은 프로세스 안의 기억이 기억 없을 때와 같은 값을 내는지 본다(lib/git.ts 의 mainCheckout 위 주석).
  test("없는 경로로 받은 답은 그 자리에 워크트리가 생기면 다시 묻는다", () => {
    const later = join(tmp, "later-wt")
    assert.equal(
      inGit(() => mainCheckout(later)),
      later,
    )
    sh(repo, "worktree", "add", "-q", "-b", "later-wt", later, "trunk")
    assert.equal(
      inGit(() => mainCheckout(later)),
      repo,
    )
  })

  test("git 밖 하위 폴더로 받은 답은 조상에 저장소가 생기면 다시 묻는다", () => {
    const parent = join(tmp, "plain-parent")
    const sub = join(parent, "sub")
    mkdirSync(sub, { recursive: true })
    assert.equal(
      inGit(() => mainCheckout(sub)),
      sub,
    )
    sh(tmp, "init", "-q", parent)
    assert.equal(
      inGit(() => mainCheckout(sub)),
      parent,
    )
  })

  test("주 checkout 을 옮기면 워크트리에서 다시 물어 그 워크트리 폴더다", () => {
    const main = join(tmp, "moved-main")
    const wt = join(tmp, "moved-main-wt")
    sh(tmp, "init", "-q", "-b", "trunk", main)
    sh(main, "commit", "-q", "--allow-empty", "-m", "init")
    sh(main, "worktree", "add", "-q", "-b", "moved", wt)
    assert.equal(
      inGit(() => mainCheckout(wt)),
      main,
    )
    renameSync(main, join(tmp, "moved-main-renamed"))
    assert.equal(
      inGit(() => mainCheckout(wt)),
      wt,
    )
  })

  test("지운 워크트리를 다시 물으면 그 경로다", () => {
    const wt = join(tmp, "removed-wt")
    sh(repo, "worktree", "add", "-q", "-b", "removed-wt", wt, "trunk")
    assert.equal(
      inGit(() => mainCheckout(wt)),
      repo,
    )
    sh(repo, "worktree", "remove", "--force", wt)
    assert.equal(
      inGit(() => mainCheckout(wt)),
      wt,
    )
  })

  test("같은 폴더를 다시 물으면 git 을 부르지 않는다", () => {
    const wt = join(tmp, "memo-wt")
    sh(repo, "worktree", "add", "-q", "-b", "memo-wt", wt, "trunk")
    assert.equal(
      inGit(() => mainCheckout(wt)),
      repo,
    )
    const before = calls
    assert.equal(
      inGit(() => mainCheckout(wt)),
      repo,
    )
    assert.equal(calls, before)
  })
})

describe("conflicts", () => {
  test("다른 파일을 고친 두 브랜치는 충돌하지 않는다", () => {
    assert.deepEqual(
      inGit(() => conflicts(repo, "one", "other")),
      { ok: true, conflict: false, files: [] },
    )
  })

  test("같은 줄을 고친 두 브랜치는 conflict: true 와 파일 목록이다", () => {
    assert.deepEqual(
      inGit(() => conflicts(repo, "one", "two")),
      { ok: true, conflict: true, files: ["a.txt"] },
    )
  })

  test("없는 커밋을 주면 충돌이 아니라 ok: false 다", () => {
    const r = inGit(() => conflicts(repo, "no-such-branch", "one"))
    assert.equal(r.ok, false)
    assert.match(!r.ok ? r.error : "", /no-such-branch/)
  })

  test("merge-tree 가 트리 id 없이 1 로 끝나면 파일 없는 충돌이 아니라 ok: false 다", () => {
    // 실제 git 의 merge-tree 는 없는 커밋을 받아도 1 로 끝난다(git 2.50 실측). 종료 코드만 보면 파일 없는 충돌로 읽힌다
    const answer = (): RunResult => ({ code: 1, stdout: "", stderr: "merge-tree: no-such-branch - not something we can merge\n", timedOut: false })
    const r = withRun(answer, () => conflicts(repo, "no-such-branch", "one"))
    assert.equal(r.ok, false)
    assert.match(!r.ok ? r.error : "", /종료 코드 1.*no-such-branch/)
  })
})
