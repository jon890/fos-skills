// git 메모리 가짜. 테스트가 git 프로세스를 띄우지 않게 git 의 인자(argv)를 받아 실제 git 과 같은 꼴의 결과를 낸다(사용자 결정 2026-12-14).
// 끼우는 자리와 지원 범위의 설계는 docs/features/repo/git-memory-fake/design.md 가 소유한다. 실제 git 과 같은 결과인지는
// tests/git-memory.spec.ts 가 실제 git 에서 한 번 기록한 고정 입력(tests/git-memory-contract.json)과 대조한다.
//
// 모델
//   저장소   커밋, 참조(refs/heads, refs/remotes/origin), 원격 이름과 주소, 워크트리 목록을 메모리에 둔다.
//            디스크에는 일반 저장소면 <폴더>/.git/info/exclude, bare 면 <폴더>/info/exclude 만 만든다. 경로를 realpath 로 읽는 코드와 exclude 를 쓰는 코드를 위해서다.
//   워크트리 작업 파일은 디스크의 실제 파일이다. status 와 add 는 디스크를 읽고, worktree add 는 커밋의 파일을 디스크에 쓴다.
//            연결 워크트리는 <폴더>/.git 파일(gitdir: 줄)을 만든다. 색인(스테이징)은 메모리에 둔다.
//   원격     remote 주소는 route(주소, bare 폴더)로 정한 bare 저장소이거나, 주소 자체가 이 가짜가 아는 저장소 폴더다. push 와 fetch 는 커밋을 복사한다.
//   커밋 id  내용과 순번의 sha1 이다. 실제 git 과 값은 다르고 꼴(40자리 16진수)만 같다.
//
// 지원하는 명령과 꼴은 COMMANDS 표다. 표에 없는 명령이나 옵션은 종료 코드 129 와 `git-memory: 지원하지 않는다` 로 끝난다.
// 조용히 다른 답을 내지 않으려는 것이다. 필요한 명령은 표와 계약 기록에 함께 더한다.
// 내보내는 스킬(plan, implementation)은 scripts/kit/git-memory.ts 에 복사본을 둔다. 이 파일을 고치면 scripts/repo-checks/sync-kit.ts 로 맞춘다.

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

export type GitResult = { code: number; stdout: string; stderr: string; timedOut: false }
// input 은 표준 입력이다(check-ignore --stdin 처럼 읽는 명령만 본다)
export type GitCall = { cwd?: string; env?: Record<string, string | undefined>; input?: string }

type Tree = Record<string, string>
// time 은 커밋 시각(초)이다. 호출 env 의 GIT_COMMITTER_DATE 가 있으면 그 값, 없으면 지금이다
type Commit = { sha: string; parents: string[]; tree: Tree; message: string; time: number }
type Head = { branch: string } | { detached: string }
// reflog 는 HEAD 의 기록(%gs)이고 오래된 것부터 둔다. config 는 워크트리 단위 설정(config.worktree)이고 extensions.worktreeConfig 가 켜졌을 때만 쓴다
type Worktree = { dir: string; head: Head; index: Tree; fetchHead?: string; reflog: string[]; config?: Map<string, string> }
// config 는 저장소 설정(열쇠는 소문자 섹션과 이름, 가운데 부분은 그대로), symrefs 는 기호 참조(refs/remotes/origin/HEAD 같은 것)다
type Repo = {
  dir: string
  common: string
  bare: boolean
  objects: Set<string>
  refs: Map<string, string>
  symrefs: Map<string, string>
  remotes: Map<string, string>
  config: Map<string, string>
  worktrees: Worktree[]
}

const NOT_REPO = "fatal: not a git repository (or any of the parent directories): .git\n"
const PRUNABLE = "gitdir file points to non-existent location"

const ok = (stdout = "", stderr = ""): GitResult => ({ code: 0, stdout, stderr, timedOut: false })
const fail = (code: number, stderr: string, stdout = ""): GitResult => ({ code, stdout, stderr, timedOut: false })

