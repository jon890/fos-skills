// git 메모리 가짜. 테스트가 git 프로세스를 띄우지 않게 git 의 인자(argv)를 받아 실제 git 과 같은 꼴의 결과를 낸다(사용자 결정 2026-12-14).
// 끼우는 자리와 지원 범위의 설계는 docs/features/git-memory-fake/design.md 가 소유한다. 실제 git 과 같은 결과인지는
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

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type GitResult = { code: number; stdout: string; stderr: string; timedOut: false }
export type GitCall = { cwd?: string; env?: Record<string, string | undefined> }

type Tree = Record<string, string>
type Commit = { sha: string; parents: string[]; tree: Tree; message: string }
type Head = { branch: string } | { detached: string }
type Worktree = { dir: string; head: Head; index: Tree; fetchHead?: string }
type Repo = { dir: string; common: string; bare: boolean; objects: Set<string>; refs: Map<string, string>; remotes: Map<string, string>; worktrees: Worktree[] }

const NOT_REPO = 'fatal: not a git repository (or any of the parent directories): .git\n'

const ok = (stdout = '', stderr = ''): GitResult => ({ code: 0, stdout, stderr, timedOut: false })
const fail = (code: number, stderr: string, stdout = ''): GitResult => ({ code, stdout, stderr, timedOut: false })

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
const unsupported = (args: string[]): never => refuse(129, `git-memory: 지원하지 않는다: git ${args.join(' ')}\n`)

export class MemoryGit {
  private readonly repos: Repo[] = []
  private readonly commits = new Map<string, Commit>()
  private readonly routes = new Map<string, string>()
  private counter = 0

  // 원격 주소를 bare 저장소 폴더로 연결한다. 예전 테스트의 가짜 ssh(GIT_SSH_COMMAND)가 하던 일이다
  route(url: string, bareDir: string): void {
    this.routes.set(url, realish(bareDir))
  }

  // git 의 인자(git 뒤)를 받아 실행한다. cwd 를 주지 않으면 이 프로세스의 작업 폴더다
  run(args: string[], call: GitCall = {}): GitResult {
    let cwd = realish(call.cwd ?? process.cwd())
    const rest = [...args]
    while (rest[0] === '-C' || rest[0] === '-c') {
      const [flag, value] = rest.splice(0, 2)
      if (flag === '-C') cwd = realish(isAbsolute(value) ? value : join(cwd, value))
    }
    try {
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
    if (!tree) return refuse(128, 'fatal: this operation must be run in a work tree\n')
    return { repo, tree }
  }

  private remoteRepo(repo: Repo, name: string): { url: string; remote: Repo } {
    const url = repo.remotes.get(name) ?? name
    const dir = this.routes.get(url) ?? (isAbsolute(url) ? realish(url) : undefined)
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
    const sha = createHash('sha1')
      .update(JSON.stringify([parents, tree, message, ++this.counter]))
      .digest('hex')
    this.commits.set(sha, { sha, parents, tree: { ...tree }, message })
    return sha
  }

  private commit(sha: string): Commit {
    return this.commits.get(sha)!
  }

  private headSha(repo: Repo, tree: Worktree | null): string | undefined {
    if (!tree) return repo.refs.get('HEAD') ? repo.refs.get(repo.refs.get('HEAD')!) : repo.refs.get('refs/heads/main')
    return 'branch' in tree.head ? repo.refs.get(`refs/heads/${tree.head.branch}`) : tree.head.detached
  }

  private reachable(repo: Repo, from: string[]): Set<string> {
    const seen = new Set<string>()
    const todo = [...from]
    while (todo.length) {
      const sha = todo.pop()!
      if (seen.has(sha) || !repo.objects.has(sha)) continue
      seen.add(sha)
      todo.push(...this.commit(sha).parents)
    }
    return seen
  }

  private copyObjects(from: Repo, to: Repo, tip: string): void {
    for (const sha of this.reachable(from, [tip])) to.objects.add(sha)
  }

  // 커밋 이름 하나를 푼다. 못 풀면 undefined 다
  private resolveRev(repo: Repo, tree: Worktree | null, rev: string): string | undefined {
    const peeled = rev.endsWith('^{commit}') ? rev.slice(0, -'^{commit}'.length) : rev
    const tilde = /^(.*?)~(\d*)$/.exec(peeled)
    if (tilde) {
      let sha = this.resolveRev(repo, tree, tilde[1])
      for (let n = Number(tilde[2] || 1); sha && n > 0; n--) sha = this.commit(sha).parents[0]
      return sha
    }
    if (peeled === 'HEAD') return this.headSha(repo, tree)
    if (peeled === 'FETCH_HEAD') return tree?.fetchHead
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
    const files = [join(repo.common, 'info', 'exclude'), join(tree.dir, '.gitignore')]
    return files.flatMap((file) =>
      existsSync(file)
        ? readFileSync(file, 'utf8')
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line && !line.startsWith('#'))
        : [],
    )
  }

