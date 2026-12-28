// git 메모리 가짜에 주인 없는 워크트리 판정이 쓰는 명령을 덧붙인다. 가짜가 이미 답하는 명령은 그대로 넘긴다.
//   worktree lock, unlock 과 list --porcelain 의 locked 줄. 실제 git 처럼 등록 자리(.git/worktrees/<이름>)에 locked 파일을 만들고 지운다
//   ls-files --others --ignored --directory, ls-files -v
//   stash list --format=%gs
//   워크트리 전용 ref(refs/worktree/ 와 그 이웃)의 for-each-ref. 그 워크트리나 그 등록 자리에서 부를 때만 보인다
//   log -g --branches --format=%H. 브랜치의 끝이었던 커밋을 모두 낸다
//   bundle create, verify, list-heads 와 bundle 파일에서 받는 fetch. 파일에는 이름과 해시, 기준에 있어 뺀 ref 를 JSON 으로 적는다
//   전역 --no-optional-locks, status 의 --ignore-submodules=none
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, isAbsolute, join, relative, sep } from "node:path"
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
  // 워크트리 실경로에서 색인에 있는 서브모듈(gitlink) 경로
  gitlinks: Map<string, string[]>
  // 워크트리 실경로에서 색인의 해시를 바꿔 둔 경로. 없으면 0 으로 채운 값이다
  staged: Map<string, Record<string, string>>
  // 워크트리 실경로나 등록 자리(.git/worktrees/<이름>)에서 전용 ref 의 이름과 `<해시> <종류>`
  ownRefs: Map<string, Record<string, string>>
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

const WRITES = new Set(["commit", "reset", "merge", "rebase", "cherry-pick", "revert", "branch", "checkout", "switch", "update-ref", "worktree", "pull"])