// 아직 없는 폴더도 받는다. 있는 조상까지 realpath 로 바꾸고 나머지를 붙인다(macOS 의 /var 와 /private/var)
function realish(path: string): string {
  const parts: string[] = []
  let current = resolve(path)
  for (;;) {
    try {
      return join(realpathSync(current), ...parts.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      parts.push(basename(current))
      current = parent
    }
  }
}

const under = (dir: string, path: string) => path === dir || path.startsWith(dir + sep)

class Refused extends Error {
  readonly result: GitResult
  constructor(result: GitResult) {
    super(result.stderr)
    this.result = result
  }
}
const refuse = (code: number, stderr: string): never => {
  throw new Refused(fail(code, stderr))
}
const unsupported = (args: string[]): never => refuse(129, `git-memory: 지원하지 않는다: git ${args.join(" ")}\n`)

export class MemoryGit {
  private readonly repos: Repo[] = []
  private readonly commits = new Map<string, Commit>()
  private readonly routes = new Map<string, string>()
  private counter = 0
  // 지금 돌고 있는 호출의 env. 커밋 시각(GIT_COMMITTER_DATE)을 읽는다
  private callEnv: Record<string, string | undefined> = {}
  private callInput = ""
  // 이 호출의 `-c core.quotePath=false`. 이름 상태(--name-status) 출력이 경로를 따옴표로 감쌀지 정한다
  private rawPaths = false
  // 이 호출의 `-c core.excludesFile=<파일>`. 따로 둔 저장소(GIT_DIR)의 add 가 읽는다
  private excludesFile: string | null = null
  // shallow 로 받은 저장소의 git 폴더(common)에서 그 경계 커밋으로. 경계 커밋의 부모는 없는 것으로 본다(실제 git 의 .git/shallow)
  private readonly shallow = new Map<string, Set<string>>()
  // GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE 로 따로 둔 저장소. 열쇠는 GIT_DIR 이고 색인만 둔다(트리 id 를 셀 때 쓴다)
  private readonly separate = new Map<string, Tree>()

  // 원격 주소를 bare 저장소 폴더로 연결한다. 예전 테스트의 가짜 ssh(GIT_SSH_COMMAND)가 하던 일이다
  route(url: string, bareDir: string): void {
    this.routes.set(url, realish(bareDir))
  }

  // git 의 인자(git 뒤)를 받아 실행한다. cwd 를 주지 않으면 이 프로세스의 작업 폴더다
  run(args: string[], call: GitCall = {}): GitResult {
    let cwd = realish(call.cwd ?? process.cwd())
    const rest = [...args]
    this.rawPaths = false
    this.excludesFile = null
    // --literal-pathspecs 는 경로의 와일드카드를 글자로 읽게 한다. 이 가짜의 ls-tree 경로는 원래 글자로 읽어 떼고 본다
    while (rest[0] === "-C" || rest[0] === "-c" || rest[0] === "--literal-pathspecs") {
      if (rest[0] === "--literal-pathspecs") {
        rest.shift()
        continue
      }
      const [flag, value] = rest.splice(0, 2)
      if (flag === "-C") cwd = realish(isAbsolute(value) ? value : join(cwd, value))
      else if (/^core\.quotepath=(?:false|off|no|0)$/i.test(value)) this.rawPaths = true
      else if (value.toLowerCase().startsWith("core.excludesfile=")) this.excludesFile = value.slice("core.excludesfile=".length)
    }
    // 없는 폴더에서는 실제 git 처럼 들어가지 못한다
    if (!existsSync(cwd)) return fail(128, `fatal: cannot change to '${cwd}': No such file or directory\n`)
    this.callEnv = call.env ?? {}
    this.callInput = call.input ?? ""
    try {
      if (this.callEnv.GIT_DIR) return this.separateRepo(rest, cwd, args)
      const handler = COMMANDS[rest[0] as keyof typeof COMMANDS]
      if (!handler) return unsupported(args)
      return handler.call(this, rest.slice(1), cwd, args)
    } catch (error) {
      if (error instanceof Refused) return error.result
      throw error
    }
  }

  // 실행 함수 꼴(lib/proc.ts 의 Runner, modules/kit/git-exec.ts 의 GitExec)로 쓸 때
  readonly exec = (args: string[], opts: { cwd?: string } = {}): GitResult => this.run(args, opts)

  // ---- 저장소 찾기 ----

  private repoAt(dir: string): Repo | undefined {
    return this.repos.find((repo) => repo.dir === dir)
  }

  // cwd 를 담은 워크트리. 가장 깊은 것을 고른다
  private locate(cwd: string): { repo: Repo; tree: Worktree | null } {
    let best: { repo: Repo; tree: Worktree | null; depth: number } | null = null
    for (const repo of this.repos) {
      if (repo.bare && under(repo.dir, cwd) && (!best || repo.dir.length > best.depth)) best = { repo, tree: null, depth: repo.dir.length }
      for (const tree of repo.worktrees) {
        if (under(tree.dir, cwd) && (!best || tree.dir.length > best.depth)) best = { repo, tree, depth: tree.dir.length }
      }
    }
    if (!best) return refuse(128, NOT_REPO)
    return best
  }

  private worktreeOf(cwd: string): { repo: Repo; tree: Worktree } {
    const { repo, tree } = this.locate(cwd)
    if (!tree) return refuse(128, "fatal: this operation must be run in a work tree\n")
    return { repo, tree }
  }

  // 원격 주소의 저장소 폴더. route 로 이은 주소, 절대 경로, file:// 주소를 읽는다
  private urlDir(url: string, cwd?: string): string | undefined {
    const routed = this.routes.get(url)
    if (routed) return routed
    const path = url.startsWith("file://") ? url.slice("file://".length) : url
    if (isAbsolute(path)) return realish(path)
    return cwd === undefined ? undefined : realish(join(cwd, path))
  }

  private remoteRepo(repo: Repo | null, name: string): { url: string; remote: Repo } {
    const url = repo?.remotes.get(name) ?? name
    const dir = this.urlDir(url)
    const remote = dir ? this.repoAt(dir) : undefined
    if (!remote)
      return refuse(
        128,
        `fatal: '${name}' does not appear to be a git repository\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n`,
      )
    return { url, remote }
  }

  // ---- 커밋과 참조 ----

  private newCommit(parents: string[], tree: Tree, message: string): string {
    const sha = createHash("sha1")
      .update(JSON.stringify([parents, tree, message, ++this.counter]))
      .digest("hex")
    // GIT_COMMITTER_DATE 는 `<초> <시간대>`, `@<초>`, ISO 날짜를 읽는다. 없으면 지금이다
    const date = this.callEnv.GIT_COMMITTER_DATE
    const seconds = date ? /^@?(\d+)(?:\s|$)/.exec(date) : null
    const time = seconds ? Number(seconds[1]) : Math.floor((date ? Date.parse(date) : Date.now()) / 1000)
    this.commits.set(sha, { sha, parents, tree: { ...tree }, message, time })
    return sha
  }

  private commit(sha: string): Commit {
    return this.commits.get(sha)!
  }

  private headSha(repo: Repo, tree: Worktree | null): string | undefined {
    if (!tree) return repo.refs.get("HEAD") ? repo.refs.get(repo.refs.get("HEAD")!) : repo.refs.get("refs/heads/main")
    return "branch" in tree.head ? repo.refs.get(`refs/heads/${tree.head.branch}`) : tree.head.detached
  }

  private reachable(repo: Repo, from: string[]): Set<string> {
    const seen = new Set<string>()
    const todo = [...from]
    while (todo.length) {
      const sha = todo.pop()!
      if (seen.has(sha) || !repo.objects.has(sha)) continue
      seen.add(sha)
      if (!this.shallow.get(repo.common)?.has(sha)) todo.push(...this.commit(sha).parents)
    }
    return seen
  }

  // 첫 부모만 따라간 커밋(log --first-parent)
  private firstParents(repo: Repo, from: string[]): Set<string> {
    const seen = new Set<string>()
    for (let sha of from) {
      while (sha && !seen.has(sha) && repo.objects.has(sha)) {
        seen.add(sha)
        sha = this.commit(sha).parents[0]
      }
    }
    return seen
  }

  // depth 가 있으면 끝에서 그 세대까지만 받는다(shallow)
  private copyObjects(from: Repo, to: Repo, tip: string, depth?: number): void {
    if (depth === undefined) {
      for (const sha of this.reachable(from, [tip])) to.objects.add(sha)
      return
    }
    const roots = this.shallow.get(to.common) ?? new Set<string>()
    this.shallow.set(to.common, roots)
    let level = [tip]
    for (let n = 1; level.length; n++) {
      for (const sha of level) to.objects.add(sha)
      if (n === depth) {
        for (const sha of level) if (this.commit(sha).parents.length) roots.add(sha)
        break
      }
      level = level.flatMap((sha) => this.commit(sha).parents).filter((sha) => from.objects.has(sha) && !to.objects.has(sha))
    }
  }

  // 커밋 이름 하나를 푼다. 못 풀면 undefined 다
  private resolveRev(repo: Repo, tree: Worktree | null, rev: string): string | undefined {
    const peeled = rev.endsWith("^{commit}") ? rev.slice(0, -"^{commit}".length) : rev
    const tilde = /^(.*?)~(\d*)$/.exec(peeled)
    if (tilde) {
      let sha = this.resolveRev(repo, tree, tilde[1])
      for (let n = Number(tilde[2] || 1); sha && n > 0; n--) sha = this.commit(sha).parents[0]
      return sha
    }
    // <커밋>^<n> 은 n 번째 부모다(^ 만 쓰면 첫 부모)
    const caret = /^(.*?)\^(\d*)$/.exec(peeled)
    if (caret) {
      const sha = this.resolveRev(repo, tree, caret[1])
      return sha && this.commit(sha).parents[Number(caret[2] || 1) - 1]
    }
    if (peeled === "HEAD") return this.headSha(repo, tree)
    if (peeled === "FETCH_HEAD") return tree?.fetchHead
    for (const name of [peeled, `refs/${peeled}`, `refs/heads/${peeled}`, `refs/remotes/${peeled}`]) {
      const sha = repo.refs.get(name)
      if (sha) return sha
    }
    if (/^[0-9a-f]{4,40}$/.test(peeled)) {
      const found = [...repo.objects].filter((sha) => sha.startsWith(peeled))
      if (found.length === 1) return found[0]
    }
    return undefined
  }

  private mustResolve(repo: Repo, tree: Worktree | null, rev: string): string {
    const sha = this.resolveRev(repo, tree, rev)
    if (!sha)
      return refuse(
        128,
        `fatal: ambiguous argument '${rev}': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'\n`,
      )
    return sha
  }

  // ---- 작업 파일 ----

  private ignoreRules(repo: Repo, tree: Worktree): string[] {
    return this.ignoreRows(repo, tree).map((row) => row.rule)
  }

  // 무시 규칙과 그 출처(파일과 줄 번호). check-ignore -v 가 출처를 낸다
  private ignoreRows(repo: Repo, tree: Worktree): Array<{ file: string; line: number; rule: string }> {
    const files = [join(repo.common, "info", "exclude"), join(tree.dir, ".gitignore")]
    return files.flatMap((file) =>
      existsSync(file)
        ? readFileSync(file, "utf8")
            .split("\n")
            .map((line, i) => ({ file, line: i + 1, rule: line.trim() }))
            .filter(({ rule }) => rule && !rule.startsWith("#"))
        : [],
    )
  }

  // .gitignore 꼴의 한 줄. * 와 끝의 / 만 읽는다
  private ignored(rules: string[], path: string, isDir: boolean): boolean {
    return rules.some((rule) => {
      const dirOnly = rule.endsWith("/")
      const body = (dirOnly ? rule.slice(0, -1) : rule).replace(/^\//, "")
      // 패턴의 `*` 이외 글자는 모두 이스케이프하고 `*` 만 `[^/]*` 로 바꾼 식이라 규칙 글자가 정규식 문법으로 읽히지 않는다.
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      const pattern = new RegExp(
        `^${body
          .split("*")
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*")}$`,
      )
      const parts = path.split("/")
      for (let i = 0; i < parts.length; i++) {
        const candidate = body.includes("/") ? parts.slice(0, i + 1).join("/") : parts[i]
        const candidateIsDir = i < parts.length - 1 || isDir
        if (pattern.test(candidate) && (!dirOnly || candidateIsDir)) return true
      }
      return false
    })
  }

  // 디스크의 작업 파일. 무시한 파일, .git, 다른 저장소(안에 .git 이 있는 폴더)는 뺀다. nested 는 다른 저장소 폴더의 상대 경로(끝에 /)다
  private disk(repo: Repo, tree: Worktree): { files: Tree; nested: string[] } {
    const rules = this.ignoreRules(repo, tree)
    const files: Tree = {}
    const nested: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir).sort()) {
        if (name === ".git") continue
        const full = join(dir, name)
        const rel = relative(tree.dir, full).split(sep).join("/")
        const isDir = statSync(full).isDirectory()
        if (this.ignored(rules, rel, isDir)) continue
        if (isDir) {
          if (existsSync(join(full, ".git"))) nested.push(`${rel}/`)
          else walk(full)
        } else files[rel] = readFileSync(full, "utf8")
      }
    }
    walk(tree.dir)
    return { files, nested }
  }

  private writeTree(dir: string, from: Tree, to: Tree): void {
    // 실제 git 처럼 파일을 지워 비게 된 폴더도 지운다
    for (const path of Object.keys(from)) if (!(path in to)) removeFile(dir, path)
    for (const [path, text] of Object.entries(to)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
  }

  private treeOf(sha: string | undefined): Tree {
    return sha ? this.commit(sha).tree : {}
  }

  // ---- 명령 ----

  cmdInit(args: string[], cwd: string, all: string[]): GitResult {
    const bare = args.includes("--bare")
    const rest = args.filter((a) => a !== "-q" && a !== "--quiet" && a !== "--bare")
    const at = rest.indexOf("-b")
    const initial = at >= 0 ? rest.splice(at, 2)[1] : "main"
    if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) return unsupported(all)
    const dir = realish(rest[0] ? (isAbsolute(rest[0]) ? rest[0] : join(cwd, rest[0])) : cwd)
    if (this.repoAt(dir)) return ok()
    const common = bare ? dir : join(dir, ".git")
    this.newRepo(dir, common, bare, initial)
    return ok()
  }

  private newRepo(dir: string, common: string, bare: boolean, initial: string): Repo {
    mkdirSync(join(common, "info"), { recursive: true })
    const repo: Repo = {
      dir,
      common: realish(common),
      bare,
      objects: new Set(),
      refs: new Map(),
      symrefs: new Map(),
      remotes: new Map(),
      config: new Map([["core.bare", String(bare)]]),
      worktrees: [],
    }
    if (bare) repo.refs.set("HEAD", `refs/heads/${initial}`)
    else repo.worktrees.push({ dir, head: { branch: initial }, index: {}, reflog: [] })
    this.repos.push(repo)
    return repo
  }

  cmdRemote(args: string[], cwd: string, all: string[]): GitResult {
    const { repo } = this.locate(cwd)
    // 인자 없는 remote: 원격 이름을 이름순으로 낸다
    if (args.length === 0)
      return ok(
        [...repo.remotes.keys()]
          .sort(byteOrder)
          .map((name) => `${name}\n`)
          .join(""),
      )
    if (args[0] === "add" && args.length === 3) {
      if (repo.remotes.has(args[1])) return fail(3, `error: remote ${args[1]} already exists.\n`)
      repo.remotes.set(args[1], args[2])
      return ok()
    }
    if (args[0] === "get-url" && args.length === 2) {
      const url = repo.remotes.get(args[1])
      return url === undefined ? fail(2, `error: No such remote '${args[1]}'\n`) : ok(`${url}\n`)
    }
    // set-head <원격> <브랜치>: refs/remotes/<원격>/HEAD 가 그 원격 추적 브랜치를 가리키게 한다
    if (args[0] === "set-head" && args.length === 3) {
      const target = `refs/remotes/${args[1]}/${args[2]}`
      if (!repo.refs.has(target)) return fail(1, `error: Not a valid ref: ${target}\n`)
      repo.symrefs.set(`refs/remotes/${args[1]}/HEAD`, target)
      return ok()
    }
    if (args[0] === "set-url" && args.length === 3) {
      if (!repo.remotes.has(args[1])) return fail(2, `error: No such remote '${args[1]}'\n`)
      repo.remotes.set(args[1], args[2])
      return ok()
    }
    return unsupported(all)
  }

  cmdRevParse(args: string[], cwd: string, all: string[]): GitResult {
    const absolute = args.includes("--path-format=absolute")
    const rest = args.filter((a) => a !== "--path-format=absolute")
    if (rest[0] === "--verify" || (rest[0] === "-q" && rest[1] === "--verify")) {
      const quiet = rest.includes("--quiet") || rest.includes("-q")
      const revs = rest.filter((a) => !a.startsWith("-"))
      if (revs.length !== 1) return unsupported(all)
      let found: { repo: Repo; tree: Worktree | null }
      try {
        found = this.locate(cwd)
      } catch (error) {
        return (error as Refused).result
      }
      // <커밋>:<경로> 는 그 커밋의 파일 id 나 폴더의 트리 id 다
      const colon = revs[0].indexOf(":")
      const sha = colon > 0 ? this.objectAt(found.repo, found.tree, revs[0].slice(0, colon), revs[0].slice(colon + 1)) : this.resolveRev(found.repo, found.tree, revs[0])
      if (sha) return ok(`${sha}\n`)
      return fail(quiet ? 1 : 128, quiet ? "" : "fatal: Needed a single revision\n")
    }
    const { repo, tree } = this.locate(cwd)
    // @{u} 는 지금 브랜치가 따라가는 원격 추적 브랜치다. --abbrev-ref --symbolic-full-name 이면 그 이름(origin/x)을 낸다
    const upstreamForm = rest.length === 3 && rest[0] === "--abbrev-ref" && rest[1] === "--symbolic-full-name" && rest[2] === "@{u}"
    if (upstreamForm || (rest.length === 1 && rest[0] === "@{u}")) {
      const branch = tree && "branch" in tree.head ? tree.head.branch : null
      if (!branch) return fail(128, "fatal: HEAD does not point to a branch\n")
      const ref = this.upstreamOf(repo, branch)
      if (!ref) return fail(128, `fatal: no upstream configured for branch '${branch}'\n`)
      if (upstreamForm) return ok(`${ref.replace(/^refs\/(?:remotes|heads)\//, "")}\n`)
      return ok(`${this.mustResolve(repo, tree, ref)}\n`)
    }
    if (rest.length === 1 && rest[0] === "--show-toplevel") {
      if (!tree) return fail(128, "fatal: this operation must be run in a work tree\n")
      return ok(`${tree.dir}\n`)
    }
    if (rest.length === 1 && rest[0] === "--is-inside-work-tree") return ok(`${tree ? "true" : "false"}\n`)
    if (rest.length === 1 && rest[0] === "--is-shallow-repository") return ok(`${this.shallow.get(repo.common)?.size ? "true" : "false"}\n`)
    if (rest.length === 1 && rest[0] === "--git-common-dir") return ok(`${absolute || !tree || tree.dir !== repo.dir ? repo.common : ".git"}\n`)
    if (rest.length === 1 && rest[0] === "--absolute-git-dir") return ok(`${this.gitDirOf(repo, tree)}\n`)
    if (rest.length === 1 && rest[0] === "--git-dir") {
      const gitDir = this.gitDirOf(repo, tree)
      return ok(`${absolute || !tree || tree.dir !== cwd || gitDir !== join(repo.dir, ".git") ? gitDir : ".git"}\n`)
    }
    if (rest.length === 2 && rest[0] === "--git-path") {
      const path = join(repo.common, rest[1])
      return ok(`${absolute ? path : relative(cwd, path)}\n`)
    }
    if (rest.length === 2 && rest[0] === "--short") {
      const sha = this.mustResolve(repo, tree, rest[1])
      return ok(`${sha.slice(0, 7)}\n`)
    }
    if (rest.length === 2 && rest[0] === "--abbrev-ref" && rest[1] === "HEAD") {
      return ok(`${tree && "branch" in tree.head ? tree.head.branch : "HEAD"}\n`)
    }
    if (rest.length === 1 && rest[0].endsWith("^{tree}")) return ok(`${this.treeId(this.treeOf(this.mustResolve(repo, tree, rest[0].slice(0, -"^{tree}".length))))}\n`)
    if (rest.length === 1 && !rest[0].startsWith("-")) return ok(`${this.mustResolve(repo, tree, rest[0])}\n`)
    return unsupported(all)
  }

  // 커밋 안 경로의 객체 id. 파일이면 내용 id, 폴더면 트리 id, 없으면 undefined 다
  private objectAt(repo: Repo, tree: Worktree | null, rev: string, path: string): string | undefined {
    const sha = this.resolveRev(repo, tree, rev)
    if (!sha || !repo.objects.has(sha)) return undefined
    const files = this.treeOf(sha)
    const clean = path.replace(/\/$/, "")
    if (clean in files) return blobId(files[clean])
    const prefix = `${clean}/`
    const sub = Object.fromEntries(Object.entries(files).flatMap(([name, text]) => (name.startsWith(prefix) ? [[name.slice(prefix.length), text]] : [])))
    return Object.keys(sub).length ? this.treeId(sub) : undefined
  }

  // GIT_DIR 로 따로 둔 저장소. 작업 폴더(GIT_WORK_TREE)의 내용을 색인에 넣고 트리 id 를 내는 꼴(init, add -A ., write-tree)만 받는다.
  // 파일은 모두 100644 로 본다(실행 비트를 보지 않는다). 무시 규칙은 core.excludesFile 과 작업 폴더 맨 위 .gitignore 다
  private separateRepo(args: string[], cwd: string, all: string[]): GitResult {
    const gitDir = realish(resolve(cwd, this.callEnv.GIT_DIR as string))
    const rest = args.filter((a) => a !== "-q" && a !== "--quiet")
    if (rest.length === 1 && rest[0] === "init") {
      mkdirSync(gitDir, { recursive: true })
      this.separate.set(gitDir, {})
      return ok()
    }
    if (!this.separate.has(gitDir)) return fail(128, `fatal: not a git repository: '${this.callEnv.GIT_DIR}'\n`)
    if (rest.length === 3 && rest[0] === "add" && rest[1] === "-A" && rest[2] === ".") {
      const work = this.callEnv.GIT_WORK_TREE
      if (!work) return unsupported(all)
      const top = realish(resolve(cwd, work))
      const sources = [this.excludesFile, join(top, ".gitignore")].filter((file): file is string => !!file && existsSync(file))
      const rules = sources.flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith("#")),
      )
      const files: Tree = {}
      const walk = (dir: string) => {
        for (const name of readdirSync(dir).sort()) {
          if (name === ".git") continue
          const full = join(dir, name)
          const rel = relative(top, full).split(sep).join("/")
          const isDir = statSync(full).isDirectory()
          if (this.ignored(rules, rel, isDir)) continue
          if (isDir) walk(full)
          else files[rel] = readFileSync(full, "utf8")
        }
      }
      walk(top)
      this.separate.set(gitDir, files)
      return ok()
    }
    if (rest.length === 1 && rest[0] === "write-tree") return ok(`${this.treeId(this.separate.get(gitDir) as Tree)}\n`)
    return unsupported(all)
  }

  private gitDirOf(repo: Repo, tree: Worktree | null): string {
    if (!tree || tree.dir === repo.dir) return repo.common
    return join(repo.common, "worktrees", basename(tree.dir))
  }

  cmdCommit(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.worktreeOf(cwd)
    let message: string | undefined
    let allowEmpty = false
    let stageTracked = false
    // 짧은 옵션은 묶어 써도 된다(-qam <메시지>). m 은 묶음 끝에서만 다음 인자를 받는다
    const flags = args.flatMap((a) =>
      /^-[qanm]{2,}$/.test(a)
        ? a
            .slice(1)
            .split("")
            .map((c) => `-${c}`)
        : [a],
    )
    for (let i = 0; i < flags.length; i++) {
      const a = flags[i]
      if (a === "-m") message = flags[++i]
      else if (a === "-a") stageTracked = true
      else if (a === "--allow-empty") allowEmpty = true
      else if (a !== "-q" && a !== "--quiet" && a !== "--no-verify" && a !== "-n") return unsupported(all)
    }
    if (message === undefined) return unsupported(all)
    // -a 는 추적하는 파일의 수정과 삭제를 먼저 스테이징한다. 새 파일은 넣지 않는다
    if (stageTracked) {
      for (const path of Object.keys(tree.index)) {
        const file = join(tree.dir, path)
        if (existsSync(file)) tree.index[path] = readFileSync(file, "utf8")
        else delete tree.index[path]
      }
    }
    const parent = this.headSha(repo, tree)
    const before = this.treeOf(parent)
    if (!allowEmpty && JSON.stringify(sorted(before)) === JSON.stringify(sorted(tree.index))) {
      // 실제 git 은 이때 status 의 긴 꼴을 낸다. 가짜는 첫 줄과 끝 줄만 낸다(계약은 깨끗한 경우만 본다)
      const where = "branch" in tree.head ? `On branch ${tree.head.branch}` : `HEAD detached at ${tree.head.detached.slice(0, 7)}`
      return fail(1, "", `${where}\n${this.statusLines(repo, tree).length ? "no changes added to commit" : "nothing to commit, working tree clean"}\n`)
    }
    const sha = this.newCommit(parent ? [parent] : [], tree.index, message.endsWith("\n") ? message : `${message}\n`)
    repo.objects.add(sha)
    this.moveHead(repo, tree, sha)
    tree.reflog.push(`commit${parent ? "" : " (initial)"}: ${message.split("\n")[0]}`)
    return ok()
  }

  cmdAdd(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length === 0) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const files = this.disk(repo, tree).files
    if (args.length === 1 && (args[0] === "-A" || args[0] === "--all")) {
      tree.index = files
      return ok()
    }
    // -f 는 무시 규칙에 걸린 파일도 넣는다
    const force = args[0] === "-f" || args[0] === "--force"
    const paths = force ? args.slice(1) : args
    if (paths.length === 0 || paths.some((a) => a.startsWith("-"))) return unsupported(all)
    // 경로마다 디스크의 내용을 색인에 넣는다. 디스크에 없으면 색인에서 뺀다.
    // 폴더(`.` 포함)면 그 아래 파일을 모두 넣고, 디스크에서 사라진 그 아래 색인 항목을 뺀다
    for (const arg of paths) {
      const full = realish(isAbsolute(arg) ? arg : join(cwd, arg))
      const rel = relative(tree.dir, full).split(sep).join("/")
      const prefix = rel === "" ? "" : `${rel}/`
      const under = (path: string) => path.startsWith(prefix)
      if (force && existsSync(full) && statSync(full).isFile()) tree.index[rel] = readFileSync(full, "utf8")
      else if (rel in files) tree.index[rel] = files[rel]
      else if (rel in tree.index) delete tree.index[rel]
      // 폴더면 그 아래의 파일을 넣고, 디스크에서 없어진 파일은 색인에서 뺀다
      else if (Object.keys(files).some(under) || Object.keys(tree.index).some(under)) {
        for (const path of Object.keys(tree.index)) if (under(path) && !(path in files)) delete tree.index[path]
        for (const [path, text] of Object.entries(files)) if (under(path)) tree.index[path] = text
      } else return fail(128, `fatal: pathspec '${arg}' did not match any files\n`)
    }
    return ok()
  }

  // git rm [-r] [-q] <경로...>. 추적하는 파일을 디스크와 색인에서 함께 뺀다. 폴더는 -r 이 있어야 한다
  cmdRm(args: string[], cwd: string, all: string[]): GitResult {
    let recursive = false
    const paths: string[] = []
    for (const a of args) {
      if (a === "-q" || a === "--quiet") continue
      else if (a === "-r") recursive = true
      else if (a.startsWith("-")) return unsupported(all)
      else paths.push(a)
    }
    if (paths.length === 0) return unsupported(all)
    const { tree } = this.worktreeOf(cwd)
    const picked: string[] = []
    for (const arg of paths) {
      const rel = relative(tree.dir, realish(isAbsolute(arg) ? arg : join(cwd, arg)))
        .split(sep)
        .join("/")
      if (rel in tree.index) picked.push(rel)
      else {
        const under = Object.keys(tree.index).filter((path) => rel === "" || path.startsWith(`${rel}/`))
        if (under.length === 0) return fail(128, `fatal: pathspec '${arg}' did not match any files\n`)
        if (!recursive) return fail(128, `fatal: not removing '${arg}' recursively without -r\n`)
        picked.push(...under)
      }
    }
    for (const path of picked) {
      removeFile(tree.dir, path)
      delete tree.index[path]
    }
    return ok()
  }

  // git mv <원래 경로> <새 경로>. 추적하는 파일 하나를 디스크와 색인에서 함께 옮긴다
  cmdMv(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length !== 2 || args.some((a) => a.startsWith("-"))) return unsupported(all)
    const { tree } = this.worktreeOf(cwd)
    const [from, to] = args.map((arg) =>
      relative(tree.dir, realish(isAbsolute(arg) ? arg : join(cwd, arg)))
        .split(sep)
        .join("/"),
    )
    if (!(from in tree.index)) return fail(128, `fatal: not under version control, source=${from}, destination=${to}\n`)
    if (existsSync(join(tree.dir, to))) return fail(128, `fatal: destination exists, source=${from}, destination=${to}\n`)
    mkdirSync(dirname(join(tree.dir, to)), { recursive: true })
    writeFileSync(join(tree.dir, to), readFileSync(join(tree.dir, from)))
    rmSync(join(tree.dir, from))
    tree.index[to] = tree.index[from]
    delete tree.index[from]
    return ok()
  }

  cmdReset(args: string[], cwd: string, all: string[]): GitResult {
    const rest = args.filter((a) => a !== "-q" && a !== "--quiet")
    const { repo, tree } = this.worktreeOf(cwd)
    if (rest.length === 0) {
      tree.index = { ...this.treeOf(this.headSha(repo, tree)) }
      return ok()
    }
    // reset -- <경로...>: 그 경로의 색인을 HEAD 로 되돌린다(스테이징 취소). 작업 파일은 그대로다
    if (rest[0] === "--" && rest.length > 1) {
      const head = this.treeOf(this.headSha(repo, tree))
      for (const arg of rest.slice(1)) {
        const rel = relative(tree.dir, realish(isAbsolute(arg) ? arg : join(cwd, arg)))
          .split(sep)
          .join("/")
        const inside = (path: string) => path === rel || path.startsWith(`${rel}/`)
        for (const path of Object.keys(tree.index)) if (inside(path) && !(path in head)) delete tree.index[path]
        for (const [path, text] of Object.entries(head)) if (inside(path)) tree.index[path] = text
      }
      return ok()
    }
    if (rest[0] !== "--hard" || rest.length > 2) return unsupported(all)
    const rev = rest[1] ?? "HEAD"
    const sha = this.mustResolve(repo, tree, rev)
    const next = this.treeOf(sha)
    this.writeTree(tree.dir, this.disk(repo, tree).files, next)
    this.moveHead(repo, tree, sha)
    tree.index = { ...next }
    tree.reflog.push(`reset: moving to ${rev}`)
    return ok()
  }

  cmdBranch(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    const rest = args.filter((a) => a !== "-q" && a !== "--quiet")
    if (rest.length === 1 && rest[0] === "--show-current") return ok(tree && "branch" in tree.head ? `${tree.head.branch}\n` : "")
    // --remotes --contains <커밋>: 그 커밋을 담은 원격 추적 브랜치. 기호 참조(origin/HEAD)는 `-> <대상>` 을 붙인다
    if (rest.length === 3 && rest[0] === "--remotes" && rest[1] === "--contains") {
      const sha = this.mustResolve(repo, tree, rest[2])
      const short = (name: string) => name.slice("refs/remotes/".length)
      const rows: Array<[string, string]> = []
      for (const [name, tip] of repo.refs) if (name.startsWith("refs/remotes/") && this.reachable(repo, [tip]).has(sha)) rows.push([short(name), `  ${short(name)}\n`])
      for (const [name, target] of repo.symrefs) {
        const tip = repo.refs.get(target)
        if (name.startsWith("refs/remotes/") && tip && this.reachable(repo, [tip]).has(sha)) rows.push([short(name), `  ${short(name)} -> ${short(target)}\n`])
      }
      return ok(
        rows
          .sort(([x], [y]) => byteOrder(x, y))
          .map(([, line]) => line)
          .join(""),
      )
    }
    if (rest[0] === "-D" || rest[0] === "-d" || rest[0] === "--delete") {
      if (rest[0] === "--delete" || rest.length < 2) return unsupported(all)
      const safe = rest[0] === "-d"
      let out = ""
      let err = ""
      let code = 0
      for (const name of rest.slice(1)) {
        const sha = repo.refs.get(`refs/heads/${name}`)
        const holder = repo.worktrees.find((t) => "branch" in t.head && t.head.branch === name)
        if (!sha) {
          err += `error: branch '${name}' not found\n`
          code = 1
        } else if (holder) {
          err += `error: cannot delete branch '${name}' used by worktree at '${holder.dir}'\n`
          code = 1
        } else if (safe && !this.mergedForDelete(repo, tree, name, sha)) {
          err += `error: the branch '${name}' is not fully merged\nhint: If you are sure you want to delete it, run 'git branch -D ${name}'\nhint: Disable this message with "git config set advice.forceDeleteBranch false"\n`
          code = 1
        } else {
          repo.refs.delete(`refs/heads/${name}`)
          this.dropBranchConfig(repo, name)
          out += `Deleted branch ${name} (was ${sha.slice(0, 7)}).\n`
        }
      }
      return { code, stdout: out, stderr: err, timedOut: false }
    }
    if (rest[0] === "-m") {
      if (rest.length < 2 || rest.length > 3) return unsupported(all)
      const [from, to] = rest.length === 3 ? [rest[1], rest[2]] : [tree && "branch" in tree.head ? tree.head.branch : "", rest[1]]
      const sha = repo.refs.get(`refs/heads/${from}`)
      if (!sha) return fail(1, `error: refname refs/heads/${from} not found\nfatal: branch rename failed\n`)
      if (from === to) return ok()
      if (repo.refs.has(`refs/heads/${to}`)) return fail(128, `fatal: a branch named '${to}' already exists\n`)
      repo.refs.delete(`refs/heads/${from}`)
      repo.refs.set(`refs/heads/${to}`, sha)
      for (const [key, value] of Array.from(repo.config)) {
        if (!key.startsWith(`branch.${from}.`)) continue
        repo.config.delete(key)
        repo.config.set(`branch.${to}.${key.slice(`branch.${from}.`.length)}`, value)
      }
      for (const t of repo.worktrees) if ("branch" in t.head && t.head.branch === from) t.head = { branch: to }
      return ok()
    }
    if (rest[0] === "--unset-upstream") {
      if (rest.length > 2) return unsupported(all)
      const name = rest[1] ?? (tree && "branch" in tree.head ? tree.head.branch : "")
      if (!repo.config.has(`branch.${name}.merge`)) return fail(128, `fatal: branch '${name}' has no upstream information\n`)
      this.dropBranchConfig(repo, name)
      return ok()
    }
    const track = rest[0] === "--track"
    const plain = track ? rest.slice(1) : rest
    if (plain.length < 1 || plain.length > 2 || plain.some((a) => a.startsWith("-"))) return unsupported(all)
    if (repo.refs.has(`refs/heads/${plain[0]}`)) return fail(128, `fatal: a branch named '${plain[0]}' already exists\n`)
    const start = plain[1] ?? "HEAD"
    repo.refs.set(`refs/heads/${plain[0]}`, this.mustResolve(repo, tree, start))
    this.autoTrack(repo, plain[0], start)
    return ok()
  }

  // ---- 설정과 추적 브랜치 ----

  // 원격 추적 브랜치에서 만든 브랜치는 그 브랜치를 따라간다(branch.autoSetupMerge 의 기본값)
  private autoTrack(repo: Repo, branch: string, start: string): void {
    const ref = [start, `refs/${start}`, `refs/remotes/${start}`].find((name) => name.startsWith("refs/remotes/") && repo.refs.has(name))
    if (!ref) return
    const [, , remote, ...rest] = ref.split("/")
    repo.config.set(`branch.${branch}.remote`, remote)
    repo.config.set(`branch.${branch}.merge`, `refs/heads/${rest.join("/")}`)
  }

  private dropBranchConfig(repo: Repo, branch: string): void {
    for (const key of Array.from(repo.config.keys())) if (key.startsWith(`branch.${branch}.`)) repo.config.delete(key)
  }

  // 브랜치가 따라가는 원격 추적 참조. 설정이 없으면 null 이다
  // branch -d 가 지워도 되는가. upstream 이 있으면 그 원격 추적 브랜치에, 없으면 지금 HEAD 에 포함돼야 한다
  private mergedForDelete(repo: Repo, tree: Worktree | null, branch: string, sha: string): boolean {
    const upstream = this.upstreamOf(repo, branch)
    const reference = (upstream && repo.refs.get(upstream)) || this.headSha(repo, tree)
    return reference !== undefined && this.reachable(repo, [reference]).has(sha)
  }

  private upstreamOf(repo: Repo, branch: string): string | null {
    const remote = repo.config.get(`branch.${branch}.remote`)
    const merge = repo.config.get(`branch.${branch}.merge`)
    if (!remote || !merge) return null
    return remote === "." ? merge : `refs/remotes/${remote}/${merge.replace(/^refs\/heads\//, "")}`
  }

  // 지금 워크트리의 HEAD 를 sha 로 옮긴다. 브랜치에 있으면 그 브랜치가 움직인다
  private moveHead(repo: Repo, tree: Worktree, sha: string): void {
    if ("branch" in tree.head) repo.refs.set(`refs/heads/${tree.head.branch}`, sha)
    else tree.head = { detached: sha }
  }

  private configKey(key: string): string {
    const parts = key.split(".")
    if (parts.length < 2) return key.toLowerCase()
    return [parts[0].toLowerCase(), ...parts.slice(1, -1), parts[parts.length - 1].toLowerCase()].join(".")
  }

  cmdConfig(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    let get = false
    let bool = false
    let worktree = false
    let local = false
    let unset = false
    const plain: string[] = []
    for (const a of args) {
      if (a === "--get") get = true
      else if (a === "--type=bool" || a === "--bool") bool = true
      else if (a === "--worktree") worktree = true
      else if (a === "--local") local = true
      else if (a === "--unset") unset = true
      // 값이 하나뿐인 열쇠만 두므로 --replace-all 은 그냥 쓰기와 같다
      else if (a === "--replace-all") continue
      else if (a.startsWith("-")) return unsupported(all)
      else plain.push(a)
    }
    const perTree = repo.config.get("extensions.worktreeconfig") === "true"
    // worktreeConfig 를 켜지 않은 저장소에 워크트리가 여럿이면 --worktree 를 거절한다(실제 git 과 같다)
    if (worktree && repo.worktrees.length > 1 && !perTree) {
      return fail(
        128,
        'fatal: --worktree cannot be used with multiple working trees unless the config\nextension worktreeConfig is enabled. Please read "CONFIGURATION FILE"\nsection in "git help worktree" for details\n',
      )
    }
    // --worktree 는 확장이 켜졌으면 그 워크트리의 config.worktree, 꺼졌으면(워크트리 하나) 공유 설정이다
    const own = worktree && perTree && tree ? (tree.config ??= new Map()) : null
    const target = own ?? repo.config
    if (unset) {
      if (plain.length !== 1 || get) return unsupported(all)
      // 없는 열쇠를 지우면 실제 git 처럼 5 로 끝난다
      return target.delete(this.configKey(plain[0])) ? ok() : fail(5, "")
    }
    if (get || plain.length === 1) {
      if (plain.length !== 1) return unsupported(all)
      const key = this.configKey(plain[0])
      // 범위를 주지 않으면 워크트리 설정이 공유 설정을 덮는다
      const scoped = !worktree && !local && perTree ? tree?.config?.get(key) : undefined
      const value = scoped ?? target.get(key)
      if (value === undefined) return fail(1, "")
      return ok(`${bool ? (["true", "yes", "on", "1"].includes(value.toLowerCase()) ? "true" : "false") : value}\n`)
    }
    if (plain.length !== 2) return unsupported(all)
    target.set(this.configKey(plain[0]), plain[1])
    return ok()
  }

  cmdShowRef(args: string[], cwd: string, all: string[]): GitResult {
    const rest = args.filter((a) => a !== "--quiet" && a !== "-q")
    if (rest.length !== 2 || rest[0] !== "--verify" || !args.some((a) => a === "--quiet" || a === "-q")) return unsupported(all)
    const { repo } = this.locate(cwd)
    return repo.refs.has(rest[1]) ? ok() : fail(1, "")
  }

  // `--short <이름>` 과 `-q <이름>` 은 읽고, `<이름> <대상>` 은 쓴다. -q 는 기호 참조가 아니어도 말없이 1 로 끝난다
  cmdSymbolicRef(args: string[], cwd: string, all: string[]): GitResult {
    const { repo } = this.locate(cwd)
    if (args.length === 2 && !args[0].startsWith("-")) {
      repo.symrefs.set(args[0], args[1])
      return ok()
    }
    if (args.length !== 2 || (args[0] !== "--short" && args[0] !== "-q")) return unsupported(all)
    const target = repo.symrefs.get(args[1])
    if (!target) return args[0] === "-q" ? fail(1, "") : fail(128, `fatal: ref ${args[1]} is not a symbolic ref\n`)
    return ok(`${args[0] === "--short" ? shortRef(target) : target}\n`)
  }

  // update-ref <참조> <커밋> 과 update-ref -d <참조>
  cmdUpdateRef(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    if (args.length === 2 && args[0] === "-d") {
      repo.refs.delete(args[1])
      return ok()
    }
    if (args.length !== 2 || args.some((a) => a.startsWith("-")) || !args[0].startsWith("refs/")) return unsupported(all)
    repo.refs.set(args[0], this.mustResolve(repo, tree, args[1]))
    return ok()
  }

  // 가짜는 stash 를 두지 않는다. 목록은 늘 비었다
  cmdStash(args: string[], _cwd: string, all: string[]): GitResult {
    if (args[0] !== "list" || args.slice(1).some((a) => !a.startsWith("--format="))) return unsupported(all)
    this.locate(_cwd)
    return ok()
  }

  // ---- status, diff ----

  // allUntracked 는 --untracked-files=all 이다. 추적하지 않는 파일을 폴더째 묶지 않고 하나씩 낸다
  private statusLines(repo: Repo, tree: Worktree, allUntracked = false): string[] {
    const head = this.treeOf(this.headSha(repo, tree))
    const { files, nested } = this.disk(repo, tree)
    const lines = new Map<string, string>()
    for (const path of new Set([...Object.keys(head), ...Object.keys(tree.index), ...Object.keys(files)])) {
      const inHead = path in head
      const inIndex = path in tree.index
      const onDisk = path in files
      if (!inIndex && !inHead && onDisk) continue
      const x = !inHead && inIndex ? "A" : inHead && !inIndex ? "D" : inHead && head[path] !== tree.index[path] ? "M" : " "
      const y = inIndex && !onDisk ? "D" : inIndex && files[path] !== tree.index[path] ? "M" : " "
      if (x !== " " || y !== " ") lines.set(path, `${x}${y} ${path}`)
    }
    // 색인에 없는 파일은 그 폴더에 추적하는 파일이 없으면 폴더째(끝에 /) 보인다
    const tracked = Object.keys(tree.index)
    for (const path of Object.keys(files)) {
      if (path in tree.index) continue
      const parts = path.split("/")
      let shown = path
      for (let i = 1; i < parts.length && !allUntracked; i++) {
        const dir = parts.slice(0, i).join("/") + "/"
        if (!tracked.some((t) => t.startsWith(dir))) {
          shown = dir
          break
        }
      }
      lines.set(shown, `?? ${shown}`)
    }
    for (const dir of nested) lines.set(dir, `?? ${dir}`)
    return [...lines.keys()].sort().map((key) => lines.get(key)!)
  }

  cmdStatus(args: string[], cwd: string, all: string[]): GitResult {
    // --porcelain -z [--untracked-files=all]: 경로를 따옴표 없이 NUL 로 끝낸다. 색인의 이름 바꿈(내용이 같은 것)은 `R  <새 경로>\0<옛 경로>\0` 이다
    const rest = args.filter((a) => a !== "--untracked-files=all")
    if (rest.length === 2 && rest[0] === "--porcelain" && rest[1] === "-z") {
      const { repo, tree } = this.worktreeOf(cwd)
      const lines = this.statusLines(repo, tree, args.includes("--untracked-files=all"))
      const head = this.treeOf(this.headSha(repo, tree))
      const gone = lines.filter((line) => line[0] === "D").map((line) => line.slice(3))
      const renamed = new Map<string, string>()
      for (const line of lines) {
        const path = line.slice(3)
        if (line[0] !== "A") continue
        const from = gone.find((old) => ![...renamed.values()].includes(old) && head[old] === tree.index[path])
        if (from) renamed.set(path, from)
      }
      const sources = new Set(renamed.values())
      return ok(
        lines
          .filter((line) => !(line[0] === "D" && sources.has(line.slice(3))))
          .map((line) => (renamed.has(line.slice(3)) ? `R${line[1]} ${line.slice(3)}\0${renamed.get(line.slice(3))}\0` : `${line}\0`))
          .join(""),
      )
    }
    if (args.length !== 1 || args[0] !== "--porcelain") return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const lines = this.statusLines(repo, tree)
    return ok(lines.map((line) => `${line}\n`).join(""))
  }

  // 두 파일 묶음 사이의 차이. names 는 바뀐 경로(filter 의 종류만), patch 는 -U0 꼴의 패치다
  private changes(from: Tree, to: Tree, filter: string | null): Array<{ path: string; kind: "A" | "M" | "D" }> {
    const out: Array<{ path: string; kind: "A" | "M" | "D" }> = []
    for (const path of [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()) {
      const kind = !(path in from) ? "A" : !(path in to) ? "D" : from[path] !== to[path] ? "M" : null
      if (kind && (filter === null || filter.includes(kind))) out.push({ path, kind })
    }
    return out
  }

  // --name-status -z 의 이름 바꿈 꼴(--find-renames, -M). 지운 파일과 더한 파일의 내용이 같으면 이름 바꿈(R100)으로 묶는다. 실제 git 은 비슷한 내용도 묶지만 가짜는 같은 내용만 본다
  private nameStatusZ(from: Tree, to: Tree): string {
    const list = this.changes(from, to, null)
    const added = list.filter((c) => c.kind === "A")
    const renamed = new Map<string, string>()
    for (const gone of list.filter((c) => c.kind === "D")) {
      const match = added.find((c) => !renamed.has(c.path) && to[c.path] === from[gone.path])
      if (match) renamed.set(match.path, gone.path)
    }
    const sources = new Set(renamed.values())
    return list
      .filter((c) => !(c.kind === "D" && sources.has(c.path)))
      .map((c) => (renamed.has(c.path) ? `R100\0${renamed.get(c.path)}\0${c.path}\0` : `${c.kind}\0${c.path}\0`))
      .join("")
  }

  // --name-status 꼴. 줄마다 `<A|M|D>\t<경로>` 이고, 경로는 core.quotePath 를 끄지 않았으면 따옴표로 감싼다
  private nameStatus(from: Tree, to: Tree, filter: string | null): string {
    return this.changes(from, to, filter)
      .map((c) => `${c.kind}\t${this.rawPaths ? c.path : quotePath(c.path)}\n`)
      .join("")
  }

  private patch(from: Tree, to: Tree, asText = true): string {
    let text = ""
    for (const { path, kind } of this.changes(from, to, null)) {
      text += `diff --git a/${path} b/${path}\n`
      const [before, after] = [kind === "A" ? "" : from[path], kind === "D" ? "" : to[path]]
      // NUL 이 든 내용은 줄을 내지 않는다. asText 로 부르는 다른 꼴은 지금까지처럼 글로 본다
      if (!asText && (before.includes("\0") || after.includes("\0"))) {
        const mode = kind === "A" ? "new file mode 100644\n" : kind === "D" ? "deleted file mode 100644\n" : ""
        const ids = `${kind === "A" ? "0000000" : blob(before)}..${kind === "D" ? "0000000" : blob(after)}${kind === "M" ? " 100644" : ""}`
        text += `${mode}index ${ids}\nBinary files ${kind === "A" ? "/dev/null" : `a/${path}`} and ${kind === "D" ? "/dev/null" : `b/${path}`} differ\n`
        continue
      }
      if (kind === "A") text += `new file mode 100644\nindex 0000000..${blob(to[path])}\n--- /dev/null\n+++ b/${path}\n`
      else if (kind === "D") text += `deleted file mode 100644\nindex ${blob(from[path])}..0000000\n--- a/${path}\n+++ /dev/null\n`
      else text += `index ${blob(from[path])}..${blob(to[path])} 100644\n--- a/${path}\n+++ b/${path}\n`
      text += hunks(before, after)
    }
    return text
  }

  cmdDiff(args: string[], cwd: string, all: string[]): GitResult {
    const known = new Set([
      "--cached",
      "--staged",
      "-U0",
      "--text",
      "--no-textconv",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--name-only",
      "--name-status",
      "-z",
    ])
    const filter = args.find((a) => a.startsWith("--diff-filter="))?.slice("--diff-filter=".length) ?? null
    // 두 커밋 사이의 이름 목록(diff --name-only <a> <b>). <a>...<b> 는 두 커밋의 merge-base 와 <b> 사이다
    let revs = args.filter((a) => !a.startsWith("-"))
    const nameForm = args.includes("--name-only") || args.includes("--name-status")
    if (revs.length === 1 && revs[0].includes("...") && nameForm) {
      const { repo, tree } = this.locate(cwd)
      const [left, right] = revs[0].split("...").map((rev) => this.mustResolve(repo, tree, rev || "HEAD"))
      const base = this.mergeBase(repo, left, right)
      if (!base) return fail(128, "fatal: no merge base\n")
      revs = [base, right]
    }
    // 두 커밋 사이의 이름과 종류(--name-status -z). -M 이면 내용이 같은 지움과 더함을 이름 바꿈(R100)으로 묶는다
    if (revs.length === 2 && args.includes("--name-status") && args.includes("-z") && !args.includes("--cached") && !args.includes("--staged")) {
      const flags = args.filter((a) => a.startsWith("-"))
      if (flags.some((a) => !["--name-status", "-z", "--no-renames", "-M", "--find-renames"].includes(a))) return unsupported(all)
      const { repo, tree } = this.locate(cwd)
      const [from, to] = revs.map((rev) => this.treeOf(this.mustResolve(repo, tree, rev)))
      if (flags.includes("-M") || flags.includes("--find-renames")) return ok(this.nameStatusZ(from, to))
      return ok(
        this.changes(from, to, null)
          .map((c) => `${c.kind}\0${c.path}\0`)
          .join(""),
      )
    }
    // 두 커밋 사이의 이름 목록(diff --name-only <a> <b>)과 이름 상태(diff --name-status <a> <b>). merge-tree 와 write-tree 가 낸 트리 id 도 받는다
    const listed = args.includes("--name-only") || args.includes("--name-status")
    if (revs.length === 2 && listed && !args.includes("--cached") && !args.includes("--staged")) {
      if (args.some((a) => a.startsWith("-") && !known.has(a) && !a.startsWith("--diff-filter="))) return unsupported(all)
      const { repo, tree } = this.locate(cwd)
      const [from, to] = revs.map((rev) => this.trees.get(rev) ?? this.treeOf(this.mustResolve(repo, tree, rev)))
      if (args.includes("--name-status")) return ok(this.nameStatus(from, to, filter))
      const end = args.includes("-z") ? "\0" : "\n"
      return ok(
        this.changes(from, to, filter)
          .map((c) => `${c.path}${end}`)
          .join(""),
      )
    }
    // 커밋 하나와 작업 트리의 이름 목록(diff --name-only [--no-renames] [--diff-filter=X] [-z] <커밋>). 작업 트리는 색인에 있는 파일의 디스크 내용이다
    if (revs.length === 1 && args.includes("--name-only") && !args.includes("--") && !args.includes("--cached") && !args.includes("--staged")) {
      if (args.some((a) => a.startsWith("-") && !["--name-only", "--no-renames", "-z"].includes(a) && !a.startsWith("--diff-filter="))) return unsupported(all)
      const { repo, tree } = this.worktreeOf(cwd)
      const from = this.treeOf(this.mustResolve(repo, tree, revs[0]))
      const work: Tree = {}
      for (const path of Object.keys(tree.index)) if (existsSync(join(tree.dir, path))) work[path] = readFileSync(join(tree.dir, path), "utf8")
      const end = args.includes("-z") ? "\0" : "\n"
      return ok(
        this.changes(from, work, filter)
          .map((c) => `${c.path}${end}`)
          .join(""),
      )
    }
    // 커밋 하나와 작업 트리(diff [--quiet] [-U0] <커밋> -- <경로...>). 작업 트리는 색인에 있는 파일의 디스크 내용이다
    const dash = args.indexOf("--")
    if (dash >= 0 && !args.includes("--cached") && !args.includes("--staged")) {
      const head = args.slice(0, dash)
      const flags = head.filter((a) => a.startsWith("-"))
      const commits = head.filter((a) => !a.startsWith("-"))
      // 두 커밋 사이의 한 경로 패치(diff -U0 [--no-renames] <a> <b> -- <경로...>). 경로는 저장소 최상위 기준이다. merge-tree 와 write-tree 가 낸 트리 id 도 받는다
      if (commits.length === 2) {
        if (!flags.includes("-U0") || flags.some((a) => !["-U0", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv"].includes(a))) return unsupported(all)
        const { repo, tree } = this.locate(cwd)
        const specs = args.slice(dash + 1)
        const pick = (files: Tree) => Object.fromEntries(Object.entries(files).filter(([path]) => specs.some((spec) => path === spec || path.startsWith(`${spec.replace(/\/$/, "")}/`))))
        const [from, to] = commits.map((rev) => pick(this.trees.get(rev) ?? this.treeOf(this.mustResolve(repo, tree, rev))))
        return ok(this.patch(from, to, false))
      }
      const passive = ["--no-color", "--no-ext-diff", "--text", "--no-textconv"]
      if (commits.length !== 1 || flags.some((a) => a !== "--quiet" && a !== "-U0" && !passive.includes(a))) return unsupported(all)
      const { repo, tree } = this.worktreeOf(cwd)
      const scopes = args.slice(dash + 1).map((spec) => relative(tree.dir, resolve(cwd, spec)).split(sep).join("/"))
      const inScope = (path: string) => scopes.length === 0 || scopes.some((scope) => scope === "" || path === scope || path.startsWith(`${scope}/`))
      const pick = (files: Tree) => Object.fromEntries(Object.entries(files).filter(([path]) => inScope(path)))
      const from = pick(this.treeOf(this.mustResolve(repo, tree, commits[0])))
      const work: Tree = {}
      for (const path of Object.keys(tree.index)) if (existsSync(join(tree.dir, path))) work[path] = readFileSync(join(tree.dir, path), "utf8")
      const to = pick(work)
      if (flags.includes("--quiet")) return this.changes(from, to, null).length ? fail(1, "") : ok()
      if (!flags.includes("-U0")) return unsupported(all)
      return ok(this.patch(from, to))
    }
    if (!args.includes("--cached") && !args.includes("--staged")) return unsupported(all)
    // 색인과 HEAD 의 이름과 종류(--name-status -z --find-renames). 이름 바꿈은 내용이 같은 것만 R100 으로 짝짓는다
    const statusForm = args.filter((a) => a !== "--staged" && a !== "--cached")
    if (statusForm.length === 3 && statusForm.includes("--name-status") && statusForm.includes("-z") && statusForm.includes("--find-renames")) {
      const { repo, tree } = this.worktreeOf(cwd)
      return ok(this.nameStatusZ(this.treeOf(this.headSha(repo, tree)), tree.index))
    }
    if (args.some((a) => !known.has(a) && !a.startsWith("--diff-filter="))) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const head = this.treeOf(this.headSha(repo, tree))
    if (args.includes("--name-only")) {
      const end = args.includes("-z") ? "\0" : "\n"
      return ok(
        this.changes(head, tree.index, filter)
          .map((c) => `${c.path}${end}`)
          .join(""),
      )
    }
    if (!args.includes("-U0")) return unsupported(all)
    return ok(this.patch(head, tree.index))
  }

  // ---- log, show, cat-file ----

  cmdLog(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    let format: string | null = null
    let limit = Infinity
    let nameOnly = false
    let nameStatus = false
    // -c. 병합 커밋은 모든 부모와 다른 파일만 낸다
    let combined = false
    let separated = false
    let firstParent = false
    let reverse = false
    let patch = false
    let zero = false
    let filter: string | null = null
    const include: string[] = []
    const exclude: string[] = []
    let not = false
    let grep: string | null = null
    let fixed = false
    // -- 뒤 경로. 주면 그 경로 아래에서 바뀐(--diff-filter 가 있으면 그 종류로 바뀐) 커밋만 낸다
    let scopes: string[] | null = null
    const passive = new Set(["-U0", "--text", "--no-textconv", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--diff-merges=first-parent", "--full-history"])
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === "--") {
        const top = tree ? tree.dir : repo.dir
        scopes = args.slice(i + 1).map((spec) => relative(top, resolve(cwd, spec)).split(sep).join("/"))
        break
      }
      if (a === "--all") {
        include.push(...new Set(repo.refs.values()))
        const head = this.headSha(repo, tree)
        if (head) include.push(head)
      } else if (a.startsWith("--format=") || a.startsWith("--pretty=format:")) {
        format = a.slice(a.indexOf(a.startsWith("--format=") ? "=" : ":") + 1)
        // --pretty=format: 은 커밋 사이에 빈 줄을 넣고, --format= 은 넣지 않는다
        separated = a.startsWith("--pretty=format:")
      } else if (a === "-1") limit = 1
      else if (a === "-n") limit = Number(args[++i])
      else if (a === "--name-only") nameOnly = true
      else if (a === "--name-status") nameStatus = true
      else if (a === "-c") combined = true
      else if (a === "--first-parent") firstParent = true
      else if (a === "--reverse") reverse = true
      else if (a === "-p") patch = true
      else if (a === "-z") zero = true
      else if (a.startsWith("--diff-filter=")) filter = a.slice("--diff-filter=".length)
      else if (a === "--not") not = !not
      else if (a === "-F" || a === "--fixed-strings") fixed = true
      else if (a.startsWith("--grep=")) grep = a.slice("--grep=".length)
      else if (a === "--remotes" || a.startsWith("--remotes=")) {
        const prefix = a === "--remotes" ? "refs/remotes/" : `refs/remotes/${a.slice("--remotes=".length)}/`
        const shas = [...repo.refs].filter(([name]) => name.startsWith(prefix)).map(([, sha]) => sha)
        ;(not ? exclude : include).push(...shas)
      } else if (passive.has(a)) continue
      else if (a.startsWith("-")) return unsupported(all)
      else if (a.includes("..")) {
        const [from, to] = a.split("..")
        exclude.push(this.mustResolve(repo, tree, from || "HEAD"))
        include.push(this.mustResolve(repo, tree, to || "HEAD"))
      } else (not ? exclude : include).push(this.mustResolve(repo, tree, a))
    }
    if (format === null) return unsupported(all)
    if (include.length === 0) include.push(this.mustResolve(repo, tree, "HEAD"))
    // %S(커밋에 닿은 참조 이름). 참조 끝 커밋이 먼저 자기 참조 이름을 받고(이름순, HEAD 는 끝), 부모는 처음 닿은 자식의 이름을 받는다
    const sources = new Map<string, string>()
    if (format.includes("%S")) {
      const tips: Array<[string, string]> = [...repo.refs].filter(([name]) => name.startsWith("refs/")).sort(([x], [y]) => byteOrder(x, y))
      const head = this.headSha(repo, tree)
      if (head) tips.push(["HEAD", head])
      for (const [name, sha] of tips) if (include.includes(sha) && !sources.has(sha)) sources.set(sha, name)
      for (const sha of this.newestFirst([...this.reachable(repo, include)])) {
        for (const parent of this.commit(sha).parents) if (!sources.has(parent) && sources.has(sha)) sources.set(parent, sources.get(sha)!)
      }
    }
    const hidden = this.reachable(repo, exclude)
    // git log --grep 은 정규식을 받는 옵션이라 호출자가 준 정규식을 그대로 쓰는 것이 본래 동작이다.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const matches = (message: string) => grep === null || (fixed ? message.includes(grep) : new RegExp(grep).test(message))
    const inScope = (path: string) => scopes!.some((scope) => pathspecMatch(scope, path))
    const touches = (sha: string) => {
      if (scopes === null) return true
      const c = this.commit(sha)
      return this.changes(this.treeOf(c.parents[0]), c.tree, filter).some((x) => inScope(x.path))
    }
    const walked = firstParent ? this.firstParents(repo, include) : this.reachable(repo, include)
    const order = this.newestFirst([...walked].filter((sha) => !hidden.has(sha) && matches(this.commit(sha).message) && touches(sha))).slice(0, limit)
    if (reverse) order.reverse()
    let out = ""
    for (const sha of order) {
      const c = this.commit(sha)
      const header = expand(format, c, sources.get(sha) ?? "")
      const parent = this.treeOf(c.parents[0])
      // 실제 git: 병합 커밋은 --diff-merges 없이 이름을 내지 않는다. 빈 형식이면 커밋 사이에 빈 줄이 없다.
      // 머리 줄이 있고 -z 가 아니면 머리 줄과 이름 사이에 빈 줄이 있다. 경로를 주면 그 아래 변경만 낸다
      if (nameStatus) {
        const entries = c.parents.length < 2 ? this.changes(parent, c.tree, filter).filter((x) => scopes === null || inScope(x.path)) : []
        out += header ? `${header}\n${entries.length ? "\n" : ""}` : ""
        out += entries.map((x) => `${x.kind}\t${this.rawPaths ? x.path : quotePath(x.path)}\n`).join("")
      } else if (nameOnly) {
        const names = this.changes(parent, c.tree, filter)
          .filter((x) => scopes === null || inScope(x.path))
          .filter((x) => !combined || c.parents.every((sha) => this.treeOf(sha)[x.path] !== c.tree[x.path]))
          .map((x) => x.path)
        out += header ? `${header}${zero ? "\0" : names.length ? "\n\n" : "\n"}` : ""
        out += names.map((n) => `${n}${zero ? "\0" : "\n"}`).join("")
        if (!zero && names.length && separated) out += "\n"
      } else if (patch) {
        const text = this.patch(parent, c.tree)
        out += header ? `${header}\n` : ""
        if (text) out += `${header ? "\n" : ""}${text}`
      } else out += `${header}${zero ? "\0" : "\n"}`
    }
    if (nameOnly && !zero) out = out.replace(/\n\n$/, "\n")
    return ok(out)
  }

  cmdShow(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length !== 1 || !args[0].includes(":")) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const [rev, written] = [args[0].slice(0, args[0].indexOf(":")), args[0].slice(args[0].indexOf(":") + 1)]
    const path = this.revPath(tree, cwd, written)
    // :<경로> 는 색인(스테이징)의 내용이다
    if (rev === "" && tree) {
      const staged = tree.index[path]
      return staged === undefined ? fail(128, `fatal: path '${path}' does not exist (neither on disk nor in the index)\n`) : ok(staged)
    }
    const sha = this.resolveRev(repo, tree, rev)
    if (!sha) return fail(128, `fatal: invalid object name '${rev}'.\n`)
    const text = this.commit(sha).tree[path]
    if (text === undefined) return fail(128, `fatal: path '${path}' does not exist in '${rev}'\n`)
    return ok(text)
  }

  cmdCatFile(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length === 2 && args[0] === "-t") return this.cmdCatFileType(args[1], cwd)
    if (args.length !== 2 || args[0] !== "-e") return unsupported(all)
    if (args[1].includes(":")) {
      const found = this.cmdCatFileType(args[1], cwd)
      return found.code === 0 ? ok() : found
    }
    const { repo, tree } = this.locate(cwd)
    const sha = this.resolveRev(repo, tree, args[1])
    if (sha && repo.objects.has(sha)) return ok()
    return fail(128, `fatal: Not a valid object name ${args[1]}\n`)
  }

  cmdCheckIgnore(args: string[], cwd: string, all: string[]): GitResult {
    if (args.includes("--stdin")) return this.checkIgnoreStdin(args, cwd, all)
    if (args.length === 2 && args[0] === "-v") return this.checkIgnoreVerbose(args[1], cwd)
    const rest = args.filter((a) => a !== "-q" && a !== "--quiet" && a !== "--no-index")
    if (rest.length !== 1 || !args.includes("-q")) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const full = isAbsolute(rest[0]) ? rest[0] : join(cwd, rest[0])
    const rel = relative(tree.dir, realish(full)).split(sep).join("/")
    return this.ignored(this.ignoreRules(repo, tree), rel, rest[0].endsWith("/")) ? ok() : fail(1, "")
  }

  // check-ignore -v <경로>. 걸린 마지막 규칙의 `출처:줄:규칙<TAB>경로` 를 낸다. 걸리지 않으면 1 이다
  private checkIgnoreVerbose(path: string, cwd: string): GitResult {
    const { repo, tree } = this.worktreeOf(cwd)
    const rel = relative(tree.dir, realish(isAbsolute(path) ? path : join(cwd, path)))
      .split(sep)
      .join("/")
    // 색인에 있는 파일은 무시 규칙에 걸려도 무시하지 않는다(--no-index 가 없을 때의 git)
    const hit =
      rel in tree.index
        ? undefined
        : this.ignoreRows(repo, tree)
            .filter((row) => this.ignored([row.rule], rel, path.endsWith("/")))
            .at(-1)
    if (!hit) return fail(1, "")
    const source = relative(cwd, hit.file).split(sep).join("/")
    return ok(`${source}:${hit.line}:${hit.rule}\t${path}\n`)
  }

  // check-ignore -z --stdin. 표준 입력의 NUL 로 끝난 경로 가운데 무시하는 것을 받은 그대로 NUL 로 끝내 낸다. 색인에 있는 파일은 빼고, 하나도 없으면 1 이다
  private checkIgnoreStdin(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length !== 2 || !args.includes("-z")) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const rules = this.ignoreRules(repo, tree)
    const hits = this.callInput
      .split("\0")
      .filter(Boolean)
      .filter((path) => {
        const rel = relative(tree.dir, resolve(cwd, path)).split(sep).join("/")
        return !(rel in tree.index) && this.ignored(rules, rel, path.endsWith("/"))
      })
    return hits.length ? ok(hits.map((path) => `${path}\0`).join("")) : fail(1, "")
  }

  // ---- 원격 ----

  cmdLsRemote(args: string[], cwd: string, all: string[]): GitResult {
    // --symref <원격> HEAD: 원격 HEAD 가 가리키는 브랜치(`ref: <참조>\tHEAD`)와 그 커밋을 낸다
    if (args.length === 3 && args[0] === "--symref" && args[2] === "HEAD") {
      const { repo } = this.locate(cwd)
      const { remote } = this.remoteRepo(repo, args[1])
      const first = remote.worktrees[0]
      const target = remote.bare ? remote.refs.get("HEAD") : first && "branch" in first.head ? `refs/heads/${first.head.branch}` : undefined
      const sha = target ? remote.refs.get(target) : first && "detached" in first.head ? first.head.detached : undefined
      return ok(`${target && sha ? `ref: ${target}\tHEAD\n` : ""}${sha ? `${sha}\tHEAD\n` : ""}`)
    }
    const heads = args.includes("--heads")
    const rest = args.filter((a) => a !== "-q" && a !== "--quiet" && a !== "--heads")
    if (rest.length < 1 || rest.some((a) => a.startsWith("-"))) return unsupported(all)
    // 주소나 경로를 주면 저장소 밖에서도 읽는다(실제 git 과 같다)
    let repo: Repo | null = null
    try {
      repo = this.locate(cwd).repo
    } catch (error) {
      if (!(error instanceof Refused) || this.urlDir(rest[0]) === undefined) throw error
    }
    const { remote } = this.remoteRepo(repo, rest[0])
    const patterns = rest.slice(1)
    const rows = [...remote.refs].filter(([name]) => name.startsWith(heads ? "refs/heads/" : "refs/") && (patterns.length === 0 || patterns.some((p) => name === p || name.endsWith(`/${p}`))))
    return ok(
      rows
        .sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([name, sha]) => `${sha}\t${name}\n`)
        .join(""),
    )
  }

  cmdPush(args: string[], cwd: string, all: string[]): GitResult {
    let upstream = false
    let remove = false
    let force = false
    // --force-with-lease=<참조>:<기대 값>. 원격의 그 참조가 기대 값과 다르면 거절한다
    const lease: string[] = []
    const rest: string[] = []
    for (const a of args) {
      if (a === "-q" || a === "--quiet") continue
      else if (a === "-u" || a === "--set-upstream") upstream = true
      else if (a === "-d" || a === "--delete") remove = true
      else if (a === "-f" || a === "--force") force = true
      else if (a.startsWith("--force-with-lease=")) lease.push(a.slice("--force-with-lease=".length))
      else if (a.startsWith("-")) return unsupported(all)
      else rest.push(a)
    }
    const { repo, tree } = this.locate(cwd)
    // 인자 없는 push 는 지금 브랜치를 따라가는 원격 브랜치로 보낸다
    if (rest.length === 0 && !remove) {
      const branch = tree && "branch" in tree.head ? tree.head.branch : null
      const remoteName = branch ? repo.config.get(`branch.${branch}.remote`) : undefined
      const merge = branch ? repo.config.get(`branch.${branch}.merge`) : undefined
      if (!branch) return fail(128, "fatal: You are not currently on a branch.\n")
      if (!remoteName || !merge)
        return fail(
          128,
          `fatal: The current branch ${branch} has no upstream branch.\nTo push the current branch and set the remote as upstream, use\n\n    git push --set-upstream origin ${branch}\n\nTo have this happen automatically for branches without a tracking\nupstream, see 'push.autoSetupRemote' in 'git help config'.\n\n`,
        )
      rest.push(remoteName, `refs/heads/${branch}:${merge}`)
    }
    // :dst 는 그 원격 브랜치를 지운다
    if (!remove && rest.length === 2 && rest[1].startsWith(":")) {
      remove = true
      rest[1] = rest[1].slice(1)
    }
    if (rest.length < 2 || (!remove && rest.length !== 2)) return unsupported(all)
    const { url, remote } = this.remoteRepo(repo, rest[0])
    for (const item of lease) {
      const [ref, expect] = item.split(":")
      const name = ref.startsWith("refs/") ? ref : `refs/heads/${ref}`
      if (expect !== undefined && (remote.refs.get(name) ?? "") !== (expect ? (this.resolveRev(repo, tree, expect) ?? expect) : "")) {
        return fail(1, `To ${url}\n ! [rejected]        ${name.replace(/^refs\/heads\//, "")} (stale info)\nerror: failed to push some refs to '${url}'\n`)
      }
    }
    if (remove) {
      let err = ""
      for (const name of rest.slice(1)) {
        const dst = name.startsWith("refs/") ? name : `refs/heads/${name}`
        if (!remote.refs.has(dst)) {
          err += `error: unable to delete '${name}': remote ref does not exist\n`
          continue
        }
        remote.refs.delete(dst)
        if (dst.startsWith("refs/heads/")) repo.refs.delete(`refs/remotes/${rest[0]}/${dst.slice("refs/heads/".length)}`)
      }
      return err ? fail(1, `${err}error: failed to push some refs to '${url}'\n`) : ok()
    }
    const [srcName, dstName] = rest[1].includes(":") ? rest[1].split(":") : [rest[1], rest[1] === "HEAD" && tree && "branch" in tree.head ? tree.head.branch : rest[1]]
    const src = this.resolveRev(repo, tree, srcName)
    if (!src) return fail(1, `error: src refspec ${srcName} does not match any\nerror: failed to push some refs to '${url}'\n`)
    const dst = dstName.startsWith("refs/") ? dstName : `refs/heads/${dstName}`
    const old = remote.refs.get(dst)
    const short = dst.replace(/^refs\/heads\//, "")
    if (!force && old && old !== src && !this.reachable(repo, [src]).has(old)) {
      const why = repo.objects.has(old) ? "non-fast-forward" : "fetch first"
      const hint =
        why === "fetch first"
          ? "hint: Updates were rejected because the remote contains work that you do not\nhint: have locally. This is usually caused by another repository pushing to\nhint: the same ref. If you want to integrate the remote changes, use\nhint: 'git pull' before pushing again.\n"
          : "hint: Updates were rejected because a pushed branch tip is behind its remote\nhint: counterpart. If you want to integrate the remote changes, use 'git pull'\nhint: before pushing again.\n"
      return fail(
        1,
        `To ${url}\n ! [rejected]        ${srcName} -> ${short} (${why})\nerror: failed to push some refs to '${url}'\n${hint}hint: See the 'Note about fast-forwards' in 'git push --help' for details.\n`,
      )
    }
    this.copyObjects(repo, remote, src)
    remote.refs.set(dst, src)
    if (dst.startsWith("refs/heads/")) repo.refs.set(`refs/remotes/${rest[0]}/${short}`, src)
    // -u 는 보낸 로컬 브랜치가 그 원격 브랜치를 따라가게 한다
    const local =
      srcName === "HEAD"
        ? tree && "branch" in tree.head
          ? tree.head.branch
          : null
        : repo.refs.has(`refs/heads/${srcName.replace(/^refs\/heads\//, "")}`)
          ? srcName.replace(/^refs\/heads\//, "")
          : null
    if (upstream && local && dst.startsWith("refs/heads/")) {
      repo.config.set(`branch.${local}.remote`, rest[0])
      repo.config.set(`branch.${local}.merge`, dst)
    }
    return ok()
  }

  // 원격의 모든 브랜치를 받을 때(참조를 주지 않거나 --all) refs/remotes/<원격>/HEAD 가 없으면 원격 HEAD 를 따라 만든다(git 2.48 부터의 fetch.followRemoteHEAD=create)
  cmdFetch(args: string[], cwd: string, all: string[]): GitResult {
    // --all 은 원격마다 받는다
    if (args.includes("--all")) {
      const rest = args.filter((a) => a !== "--all")
      if (rest.some((a) => !["-q", "--quiet", "--prune", "-p"].includes(a))) return unsupported(all)
      const { repo } = this.locate(cwd)
      for (const name of [...repo.remotes.keys()].sort()) {
        const done = this.cmdFetch([...rest, name], cwd, all)
        if (done.code !== 0) return done
      }
      return ok()
    }
    const prune = args.includes("--prune") || args.includes("-p")
    // --depth <n> 은 끝에서 n 세대까지만 받는다(shallow)
    const at = args.indexOf("--depth")
    const depth = at >= 0 ? Number(args[at + 1]) : undefined
    if (depth !== undefined && !(depth > 0)) return unsupported(all)
    const rest = args.filter((a, i) => a !== "-q" && a !== "--quiet" && a !== "--prune" && a !== "-p" && (at < 0 || (i !== at && i !== at + 1)))
    if (rest.length < 1 || rest.length > 2 || rest.some((a) => a.startsWith("-"))) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const { remote } = this.remoteRepo(repo, rest[0])
    if (rest.length === 1) {
      // 원격의 모든 브랜치를 원격 추적 브랜치로 받는다. --prune 은 원격에 없는 추적 브랜치를 지운다
      const prefix = `refs/remotes/${rest[0]}/`
      for (const [name, sha] of remote.refs) {
        if (!name.startsWith("refs/heads/")) continue
        this.copyObjects(remote, repo, sha)
        repo.refs.set(`${prefix}${name.slice("refs/heads/".length)}`, sha)
      }
      if (prune) for (const name of Array.from(repo.refs.keys())) if (name.startsWith(prefix) && !remote.refs.has(`refs/heads/${name.slice(prefix.length)}`)) repo.refs.delete(name)
      const first = remote.worktrees[0]
      const remoteHead = remote.bare ? remote.refs.get("HEAD") : first && "branch" in first.head ? `refs/heads/${first.head.branch}` : undefined
      if (remoteHead?.startsWith("refs/heads/") && remote.refs.has(remoteHead) && !repo.symrefs.has(`${prefix}HEAD`))
        repo.symrefs.set(`${prefix}HEAD`, `${prefix}${remoteHead.slice("refs/heads/".length)}`)
      return ok()
    }
    // 앞의 + 는 빨리 감기가 아니어도 받으라는 뜻이다. 가짜는 늘 덮어쓰므로 떼고 읽는다
    const refspec = rest[1].replace(/^\+/, "")
    const [srcSpec, dstSpec] = refspec.includes(":") ? refspec.split(":") : [refspec, null]
    const name = srcSpec.startsWith("refs/") ? srcSpec : `refs/heads/${srcSpec}`
    const sha = remote.refs.get(name) ?? (/^[0-9a-f]{40}$/.test(srcSpec) && remote.objects.has(srcSpec) ? srcSpec : undefined)
    if (!sha) return fail(128, `fatal: couldn't find remote ref ${srcSpec}\n`)
    this.copyObjects(remote, repo, sha, depth)
    if (name.startsWith("refs/heads/") && remote.refs.has(name)) repo.refs.set(`refs/remotes/${rest[0]}/${name.slice("refs/heads/".length)}`, sha)
    // src:dst 는 받은 끝을 로컬 참조 dst 에 둔다
    if (dstSpec) repo.refs.set(dstSpec.startsWith("refs/") ? dstSpec : `refs/heads/${dstSpec}`, sha)
    // FETCH_HEAD 는 워크트리마다 둔다. bare 저장소에서 부르면 첫 워크트리 칸이 없어 기억하지 않는다
    const target = tree ?? repo.worktrees[0]
    if (target) target.fetchHead = sha
    return ok()
  }

  // ---- worktree ----

  // 목록 순서. 주 워크트리가 먼저이고 연결 워크트리는 이름(.git/worktrees 아래 폴더 이름) 순이다(실제 git 과 같다)
  private listed(repo: Repo): Worktree[] {
    const main = repo.bare ? [] : repo.worktrees.slice(0, 1)
    const linked = repo.worktrees.slice(main.length).sort((x, y) => (basename(x.dir) < basename(y.dir) ? -1 : 1))
    return [...main, ...linked]
  }

  cmdWorktree(args: string[], cwd: string, all: string[]): GitResult {
    const { repo } = this.locate(cwd)
    const sub = args[0]
    const rest = args.slice(1).filter((a) => a !== "-q" && a !== "--quiet")
    if (sub === "list" && rest.length === 2 && rest.includes("--porcelain") && rest.includes("-z")) {
      const blocks: string[] = []
      if (repo.bare) blocks.push(`worktree ${repo.dir}\0bare\0`)
      for (const tree of this.listed(repo)) {
        const sha = this.headSha(repo, tree)
        const head = "branch" in tree.head ? `branch refs/heads/${tree.head.branch}` : "detached"
        blocks.push(`worktree ${tree.dir}\0HEAD ${sha ?? "0".repeat(40)}\0${head}\0${existsSync(tree.dir) ? "" : `prunable ${PRUNABLE}\0`}`)
      }
      return ok(blocks.map((b) => `${b}\0`).join(""))
    }
    if (sub === "prune") {
      if (rest.some((a) => !["-v", "--verbose", "-n", "--dry-run"].includes(a))) return unsupported(all)
      const verbose = rest.includes("-v") || rest.includes("--verbose")
      const dry = rest.includes("-n") || rest.includes("--dry-run")
      // 폴더가 사라진 연결 워크트리를 목록에서 뺀다. -n 은 알리기만 한다. 알림은 stderr 다(실제 git 과 같다)
      let err = ""
      for (const tree of repo.worktrees.slice(1)) {
        if (existsSync(tree.dir)) continue
        if (verbose || dry) err += `Removing worktrees/${basename(tree.dir)}: ${PRUNABLE}\n`
        if (dry) continue
        repo.worktrees.splice(repo.worktrees.indexOf(tree), 1)
        rmSync(join(repo.common, "worktrees", basename(tree.dir)), { recursive: true, force: true })
      }
      return ok("", err)
    }
    if (sub === "list" && rest.length === 1 && rest[0] === "--porcelain") {
      const blocks: string[] = []
      if (repo.bare) blocks.push(`worktree ${repo.dir}\nbare\n`)
      for (const tree of this.listed(repo)) {
        const sha = this.headSha(repo, tree)
        const head = "branch" in tree.head ? `branch refs/heads/${tree.head.branch}` : "detached"
        blocks.push(`worktree ${tree.dir}\nHEAD ${sha ?? "0".repeat(40)}\n${head}\n${existsSync(tree.dir) ? "" : `prunable ${PRUNABLE}\n`}`)
      }
      return ok(blocks.map((b) => `${b}\n`).join(""))
    }
    if (sub === "list" && rest.length === 0) {
      // 사람이 읽는 꼴. 경로 칸을 가장 긴 경로에 맞추고 두 칸 띄운다
      const width = Math.max(...repo.worktrees.map((t) => t.dir.length))
      return ok(
        this.listed(repo)
          .map((tree) => {
            const sha = this.headSha(repo, tree)
            const label = "branch" in tree.head ? `[${tree.head.branch}]` : "(detached HEAD)"
            return `${tree.dir.padEnd(width)}  ${(sha ?? "0".repeat(40)).slice(0, 7)} ${label}${existsSync(tree.dir) ? "" : " prunable"}\n`
          })
          .join(""),
      )
    }
    if (sub === "add") {
      let branch: string | undefined
      let detach = false
      let noTrack = false
      let track = false
      const plain: string[] = []
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "-b") branch = rest[++i]
        else if (rest[i] === "--detach") detach = true
        else if (rest[i] === "--no-track") noTrack = true
        // --track 은 원격 추적 브랜치에서 만들 때만 받는다. 그때는 기본 동작(따라가기)과 같다
        else if (rest[i] === "--track") track = true
        else if (rest[i].startsWith("-")) return unsupported(all)
        else plain.push(rest[i])
      }
      if (detach && branch) return unsupported(all)
      const remoteStart = plain[1] !== undefined && [plain[1], `refs/${plain[1]}`, `refs/remotes/${plain[1]}`].some((ref) => ref.startsWith("refs/remotes/") && repo.refs.has(ref))
      if (track && (noTrack || !branch || !remoteStart)) return unsupported(all)
      if (plain.length < 1 || plain.length > 2) return unsupported(all)
      const dir = realish(isAbsolute(plain[0]) ? plain[0] : join(cwd, plain[0]))
      if (existsSync(dir) && readdirSync(dir).length > 0) return fail(128, `fatal: '${plain[0]}' already exists\n`)
      const main = repo.worktrees[0] ?? null
      let head: Head
      let sha: string | undefined
      if (branch) {
        if (repo.refs.has(`refs/heads/${branch}`)) return fail(255, `fatal: a branch named '${branch}' already exists\n`)
        sha = this.mustResolve(repo, main, plain[1] ?? "HEAD")
        repo.refs.set(`refs/heads/${branch}`, sha)
        if (!noTrack) this.autoTrack(repo, branch, plain[1] ?? "HEAD")
        head = { branch }
      } else if (detach) {
        sha = this.mustResolve(repo, main, plain[1] ?? "HEAD")
        head = { detached: sha }
      } else {
        const name = plain[1] ?? basename(dir)
        if (!repo.refs.has(`refs/heads/${name}`)) {
          if (plain[1] === undefined) return unsupported(all)
          sha = this.mustResolve(repo, main, name)
          head = { detached: sha }
        } else {
          const holder = repo.worktrees.find((t) => "branch" in t.head && t.head.branch === name)
          if (holder) return fail(128, `fatal: '${name}' is already used by worktree at '${holder.dir}'\n`)
          sha = repo.refs.get(`refs/heads/${name}`)
          head = { branch: name }
        }
      }
      if (branch) {
        const holder = repo.worktrees.find((t) => "branch" in t.head && t.head.branch === branch)
        if (holder) return fail(128, `fatal: '${branch}' is already used by worktree at '${holder.dir}'\n`)
      }
      mkdirSync(dir, { recursive: true })
      const tree = this.treeOf(sha)
      this.writeTree(dir, {}, tree)
      const gitDir = join(repo.common, "worktrees", basename(dir))
      mkdirSync(gitDir, { recursive: true })
      writeFileSync(join(dir, ".git"), `gitdir: ${gitDir}\n`)
      // 실제 git 의 첫 기록: 빈 줄 하나, 브랜치면 그 뒤에 reset 줄이다
      repo.worktrees.push({ dir, head, index: { ...tree }, reflog: ["branch" in head ? ["", "reset: moving to HEAD"] : [""]].flat() })
      return ok()
    }
    if (sub === "remove") {
      const plain = rest.filter((a) => a !== "--force" && a !== "-f")
      if (plain.length !== 1 || rest.some((a) => a.startsWith("-") && a !== "--force" && a !== "-f")) return unsupported(all)
      const dir = realish(isAbsolute(plain[0]) ? plain[0] : join(cwd, plain[0]))
      const at = repo.worktrees.findIndex((t) => t.dir === dir)
      if (at <= 0) return fail(128, `fatal: '${plain[0]}' is not a working tree\n`)
      const tree = repo.worktrees[at]
      if (!rest.includes("--force") && !rest.includes("-f") && this.statusLines(repo, tree).length > 0) {
        return fail(128, `fatal: '${plain[0]}' contains modified or untracked files, use --force to delete it\n`)
      }
      repo.worktrees.splice(at, 1)
      rmSync(dir, { recursive: true, force: true })
      rmSync(join(repo.common, "worktrees", basename(dir)), { recursive: true, force: true })
      return ok()
    }
    return unsupported(all)
  }

  // ---- 커밋 그래프 ----

  // 순번이 큰(나중에 만든) 커밋부터. 실제 git 의 기본 순서(커밋 시각 역순)와 같은 뜻이다
  private newestFirst(shas: string[]): string[] {
    const rank = new Map([...this.commits.keys()].map((sha, i) => [sha, i]))
    return [...shas].sort((x, y) => rank.get(y)! - rank.get(x)!)
  }

  // 트리 id. 실제 git 의 트리 객체 id 와 같은 값이다(파일은 모두 100644 로 본다). commit-tree 가 다시 푼다
  private readonly trees = new Map<string, Tree>([[EMPTY_TREE, {}]])
  private treeId(tree: Tree): string {
    const id = gitTreeHash(tree)
    this.trees.set(id, { ...tree })
    return id
  }

  // 커밋의 변경(첫 부모와의 차이)을 내용째 적은 글. 같은 글이면 cherry 가 같은 패치로 본다. 실제 git 처럼 바뀐 줄의 공백은 빼고 비교한다
  private patchId(sha: string): string {
    const c = this.commit(sha)
    const before = this.treeOf(c.parents[0])
    return JSON.stringify(this.changes(before, c.tree, null).map(({ path, kind }) => [path, kind, before[path] ?? null, hunks(before[path] ?? "", c.tree[path] ?? "").replace(/[ \t]/g, "")]))
  }

  // 범위 인자(A..B, --not, --remotes)를 포함과 제외 커밋으로 푼다
  private revRange(repo: Repo, tree: Worktree | null, args: string[], all: string[]): { include: string[]; exclude: string[] } {
    const include: string[] = []
    const exclude: string[] = []
    let not = false
    for (const a of args) {
      if (a === "--not") not = !not
      else if (a === "--remotes" || a.startsWith("--remotes=")) {
        const prefix = a === "--remotes" ? "refs/remotes/" : `refs/remotes/${a.slice("--remotes=".length)}/`
        ;(not ? exclude : include).push(...[...repo.refs].filter(([name]) => name.startsWith(prefix)).map(([, sha]) => sha))
      } else if (a.startsWith("-")) unsupported(all)
      else if (a.includes("..")) {
        const [from, to] = a.split("..")
        exclude.push(this.mustResolve(repo, tree, from || "HEAD"))
        include.push(this.mustResolve(repo, tree, to || "HEAD"))
      } else (not ? exclude : include).push(this.mustResolve(repo, tree, a))
    }
    return { include, exclude }
  }

  cmdRevList(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    // 커밋 하나와 그 부모들(rev-list --parents -n 1 <커밋>)
    if (args[0] === "--parents") {
      if (args.length !== 4 || args[1] !== "-n" || args[2] !== "1") return unsupported(all)
      const sha = this.mustResolve(repo, tree, args[3])
      return ok(`${[sha, ...this.commit(sha).parents].join(" ")}\n`)
    }
    const count = args.includes("--count")
    const noMerges = args.includes("--no-merges")
    const { include, exclude } = this.revRange(
      repo,
      tree,
      args.filter((a) => a !== "--count" && a !== "--no-merges"),
      all,
    )
    if (include.length === 0) return unsupported(all)
    const hidden = this.reachable(repo, exclude)
    const shas = this.newestFirst([...this.reachable(repo, include)].filter((sha) => !hidden.has(sha) && !(noMerges && this.commit(sha).parents.length > 1)))
    return ok(count ? `${shas.length}\n` : shas.map((sha) => `${sha}\n`).join(""))
  }

  cmdMergeBase(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    const ancestor = args[0] === "--is-ancestor"
    // --all 은 공통 조상 가운데 다른 공통 조상의 조상이 아닌 것을 모두 낸다. 서로 합친 두 브랜치는 여럿이다
    const every = args[0] === "--all"
    const revs = ancestor || every ? args.slice(1) : args
    if (revs.length !== 2 || revs.some((a) => a.startsWith("-"))) return unsupported(all)
    const shas = revs.map((rev) => this.resolveRev(repo, tree, rev))
    const missing = revs.find((_, i) => !shas[i] || !repo.objects.has(shas[i]!))
    if (missing !== undefined) return fail(128, `fatal: Not a valid object name ${missing}\n`)
    const [a, b] = shas as string[]
    if (ancestor) return this.reachable(repo, [b]).has(a) ? ok() : fail(1, "")
    if (every) {
      const fromB = this.reachable(repo, [b])
      const common = [...this.reachable(repo, [a])].filter((sha) => fromB.has(sha))
      const best = common.filter((sha) => !common.some((other) => other !== sha && this.reachable(repo, [other]).has(sha)))
      return best.length > 0
        ? ok(
            this.newestFirst(best)
              .map((sha) => `${sha}\n`)
              .join(""),
          )
        : fail(1, "")
    }
    const base = this.mergeBase(repo, a, b)
    return base ? ok(`${base}\n`) : fail(1, "")
  }

  private mergeBase(repo: Repo, a: string, b: string): string | undefined {
    const fromB = this.reachable(repo, [b])
    return this.newestFirst([...this.reachable(repo, [a])].filter((sha) => fromB.has(sha)))[0]
  }

  cmdCherry(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length < 1 || args.length > 2 || args.some((a) => a.startsWith("-"))) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const upstream = this.mustResolve(repo, tree, args[0])
    const head = this.mustResolve(repo, tree, args[1] ?? "HEAD")
    const fromUp = this.reachable(repo, [upstream])
    const fromHead = this.reachable(repo, [head])
    const theirs = new Set([...fromUp].filter((sha) => !fromHead.has(sha) && this.commit(sha).parents.length < 2).map((sha) => this.patchId(sha)))
    const mine = this.newestFirst([...fromHead].filter((sha) => !fromUp.has(sha) && this.commit(sha).parents.length < 2)).reverse()
    return ok(mine.map((sha) => `${theirs.has(this.patchId(sha)) ? "-" : "+"} ${sha}\n`).join(""))
  }

  cmdForEachRef(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    let format = "%(objectname) %(objecttype)\t%(refname)"
    let contains: string | null = null
    const patterns: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a.startsWith("--format=")) format = a.slice("--format=".length)
      else if (a === "--format") format = args[++i]
      else if (a === "--contains") contains = this.mustResolve(repo, tree, args[++i])
      else if (a.startsWith("--contains=")) contains = this.mustResolve(repo, tree, a.slice("--contains=".length))
      else if (a.startsWith("-")) return unsupported(all)
      else patterns.push(a)
    }
    const names = [...new Set([...repo.refs.keys(), ...repo.symrefs.keys()])]
      .filter((name) => name.startsWith("refs/"))
      .filter((name) => patterns.length === 0 || patterns.some((p) => (p.endsWith("/") ? name.startsWith(p) : name === p || name.startsWith(`${p}/`))))
      .sort()
    let out = ""
    for (const name of names) {
      const sha = repo.refs.get(name) ?? repo.refs.get(repo.symrefs.get(name)!)
      if (!sha) continue
      if (contains && !this.reachable(repo, [sha]).has(contains)) continue
      out += `${this.formatRef(repo, name, sha, format, all)}\n`
    }
    return ok(out)
  }

  private formatRef(repo: Repo, name: string, sha: string, format: string, all: string[]): string {
    const branch = name.startsWith("refs/heads/") ? name.slice("refs/heads/".length) : null
    const upstream = branch ? this.upstreamOf(repo, branch) : null
    return format.replace(/%\((\w+(?::\w+)?)\)|%00|%%/g, (whole, atom: string | undefined) => {
      if (whole === "%00") return "\0"
      if (whole === "%%") return "%"
      switch (atom) {
        case "refname":
          return name
        case "refname:short":
          return shortRef(name)
        case "objectname":
          return sha
        case "objectname:short":
          return sha.slice(0, 7)
        case "objecttype":
          return "commit"
        case "committerdate:unix":
          return String(this.commit(sha).time)
        case "worktreepath": {
          const holder = branch ? repo.worktrees.find((t) => "branch" in t.head && t.head.branch === branch) : undefined
          return holder?.dir ?? ""
        }
        case "symref":
          return repo.symrefs.get(name) ?? ""
        case "upstream":
          return upstream ?? ""
        case "upstream:short":
          return upstream ? shortRef(upstream) : ""
        case "upstream:track": {
          if (!upstream) return ""
          const up = repo.refs.get(upstream)
          if (!up) return "[gone]"
          const fromUp = this.reachable(repo, [up])
          const fromMe = this.reachable(repo, [sha])
          const ahead = [...fromMe].filter((x) => !fromUp.has(x)).length
          const behind = [...fromUp].filter((x) => !fromMe.has(x)).length
          const parts = [...(ahead ? [`ahead ${ahead}`] : []), ...(behind ? [`behind ${behind}`] : [])]
          return parts.length ? `[${parts.join(", ")}]` : ""
        }
        default:
          return unsupported(all)
      }
    })
  }

  cmdCheckout(args: string[], cwd: string, all: string[]): GitResult {
    const rest = splitShort(args, "qb").filter((a) => a !== "-q" && a !== "--quiet")
    const { repo, tree } = this.worktreeOf(cwd)
    // checkout -- <경로...>: 색인의 내용으로 작업 파일을 되돌린다. 색인에 없는 파일은 그대로 둔다
    if (rest[0] === "--") {
      const scopes = rest.slice(1).map((spec) => relative(tree.dir, resolve(cwd, spec)).split(sep).join("/"))
      if (scopes.length === 0) return unsupported(all)
      const restored = Object.fromEntries(Object.entries(tree.index).filter(([path]) => scopes.some((scope) => scope === "" || path === scope || path.startsWith(`${scope}/`))))
      this.writeTree(tree.dir, {}, restored)
      return ok()
    }
    const from = "branch" in tree.head ? tree.head.branch : tree.head.detached
    let head: Head
    let to: string
    if (rest[0] === "--detach") {
      if (rest.length > 2) return unsupported(all)
      to = rest[1] ?? "HEAD"
      head = { detached: this.mustResolve(repo, tree, to) }
    } else if (rest[0] === "-b") {
      if (rest.length < 2 || rest.length > 3) return unsupported(all)
      to = rest[1]
      if (repo.refs.has(`refs/heads/${to}`)) return fail(128, `fatal: a branch named '${to}' already exists\n`)
      // 커밋이 없는 저장소(빈 원격을 복제한 직후)는 HEAD 의 이름만 바꾼다. 참조는 첫 커밋이 만든다
      if (rest.length === 2 && !this.headSha(repo, tree)) {
        tree.head = { branch: to }
        tree.reflog.push(`checkout: moving from ${from} to ${to}`)
        return ok()
      }
      repo.refs.set(`refs/heads/${to}`, this.mustResolve(repo, tree, rest[2] ?? "HEAD"))
      this.autoTrack(repo, to, rest[2] ?? "HEAD")
      head = { branch: to }
    } else if (rest.length === 1 && !rest[0].startsWith("-")) {
      to = rest[0]
      if (repo.refs.has(`refs/heads/${to}`)) {
        const holder = repo.worktrees.find((t) => t !== tree && "branch" in t.head && t.head.branch === to)
        if (holder) return fail(128, `fatal: '${to}' is already used by worktree at '${holder.dir}'\n`)
        head = { branch: to }
      } else head = { detached: this.mustResolve(repo, tree, to) }
    } else return unsupported(all)
    const before = this.treeOf(this.headSha(repo, tree))
    tree.head = head
    const after = this.treeOf(this.headSha(repo, tree))
    this.writeTree(tree.dir, before, after)
    tree.index = { ...after }
    tree.reflog.push(`checkout: moving from ${from} to ${to}`)
    return ok()
  }

  cmdMerge(args: string[], cwd: string, all: string[]): GitResult {
    let message: string | undefined
    let noFf = false
    let ffOnly = false
    const revs: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === "-q" || a === "--quiet") continue
      else if (a === "--no-ff") noFf = true
      else if (a === "--ff-only") ffOnly = true
      else if (a === "-m") message = args[++i]
      else if (a.startsWith("-")) return unsupported(all)
      else revs.push(a)
    }
    if (revs.length !== 1) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const ours = this.mustResolve(repo, tree, "HEAD")
    const theirs = this.mustResolve(repo, tree, revs[0])
    if (this.reachable(repo, [ours]).has(theirs)) return ok()
    const before = this.treeOf(ours)
    if (ffOnly && !this.reachable(repo, [theirs]).has(ours)) return fail(128, "fatal: Not possible to fast-forward, aborting.\n")
    if (!noFf && this.reachable(repo, [theirs]).has(ours)) {
      this.moveHead(repo, tree, theirs)
      this.writeTree(tree.dir, before, this.treeOf(theirs))
      tree.index = { ...this.treeOf(theirs) }
      tree.reflog.push(`merge ${revs[0]}: Fast-forward`)
      return ok()
    }
    // 세 갈래 병합. 같은 파일을 양쪽이 다르게 바꿨으면 이 가짜가 다루지 않는다
    const base = this.treeOf(this.mergeBase(repo, ours, theirs))
    const other = this.treeOf(theirs)
    const merged: Tree = {}
    for (const path of new Set([...Object.keys(base), ...Object.keys(before), ...Object.keys(other)])) {
      const [b, o, t] = [base[path], before[path], other[path]]
      const pick = o === b ? t : t === b || t === o ? o : unsupported(all)
      if (pick !== undefined) merged[path] = pick
    }
    const subject = message ?? `Merge ${repo.refs.has(`refs/heads/${revs[0]}`) ? "branch" : "commit"} '${revs[0]}'`
    const sha = this.newCommit([ours, theirs], merged, `${subject}\n`)
    repo.objects.add(sha)
    this.moveHead(repo, tree, sha)
    this.writeTree(tree.dir, before, merged)
    tree.index = { ...merged }
    tree.reflog.push(`merge ${revs[0]}: Merge made by the 'ort' strategy.`)
    return ok()
  }

  // merge-tree --write-tree --name-only --no-messages [--merge-base=<커밋>] <a> <b>. 작업 트리를 건드리지 않고 합쳐 본다.
  // 충돌이 없으면 합친 트리 id 한 줄과 0, 있으면 트리 id 와 충돌한 파일 이름 줄과 1 이다(lib/git.ts 의 conflicts 가 읽는 꼴).
  // 한쪽이 이름을 바꾼 파일은 다른 쪽의 수정을 새 경로에 합친다(mergeTrees).
  // 충돌은 파일 단위로 본다. 양쪽이 같은 파일을 base 와 다르게, 서로 다르게 바꿨으면 충돌이다. 충돌 때 트리 id 는 실제 git 과 값이 다르다
  cmdMergeTree(args: string[], cwd: string, all: string[]): GitResult {
    const flags = ["--write-tree", "--name-only", "--no-messages"]
    const given = args.find((a) => a.startsWith("--merge-base="))?.slice("--merge-base=".length)
    const revs = args.filter((a) => !flags.includes(a) && !a.startsWith("--merge-base="))
    if (revs.length !== 2 || revs.some((a) => a.startsWith("-")) || !flags.every((f) => args.includes(f))) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const ours = this.mustResolve(repo, tree, revs[0])
    const theirs = this.mustResolve(repo, tree, revs[1])
    const base = this.treeOf(given === undefined ? this.mergeBase(repo, ours, theirs) : this.mustResolve(repo, tree, given))
    const { merged, conflicted } = mergeTrees(base, this.treeOf(ours), this.treeOf(theirs))
    const id = this.treeId(merged)
    if (conflicted.length === 0) return ok(`${id}\n`)
    return fail(
      1,
      "",
      `${id}\n${conflicted
        .sort()
        .map((p) => `${p}\n`)
        .join("")}`,
    )
  }

  // pull <원격> <브랜치>. 받은 끝으로 빨리 감기만 한다. 갈라진 이력의 합치기는 이 가짜가 다루지 않는다(129)
  cmdPull(args: string[], cwd: string, all: string[]): GitResult {
    const rest = args.filter((a) => a !== "-q" && a !== "--quiet" && a !== "--ff-only")
    if (rest.length !== 2 || rest.some((a) => a.startsWith("-"))) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const fetched = this.cmdFetch(["-q", ...rest], cwd, all)
    if (fetched.code !== 0) return fetched
    const ours = this.headSha(repo, tree)
    const theirs = tree.fetchHead!
    if (ours && this.reachable(repo, [ours]).has(theirs)) return ok()
    if (ours && !this.reachable(repo, [theirs]).has(ours)) return unsupported(all)
    const before = ours ? this.treeOf(ours) : {}
    this.moveHead(repo, tree, theirs)
    this.writeTree(tree.dir, before, this.treeOf(theirs))
    tree.index = { ...this.treeOf(theirs) }
    tree.reflog.push(`pull ${rest.join(" ")}: Fast-forward`)
    return ok()
  }

  // ls-tree -r --name-only <커밋> [-- <경로>...]. 경로는 그 파일이나 그 폴더 아래 파일이다
  cmdLsTree(args: string[], cwd: string, all: string[]): GitResult {
    // -d --name-only <커밋> <경로...>: 폴더만 낸다. 경로가 / 로 끝나면 그 폴더 바로 아래 폴더를, 아니면 그 폴더 자신을 낸다
    // -z 는 NUL 로 끝내고, --full-tree 는 경로를 저장소 최상위 기준으로 읽는다. 커밋 뒤의 `--` 는 뗀다
    const zero = args.includes("-z")
    const fullTree = args.includes("--full-tree")
    const shape = args.filter((a) => a !== "-z" && a !== "--full-tree")
    const dashAt = shape.indexOf("--")
    if (dashAt === 3) shape.splice(dashAt, 1)
    if (shape[0] === "-d" && shape[1] === "--name-only" && shape.length >= 3 && !shape.slice(2).some((a) => a.startsWith("-"))) {
      const { repo, tree } = this.locate(cwd)
      const sha = this.resolveRev(repo, tree, shape[2])
      if (!sha) return fail(128, `fatal: Not a valid object name ${shape[2]}\n`)
      const prefix = tree && !fullTree ? relative(tree.dir, cwd).split(sep).join("/") : ""
      const dirs = new Set<string>()
      for (const file of Object.keys(this.treeOf(sha))) {
        const parts = file.split("/")
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"))
      }
      const specs = shape.slice(3).map((spec) => ({ path: [prefix, spec.replace(/\/+$/, "")].filter(Boolean).join("/"), inside: spec.endsWith("/") }))
      const shown = [...dirs].filter((dir) => (specs.length === 0 ? !dir.includes("/") : specs.some(({ path, inside }) => (inside ? dirname(dir) === path : dir === path))))
      const shownPath = (dir: string) => (prefix ? relative(prefix, dir) : dir)
      return ok(
        shown
          .sort(byteOrder)
          .map((dir) => (zero ? `${shownPath(dir)}\0` : `${quotePath(shownPath(dir))}\n`))
          .join(""),
      )
    }
    // -r -z <커밋>: 파일마다 `100644 blob <내용 id>\t<경로>\0` 이다. 가짜는 파일 모드를 기억하지 않아 모두 100644 다
    if (args.length === 3 && args[0] === "-r" && args[1] === "-z") {
      const { repo, tree } = this.locate(cwd)
      const sha = this.resolveRev(repo, tree, args[2])
      if (!sha) return fail(128, `fatal: Not a valid object name ${args[2]}\n`)
      const files = this.treeOf(sha)
      return ok(
        Object.keys(files)
          .sort(byteOrder)
          .map((file) => `100644 blob ${blobId(files[file])}\t${file}\0`)
          .join(""),
      )
    }
    const dash = args.indexOf("--")
    const head = dash < 0 ? args : args.slice(0, dash)
    const paths = dash < 0 ? [] : args.slice(dash + 1).map((path) => path.replace(/\/+$/, ""))
    if (head.length !== 3 || head[0] !== "-r" || head[1] !== "--name-only") return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const sha = this.resolveRev(repo, tree, head[2])
    if (!sha) return fail(128, `fatal: Not a valid object name ${head[2]}\n`)
    const files = Object.keys(this.treeOf(sha))
      .filter((file) => paths.length === 0 || paths.some((path) => file === path || file.startsWith(`${path}/`)))
      .sort(byteOrder)
    return ok(files.map((file) => `${quotePath(file)}\n`).join(""))
  }

  cmdCommitTree(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    let message: string | undefined
    const parents: string[] = []
    const plain: string[] = []
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-p") parents.push(this.mustResolve(repo, tree, args[++i]))
      else if (args[i] === "-m") message = args[++i]
      else if (args[i].startsWith("-")) return unsupported(all)
      else plain.push(args[i])
    }
    const files = plain.length === 1 ? this.trees.get(plain[0]) : undefined
    if (!files || message === undefined) return unsupported(all)
    const sha = this.newCommit(parents, files, `${message}\n`)
    repo.objects.add(sha)
    return ok(`${sha}\n`)
  }

  cmdReflog(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length !== 3 || args[0] !== "show" || args[1] !== "--format=%gs" || args[2] !== "HEAD") return unsupported(all)
    const { tree } = this.worktreeOf(cwd)
    return ok(
      [...tree.reflog]
        .reverse()
        .map((line) => `${line}\n`)
        .join(""),
    )
  }

  // ---- 색인과 트리 읽기, 참조 쓰기(spec-lint 와 그 테스트가 부르는 꼴) ----

  // 인자 없는 ls-files. 색인의 경로를 cwd 기준으로 낸다
  // ls-files --error-unmatch <경로> 는 그 경로 하나가 색인에 있는지 본다. 있으면 경로를 내고, 없으면 1 이다
  cmdLsFiles(args: string[], cwd: string, all: string[]): GitResult {
    if (args[0] === "--error-unmatch" && args.length === 2) {
      const { tree } = this.worktreeOf(cwd)
      const path = relative(tree.dir, join(cwd, args[1])).split(sep).join("/")
      if (path in tree.index) return ok(`${quotePath(relative(cwd, join(tree.dir, path)).split(sep).join("/"))}\n`)
      return fail(1, `error: pathspec '${args[1]}' did not match any file(s) known to git\nDid you forget to 'git add'?\n`)
    }
    // 옵션: -z(NUL 로 끝내고 따옴표 없이), -c(색인, 기본), -o 와 --exclude-standard(무시하지 않은 새 파일), `--` 뒤 경로(그 파일이나 폴더 아래만)
    let zero = false
    let others = false
    let cached = false
    let standard = false
    let specs: string[] | null = null
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === "--") {
        specs = args.slice(i + 1)
        break
      }
      if (a === "-z") zero = true
      else if (a === "--exclude-standard") standard = true
      else if (a === "--cached") cached = true
      else if (a === "--others") others = true
      else if (/^-[co]+$/.test(a)) {
        if (a.includes("c")) cached = true
        if (a.includes("o")) others = true
      } else return unsupported(all)
    }
    if (others && !standard) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const prefix = relative(tree.dir, cwd).split(sep).join("/")
    const scopes = (specs ?? []).map((spec) => relative(tree.dir, resolve(cwd, spec)).split(sep).join("/"))
    const inScope = (path: string) => (!prefix || path.startsWith(`${prefix}/`)) && (specs === null || scopes.some((scope) => scope === "" || path === scope || path.startsWith(`${scope}/`)))
    // 실제 git 은 새 파일을 먼저, 색인을 뒤에 낸다. 묶음마다 바이트 순서다
    const groups: string[][] = []
    if (others) {
      const { files, nested } = this.disk(repo, tree)
      groups.push([...Object.keys(files).filter((path) => !(path in tree.index)), ...nested])
    }
    if (cached || !others) groups.push(Object.keys(tree.index))
    const shown = groups.flatMap((group) =>
      group
        .filter(inScope)
        .map((path) => (prefix ? path.slice(prefix.length + 1) : path))
        .sort(byteOrder),
    )
    return ok(shown.map((path) => (zero ? `${path}\0` : `${quotePath(path)}\n`)).join(""))
  }

  // grep -qw <낱말>. 색인에 있는 파일의 작업 트리 내용에서 낱말 단위로 찾는다. 정규식 특수 문자가 든 낱말은 지원하지 않는다
  cmdGrep(args: string[], cwd: string, all: string[]): GitResult {
    if (args[0] === "-l") return this.grepList(args.slice(1), cwd, all)
    if (args.length !== 2 || args[0] !== "-qw" || /[.*[\]\\^$]/.test(args[1]) || args[1] === "") return unsupported(all)
    const { tree } = this.worktreeOf(cwd)
    const word = args[1]
    // git 은 바이트 단위로 [A-Za-z0-9_] 만 낱말 글자로 본다. 한글 같은 다른 글자는 경계다
    const wordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch)
    for (const path of Object.keys(tree.index)) {
      const file = join(tree.dir, path)
      if (!existsSync(file)) continue
      for (const line of readFileSync(file, "utf8").split("\n")) {
        for (let at = line.indexOf(word); at >= 0; at = line.indexOf(word, at + 1)) {
          if (!wordChar(line[at - 1]) && !wordChar(line[at + word.length])) return ok()
        }
      }
    }
    return fail(1, "")
  }

  // grep -l [-w] -F -e <문자열>... [-- <경로...>]. 추적하는 파일 가운데 문자열이 든 파일의 경로(cwd 기준)를 바이트 순서로 낸다. 없으면 1 이다.
  // 경로는 git 기본 pathspec 이다. * 와 ? 는 / 도 넘고, 와일드카드 없는 경로는 그 파일이나 폴더 아래와 맞는다
  private grepList(args: string[], cwd: string, all: string[]): GitResult {
    let word = false
    let fixed = false
    const patterns: string[] = []
    let specs: string[] | null = null
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === "--") {
        specs = args.slice(i + 1)
        break
      }
      if (a === "-w") word = true
      else if (a === "-F") fixed = true
      else if (a === "-e" && i + 1 < args.length) patterns.push(args[++i])
      else return unsupported(all)
    }
    if (!fixed || patterns.length === 0 || patterns.includes("")) return unsupported(all)
    const { tree } = this.worktreeOf(cwd)
    const prefix = relative(tree.dir, cwd).split(sep).join("/")
    const globs = (specs ?? []).map((spec) => (file: string) => pathspecMatch([prefix, spec].filter(Boolean).join("/"), file))
    const wordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch)
    const hit = (text: string) =>
      patterns.some((needle) => {
        if (!word) return text.includes(needle)
        for (const line of text.split("\n")) {
          for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) if (!wordChar(line[at - 1]) && !wordChar(line[at + needle.length])) return true
        }
        return false
      })
    const found = Object.keys(tree.index)
      .filter((path) => !prefix || path.startsWith(`${prefix}/`))
      .filter((path) => specs === null || globs.some((glob) => glob(path)))
      .filter((path) => existsSync(join(tree.dir, path)) && hit(readFileSync(join(tree.dir, path), "utf8")))
      .map((path) => (prefix ? path.slice(prefix.length + 1) : path))
      .sort(byteOrder)
    return found.length ? ok(found.map((path) => `${quotePath(path)}\n`).join("")) : fail(1, "")
  }

  // check-ref-format --branch <이름>. 저장소가 없어도 된다. git 의 참조 이름 규칙(git help check-ref-format) 가운데 브랜치 이름에 걸리는 것을 본다
  cmdCheckRefFormat(args: string[], _cwd: string, all: string[]): GitResult {
    if (args.length !== 2 || args[0] !== "--branch") return unsupported(all)
    const name = args[1]
    const parts = name.split("/")
    const bad =
      name === "" ||
      name === "@" ||
      name.startsWith("-") ||
      name.includes("..") ||
      name.includes("@{") ||
      /[\x00-\x20\x7f~^:?*[\\]/.test(name) ||
      name.endsWith(".") ||
      parts.some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))
    return bad ? fail(128, `fatal: '${name}' is not a valid branch name\n`) : ok(`${name}\n`)
  }

  // <커밋>:<경로> 의 경로. ./ 나 ../ 로 시작하면 실제 git 처럼 cwd 기준으로 읽고, 아니면 저장소 최상위 기준이다
  private revPath(tree: Worktree | null, cwd: string, path: string): string {
    if (!tree || !/^\.\.?(?:\/|$)/.test(path)) return path
    return relative(tree.dir, resolve(cwd, path)).split(sep).join("/")
  }

  private cmdCatFileType(rev: string, cwd: string): GitResult {
    const { repo, tree } = this.locate(cwd)
    const colon = rev.indexOf(":")
    const sha = this.resolveRev(repo, tree, colon < 0 ? rev : rev.slice(0, colon))
    if (!sha) return fail(128, `fatal: Not a valid object name ${rev}\n`)
    if (colon < 0) return ok("commit\n")
    const path = this.revPath(tree, cwd, rev.slice(colon + 1)).replace(/\/+$/, "")
    const files = this.treeOf(sha)
    if (path in files) return ok("blob\n")
    if (path === "" || Object.keys(files).some((f) => f.startsWith(`${path}/`))) return ok("tree\n")
    return fail(128, `fatal: path '${path}' does not exist in '${rev.slice(0, colon)}'\n`)
  }

  cmdClone(args: string[], cwd: string, all: string[]): GitResult {
    let branch: string | undefined
    // --depth <n> 은 브랜치마다 끝에서 n 세대까지만 받는다(shallow)
    let depth: number | undefined
    const plain: string[] = []
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-q" || args[i] === "--quiet") continue
      else if (args[i] === "-b" || args[i] === "--branch") branch = args[++i]
      else if (args[i] === "--depth") {
        depth = Number(args[++i])
        if (!(depth > 0)) return unsupported(all)
      } else if (args[i].startsWith("-")) return unsupported(all)
      else plain.push(args[i])
    }
    if (plain.length !== 2) return unsupported(all)
    const [url, target] = plain
    const dir = realish(isAbsolute(target) ? target : join(cwd, target))
    if (existsSync(dir) && readdirSync(dir).length > 0) return fail(128, `fatal: destination path '${target}' already exists and is not an empty directory.\n`)
    const remote = this.repoAt(this.urlDir(url, cwd) as string)
    if (!remote) return fail(128, `fatal: repository '${url}' does not exist\n`)
    const defaultBranch = (remote.refs.get("HEAD") ?? "refs/heads/main").replace(/^refs\/heads\//, "")
    const local = branch ?? defaultBranch
    const repo = this.newRepo(dir, join(dir, ".git"), false, local)
    repo.remotes.set("origin", url)
    repo.config.set("remote.origin.url", url)
    repo.config.set("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
    const heads = [...remote.refs].filter(([name]) => name.startsWith("refs/heads/"))
    if (heads.length === 0) return ok("", "warning: You appear to have cloned an empty repository.\n")
    for (const [name, sha] of heads) {
      this.copyObjects(remote, repo, sha, depth)
      repo.refs.set(`refs/remotes/origin/${name.slice("refs/heads/".length)}`, sha)
    }

    if (remote.refs.has(`refs/heads/${defaultBranch}`)) repo.symrefs.set("refs/remotes/origin/HEAD", `refs/remotes/origin/${defaultBranch}`)
    const sha = remote.refs.get(`refs/heads/${local}`)
    if (!sha) return fail(128, `fatal: Remote branch ${local} not found in upstream origin\n`)
    repo.refs.set(`refs/heads/${local}`, sha)
    repo.config.set(`branch.${local}.remote`, "origin")
    repo.config.set(`branch.${local}.merge`, `refs/heads/${local}`)
    const tree = repo.worktrees[0]
    this.writeTree(dir, {}, this.treeOf(sha))
    tree.index = { ...this.treeOf(sha) }
    tree.reflog.push(`clone: from ${url}`)
    return ok()
  }
}