  // .gitignore 꼴의 한 줄. * 와 끝의 / 만 읽는다
  private ignored(rules: string[], path: string, isDir: boolean): boolean {
    return rules.some((rule) => {
      const dirOnly = rule.endsWith('/')
      const body = (dirOnly ? rule.slice(0, -1) : rule).replace(/^\//, '')
      const pattern = new RegExp(
        `^${body
          .split('*')
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('[^/]*')}$`,
      )
      const parts = path.split('/')
      for (let i = 0; i < parts.length; i++) {
        const candidate = body.includes('/') ? parts.slice(0, i + 1).join('/') : parts[i]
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
        if (name === '.git') continue
        const full = join(dir, name)
        const rel = relative(tree.dir, full).split(sep).join('/')
        const isDir = statSync(full).isDirectory()
        if (this.ignored(rules, rel, isDir)) continue
        if (isDir) {
          if (existsSync(join(full, '.git'))) nested.push(`${rel}/`)
          else walk(full)
        } else files[rel] = readFileSync(full, 'utf8')
      }
    }
    walk(tree.dir)
    return { files, nested }
  }

  private writeTree(dir: string, from: Tree, to: Tree): void {
    for (const path of Object.keys(from)) if (!(path in to)) rmSync(join(dir, path), { force: true })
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
    const bare = args.includes('--bare')
    const rest = args.filter((a) => a !== '-q' && a !== '--quiet' && a !== '--bare')
    const at = rest.indexOf('-b')
    const initial = at >= 0 ? rest.splice(at, 2)[1] : 'main'
    if (rest.length > 1 || rest.some((a) => a.startsWith('-'))) return unsupported(all)
    const dir = realish(rest[0] ? (isAbsolute(rest[0]) ? rest[0] : join(cwd, rest[0])) : cwd)
    if (this.repoAt(dir)) return ok()
    const common = bare ? dir : join(dir, '.git')
    mkdirSync(join(common, 'info'), { recursive: true })
    const repo: Repo = { dir, common: realish(common), bare, objects: new Set(), refs: new Map(), remotes: new Map(), worktrees: [] }
    if (bare) repo.refs.set('HEAD', `refs/heads/${initial}`)
    else repo.worktrees.push({ dir, head: { branch: initial }, index: {} })
    this.repos.push(repo)
    return ok()
  }

  cmdRemote(args: string[], cwd: string, all: string[]): GitResult {
    const { repo } = this.locate(cwd)
    if (args[0] === 'add' && args.length === 3) {
      if (repo.remotes.has(args[1])) return fail(3, `error: remote ${args[1]} already exists.\n`)
      repo.remotes.set(args[1], args[2])
      return ok()
    }
    if (args[0] === 'get-url' && args.length === 2) {
      const url = repo.remotes.get(args[1])
      return url === undefined ? fail(2, `error: No such remote '${args[1]}'\n`) : ok(`${url}\n`)
    }
    if (args[0] === 'set-url' && args.length === 3) {
      if (!repo.remotes.has(args[1])) return fail(2, `error: No such remote '${args[1]}'\n`)
      repo.remotes.set(args[1], args[2])
      return ok()
    }
    return unsupported(all)
  }

  cmdRevParse(args: string[], cwd: string, all: string[]): GitResult {
    const absolute = args.includes('--path-format=absolute')
    const rest = args.filter((a) => a !== '--path-format=absolute')
    if (rest[0] === '--verify') {
      const quiet = rest.includes('--quiet') || rest.includes('-q')
      const revs = rest.filter((a) => !a.startsWith('-'))
      if (revs.length !== 1) return unsupported(all)
      let found: { repo: Repo; tree: Worktree | null }
      try {
        found = this.locate(cwd)
      } catch (error) {
        return (error as Refused).result
      }
      const sha = this.resolveRev(found.repo, found.tree, revs[0])
      if (sha) return ok(`${sha}\n`)
      return fail(quiet ? 1 : 128, quiet ? '' : 'fatal: Needed a single revision\n')
    }
    const { repo, tree } = this.locate(cwd)
    if (rest.length === 1 && rest[0] === '--show-toplevel') {
      if (!tree) return fail(128, 'fatal: this operation must be run in a work tree\n')
      return ok(`${tree.dir}\n`)
    }
    if (rest.length === 1 && rest[0] === '--is-inside-work-tree') return ok(`${tree ? 'true' : 'false'}\n`)
    if (rest.length === 1 && rest[0] === '--git-common-dir') return ok(`${absolute || !tree || tree.dir !== repo.dir ? repo.common : '.git'}\n`)
    if (rest.length === 1 && rest[0] === '--git-dir') {
      const gitDir = this.gitDirOf(repo, tree)
      return ok(`${absolute || !tree || tree.dir !== cwd || gitDir !== join(repo.dir, '.git') ? gitDir : '.git'}\n`)
    }
    if (rest.length === 2 && rest[0] === '--git-path') {
      const path = join(repo.common, rest[1])
      return ok(`${absolute ? path : relative(cwd, path)}\n`)
    }
    if (rest.length === 2 && rest[0] === '--short') {
      const sha = this.mustResolve(repo, tree, rest[1])
      return ok(`${sha.slice(0, 7)}\n`)
    }
    if (rest.length === 2 && rest[0] === '--abbrev-ref' && rest[1] === 'HEAD') {
      return ok(`${tree && 'branch' in tree.head ? tree.head.branch : 'HEAD'}\n`)
    }
    if (rest.length === 1 && !rest[0].startsWith('-')) return ok(`${this.mustResolve(repo, tree, rest[0])}\n`)
    return unsupported(all)
  }

  private gitDirOf(repo: Repo, tree: Worktree | null): string {
    if (!tree || tree.dir === repo.dir) return repo.common
    return join(repo.common, 'worktrees', basename(tree.dir))
  }

  cmdCommit(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.worktreeOf(cwd)
    let message: string | undefined
    let allowEmpty = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-m') message = args[++i]
      else if (a === '--allow-empty') allowEmpty = true
      else if (a !== '-q' && a !== '--quiet' && a !== '--no-verify' && a !== '-n') return unsupported(all)
    }
    if (message === undefined) return unsupported(all)
    const parent = this.headSha(repo, tree)
    const before = this.treeOf(parent)
    if (!allowEmpty && JSON.stringify(sorted(before)) === JSON.stringify(sorted(tree.index))) {
      // 실제 git 은 이때 status 의 긴 꼴을 낸다. 가짜는 첫 줄과 끝 줄만 낸다(계약은 깨끗한 경우만 본다)
      const where = 'branch' in tree.head ? `On branch ${tree.head.branch}` : `HEAD detached at ${tree.head.detached.slice(0, 7)}`
      return fail(1, '', `${where}\n${this.statusLines(repo, tree).length ? 'no changes added to commit' : 'nothing to commit, working tree clean'}\n`)
    }
    const sha = this.newCommit(parent ? [parent] : [], tree.index, message.endsWith('\n') ? message : `${message}\n`)
    repo.objects.add(sha)
    if ('branch' in tree.head) repo.refs.set(`refs/heads/${tree.head.branch}`, sha)
    else tree.head = { detached: sha }
    return ok()
  }

  cmdAdd(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length !== 1 || (args[0] !== '-A' && args[0] !== '--all')) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    tree.index = this.disk(repo, tree).files
    return ok()
  }

