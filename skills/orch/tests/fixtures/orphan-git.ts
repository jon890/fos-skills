// git 메모리 가짜에 주인 없는 워크트리 판정이 쓰는 명령을 덧붙인다. 가짜가 이미 답하는 명령은 그대로 넘긴다.
//   worktree lock, unlock 과 list --porcelain 의 locked 줄
//   ls-files --others --ignored --directory, ls-files -v
//   stash list --format=%gs
//   전역 --no-optional-locks, status 의 --ignore-submodules=none
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"
import type { MemoryGit } from "../../../../modules/testkit/git-memory.ts"

export type OrphanGit = {
  // 워크트리 실경로에서 lock 이유
  locks: Map<string, string>
  // stash 목록의 제목(`WIP on <브랜치>: ...`)
  stashes: string[]
  // 워크트리 실경로에서 ls-files -v 의 표시. h 는 assume-unchanged, S 는 skip-worktree
  marks: Map<string, Record<string, "h" | "S">>
  // 같은 이름의 태그가 있는 브랜치. 실제 git 은 refname:short 에 heads/ 를 붙인다
  tagged: Set<string>
}

type Result = { code: number; stdout: string; stderr: string }

const real = (path: string): string => (existsSync(path) ? realpathSync(path) : path)
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false })
// 실제 git(core.quotePath 기본값)처럼 ASCII 밖 글자와 특수 문자가 있으면 따옴표로 감싸 8진수로 낸다
const quoted = (text: string): string => {
  if (/^[ !#-[\]-~]*$/.test(text)) return text
  const body = [...Buffer.from(text)].map((byte) => (byte === 34 || byte === 92 ? `\\${String.fromCharCode(byte)}` : byte >= 32 && byte < 127 ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, "0")}`))
  return `"${body.join("")}"`
}
const failed = (code: number, stderr: string) => ({ code, stdout: "", stderr, timedOut: false })

export function orphanGit(fake: MemoryGit): OrphanGit {
  const state: OrphanGit = { locks: new Map(), stashes: [], marks: new Map(), tagged: new Set() }
  const base = fake.run.bind(fake)

  const run = (args: string[], call: Parameters<MemoryGit["run"]>[1] = {}): Result => {
    let cwd = call.cwd ?? process.cwd()
    const rest = args.filter((a) => a !== "--no-optional-locks")
    const lead: string[] = []
    while (rest[0] === "-C" || rest[0] === "-c") {
      const [flag, value] = rest.splice(0, 2)
      lead.push(flag, value)
      if (flag === "-C") cwd = isAbsolute(value) ? value : join(cwd, value)
    }
    // 가짜는 refs/heads 의 lstrip=2 를 모른다. 가짜의 short 와 같다
    const passed = () => base([...lead, ...rest.filter((a) => a !== "--ignore-submodules=none").map((a) => a.replace("%(refname:lstrip=2)", "%(refname:short)"))], call)
    const [command, verb] = rest

    if (command === "for-each-ref" && rest.includes("--format=%(refname:short)")) {
      const done = passed()
      return { ...done, stdout: done.stdout.split("\n").map((name) => (state.tagged.has(name) ? `heads/${name}` : name)).join("\n") }
    }
    if (command === "stash" && verb === "list") return ok(state.stashes.map((title) => `${title}\n`).join(""))

    if (command === "worktree" && (verb === "lock" || verb === "unlock")) {
      const at = rest.indexOf("--reason")
      const reason = at < 0 ? "" : rest[at + 1]
      const given = rest.at(-1)!
      const target = real(isAbsolute(given) ? given : join(cwd, given))
      if (verb === "unlock") return state.locks.delete(target) ? ok() : failed(128, `fatal: '${given}' is not locked\n`)
      if (state.locks.has(target)) return failed(128, `fatal: '${given}' is already locked\n`)
      state.locks.set(target, reason)
      return ok()
    }
    if (command === "worktree" && verb === "list" && rest.includes("--porcelain")) {
      const done = passed()
      const blocks = done.stdout.split("\n\n").map((block) => {
        const path = /^worktree (.*)$/m.exec(block)?.[1]
        const reason = path === undefined ? undefined : state.locks.get(real(path))
        return reason === undefined ? block : `${block}\nlocked${reason ? ` ${quoted(reason)}` : ""}`
      })
      return { ...done, stdout: blocks.join("\n\n") }
    }
    // 실제 git 은 잠긴 워크트리를 지우지 않는다(--force 두 번이 아니면)
    if (command === "worktree" && verb === "remove") {
      const given = rest.at(-1)!
      const target = real(isAbsolute(given) ? given : join(cwd, given))
      if (state.locks.has(target)) return failed(128, "fatal: cannot remove a locked working tree\n")
      return passed()
    }

    if (command === "ls-files" && rest.includes("--ignored") && rest.includes("--directory")) return ignoredList(cwd)
    if (command === "ls-files" && verb === "-v") {
      const top = base(["rev-parse", "--show-toplevel"], { cwd }).stdout.trim()
      const marks = state.marks.get(real(top)) ?? {}
      const tracked = base(["ls-files"], { cwd })
      return ok(
        tracked.stdout
          .split("\n")
          .filter(Boolean)
          .map((path) => `${marks[path] ?? "H"} ${path}${rest.includes("-z") ? "\0" : "\n"}`)
          .join(""),
      )
    }
    return passed()
  }

  // 실제 git 처럼 모두 무시되는 폴더는 `폴더/` 하나로 접는다. 가짜의 .gitignore 는 루트 한 곳만 읽는다
  function ignoredList(cwd: string): Result {
    const top = base(["rev-parse", "--show-toplevel"], { cwd })
    if (top.code !== 0) return top
    const root = real(top.stdout.trim())
    const tracked = new Set(base(["ls-files"], { cwd: root }).stdout.split("\n"))
    const ignored = (rel: string): boolean => base(["check-ignore", "-q", rel], { cwd: root }).code === 0
    const out: string[] = []
    // 돌려주는 값은 (안의 파일이 모두 무시되는지, 접지 않았을 때 낼 줄)
    const visit = (dir: string): { all: boolean; rows: string[] } => {
      let all = true
      const rows: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git") continue
        const full = join(dir, entry.name)
        const rel = relative(root, full).split(sep).join("/")
        if (entry.isDirectory()) {
          if (ignored(`${rel}/`)) rows.push(`${rel}/`)
          else {
            const inner = visit(full)
            if (inner.all && inner.rows.length) rows.push(`${rel}/`)
            else {
              all = false
              rows.push(...inner.rows)
            }
          }
        } else if (!tracked.has(rel) && ignored(rel)) rows.push(rel)
        else all = false
      }
      return { all, rows }
    }
    out.push(...visit(root).rows)
    return ok(out.sort().map((row) => `${row}\0`).join(""))
  }

  fake.run = run as MemoryGit["run"]
  return state
}