type Handler = (this: MemoryGit, args: string[], cwd: string, all: string[]) => GitResult

// 지원하는 명령. 각 명령이 받는 옵션은 그 메서드가 정하고, 모르는 옵션은 129 로 끝낸다
const COMMANDS: Record<string, Handler> = {
  init: MemoryGit.prototype.cmdInit,
  remote: MemoryGit.prototype.cmdRemote,
  "rev-parse": MemoryGit.prototype.cmdRevParse,
  commit: MemoryGit.prototype.cmdCommit,
  add: MemoryGit.prototype.cmdAdd,
  mv: MemoryGit.prototype.cmdMv,
  rm: MemoryGit.prototype.cmdRm,
  reset: MemoryGit.prototype.cmdReset,
  branch: MemoryGit.prototype.cmdBranch,
  status: MemoryGit.prototype.cmdStatus,
  diff: MemoryGit.prototype.cmdDiff,
  log: MemoryGit.prototype.cmdLog,
  show: MemoryGit.prototype.cmdShow,
  "cat-file": MemoryGit.prototype.cmdCatFile,
  "check-ignore": MemoryGit.prototype.cmdCheckIgnore,
  "ls-remote": MemoryGit.prototype.cmdLsRemote,
  push: MemoryGit.prototype.cmdPush,
  fetch: MemoryGit.prototype.cmdFetch,
  worktree: MemoryGit.prototype.cmdWorktree,
  config: MemoryGit.prototype.cmdConfig,
  "show-ref": MemoryGit.prototype.cmdShowRef,
  "symbolic-ref": MemoryGit.prototype.cmdSymbolicRef,
  "update-ref": MemoryGit.prototype.cmdUpdateRef,
  stash: MemoryGit.prototype.cmdStash,
  "rev-list": MemoryGit.prototype.cmdRevList,
  "merge-base": MemoryGit.prototype.cmdMergeBase,
  cherry: MemoryGit.prototype.cmdCherry,
  "for-each-ref": MemoryGit.prototype.cmdForEachRef,
  checkout: MemoryGit.prototype.cmdCheckout,
  merge: MemoryGit.prototype.cmdMerge,
  "merge-tree": MemoryGit.prototype.cmdMergeTree,
  pull: MemoryGit.prototype.cmdPull,
  "commit-tree": MemoryGit.prototype.cmdCommitTree,
  "ls-tree": MemoryGit.prototype.cmdLsTree,
  reflog: MemoryGit.prototype.cmdReflog,
  clone: MemoryGit.prototype.cmdClone,
  "ls-files": MemoryGit.prototype.cmdLsFiles,
  grep: MemoryGit.prototype.cmdGrep,
  "check-ref-format": MemoryGit.prototype.cmdCheckRefFormat,
}

