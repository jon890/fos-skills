// 공개 지식 게시와 머지 검사 테스트가 쓰는 가짜 git. 프로세스를 띄우지 않고 커밋, 트리, 원격 브랜치를 메모리에 둔다.
// lib/proc.ts 의 withRun 에 runner 로 넣는다. 저장소 위치를 묻는 rev-parse 는 repo-git.ts 의 repoRunner 로 넘긴다.
//
// 답하는 명령(게시 모듈 knowledge-public-publish.ts, 머지 검사 knowledge-public-merge.ts, 기본 브랜치 읽기 knowledge-public-read.ts 가 부르는 것):
//   remote get-url origin, symbolic-ref --short refs/remotes/origin/HEAD, ls-remote(--symref HEAD 와 refs/heads/<브랜치>), fetch,
//   cat-file -e/blob, ls-tree -z, read-tree, hash-object -w --stdin, update-index --add --cacheinfo, write-tree, commit-tree,
//   diff --name-only/--name-status(-M, -z, a...b), merge-base, rev-list <c> --not ..., log -1 --format=%B, push origin <c>:refs/heads/<b>, merge-tree --write-tree, rev-parse <c>^{tree}
// 조각 갱신 PR(lib/setup/fragment-pr.ts)이 부르는 것:
//   grep -l -z -F -e <글> <커밋> -- *.md, ls-tree -z <커밋> -- <파일들>, hash-object --stdin, log --format=%H%x1f%P%x1f%B%x1e <a>..<b>,
//   rev-parse refs/remotes/origin/<브랜치>^{commit}
// 실패를 꾸미려면 fail 에 argv 첫 낱말들을 넣는다(예: 'push').

import { createHash } from "node:crypto"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import { repoRunner } from "./repo-git.ts"

export type Tree = Record<string, { mode: string; text: string }>
type Commit = { tree: Tree; parents: string[]; message: string }

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const bad = (stderr: string, code = 1): RunResult => ({ code, stdout: "", stderr, timedOut: false })
const hash = (text: string) => createHash("sha1").update(text).digest("hex")

export class PublicGit {
  commits = new Map<string, Commit>()
  blobs = new Map<string, string>()
  trees = new Map<string, Tree>()
  remote: Record<string, string> = {}
  indexes = new Map<string, Tree>()
  pushes: Array<{ commit: string; branch: string }> = []
  // fetch 하기 전의 refs/remotes/origin/<브랜치>. 없으면 원격과 같다
  tracking: Record<string, string> = {}
  // 다음 push 직전에 부른다. 다른 맥이 먼저 push 하는 경우를 꾸민다
  beforePush: (() => void) | null = null
  calls: string[][] = []
  fail = new Set<string>()
  // 한 번만 실패시킬 명령. push 가 원격에는 닿았지만 응답을 잃은 경우는 lostPush 다
  lostPush = false
  url = "https://github.com/jon890/fos-skills.git"
  defaultBranch = "main"

  commit(tree: Tree, parents: string[] = [], message = "base"): string {
    const sha = hash(JSON.stringify([tree, parents, message]))
    this.commits.set(sha, { tree: { ...tree }, parents, message })
    return sha
  }

  doc(text: string, mode = "100644") {
    return { mode, text }
  }

  private treeOf(ref: string): Tree | null {
    const c = this.commits.get(ref.replace(/\^\{(commit|tree)\}$/, ""))
    if (c) return c.tree
    return this.trees.get(ref) ?? null
  }

  // 첫 번째 공통 조상. 두 커밋의 조상을 넓이 우선으로 찾는다
  mergeBase(a: string, b: string): string | null {
    const mine = this.ancestors(a)
    const queue = [b]
    const seen = new Set<string>()
    while (queue.length) {
      const s = queue.shift()!
      if (seen.has(s)) continue
      seen.add(s)
      if (mine.has(s)) return s
      queue.push(...(this.commits.get(s)?.parents ?? []))
    }
    return null
  }

  private ancestors(sha: string): Set<string> {
    const out = new Set<string>()
    const walk = (s: string) => {
      if (out.has(s)) return
      out.add(s)
      for (const p of this.commits.get(s)?.parents ?? []) walk(p)
    }
    walk(sha)
    return out
  }