export function orphanGit(fake: MemoryGit): OrphanGit {
  const state: OrphanGit = { locks: new Map(), stashes: [], marks: new Map(), tagged: new Set(), gitlinks: new Map(), staged: new Map(), ownRefs: new Map() }
  const plain = fake.run.bind(fake)
  // 저장소와 브랜치마다 끝이었던 커밋
  const tips = new Map<string, Map<string, Set<string>>>()
  const tipsIn = (lead: string[], call?: Parameters<typeof plain>[1]) => {
    const key = plain([...lead, "rev-parse", "--path-format=absolute", "--git-common-dir"], call).stdout.trim()
    if (!tips.has(key)) tips.set(key, new Map())
    return tips.get(key)!
  }
  // 브랜치의 끝이 될 수 있는 명령 뒤마다 끝 커밋을 적어 둔다. 실제 git 처럼 지운 브랜치의 것은 버리고, 이름을 바꾸면 옮긴다
  const base: typeof plain = (args, call) => {
    const done = plain(args, call)
    const at = args.findIndex((a, i) => !a.startsWith("-") && args[i - 1] !== "-C" && args[i - 1] !== "-c")
    if (!WRITES.has(args[at])) return done
    const lead = args.slice(0, at)
    const known = tipsIn(lead, call)
    const rows = plain([...lead, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/"], call).stdout.split("\n").filter(Boolean)
    const now = new Map(rows.map((row) => [row.slice(row.indexOf(" ") + 1), row.split(" ")[0]]))
    const lostNames = [...known.keys()].filter((name) => !now.has(name))
    const renamed = args[at] === "branch" && /^(?:-m|-M|--move)$/.test(args[at + 1]) && lostNames.length === 1 ? known.get(lostNames[0]) : undefined
    for (const name of lostNames) known.delete(name)
    for (const [name, sha] of now) known.set(name, (known.get(name) ?? new Set(renamed)).add(sha))
    return done
  }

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
    if (command === "for-each-ref" && rest.includes("refs/worktree/")) {
      const refs = state.ownRefs.get(real(cwd)) ?? {}
      return ok(Object.entries(refs).map(([name, object]) => `${object} ${name}\n`).join(""))
    }
    if (command === "check-ignore" && verb === "-q" && rest.length === 3) return checkIgnore(cwd, rest[2], passed)
    if (command === "log" && verb === "-g" && rest.includes("--branches")) return ok([...tipsIn(lead, call).values()].flatMap((shas) => [...shas].map((sha) => `${sha}\n`)).join(""))
    if (command === "bundle") return bundle(lead, rest.slice(1), call)
    if (command === "fetch" && verb?.endsWith(".bundle")) {
      const heads = bundleHeads(verb)
      if (!heads) return failed(128, `fatal: invalid bundle ${verb}\n`)
      for (const pair of rest.slice(2)) {
        const [from, to] = pair.split(":")
        if (!heads[from]) return failed(128, `fatal: couldn't find remote ref ${from}\n`)
        const done = base([...lead, "update-ref", to, heads[from]], call)
        if (done.code !== 0) return done
      }
      return ok()
    }
    if (command === "stash" && verb === "list") return ok(state.stashes.map((title) => `${title}\n`).join(""))

    if (command === "worktree" && (verb === "lock" || verb === "unlock")) {
      const at = rest.indexOf("--reason")
      const reason = at < 0 ? "" : rest[at + 1]
      const given = rest.at(-1)!
      const target = real(isAbsolute(given) ? given : join(cwd, given))
      const place = readFileSync(join(target, ".git"), "utf8").trim().replace("gitdir: ", "")
      if (verb === "unlock") {
        rmSync(join(place, "locked"), { force: true })
        return state.locks.delete(target) ? ok() : failed(128, `fatal: '${given}' is not locked\n`)
      }
      if (state.locks.has(target)) return failed(128, `fatal: '${given}' is already locked\n`)
      state.locks.set(target, reason)
      mkdirSync(place, { recursive: true })
      writeFileSync(join(place, "gitdir"), `${join(target, ".git")}\n`)
      writeFileSync(join(place, "locked"), reason)
      return ok()
    }
    if (command === "worktree" && verb === "list" && rest.includes("--porcelain")) {
      const done = passed()
      // 실제 git 은 부를 때마다 locked 파일을 읽는다. orch 가 그 파일을 바꿨으면 바뀐 이유가 보인다
      for (const path of state.locks.keys()) {
        const link = existsSync(join(path, ".git")) ? readFileSync(join(path, ".git"), "utf8").trim().replace("gitdir: ", "") : ""
        const file = join(link, "locked")
        if (link && existsSync(file)) state.locks.set(path, readFileSync(file, "utf8").trimEnd())
      }
      const blocks = done.stdout.split("\n\n").map((block) => {
        const path = /^worktree (.*)$/m.exec(block)?.[1]
        const reason = path === undefined ? undefined : state.locks.get(real(path))
        return reason === undefined ? block : `${block}\nlocked${reason ? ` ${quoted(reason)}` : ""}`
      })
      return { ...done, stdout: blocks.join("\n\n") }
    }
    // 실제 git 은 폴더가 없어도 잠긴 등록은 남긴다. 가짜는 잠금을 모르므로, 잠긴 것의 폴더를 잠깐 만들어 두고 부른다
    if (command === "worktree" && verb === "prune") {
      const away = [...state.locks.keys()].filter((path) => !existsSync(path))
      for (const path of away) mkdirSync(path, { recursive: true })
      try {
        return passed()
      } finally {
        for (const path of away) rmdirSync(path)
      }
    }
    // 실제 git 은 잠긴 워크트리를 지우지 않는다(--force 두 번이 아니면)
    if (command === "worktree" && verb === "remove") {
      const given = rest.at(-1)!
      const target = real(isAbsolute(given) ? given : join(cwd, given))
      if (state.locks.has(target)) return failed(128, "fatal: cannot remove a locked working tree\n")
      // 폴더가 이미 없으면 실제 git 은 상태를 보지 않고 등록만 지운다(2.43 으로 확인). 가짜는 추적 파일이 모두 지워진 것으로 본다
      if (!existsSync(target)) return base([...lead, "worktree", "remove", "--force", given], call)
      return passed()
    }

    if (command === "ls-files" && rest.includes("--ignored") && rest.includes("--directory")) return ignoredList(cwd)
    // 가짜는 색인의 해시를 내지 않는다. 테스트가 바꾼 값과 경로, 서브모듈 표시를 쓴다
    if (command === "ls-files" && verb === "--stage") {
      const top = base(["rev-parse", "--show-toplevel"], { cwd }).stdout.trim()
      const files = base(["ls-files"], { cwd }).stdout.split("\n").filter(Boolean)
      const hashes = state.staged.get(real(top)) ?? {}
      const rows = [...files.map((path) => `100644 ${hashes[path] ?? "0".repeat(40)} 0\t${path}`), ...(state.gitlinks.get(real(top)) ?? []).map((path) => `160000 ${"0".repeat(40)} 0\t${path}`)]
      return ok(rows.map((row) => `${row}\0`).join(""))
    }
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

  function bundleHeads(file: string): Record<string, string> | null {
    try {
      return JSON.parse(readFileSync(file, "utf8")).heads
    } catch {
      return null
    }
  }

  // 실제 git 처럼 뺀 ref 의 이력에 있는 것은 담지 않고, 담을 것이 하나도 없으면 실패한다
  function bundle(lead: string[], [verb, file, ...refs]: string[], call?: Parameters<typeof base>[1]): Result {
    if (verb !== "create") {
      const heads = bundleHeads(file)
      if (!heads) return failed(1, `error: '${file}' does not look like a v2 or v3 bundle file\n`)
      return ok(verb === "list-heads" ? Object.entries(heads).map(([ref, sha]) => `${sha} ${ref}\n`).join("") : "")
    }
    const heads: Record<string, string> = {}
    const without = refs.filter((ref) => ref.startsWith("^")).map((ref) => ref.slice(1))
    for (const ref of refs.filter((one) => !one.startsWith("^"))) {
      const sha = base([...lead, "rev-parse", "--verify", "-q", ref], call)
      if (sha.code !== 0) return failed(128, `fatal: bad revision '${ref}'\n`)
      if (!without.some((one) => base([...lead, "merge-base", "--is-ancestor", ref, one], call).code === 0)) heads[ref] = sha.stdout.trim()
    }
    if (!Object.keys(heads).length) return failed(128, "fatal: Refusing to create empty bundle.\n")
    writeFileSync(file, JSON.stringify({ heads }))
    return ok()
  }

  // 폴더를 물을 때 실제 git 이 답하는 값(git 2.x 로 확인). `name/*` 처럼 안만 무시하는 규칙은 `name/` 로 물으면 0, `name` 으로 물으면 1 이다.
  // `name/` 규칙은 둘 다 0 인데, 가짜는 `/` 없이 물으면 폴더인지 보지 않아 여기서 붙여 묻는다
  function checkIgnore(cwd: string, asked: string, passed: () => Result): Result {
    const rel = asked.replace(/\/$/, "")
    const at = isAbsolute(rel) ? rel : join(cwd, rel)
    if (!existsSync(at) || !statSync(at).isDirectory()) return passed()
    if (contentsOnly(cwd, rel)) return asked.endsWith("/") ? ok() : failed(1, "")
    return base(["check-ignore", "-q", `${rel}/`], { cwd })
  }

  function contentsOnly(cwd: string, rel: string): boolean {
    const common = base(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd }).stdout.trim()
    const top = base(["rev-parse", "--show-toplevel"], { cwd }).stdout.trim()
    const rules = [join(common, "info", "exclude"), join(top, ".gitignore")].filter((file) => existsSync(file)).flatMap((file) => readFileSync(file, "utf8").split("\n"))
    return rules.includes(`${basename(rel)}/*`) || rules.includes(`${basename(rel)}/**`)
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
          // 실제 git 은 추적 파일이 있는 폴더를 접지 않고 안의 무시 파일을 하나씩 낸다
          if (ignored(`${rel}/`) && ![...tracked].some((path) => path.startsWith(`${rel}/`))) rows.push(`${rel}/`)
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
