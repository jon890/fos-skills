// 공용 메모리 Git은 커밋 이력과 원격을 맡는다. 내보내기가 읽는 blob 바이트와 파일 모드는 커밋별로 따로 기억한다.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { MemoryGit } from "../../../modules/testkit/git-memory.ts"

type Entry = { mode: string; oid: string }
const result = (status: number, stdout: string | Buffer = "", stderr = "") => ({ status, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) })

function linksIn(root: string): Map<string, string> {
  const links = new Map<string, string>()
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue
      const path = join(dir, entry.name)
      if (entry.isSymbolicLink()) links.set(path, readlinkSync(path))
      else if (entry.isDirectory()) walk(path)
    }
  }
  walk(root)
  return links
}

export class ExportGit {
  readonly #git = new MemoryGit()
  readonly #trees = new Map<string, Map<string, Entry>>()
  readonly #blobs = new Map<string, Buffer>()
  readonly route = (url: string, remote: string) => this.#git.route(url, remote)

  #run(cwd: string, args: string[]) {
    if (args[0] === "rev-list" && args[1] === "--first-parent") {
      args = ["log", "--first-parent", "--format=%H", args[2]]
    }
    const result = this.#git.run(args, { cwd })
    assert.notEqual(result.code, 129, result.stderr)
    return result
  }

  // 공용 가짜는 보통 파일만 색인에 넣는다. Git 호출 중 링크의 경로 문자열을 넣고 실제 링크를 복원한다.
  #withLinks<T>(cwd: string, action: (links: Map<string, string>) => T): T {
    const links = linksIn(cwd)
    for (const [path, target] of links) {
      unlinkSync(path)
      writeFileSync(path, target)
    }
    try {
      return action(links)
    } finally {
      for (const [path, target] of links) {
        unlinkSync(path)
        symlinkSync(target, path)
      }
    }
  }

  readonly git = (cwd: string, args: string[]): string => {
    if (args[0] === "add") return this.#withLinks(cwd, () => this.#checked(cwd, args).trim())
    const stdout = args[0] === "status" ? this.#withLinks(cwd, () => this.#checked(cwd, args)) : this.#checked(cwd, args)
    if (["commit", "merge"].includes(args[0])) {
      const sha = this.#checked(cwd, ["rev-parse", "HEAD"]).trim()
      const names = this.#checked(cwd, ["ls-tree", "-r", "-z", sha])
        .split("\0")
        .filter(Boolean)
        .map((row) => row.slice(row.indexOf("\t") + 1))
      const tree = new Map<string, Entry>()
      for (const name of names) {
        const path = join(cwd, name)
        const info = lstatSync(path)
        const bytes = info.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : readFileSync(path)
        const mode = info.isSymbolicLink() ? "120000" : info.mode & 0o100 ? "100755" : "100644"
        const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
        this.#blobs.set(oid, bytes)
        tree.set(name, { oid, mode })
      }
      this.#trees.set(sha, tree)
    }
    return stdout.trim()
  }

  #checked(cwd: string, args: string[]): string {
    const done = this.#run(cwd, args)
    assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
    return done.stdout
  }

  spawn(argv: string[], input?: Buffer) {
    const [flag, cwd, ...args] = argv
    assert.equal(flag, "-C")
    if (!existsSync(join(cwd, ".git"))) return result(128, "", "fatal: not a git repository")
    if (args[0] === "ls-tree") {
      const refs = args.slice(1).filter((arg) => !arg.startsWith("-"))
      const [ref, ...paths] = refs
      const commit = this.#checked(cwd, ["rev-parse", ref]).trim()
      const tree = this.#trees.get(commit)
      assert.ok(tree, `커밋의 파일이 없다: ${ref}`)
      const entries = [...tree].filter(([name]) => paths.length === 0 || paths.some((path) => name === path || name.startsWith(path + "/")))
      return result(0, entries.map(([name, { mode, oid }]) => `${mode} blob ${oid}\t${name}${args.includes("-z") ? "\0" : "\n"}`).join(""))
    }
    if (args[0] === "cat-file" && args[1] === "--batch") {
      const ids = input?.toString().trim().split("\n") ?? []
      return result(
        0,
        Buffer.concat(
          ids.flatMap((oid) => {
            const bytes = this.#blobs.get(oid)
            return bytes ? [Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from("\n")] : [Buffer.from(`${oid} missing\n`)]
          }),
        ),
      )
    }
    if (args[0] === "-c" && args[1] === "rerere.enabled=false" && args[2] === "merge") {
      const target = args.at(-1)!
      const checked = this.#run(cwd, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", target])
      if (checked.code !== 0) return result(checked.code, checked.stdout, checked.stderr)
      this.git(cwd, ["merge", target])
      return result(0)
    }
    if (args[0] === "--no-optional-locks" && args[1] === "status") {
      const limit = args.indexOf("--")
      const paths = limit < 0 ? [] : args.slice(limit + 1)
      const status = this.#withLinks(cwd, () => this.#checked(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]))
      return result(
        0,
        status
          .split("\0")
          .filter((line) => line && (!paths.length || paths.some((path) => line.slice(3).startsWith(path + "/"))))
          .join("\n"),
      )
    }
    let command = args
    if (args[0] === "fetch") command = ["fetch", ...args.slice(-2)]
    if (args[0] === "ls-files" && args[1] === "-v") {
      const files = this.#checked(cwd, ["ls-files", "-z"]).split("\0").filter(Boolean)
      return result(0, files.map((file) => `H ${relative(cwd, join(cwd, file))}\0`).join(""))
    }
    if (args[0] === "config" && args[1] === "--get" && args[2] === "remote.origin.url") command = ["remote", "get-url", "origin"]
    const ancestry = args.find((arg) => arg.startsWith("--ancestry-path="))
    if (ancestry) command = args.filter((arg) => arg !== ancestry)
    const done = this.#run(cwd, command)
    return result(done.code, done.stdout, done.stderr)
  }
}
