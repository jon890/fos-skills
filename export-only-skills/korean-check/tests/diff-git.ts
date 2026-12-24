// 팀에 내보낸 뒤에도 서는 검사라 스킬 밖 파일을 읽지 않는다. Git 저장소의 작업 파일, 색인, 커밋을 이 검사기의 호출 범위만큼 흉내 낸다.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
import type { Command, CommandResult } from "./inproc.ts"

type Entry = { mode: "100644" | "120000"; oid: string }
type Tree = Map<string, Entry>
type Commit = { id: string; tree: Tree; parent?: Commit }

const ok = (stdout: string | Buffer = ""): CommandResult => ({ status: 0, stdout })
const missing: CommandResult = { status: 1 }
const pathsOf = (tree: Tree) => [...tree.keys()].sort()

function hunks(before: string, after: string): string {
  const lines = (text: string) => (text ? text.replace(/\n$/, "").split("\n") : [])
  const old = lines(before)
  const next = lines(after)
  const matched = Array.from({ length: old.length + 1 }, () => Array<number>(next.length + 1).fill(0))
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = next.length - 1; j >= 0; j--) {
      matched[i][j] = old[i] === next[j] ? matched[i + 1][j + 1] + 1 : Math.max(matched[i + 1][j], matched[i][j + 1])
    }
  }
  const rows: string[] = []
  let i = 0
  let j = 0
  const common = () => i < old.length && j < next.length && old[i] === next[j]
  const range = (at: number, count: number) => (count === 1 ? String(at + 1) : `${count ? at + 1 : at},${count}`)
  while (i < old.length || j < next.length) {
    if (common()) {
      i++
      j++
      continue
    }
    const from = i
    const to = j
    while ((i < old.length || j < next.length) && !common()) {
      if (j < next.length && (i === old.length || matched[i][j + 1] >= matched[i + 1][j])) j++
      else i++
    }
    rows.push(`@@ -${range(from, i - from)} +${range(to, j - to)} @@\n`)
  }
  return rows.join("")
}

export class DiffGit {
  readonly #repos = new Map<string, MarkdownRepo>()

  init(root: string) {
    this.#repos.set(root, new MarkdownRepo(root))
  }

  repo(root: string) {
    const repo = this.#repos.get(root)
    assert.ok(repo, root)
    return repo
  }

  readonly command: Command = (argv, call) => {
    const root = [...this.#repos.keys()].find((root) => call.cwd === root || call.cwd.startsWith(root + sep))
    if (!root) return missing
    return this.repo(root).command(argv, relative(root, call.cwd), call.env.GIT_INDEX_FILE, call.input)
  }
}

class MarkdownRepo {
  readonly #blobs = new Map<string, Buffer>()
  readonly #commits = new Map<string, Commit>()
  readonly #branches = new Map<string, Commit>()
  readonly #indexes = new Map<string | undefined, Tree>([[undefined, new Map()]])
  readonly #moved = new Map<string, string>()
  textconv = false
  #branch = "main"

  readonly root: string

  constructor(root: string) {
    this.root = root
  }

  #put(bytes: Buffer): string {
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
    this.#blobs.set(oid, bytes)
    return oid
  }

  #working(path: string): Entry | undefined {
    const full = join(this.root, path)
    const info = lstatSync(full, { throwIfNoEntry: false })
    if (info?.isSymbolicLink()) return { mode: "120000", oid: this.#put(Buffer.from(readlinkSync(full))) }
    if (info?.isFile()) return { mode: "100644", oid: this.#put(readFileSync(full)) }
  }

  #files(): string[] {
    return readdirSync(this.root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .map((entry) => relative(this.root, join(entry.parentPath, entry.name)))
      .filter((path) => !path.startsWith(`.git${sep}`))
  }

  #index(name?: string): Tree {
    const index = this.#indexes.get(name)
    assert.ok(index, `색인이 없다: ${name}`)
    return index
  }

