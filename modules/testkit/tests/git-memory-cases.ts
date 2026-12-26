// 실제 git 과 git 메모리 가짜에 같은 명령을 나란히 돌려 견주는 시나리오. git.spec.ts 가 실제 git 을 띄우는 함수를 넘겨 부른다.
// 이 파일은 프로세스를 띄우지 않는다. 자식 프로세스를 띄워도 되는 테스트 파일은 정해져 있어(scripts/test-runner/no-process-allowlist.txt)
// 새 파일에 두지 않고 이미 실제 git 을 쓰는 git.spec.ts 에 맡긴다.
//
// 제품 코드가 부르는 명령 꼴의 기본 대조는 git-memory-contract.json 이 한다. 여기에는 #1642 가 실제와 다르다고 확인한 동작을 둔다.
// 지금 설치된 git 과 바로 견주므로 기대값을 적지 않는다. 가짜가 흉내 내지 않는 꼴은 refuse 로 오류(129)를 내는지 본다.
import assert from "node:assert/strict"
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expandArgs, normalizer } from "../../../scripts/test-runner/record-git-contract.ts"
import { MemoryGit } from "../git-memory.ts"
import { tempDir } from "../temp.ts"

type Done = { code: number; stdout: string; stderr: string }
export type RealGit = (args: string[], call: { cwd: string; env: Record<string, string>; input?: string }) => Done

// 두 git 이 저마다 쓰는 같은 모양의 폴더. 파일을 고치는 함수는 두 폴더를 함께 고친다
export class Pair {
  readonly fake = new MemoryGit()
  private readonly roots = { real: tempDir("git-pair-real-"), fake: tempDir("git-pair-fake-") }
  private readonly norms = { real: normalizer(this.roots.real), fake: normalizer(this.roots.fake) }
  private readonly real: RealGit
  // 커밋을 만들 때마다 1분씩 올린다. 같은 초의 커밋은 실제 git 도 나온 순서를 시각으로 정하지 못한다
  private clock = 1_700_000_000

  constructor(real: RealGit) {
    this.real = real
  }

  private run(cwd: string, args: string[], input?: string): { real: Done; fake: Done } {
    if (args.some((a) => a === "commit" || a === "merge" || a === "commit-tree")) this.clock += 60
    const env = { GIT_COMMITTER_DATE: `${this.clock} +0000`, GIT_AUTHOR_DATE: `${this.clock} +0000` }
    const pick = (side: "real" | "fake", done: Done) => ({ code: done.code, stdout: this.norms[side](done.stdout), stderr: this.norms[side](done.stderr) })
    const at = (side: "real" | "fake") => ({ cwd: join(this.roots[side], cwd), env, input })
    return {
      real: pick("real", this.real(expandArgs(args, this.roots.real), at("real"))),
      fake: pick("fake", this.fake.run(expandArgs(args, this.roots.fake), at("fake"))),
    }
  }

  // 종료 코드와 표준 출력이 같다
  git(cwd: string, ...args: string[]): Done {
    return this.compare(cwd, args, false)
  }

  // 표준 오류까지 같다. 안내(hint:) 문장은 git 버전마다 달라 보지 않는다
  gitErr(cwd: string, ...args: string[]): Done {
    return this.compare(cwd, args, true)
  }

  gitIn(cwd: string, input: string, ...args: string[]): Done {
    return this.compare(cwd, args, false, input)
  }

  // 종료 코드만 같다. 충돌한 트리 id 처럼 가짜의 값이 다른 출력에 쓴다
  codes(cwd: string, ...args: string[]): number {
    const { real, fake } = this.run(cwd, args)
    assert.equal(fake.code, real.code, `git ${args.join(" ")} (${cwd})`)
    return real.code
  }

  private compare(cwd: string, args: string[], stderr: boolean, input?: string): Done {
    const { real, fake } = this.run(cwd, args, input)
    const seen = (done: Done) => (stderr ? { ...done, stderr: done.stderr.replace(/^hint:.*\n/gm, "") } : { code: done.code, stdout: done.stdout })
    assert.deepEqual(seen(fake), seen(real), `git ${args.join(" ")} (${cwd}) 실제 stderr: ${real.stderr} 가짜 stderr: ${fake.stderr}`)
    return real
  }

  // 가짜가 흉내 내지 않는 꼴은 지원하지 않는다는 오류로 끝난다. 실제 git 은 돌리지 않아 두 저장소가 어긋날 수 있으니 시나리오 끝에 둔다
  refuse(cwd: string, ...args: string[]): void {
    const done = this.fake.run(expandArgs(args, this.roots.fake), { cwd: join(this.roots.fake, cwd) })
    assert.equal(done.code, 129, `git ${args.join(" ")}: ${done.stdout}${done.stderr}`)
    assert.match(done.stderr, /git-memory: 지원하지 않는다/)
  }

  private both(edit: (root: string) => void): void {
    for (const root of Object.values(this.roots)) edit(root)
  }

  write(path: string, text: string): void {
    this.both((root) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    })
  }

  writeAll(dir: string, files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) this.write(`${dir}/${path}`, text)
  }

  link(path: string, target: string): void {
    this.both((root) => symlinkSync(target, join(root, path)))
  }

  chmod(path: string, mode: number): void {
    this.both((root) => chmodSync(join(root, path), mode))
  }

  move(from: string, to: string): void {
    this.both((root) => {
      mkdirSync(dirname(join(root, to)), { recursive: true })
      renameSync(join(root, from), join(root, to))
    })
  }

  // 파일과 심볼릭 링크 하나를 지운다
  unlink(path: string): void {
    this.both((root) => unlinkSync(join(root, path)))
  }

  removeDir(path: string): void {
    this.both((root) => rmSync(join(root, path), { recursive: true }))
  }

  // 작업 폴더에 남은 파일의 내용, 실행 권한, 링크 대상이 같다
  sameFiles(dir: string): void {
    const list = (root: string) => {
      const out: Record<string, string> = {}
      const walk = (at: string, rel: string) => {
        for (const name of readdirSync(at).sort()) {
          if (name === ".git") continue
          const full = join(at, name)
          const stat = lstatSync(full)
          if (stat.isDirectory()) walk(full, `${rel}${name}/`)
          else out[`${rel}${name}`] = stat.isSymbolicLink() ? `link ${readlinkSync(full)}` : `${stat.mode & 0o100 ? "x" : "-"} ${readFileSync(full, "utf8")}`
        }
      }
      walk(join(root, dir), "")
      return out
    }
    assert.deepEqual(list(this.roots.fake), list(this.roots.real), `${dir} 의 작업 파일`)
  }

  // 색인, 작업 파일, HEAD 가 같다. 명령 하나가 저장소를 어떻게 바꿨는지 한 번에 본다
  sameState(dir: string): void {
    this.git(dir, "status", "--porcelain", "--untracked-files=all")
    this.git(dir, "ls-files")
    this.git(dir, "log", "--format=%H %P %s")
    this.git(dir, "rev-parse", "--abbrev-ref", "HEAD")
    this.sameFiles(dir)
  }

  // 파일이 든 커밋 하나로 시작하는 저장소
  repo(dir: string, files: Record<string, string>): void {
    this.git(".", "init", "-q", "-b", "main", dir)
    this.writeAll(dir, files)
    this.commit(dir, "init")
  }

  commit(dir: string, message: string): void {
    this.git(dir, "add", "-A")
    this.git(dir, "commit", "-q", "--allow-empty", "-m", message)
  }
}