// 경로의 바이트 순서(git 의 정렬)
// git 기본 pathspec 하나와 저장소 상대 경로를 맞춘다. * 와 ? 는 / 도 넘고, 와일드카드 없는 경로는 그 파일이나 폴더 아래와 맞는다. 빈 경로는 모두와 맞는다
function pathspecMatch(spec: string, path: string): boolean {
  if (spec === "") return true
  if (!/[*?[]/.test(spec)) return path === spec || path.startsWith(`${spec}/`)
  // 정규식 특수문자를 이스케이프하고 `*` 와 `?` 만 바꾼 식이라 pathspec 글자가 정규식 문법으로 읽히지 않는다.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return new RegExp(
    `^${spec
      .replace(/[.+^${}()|\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  ).test(path)
}

// 붙여 쓴 짧은 옵션(-qam, -qb)을 하나씩 나눈다. letters 에 없는 글자가 있으면 그대로 둔다
function splitShort(args: string[], letters: string): string[] {
  return args.flatMap((a) =>
    /^-[a-zA-Z]{2,}$/.test(a) &&
    a
      .slice(1)
      .split("")
      .every((ch) => letters.includes(ch))
      ? a
          .slice(1)
          .split("")
          .map((ch) => `-${ch}`)
      : [a],
  )
}

// 작업 폴더 top 아래 파일 하나를 지우고, 그래서 비게 된 위 폴더도 지운다(실제 git 의 checkout, rm 과 같다)
function removeFile(top: string, path: string): void {
  rmSync(join(top, path), { force: true })
  for (let dir = dirname(join(top, path)); dir !== top && existsSync(dir) && readdirSync(dir).length === 0; dir = dirname(dir)) rmSync(dir, { recursive: true })
}

function byteOrder(x: string, y: string): number {
  return Buffer.compare(Buffer.from(x), Buffer.from(y))
}

// core.quotePath 가 켜진(기본) git 의 경로 표기. ASCII 밖 바이트, 제어 문자, 따옴표와 역슬래시가 있으면 따옴표로 감싸고 8진수로 쓴다
function quotePath(path: string): string {
  if (!/[^\x20-\x7e]|["\\]/.test(path)) return path
  const named: Record<number, string> = { 7: "a", 8: "b", 9: "t", 10: "n", 11: "v", 12: "f", 13: "r", 34: '"', 92: "\\" }
  let out = ""
  for (const byte of Buffer.from(path)) {
    if (named[byte]) out += `\\${named[byte]}`
    else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, "0")}`
    else out += String.fromCharCode(byte)
  }
  return `"${out}"`
}