  cmdReset(args: string[], cwd: string, all: string[]): GitResult {
    if (args.some((a) => a !== '-q' && a !== '--quiet')) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    tree.index = { ...this.treeOf(this.headSha(repo, tree)) }
    return ok()
  }

  cmdBranch(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length < 1 || args.length > 2 || args.some((a) => a.startsWith('-'))) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    if (repo.refs.has(`refs/heads/${args[0]}`)) return fail(128, `fatal: a branch named '${args[0]}' already exists\n`)
    repo.refs.set(`refs/heads/${args[0]}`, this.mustResolve(repo, tree, args[1] ?? 'HEAD'))
    return ok()
  }

  // ---- status, diff ----

  private statusLines(repo: Repo, tree: Worktree): string[] {
    const head = this.treeOf(this.headSha(repo, tree))
    const { files, nested } = this.disk(repo, tree)
    const lines = new Map<string, string>()
    for (const path of new Set([...Object.keys(head), ...Object.keys(tree.index), ...Object.keys(files)])) {
      const inHead = path in head
      const inIndex = path in tree.index
      const onDisk = path in files
      if (!inIndex && !inHead && onDisk) continue
      const x = !inHead && inIndex ? 'A' : inHead && !inIndex ? 'D' : inHead && head[path] !== tree.index[path] ? 'M' : ' '
      const y = inIndex && !onDisk ? 'D' : inIndex && files[path] !== tree.index[path] ? 'M' : ' '
      if (x !== ' ' || y !== ' ') lines.set(path, `${x}${y} ${path}`)
    }
    // 색인에 없는 파일은 그 폴더에 추적하는 파일이 없으면 폴더째(끝에 /) 보인다
    const tracked = Object.keys(tree.index)
    for (const path of Object.keys(files)) {
      if (path in tree.index) continue
      const parts = path.split('/')
      let shown = path
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/') + '/'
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
    if (args.length !== 1 || args[0] !== '--porcelain') return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const lines = this.statusLines(repo, tree)
    return ok(lines.map((line) => `${line}\n`).join(''))
  }

  // 두 파일 묶음 사이의 차이. names 는 바뀐 경로(filter 의 종류만), patch 는 -U0 꼴의 패치다
  private changes(from: Tree, to: Tree, filter: string | null): Array<{ path: string; kind: 'A' | 'M' | 'D' }> {
    const out: Array<{ path: string; kind: 'A' | 'M' | 'D' }> = []
    for (const path of [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()) {
      const kind = !(path in from) ? 'A' : !(path in to) ? 'D' : from[path] !== to[path] ? 'M' : null
      if (kind && (filter === null || filter.includes(kind))) out.push({ path, kind })
    }
    return out
  }

  private patch(from: Tree, to: Tree): string {
    let text = ''
    for (const { path, kind } of this.changes(from, to, null)) {
      text += `diff --git a/${path} b/${path}\n`
      if (kind === 'A') text += `new file mode 100644\nindex 0000000..${blob(to[path])}\n--- /dev/null\n+++ b/${path}\n`
      else if (kind === 'D') text += `deleted file mode 100644\nindex ${blob(from[path])}..0000000\n--- a/${path}\n+++ /dev/null\n`
      else text += `index ${blob(from[path])}..${blob(to[path])} 100644\n--- a/${path}\n+++ b/${path}\n`
      text += hunks(kind === 'A' ? '' : from[path], kind === 'D' ? '' : to[path])
    }
    return text
  }

  cmdDiff(args: string[], cwd: string, all: string[]): GitResult {
    const known = new Set(['--cached', '--staged', '-U0', '--text', '--no-textconv', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--name-only', '-z'])
    const filter = args.find((a) => a.startsWith('--diff-filter='))?.slice('--diff-filter='.length) ?? null
    if (!args.includes('--cached') && !args.includes('--staged')) return unsupported(all)
    if (args.some((a) => !known.has(a) && !a.startsWith('--diff-filter='))) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const head = this.treeOf(this.headSha(repo, tree))
    if (args.includes('--name-only')) {
      const end = args.includes('-z') ? '\0' : '\n'
      return ok(
        this.changes(head, tree.index, filter)
          .map((c) => `${c.path}${end}`)
          .join(''),
      )
    }
    if (!args.includes('-U0')) return unsupported(all)
    return ok(this.patch(head, tree.index))
  }

  // ---- log, show, cat-file ----

  cmdLog(args: string[], cwd: string, all: string[]): GitResult {
    const { repo, tree } = this.locate(cwd)
    let format: string | null = null
    let limit = Infinity
    let nameOnly = false
    let patch = false
    let zero = false
    let filter: string | null = null
    const include: string[] = []
    const exclude: string[] = []
    let not = false
    const passive = new Set(['-U0', '--text', '--no-textconv', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--diff-merges=first-parent'])
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a.startsWith('--format=') || a.startsWith('--pretty=format:')) format = a.slice(a.indexOf(a.startsWith('--format=') ? '=' : ':') + 1)
      else if (a === '-1') limit = 1
      else if (a === '-n') limit = Number(args[++i])
      else if (a === '--name-only') nameOnly = true
      else if (a === '-p') patch = true
      else if (a === '-z') zero = true
      else if (a.startsWith('--diff-filter=')) filter = a.slice('--diff-filter='.length)
      else if (a === '--not') not = !not
      else if (a.startsWith('--remotes=')) {
        const prefix = `refs/remotes/${a.slice('--remotes='.length)}/`
        const shas = [...repo.refs].filter(([name]) => name.startsWith(prefix)).map(([, sha]) => sha)
        ;(not ? exclude : include).push(...shas)
      } else if (passive.has(a)) continue
      else if (a.startsWith('-')) return unsupported(all)
      else if (a.includes('..')) {
        const [from, to] = a.split('..')
        exclude.push(this.mustResolve(repo, tree, from || 'HEAD'))
        include.push(this.mustResolve(repo, tree, to || 'HEAD'))
      } else (not ? exclude : include).push(this.mustResolve(repo, tree, a))
    }
    if (format === null) return unsupported(all)
    if (include.length === 0) include.push(this.mustResolve(repo, tree, 'HEAD'))
    const hidden = this.reachable(repo, exclude)
    const order = [...this.reachable(repo, include)].filter((sha) => !hidden.has(sha))
    // 순번이 큰(나중에 만든) 커밋부터. 실제 git 의 기본 순서(커밋 시각 역순)와 같은 뜻이다
    const rank = new Map([...this.commits.keys()].map((sha, i) => [sha, i]))
    order.sort((x, y) => rank.get(y)! - rank.get(x)!)
    let out = ''
    for (const sha of order.slice(0, limit)) {
      const c = this.commit(sha)
      const header = expand(format, c)
      const parent = this.treeOf(c.parents[0])
      if (nameOnly) {
        const names = this.changes(parent, c.tree, filter).map((x) => x.path)
        // 실제 git: 빈 형식이면 머리 줄 없이 이름만. 이름 끝은 -z 면 NUL, 아니면 줄바꿈이고, 커밋 사이에 빈 줄이 있다
        out += header ? `${header}${zero ? '\0' : '\n'}` : ''
        out += names.map((n) => `${n}${zero ? '\0' : '\n'}`).join('')
        if (!zero && names.length) out += '\n'
      } else if (patch) {
        const text = this.patch(parent, c.tree)
        out += header ? `${header}\n` : ''
        if (text) out += `${header ? '\n' : ''}${text}`
      } else out += `${header}${zero ? '\0' : '\n'}`
    }
    if (nameOnly && !zero) out = out.replace(/\n\n$/, '\n')
    return ok(out)
  }

  cmdShow(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length !== 1 || !args[0].includes(':')) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const [rev, path] = [args[0].slice(0, args[0].indexOf(':')), args[0].slice(args[0].indexOf(':') + 1)]
    const sha = this.resolveRev(repo, tree, rev)
    if (!sha) return fail(128, `fatal: invalid object name '${rev}'.\n`)
    const text = this.commit(sha).tree[path]
    if (text === undefined) return fail(128, `fatal: path '${path}' does not exist in '${rev}'\n`)
    return ok(text)
  }

  cmdCatFile(args: string[], cwd: string, all: string[]): GitResult {
    if (args.length !== 2 || args[0] !== '-e') return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const sha = this.resolveRev(repo, tree, args[1])
    if (sha && repo.objects.has(sha)) return ok()
    return fail(128, `fatal: Not a valid object name ${args[1]}\n`)
  }

  cmdCheckIgnore(args: string[], cwd: string, all: string[]): GitResult {
    const rest = args.filter((a) => a !== '-q' && a !== '--quiet' && a !== '--no-index')
    if (rest.length !== 1 || !args.includes('-q')) return unsupported(all)
    const { repo, tree } = this.worktreeOf(cwd)
    const full = isAbsolute(rest[0]) ? rest[0] : join(cwd, rest[0])
    const rel = relative(tree.dir, realish(full)).split(sep).join('/')
    return this.ignored(this.ignoreRules(repo, tree), rel, rest[0].endsWith('/')) ? ok() : fail(1, '')
  }

  // ---- 원격 ----

  cmdLsRemote(args: string[], cwd: string, all: string[]): GitResult {
    const rest = args.filter((a) => a !== '-q' && a !== '--quiet')
    if (rest.length < 1 || rest.some((a) => a.startsWith('-'))) return unsupported(all)
    const { repo } = this.locate(cwd)
    const { remote } = this.remoteRepo(repo, rest[0])
    const patterns = rest.slice(1)
    const rows = [...remote.refs].filter(([name]) => name.startsWith('refs/') && (patterns.length === 0 || patterns.some((p) => name === p || name.endsWith(`/${p}`))))
    return ok(
      rows
        .sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([name, sha]) => `${sha}\t${name}\n`)
        .join(''),
    )
  }

  cmdPush(args: string[], cwd: string, all: string[]): GitResult {
    const rest = args.filter((a) => a !== '-q' && a !== '--quiet')
    if (rest.length !== 2 || rest.some((a) => a.startsWith('-'))) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const { url, remote } = this.remoteRepo(repo, rest[0])
    const [srcName, dstName] = rest[1].includes(':') ? rest[1].split(':') : [rest[1], rest[1]]
    const src = this.resolveRev(repo, tree, srcName)
    if (!src) return fail(1, `error: src refspec ${srcName} does not match any\nerror: failed to push some refs to '${url}'\n`)
    const dst = dstName.startsWith('refs/') ? dstName : `refs/heads/${dstName}`
    const old = remote.refs.get(dst)
    const short = dst.replace(/^refs\/heads\//, '')
    if (old && old !== src && !this.reachable(repo, [src]).has(old)) {
      const why = repo.objects.has(old) ? 'non-fast-forward' : 'fetch first'
      const hint =
        why === 'fetch first'
          ? "hint: Updates were rejected because the remote contains work that you do not\nhint: have locally. This is usually caused by another repository pushing to\nhint: the same ref. If you want to integrate the remote changes, use\nhint: 'git pull' before pushing again.\n"
          : "hint: Updates were rejected because a pushed branch tip is behind its remote\nhint: counterpart. If you want to integrate the remote changes, use 'git pull'\nhint: before pushing again.\n"
      return fail(
        1,
        `To ${url}\n ! [rejected]        ${srcName} -> ${short} (${why})\nerror: failed to push some refs to '${url}'\n${hint}hint: See the 'Note about fast-forwards' in 'git push --help' for details.\n`,
      )
    }
    this.copyObjects(repo, remote, src)
    remote.refs.set(dst, src)
    if (dst.startsWith('refs/heads/')) repo.refs.set(`refs/remotes/${rest[0]}/${short}`, src)
    return ok()
  }

  cmdFetch(args: string[], cwd: string, all: string[]): GitResult {
    const rest = args.filter((a) => a !== '-q' && a !== '--quiet')
    if (rest.length !== 2 || rest.some((a) => a.startsWith('-'))) return unsupported(all)
    const { repo, tree } = this.locate(cwd)
    const { remote } = this.remoteRepo(repo, rest[0])
    const name = rest[1].startsWith('refs/') ? rest[1] : `refs/heads/${rest[1]}`
    const sha = remote.refs.get(name) ?? (/^[0-9a-f]{40}$/.test(rest[1]) && remote.objects.has(rest[1]) ? rest[1] : undefined)
    if (!sha) return fail(128, `fatal: couldn't find remote ref ${rest[1]}\n`)
    this.copyObjects(remote, repo, sha)
    if (name.startsWith('refs/heads/') && remote.refs.has(name)) repo.refs.set(`refs/remotes/${rest[0]}/${name.slice('refs/heads/'.length)}`, sha)
    // FETCH_HEAD 는 워크트리마다 둔다. bare 저장소에서 부르면 첫 워크트리 칸이 없어 기억하지 않는다
    const target = tree ?? repo.worktrees[0]
    if (target) target.fetchHead = sha
    return ok()
  }

  // ---- worktree ----

  cmdWorktree(args: string[], cwd: string, all: string[]): GitResult {
    const { repo } = this.locate(cwd)
    const sub = args[0]
    const rest = args.slice(1).filter((a) => a !== '-q' && a !== '--quiet')
    if (sub === 'list' && rest.length === 1 && rest[0] === '--porcelain') {
      const blocks: string[] = []
      if (repo.bare) blocks.push(`worktree ${repo.dir}\nbare\n`)
      for (const tree of repo.worktrees) {
        const sha = this.headSha(repo, tree)
        const head = 'branch' in tree.head ? `branch refs/heads/${tree.head.branch}` : 'detached'
        blocks.push(`worktree ${tree.dir}\nHEAD ${sha ?? '0'.repeat(40)}\n${head}\n`)
      }
      return ok(blocks.map((b) => `${b}\n`).join(''))
    }
    if (sub === 'add') {
      let branch: string | undefined
      const plain: string[] = []
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '-b') branch = rest[++i]
        else if (rest[i].startsWith('-')) return unsupported(all)
        else plain.push(rest[i])
      }
      if (plain.length < 1 || plain.length > 2) return unsupported(all)
      const dir = realish(isAbsolute(plain[0]) ? plain[0] : join(cwd, plain[0]))
      if (existsSync(dir) && readdirSync(dir).length > 0) return fail(128, `fatal: '${plain[0]}' already exists\n`)
      const main = repo.worktrees[0] ?? null
      let head: Head
      let sha: string | undefined
      if (branch) {
        if (repo.refs.has(`refs/heads/${branch}`)) return fail(255, `fatal: a branch named '${branch}' already exists\n`)
        sha = this.mustResolve(repo, main, plain[1] ?? 'HEAD')
        repo.refs.set(`refs/heads/${branch}`, sha)
        head = { branch }
      } else {
        const name = plain[1] ?? basename(dir)
        if (!repo.refs.has(`refs/heads/${name}`)) {
          if (plain[1] === undefined) return unsupported(all)
          sha = this.mustResolve(repo, main, name)
          head = { detached: sha }
        } else {
          const holder = repo.worktrees.find((t) => 'branch' in t.head && t.head.branch === name)
          if (holder) return fail(128, `fatal: '${name}' is already used by worktree at '${holder.dir}'\n`)
          sha = repo.refs.get(`refs/heads/${name}`)
          head = { branch: name }
        }
      }
      if (branch) {
        const holder = repo.worktrees.find((t) => 'branch' in t.head && t.head.branch === branch)
        if (holder) return fail(128, `fatal: '${branch}' is already used by worktree at '${holder.dir}'\n`)
      }
      mkdirSync(dir, { recursive: true })
      const tree = this.treeOf(sha)
      this.writeTree(dir, {}, tree)
      const gitDir = join(repo.common, 'worktrees', basename(dir))
      mkdirSync(gitDir, { recursive: true })
      writeFileSync(join(dir, '.git'), `gitdir: ${gitDir}\n`)
      repo.worktrees.push({ dir, head, index: { ...tree } })
      return ok()
    }
    if (sub === 'remove') {
      const plain = rest.filter((a) => a !== '--force' && a !== '-f')
      if (plain.length !== 1 || rest.some((a) => a.startsWith('-') && a !== '--force' && a !== '-f')) return unsupported(all)
      const dir = realish(isAbsolute(plain[0]) ? plain[0] : join(cwd, plain[0]))
      const at = repo.worktrees.findIndex((t) => t.dir === dir)
      if (at <= 0) return fail(128, `fatal: '${plain[0]}' is not a working tree\n`)
      const tree = repo.worktrees[at]
      if (!rest.includes('--force') && !rest.includes('-f') && this.statusLines(repo, tree).length > 0) {
        return fail(128, `fatal: '${plain[0]}' contains modified or untracked files, use --force to delete it\n`)
      }
      repo.worktrees.splice(at, 1)
      rmSync(dir, { recursive: true, force: true })
      rmSync(join(repo.common, 'worktrees', basename(dir)), { recursive: true, force: true })
      return ok()
    }
    return unsupported(all)
  }
}