export const lines = (...rows: Array<string | number>): string => rows.map((row) => `${row}\n`).join("")
const LONG = lines("한 줄", "두 줄", "세 줄", "네 줄", "다섯 줄", "여섯 줄", "일곱 줄", "여덟 줄")

export type Case = { name: string; run: (p: Pair) => void }

// 무시 규칙 하나하나. [.gitignore, 추적하지 않는 파일]. 무엇이 남는지는 실제 git 이 정한다
const IGNORE_RULES: Array<[string, string[]]> = [
  ["*.log\n!keep.log\n", ["a.log", "keep.log", "sub/keep.log", "sub/b.log"]],
  ["!keep.log\n*.log\n", ["keep.log"]],
  ["build/\n!build/keep\n", ["build/keep", "build/x"]],
  ["build/*\n!build/keep\n", ["build/keep", "build/x", "sub/build/x"]],
  ["/build\n", ["build/x", "sub/build/x"]],
  ["/build/\n", ["build", "sub/build/x"]],
  ["out/bin\n", ["out/bin/x", "sub/out/bin/x"]],
  ["**/cache\n", ["cache/x", "a/cache/x", "a/b/cache", "a/caches"]],
  ["logs/**\n", ["logs/a", "logs/b/c", "x/logs/a"]],
  ["a/**/z\n", ["a/z", "a/b/z", "a/b/c/z", "a/bz", "q/a/z"]],
  ["foo**bar\n", ["foobar", "foo/bar", "fooxbar", "x/fooxbar"]],
  ["file?.txt\n", ["file1.txt", "file12.txt", "sub/file2.txt", "file.txt"]],
  ["[ab].txt\n[!0-9].md\n[^x]y\n", ["a.txt", "b.txt", "c.txt", "1.md", "z.md", "xy", "ay"]],
  ["[a-c]x\n[[:digit:]]y\n[]-]z\n[\n", ["ax", "bx", "dx", "1y", "ay", "]z", "-z", "["]],
  ["sp ace\ntrail  \nkept\\ \n", ["sp ace", "trail", "kept ", "kept"]],
  ["\\#hash\n\\!bang\n#note\n\n", ["#hash", "!bang", "#note", "note"]],
  ["\\*.x\na.b\n(c)+\n", ["*.x", "q.x", "a.b", "aXb", "(c)+", "cc"]],
  ["한글?.txt\n한*\n", ["한글1.txt", "국.txt", "한"]],
  ["글?\n글???\n", ["글1", "글자"]],
  ["crlf.txt\r\n", ["crlf.txt", "other.txt"]],
  ["last", ["last", "sub/last"]],
  ["*\n!.gitignore\n!*/\n!*.md\n", ["a.md", "a.txt", "d/b.md", "d/b.txt"]],
  ["doc/*.txt\n", ["doc/a.txt", "doc/sub/a.txt", "x/doc/a.txt"]],
  ["/*\n!/src\n/src/*\n!/src/keep\n", ["x", "src/drop", "src/keep/a"]],
  ["d*/\n", ["dir/x", "dfile", "sub/data/y"]],
]