export const SUPPORTED_COMMANDS = Object.keys(COMMANDS)

// refs/heads/x 는 x, refs/remotes/o/x 는 o/x, refs/tags/x 는 x 다
function shortRef(name: string): string {
  return name.replace(/^refs\/(?:heads|tags|remotes)\//, "")
}

function sorted(tree: Tree): Array<[string, string]> {
  return Object.entries(tree).sort(([x], [y]) => (x < y ? -1 : 1))
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

// git 의 트리 객체 id. 항목은 `<모드> <이름>\0<20바이트 id>` 이고, 폴더는 이름 뒤에 / 를 붙인 순서로 정렬한다
function gitTreeHash(tree: Tree): string {
  const files: Record<string, string> = {}
  const dirs: Record<string, Tree> = {}
  for (const [path, text] of Object.entries(tree)) {
    const at = path.indexOf("/")
    if (at < 0) files[path] = text
    else (dirs[path.slice(0, at)] ??= {})[path.slice(at + 1)] = text
  }
  const entries = [
    ...Object.entries(files).map(([name, text]) => ({ key: name, mode: "100644", name, id: blobId(text) })),
    ...Object.entries(dirs).map(([name, sub]) => ({ key: `${name}/`, mode: "40000", name, id: gitTreeHash(sub) })),
  ].sort((x, y) => Buffer.compare(Buffer.from(x.key), Buffer.from(y.key)))
  const body = Buffer.concat(entries.map((e) => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.id, "hex")])))
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]))
    .digest("hex")
}