type Handler = (this: MemoryGit, args: string[], cwd: string, all: string[]) => GitResult

// 지원하는 명령. 각 명령이 받는 옵션은 그 메서드가 정하고, 모르는 옵션은 129 로 끝낸다
const COMMANDS: Record<string, Handler> = {
  init: MemoryGit.prototype.cmdInit,
  remote: MemoryGit.prototype.cmdRemote,
  'rev-parse': MemoryGit.prototype.cmdRevParse,
  commit: MemoryGit.prototype.cmdCommit,
  add: MemoryGit.prototype.cmdAdd,
  reset: MemoryGit.prototype.cmdReset,
  branch: MemoryGit.prototype.cmdBranch,
  status: MemoryGit.prototype.cmdStatus,
  diff: MemoryGit.prototype.cmdDiff,
  log: MemoryGit.prototype.cmdLog,
  show: MemoryGit.prototype.cmdShow,
  'cat-file': MemoryGit.prototype.cmdCatFile,
  'check-ignore': MemoryGit.prototype.cmdCheckIgnore,
  'ls-remote': MemoryGit.prototype.cmdLsRemote,
  push: MemoryGit.prototype.cmdPush,
  fetch: MemoryGit.prototype.cmdFetch,
  worktree: MemoryGit.prototype.cmdWorktree,
}

export const SUPPORTED_COMMANDS = Object.keys(COMMANDS)

function sorted(tree: Tree): Array<[string, string]> {
  return Object.entries(tree).sort(([x], [y]) => (x < y ? -1 : 1))
}

function blob(text: string): string {
  return createHash('sha1')
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest('hex')
    .slice(0, 7)
}

// --format 의 자리표시. %s 제목, %B 본문 전체, %H 커밋, %h 짧은 커밋, %P 부모만 읽는다
function expand(format: string, c: Commit): string {
  return format.replace(/%([sBHhP%n])/g, (_, key: string) => {
    if (key === 's') return c.message.split('\n')[0]
    if (key === 'B') return c.message
    if (key === 'H') return c.sha
    if (key === 'h') return c.sha.slice(0, 7)
    if (key === 'P') return c.parents.join(' ')
    if (key === 'n') return '\n'
    return '%'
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
  let text = ''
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

function lines(text: string): string[] {
  if (text === '') return []
  const parts = text.split('\n')
  if (parts.at(-1) === '') parts.pop()
  return parts
}
