// git 메모리 가짜. 테스트가 git 프로세스를 띄우지 않게 git 의 인자(argv)를 받아 실제 git 과 같은 꼴의 결과를 낸다(사용자 결정 2026-12-14).
// 끼우는 자리와 지원 범위의 설계는 docs/features/repo/git-memory-fake/design.md 가 소유한다. 실제 git 과 같은 결과인지는
// tests/git-memory.spec.ts 가 실제 git 에서 한 번 기록한 고정 입력(tests/git-memory-contract.json)과 대조하고,
// tests/git.spec.ts 가 설치된 git 과 나란히 돌려(tests/git-memory-cases.ts) 견준다.
//
// 모델
//   저장소   커밋, 참조(refs/heads, refs/remotes/origin), 원격 이름과 주소, 워크트리 목록을 메모리에 둔다.
//            디스크에는 일반 저장소면 <폴더>/.git/info/exclude, bare 면 <폴더>/info/exclude 만 만든다. 경로를 realpath 로 읽는 코드와 exclude 를 쓰는 코드를 위해서다.
//   워크트리 작업 파일은 디스크의 실제 파일이다. status 와 add 는 디스크를 읽고, worktree add 는 커밋의 파일을 디스크에 쓴다.
//            연결 워크트리는 <폴더>/.git 파일(gitdir: 줄)을 만든다. 색인(스테이징)은 메모리에 둔다.
//   파일     내용과 모드(일반, 실행, 심볼릭 링크)를 기억한다. 서브모듈은 다루지 않는다.
//   원격     remote 주소는 route(주소, bare 폴더)로 정한 bare 저장소이거나, 주소 자체가 이 가짜가 아는 저장소 폴더다. push 와 fetch 는 커밋을 복사한다.
//   커밋 id  내용과 순번의 sha1 이다. 실제 git 과 값은 다르고 꼴(40자리 16진수)만 같다.
//
// 지원하는 명령과 꼴은 COMMANDS 표다. 표에 없는 명령이나 옵션은 종료 코드 129 와 `git-memory: 지원하지 않는다` 로 끝난다.
// 조용히 다른 답을 내지 않으려는 것이다. 필요한 명령은 표와 계약 기록에 함께 더한다.
// 내보내는 스킬(plan, implementation)은 scripts/kit/git-memory.ts 에 복사본을 둔다. 이 파일을 고치면 scripts/repo-checks/sync-kit.ts 로 맞춘다.