function blobId(text: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex")
}

function blob(text: string): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex")
    .slice(0, 7)
}

// --format 의 자리표시. %s 제목, %B 본문 전체, %H 커밋, %h 짧은 커밋, %P 부모, %ct 커밋 시각(초)만 읽는다
function expand(format: string, c: Commit, source = ""): string {
  return format.replace(/%(ct|cs|x[0-9a-fA-F]{2}|[sBHhPS%n])/g, (_, key: string) => {
    if (key.startsWith("x")) return String.fromCharCode(Number.parseInt(key.slice(1), 16))
    if (key === "S") return source
    if (key === "ct") return String(c.time)
    // 커밋 날짜(YYYY-MM-DD). 가짜는 시간대를 기억하지 않아 이 프로세스의 시간대로 낸다
    if (key === "cs") {
      const d = new Date(c.time * 1000)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
    }
    if (key === "s") return c.message.split("\n")[0]
    if (key === "B") return c.message
    if (key === "H") return c.sha
    if (key === "h") return c.sha.slice(0, 7)
    if (key === "P") return c.parents.join(" ")
    if (key === "n") return "\n"
    return "%"
  })
}

// -U0 꼴의 덩어리. 줄 단위 LCS 로 바뀐 구간을 찾는다
function hunks(before: string, after: string): string {
  const a = lines(before)
  const b = lines(after)
  const n = a.length
  const m = b.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  let text = ""
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      i++
      j++
      continue
    }
    const si = i
    const sj = j
    while ((i < n || j < m) && !(i < n && j < m && a[i] === b[j])) {
      if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) j++
      else i++
    }
    const range = (start: number, count: number) => (count === 1 ? `${start + 1}` : `${count === 0 ? start : start + 1},${count}`)
    text += `@@ -${range(si, i - si)} +${range(sj, j - sj)} @@\n`
    for (const line of a.slice(si, i)) text += `-${line}\n`
    for (const line of b.slice(sj, j)) text += `+${line}\n`
  }
  return text
}