  runner: Runner = (argv: string[], opts: RunOptions): RunResult => {
    if (argv[0] !== "git") return { code: 127, stdout: "", stderr: `refused ${argv[0]}`, timedOut: false }
    let args = argv.slice(1)
    while (args[0] === "-C" || args[0] === "--git-dir") args = args.slice(2)
    if (args[0] === "rev-parse" && args[1]?.startsWith("--")) return repoRunner(argv, opts, () => bad("refused"))
    if (args[0] === "check-ignore") return repoRunner(argv, opts, () => bad("refused"))
    this.calls.push(args)
    if (this.fail.has(args[0])) return bad(`fake ${args[0]} 실패`)
    const env = opts.env ?? {}
    const index = env.GIT_INDEX_FILE ?? "default"
    switch (args[0]) {
      case "remote":
        return ok(`${this.url}\n`)
      case "symbolic-ref":
        return ok(`origin/${this.defaultBranch}\n`)
      case "init":
        return ok()
      case "ls-remote": {
        if (args[1] === "--symref") return ok(`ref: refs/heads/${this.defaultBranch}\tHEAD\n${this.remote[this.defaultBranch]}\tHEAD\n`)
        const branch = args[2].replace("refs/heads/", "")
        return ok(this.remote[branch] ? `${this.remote[branch]}\trefs/heads/${branch}\n` : "")
      }
      case "fetch":
        delete this.tracking[(args.at(-1) ?? "").replace("refs/heads/", "")]
        return ok()
      case "grep": {
        const at = args.indexOf("-e")
        const commit = args[at + 2]
        const tree = this.treeOf(commit)
        if (!tree) return bad("bad tree", 128)
        // git 은 커밋을 뒤질 때 심볼릭 링크의 대상 글도 찾지만 여기 쓰는 링크에는 표지가 없다
        const found = Object.keys(tree).filter((p) => p.endsWith(".md") && tree[p].text.includes(args[at + 1]))
        return found.length ? ok(found.map((p) => `${commit}:${p}\0`).join("")) : bad("")
      }
      case "cat-file": {
        if (args[1] === "-e") return this.treeOf(args[2]) ? ok() : bad("missing", 128)
        const text = this.blobs.get(args[2])
        return text === undefined ? bad("missing blob", 128) : ok(text)
      }
      case "ls-tree": {
        const tree = this.treeOf(args[2])
        if (!tree) return bad("bad tree", 128)
        // 폴더는 끝이 `/` 이고, 그 밖의 경로는 파일 이름이다
        const wanted = args.slice(args.indexOf("--") + 1)
        const prefix = args.at(-1)!
        const out = Object.entries(tree)
          .filter(([p]) => (args.includes("--") && wanted.includes(p)) || (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")))
          .map(([p, f]) => {
            const blob = hash(f.text)
            this.blobs.set(blob, f.text)
            return `${f.mode} blob ${blob}\t${p}\0`
          })
        return ok(out.join(""))
      }
      case "read-tree": {
        const tree = this.treeOf(args[1])
        if (!tree) return bad("bad tree", 128)
        this.indexes.set(index, { ...tree })
        return ok()
      }
      case "hash-object": {
        const text = opts.input ?? ""
        const blob = hash(text)
        this.blobs.set(blob, text)
        return ok(`${blob}\n`)
      }
      case "update-index": {
        const [mode, blob, path] = args[3].split(",")
        const tree = this.indexes.get(index) ?? {}
        tree[path] = { mode, text: this.blobs.get(blob) ?? "" }
        this.indexes.set(index, tree)
        return ok()
      }
      case "write-tree": {
        const tree = this.indexes.get(index) ?? {}
        const sha = hash(JSON.stringify(tree))
        this.trees.set(sha, { ...tree })
        return ok(`${sha}\n`)
      }
      case "commit-tree": {
        const tree = this.trees.get(args[1])
        if (!tree) return bad("bad tree", 128)
        const parents: string[] = []
        let message = ""
        for (let i = 2; i < args.length; i++) {
          if (args[i] === "-p") parents.push(args[++i])
          else if (args[i] === "-m") message = args[++i]
        }
        return ok(`${this.commit(tree, parents, message)}\n`)
      }
      case "diff": {
        const revs = args.filter((x) => !x.startsWith("-") && x !== "diff")
        const dots = revs[0]?.split("...")
        const [a, b] = dots && dots.length === 2 ? [this.mergeBase(dots[0], dots[1]) ?? "", dots[1]] : revs.slice(0, 2)
        const ta = this.treeOf(a)
        const tb = this.treeOf(b)
        if (!ta || !tb) return bad("bad revision", 128)
        const paths = [...new Set([...Object.keys(ta), ...Object.keys(tb)])].filter((p) => ta[p]?.text !== tb[p]?.text || ta[p]?.mode !== tb[p]?.mode).sort()
        const z = args.includes("-z")
        const end = z ? "\0" : "\n"
        if (args.includes("--name-status")) {
          // -M 이면 같은 본문이 지워지고 생긴 쌍을 이름 변경으로 본다
          const added = paths.filter((p) => !ta[p])
          const removed = paths.filter((p) => !tb[p])
          const renamed = new Map<string, string>()
          if (args.includes("-M"))
            for (const from of removed) {
              const to = added.find((x) => ![...renamed.values()].includes(x) && tb[x].text === ta[from].text)
              if (to) renamed.set(from, to)
            }
          const sep = z ? "\0" : "\t"
          const rows = paths.flatMap((p) => {
            if (renamed.has(p)) return [`R100${sep}${p}${sep}${renamed.get(p)}`]
            if ([...renamed.values()].includes(p)) return []
            return [`${!ta[p] ? "A" : !tb[p] ? "D" : "M"}${sep}${p}`]
          })
          return ok(rows.map((r) => r + end).join(""))
        }
        // -z 가 없으면 실제 git(core.quotePath 기본값)처럼 ASCII 밖 글자가 든 경로를 따옴표와 8진 이스케이프로 낸다
        const quote = (p: string) => (z || /^[\x20-\x7e]*$/.test(p) ? p : `"${[...Buffer.from(p)].map((c) => (c < 0x80 ? String.fromCharCode(c) : `\\${c.toString(8)}`)).join("")}"`)
        return ok(paths.map((p) => quote(p) + end).join(""))
      }
      case "rev-list": {
        const target = args[1]
        const not = new Set<string>()
        for (const x of args.slice(3)) {
          if (x === "--remotes=origin") for (const sha of Object.values(this.remote)) for (const a of this.ancestors(sha)) not.add(a)
          else for (const a of this.ancestors(x)) not.add(a)
        }
        return ok([...this.ancestors(target)].filter((s) => !not.has(s)).join("\n"))
      }
      case "log": {
        const [from, to] = args.at(-1)!.split("..")
        if (!to) return ok(`${this.commits.get(from)?.message ?? ""}\n`)
        const old = this.ancestors(from)
        const rows = [...this.ancestors(to)].filter((s) => !old.has(s)).map((s) => [s, this.commits.get(s)!.parents.join(" "), `${this.commits.get(s)!.message}\n`].join("\x1f"))
        return ok(rows.map((row) => `${row}\x1e\n`).join(""))
      }
      case "push": {
        const hook = this.beforePush
        this.beforePush = null
        hook?.()
        const [commit, ref] = args[2].split(":")
        const branch = ref.replace("refs/heads/", "")
        const before = this.remote[branch]
        if (before && !this.ancestors(commit).has(before)) return bad("rejected non-fast-forward")
        this.remote[branch] = commit
        this.pushes.push({ commit, branch })
        if (this.lostPush) {
          this.lostPush = false
          return bad("connection reset", 128)
        }
        return ok()
      }
      case "merge-tree": {
        const [base, head] = args.slice(-2)
        const tb = this.treeOf(base)
        const th = this.treeOf(head)
        const tm = this.treeOf(this.mergeBase(base, head) ?? "") ?? {}
        if (!tb || !th) return bad("bad revision", 128)
        // 3방향 합치기. 양쪽이 같은 파일을 다르게 바꾸면 충돌(종료 코드 1)이다
        const same = (x?: { mode: string; text: string }, y?: { mode: string; text: string }) => x?.text === y?.text && x?.mode === y?.mode
        const merged: Tree = {}
        const conflicts: string[] = []
        for (const p of new Set([...Object.keys(tb), ...Object.keys(th), ...Object.keys(tm)])) {
          const pick = same(th[p], tm[p]) ? tb[p] : same(tb[p], tm[p]) || same(tb[p], th[p]) ? th[p] : (conflicts.push(p), tb[p])
          if (pick) merged[p] = pick
        }
        const sha = hash(JSON.stringify(merged))
        this.trees.set(sha, merged)
        return conflicts.length ? { code: 1, stdout: `${sha}\n`, stderr: "", timedOut: false } : ok(`${sha}\n`)
      }
      case "merge-base": {
        const mb = this.mergeBase(args[1], args[2])
        return mb ? ok(`${mb}\n`) : bad("no merge base")
      }
      case "rev-parse": {
        const name = args.at(-1)!.replace(/\^\{commit\}$/, "")
        const branch = /^refs\/remotes\/origin\/(.+)$/.exec(name)?.[1]
        const ref = branch === undefined ? name : (this.tracking[branch] ?? this.remote[branch] ?? "")
        return this.commits.has(ref) ? ok(`${ref}\n`) : bad("unknown revision", 128)
      }
      default:
        return bad(`fake git 이 모르는 명령: ${args.join(" ")}`, 129)
    }
  }
}