import { createHash } from "node:crypto"
import { type Stats, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

export type GitResult = { code: number; stdout: string; stderr: string; timedOut: false }
// input 은 표준 입력이다(check-ignore --stdin 처럼 읽는 명령만 본다)
export type GitCall = { cwd?: string; env?: Record<string, string | undefined>; input?: string }

// 파일 하나. mode 120000 은 심볼릭 링크이고 그때 text 는 가리키는 경로다
type Entry = { mode: "100644" | "100755" | "120000"; text: string }
type Tree = Record<string, Entry>
// 바뀐 파일 하나. T 는 파일과 링크 사이의 바뀜이고, R(이름 변경)이면 from 이 옛 경로, score 가 비슷한 정도(퍼센트)다
type Change = { path: string; kind: "A" | "M" | "D" | "T" | "R"; from?: string; score?: number }
// time 은 커밋 시각(초)이다. 호출 env 의 GIT_COMMITTER_DATE 가 있으면 그 값(dated), 없으면 지금이다
type Commit = { sha: string; parents: string[]; tree: Tree; message: string; time: number; dated: boolean }
type Head = { branch: string } | { detached: string }
// reflog 는 HEAD 의 기록이고 오래된 것부터 둔다. text 는 %gs, sha 는 옮긴 뒤의 커밋, at 은 옮긴 시각(초)이다. config 는 워크트리 단위 설정(config.worktree)이고 extensions.worktreeConfig 가 켜졌을 때만 쓴다
// name 은 연결 워크트리의 git 폴더 이름(<common>/worktrees/<name>)이다
type Moved = { text: string; sha: string; at: number }
type Worktree = { dir: string; name?: string; head: Head; index: Tree; fetchHead?: string; reflog: Moved[]; config?: Map<string, string> }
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
  // 이 호출의 `-c <열쇠>=<값>`. 저장소 설정보다 앞선다
  private overrides = new Map<string, string>()
  // 이 호출의 --literal-pathspecs. 경로의 와일드카드를 글자로 읽는다
  private literal = false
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
    this.overrides = new Map()
    this.literal = false
    while (rest[0] === "-C" || rest[0] === "-c" || rest[0] === "--literal-pathspecs") {
      if (rest[0] === "--literal-pathspecs") {
        rest.shift()
        this.literal = true
        continue
      }
      const [flag, value] = rest.splice(0, 2)
      if (flag === "-C") cwd = realish(isAbsolute(value) ? value : join(cwd, value))
      else this.overrides.set(this.configKey(value.split("=")[0]), value.includes("=") ? value.slice(value.indexOf("=") + 1) : "true")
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

  // 저장소의 HEAD 가 가리키는 브랜치 참조. 분리된 HEAD 면 undefined 다
  private headRef(repo: Repo): string | undefined {
    if (repo.bare) return repo.refs.get("HEAD")
    const head = repo.worktrees[0]?.head
    return head && "branch" in head ? `refs/heads/${head.branch}` : undefined
  }

  // 저장소의 HEAD 가 가리키는 커밋. 커밋이 없으면 undefined 다
  private headOf(repo: Repo): string | undefined {
    const ref = this.headRef(repo)
    const head = repo.worktrees[0]?.head
    return ref ? repo.refs.get(ref) : head && "detached" in head ? head.detached : undefined
  }

  // ---- 커밋과 참조 ----

  private newCommit(parents: string[], tree: Tree, message: string): string {
    const sha = createHash("sha1")
      .update(JSON.stringify([parents, tree, message, ++this.counter]))
      .digest("hex")
    this.commits.set(sha, { sha, parents, tree: { ...tree }, message, time: this.clock(), dated: !!this.callEnv.GIT_COMMITTER_DATE })
    return sha
  }

  // 커밋과 reflog 에 적는 시각(초). GIT_COMMITTER_DATE 는 `<초> <시간대>`, `@<초>`, ISO 날짜를 읽는다. 없으면 지금이다
  private clock(): number {
    const date = this.callEnv.GIT_COMMITTER_DATE
    const seconds = date ? /^@?(\d+)(?:\s|$)/.exec(date) : null
    return seconds ? Number(seconds[1]) : Math.floor((date ? Date.parse(date) : Date.now()) / 1000)
  }

  // HEAD 를 옮긴 뒤에 부른다
  private noteMove(repo: Repo, tree: Worktree, text: string): void {
    tree.reflog.push({ text, sha: this.headSha(repo, tree) ?? "0".repeat(40), at: this.clock() })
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
    // 멈춘 작업의 커밋은 git 폴더의 파일에서 읽는다. 그 커밋이 저장소에 있는지는 보지 않는다. 깨진 파일은 못 푼 것이다
    if (/^(CHERRY_PICK|REVERT|REBASE)_HEAD$/.test(peeled)) {
      const file = join(this.gitDirOf(repo, tree), peeled)
      const text = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "utf8") : ""
      return /^[0-9a-f]{40}(?=\s|$)/.exec(text)?.[0]
    }
    // 40자리 해시는 늘 해시로 읽는다. 그 커밋이 없어도 같은 이름의 참조를 보지 않는다
    if (/^[0-9a-f]{40}$/.test(peeled)) return repo.objects.has(peeled) ? peeled : undefined
    const ref = this.findRef(repo, peeled)
    if (ref) return this.refSha(repo, ref)
    if (/^[0-9a-f]{4,40}$/.test(peeled)) {
      const found = [...repo.objects].filter((sha) => sha.startsWith(peeled))
      if (found.length === 1) return found[0]
    }
    return undefined
  }

  // 참조의 커밋. 기호 참조(refs/remotes/origin/HEAD)는 가리키는 참조의 커밋이다
  private refSha(repo: Repo, name: string): string | undefined {
    return repo.refs.get(name) ?? repo.refs.get(repo.symrefs.get(name) ?? "")
  }

  // 짧은 이름을 실제 git 과 같은 순서로 참조 이름으로 푼다(git help revisions). `origin` 은 refs/remotes/origin/HEAD 다
  private findRef(repo: Repo, short: string): string | undefined {
    return [short, `refs/${short}`, `refs/tags/${short}`, `refs/heads/${short}`, `refs/remotes/${short}`, `refs/remotes/${short}/HEAD`].find(
      (name) => name.startsWith("refs/") && this.refSha(repo, name),
    )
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

  // 이 저장소의 무시 규칙. 뒤에 둔 파일이 앞선다: core.excludesFile, info/exclude, 폴더마다의 .gitignore
  private ignoreRules(repo: Repo, tree: Worktree): IgnoreRules {
    const file = this.setting(repo, tree, "core.excludesfile")
    const shared = file ? [{ file: resolve(tree.dir, file), shown: file }] : []
    const exclude = join(repo.common, "info", "exclude")
    return new IgnoreRules(tree.dir, [...shared, { file: exclude, shown: tree.dir === repo.dir ? ".git/info/exclude" : exclude }])
  }

  // 명령에 준 경로의 워크트리 기준 경로. 최상위면 빈 글이다. 심볼릭 링크는 따라가지 않는다
  private pathIn(tree: Worktree, cwd: string, arg: string): string {
    const full = resolve(cwd, arg)
    const rel = relative(tree.dir, under(tree.dir, full) ? full : realish(full))
    if (rel === ".." || rel.startsWith(`..${sep}`)) return refuse(128, `fatal: '${arg}' is outside repository at '${tree.dir}'\n`)
    return rel.split(sep).join("/")
  }

  // 경로 인자의 판정. 인자가 없으면 모두 맞는다. `:(exclude)` 같은 특수 꼴은 다루지 않는다
  private pathspec(tree: Worktree | null, cwd: string, specs: string[], all: string[]): (path: string) => boolean {
    if (!this.literal && specs.some((spec) => spec.startsWith(":"))) return unsupported(all)
    const scopes = specs.map((spec) => (tree ? this.pathIn(tree, cwd, spec) : spec.replace(/\/+$/, "")))
    return (path) => scopes.length === 0 || scopes.some((scope) => pathspecMatch(scope, path, this.literal))
  }

  // 색인에 있는 경로의 지금 작업 파일. 없거나 폴더면 undefined 다. 위 폴더가 심볼릭 링크로 바뀌었으면 그 안은 없는 것이다
  private workFiles(tree: Worktree, paths = Object.keys(tree.index)): Tree {
    const repo = this.repos.find((one) => one.worktrees.includes(tree))!
    const noModes = this.isOff(repo, tree, "core.filemode")
    const folders = new Map<string, boolean>()
    const real = (dir: string): boolean => {
      if (dir === ".") return true
      if (!folders.has(dir)) folders.set(dir, real(dirname(dir)) && !!lstat(join(tree.dir, dir))?.isDirectory())
      return folders.get(dir)!
    }
    const out: Tree = {}
    for (const path of paths) {
      const entry = real(dirname(path)) ? readEntry(join(tree.dir, path)) : undefined
      if (!entry) continue
      // core.fileMode 가 꺼졌으면 디스크의 실행 권한 대신 색인의 것을 쓴다
      if (noModes && entry.mode !== "120000") entry.mode = tree.index[path]?.mode === "100755" ? "100755" : "100644"
      out[path] = entry
    }
    return out
  }

  // 다른 저장소의 최상위 폴더인가. 실제 git 처럼 이름만 .git 인 폴더는 저장소로 보지 않는다. 가짜가 만든 저장소는 디스크에 HEAD 가 없어 목록에서 찾는다
  private isRepoDir(dir: string): boolean {
    const inner = join(dir, ".git")
    const stat = lstat(inner)
    if (!stat?.isDirectory()) return !!stat?.isFile() && readFileSync(inner, "utf8").startsWith("gitdir: ")
    return this.repos.some((repo) => repo.dir === dir) || ["HEAD", "objects", "refs"].every((name) => existsSync(join(inner, name)))
  }

  // 색인에 없는 작업 파일. 무시한 것은 빼고(ignoredToo 면 넣는다), nested 는 다른 저장소 폴더(안에 .git 이 있다)의 경로(끝에 /)다
  private untracked(repo: Repo, tree: Worktree, ignoredToo = false): { files: string[]; nested: string[] } {
    const rules = this.ignoreRules(repo, tree)
    const tracked = folderSet(tree.index)
    const files: string[] = []
    const nested: string[] = []
    const walk = (dir: string) => {
      for (const item of readdirSync(join(tree.dir, dir), { withFileTypes: true })) {
        const path = `${dir}${item.name}`
        const isDir = item.isDirectory()
        // 추적하던 파일 자리에 폴더가 생겼으면 그 안은 새 파일이다
        if (item.name === ".git" || (path in tree.index && !isDir)) continue
        if (!ignoredToo && rules.ignored(path, isDir)) continue
        if (!isDir) {
          if (item.isFile() || item.isSymbolicLink()) files.push(path)
        } else if (!tracked.has(path) && this.isRepoDir(join(tree.dir, path))) nested.push(`${path}/`)
        else walk(`${path}/`)
      }
    }
    walk("")
    return { files, nested }
  }

  // 작업 파일을 지키며 커밋의 파일을 from 에서 to 로 바꾼다(실제 git 의 두 갈래 읽기, git help read-tree 의 표).
  // 고친 파일, 다르게 스테이징한 파일, 추적하지 않는 파일을 잃게 되면 아무것도 바꾸지 않고 거절할 글을 돌려준다. 겹치지 않는 변경은 남긴다
  private switchTree(repo: Repo, tree: Worktree, from: Tree, to: Tree, verb: "checkout" | "merge"): string | null {
    // 스테이징한 경로가 다른 파일의 위나 아래 폴더 자리와 겹치면 다루지 않는다. 옮길 것이 없으면 겹쳐도 그대로 둔다
    const paths = { ...from, ...to, ...tree.index }
    const taken = folderSet(paths)
    const clash = (path: string) => taken.has(path) || [...folderSet({ [path]: paths[path] })].some((dir) => dir in paths)
    if (changes(from, to).length && changes(from, tree.index).some(({ path }) => clash(path))) return refuse(129, "git-memory: 지원하지 않는다: 파일과 폴더의 자리가 바뀌는 스테이징을 둔 채 옮기기\n")
    const rules = this.ignoreRules(repo, tree)
    const work = this.workFiles(tree)
    const [staged, dirty, folders, overwritten, removed]: string[][] = [[], [], [], [], []]
    const next = { ...tree.index }
    const drops: string[] = []
    const writes: Tree = {}
    // 색인에 없는 경로에 파일을 두거나 지울 때, 그 자리나 위 폴더 자리에 있는 추적하지 않는 파일을 잃는지 본다. 무시한 파일은 덮어쓴다
    const guard = (path: string, lost: string[]) => {
      const parts = path.split("/")
      const at = parts.map((_, i) => parts.slice(0, i + 1).join("/")).find((lead) => !lstat(join(tree.dir, lead))?.isDirectory()) ?? path
      const stat = lstat(join(tree.dir, at))
      if (!stat || at in tree.index || rules.ignored(at, stat.isDirectory())) return
      if (!stat.isDirectory()) lost.push(at)
      else if (this.untracked(repo, tree).files.some((file) => file.startsWith(`${path}/`))) folders.push(path)
    }
    for (const path of Object.keys(paths).sort(byteOrder)) {
      const [now, old, target] = [tree.index[path], from[path], to[path]]
      if (same(old, target) || (now && same(now, target))) continue
      if (now ? !same(now, old) : old && target) staged.push(path)
      else if (now && (work[path] ? !same(work[path], now) : inRealFolder(tree.dir, path) && lstat(join(tree.dir, path)))) dirty.push(path)
      else {
        if (!now) guard(path, target ? overwritten : removed)
        if (target) next[path] = writes[path] = target
        else {
          delete next[path]
          if (now) drops.push(path)
        }
      }
    }
    const before = verb === "checkout" ? "switch branches" : "merge"
    const local = (list: string[]) =>
      [list, `Your local changes to the following files would be overwritten by ${verb}:\n`, `Please commit your changes or stash them before you ${before}.\n`] as const
    const lost = (list: string[], how: string) => [list, `The following untracked working tree files would be ${how} by ${verb}:\n`, `Please move or remove them before you ${before}.\n`] as const
    const errors = [
      local(staged),
      local(dirty),
      [folders, "Updating the following directories would lose untracked files in them:\n", "\n"] as const,
      lost(overwritten, "overwritten"),
      lost(removed, "removed"),
    ]
      .filter(([list]) => list.length)
      .map(([list, head, tail]) => `error: ${head}${list.map((path) => `\t${path}\n`).join("")}${tail}`)
    if (errors.length) return `${errors.join("")}Aborting\n`
    for (const path of drops) removeFile(tree.dir, path)
    for (const [path, entry] of Object.entries(writes)) writeEntry(tree.dir, path, entry)
    tree.index = next
    return null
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
    // -v: 원격마다 받는 주소와 올리는 주소
    if (args[0] === "-v" && args.length === 1)
      return ok(
        [...repo.remotes]
          .sort(([a], [b]) => byteOrder(a, b))
          .map(([name, url]) => `${name}\t${url} (fetch)\n${name}\t${url} (push)\n`)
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
    if (rest.length === 1 && rest[0] === "--git-common-dir") return ok(`${absolute || !tree || tree.dir !== repo.dir ? repo.common : relative(cwd, repo.common)}\n`)
    if (rest.length === 1 && rest[0] === "--absolute-git-dir") return ok(`${this.gitDirOf(repo, tree)}\n`)
    if (rest.length === 1 && rest[0] === "--git-dir") {
      const gitDir = this.gitDirOf(repo, tree)
      return ok(`${absolute || !tree || tree.dir !== cwd || gitDir !== join(repo.dir, ".git") ? gitDir : ".git"}\n`)
    }
    if (rest.length === 2 && rest[0] === "--git-path") {
      const path = this.gitPath(repo, tree, rest[1])
      // 연결 워크트리의 git 폴더는 다른 저장소 아래라 절대 경로로 낸다. 설정에 절대 경로로 적은 훅 폴더도 그대로 낸다
      const hooks = /^hooks(?:\/|$)/.test(rest[1]) && isAbsolute(this.setting(repo, tree, "core.hookspath") ?? "")
      return ok(`${absolute || hooks || (tree && tree.dir !== repo.dir) ? path : relative(cwd, path)}\n`)
    }
    if (rest.length === 2 && rest[0] === "--short") {
      const sha = this.mustResolve(repo, tree, rest[1])
      return ok(`${sha.slice(0, 7)}\n`)
    }
    if (rest.length === 2 && rest[0] === "--abbrev-ref" && rest[1] === "HEAD") {
      return ok(`${tree && "branch" in tree.head ? tree.head.branch : "HEAD"}\n`)
    }
    if (rest.length === 2 && rest[0] === "--abbrev-ref") {
      const ref = this.findRef(repo, rest[1])
      return ref ? ok(`${shortRef(repo.symrefs.get(ref) ?? ref)}\n`) : unsupported(all)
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
    if (clean in files) return blobId(files[clean].text)
    const prefix = `${clean}/`
    const sub = Object.fromEntries(Object.entries(files).flatMap(([name, entry]) => (name.startsWith(prefix) ? [[name.slice(prefix.length), entry]] : [])))
    return Object.keys(sub).length ? this.treeId(sub) : undefined
  }

  // GIT_DIR 로 따로 둔 저장소. 작업 폴더(GIT_WORK_TREE)의 내용을 색인에 넣고 트리 id 를 내는 꼴(init, add -A ., write-tree)만 받는다.
  // 무시 규칙은 core.excludesFile 과 작업 폴더의 .gitignore 다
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
      const shared = this.overrides.get("core.excludesfile")
      const rules = new IgnoreRules(top, shared ? [{ file: resolve(cwd, shared), shown: shared }] : [])
      const files: Tree = {}
      const walk = (dir: string) => {
        for (const item of readdirSync(join(top, dir), { withFileTypes: true })) {
          const path = `${dir}${item.name}`
          if (item.name === ".git" || rules.ignored(path, item.isDirectory())) continue
          if (item.isDirectory()) walk(`${path}/`)
          else {
            const entry = readEntry(join(top, path))
            if (entry) files[path] = entry
          }
        }
      }
      walk("")
      this.separate.set(gitDir, files)
      return ok()
    }
    if (rest.length === 1 && rest[0] === "write-tree") return ok(`${this.treeId(this.separate.get(gitDir) as Tree)}\n`)
    return unsupported(all)
  }

  private gitDirOf(repo: Repo, tree: Worktree | null): string {
    return tree?.name ? join(repo.common, "worktrees", tree.name) : repo.common
  }

  // --git-path 의 실제 자리. 참조, 훅, 설정처럼 워크트리가 함께 쓰는 것은 공용 폴더에, 색인과 HEAD 같은 나머지는 그 워크트리의 git 폴더에 있다
  private gitPath(repo: Repo, tree: Worktree | null, path: string): string {
    const hooks = this.setting(repo, tree, "core.hookspath")
    if (hooks && (path === "hooks" || path.startsWith("hooks/"))) return join(resolve(tree?.dir ?? repo.dir, hooks), path.slice("hooks/".length))
    const own = /^(?:info\/sparse-checkout|logs\/HEAD|(?:logs\/)?refs\/(?:bisect|rewritten|worktree)(?:\/.*)?)$/.test(path)
    const shared = /^(?:(?:branches|common|hooks|info|logs|lost-found|objects|refs|remotes|worktrees|rr-cache|svn)(?:\/.*)?|config|gc\.pid|packed-refs|shallow)$/.test(path)
    return join(shared && !own ? repo.common : this.gitDirOf(repo, tree), path)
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
    if (stageTracked) tree.index = this.workFiles(tree)
    const parent = this.headSha(repo, tree)
    const before = this.treeOf(parent)
    if (!allowEmpty && changes(before, tree.index).length === 0) {
      // 실제 git 은 이때 status 의 긴 꼴을 낸다. 가짜는 첫 줄과 끝 줄만 낸다(계약은 깨끗한 경우만 본다)
      const where = "branch" in tree.head ? `On branch ${tree.head.branch}` : `HEAD detached at ${tree.head.detached.slice(0, 7)}`
      return fail(1, "", `${where}\n${this.dirty(repo, tree) ? "no changes added to commit" : "nothing to commit, working tree clean"}\n`)
    }
    const sha = this.newCommit(parent ? [parent] : [], tree.index, message.endsWith("\n") ? message : `${message}\n`)
    repo.objects.add(sha)
    this.moveHead(repo, tree, sha)
    this.noteMove(repo, tree, `commit${parent ? "" : " (initial)"}: ${message.split("\n")[0]}`)
    return ok()
  }

  cmdAdd(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length === 0) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    if (args.length === 1 && (args[0] === "-A" || args[0] === "--all")) {
      const found = this.untracked(repo, tree)
      if (found.nested.length) return unsupported(all)
      tree.index = this.workFiles(tree, [...Object.keys(tree.index), ...found.files])
      return ok()
    }
    // -f 는 무시 규칙에 걸린 파일도 넣는다
    const force = args[0] === "-f" || args[0] === "--force"
    const paths = force ? args.slice(1) : args
    if (paths.length === 0 || paths.some((a) => a.startsWith("-"))) return unsupported(all)
    // 경로마다 디스크의 내용을 색인에 넣고, 디스크에서 사라진 색인 항목을 뺀다. 폴더(`.` 포함)면 그 아래 모두다
    const { files: fresh, nested } = this.untracked(repo, tree, force)
    const known = [...Object.keys(tree.index), ...fresh]
    const rules = this.ignoreRules(repo, tree)
    const picked = new Set<string>()
    const ignored: string[] = []
    for (const arg of paths) {
      const rel = this.pathIn(tree, cwd, arg)
      const leads = rel.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))
      this.notBeyondLink(tree, rel, arg)
      const found = known.filter((path) => rel === "" || path === rel || path.startsWith(`${rel}/`))
      // 안에 든 다른 저장소는 서브모듈로 들어간다. 가짜는 다루지 않는다
      if (nested.some((path) => rel === "" || `${rel}/`.startsWith(path) || path.startsWith(`${rel}/`))) return unsupported(all)
      for (const path of found) picked.add(path)
      const stat = lstat(join(tree.dir, rel))
      if (found.length === 0 && !stat) return fail(128, `fatal: pathspec '${arg}' did not match any files\n`)
      // 적은 경로나 그 위 폴더를 무시하면 그 이름을 알리고 1 로 끝낸다. 함께 적은 다른 경로는 넣는다.
      // 무시하는 폴더 안의 추적하는 파일은 넣고도 1 이고, 이름이 바로 걸린 추적하는 파일은 0 이다
      const stopped = !force && leads.find((lead) => (lstat(join(tree.dir, lead))?.isDirectory() ? rules.ignored(lead, true) : lead === rel && found.length === 0 && rules.ignored(rel, false)))
      if (stopped) ignored.push(stopped)
    }
    const work = this.workFiles(tree, [...picked])
    for (const path of picked) {
      if (work[path]) stage(tree.index, path, work[path])
      else delete tree.index[path]
    }
    if (ignored.length === 0) return ok()
    return fail(1, `The following paths are ignored by one of your .gitignore files:\n${ignored.map((path) => `${path}\n`).join("")}hint: Use -f if you really want to add them.\n`)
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
    const { repo, tree } = this.worktreeOf(cwd)
    const picked: string[] = []
    for (const arg of paths) {
      const rel = this.pathIn(tree, cwd, arg)
      if (rel in tree.index) picked.push(rel)
      else {
        const under = Object.keys(tree.index).filter((path) => rel === "" || path.startsWith(`${rel}/`))
        if (under.length === 0) return fail(128, `fatal: pathspec '${arg}' did not match any files\n`)
        if (!recursive) return fail(128, `fatal: not removing '${arg}' recursively without -r\n`)
        picked.push(...under)
      }
    }
    // 커밋과 다르게 스테이징했거나 고친 파일은 -f 없이 지우지 않는다. 디스크에 이미 없으면 묻지 않는다
    const head = this.treeOf(this.headSha(repo, tree))
    // 위 폴더가 링크로 바뀌었으면 실제 git 은 링크 너머의 파일을 지운다. 가짜는 밖의 파일을 건드리지 않게 거절한다
    if (picked.some((path) => !inRealFolder(tree.dir, path) && lstat(join(tree.dir, path)))) return unsupported(all)
    const work = this.workFiles(tree, picked)
    const kept = picked.filter((path) => work[path] && !(same(tree.index[path], head[path]) && same(work[path], tree.index[path])))
    if (kept.length)
      return fail(
        1,
        `error: the following files have changes staged in the index or local modifications:\n${kept.map((path) => `    ${path}\n`).join("")}(use --cached to keep the file, or -f to force removal)\n`,
      )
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
    const [from, to] = args.map((arg) => this.pathIn(tree, cwd, arg))
    if (!(from in tree.index)) return fail(128, `fatal: not under version control, source=${from}, destination=${to}\n`)
    if (existsSync(join(tree.dir, to))) return fail(128, `fatal: destination exists, source=${from}, destination=${to}\n`)
    mkdirSync(dirname(join(tree.dir, to)), { recursive: true })
    renameSync(join(tree.dir, from), join(tree.dir, to))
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
        const rel = this.pathIn(tree, cwd, arg)
        const inside = (path: string) => rel === "" || path === rel || path.startsWith(`${rel}/`)
        for (const path of Object.keys(tree.index)) if (inside(path) && !(path in head)) delete tree.index[path]
        for (const [path, entry] of Object.entries(head)) if (inside(path)) stage(tree.index, path, entry)
      }
      return ok()
    }
    if (rest[0] !== "--hard" || rest.length > 2) return unsupported(all)
    const rev = rest[1] ?? "HEAD"
    const sha = this.mustResolve(repo, tree, rev)
    const next = this.treeOf(sha)
    // 색인에 있던 파일만 지운다. 추적하지 않는 파일은 같은 경로가 커밋에 있을 때만 덮어쓴다
    for (const path of Object.keys(tree.index)) if (!(path in next)) removeFile(tree.dir, path)
    for (const [path, entry] of Object.entries(next)) writeEntry(tree.dir, path, entry)
    this.moveHead(repo, tree, sha)
    tree.index = { ...next }
    this.noteMove(repo, tree, `reset: moving to ${rev}`)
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
    const found = this.findRef(repo, start)
    const ref = found && (repo.symrefs.get(found) ?? found)
    if (!ref?.startsWith("refs/remotes/")) return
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

  // 설정 값. `-c`, 워크트리 설정, 저장소 설정 순으로 앞선다
  private setting(repo: Repo, tree: Worktree | null, key: string): string | undefined {
    const own = repo.config.get("extensions.worktreeconfig") === "true" ? tree?.config?.get(key) : undefined
    return this.overrides.get(key) ?? own ?? repo.config.get(key)
  }

  private isOff(repo: Repo, tree: Worktree | null, key: string): boolean {
    return /^(?:false|off|no|0)$/i.test(this.setting(repo, tree, key) ?? "")
  }

  // 설정이 이름 변경을 찾게 하는가. 값이 있는 첫 열쇠를 따른다. 복사까지 찾는 copies 는 다루지 않는다
  private renameSetting(repo: Repo, tree: Worktree | null, keys: string[], all: string[]): boolean {
    const value = keys.map((key) => this.setting(repo, tree, key)).find((one) => one !== undefined)
    if (value === undefined || /^(?:true|on|yes|1)$/i.test(value)) return true
    return /^(?:false|off|no|0)?$/i.test(value) ? false : unsupported(all)
  }

  // 다루지 않는 diff.* 설정이 있으면 거절한다. 접두어 설정은 패치에만 걸리고, 접두어를 옵션으로 정하면 실제 git 도 읽지 않는다.
  // diff.renames 는 renameSetting 이 본다
  private checkDiffSettings(repo: Repo, tree: Worktree | null, flags: string[], patch: boolean, all: string[]): void {
    const fixed = !patch || (flags.includes("--src-prefix=a/") && flags.includes("--dst-prefix=b/"))
    for (const key of new Set([...this.overrides.keys(), ...(tree?.config?.keys() ?? []), ...repo.config.keys()])) {
      if (!key.startsWith("diff.") || key === "diff.renames" || this.setting(repo, tree, key) === undefined) continue
      if ((key === "diff.noprefix" || key === "diff.mnemonicprefix") && (fixed || this.isOff(repo, tree, key))) continue
      unsupported(all)
    }
  }

  // 패치의 꼴을 바꾸는 diff 속성(-diff, diff=java, binary)이 바뀐 파일의 위 폴더에 있으면 거절한다. 규칙이 그 파일에 맞는지는 따지지 않는다.
  // --text 를 주면 -diff 와 binary 는 힘이 없다. 작업 폴더에 없는 .gitattributes 는 색인에서, 작업 폴더가 없는 저장소는 HEAD 에서 읽는다
  private checkDiffAttributes(repo: Repo, tree: Worktree | null, list: Change[], asText: boolean, all: string[]): void {
    if (list.length === 0) return
    const stored = tree ? tree.index : this.treeOf(this.headSha(repo, tree))
    const shared = this.setting(repo, tree, "core.attributesfile")
    const entries = [readEntry(join(repo.common, "info", "attributes")), shared ? readEntry(resolve(tree?.dir ?? repo.dir, shared)) : undefined]
    const folders = new Set([""])
    for (const path of list.flatMap((change) => [change.path, change.from ?? change.path])) {
      for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at + 1))
    }
    for (const folder of folders) {
      const file = `${folder}.gitattributes`
      entries.push((tree && readEntry(join(tree.dir, file))) ?? stored[file])
    }
    const touches = asText ? /^diff=/ : /^(?:-?diff|diff=.*|binary)$/
    const rows = entries.flatMap((entry) => (entry && entry.mode !== "120000" ? entry.text.split("\n") : []))
    if (
      rows.some(
        (row) =>
          !row.trimStart().startsWith("#") &&
          row
            .trim()
            .split(/\s+/)
            .slice(1)
            .some((word) => touches.test(word)),
      )
    )
      unsupported(all)
  }

  // 이 저장소의 경로 표기. core.quotePath 를 끄면 ASCII 밖 글자를 그대로 둔다
  private quoter(repo: Repo, tree: Worktree | null): (path: string) => string {
    const raw = this.isOff(repo, tree, "core.quotepath")
    return (path) => quotePath(path, raw)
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
    return this.refSha(repo, rest[1]) ? ok() : fail(1, "")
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

  // 추적하는 파일의 상태 줄. x 는 커밋과 색인, y 는 색인과 작업 파일의 차이고 from 은 이름을 바꾼 파일의 옛 경로다
  private statusRows(repo: Repo, tree: Worktree, renames: boolean): Array<{ code: string; path: string; from?: string }> {
    const staged = new Map(changes(this.treeOf(this.headSha(repo, tree)), tree.index, renames).map((change) => [change.path, change]))
    const work = new Map(changes(tree.index, this.workFiles(tree)).map((change) => [change.path, change.kind]))
    return [...new Set([...staged.keys(), ...work.keys()])].sort(byteOrder).map((path) => ({ code: `${staged.get(path)?.kind ?? " "}${work.get(path) ?? " "}`, path, from: staged.get(path)?.from }))
  }

  // 추적하지 않는 것의 경로. 추적하는 파일이 없는 폴더는 all 이 아니면 폴더째(끝에 /) 묶는다
  private untrackedRows(repo: Repo, tree: Worktree, all: boolean): string[] {
    const { files, nested } = this.untracked(repo, tree)
    if (all) return [...files, ...nested].sort(byteOrder)
    const tracked = folderSet(tree.index)
    const shown = [...files, ...nested].map((path) => {
      const parts = path.split("/")
      const at = parts.findIndex((_, i) => i < parts.length - 1 && !tracked.has(parts.slice(0, i + 1).join("/")))
      return at < 0 ? path : `${parts.slice(0, at + 1).join("/")}/`
    })
    // 추적하던 파일 자리에 생긴 폴더를 접으면 색인의 이름과 같아져 실제 git 은 내지 않는다
    return [...new Set(shown)].filter((path) => !(path.replace(/\/$/, "") in tree.index)).sort(byteOrder)
  }

  private dirty(repo: Repo, tree: Worktree): boolean {
    return this.statusRows(repo, tree, false).length > 0 || this.untrackedRows(repo, tree, false).length > 0
  }

  // --porcelain [-z] [--untracked-files=all|normal|no]. 추적하는 파일의 줄이 먼저, 추적하지 않는 줄이 뒤다.
  // -z 는 경로를 따옴표 없이 NUL 로 끝내고, 이름 변경을 `R  <새 경로>\0<옛 경로>\0` 으로 낸다
  cmdStatus(args: string[], cwd: string, all: string[]): GitResult {
    const zero = args.includes("-z")
    const given = args.find((a) => a.startsWith("--untracked-files="))?.slice("--untracked-files=".length)
    if (!args.includes("--porcelain") || args.some((a) => a !== "--porcelain" && a !== "-z" && !a.startsWith("--untracked-files="))) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const mode = given ?? this.setting(repo, tree, "status.showuntrackedfiles") ?? "normal"
    if (!["all", "normal", "no"].includes(mode)) return unsupported(all)
    // 이 꼴은 공백이 든 경로도 따옴표로 감싼다
    const quote = this.quoter(repo, tree)
    const show = (path: string) => (quote(path) === path && path.includes(" ") ? `"${path}"` : quote(path))
    const renames = this.renameSetting(repo, tree, ["status.renames", "diff.renames"], all)
    const rows = this.statusRows(repo, tree, renames).map(({ code, path, from }) => {
      if (zero) return `${code} ${path}\0${from === undefined ? "" : `${from}\0`}`
      return `${code} ${from === undefined ? "" : `${show(from)} -> `}${show(path)}\n`
    })
    const others = mode === "no" ? [] : this.untrackedRows(repo, tree, mode === "all").map((path) => (zero ? `?? ${path}\0` : `?? ${show(path)}\n`))
    return ok([...rows, ...others].join(""))
  }

  // --diff-filter 의 값. 대문자 종류만 다룬다(소문자는 빼기, * 는 하나라도 있으면 모두다)
  private diffFilter(args: string[], all: string[]): (change: Change) => boolean {
    const given = args.find((a) => a.startsWith("--diff-filter="))?.slice("--diff-filter=".length)
    if (given === undefined) return () => true
    if (!/^[ACDMRTUXB]+$/.test(given)) return unsupported(all)
    return (change) => given.includes(change.kind)
  }

  // 이름 목록(--name-only)과 이름 상태(--name-status)의 줄
  private nameLines(list: Change[], status: boolean, zero: boolean, quote: (path: string) => string): string {
    const [end, gap] = zero ? ["\0", "\0"] : ["\n", "\t"]
    const show = zero ? (path: string) => path : quote
    return list
      .map(({ path, kind, from, score }) => {
        if (!status) return `${show(path)}${end}`
        return from === undefined ? `${kind}${gap}${show(path)}${end}` : `${kind}${String(score).padStart(3, "0")}${gap}${show(from)}${gap}${show(path)}${end}`
      })
      .join("")
  }

  // -U0 꼴의 패치. asText 가 아니면 NUL 이 든 내용은 줄을 내지 않는다
  private patch(from: Tree, to: Tree, list: Change[], asText: boolean, quote: (path: string) => string): string {
    let text = ""
    const file = (path: string, old: Entry | undefined, now: Entry | undefined, was = path, score = 100) => {
      const [a, b] = [quote(`a/${was}`), quote(`b/${path}`)]
      text += `diff --git ${a} ${b}\n`
      if (!old) text += `new file mode ${now!.mode}\n`
      else if (!now) text += `deleted file mode ${old.mode}\n`
      else if (old.mode !== now.mode) text += `old mode ${old.mode}\nnew mode ${now.mode}\n`
      if (was !== path) text += `similarity index ${score}%\nrename from ${quote(was)}\nrename to ${quote(path)}\n`
      const [before, after] = [old?.text ?? "", now?.text ?? ""]
      if (old && now && before === after) return
      text += `index ${old ? blob(before) : "0000000"}..${now ? blob(after) : "0000000"}${old && now && old.mode === now.mode ? ` ${old.mode}` : ""}\n`
      const [left, right] = [old ? a : "/dev/null", now ? b : "/dev/null"]
      const body = hunks(before, after)
      if (!asText && (before.includes("\0") || after.includes("\0"))) text += `Binary files ${left} and ${right} differ\n`
      // 이름에 공백이 있으면 줄 끝에 탭을 붙인다
      else if (body) text += `--- ${left}${left.includes(" ") ? "\t" : ""}\n+++ ${right}${right.includes(" ") ? "\t" : ""}\n${body}`
    }
    for (const { path, kind, from: was, score } of list) {
      // 파일과 링크 사이의 바뀜은 지움과 더함 둘로 낸다
      if (kind === "T") {
        file(path, from[path], undefined)
        file(path, undefined, to[path])
      } else file(path, from[was ?? path], to[path], was, score)
    }
    return text
  }

  // 견주는 두 쪽: --cached 는 커밋(기본 HEAD)과 색인, 커밋 하나는 그 커밋과 작업 파일, 커밋 둘(<a> <b>, <a>..<b>)은 두 커밋,
  // <a>...<b> 는 두 커밋의 merge-base 와 <b> 다. merge-tree 와 write-tree 가 낸 트리 id 도 받는다. `--` 뒤 경로는 cwd 기준이다.
  // 이름 변경은 실제 git 처럼 --no-renames 가 없으면 찾고, -M 과 함께 주면 뒤의 것을 따른다. 옵션 없는 diff(색인과 작업 파일)와 -U0 이 아닌 패치는 다루지 않는다
  cmdDiff(args: string[], cwd: string, all: string[]): GitResult {
    const passive = ["--text", "--no-textconv", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "-M", "--find-renames"]
    const forms = ["--name-only", "--name-status", "-U0", "--quiet"]
    const dash = args.indexOf("--")
    const head = dash < 0 ? args : args.slice(0, dash)
    const flags = head.filter((a) => a.startsWith("-"))
    if (flags.some((a) => ![...passive, ...forms, "--cached", "--staged", "-z"].includes(a) && !a.startsWith("--diff-filter="))) return unsupported(all)
    const form = forms.filter((a) => flags.includes(a))
    const zero = flags.includes("-z")
    if (form.length !== 1 || (zero && !form[0].startsWith("--name"))) return unsupported(all)
    const wanted = this.diffFilter(flags, all)
    const { repo, tree } = this.locate(cwd)
    let revs = head.filter((a) => !a.startsWith("-"))
    const range = revs.length === 1 ? /^(.*?)(\.\.\.?)(.*)$/.exec(revs[0]) : null
    if (range) {
      const [left, right] = [range[1], range[3]].map((rev) => this.mustResolve(repo, tree, rev || "HEAD"))
      const base = range[2] === "..." ? this.mergeBases(repo, left, right)[0] : left
      if (!base) return fail(128, `fatal: ${revs[0]}: no merge base\n`)
      revs = [base, right]
    }
    const cached = flags.includes("--cached") || flags.includes("--staged")
    if (revs.length > (cached ? 1 : 2) || (!cached && revs.length === 0)) return unsupported(all)
    const work = revs.length < 2 ? this.worktreeOf(cwd).tree : null
    const treeAt = (rev: string) => this.trees.get(rev) ?? this.treeOf(this.mustResolve(repo, tree, rev))
    const inScope = this.pathspec(tree, cwd, dash < 0 ? [] : args.slice(dash + 1), all)
    const from = pickTree(revs.length ? treeAt(revs[0]) : this.treeOf(this.headSha(repo, tree)), inScope)
    const to = pickTree(cached ? work!.index : work ? this.workFiles(work) : treeAt(revs[1]), inScope)
    this.checkDiffSettings(repo, tree, flags, form[0] === "-U0", all)
    const asked = flags.findLast((a) => a === "--no-renames" || a === "-M" || a === "--find-renames")
    const renames = asked ? asked !== "--no-renames" : this.renameSetting(repo, tree, ["diff.renames"], all)
    const list = changes(from, to, renames).filter(wanted)
    if (form[0] === "--quiet") return list.length ? fail(1, "") : ok()
    if (form[0] === "-U0") this.checkDiffAttributes(repo, tree, list, flags.includes("--text"), all)
    const quote = this.quoter(repo, tree)
    return ok(form[0] === "-U0" ? this.patch(from, to, list, flags.includes("--text"), quote) : this.nameLines(list, form[0] === "--name-status", zero, quote))
  }

  // ---- log, show, cat-file ----

  cmdLog(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    let format: string | null = null
    let limit = Infinity
    const forms: string[] = []
    // 병합 커밋의 변경을 내는 방식. 기본은 내지 않는다. first 는 첫 부모와의 차이(--first-parent 의 기본), combined 는 모든 부모와 다른 파일(-c)이다
    let merges: "first" | "combined" | null = null
    let separated = false
    let firstParent = false
    let reverse = false
    let fullHistory = false
    const include: string[] = []
    const exclude: string[] = []
    let not = false
    let grep: string | null = null
    let fixed = false
    // -- 뒤 경로. 주면 그 경로 아래가 바뀐 커밋만 낸다
    let specs: string[] = []
    const passive = new Set(["-U0", "--text", "--no-textconv", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "-z"])
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === "--") {
        specs = args.slice(i + 1)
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
      else if (a === "--name-only" || a === "--name-status" || a === "-p") forms.push(a)
      else if (a === "-c") merges = "combined"
      else if (a === "--diff-merges=first-parent") merges = "first"
      else if (a === "--full-history") fullHistory = true
      else if (a === "--first-parent") firstParent = true
      else if (a === "--reverse") reverse = true
      else if (a.startsWith("--diff-filter=")) continue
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
    const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args
    const zero = options.includes("-z")
    const form = forms[0]
    // -p 는 -U0 과 함께만, -c 는 이름 목록과 함께만 다룬다
    // --diff-merges 만 주면 실제 git 은 병합 커밋의 패치를 낸다
    if (
      format === null ||
      forms.length > 1 ||
      (merges !== null && !form) ||
      (form === "-p" && (zero || !options.includes("-U0"))) ||
      (merges === "combined" && (form !== "--name-only" || options.some((a) => a.startsWith("--diff-filter="))))
    )
      return unsupported(all)
    const filtered = options.some((a) => a.startsWith("--diff-filter="))
    const wanted = this.diffFilter(options, all)
    const inScope = this.pathspec(tree, cwd, specs, all)
    if (include.length === 0) include.push(this.mustResolve(repo, tree, "HEAD"))
    // %S(커밋에 닿은 참조 이름). 참조 끝 커밋이 먼저 자기 참조 이름을 받고(이름순, HEAD 는 끝), 부모는 처음 닿은 자식의 이름을 받는다
    const sources = new Map<string, string>()
    if (format.includes("%S")) {
      const tips: Array<[string, string]> = [...repo.refs].filter(([name]) => name.startsWith("refs/")).sort(([x], [y]) => byteOrder(x, y))
      const head = this.headSha(repo, tree)
      if (head) tips.push(["HEAD", head])
      for (const [name, sha] of tips) if (include.includes(sha) && !sources.has(sha)) sources.set(sha, name)
      for (const sha of this.walk(repo, include, [])) {
        for (const parent of this.commit(sha).parents) if (!sources.has(parent) && sources.has(sha)) sources.set(parent, sources.get(sha)!)
      }
    }
    // git log --grep 은 정규식을 받는 옵션이라 호출자가 준 정규식을 그대로 쓰는 것이 본래 동작이다.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const matches = (message: string) => grep === null || (fixed ? message.includes(grep) : new RegExp(grep).test(message))
    const found = this.walk(repo, include, exclude, { firstParent, fullHistory, inScope: specs.length ? inScope : undefined }).filter((sha) => matches(this.commit(sha).message))
    if (reverse) found.splice(limit)
    if (reverse) found.reverse()
    merges ??= firstParent ? "first" : null
    // 파일 목록도 --diff-filter 도 없으면 변경을 견주지 않아 diff 설정이 답을 바꾸지 않는다
    if (form || filtered) this.checkDiffSettings(repo, tree, options, form === "-p", all)
    const renames = Boolean(form || filtered) && !options.includes("--no-renames") && this.renameSetting(repo, tree, ["diff.renames"], all)
    const quote = this.quoter(repo, tree)
    const end = zero ? "\0" : "\n"
    let out = ""
    let shown = 0
    for (const sha of found) {
      if (shown >= limit) break
      const c = this.commit(sha)
      const parents = this.parentsOf(repo, sha)
      // 파일 목록을 쓰지 않는 꼴이면 트리를 비교하지 않는다
      const listing = Boolean(form || filtered) && (parents.length < 2 || Boolean(merges))
      const now = listing ? pickTree(c.tree, inScope) : {}
      const before = listing ? pickTree(this.treeOf(parents[0]), inScope) : {}
      let list = changes(before, now, renames)
      if (listing && parents.length > 1 && merges === "combined") {
        const others = parents.slice(1).map((parent) => new Set(changes(pickTree(this.treeOf(parent), inScope), now, renames).map((change) => change.path)))
        list = list.filter((change) => others.every((paths) => paths.has(change.path)))
      }
      list = list.filter(wanted)
      // --diff-filter 를 주면 남는 변경이 없는 커밋은 머리 줄도 내지 않는다
      if (filtered && list.length === 0) continue
      // --pretty=format: 은 커밋 사이에, --format= 은 커밋마다 끝에 구분 글자를 넣는다. 머리 줄과 변경 사이에는 빈 줄(-c 의 병합이면 구분 글자)이 있다
      if (separated && shown > 0) out += end
      out += `${expand(format, c, sources.get(sha) ?? "")}${format && !separated ? end : ""}`
      shown++
      // -c 의 병합은 이름이 없어도 빈 줄을 낸다
      const joined = parents.length > 1 && merges === "combined"
      if (!form || (list.length === 0 && !joined)) continue
      if (format) out += joined ? end : "\n"
      if (form === "-p") this.checkDiffAttributes(repo, tree, list, options.includes("--text"), all)
      out += form === "-p" ? this.patch(before, now, list, options.includes("--text"), quote) : this.nameLines(list, form === "--name-status", zero, quote)
    }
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
      return staged === undefined ? fail(128, `fatal: path '${path}' does not exist (neither on disk nor in the index)\n`) : ok(staged.text)
    }
    const sha = this.resolveRev(repo, tree, rev)
    if (!sha) return fail(128, `fatal: invalid object name '${rev}'.\n`)
    const entry = this.commit(sha).tree[path]
    if (entry === undefined) return fail(128, `fatal: path '${path}' does not exist in '${rev}'\n`)
    return ok(entry.text)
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
    const hit = this.ignoreHit(tree, this.ignoreRules(repo, tree), cwd, rest[0], args.includes("--no-index"))
    return hit && !hit.negated ? ok() : fail(1, "")
  }

  // 경로에 걸린 마지막 규칙. 색인에 있는 파일과 추적하는 파일이 든 폴더는 noIndex 가 아니면 걸리지 않는다.
  // `build/` 로 물으면 폴더 안을 묻는 것이라 `build/*` 에도 걸린다
  private ignoreHit(tree: Worktree, rules: IgnoreRules, cwd: string, path: string, noIndex = false): IgnoreRule | undefined {
    const rel = this.pathIn(tree, cwd, path)
    const asked = path.endsWith("/") ? `${rel}/` : rel
    this.notBeyondLink(tree, asked, path)
    if (rel === "" || (!noIndex && (asked in tree.index || folderSet(tree.index).has(rel)))) return undefined
    return rules.find(asked, path.endsWith("/") || !!lstat(join(tree.dir, rel))?.isDirectory())
  }

  // 심볼릭 링크 너머의 경로는 실제 git 처럼 거절한다. rel 은 저장소 최상위 기준, shown 은 받은 경로다
  private notBeyondLink(tree: Worktree, rel: string, shown: string): void {
    for (let at = rel.indexOf("/"); at >= 0; at = rel.indexOf("/", at + 1))
      if (lstat(join(tree.dir, rel.slice(0, at)))?.isSymbolicLink()) refuse(128, `fatal: pathspec '${shown}' is beyond a symbolic link\n`)
  }

  // check-ignore -v <경로>. 걸린 마지막 규칙의 `출처:줄:규칙<TAB>경로` 를 낸다. 부정(!) 규칙도 내고, 걸리지 않으면 1 이다
  private checkIgnoreVerbose(path: string, cwd: string): GitResult {
    const { repo, tree } = this.worktreeOf(cwd)
    const hit = this.ignoreHit(tree, this.ignoreRules(repo, tree), cwd, path)
    return hit ? ok(`${quotePath(hit.shown)}:${hit.line}:${hit.text}\t${this.quoter(repo, tree)(path)}\n`) : fail(1, "")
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
        const hit = this.ignoreHit(tree, rules, cwd, path)
        return hit && !hit.negated
      })
    return hits.length ? ok(hits.map((path) => `${path}\0`).join("")) : fail(1, "")
  }

  // ---- 원격 ----

  cmdLsRemote(args: string[], cwd: string, all: string[]): GitResult {
    // --symref <원격> HEAD: 원격 HEAD 가 가리키는 브랜치(`ref: <참조>\tHEAD`)와 그 커밋을 낸다
    if (args.length === 3 && args[0] === "--symref" && args[2] === "HEAD") {
      const { repo } = this.locate(cwd)
      const { remote } = this.remoteRepo(repo, args[1])
      const target = this.headRef(remote)
      const sha = this.headOf(remote)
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
    const head = this.headOf(remote)
    const refs = new Map(remote.refs)
    if (head) refs.set("HEAD", head)
    else refs.delete("HEAD")
    const rows = [...refs].filter(([name]) => (!heads || name.startsWith("refs/heads/")) && (patterns.length === 0 || patterns.some((p) => name === p || name.endsWith(`/${p}`))))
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
    // 보내는 참조에 건 기대 값이 원격과 다르면 거절하고(false), 맞으면 갈라진 이력도 바꿔 쓴다(true). 걸지 않았으면 undefined 다.
    // 값을 적지 않으면 원격 추적 브랜치의 값, 빈 값이나 0 이 40개인 값이면 원격에 없어야 한다는 뜻이다
    const leaseFor = (dst: string): boolean | undefined => {
      const item = lease.find((given) => [dst, dst.replace(/^refs\/heads\//, "")].includes(given.split(":")[0]))
      if (item === undefined) return undefined
      const expect = item.includes(":") ? item.slice(item.indexOf(":") + 1) : null
      const tracking = `refs/remotes/${rest[0]}/${dst.replace(/^refs\/heads\//, "")}`
      const value = expect === null ? repo.refs.get(tracking) : /^(0{40})?$/.test(expect) ? "" : /^[0-9a-f]{40}$/.test(expect) ? expect : (this.resolveRev(repo, tree, expect) ?? unsupported(all))
      return value !== undefined && value === (remote.refs.get(dst) ?? "")
    }
    const stale = (from: string, dst: string) => fail(1, `To ${url}\n ! [rejected]        ${from}${dst.replace(/^refs\/heads\//, "")} (stale info)\nerror: failed to push some refs to '${url}'\n`)
    if (remove) {
      let err = ""
      for (const name of rest.slice(1)) {
        const dst = name.startsWith("refs/") ? name : `refs/heads/${name}`
        if (!remote.refs.has(dst)) {
          err += `error: unable to delete '${name}': remote ref does not exist\n`
          continue
        }
        if (leaseFor(dst) === false) return stale("(delete) -> ", dst)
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
    const leased = leaseFor(dst)
    if (!force && leased === false && old !== src) return stale(`${srcName} -> `, dst)
    if (!force && !leased && old && old !== src && !this.reachable(repo, [src]).has(old)) {
      const why = repo.objects.has(old) ? "non-fast-forward" : "fetch first"
      const hint =
        why === "fetch first"
          ? "hint: Updates were rejected because the remote contains work that you do not\nhint: have locally. This is usually caused by another repository pushing to\nhint: the same ref. If you want to integrate the remote changes, use\nhint: 'git pull' before pushing again.\n"
          : tree && "branch" in tree.head && dst === `refs/heads/${tree.head.branch}`
            ? "hint: Updates were rejected because the tip of your current branch is behind\nhint: its remote counterpart. If you want to integrate the remote changes,\nhint: use 'git pull' before pushing again.\n"
            : "hint: Updates were rejected because a pushed branch tip is behind its remote\nhint: counterpart. If you want to integrate the remote changes, use 'git pull'\nhint: before pushing again.\n"
      return fail(
        1,
        `To ${url}\n ! [rejected]        ${srcName} -> ${short} (${why})\nerror: failed to push some refs to '${url}'\n${hint}hint: See the 'Note about fast-forwards' in 'git push --help' for details.\n`,
      )
    }
    this.copyObjects(repo, remote, src)
    remote.refs.set(dst, src)
    if (dst.startsWith("refs/heads/") && repo.remotes.has(rest[0])) repo.refs.set(`refs/remotes/${rest[0]}/${short}`, src)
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
    // 가짜의 fetch 는 태그를 받지 않아 --no-tags 는 기본과 같다. 빈 --refmap= 은 준 참조만 받고 원격 추적 브랜치를 함께 옮기지 않게 한다
    const track = !args.includes("--refmap=")
    const writeHead = !args.includes("--no-write-fetch-head")
    const rest = args.filter((a, i) => !["-q", "--quiet", "--prune", "-p", "--no-tags", "--refmap=", "--no-write-fetch-head"].includes(a) && (at < 0 || (i !== at && i !== at + 1)))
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
      const remoteHead = this.headRef(remote)
      if (remoteHead?.startsWith("refs/heads/") && remote.refs.has(remoteHead) && !repo.symrefs.has(`${prefix}HEAD`))
        repo.symrefs.set(`${prefix}HEAD`, `${prefix}${remoteHead.slice("refs/heads/".length)}`)
      return ok()
    }
    // 앞의 + 는 빨리 감기가 아니어도 받으라는 뜻이다. 가짜는 늘 덮어쓰므로 떼고 읽는다
    const refspec = rest[1].replace(/^\+/, "")
    const [srcSpec, dstSpec] = refspec.includes(":") ? refspec.split(":") : [refspec, null]
    // refs/heads/*:<자리>/* 는 원격의 모든 브랜치를 그 자리에 받는다. --prune 은 그 자리에서 원격에 없는 것을 지운다. 추적 브랜치를 함께 옮기는 꼴은 다루지 않는다
    if (srcSpec === "refs/heads/*") {
      if (track || depth !== undefined || !dstSpec || !/^refs\/[^*]+\/\*$/.test(dstSpec)) return unsupported(all)
      const prefix = dstSpec.slice(0, -1)
      if (prune) for (const kept of Array.from(repo.refs.keys())) if (kept.startsWith(prefix) && !remote.refs.has(`refs/heads/${kept.slice(prefix.length)}`)) repo.refs.delete(kept)
      for (const [branch, tip] of remote.refs) {
        if (!branch.startsWith("refs/heads/")) continue
        this.copyObjects(remote, repo, tip)
        repo.refs.set(`${prefix}${branch.slice("refs/heads/".length)}`, tip)
      }
      // 여럿을 받으면 FETCH_HEAD 는 이름 순으로 첫 브랜치다
      const first = [...remote.refs.keys()].filter((ref) => ref.startsWith("refs/heads/")).sort(byteOrder)[0]
      const target = tree ?? repo.worktrees[0]
      if (target && first && writeHead) target.fetchHead = remote.refs.get(first)
      return ok()
    }
    const name = srcSpec.startsWith("refs/") ? srcSpec : `refs/heads/${srcSpec}`
    const sha = remote.refs.get(name) ?? (/^[0-9a-f]{40}$/.test(srcSpec) && remote.objects.has(srcSpec) ? srcSpec : undefined)
    if (!sha) return fail(128, `fatal: couldn't find remote ref ${srcSpec}\n`)
    this.copyObjects(remote, repo, sha, depth)
    if (track && name.startsWith("refs/heads/") && remote.refs.has(name) && repo.remotes.has(rest[0])) repo.refs.set(`refs/remotes/${rest[0]}/${name.slice("refs/heads/".length)}`, sha)
    // src:dst 는 받은 끝을 로컬 참조 dst 에 둔다
    if (dstSpec) repo.refs.set(dstSpec.startsWith("refs/") ? dstSpec : `refs/heads/${dstSpec}`, sha)
    // FETCH_HEAD 는 워크트리마다 둔다. bare 저장소에서 부르면 첫 워크트리 칸이 없어 기억하지 않는다
    const target = tree ?? repo.worktrees[0]
    if (target && writeHead) target.fetchHead = sha
    return ok()
  }

  // ---- worktree ----

  // 목록 순서. 주 워크트리가 먼저이고 연결 워크트리는 전체 경로 순이다(실제 git 과 같다)
  private listed(repo: Repo): Worktree[] {
    const main = repo.bare ? [] : repo.worktrees.slice(0, 1)
    const linked = repo.worktrees.slice(main.length).sort((x, y) => byteOrder(x.dir, y.dir))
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
        if (verbose || dry) err += `Removing worktrees/${tree.name}: ${PRUNABLE}\n`
        if (dry) continue
        repo.worktrees.splice(repo.worktrees.indexOf(tree), 1)
        rmSync(this.gitDirOf(repo, tree), { recursive: true, force: true })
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
      const remoteStart = plain[1] !== undefined && !!this.findRef(repo, plain[1])?.startsWith("refs/remotes/")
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
      // git 폴더 이름은 참조에 쓸 수 없는 글자를 "-" 로 바꾼 폴더 이름이다. 드문 꼴은 다루지 않는다
      const folder = basename(dir)
        .replace(/^\./, "-")
        .replace(/[\0-\x20\x7f~^:?*[\\]/g, "-")
      if (/\.\.|@\{|\.$|\.lock$/.test(folder)) return unsupported(all)
      mkdirSync(dir, { recursive: true })
      const tree = this.treeOf(sha)
      for (const [path, entry] of Object.entries(tree)) writeEntry(dir, path, entry)
      // 폴더 이름이 같은 워크트리가 있으면 실제 git 처럼 번호를 붙인다
      const names = new Set(repo.worktrees.map((one) => one.name))
      let name = folder
      for (let n = 1; names.has(name); n++) name = `${folder}${n}`
      const gitDir = join(repo.common, "worktrees", name)
      mkdirSync(gitDir, { recursive: true })
      writeFileSync(join(dir, ".git"), `gitdir: ${gitDir}\n`)
      // 실제 git 의 첫 기록: 빈 줄 하나, 브랜치면 그 뒤에 reset 줄이다
      const made: Worktree = { dir, name, head, index: { ...tree }, reflog: [] }
      repo.worktrees.push(made)
      for (const text of "branch" in head ? ["", "reset: moving to HEAD"] : [""]) this.noteMove(repo, made, text)
      return ok()
    }
    if (sub === "remove") {
      const plain = rest.filter((a) => a !== "--force" && a !== "-f")
      if (plain.length !== 1 || rest.some((a) => a.startsWith("-") && a !== "--force" && a !== "-f")) return unsupported(all)
      const dir = realish(isAbsolute(plain[0]) ? plain[0] : join(cwd, plain[0]))
      const at = repo.worktrees.findIndex((t) => t.dir === dir)
      if (at <= 0) return fail(128, `fatal: '${plain[0]}' is not a working tree\n`)
      const tree = repo.worktrees[at]
      if (!rest.includes("--force") && !rest.includes("-f") && this.dirty(repo, tree)) {
        return fail(128, `fatal: '${plain[0]}' contains modified or untracked files, use --force to delete it\n`)
      }
      repo.worktrees.splice(at, 1)
      rmSync(dir, { recursive: true, force: true })
      rmSync(this.gitDirOf(repo, tree), { recursive: true, force: true })
      return ok()
    }
    return unsupported(all)
  }

  // ---- 커밋 그래프 ----

  // 커밋 시각이 늦은 것부터. 시각이 같으면 나중에 만든 것부터다
  private newestFirst(shas: string[]): string[] {
    const rank = new Map([...this.commits.keys()].map((sha, i) => [sha, i]))
    return [...shas].sort((x, y) => this.commit(y).time - this.commit(x).time || rank.get(y)! - rank.get(x)!)
  }

  private parentsOf(repo: Repo, sha: string): string[] {
    return this.shallow.get(repo.common)?.has(sha) ? [] : this.commit(sha).parents.filter((parent) => repo.objects.has(parent))
  }

  // log 와 rev-list 의 순서. 끝 커밋부터 부모로 내려가며 시각이 늦은 커밋을 먼저 낸다. 부모는 자식보다 먼저 나오지 않는다.
  // 시각이 같으면 실제 git 은 먼저 닿은 것부터 낸다. 가짜는 시각을 정해 준 커밋만 그렇게 하고, 지금 시각으로 만든 커밋은 나중에 만든 것부터 낸다.
  // 빠른 테스트의 결과가 커밋 사이에 초가 넘어갔는지에 따라 달라지지 않게 하려는 것이다.
  // inScope 를 주면 그 경로가 바뀐 커밋만 낸다. 병합 커밋이 한 부모와 같으면 그 부모만 따라간다(fullHistory 면 모두 따라간다)
  private walk(repo: Repo, include: string[], exclude: string[], how: { firstParent?: boolean; fullHistory?: boolean; inScope?: (path: string) => boolean } = {}): string[] {
    const hidden = this.reachable(repo, exclude)
    const rank = new Map([...this.commits.keys()].map((sha, i) => [sha, i]))
    const older = (x: Commit, y: Commit) => x.time < y.time || (x.time === y.time && !x.dated && !y.dated && rank.get(x.sha)! < rank.get(y.sha)!)
    const seen = new Set<string>()
    const queue: Commit[] = []
    const push = (sha: string) => {
      if (seen.has(sha) || hidden.has(sha) || !repo.objects.has(sha)) return
      seen.add(sha)
      const at = queue.findIndex((waiting) => older(waiting, this.commit(sha)))
      queue.splice(at < 0 ? queue.length : at, 0, this.commit(sha))
    }
    for (const sha of include) push(sha)
    const out: string[] = []
    for (let c = queue.shift(); c; c = queue.shift()) {
      let parents = this.parentsOf(repo, c.sha)
      if (how.firstParent) parents = parents.slice(0, 1)
      let changed = true
      if (how.inScope) {
        const now = pickTree(c.tree, how.inScope)
        const relevant = (sha: string) => !hidden.has(sha) || exclude.includes(sha)
        const differs = parents.map((parent) => changes(pickTree(this.treeOf(parent), how.inScope!), now).length > 0)
        const only = how.fullHistory ? -1 : parents.findIndex((parent, i) => !differs[i] && relevant(parent))
        const some = parents.some(relevant)
        changed = parents.length === 0 ? Object.keys(now).length > 0 : only < 0 && differs.some((differ, i) => differ && (!some || relevant(parents[i])))
        if (only >= 0) parents = [parents[only]]
      }
      if (changed) out.push(c.sha)
      for (const parent of parents) push(parent)
    }
    return out
  }

  // 트리 id. 실제 git 의 트리 객체 id 와 같은 값이다(파일은 모두 100644 로 본다). commit-tree 가 다시 푼다
  private readonly trees = new Map<string, Tree>([[EMPTY_TREE, {}]])
  private treeId(tree: Tree): string {
    const id = gitTreeHash(tree)
    this.trees.set(id, { ...tree })
    return id
  }

  // 커밋의 변경(첫 부모와의 차이)을 내용째 적은 글(파일 모드는 보지 않는다). 같은 글이면 cherry 가 같은 패치로 본다. 실제 git 처럼 바뀐 줄의 공백은 빼고 비교한다
  private patchId(sha: string): string {
    const c = this.commit(sha)
    const before = this.treeOf(c.parents[0])
    return JSON.stringify(
      changes(before, c.tree).map(({ path, kind }) => [path, kind, before[path]?.text ?? null, hunks(before[path]?.text ?? "", c.tree[path]?.text ?? "", false).replace(/[ \t]/g, "")]),
    )
  }

  // 범위 인자(A..B, --not, --remotes, --glob=<참조 접두>*)를 포함과 제외 커밋으로 푼다
  private revRange(repo: Repo, tree: Worktree | null, args: string[], all: string[]): { include: string[]; exclude: string[] } {
    const include: string[] = []
    const exclude: string[] = []
    let not = false
    for (const a of args) {
      if (a === "--not") not = !not
      else if (a === "--remotes" || a.startsWith("--remotes=")) {
        const prefix = a === "--remotes" ? "refs/remotes/" : `refs/remotes/${a.slice("--remotes=".length)}/`
        ;(not ? exclude : include).push(...[...repo.refs].filter(([name]) => name.startsWith(prefix)).map(([, sha]) => sha))
      } else if (/^--glob=refs\/[^*?[]+\/\*$/.test(a)) {
        const prefix = a.slice("--glob=".length, -1)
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
    if (args[0] === "--parents" && args.includes("-n")) {
      if (args.length !== 4 || args[1] !== "-n" || args[2] !== "1") return unsupported(all)
      const sha = this.mustResolve(repo, tree, args[3])
      return ok(`${[sha, ...this.commit(sha).parents].join(" ")}\n`)
    }
    const count = args.includes("--count")
    const noMerges = args.includes("--no-merges")
    // --topo-order --reverse --parents: 부모를 자식보다 먼저, 커밋마다 부모와 함께 낸다
    const topo = args.includes("--topo-order")
    const parents = args.includes("--parents")
    if ([topo, parents, args.includes("--reverse")].some((given) => given !== topo) || (topo && (count || noMerges))) return unsupported(all)
    const { include, exclude } = this.revRange(
      repo,
      tree,
      args.filter((a) => !["--count", "--no-merges", "--topo-order", "--reverse", "--parents"].includes(a)),
      all,
    )
    if (include.length === 0) return unsupported(all)
    const walked = this.walk(repo, include, exclude)
    if (topo) {
      const rows = this.topoOrder(repo, walked).reverse()
      return ok(rows.map((sha) => `${[sha, ...this.parentsOf(repo, sha)].join(" ")}\n`).join(""))
    }
    const shas = walked.filter((sha) => !(noMerges && this.commit(sha).parents.length > 1))
    return ok(count ? `${shas.length}\n` : shas.map((sha) => `${sha}\n`).join(""))
  }

  // rev-list --topo-order 의 순서(commit.c 의 sort_in_topological_order). 자식을 모두 낸 커밋을 쌓아 두고 나중에 쌓은 것부터 낸다
  private topoOrder(repo: Repo, shas: string[]): string[] {
    const waiting = new Map(shas.map((sha) => [sha, 0]))
    for (const parent of shas.flatMap((sha) => this.parentsOf(repo, sha))) if (waiting.has(parent)) waiting.set(parent, waiting.get(parent)! + 1)
    const stack = shas.filter((sha) => waiting.get(sha) === 0).reverse()
    const out: string[] = []
    for (let sha = stack.pop(); sha !== undefined; sha = stack.pop()) {
      out.push(sha)
      for (const parent of this.parentsOf(repo, sha)) {
        if (!waiting.has(parent)) continue
        waiting.set(parent, waiting.get(parent)! - 1)
        if (waiting.get(parent) === 0) stack.push(parent)
      }
    }
    return out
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
      const bases = this.mergeBases(repo, a, b)
      return bases.length > 0 ? ok(bases.map((sha) => `${sha}\n`).join("")) : fail(1, "")
    }
    const base = this.mergeBases(repo, a, b)[0]
    return base ? ok(`${base}\n`) : fail(1, "")
  }

  // 공통 조상 가운데 다른 공통 조상의 조상이 아닌 것. 늦은 것부터다
  private mergeBases(repo: Repo, a: string, b: string): string[] {
    const fromB = this.reachable(repo, [b])
    const common = [...this.reachable(repo, [a])].filter((sha) => fromB.has(sha))
    const covered = new Set(common.flatMap((sha) => this.parentsOf(repo, sha)))
    return this.newestFirst(common.filter((sha) => !covered.has(sha)))
  }

  // 세 갈래 합치기의 기준 파일. 이력이 이어지지 않으면 실제 git 처럼 거절한다. 기준이 여럿이고 내용이 다르면 실제 git 은 기준끼리 먼저 합치는데, 가짜는 다루지 않는다
  private baseTree(repo: Repo, a: string, b: string, all: string[]): Tree {
    const bases = this.mergeBases(repo, a, b)
    if (bases.length === 0) return refuse(128, "fatal: refusing to merge unrelated histories\n")
    if (bases.some((sha) => changes(this.treeOf(bases[0]), this.treeOf(sha)).length)) return unsupported(all)
    return this.treeOf(bases[0])
  }

  cmdCherry(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length < 1 || args.length > 2 || args.some((a) => a.startsWith("-"))) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const upstream = this.mustResolve(repo, tree, args[0])
    const head = this.mustResolve(repo, tree, args[1] ?? "HEAD")
    const fromUp = this.reachable(repo, [upstream])
    const fromHead = this.reachable(repo, [head])
    const theirs = new Set([...fromUp].filter((sha) => !fromHead.has(sha) && this.commit(sha).parents.length < 2).map((sha) => this.patchId(sha)))
    const mine = this.walk(repo, [head], [upstream])
      .filter((sha) => this.commit(sha).parents.length < 2)
      .reverse()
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
      if (rest.length === 1) return unsupported(all)
      for (const spec of rest.slice(1)) {
        const inScope = this.pathspec(tree, cwd, [spec], all)
        if (!Object.keys(tree.index).some(inScope)) return fail(1, `error: pathspec '${spec}' did not match any file(s) known to git\n`)
      }
      for (const [path, entry] of Object.entries(pickTree(tree.index, this.pathspec(tree, cwd, rest.slice(1), all)))) writeEntry(tree.dir, path, entry)
      return ok()
    }
    const from = "branch" in tree.head ? tree.head.branch : tree.head.detached
    let head: Head
    let to: string
    let sha: string
    // 만들 브랜치의 시작점. 작업 파일을 바꾸지 못하면 브랜치도 만들지 않는다
    let start: string | undefined
    if (rest[0] === "--detach") {
      if (rest.length > 2) return unsupported(all)
      to = rest[1] ?? "HEAD"
      sha = this.mustResolve(repo, tree, to)
      head = { detached: sha }
    } else if (rest[0] === "-b") {
      if (rest.length < 2 || rest.length > 3) return unsupported(all)
      to = rest[1]
      if (repo.refs.has(`refs/heads/${to}`)) return fail(128, `fatal: a branch named '${to}' already exists\n`)
      // 커밋이 없는 저장소(빈 원격을 복제한 직후)는 HEAD 의 이름만 바꾼다. 참조는 첫 커밋이 만든다
      if (rest.length === 2 && !this.headSha(repo, tree)) {
        tree.head = { branch: to }
        this.noteMove(repo, tree, `checkout: moving from ${from} to ${to}`)
        return ok()
      }
      start = rest[2] ?? "HEAD"
      sha = this.mustResolve(repo, tree, start)
      head = { branch: to }
    } else if (rest.length === 1 && !rest[0].startsWith("-")) {
      to = rest[0]
      if (repo.refs.has(`refs/heads/${to}`)) {
        const holder = repo.worktrees.find((t) => t !== tree && "branch" in t.head && t.head.branch === to)
        if (holder) return fail(128, `fatal: '${to}' is already used by worktree at '${holder.dir}'\n`)
        head = { branch: to }
        sha = repo.refs.get(`refs/heads/${to}`)!
      } else {
        sha = this.mustResolve(repo, tree, to)
        head = { detached: sha }
      }
    } else return unsupported(all)
    const refused = this.switchTree(repo, tree, this.treeOf(this.headSha(repo, tree)), this.treeOf(sha), "checkout")
    if (refused) return fail(1, refused)
    if (start !== undefined) {
      repo.refs.set(`refs/heads/${to}`, sha)
      this.autoTrack(repo, to, start)
    }
    tree.head = head
    this.noteMove(repo, tree, `checkout: moving from ${from} to ${to}`)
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
    if (ffOnly && this.mergeBases(repo, ours, theirs).length && !this.reachable(repo, [theirs]).has(ours)) return fail(128, "fatal: Not possible to fast-forward, aborting.\n")
    if (!noFf && this.reachable(repo, [theirs]).has(ours)) {
      const refused = this.switchTree(repo, tree, before, this.treeOf(theirs), "merge")
      if (refused) return fail(1, refused)
      this.moveHead(repo, tree, theirs)
      this.noteMove(repo, tree, `merge ${revs[0]}: Fast-forward`)
      return ok()
    }
    // 세 갈래 병합. 충돌한 상태는 이 가짜가 다루지 않는다
    const base = this.baseTree(repo, ours, theirs, all)
    if (message === undefined && /[~^]/.test(revs[0])) return unsupported(all)
    const { merged, conflicted, blended } = mergeTrees(base, before, this.treeOf(theirs), () => unsupported(all))
    if (conflicted.length) return unsupported(all)
    const failed = "Merge with strategy ort failed.\n"
    const staged = changes(before, tree.index).map((change) => change.path)
    if (staged.length) return fail(2, `error: Your local changes to the following files would be overwritten by merge:\n  ${staged.join(" ")}\n${failed}`)
    const refused = this.switchTree(repo, tree, before, merged, "merge")
    if (refused) return fail(2, `${refused}${failed}`)
    const ref = this.findRef(repo, revs[0]) ?? ""
    const kind = ref.startsWith("refs/heads/") ? "branch" : ref.startsWith("refs/remotes/") ? "remote-tracking branch" : ref.startsWith("refs/tags/") ? "tag" : "commit"
    const into = "branch" in tree.head ? tree.head.branch : "HEAD"
    const subject = message ?? `Merge ${kind} '${revs[0]}'${["main", "master"].includes(into) ? "" : ` into ${into}`}`
    const sha = this.newCommit([ours, theirs], merged, `${subject}\n`)
    repo.objects.add(sha)
    this.moveHead(repo, tree, sha)
    this.noteMove(repo, tree, `merge ${revs[0]}: Merge made by the 'ort' strategy.`)
    // 실제 git 은 -q 여도 줄 단위로 합친 파일을 알린다
    return ok(
      blended
        .sort(byteOrder)
        .map((path) => `Auto-merging ${path}\n`)
        .join(""),
    )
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
    const base = given === undefined ? this.baseTree(repo, ours, theirs, all) : this.treeOf(this.mustResolve(repo, tree, given))
    const { merged, conflicted } = mergeTrees(base, this.treeOf(ours), this.treeOf(theirs), () => unsupported(all))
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
    const refused = this.switchTree(repo, tree, before, this.treeOf(theirs), "merge")
    if (refused) return fail(1, refused)
    this.moveHead(repo, tree, theirs)
    this.noteMove(repo, tree, `pull ${rest.join(" ")}: Fast-forward`)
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
          .map((dir) => (zero ? `${shownPath(dir)}\0` : `${this.quoter(repo, tree)(shownPath(dir))}\n`))
          .join(""),
      )
    }
    // -r -z <커밋>: 파일마다 `<모드> blob <내용 id>\t<경로>\0` 이다
    if (args.length === 3 && args[0] === "-r" && args[1] === "-z") {
      const { repo, tree } = this.locate(cwd)
      const sha = this.resolveRev(repo, tree, args[2])
      if (!sha) return fail(128, `fatal: Not a valid object name ${args[2]}\n`)
      const files = this.treeOf(sha)
      return ok(
        Object.keys(files)
          .sort(byteOrder)
          .map((file) => `${files[file].mode} blob ${blobId(files[file].text)}\t${file}\0`)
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
    const quote = this.quoter(repo, tree)
    return ok(files.map((file) => `${quote(file)}\n`).join(""))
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
    // --date=unix 는 %gd 를 HEAD@{<초>} 로 낸다
    const formats: Record<string, (moved: Moved) => string> = { "show --format=%gs HEAD": ({ text }) => text, "show --format=%H %gd --date=unix HEAD": ({ sha, at }) => `${sha} HEAD@{${at}}` }
    const line = formats[args.join(" ")]
    if (!line) return unsupported(all)
    const { tree } = this.worktreeOf(cwd)
    return ok(
      [...tree.reflog]
        .reverse()
        .map((moved) => `${line(moved)}\n`)
        .join(""),
    )
  }

  // ---- 색인과 트리 읽기, 참조 쓰기(spec-lint 와 그 테스트가 부르는 꼴) ----

  // 인자 없는 ls-files. 색인의 경로를 cwd 기준으로 낸다
  // ls-files --error-unmatch <경로> 는 그 경로 하나가 색인에 있는지 본다. 있으면 경로를 내고, 없으면 1 이다
  cmdLsFiles(args: string[], cwd: string, all: string[]): GitResult {
    if (args[0] === "--error-unmatch" && args.length === 2) {
      const { repo, tree } = this.worktreeOf(cwd)
      const path = this.pathIn(tree, cwd, args[1])
      if (path in tree.index) return ok(`${this.quoter(repo, tree)(relative(cwd, join(tree.dir, path)).split(sep).join("/"))}\n`)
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
    const matches = this.pathspec(tree, cwd, specs ?? [], all)
    const inScope = (path: string) => (!prefix || path.startsWith(`${prefix}/`)) && matches(path)
    // 실제 git 은 새 파일을 먼저, 색인을 뒤에 낸다. 묶음마다 바이트 순서다
    const groups: string[][] = []
    if (others) {
      const { files, nested } = this.untracked(repo, tree)
      groups.push([...files, ...nested])
    }
    if (cached || !others) groups.push(Object.keys(tree.index))
    const shown = groups.flatMap((group) =>
      group
        .filter(inScope)
        .map((path) => (prefix ? path.slice(prefix.length + 1) : path))
        .sort(byteOrder),
    )
    const quote = this.quoter(repo, tree)
    return ok(shown.map((path) => (zero ? `${path}\0` : `${quote(path)}\n`)).join(""))
  }

  // grep -qw <낱말>. 색인에 있는 파일의 작업 트리 내용에서 낱말 단위로 찾는다. 정규식 특수 문자가 든 낱말은 지원하지 않는다
  cmdGrep(args: string[], cwd: string, all: string[]): GitResult {
    if (args[0] === "-l") return this.grepList(args.slice(1), cwd, all)
    if (args.length !== 2 || args[0] !== "-qw" || /[.*[\]\\^$]/.test(args[1]) || args[1] === "") return unsupported(all)
    const { tree } = this.worktreeOf(cwd)
    const word = args[1]
    // git 은 바이트 단위로 [A-Za-z0-9_] 만 낱말 글자로 본다. 한글 같은 다른 글자는 경계다
    const wordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch)
    for (const entry of Object.values(this.workFiles(tree))) {
      if (entry.mode === "120000") continue
      for (const line of entry.text.split("\n")) {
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
    const { repo, tree } = this.worktreeOf(cwd)
    const work = this.workFiles(tree)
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
      .filter((path) => work[path] && work[path].mode !== "120000" && hit(work[path].text))
      .map((path) => (prefix ? path.slice(prefix.length + 1) : path))
      .sort(byteOrder)
    const quote = this.quoter(repo, tree)
    return found.length ? ok(found.map((path) => `${quote(path)}\n`).join("")) : fail(1, "")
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
    const defaultBranch = (this.headRef(remote) ?? "refs/heads/main").replace(/^refs\/heads\//, "")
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
    for (const [path, entry] of Object.entries(this.treeOf(sha))) writeEntry(dir, path, entry)
    tree.index = { ...this.treeOf(sha) }
    this.noteMove(repo, tree, `clone: from ${url}`)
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
// git 기본 pathspec 하나와 저장소 상대 경로를 맞춘다. 글자 그대로 그 파일이나 폴더 아래면 맞고, literal 이 아니면 와일드카드로도 본다(* 와 ? 는 / 도 넘는다). 빈 경로는 모두와 맞는다
function pathspecMatch(spec: string, path: string, literal = false): boolean {
  if (spec === "" || path === spec || path.startsWith(`${spec}/`)) return true
  return !literal && /[*?[\\]/.test(spec) && globMatch(spec, path, false)
}

// 바이트마다 한 글자로 바꾼 글. git 의 와일드카드는 글자가 아니라 바이트를 센다(한글 한 글자는 `?` 셋이다)
const bytes = (text: string): string => Buffer.from(text).toString("latin1")

const globs = new Map<string, RegExp | null>()

// git 의 와일드카드 맞추기(wildmatch.c). folders 면 `*`, `?`, `[]` 가 / 를 넘지 않고 `**` 만 넘는다
function globMatch(glob: string, path: string, folders: boolean): boolean {
  const key = `${folders}${glob}`
  let found = globs.get(key)
  if (found === undefined) {
    // 첫 와일드카드 앞은 글자로 맞추고 뒤를 따로 읽는다. 그래서 `foo**` 의 `**` 는 맨 앞에 있는 것과 같다(실제 git 과 같다)
    const text = bytes(glob)
    const at = text.search(/[*?[\\]/)
    const source = globSource(at < 0 ? "" : text.slice(at), folders)
    // 글자는 모두 \xNN 으로 적어 규칙 글자가 정규식 문법으로 읽히지 않는다.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    found = source === null ? null : new RegExp(`^${[...(at < 0 ? text : text.slice(0, at))].map(hex).join("")}${source}$`, "s")
    globs.set(key, found)
  }
  return found !== null && found.test(bytes(path))
}

const hex = (char: string): string => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`

// 와일드카드 글의 정규식 본문. 닫지 않은 [ 처럼 git 이 어느 것과도 맞추지 않는 글이면 null 이다
function globSource(glob: string, folders: boolean): string | null {
  let out = ""
  let i = 0
  while (i < glob.length) {
    const char = glob[i]
    if (char === "*") {
      const start = i
      while (glob[i] === "*") i++
      const whole = i - start > 1 && (start === 0 || glob[start - 1] === "/") && (i === glob.length || glob[i] === "/")
      if (!folders || (whole && i === glob.length)) out += ".*"
      else if (whole) {
        out += "(?:.*/)?"
        i++
      } else out += "[^/]*"
    } else if (char === "?") {
      out += folders ? "[^/]" : "."
      i++
    } else if (char === "[") {
      const set = globSet(glob, i + 1)
      if (!set) return null
      out += `${folders ? "(?!/)" : ""}${set.source}`
      i = set.end
    } else {
      if (char === "\\") i++
      if (i === glob.length) return null
      out += hex(glob[i++])
    }
  }
  return out
}

const SETS: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: "\\s",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f",
}

// `[` 뒤의 글자 묶음. end 는 `]` 다음 자리다. 첫 글자로 쓴 `]` 는 글자다
function globSet(glob: string, at: number): { source: string; end: number } | null {
  const negated = glob[at] === "!" || glob[at] === "^"
  const first = negated ? at + 1 : at
  let body = ""
  let last = ""
  for (let i = first; i < glob.length; i++) {
    if (glob[i] === "]" && i > first) return { source: body ? `[${negated ? "^" : ""}${body}]` : negated ? "." : "(?!)", end: i + 1 }
    const named = /^\[:([^\]]*)\]/.exec(glob.slice(i))
    if (named?.[1].endsWith(":")) {
      const set = SETS[named[1].slice(0, -1)]
      if (!set) return null
      body += set
      last = ""
      i += named[0].length - 1
    } else if (glob[i] === "-" && last && i + 1 < glob.length && glob[i + 1] !== "]") {
      if (glob[++i] === "\\") i++
      if (i >= glob.length) return null
      if (last <= glob[i]) body += `${hex(last)}-${hex(glob[i])}`
      last = ""
    } else {
      if (glob[i] === "\\") i++
      if (i >= glob.length) return null
      last = glob[i]
      body += hex(last)
    }
  }
  return null
}

// 무시 규칙 한 줄. text 는 check-ignore -v 가 내는 글이다
type IgnoreRule = { shown: string; line: number; text: string; negated: boolean; dirOnly: boolean; matches: (path: string) => boolean }

// 무시 규칙(git help gitignore). 실제 git 처럼 가까운 폴더의 .gitignore, info/exclude, core.excludesFile 순으로, 한 파일 안에서는 뒤 줄부터 보고 처음 맞는 규칙을 쓴다.
// 위 폴더를 무시하면 그 안의 파일은 부정 규칙으로도 되살리지 못한다
class IgnoreRules {
  private readonly top: string
  private readonly shared: IgnoreRule[]
  private readonly folders = new Map<string, IgnoreRule[]>()
  private readonly decided = new Map<string, IgnoreRule | undefined>()

  constructor(top: string, shared: Array<{ file: string; shown: string }>) {
    this.top = top
    this.shared = shared.flatMap(({ file, shown }) => ignoreFile(file, shown, ""))
  }

  ignored(path: string, isDir: boolean): boolean {
    const hit = this.find(path, isDir)
    return !!hit && !hit.negated
  }

  find(path: string, isDir: boolean): IgnoreRule | undefined {
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
      const lead = path.slice(0, at)
      if (!this.decided.has(lead)) this.decided.set(lead, this.last(lead, true))
      const hit = this.decided.get(lead)
      if (hit && !hit.negated) return hit
    }
    return this.last(path, isDir)
  }

  private last(path: string, isDir: boolean): IgnoreRule | undefined {
    const fits = (rule: IgnoreRule) => (!rule.dirOnly || isDir) && rule.matches(path)
    for (let at = path.lastIndexOf("/"); ; at = path.lastIndexOf("/", at - 1)) {
      const hit = this.of(path.slice(0, at + 1)).findLast(fits)
      if (hit) return hit
      if (at <= 0) return this.shared.findLast(fits)
    }
  }

  // folder 는 끝에 / 가 있거나 최상위면 빈 글이다. 심볼릭 링크로 둔 .gitignore 는 읽지 않는다
  private of(folder: string): IgnoreRule[] {
    if (!this.folders.has(folder)) this.folders.set(folder, ignoreFile(join(this.top, folder, ".gitignore"), `${folder}.gitignore`, folder))
    return this.folders.get(folder)!
  }
}

function ignoreFile(file: string, shown: string, folder: string): IgnoreRule[] {
  if (!lstat(file)?.isFile()) return []
  return readFileSync(file, "utf8")
    .replace(/^\uFEFF/, "")
    .split("\n")
    .flatMap((raw, i) => {
      // 끝의 공백은 역슬래시로 막지 않았으면 뗀다
      const row = raw.replace(/\r$/, "").replace(/^((?:[^\\]|\\.)*?) +$/, "$1")
      const negated = row.startsWith("!")
      const body = negated ? row.slice(1) : row
      const dirOnly = body.endsWith("/")
      const rule = dirOnly ? body.slice(0, -1) : body
      if (rule === "" || row.startsWith("#")) return []
      const glob = rule.replace(/^\//, "")
      // 빗금이 없는 규칙은 파일 이름과, 있는 규칙은 그 .gitignore 가 있는 폴더부터의 경로와 맞춘다
      const matches = rule.includes("/")
        ? (path: string) => path.startsWith(folder) && globMatch(glob, path.slice(folder.length), true)
        : (path: string) => path.startsWith(folder) && globMatch(glob, path.slice(path.lastIndexOf("/") + 1), false)
      return [{ shown, line: i + 1, text: row, negated, dirOnly, matches }]
    })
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

// 경로의 상태. 없거나, 위 폴더 자리에 파일이 있으면 undefined 다
function lstat(path: string): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined
    throw error
  }
}

const same = (x: Entry | undefined, y: Entry | undefined): boolean => x === y || (!!x && !!y && x.mode === y.mode && x.text === y.text)

const pickTree = (tree: Tree, inScope: (path: string) => boolean): Tree => Object.fromEntries(Object.entries(tree).filter(([path]) => inScope(path)))

// 파일이 든 모든 폴더의 경로
function folderSet(tree: Tree): Set<string> {
  const out = new Set<string>()
  for (const path of Object.keys(tree)) for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) out.add(path.slice(0, at))
  return out
}

// 색인에 파일 하나를 넣는다. 그 자리의 폴더 안이나 위 폴더 자리에 있던 항목은 뺀다
function stage(index: Tree, path: string, entry: Entry): void {
  for (const other of Object.keys(index)) if (other.startsWith(`${path}/`) || path.startsWith(`${other}/`)) delete index[other]
  index[path] = entry
}

// 디스크의 파일이나 심볼릭 링크. 없거나 폴더면 undefined 다
function readEntry(file: string): Entry | undefined {
  const stat = lstat(file)
  if (stat?.isSymbolicLink()) return { mode: "120000", text: readlinkSync(file) }
  return stat?.isFile() ? { mode: stat.mode & 0o100 ? "100755" : "100644", text: readFileSync(file, "utf8") } : undefined
}

// path 의 위 폴더가 모두 링크가 아닌 진짜 폴더인가
function inRealFolder(top: string, path: string): boolean {
  for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) if (!lstat(join(top, path.slice(0, at)))?.isDirectory()) return false
  return true
}

// 작업 폴더에 파일 하나를 쓴다. 이미 같으면 그대로 두고, 자리를 막은 파일과 폴더는 치운다
function writeEntry(top: string, path: string, entry: Entry): void {
  const file = join(top, path)
  if (inRealFolder(top, path) && same(readEntry(file), entry)) return
  for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
    const stat = lstat(join(top, path.slice(0, at)))
    if (stat && !stat.isDirectory()) rmSync(join(top, path.slice(0, at)))
  }
  mkdirSync(dirname(file), { recursive: true })
  const stat = lstat(file)
  if (stat && (!stat.isFile() || entry.mode === "120000")) rmSync(file, { recursive: true })
  if (entry.mode === "120000") return symlinkSync(entry.text, file)
  writeFileSync(file, entry.text)
  if (stat?.isFile() || entry.mode === "100755") chmodSync(file, entry.mode === "100755" ? 0o755 : 0o644)
}

// 작업 폴더 top 아래 파일 하나를 지우고, 그래서 비게 된 위 폴더도 지운다(실제 git 의 checkout, rm 과 같다). 위 폴더가 링크로 바뀌었으면 링크 너머는 건드리지 않는다
function removeFile(top: string, path: string): void {
  if (!inRealFolder(top, path) || lstat(join(top, path))?.isDirectory()) return
  rmSync(join(top, path), { force: true })
  for (let dir = dirname(join(top, path)); dir !== top && existsSync(dir) && readdirSync(dir).length === 0; dir = dirname(dir)) rmSync(dir, { recursive: true })
}

function byteOrder(x: string, y: string): number {
  return Buffer.compare(Buffer.from(x), Buffer.from(y))
}

// git 의 경로 표기. ASCII 밖 바이트, 제어 문자, 따옴표와 역슬래시가 있으면 따옴표로 감싸고 8진수로 쓴다. raw(core.quotePath=false)면 ASCII 밖 글자는 그대로 둔다
function quotePath(path: string, raw = false): string {
  if (!(raw ? /[\x00-\x1f\x7f"\\]/ : /[^\x20-\x7e]|["\\]/).test(path)) return path
  const named: Record<number, string> = { 7: "a", 8: "b", 9: "t", 10: "n", 11: "v", 12: "f", 13: "r", 34: '"', 92: "\\" }
  let out = ""
  for (const byte of Buffer.from(path)) {
    if (named[byte]) out += `\\${named[byte]}`
    else if (byte < 0x20 || byte === 0x7f || (byte > 0x7f && !raw)) out += `\\${byte.toString(8).padStart(3, "0")}`
    else out += String.fromCharCode(byte)
  }
  // raw 면 ASCII 밖 바이트가 한 글자씩 남아 있어 다시 묶는다
  return `"${Buffer.from(out, "latin1").toString()}"`
}

export const SUPPORTED_COMMANDS = Object.keys(COMMANDS)

// refs/heads/x 는 x, refs/remotes/o/x 는 o/x, refs/tags/x 는 x 다
function shortRef(name: string): string {
  return name.replace(/^refs\/(?:heads|tags|remotes)\//, "")
}

// 두 파일 묶음의 차이. 경로의 바이트 순서고, renames 면 지운 것과 더한 것을 이름 변경으로 짝지어 새 경로 자리에 낸다
function changes(from: Tree, to: Tree, renames = false): Change[] {
  const out: Change[] = []
  for (const path of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const [old, now] = [from[path], to[path]]
    if (same(old, now)) continue
    out.push({ path, kind: !old ? "A" : !now ? "D" : (old.mode === "120000") !== (now.mode === "120000") ? "T" : "M" })
  }
  out.sort((x, y) => byteOrder(x.path, y.path))
  if (!renames) return out
  const pick = (kind: string) => out.filter((change) => change.kind === kind).map((change) => change.path)
  const found = findRenames(from, to, pick("D"), pick("A"))
  const moved = new Set([...found.values()].map(({ from }) => from))
  return out.filter((change) => change.kind !== "D" || !moved.has(change.path)).map((change) => (found.has(change.path) ? { ...change, kind: "R", ...found.get(change.path)! } : change))
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

// git 의 트리 객체 id. 항목은 `<모드> <이름>\0<20바이트 id>` 이고, 폴더는 이름 뒤에 / 를 붙인 순서로 정렬한다
function gitTreeHash(tree: Tree): string {
  const files: Tree = {}
  const dirs: Record<string, Tree> = {}
  for (const [path, entry] of Object.entries(tree)) {
    const at = path.indexOf("/")
    if (at < 0) files[path] = entry
    else (dirs[path.slice(0, at)] ??= {})[path.slice(at + 1)] = entry
  }
  const entries = [
    ...Object.entries(files).map(([name, { mode, text }]) => ({ key: name, mode: mode as string, name, id: blobId(text) })),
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

// -U0 꼴의 덩어리. 머리에는 실제 git 처럼 덩어리 앞에서 가장 가까운, 영문자나 _ $ 로 시작하는 줄을 붙인다
function hunks(before: string, after: string, strict = true): string {
  const a = lines(before)
  const range = (start: number, count: number) => (count === 1 ? `${start + 1}` : `${count === 0 ? start : start + 1},${count}`)
  let text = ""
  // 앞 덩어리까지 늘어난 줄 수
  let grown = 0
  for (const { start, end, lines: added } of edits(a, lines(after), strict)) {
    const heading = a.slice(0, start).findLast((line) => /^[A-Za-z_$]/.test(line))
    text += `@@ -${range(start, end - start)} +${range(start + grown, added.length)} @@${heading ? ` ${Buffer.from(heading).subarray(0, 80).toString().trimEnd()}` : ""}\n`
    for (const line of a.slice(start, end)) text += `-${line}\n`
    for (const line of added) text += `+${line}\n`
    grown += added.length - (end - start)
  }
  return text
}

type Edit = { start: number; end: number; lines: string[] }

// before 에서 바뀐 구간 목록. [시작, 끝) 줄을 새 줄로 바꾼다. 실제 git 처럼 앞뒤의 같은 줄을 먼저 떼고 가장 긴 공통 부분을 남긴 뒤, 밀어도 되는 구간을 실제 git 의 자리로 민다.
// 되풀이되는 줄 때문에 남길 줄이 그래도 여럿이면 실제 git 이 고르는 것을 알 수 없어 strict 면 거절한다
function edits(before: string[], after: string[], strict = true): Edit[] {
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  let tail = 0
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++
  const [a, b] = [before.slice(head, before.length - tail), after.slice(head, after.length - tail)]
  const pick = (kept: number[][]) => {
    const [gone, added] = [before, after].map((rows) => rows.map((_, i) => i >= head && i < rows.length - tail))
    for (const [i, j] of kept) gone[head + i] = added[head + j] = false
    return editsOf(before, after, gone, added, true)
  }
  const out = pick(keptLines(a, b))
  if (strict) {
    const flip = (pairs: number[][]) => pairs.map(([i, j]) => [a.length - 1 - i, b.length - 1 - j])
    const swap = (pairs: number[][]) => pairs.map(([j, i]) => [i, j])
    const [x, y] = [a.toReversed(), b.toReversed()]
    const others = [swap(keptLines(b, a)), flip(keptLines(x, y)), flip(swap(keptLines(y, x)))]
    if (others.some((kept) => JSON.stringify(pick(kept)) !== JSON.stringify(out))) return ambiguous()
  }
  return out
}

const ambiguous = (): never => refuse(129, "git-memory: 지원하지 않는다: 되풀이되는 줄 때문에 맞추는 방법이 여럿인 변경\n")

// 바뀐 줄 표시를 자리를 정한 구간 목록으로 바꾼다
function editsOf(before: string[], after: string[], gone: boolean[], added: boolean[], indents: boolean): Edit[] {
  compact(before, gone, added, indents)
  compact(after, added, gone, indents)
  const out: Edit[] = []
  for (let i = 0, j = 0; i < before.length || j < after.length; i++, j++) {
    const [start, from] = [i, j]
    while (gone[i]) i++
    while (added[j]) j++
    if (i > start || j > from) out.push({ start, end: i, lines: after.slice(from, j) })
  }
  return out
}

// 합치기가 쓰는 구간 목록. 실제 git 의 합치기는 diff 와 달리 드문 줄부터 맞추고(xhistogram.c) 들여쓰기를 보지 않는다
function mergeEdits(before: string[], after: string[]): Edit[] {
  const [gone, added] = [before.map(() => true), after.map(() => true)]
  // before 의 [a0, a1) 과 after 의 [b0, b1) 에서 가장 드문 줄이 든 긴 공통 구간을 남기고 그 앞과 뒤를 따로 맞춘다
  const match = (a0: number, a1: number, b0: number, b1: number): void => {
    if (a0 >= a1 || b0 >= b1) return
    const places = new Map<string, number[]>()
    for (let i = a0; i < a1; i++) places.set(before[i], [...(places.get(before[i]) ?? []), i])
    const count = (i: number) => places.get(before[i])!.length
    let best = { a: 0, b: 0, size: 0 }
    let rarest = 65
    let common = false
    for (let b = b0; b < b1;) {
      let next = b + 1
      const found = places.get(after[b]) ?? []
      common ||= found.length > 0
      if (found.length <= rarest) {
        let passed = -1
        for (const place of found) {
          if (place <= passed) continue
          let [i, j, end] = [place, b, place + 1]
          let rare = found.length
          while (i > a0 && j > b0 && before[i - 1] === after[j - 1]) {
            i--
            j--
            rare = Math.min(rare, count(i))
          }
          while (end < a1 && b + end - place < b1 && before[end] === after[b + end - place]) rare = Math.min(rare, count(end++))
          next = Math.max(next, b + end - place)
          passed = end - 1
          if (best.size < end - i || rare < rarest) {
            best = { a: i, b: j, size: end - i }
            rarest = rare
          }
        }
      }
      b = next
    }
    // 같은 줄이 64번 넘게 되풀이되면 실제 git 은 다른 방법으로 바꾼다
    if (common && rarest > 64) return ambiguous()
    for (let k = 0; k < best.size; k++) gone[best.a + k] = added[best.b + k] = false
    if (best.size === 0) return
    match(a0, best.a, b0, best.b)
    match(best.a + best.size, a1, best.b + best.size, b1)
  }
  match(0, before.length, 0, after.length)
  return editsOf(before, after, gone, added, false)
}

// 바뀐 줄 표시(changed)의 덩어리마다 자리를 정한다. 앞뒤 줄이 같아 밀 수 있는 덩어리는 다른 쪽 덩어리(others)와 나란한 자리, 없으면 들여쓰기와 빈 줄로 매긴 점수가 가장 낮은 자리,
// 점수를 보지 않으면 가장 아래에 둔다. 실제 git 의 xdiffi.c(xdl_change_compact)를 옮긴 것이다
function compact(rows: string[], changed: boolean[], others: boolean[], indents: boolean): void {
  const next = (marks: boolean[], g: { start: number; end: number }) => {
    if (g.end >= marks.length) return false
    g.start = g.end = g.end + 1
    while (marks[g.end]) g.end++
    return true
  }
  const previous = (marks: boolean[], g: { start: number; end: number }) => {
    g.end = g.start = g.start - 1
    while (marks[g.start - 1]) g.start--
  }
  const g = { start: 0, end: -1 }
  const other = { start: 0, end: -1 }
  const up = () => {
    if (g.start === 0 || rows[g.start - 1] !== rows[g.end - 1]) return false
    changed[--g.start] = true
    changed[--g.end] = false
    while (changed[g.start - 1]) g.start--
    previous(others, other)
    return true
  }
  const down = () => {
    if (g.end >= rows.length || rows[g.start] !== rows[g.end]) return false
    changed[g.start++] = false
    changed[g.end++] = true
    while (changed[g.end]) g.end++
    next(others, other)
    return true
  }
  while (next(changed, g) && next(others, other)) {
    if (g.end === g.start) continue
    let size: number
    let earliest: number
    let beside: boolean
    do {
      size = g.end - g.start
      while (up());
      earliest = g.end
      beside = other.end > other.start
      while (down()) beside ||= other.end > other.start
    } while (size !== g.end - g.start)
    if (g.end === earliest) continue
    if (beside) while (other.end === other.start) up()
    else if (indents) {
      let best = { at: g.end, indent: Infinity, penalty: 0 }
      for (let at = Math.max(earliest, g.end - size - 1, g.end - 100); at <= g.end; at++) {
        const [tail, head] = [splitScore(rows, at), splitScore(rows, at - size)]
        const now = { at, indent: tail.indent + head.indent, penalty: tail.penalty + head.penalty }
        if (60 * Math.sign(now.indent - best.indent) + now.penalty - best.penalty <= 0) best = now
      }
      while (g.end > best.at) up()
    }
  }
}

// 줄 at 앞에서 나누는 것의 점수. 숫자는 xdiffi.c 의 값이다
function splitScore(rows: string[], at: number): { indent: number; penalty: number } {
  // 빈 줄이면 -1
  const depth = (row: string): number => {
    const lead = /^\s*/.exec(row.replace(NO_EOL, ""))![0]
    return lead.length === row.replace(NO_EOL, "").length ? -1 : [...lead].reduce((sum, char) => (char === " " ? sum + 1 : char === "\t" ? sum + 8 - (sum % 8) : sum), 0)
  }
  // at 에서 한쪽으로 가며 센 빈 줄 수와 처음 만난 줄의 들여쓰기
  const look = (step: number) => {
    let blanks = 0
    for (let i = at + step; i >= 0 && i < rows.length; i += step) {
      if (depth(rows[i]) >= 0) return { blanks, indent: depth(rows[i]) }
      if (++blanks === 20) return { blanks, indent: 0 }
    }
    return { blanks, indent: -1 }
  }
  const [pre, post] = [look(-1), look(1)]
  const own = at < rows.length ? depth(rows[at]) : -1
  const after = own < 0 ? 1 + post.blanks : 0
  const blanks = pre.blanks + after
  const indent = own < 0 ? post.indent : own
  let penalty = -30 * blanks + 6 * after
  if (pre.indent < 0 && pre.blanks === 0) penalty += 1
  if (at >= rows.length) penalty += 21
  if (indent >= 0 && pre.indent >= 0) {
    if (indent > pre.indent) penalty += blanks ? 10 : -4
    else if (indent < pre.indent) penalty += post.indent > indent ? (blanks ? 17 : 24) : blanks ? 17 : 23
  }
  return { indent, penalty }
}

// 두 글에 함께 남는 줄의 자리 짝. 여럿이면 before 의 앞쪽 줄을 남긴다
function keptLines(before: string[], after: string[]): number[][] {
  const [n, m] = [before.length, after.length]
  const lcs: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = before[i] === after[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out: number[][] = []
  for (let i = 0, j = 0; i < n && j < m;) {
    if (before[i] === after[j]) out.push([i++, j++])
    else if (lcs[i][j + 1] >= lcs[i + 1][j]) j++
    else i++
  }
  return out
}

const MAX_SCORE = 60000

// git 의 이름 변경 유사도(0~60000). 줄이나 64바이트마다 자른 조각 가운데 옮겨 간 바이트를 큰 쪽 크기로 나눈다. least 를 넘을 수 없으면 0 이다
function similarity(before: Entry, after: Entry, least: number): number {
  if (before.mode === "120000" || after.mode === "120000") return 0
  const [x, y] = [Buffer.from(before.text), Buffer.from(after.text)]
  const most = Math.max(x.length, y.length)
  if (x.length === 0 || y.length === 0 || most * (MAX_SCORE - least) < (most - Math.min(x.length, y.length)) * MAX_SCORE) return 0
  const chunks = (data: Buffer): Map<string, number> => {
    const out = new Map<string, number>()
    for (let at = 0; at < data.length;) {
      let end = at
      while (end < data.length && end - at < 64) if (data[end++] === 10) break
      const key = data.toString("latin1", at, end)
      out.set(key, (out.get(key) ?? 0) + end - at)
      at = end
    }
    return out
  }
  const [from, to] = [chunks(x), chunks(y)]
  let copied = 0
  for (const [key, size] of from) copied += Math.min(size, to.get(key) ?? 0)
  return Math.floor((copied * MAX_SCORE) / most)
}

// 지운 경로와 더한 경로의 짝을 새 경로에서 옛 경로로 낸다. 실제 git(diffcore-rename.c)의 순서다: 내용이 같은 것, 양쪽에 하나뿐인 파일 이름이 같고 3/4 넘게 비슷한 것,
// 나머지 가운데 절반 넘게 비슷한 것(비슷한 순서). 합치기는 빈 파일을 짝짓지 않는다(empty 가 false)
function findRenames(from: Tree, to: Tree, gone: string[], added: string[], empty = true): Map<string, { from: string; score: number }> {
  const found = new Map<string, { from: string; score: number }>()
  const used = new Set<string>()
  const pair = (old: string, path: string, score: number) => {
    found.set(path, { from: old, score: Math.floor((score * 100) / MAX_SCORE) })
    used.add(old)
  }
  const olds = () => gone.filter((path) => !used.has(path) && (empty || from[path].text !== ""))
  const news = () => added.filter((path) => !found.has(path) && (empty || to[path].text !== ""))
  const sameName = (x: string, y: string) => (basename(x) === basename(y) ? 1 : 0)
  for (const path of news()) {
    const twins = olds().filter((old) => from[old].text === to[path].text && (from[old].mode === to[path].mode || (from[old].mode !== "120000" && to[path].mode !== "120000")))
    if (twins.length) pair(twins.find((old) => sameName(old, path)) ?? twins[0], path, MAX_SCORE)
  }
  const alone = (paths: string[]) => paths.filter((path) => paths.filter((other) => sameName(other, path)).length === 1)
  const lone = alone(news())
  for (const old of alone(olds())) {
    const path = lone.find((other) => sameName(other, old))
    const score = path ? similarity(from[old], to[path], MAX_SCORE * 0.75) : 0
    if (path && score >= MAX_SCORE * 0.75) pair(old, path, score)
  }
  // 새 경로마다 가장 비슷한 넷만 후보로 둔다
  type Candidate = { old: string; path: string; score: number; name: number }
  const better = (x: Candidate, y: Candidate) => y.score - x.score || y.name - x.name
  const left = olds()
  const candidates = news().flatMap((path) => {
    const best: Candidate[] = []
    for (const old of left) {
      const next = { old, path, score: similarity(from[old], to[path], MAX_SCORE / 2), name: sameName(old, path) }
      if (best.length < 4) best.push(next)
      else {
        const worst = best.reduce((at, one, i) => (better(one, best[at]) > 0 ? i : at), 0)
        if (better(best[worst], next) > 0) best[worst] = next
      }
    }
    return best
  })
  for (const { old, path, score } of candidates.sort(better)) if (score >= MAX_SCORE / 2 && !used.has(old) && !found.has(path)) pair(old, path, score)
  return found
}

// 한쪽(side)이 이름을 바꾼 파일. 옛 경로에서 새 경로로 간다
function renamesOf(base: Tree, side: Tree): Map<string, string> {
  const list = changes(base, side)
  const pick = (kind: string) => list.filter((change) => change.kind === kind).map((change) => change.path)
  return new Map([...findRenames(base, side, pick("D"), pick("A"), false)].map(([path, { from }]) => [from, path]))
}

// 한쪽이 파일을 모두 옮겨 비운 폴더에 다른 쪽이 새 파일을 더했는가. 실제 git 은 그 파일도 옮길 곳을 물으며 충돌로 끝낸다
function addsToMovedFolder(base: Tree, mover: Tree, moves: Map<string, string>, other: Tree): boolean {
  const left = folderSet(mover)
  const folders = new Set([...moves].filter(([old, path]) => dirname(old) !== dirname(path)).map(([old]) => dirname(old)))
  return Object.keys(other).some((path) => !base[path] && !mover[path] && folders.has(dirname(path)) && !left.has(dirname(path)))
}

// 두 트리의 세 갈래 합치기. blended 는 줄 단위로 합친 파일이다. 충돌한 파일의 내용은 실제 git 과 다르다. 다루지 않는 꼴이면 stop 을 부른다
function mergeTrees(base: Tree, left: Tree, right: Tree, stop: () => never): { merged: Tree; conflicted: string[]; blended: string[] } {
  const merged: Tree = {}
  const blended: string[] = []
  const conflicted: string[] = []
  const clashed: Entry = { mode: "100644", text: "<<<<<<< conflict\n" }
  const put = (path: string, b: Entry | undefined, l: Entry | undefined, r: Entry | undefined): void => {
    const pick = same(l, b) ? r : same(r, b) || same(r, l) ? l : b && l && r ? mergeEntries(b, l, r) : null
    if (b && l && r && new Set([b.text, l.text, r.text]).size === 3) blended.push(path)
    if (pick === null) {
      conflicted.push(path)
      merged[path] = clashed
    } else if (pick !== undefined) merged[path] = pick
  }
  const done = new Set<string>()
  const [ours, theirs] = [renamesOf(base, left), renamesOf(base, right)]
  if (addsToMovedFolder(base, left, ours, right) || addsToMovedFolder(base, right, theirs, left)) stop()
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
        merged[path] = clashed
      }
  }
  for (const path of new Set([...Object.keys(base), ...Object.keys(left), ...Object.keys(right)])) if (!done.has(path)) put(path, base[path], left[path], right[path])
  // 한쪽의 파일 자리에 다른 쪽이 폴더를 만들었으면 실제 git 은 파일 이름을 바꿔 두고 충돌로 끝낸다
  const folders = folderSet(merged)
  if (Object.keys(merged).some((path) => folders.has(path))) stop()
  return { merged, conflicted, blended }
}

// 양쪽이 바꾼 파일 하나. 내용과 실행 권한을 따로 합친다. 합치지 못하면 null 이다
function mergeEntries(base: Entry, ours: Entry, theirs: Entry): Entry | null {
  if ([base, ours, theirs].some((entry) => entry.mode === "120000")) return null
  const pick = <T>(b: T, o: T, t: T): T | null => (o === b ? t : t === b || t === o ? o : null)
  const mode = pick(base.mode, ours.mode, theirs.mode)
  const text = pick(base.text, ours.text, theirs.text) ?? ([base, ours, theirs].some((entry) => entry.text.includes("\0")) ? null : mergeLines(base.text, ours.text, theirs.text))
  return mode === null || text === null ? null : { mode, text }
}

// 줄 단위 세 갈래 합치기. 양쪽이 바꾼 구간이 겹치거나 맞닿으면 그 자리를 합친 글이 양쪽에서 같을 때만 넘어가고, 다르면 충돌로 null 이다. git 의 기본 합치기와 같은 기준이다.
// 되풀이되는 줄을 맞추는 방법에 따라 답이 달라지는 글은 git 버전마다 답이 달라(2.43 은 충돌, 2.56 은 합침) 거절한다
function mergeLines(base: string, ours: string, theirs: string): string | null {
  const [b, o, t] = [base, ours, theirs].map(lines)
  const text = mergeBy(b, mergeEdits(b, o), mergeEdits(b, t))
  return text === mergeBy(b, edits(b, o, false), edits(b, t, false)) ? text : ambiguous()
}

function mergeBy(b: string[], ...sides: Edit[][]): string | null {
  // [start, end) 에 한쪽의 구간을 적용한 줄
  const applied = (list: Edit[], start: number, end: number): string[] => {
    const out: string[] = []
    let at = start
    for (const edit of list) {
      if (edit.start < start || edit.end > end) continue
      out.push(...b.slice(at, edit.start), ...edit.lines)
      at = edit.end
    }
    return [...out, ...b.slice(at, end)]
  }
  const groups: Array<{ start: number; end: number; sides: Set<number> }> = []
  for (const { start, end, side } of sides.flatMap((list, side) => list.map((edit) => ({ ...edit, side }))).sort((x, y) => x.start - y.start || x.end - y.end)) {
    const last = groups.at(-1)
    if (last && start <= last.end) {
      last.end = Math.max(last.end, end)
      last.sides.add(side)
    } else groups.push({ start, end, sides: new Set([side]) })
  }
  const out: string[] = []
  let at = 0
  for (const { start, end, sides: touched } of groups) {
    const texts = [...touched].map((side) => applied(sides[side], start, end))
    if (texts.length === 2 && JSON.stringify(texts[0]) !== JSON.stringify(texts[1])) return null
    out.push(...b.slice(at, start), ...texts[0])
    at = end
  }
  out.push(...b.slice(at))
  const text = out.length ? `${out.join("\n")}\n` : ""
  return text.endsWith(`${NO_EOL}\n`) ? text.slice(0, -NO_EOL.length - 1) : text
}

const NO_EOL = "\n\\ No newline at end of file"

// 끝에 줄바꿈이 없는 마지막 줄에는 패치에 내는 표시를 붙인다. 줄바꿈이 있는 같은 줄과 다른 줄로 견주게 된다
function lines(text: string): string[] {
  if (text === "") return []
  const parts = text.split("\n")
  const last = parts.pop()
  if (last) parts.push(`${last}${NO_EOL}`)
  return parts
}