// base 에서 바뀐 구간 목록. [시작, 끝) 줄을 새 줄로 바꾼다. hunks 와 같은 LCS 다
function edits(before: string[], after: string[]): Array<{ start: number; end: number; lines: string[] }> {
  const n = before.length
  const m = after.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = before[i] === after[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out: Array<{ start: number; end: number; lines: string[] }> = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) {
      i++
      j++
      continue
    }
    const si = i
    const sj = j
    while ((i < n || j < m) && !(i < n && j < m && before[i] === after[j])) {
      if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) j++
      else i++
    }
    out.push({ start: si, end: i, lines: after.slice(sj, j) })
  }
  return out
}

// git 의 이름 변경 유사도(0~1). 줄이나 64바이트마다 자른 조각 가운데 옮겨 간 바이트를 큰 쪽 크기로 나눈다
function similarity(before: string, after: string): number {
  const chunks = (text: string): Map<string, number> => {
    const bytes = Buffer.from(text)
    const out = new Map<string, number>()
    for (let at = 0; at < bytes.length;) {
      let end = at
      while (end < bytes.length && end - at < 64) if (bytes[end++] === 10) break
      const key = bytes.toString("latin1", at, end)
      out.set(key, (out.get(key) ?? 0) + end - at)
      at = end
    }
    return out
  }
  const [from, to] = [chunks(before), chunks(after)]
  let copied = 0
  for (const [key, size] of from) copied += Math.min(size, to.get(key) ?? 0)
  return copied / Math.max(Buffer.byteLength(before), Buffer.byteLength(after), 1)
}