  #rev(name: string): Commit | undefined {
    return name === "HEAD" ? this.#branches.get(this.#branch) : (this.#branches.get(name) ?? this.#commits.get(name))
  }

  add(paths: string[], name?: string) {
    const index = this.#index(name)
    for (const path of paths) {
      const entry = this.#working(path)
      if (entry) index.set(path, entry)
      else index.delete(path)
    }
  }

  addAll() {
    this.add([...new Set([...this.#files(), ...this.#index().keys()])])
  }

  stageBlob(path: string, text: string) {
    this.#index().set(path, { mode: "100644", oid: this.#put(Buffer.from(text)) })
  }

  readHead(name: string) {
    this.#indexes.set(name, new Map(this.#rev("HEAD")?.tree))
  }

  commit(allTracked: boolean) {
    if (allTracked) this.add(pathsOf(this.#index()))
    const id = String(this.#commits.size + 1).padStart(40, "0")
    const commit = { id, tree: new Map(this.#index()), parent: this.#rev("HEAD") }
    this.#commits.set(id, commit)
    this.#branches.set(this.#branch, commit)
    this.#moved.clear()
  }

  checkout(branch: string, create: boolean) {
    const head = this.#rev("HEAD")
    assert.ok(head)
    if (create) this.#branches.set(branch, head)
    const next = this.#branches.get(branch)
    assert.ok(next, branch)
    for (const path of head.tree.keys()) if (!next.tree.has(path)) rmSync(join(this.root, path))
    for (const [path, entry] of next.tree) writeFileSync(join(this.root, path), this.#blobs.get(entry.oid)!)
    this.#indexes.set(undefined, new Map(next.tree))
    this.#branch = branch
  }

  // 머지 중인 상태를 만든다. 합치는 가지마다 커밋 하나를 MERGE_HEAD 에 한 줄씩 적는다
  merging(...branches: string[]) {
    this.writeMergeHead(branches.map((branch) => `${this.#branches.get(branch)!.id}\n`).join(""))
  }

  writeMergeHead(text: string) {
    mkdirSync(join(this.root, ".git"), { recursive: true })
    writeFileSync(join(this.root, ".git", "MERGE_HEAD"), text)
  }

  move(old: string, path: string) {
    renameSync(join(this.root, old), join(this.root, path))
    this.add([old, path])
    this.#moved.set(path, old)
  }

  #mergeBase(left?: Commit, right?: Commit): Commit | undefined {
    const parents = new Set<Commit>()
    for (let at = left; at; at = at.parent) parents.add(at)
    for (let at = right; at; at = at.parent) if (parents.has(at)) return at
  }

  command(argv: string[], cwd: string, indexName: string | undefined, input: string): CommandResult {
    const literal = argv[0] === "--literal-pathspecs"
    const [command, ...args] = literal ? argv.slice(1) : argv
    const separator = args.indexOf("--")
    const flags = separator < 0 ? args : args.slice(0, separator)
    const names = separator < 0 ? [] : args.slice(separator + 1)
    const inCwd = (path: string) => relative(this.root, resolve(this.root, cwd, path))
    const select = (paths: string[]) => paths.filter((path) => !names.length || (names[0] === "*.md" && !literal ? path.endsWith(".md") : names.map(inCwd).includes(path)))
    const index = this.#index(indexName)
    const head = this.#rev("HEAD")
    if (command === "rev-parse" && flags[0] === "--show-toplevel") return ok(`${this.root}\n`)
    if (command === "rev-parse" && flags[0] === "--verify") return head ? ok(`${head.id}\n`) : missing
    if (command === "rev-parse" && flags[0] === "--git-path") return ok(`${join(".git", flags[1])}\n`)
    if (command === "merge-base") {
      const base = this.#mergeBase(this.#rev(args[0]), this.#rev(args[1]))
      return base ? ok(`${base.id}\n`) : missing
    }
    if (command === "ls-files") {
      if (flags.includes("--error-unmatch")) return index.has(inCwd(names[0])) ? ok() : missing
      if (flags.includes("-s")) {
        assert.ok(literal)
        return ok(
          select(pathsOf(index))
            .map((path) => {
              const entry = index.get(path)!
              return `${entry.mode} ${entry.oid} 0\t${path}\0`
            })
            .join(""),
        )
      }
      const ignored = existsSync(join(this.root, ".gitignore")) ? readFileSync(join(this.root, ".gitignore"), "utf8").split("\n") : []
      const paths = flags.includes("--others") ? this.#files().filter((path) => !index.has(path) && !ignored.includes(path)) : pathsOf(index)
      return ok(
        select(paths.sort())
          .map((path) => `${path}\0`)
          .join(""),
      )
    }
    if (command === "ls-tree") {
      const tree = this.#rev(flags.at(-1)!)?.tree
      if (!tree) return missing
      return ok(
        select(pathsOf(tree))
          .map((path) => {
            const entry = tree.get(path)!
            return `${entry.mode} blob ${entry.oid}\t${path}\0`
          })
          .join(""),
      )
    }
    if (command === "cat-file" && args[0] === "--batch") {
      return ok(
        Buffer.concat(
          input
            .trim()
            .split("\n")
            .flatMap((oid) => {
              const bytes = this.#blobs.get(oid)
              return bytes ? [Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from("\n")] : [Buffer.from(`${oid} missing\n`)]
            }),
        ),
      )
    }
    if (command === "diff") return this.#diff(flags, select, index, literal)
    assert.fail(`가짜 응답이 없는 Git 호출: ${argv.join(" ")}`)
  }

  #diff(flags: string[], select: (paths: string[]) => string[], index: Tree, literal: boolean): CommandResult {
    const staged = flags.includes("--cached")
    const given = staged ? flags.find((flag) => !flag.startsWith("-")) : flags.at(-1)!
    const base = this.#rev(given ?? "HEAD")
    if (given && !base) return missing
    const before = base?.tree ?? new Map<string, Entry>()
    const after = staged
      ? index
      : new Map(
          pathsOf(index).flatMap((path) => {
            const entry = this.#working(path)
            return entry ? [[path, entry]] : []
          }),
        )
    const paths = select(pathsOf(after))
    const nameOutput = flags.includes("--name-only") || flags.includes("--name-status")
    if (nameOutput) {
      return ok(
        paths
          .map((path) => {
            const old = this.#moved.get(path)
            const was = before.get(path)
            const now = after.get(path)!
            if (was?.oid === now.oid && was.mode === now.mode) return ""
            if (flags.includes("--name-only")) return `${path}\0`
            if (old && before.has(old) && flags.includes("-M") && select([old]).length) return `R100\0${old}\0${path}\0`
            return `${!was ? "A" : was.mode === now.mode ? "M" : "T"}\0${path}\0`
          })
          .join(""),
      )
    }
    assert.ok(flags.includes("-U0"))
    if (staged) {
      assert.ok(literal)
      if (this.textconv) assert.ok(flags.includes("--no-textconv"))
    }
    const text = (entry?: Entry) => (entry ? this.#blobs.get(entry.oid)!.toString() : "")
    return ok(
      paths
        .map((path) => {
          const source = this.#moved.get(path)
          // 실제 git 처럼 pathspec 밖의 원본은 이동으로 보지 않는다
          const old = flags.includes("-M") && source && select([source]).length ? source : path
          return hunks(text(before.get(old)), text(after.get(path)))
        })
        .join(""),
    )
  }
}