export const CASES: Case[] = [
  {
    name: ".gitignore 의 부정, 앞 빗금, **, ?, 글자 묶음을 실제 git 처럼 읽는다",
    run: (p) => {
      // 규칙마다 저장소를 만들지 않고 폴더를 나눈다. .gitignore 의 앞 빗금은 그 폴더가 기준이다
      p.git(".", "init", "-q", "-b", "main", "r")
      const all: string[] = []
      for (const [i, [rules, files]] of IGNORE_RULES.entries()) {
        p.write(`r/${i}/.gitignore`, rules)
        for (const file of files) p.write(`r/${i}/${file}`, "x\n")
        all.push(...files.map((file) => `${i}/${file}`))
      }
      p.git("r", "ls-files", "--others", "--exclude-standard", "-z")
      p.git("r", "status", "--porcelain")
      p.git("r", "status", "--porcelain", "--untracked-files=all")
      p.gitIn("r", all.map((file) => `${file}\0`).join(""), "check-ignore", "-z", "--stdin")
      // 최상위 규칙이 하위 폴더째 무시하면 그 안의 .gitignore 는 되살리지 못한다
      p.write("r/.gitignore", "/1/\n!/1\n2/*\n")
      p.gitIn("r", all.map((file) => `${file}\0`).join(""), "check-ignore", "-z", "--stdin")
    },
  },
  {
    name: "하위 폴더의 .gitignore 와 info/exclude, core.excludesFile 의 앞뒤를 지킨다",
    run: (p) => {
      p.git(".", "init", "-q", "-b", "main", "a")
      p.writeAll("a", { ".gitignore": "*.log\n/top\n", "sub/.gitignore": "!keep.log\n/local\ndeep/x\n", "gone/.gitignore": "!*\n" })
      p.write("a/.git/info/exclude", "sub/secret\n*.tmp\n!sub/keep.tmp\n")
      p.write("excludes", "*.global\n*.tmp\n")
      for (const file of ["a.log", "top", "sub/top", "sub/keep.log", "sub/b.log", "sub/local", "sub/in/local", "sub/deep/x", "sub/in/deep/x", "sub/secret", "b.tmp", "sub/keep.tmp", "c.global"])
        p.write(`a/${file}`, "x\n")
      p.git("a", "ls-files", "--others", "--exclude-standard")
      p.git("a", "config", "core.excludesFile", "<root>/excludes")
      p.git("a", "ls-files", "--others", "--exclude-standard")
      p.git("a/sub", "ls-files", "--others", "--exclude-standard")
      for (const file of ["a.log", "sub/keep.log", "sub/b.log", "sub/deep/x", "sub/secret", "b.tmp", "sub/keep.tmp", "c.global"]) p.git("a", "check-ignore", "-v", file)
      p.git("a/sub", "check-ignore", "-v", "b.log")
      p.git("a", "add", "-A")
      p.git("a", "ls-files")
    },
  },
  {
    name: "폴더와 색인에 있는 파일을 check-ignore 로 물은 답이 같다",
    run: (p) => {
      p.git(".", "init", "-q", "-b", "main", "a")
      p.writeAll("a", { "tracked.log": "x\n", "d/tracked.log": "x\n", "build/x": "x\n", "keep/x": "x\n" })
      p.git("a", "add", "tracked.log", "d/tracked.log")
      p.write("a/.gitignore", "*.log\nbuild/\nd/\n!keep\nnone/\n")
      for (const path of ["tracked.log", "d/tracked.log", "d", "d/", "d/other.log", "build", "build/", "build/x", "keep", "none", "none/", "none/x", "new.log"]) {
        p.git("a", "check-ignore", "-q", path)
        p.git("a", "check-ignore", "-q", "--no-index", path)
        p.git("a", "check-ignore", "-v", path)
      }
    },
  },
  {
    name: "무시 규칙에 맞는 추적 파일을 지운 것으로 보지 않는다",
    run: (p) => {
      p.repo("a", { "keep.log": "1\n", "build/out.txt": "1\n", "a.txt": "a\n" })
      p.write("a/.gitignore", "*.log\nbuild/\n")
      p.write("a/new.log", "x\n")
      p.write("a/build/new.txt", "x\n")
      p.git("a", "status", "--porcelain")
      p.git("a", "ls-files", "--cached", "--others", "--exclude-standard")
      p.git("a", "add", "-A")
      p.git("a", "ls-files")
      p.write("a/keep.log", "2\n")
      p.write("a/build/out.txt", "2\n")
      p.git("a", "status", "--porcelain")
      p.git("a", "add", ".")
      p.git("a", "status", "--porcelain")
      p.git("a", "commit", "-q", "-m", "edit")
      p.git("a", "ls-tree", "-r", "--name-only", "HEAD")
      p.write("a/keep.log", "3\n")
      p.git("a", "add", "keep.log")
      p.git("a", "status", "--porcelain")
    },
  },
  {
    name: "무시한 경로를 add 로 적으면 실제 git 처럼 거절하고 -f 는 넣는다",
    run: (p) => {
      p.git(".", "init", "-q", "-b", "main", "a")
      p.writeAll("a", { ".gitignore": "*.log\nbuild/\n", "x.log": "x\n", "build/deep/y": "y\n", "ok.txt": "ok\n", "sub/z.log": "z\n", "sub/ok": "ok\n" })
      p.git("a", "add", "x.log")
      p.git("a", "add", "build")
      p.git("a", "add", "ok.txt", "x.log")
      p.git("a", "ls-files")
      p.git("a", "add", "sub")
      p.git("a", "ls-files")
      p.git("a", "add", "-f", "build", "sub")
      p.git("a", "ls-files")
      p.git("a", "add", "none")
    },
  },
  {
    name: "연결된 워크트리의 --git-path 는 그 워크트리의 git 폴더를 낸다",
    run: (p) => {
      p.repo("a", { "sub/a.txt": "a\n" })
      p.git("a", "worktree", "add", "-q", "-b", "side", "<root>/wt")
      for (const path of [
        "index",
        "HEAD",
        "rebase-merge/head-name",
        "review.json",
        "info/exclude",
        "info/sparse-checkout",
        "hooks",
        "hooks/pre-commit",
        "logs/HEAD",
        "logs/refs/heads/main",
        "refs/heads/main",
        "refs/bisect/x",
        "objects/aa",
        "config",
        "config.worktree",
        "packed-refs",
        "shallow",
      ]) {
        p.git("a/sub", "rev-parse", "--git-path", path)
        p.git("wt/sub", "rev-parse", "--path-format=absolute", "--git-path", path)
      }
      for (const cwd of ["a", "wt"]) p.git(cwd, "rev-parse", "--git-path", "index")
      // 폴더 이름이 같은 워크트리는 번호를 붙여 나눈다
      p.git("a", "worktree", "add", "-q", "-b", "twin", "<root>/deep/wt")
      for (const cwd of ["wt", "deep/wt"]) p.git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index")
      p.git("deep/wt", "rev-parse", "--git-dir")
      p.git("a", "worktree", "add", "-q", "--detach", "<root>/another/.x y")
      p.git("another/.x y", "rev-parse", "--git-dir")
      p.git("a", "worktree", "list", "--porcelain")
      p.removeDir("deep/wt")
      p.gitErr("a", "worktree", "prune", "-v")
      p.git("a", "worktree", "remove", "<root>/another/.x y")
      p.git("wt", "rev-parse", "--git-dir")
      p.git("a", "config", "core.hooksPath", "<root>/hooks")
      for (const cwd of ["a", "wt"]) p.git(cwd, "rev-parse", "--git-path", "hooks/pre-commit")
      for (const cwd of ["a", "a/sub", "wt", "wt/sub"]) {
        p.git(cwd, "rev-parse", "--git-dir")
        p.git(cwd, "rev-parse", "--git-common-dir")
        p.git(cwd, "rev-parse", "--path-format=absolute", "--git-dir")
      }
    },
  },
  {
    name: "origin/HEAD 와 origin 을 원격의 기본 브랜치로 푼다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n" })
      p.git("a", "branch", "dev")
      p.git(".", "clone", "-q", "<root>/a", "b")
      p.write("b/b.txt", "b\n")
      p.commit("b", "work")
      for (const rev of ["origin/HEAD", "origin", "refs/remotes/origin/HEAD", "remotes/origin/HEAD", "origin/HEAD^{commit}", "origin/HEAD~0", "origin/none", "refs/remotes/origin/none"]) {
        p.git("b", "rev-parse", "--verify", "--quiet", rev)
        p.git("b", "rev-parse", "--verify", rev)
      }
      p.git("b", "rev-parse", "--abbrev-ref", "origin/HEAD")
      p.git("b", "rev-parse", "origin/HEAD")
      p.git("b", "log", "--format=%s", "origin/HEAD..HEAD")
      p.git("b", "rev-list", "--count", "origin/HEAD..HEAD")
      p.git("b", "merge-base", "origin/HEAD", "HEAD")
      p.git("b", "merge-base", "--is-ancestor", "origin/HEAD", "HEAD")
      p.git("b", "show", "origin/HEAD:a.txt")
      p.git("b", "cat-file", "-e", "origin/HEAD:b.txt")
      p.git("b", "diff", "--name-only", "origin/HEAD...HEAD")
      p.git("b", "show-ref", "--verify", "--quiet", "refs/remotes/origin/HEAD")
      p.git("b", "worktree", "add", "-q", "--no-track", "-b", "next", "<root>/wt", "origin/HEAD")
      p.git("wt", "log", "--format=%s")
      p.git("b", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone")
      p.git("b", "rev-parse", "--verify", "--quiet", "origin/HEAD")
    },
  },
  {
    name: "reset --hard 는 추적하지 않는 파일을 남긴다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n", "b.txt": "b\n", ".gitignore": "*.log\n" })
      p.write("a/c.txt", "c\n")
      p.write("a/a.txt", "a2\n")
      p.commit("a", "two")
      p.write("a/a.txt", "고침\n")
      p.write("a/staged.txt", "s\n")
      p.git("a", "add", "staged.txt")
      p.writeAll("a", { "new.txt": "n\n", "dir/new.txt": "n\n", "x.log": "l\n" })
      p.unlink("a/b.txt")
      p.git("a", "reset", "-q", "--hard")
      p.sameState("a")
      p.git("a", "reset", "-q", "--hard", "HEAD~1")
      p.sameState("a")
      p.write("a/c.txt", "추적하지 않음\n")
      p.git("a", "reset", "-q", "--hard", "HEAD")
      p.sameState("a")
    },
  },
  {
    name: "고친 내용을 덮어쓰는 checkout 을 거절하고 겹치지 않는 변경은 들고 간다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "g\n", ".gitignore": "*.log\n" })
      p.git("a", "checkout", "-q", "-b", "other")
      p.writeAll("a", { "a.txt": "other\n", "new.txt": "other\n", "dir/new.txt": "other\n", "x.log": "other\n" })
      p.unlink("a/gone.txt")
      p.git("a", "add", "-A")
      p.git("a", "add", "-f", "x.log")
      p.git("a", "commit", "-q", "-m", "other")
      p.git("a", "checkout", "-q", "main")
      p.sameState("a")
      // 고친 파일
      p.write("a/a.txt", "고침\n")
      p.gitErr("a", "checkout", "-q", "other")
      p.gitErr("a", "checkout", "-q", "--detach", "other")
      p.sameState("a")
      // 스테이징한 파일
      p.git("a", "add", "a.txt")
      p.gitErr("a", "checkout", "-q", "other")
      p.sameState("a")
      p.git("a", "reset", "-q", "--hard")
      // 지울 파일을 고쳤다
      p.write("a/gone.txt", "고침\n")
      p.gitErr("a", "checkout", "-q", "other")
      p.git("a", "checkout", "-q", "--", "gone.txt")
      // 추적하지 않는 파일
      p.write("a/new.txt", "내 것\n")
      p.write("a/dir/new.txt", "내 것\n")
      p.gitErr("a", "checkout", "-q", "other")
      p.write("a/a.txt", "고침\n")
      p.gitErr("a", "checkout", "-q", "other")
      p.sameState("a")
      p.git("a", "reset", "-q", "--hard")
      p.unlink("a/new.txt")
      p.unlink("a/dir/new.txt")
      // 폴더 자리에 추적하지 않는 파일
      p.removeDir("a/dir")
      p.write("a/dir", "파일\n")
      p.gitErr("a", "checkout", "-q", "other")
      p.unlink("a/dir")
      // 무시한 파일은 덮어쓴다
      p.write("a/x.log", "내 것\n")
      // 겹치지 않는 변경, 지운 파일, 스테이징한 새 파일은 그대로 들고 간다
      p.write("a/b.txt", "들고 간다\n")
      p.write("a/mine.txt", "새 파일\n")
      p.git("a", "add", "mine.txt")
      p.unlink("a/a.txt")
      p.git("a", "checkout", "-q", "other")
      p.sameState("a")
      p.git("a", "checkout", "-q", "main")
      p.sameState("a")
      p.git("a", "checkout", "-q", "-b", "fresh")
      p.sameState("a")
      p.gitErr("a", "checkout", "-q", "--", "none.txt")
      p.git("a", "checkout", "-q", "--", ".")
      p.sameState("a")
    },
  },
  {
    name: "이미 같은 내용으로 스테이징한 파일은 checkout 을 막지 않는다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n", "b.txt": "b\n" })
      p.git("a", "checkout", "-q", "-b", "other")
      p.write("a/a.txt", "other\n")
      p.write("a/new.txt", "new\n")
      p.commit("a", "other")
      p.git("a", "checkout", "-q", "main")
      p.write("a/a.txt", "other\n")
      p.write("a/new.txt", "new\n")
      p.git("a", "add", "-A")
      p.git("a", "checkout", "-q", "other")
      p.sameState("a")
      p.git("a", "checkout", "-q", "main")
      p.git("a", "rm", "-q", "b.txt")
      p.git("a", "checkout", "-q", "other")
      p.sameState("a")
    },
  },
  {
    name: "고친 내용을 덮어쓰는 merge 를 거절한다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" })
      p.git("a", "checkout", "-q", "-b", "other")
      p.write("a/a.txt", "other\n")
      p.write("a/new.txt", "other\n")
      p.commit("a", "other")
      p.git("a", "checkout", "-q", "main")
      // 빨리 감기
      p.write("a/a.txt", "고침\n")
      p.gitErr("a", "merge", "-q", "other")
      p.gitErr("a", "merge", "-q", "--ff-only", "other")
      p.git("a", "add", "a.txt")
      p.gitErr("a", "merge", "-q", "other")
      p.git("a", "reset", "-q", "--hard")
      p.write("a/new.txt", "내 것\n")
      p.gitErr("a", "merge", "-q", "other")
      // 병합 커밋
      p.gitErr("a", "merge", "-q", "--no-ff", "-m", "m", "other")
      p.unlink("a/new.txt")
      p.write("a/a.txt", "고침\n")
      p.gitErr("a", "merge", "-q", "--no-ff", "-m", "m", "other")
      p.sameState("a")
      p.git("a", "checkout", "-q", "--", ".")
      p.write("a/b.txt", "스테이징\n")
      p.git("a", "add", "b.txt")
      p.gitErr("a", "merge", "-q", "--no-ff", "-m", "m", "other")
      p.sameState("a")
      p.git("a", "reset", "-q")
      // 겹치지 않는 변경은 남긴다
      p.git("a", "merge", "-q", "--no-ff", "-m", "m", "other")
      p.sameState("a")
      p.gitErr("a", "merge", "-q", "other")
      p.write("a/c.txt", "들고 간다\n")
      p.git("a", "checkout", "-q", "-b", "ahead", "other")
      p.write("a/z.txt", "z\n")
      p.git("a", "add", "z.txt")
      p.git("a", "commit", "-q", "-m", "ahead")
      p.git("a", "checkout", "-q", "other")
      p.git("a", "merge", "-q", "--ff-only", "ahead")
      p.sameState("a")
    },
  },
  {
    name: "고친 내용을 덮어쓰는 pull 을 거절한다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n", "b.txt": "b\n" })
      p.git(".", "clone", "-q", "<root>/a", "b")
      p.write("a/a.txt", "a2\n")
      p.commit("a", "two")
      p.write("b/a.txt", "고침\n")
      p.git("b", "pull", "-q", "origin", "main")
      p.sameState("b")
      p.git("b", "checkout", "-q", "--", ".")
      p.write("b/b.txt", "들고 간다\n")
      p.git("b", "pull", "-q", "origin", "main")
      p.sameState("b")
    },
  },
  {
    name: "이력이 다른 브랜치의 병합을 거절한다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n" })
      p.repo("b", { "b.txt": "b\n" })
      p.git("a", "fetch", "-q", "<root>/b", "main")
      p.gitErr("a", "merge", "-q", "FETCH_HEAD")
      p.gitErr("a", "merge", "-q", "--no-ff", "-m", "m", "FETCH_HEAD")
      p.gitErr("a", "merge", "-q", "--ff-only", "FETCH_HEAD")
      p.git("a", "merge-base", "HEAD", "FETCH_HEAD")
      p.git("a", "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", "FETCH_HEAD")
      p.sameState("a")
    },
  },
  {
    name: "양쪽이 바꾼 파일을 합치는 merge 는 같은 결과거나 오류다",
    run: (p) => {
      p.repo("a", { "a.txt": lines(1, 2, 3, 4, 5, 6, 7, 8), "b.txt": "b\n", "move.txt": LONG })
      p.git("a", "checkout", "-q", "-b", "other")
      p.write("a/a.txt", lines(1, 2, 3, 4, 5, 6, 7, "여덟"))
      p.move("a/move.txt", "a/moved.txt")
      p.commit("a", "other")
      p.git("a", "checkout", "-q", "main")
      p.write("a/b.txt", "main\n")
      p.write("a/move.txt", LONG.replace("한 줄", "고친 줄"))
      p.commit("a", "main")
      p.git("a", "merge", "-q", "-m", "m", "other")
      p.sameState("a")
      p.git("a", "checkout", "-q", "-b", "left", "main")
      p.write("a/b.txt", "left\n")
      p.commit("a", "left")
      p.git("a", "checkout", "-q", "main")
      p.write("a/b.txt", "right\n")
      p.commit("a", "right")
      p.refuse("a", "merge", "-q", "left")
    },
  },
  {
    name: "status 의 이름 변경, 순서, 따옴표가 같다",
    run: (p) => {
      p.repo("a", {
        "old.txt": LONG,
        "edit.txt": LONG.replaceAll("줄", "행"),
        "한글.txt": "k\n",
        "sp ace.txt": "s\n",
        'q"u.txt': "q\n",
        "z.txt": "z\n",
        "Z.txt": "Z\n",
        "dir/a": "a\n",
        "dir.txt": "d\n",
        "back\\slash": "b\n",
      })
      p.move("a/old.txt", "a/new name.txt")
      p.move("a/edit.txt", "a/sub/edit.txt")
      p.write("a/sub/edit.txt", LONG.replaceAll("줄", "행").replace("여덟", "끝"))
      p.git("a", "add", "-A")
      p.writeAll("a", { "한글.txt": "k2\n", "sp ace.txt": "s2\n", 'q"u.txt': "q2\n", "z.txt": "z2\n", "Z.txt": "Z2\n", "dir/a": "a2\n", "dir.txt": "d2\n", "back\\slash": "b2\n" })
      p.writeAll("a", { "A new.txt": "n\n", "aa.txt": "n\n", "한글 새.txt": "n\n", "뉴/x": "n\n", "sub dir/x": "n\n", "tab\tname": "n\n", "new name.txt": "바꿈\n" })
      for (const args of [["--porcelain"], ["--porcelain", "--untracked-files=all"], ["--porcelain", "-z"], ["--porcelain", "-z", "--untracked-files=all"]]) p.git("a", "status", ...args)
      p.git("a", "-c", "core.quotePath=false", "status", "--porcelain")
      p.git("a", "-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard")
      p.git("a", "ls-files", "--cached", "--others", "--exclude-standard")
      p.git("a", "add", "-A")
      p.git("a", "status", "--porcelain")
      p.git("a", "diff", "--cached", "--name-status")
      p.git("a", "config", "core.quotePath", "false")
      p.git("a", "status", "--porcelain")
      p.git("a", "ls-files")
    },
  },
  {
    name: "status 는 지운 것과 더한 것을 비슷한 내용끼리 짝짓는다",
    run: (p) => {
      const body = (mark: string) => LONG.replaceAll("줄", mark)
      p.repo("a", { "one/index.ts": body("가"), "two/index.ts": body("나"), same1: body("다"), same2: body("다"), same3: body("다"), empty: "", small: "x\n", far: body("라") })
      p.move("a/one/index.ts", "a/uno/index.ts")
      p.move("a/two/index.ts", "a/dos/main.ts")
      p.write("a/dos/main.ts", body("나").replace("한 나", "하나"))
      p.move("a/same1", "a/x/copy")
      p.unlink("a/same2")
      p.move("a/same3", "a/x/same2")
      p.move("a/empty", "a/empty2")
      p.unlink("a/small")
      p.write("a/small2", "y\n")
      p.unlink("a/far")
      p.write("a/far2", body("라").split("\n").slice(0, 3).join("\n") + lines("전혀", "다른", "내용이", "더", "많은", "파일", "이라서", "짝이", "아니다"))
      p.git("a", "add", "-A")
      p.git("a", "status", "--porcelain")
      p.git("a", "status", "--porcelain", "-z")
      p.git("a", "diff", "--cached", "--name-status")
      p.git("a", "diff", "--cached", "--name-status", "-z", "--find-renames")
      p.git("a", "diff", "--cached", "--name-status", "--no-renames")
      p.git("a", "diff", "--cached", "--name-only")
      p.git("a", "diff", "--cached", "--name-only", "--diff-filter=ACMT", "-z")
      p.git("a", "diff", "--cached", "--name-only", "--diff-filter=R", "-z")
      p.git("a", "commit", "-q", "-m", "move")
      p.git("a", "diff", "--name-status", "HEAD~1", "HEAD")
      p.git("a", "diff", "--name-only", "HEAD~1", "HEAD")
      p.git("a", "diff", "--name-status", "-z", "-M", "HEAD~1...HEAD")
      p.git("a", "diff", "--name-only", "--diff-filter=D", "HEAD~1", "HEAD")
      p.git("a", "diff", "--name-only", "HEAD~1")
      p.git("a", "log", "-1", "--format=%s", "--name-status")
      p.git("a", "log", "-1", "--format=%s", "--name-only")
      p.git("a", "log", "--diff-filter=D", "--format=%s", "--name-only")
      p.git("a", "log", "--diff-filter=D", "--format=%s", "--name-only", "--", "one", "small")
    },
  },
  {
    name: "추적하지 않는 폴더를 접는 자리가 같다",
    run: (p) => {
      p.repo("a", { "src/a.ts": "a\n", ".gitignore": "*.log\n" })
      p.writeAll("a", { "src/new/b.ts": "b\n", "out/x.log": "l\n", "mix/x.log": "l\n", "mix/deep/y": "y\n", "src.txt": "s\n", "src-x/z": "z\n" })
      p.git(".", "init", "-q", "-b", "main", "a/box/inner")
      p.write("a/box/inner/f", "f\n")
      p.git("a/box/inner", "add", "f")
      p.git("a/box/inner", "commit", "-q", "-m", "inner")
      p.git("a", "status", "--porcelain")
      p.git("a", "status", "--porcelain", "--untracked-files=all")
      p.git("a", "ls-files", "--others", "--exclude-standard")
      p.git("a/src", "status", "--porcelain")
    },
  },
  {
    name: "diff 패치의 이름 변경, 따옴표, 줄바꿈 없는 끝, 함수 머리가 같다",
    run: (p) => {
      p.repo("a", { "old.txt": LONG, "한글 이름.txt": "하나\n둘\n", "sp ace.txt": "하나\n", noeol: "하나\n둘", "code.ts": "function outer() {\n  둘\n  셋\n  넷\n}\n", "same.txt": `${LONG}끝\n` })
      p.move("a/old.txt", "a/new.txt")
      p.write("a/new.txt", LONG.replace("여덟", "끝"))
      p.move("a/same.txt", "a/moved.txt")
      p.writeAll("a", { "한글 이름.txt": "하나\n셋\n", "sp ace.txt": "둘\n", noeol: "하나\n셋", "code.ts": "function outer() {\n  둘\n  삼\n  넷\n}\n", added: "끝에 줄바꿈 없음" })
      p.git("a", "add", "-A")
      p.git("a", "diff", "--cached", "-U0")
      p.git("a", "diff", "--cached", "-U0", "--no-renames")
      p.git("a", "-c", "core.quotePath=false", "diff", "--cached", "-U0")
      p.git("a", "commit", "-q", "-m", "edit")
      p.git("a", "log", "-1", "-p", "-U0", "--format=%s")
      p.git("a", "diff", "-U0", "HEAD~1", "HEAD", "--", "noeol", "new.txt", "old.txt")
      p.write("a/noeol", "하나\n셋\n")
      p.git("a", "diff", "-U0", "HEAD", "--", "noeol")
    },
  },
  {
    name: "파일과 폴더가 자리를 바꾸는 add, checkout, reset 이 같다",
    run: (p) => {
      p.repo("a", { d: "file\n", "e/x": "x\n", z: "z\n" })
      p.git("a", "branch", "old")
      p.unlink("a/d")
      p.write("a/d/x", "new\n")
      p.removeDir("a/e")
      p.write("a/e", "file\n")
      p.git("a", "status", "--porcelain")
      p.sameState("a")
      p.git("a", "ls-files", "--others", "--exclude-standard")
      p.git("a", "add", "d/x")
      p.sameState("a")
      p.git("a", "reset", "-q")
      p.git("a", "add", "-A")
      p.sameState("a")
      p.git("a", "checkout", "-q", "-b", "same")
      p.git("a", "checkout", "-q", "main")
      p.sameState("a")
      p.git("a", "commit", "-q", "-m", "바꾼다")
      // 스테이징한 파일이 자리 바꿈과 무관하면 들고 옮긴다
      p.write("a/z", "고침\n")
      p.git("a", "add", "z")
      p.git("a", "checkout", "-q", "old")
      p.sameState("a")
      p.git("a", "checkout", "-q", "main")
      p.sameState("a")
      p.git("a", "reset", "-q", "--hard", "old")
      p.sameState("a")
    },
  },
  {
    name: "링크로 바뀐 폴더 너머의 파일을 지우거나 고치지 않는다",
    run: (p) => {
      p.repo("a", { "z.txt": "z\n" })
      p.git("a", "branch", "old")
      p.write("a/dir/in.txt", "in\n")
      p.commit("a", "폴더")
      p.git("a", "branch", "full")
      const swap = () => {
        p.move("a/dir", "a/real")
        p.link("a/dir", "real")
      }
      swap()
      p.sameState("a")
      p.git("a", "checkout", "-q", "--", "dir/in.txt")
      p.sameFiles("a")
      p.removeDir("a/real")
      swap()
      p.git("a", "reset", "-q", "--hard", "old")
      p.sameState("a")
      p.git("a", "reset", "-q", "--hard", "full")
      p.removeDir("a/real")
      swap()
      p.refuse("a", "rm", "-q", "dir/in.txt")
    },
  },
  {
    name: "rm 은 고친 파일을 거절하고 이미 없는 파일은 묻지 않는다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" })
      for (const name of ["a", "b", "c"]) p.write(`a/${name}.txt`, "고침\n")
      p.git("a", "add", "a.txt", "b.txt")
      p.unlink("a/a.txt")
      p.git("a", "rm", "-q", "a.txt")
      p.git("a", "rm", "-q", "b.txt")
      p.git("a", "rm", "-q", "c.txt")
      p.sameState("a")
    },
  },
  {
    name: "안에 든 다른 저장소를 add 하는 것은 지원하지 않는다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n" })
      p.repo("a/in", { "x.txt": "x\n" })
      // 이름만 .git 인 폴더는 저장소가 아니다
      p.write("a/not/.git/HEAD", "x\n")
      p.write("a/not/y.txt", "y\n")
      p.git("a", "status", "--porcelain")
      p.git("a", "add", "a.txt", "not")
      p.git("a", "ls-files")
      p.refuse("a", "add", "-A")
      p.refuse("a", "add", "in")
      p.refuse("a", "add", ".")
    },
  },
  {
    name: "같은 파일을 양쪽이 고친 merge 의 결과, 출력, 메시지가 같다",
    run: (p) => {
      const rows = (edit: Record<number, string> = {}) => Array.from({ length: 12 }, (_, i) => `${edit[i] ?? `줄 ${i}`}\n`).join("")
      p.repo("a", { "b.txt": rows(), "a b.txt": rows(), "c.txt": "c\n" })
      p.git("a", "branch", "topic/x")
      p.git("a", "branch", "work")
      p.git("a", "update-ref", "refs/tags/v1", "HEAD")
      p.writeAll("a", { "b.txt": rows({ 1: "main" }), "a b.txt": rows({ 2: "main" }) })
      p.commit("a", "main")
      p.git("a", "checkout", "-q", "topic/x")
      p.writeAll("a", { "b.txt": rows({ 9: "topic" }), "a b.txt": rows({ 8: "topic" }), "c.txt": "c2\n" })
      p.commit("a", "topic")
      p.git("a", "checkout", "-q", "main")
      p.git("a", "merge", "-q", "topic/x")
      p.sameState("a")
      p.git("a", "checkout", "-q", "work")
      p.git("a", "merge", "-q", "--no-ff", "topic/x")
      p.git("a", "checkout", "-q", "--detach", "v1")
      p.git("a", "merge", "-q", "--no-ff", "main")
      p.sameState("a")
      p.git("a", "checkout", "-q", "--detach", "v1")
      p.refuse("a", "merge", "-q", "--no-ff", "main~1")
      p.sameState("a")
      // 되풀이되는 줄을 맞추는 방법에 따라 답이 달라진다. git 버전마다도 다르다(2.43 은 충돌, 2.56 은 합침)
      p.repo("m", { "x.txt": "3\n3\n5\n" })
      p.git("m", "branch", "side")
      p.write("m/x.txt", "3\n5\n3\n5\n")
      p.commit("m", "ours")
      p.git("m", "checkout", "-q", "side")
      p.write("m/x.txt", "3\n3\n28\n5\n")
      p.commit("m", "theirs")
      // 이력이 갈라졌으면 --ff-only 는 거절한다
      p.git("m", "merge", "-q", "--ff-only", "main")
      p.refuse("m", "merge-tree", "--write-tree", "--name-only", "--no-messages", "main", "side")
    },
  },
  {
    name: "이름 변경을 찾는 옵션과 설정은 실제 git 과 같은 것이 이기고, 복사를 찾는 설정은 지원하지 않는다",
    run: (p) => {
      p.repo("a", { "old.txt": LONG })
      p.move("a/old.txt", "a/new.txt")
      p.git("a", "add", "-A")
      for (const flags of [
        ["--no-renames", "-M"],
        ["-M", "--no-renames"],
        ["--no-renames", "--find-renames"],
      ])
        p.git("a", "diff", "--cached", "--name-status", ...flags)
      for (const value of ["false", "true", ""]) {
        p.git("a", "-c", `diff.renames=${value}`, "diff", "--cached", "--name-status")
        p.git("a", "-c", `diff.renames=${value}`, "status", "--porcelain")
      }
      p.git("a", "-c", "diff.renames=false", "diff", "--cached", "--name-status", "-M")
      p.git("a", "-c", "status.renames=true", "-c", "diff.renames=false", "status", "--porcelain")
      p.git("a", "-c", "status.renames=false", "-c", "diff.renames=copies", "status", "--porcelain")
      p.git("a", "-c", "diff.renames=copies", "diff", "--cached", "--name-status", "--no-renames")
      p.git("a", "commit", "-q", "-m", "옮긴다")
      p.git("a", "-c", "diff.renames=copies", "log", "--format=%s")
      p.refuse("a", "-c", "diff.renames=copies", "diff", "--name-status", "HEAD~1", "HEAD")
      p.refuse("a", "-c", "diff.renames=copy", "log", "--format=%s", "--name-status")
      p.refuse("a", "-c", "status.renames=copies", "status", "--porcelain")
    },
  },
  {
    name: "패치의 꼴을 바꾸는 diff 설정과 속성은 지원하지 않고, 답이 그대로인 명령은 실제 git 과 같다",
    run: (p) => {
      p.repo("a", { "x.lock": "1\n2\n", "sub/y.txt": "1\n2\n" })
      p.writeAll("a", { "x.lock": "1\n3\n", "sub/y.txt": "1\n3\n" })
      p.commit("a", "바꾼다")
      const patch = ["diff", "-U0", "HEAD~1", "HEAD"]
      const log = ["log", "-1", "-p", "-U0", "--format=%s"]
      const prefix = ["--src-prefix=a/", "--dst-prefix=b/"]
      for (const key of ["diff.noprefix", "diff.mnemonicPrefix"]) {
        p.git("a", "-c", `${key}=true`, "diff", "--name-only", "HEAD~1", "HEAD")
        p.git("a", "-c", `${key}=true`, ...patch, ...prefix)
        p.git("a", "-c", `${key}=true`, ...log, ...prefix)
        p.git("a", "-c", `${key}=false`, ...patch)
        p.refuse("a", "-c", `${key}=true`, ...patch)
        p.refuse("a", "-c", `${key}=true`, ...log)
      }
      p.refuse("a", "-c", "diff.interHunkContext=3", ...patch)
      // 작업 폴더의 .gitattributes 는 커밋하지 않아도 읽힌다
      p.write("a/.gitattributes", "# *.lock -diff\n*.lock text\n")
      p.git("a", ...patch)
      for (const rule of ["*.lock -diff", "*.lock binary"]) {
        p.write("a/.gitattributes", `${rule}\n`)
        p.git("a", "diff", "--name-status", "HEAD~1", "HEAD")
        p.git("a", ...patch, "--text")
        p.git("a", ...log, "--text")
        p.refuse("a", ...patch)
        p.refuse("a", ...log)
      }
      p.write("a/.gitattributes", "*.lock diff=python\n")
      p.refuse("a", ...patch, "--text")
      p.unlink("a/.gitattributes")
      p.write("a/sub/.gitattributes", "*.txt -diff\n")
      p.git("a", ...patch, "--", "x.lock")
      p.refuse("a", ...patch)
      // 작업 폴더에서 지웠어도 색인에 있으면 읽힌다
      p.git("a", "add", "-A")
      p.unlink("a/sub/.gitattributes")
      p.refuse("a", ...patch)
    },
  },
  {
    name: "되풀이되는 줄이 있는 변경은 실제 git 과 같은 자리에 내고, 자리를 정할 수 없으면 지원하지 않는다",
    run: (p) => {
      const doc = (...parts: string[]) => parts.map((part) => `## ${part}\n\n본문 ${part}\n`).join("\n")
      const code = (...names: string[]) => names.map((name) => `def ${name}():\n    if x:\n        run("${name}")\n    end()\n`).join("\n")
      const texts: Array<[string, string]> = [
        [doc("가", "나", "다"), doc("가", "다")],
        [doc("가", "다"), doc("가", "나", "다")],
        [doc("가", "나"), doc("가", "나", "다")],
        [code("a", "c"), code("a", "b", "c")],
        [code("a", "b", "c"), code("a", "c")],
        ["a\na\n", "a\na\na\n"],
        ["a\nb\n", "a\nb"],
        ["{\n  x\n}\n{\n  y\n}\n", "{\n  x\n}\n{\n  z\n}\n{\n  y\n}\n"],
      ]
      p.repo("a", Object.fromEntries(texts.map(([before], i) => [`${i}.txt`, before])))
      for (const [i, [, after]] of texts.entries()) p.write(`a/${i}.txt`, after)
      p.commit("a", "바꾼다")
      for (const i of texts.keys()) p.git("a", "diff", "-U0", "HEAD~1", "HEAD", "--", `${i}.txt`)
      // 한쪽은 마지막 줄을 지우고 다른 쪽은 빈 줄로 바꾼 것은 충돌이다
      p.repo("m", { "x.txt": "1\n2\n3\n" })
      p.git("m", "branch", "side")
      p.write("m/x.txt", "1\n2\n\n")
      p.commit("m", "빈 줄")
      p.git("m", "checkout", "-q", "side")
      p.write("m/x.txt", "1\n2\n")
      p.commit("m", "지움")
      assert.equal(p.codes("m", "merge-tree", "--write-tree", "--name-only", "--no-messages", "main", "side"), 1)
      p.write("a/0.txt", "x\ny\n")
      p.commit("a", "두 줄")
      p.write("a/0.txt", "y\nx\n")
      p.commit("a", "어느 줄을 옮겼는지 정할 수 없다")
      p.refuse("a", "diff", "-U0", "HEAD~1", "HEAD")
    },
  },
  {
    name: "log 는 병합 커밋의 변경을 고른 방식대로만 낸다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n" })
      p.git("a", "checkout", "-q", "-b", "side")
      p.writeAll("a", { "side.txt": "s\n", "한글.txt": "k\n" })
      p.commit("a", "side one")
      p.write("a/side.txt", "s2\n")
      p.commit("a", "side two")
      p.git("a", "checkout", "-q", "main")
      p.write("a/main.txt", "m\n")
      p.commit("a", "main one")
      p.git("a", "merge", "-q", "--no-ff", "-m", "merge side", "side")
      p.git("a", "commit", "-q", "--allow-empty", "-m", "빈 커밋")
      p.write("a/a.txt", "a2\n")
      p.commit("a", "last")
      for (const format of ["--format=", "--format=%x00%P%x00%s", "--pretty=format:%s"]) {
        for (const shape of [["--name-only"], ["--name-status"], ["--name-only", "-z"], ["--name-status", "-z"], ["-p", "-U0"], []]) {
          p.git("a", "log", format, ...shape)
          if (shape.length && !shape.includes("--name-status")) p.git("a", "log", "--first-parent", format, ...shape)
          else if (shape.length) p.git("a", "log", "--diff-merges=first-parent", format, ...shape)
        }
        p.refuse("a", "log", "--diff-merges=first-parent", format)
        for (const shape of [["--name-only"], ["--name-only", "-z"]]) p.git("a", "log", "-c", format, ...shape)
        p.git("a", "log", format, "--diff-filter=A", "--name-only")
        p.git("a", "log", format, "--diff-filter=M")
        p.git("a", "log", "-n", "2", format, "--diff-filter=A")
      }
      p.git("a", "log", "--format=%s", "--", "side.txt")
      p.git("a", "log", "--format=%s", "--full-history", "--", "side.txt")
      p.git("a", "log", "--format=%s", "--first-parent", "--", "side.txt")
      p.git("a", "log", "--format=%s", "--name-only", "--", "side.txt", "main.txt")
      p.git("a", "log", "--format=%s", "--reverse", "-n", "2")
    },
  },
  {
    name: "log 와 rev-list 는 커밋 시각 순서로 낸다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n" })
      p.git("a", "branch", "x")
      p.git("a", "branch", "y")
      for (const [i, branch] of ["x", "y", "x", "main", "y"].entries()) {
        p.git("a", "checkout", "-q", branch)
        p.write(`a/${branch}${i}`, "n\n")
        p.commit("a", `${branch} ${i}`)
      }
      p.git("a", "merge", "-q", "--no-ff", "-m", "y x", "x")
      p.git("a", "merge", "-q", "--no-ff", "-m", "y main", "main")
      p.git("a", "log", "--format=%s")
      p.git("a", "log", "--all", "--format=%s")
      p.git("a", "log", "--reverse", "--format=%s", "main..y")
      p.git("a", "rev-list", "y", "--not", "main")
      p.git("a", "rev-list", "x", "y", "main")
      p.git("a", "cherry", "main", "y")
    },
  },
  {
    name: "실행 권한을 기억하고 바뀐 것을 낸다",
    run: (p) => {
      p.repo("a", { "run.sh": "#!/bin/sh\n", plain: "p\n", both: "b\n" })
      p.chmod("a/run.sh", 0o755)
      p.chmod("a/both", 0o755)
      p.write("a/both", "b2\n")
      p.write("a/new.sh", "n\n")
      p.chmod("a/new.sh", 0o755)
      p.git("a", "status", "--porcelain")
      p.git("a", "diff", "--name-status", "HEAD")
      p.git("a", "diff", "-U0", "HEAD", "--")
      p.git("a", "add", "-A")
      p.git("a", "diff", "--cached", "--name-status")
      p.git("a", "diff", "--cached", "-U0")
      p.git("a", "commit", "-q", "-m", "x")
      p.git("a", "ls-tree", "-r", "-z", "HEAD")
      p.git("a", "rev-parse", "HEAD^{tree}")
      p.git("a", "checkout", "-q", "-b", "old", "HEAD~1")
      p.sameState("a")
      p.git("a", "checkout", "-q", "main")
      p.sameState("a")
      p.git("a", "worktree", "add", "-q", "--detach", "<root>/wt")
      p.sameFiles("wt")
      p.move("a/run.sh", "a/moved.sh")
      p.chmod("a/moved.sh", 0o644)
      p.git("a", "add", "-A")
      p.git("a", "status", "--porcelain")
      p.git("a", "diff", "--cached", "-U0")
      // 권한을 보지 않는 저장소는 색인의 권한을 그대로 둔다
      p.git("a", "reset", "-q", "--hard")
      p.git("a", "config", "core.fileMode", "false")
      p.chmod("a/plain", 0o755)
      p.chmod("a/run.sh", 0o644)
      p.write("a/added.sh", "a\n")
      p.chmod("a/added.sh", 0o755)
      p.git("a", "status", "--porcelain")
      p.git("a", "add", "-A")
      p.git("a", "diff", "--cached", "-U0")
    },
  },
  {
    name: "심볼릭 링크를 따라가지 않고 링크로 다룬다",
    run: (p) => {
      p.repo("a", { "target.txt": "t\n", "dir/in.txt": "i\n", swap: "파일이었다\n" })
      p.link("a/link", "target.txt")
      p.link("a/dirlink", "dir")
      p.link("a/broken", "없는/곳")
      p.git("a", "status", "--porcelain")
      p.git("a", "ls-files", "--others", "--exclude-standard")
      p.unlink("a/swap")
      p.link("a/swap", "target.txt")
      p.git("a", "status", "--porcelain")
      p.git("a", "add", "-A")
      p.git("a", "ls-files")
      p.git("a", "status", "--porcelain")
      p.git("a", "diff", "--cached", "--name-status")
      p.git("a", "diff", "--cached", "-U0")
      p.git("a", "commit", "-q", "-m", "links")
      p.git("a", "ls-tree", "-r", "-z", "HEAD")
      p.git("a", "rev-parse", "HEAD^{tree}")
      p.git("a", "show", "HEAD:link")
      p.unlink("a/link")
      p.link("a/link", "dir/in.txt")
      p.git("a", "status", "--porcelain")
      p.git("a", "reset", "-q", "--hard")
      p.sameState("a")
      p.git("a", "checkout", "-q", "HEAD~1")
      p.sameState("a")
      p.git("a", "checkout", "-q", "main")
      p.sameState("a")
      p.git("a", "add", "dirlink/in.txt")
      // 추적하던 폴더를 링크로 바꾸면 안의 파일은 지운 것이다
      p.move("a/dir", "a/real")
      p.link("a/dir", "real")
      p.git("a", "status", "--porcelain")
      p.git("a", "add", "-A")
      p.git("a", "status", "--porcelain")
    },
  },
  {
    name: "push --force-with-lease 는 원격의 값을 기대 값과 비교하고, 맞으면 이력을 바꿔 쓴다",
    run: (p) => {
      p.git(".", "init", "-q", "--bare", "-b", "main", "o.git")
      p.repo("a", { "a.txt": "a\n" })
      p.git("a", "remote", "add", "origin", "<root>/o.git")
      p.git("a", "push", "-q", "-u", "origin", "main")
      const base = p.git("a", "rev-parse", "HEAD")
      assert.equal(base.code, 0)
      p.git(".", "clone", "-q", "<root>/o.git", "b")
      p.git("b", "commit", "-q", "--allow-empty", "-m", "b one")
      p.git("b", "push", "-q", "origin", "main")
      // a 가 모르는 커밋이 원격에 있다
      p.git("a", "commit", "-q", "--allow-empty", "-m", "a one")
      p.gitErr("a", "push", "-q", "--force-with-lease=main:HEAD~1", "origin", "main")
      p.gitErr("a", "push", "-q", "--force-with-lease=main:HEAD", "origin", "HEAD:main")
      p.gitErr("a", "push", "-q", "--force-with-lease=main", "origin", "main")
      p.gitErr("a", "push", "-q", "--force-with-lease=main:", "origin", "main")
      p.git("a", "ls-remote", "origin")
      // 받은 뒤에는 기대 값이 맞아 갈라진 이력도 밀어 쓴다
      p.git("a", "fetch", "-q", "origin")
      p.gitErr("a", "push", "-q", "origin", "main")
      p.git("a", "push", "-q", "--force-with-lease=main:refs/remotes/origin/main", "origin", "main")
      p.git("a", "ls-remote", "origin")
      p.git("b", "fetch", "-q", "origin")
      p.git("b", "push", "-q", "--force-with-lease=main", "origin", "main")
      p.git("b", "ls-remote", "origin")
      // 다른 브랜치의 기대 값은 보지 않는다. 없어야 하는 브랜치는 빈 값으로 적는다
      p.gitErr("a", "push", "-q", "--force-with-lease=other:HEAD", "origin", "HEAD~1:refs/heads/new")
      p.gitErr("a", "push", "-q", "--force-with-lease=new2:", "origin", "HEAD:refs/heads/new2")
      p.gitErr("a", "push", "-q", "--force-with-lease=new2:", "origin", "HEAD~1:refs/heads/new2")
      p.gitErr("a", "push", "-q", "--force-with-lease=new2:HEAD~1", "origin", "--delete", "new2")
      p.git("a", "push", "-q", "--force-with-lease=new2:HEAD", "origin", "--delete", "new2")
      // 0 으로 채운 값도 없어야 한다는 뜻이다
      p.gitErr("a", "push", "-q", `--force-with-lease=refs/heads/new3:${"0".repeat(40)}`, "origin", "HEAD:refs/heads/new3")
      p.gitErr("a", "push", "-q", `--force-with-lease=refs/heads/new3:${"0".repeat(40)}`, "origin", "HEAD~1:refs/heads/new3")
      p.git("a", "ls-remote", "origin")
      // fetch 가 origin/HEAD 를 만드는지는 git 버전마다 달라(2.48 부터) 이름을 정해 본다
      p.git("a", "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes/origin/main", "refs/remotes/origin/new")
    },
  },
  {
    name: "없는 커밋의 40자리 해시를 같은 이름의 태그로 풀지 않는다",
    run: (p) => {
      const missing = "ab".repeat(20)
      p.repo("a", { "a.txt": "a\n" })
      p.git("a", "update-ref", `refs/tags/${missing}`, "HEAD")
      p.git("a", "rev-parse", "--verify", "--quiet", `refs/tags/${missing}^{commit}`)
      // 실제 git 은 여기서 그 해시가 든 경고를 내므로 해시 번호가 밀리지 않게 끝에 둔다
      p.git("a", "rev-parse", "--verify", "--quiet", `${missing}^{commit}`)
    },
  },
  {
    name: "--no-write-fetch-head 를 준 fetch 만 FETCH_HEAD 를 그대로 둔다",
    run: (p) => {
      p.repo("a", { "a.txt": "a\n" })
      p.git("a", "branch", "old")
      p.git(".", "clone", "-q", "<root>/a", "b")
      p.write("a/a.txt", "a2\n")
      p.commit("a", "two")
      p.git("a", "branch", "aaa")
      p.write("a/a.txt", "a3\n")
      p.commit("a", "three")
      const all = ["fetch", "--prune", "--no-tags", "--refmap="]
      p.git("b", "fetch", "-q", "origin", "old")
      p.git("b", ...all, "--no-write-fetch-head", "origin", "+refs/heads/*:refs/kept/*")
      p.git("b", "fetch", "--no-tags", "--refmap=", "--no-write-fetch-head", "origin", "refs/heads/main")
      for (const ref of ["FETCH_HEAD", "refs/kept/old", "refs/kept/aaa", "refs/kept/main"]) p.git("b", "rev-parse", ref)
      p.git("b", ...all, "origin", "+refs/heads/*:refs/kept/*")
      for (const ref of ["FETCH_HEAD", "refs/kept/aaa"]) p.git("b", "rev-parse", ref)
    },
  },
]