// 한쪽(side)이 이름을 바꾼 파일. 옛 경로에서 새 경로로 간다. 내용이 같은 것을 먼저, 그다음 절반 넘게 같은 것을 비슷한 순서로 짝짓는다.
// 실제 git 이 먼저 보는 파일 이름 짝과, 폴더째 옮긴 곳에 다른 쪽이 더한 파일은 다루지 않는다
function renamesOf(base: Tree, side: Tree): Map<string, string> {
  const added = Object.keys(side).filter((path) => base[path] === undefined)
  const gone = Object.keys(base).filter((path) => side[path] === undefined)
  const pairs = gone.flatMap((old) => added.map((path) => ({ old, path, score: base[old] === side[path] ? 1 : base[old] && side[path] ? Math.min(similarity(base[old], side[path]), 0.999) : 0 })))
  const found = new Map<string, string>()
  const taken = new Set<string>()
  for (const { old, path } of pairs.filter((pair) => pair.score >= 0.5).sort((x, y) => y.score - x.score)) {
    if (found.has(old) || taken.has(path)) continue
    found.set(old, path)
    taken.add(path)
  }
  return found
}

// 두 트리의 세 갈래 합치기. 충돌한 파일의 내용은 실제 git 과 다르다
function mergeTrees(base: Tree, left: Tree, right: Tree): { merged: Tree; conflicted: string[] } {
  const merged: Tree = {}
  const conflicted: string[] = []
  const put = (path: string, b: string | undefined, l: string | undefined, r: string | undefined): void => {
    const pick = l === b ? r : r === b || r === l ? l : b !== undefined && l !== undefined && r !== undefined ? mergeLines(b, l, r) : null
    if (pick === null) {
      conflicted.push(path)
      merged[path] = `<<<<<<< conflict\n`
    } else if (pick !== undefined) merged[path] = pick
  }
  const done = new Set<string>()
  const [ours, theirs] = [renamesOf(base, left), renamesOf(base, right)]
  for (const old of new Set([...ours.keys(), ...theirs.keys()])) {
    const [l, r] = [ours.get(old), theirs.get(old)]
    const paths = [...new Set([l, r].filter((path) => path !== undefined))]
    done.add(old)
    for (const path of paths) done.add(path)
    // 서로 다른 이름으로 바꿨거나, 다른 쪽이 지웠거나, 새 경로에 다른 쪽도 파일을 만들었으면 충돌이다
    const clash = paths.length > 1 || (l === undefined ? left[old] === undefined || left[paths[0]] !== undefined : r === undefined && (right[old] === undefined || right[l] !== undefined))
    if (!clash) put(paths[0], base[old], left[l ?? old], right[r ?? old])
    else
      for (const path of paths.length > 1 ? [old, ...paths] : paths) {
        conflicted.push(path)
        merged[path] = `<<<<<<< conflict\n`
      }
  }
  for (const path of new Set([...Object.keys(base), ...Object.keys(left), ...Object.keys(right)])) if (!done.has(path)) put(path, base[path], left[path], right[path])
  return { merged, conflicted }
}

// 줄 단위 세 갈래 합치기. 양쪽이 바꾼 구간이 겹치거나 맞닿으면(같은 내용이 아니면) 충돌로 null 이다. git 의 기본 합치기와 같은 기준이다
function mergeLines(base: string, ours: string, theirs: string): string | null {
  const b = lines(base)
  const all = [...edits(b, lines(ours)).map((e) => ({ ...e, side: 0 })), ...edits(b, lines(theirs)).map((e) => ({ ...e, side: 1 }))].sort((x, y) => x.start - y.start || x.end - y.end)
  const kept: typeof all = []
  for (const edit of all) {
    const last = kept.at(-1)
    if (last && edit.start <= last.end) {
      if (last.side !== edit.side && !(last.start === edit.start && last.end === edit.end && last.lines.join("\n") === edit.lines.join("\n"))) return null
      if (last.side !== edit.side) continue
    }
    kept.push(edit)
  }
  const out: string[] = []
  let at = 0
  for (const edit of kept) {
    out.push(...b.slice(at, edit.start), ...edit.lines)
    at = edit.end
  }
  out.push(...b.slice(at))
  return out.length ? `${out.join("\n")}\n` : ""
}

function lines(text: string): string[] {
  if (text === "") return []
  const parts = text.split("\n")
  if (parts.at(-1) === "") parts.pop()
  return parts
}
