import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import type { Runner } from "../../scripts/lib/proc.ts"
import { must } from "./loop-tick.ts"

const ok = { code: 0, stdout: "", stderr: "", timedOut: false } as const

// MemoryGit의 merge-tree로 충돌을 구하고, 계약 파일 병합에 필요한 색인 상태를 보관한다.
export function conflictGit(git: MemoryGit, indexDir: string): Runner {
  const merging = new Map<string, { base: string; unresolved: Set<string> }>()
  return (argv, opts = {}) => {
    const args = argv.slice(1)
    const cwd = args[0] === "-C" ? args[1] : (opts.cwd ?? process.cwd())
    const [command, ...flags] = args[0] === "-C" ? args.slice(2) : args
    if (command === "merge" && flags[0] === "--no-ff" && flags[1] === "--no-commit" && flags.length === 3) {
      const base = flags[2]
      const trial = git.run(["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", base], { cwd })
      if (trial.code !== 1) return trial
      const unresolved = new Set((trial.stdout || trial.stderr).trimEnd().split("\n").slice(1))
      merging.set(cwd, { base, unresolved })
      for (const file of unresolved) writeFileSync(join(cwd, file), "<<<<<<< HEAD\n=======\n>>>>>>> base\n")
      return trial
    }
    const state = merging.get(cwd)
    if (state && command === "diff" && flags.join(" ") === "--name-only --diff-filter=U") {
      return { ...ok, stdout: [...state.unresolved].map((file) => `${file}\n`).join("") }
    }
    if (state && command === "add" && flags.length === 1) {
      const result = git.run(args, opts)
      if (result.code === 0) state.unresolved.delete(flags[0])
      return result
    }
    if (state && command === "commit" && flags[0] === "--no-verify" && flags[1] === "-m" && flags.length === 3 && state.unresolved.size === 0) {
      const env = { GIT_DIR: indexDir, GIT_WORK_TREE: cwd }
      must(git, ["init"], cwd, env)
      must(git, ["add", "-A", "."], cwd, env)
      const tree = must(git, ["write-tree"], cwd, env).trim()
      const commit = must(git, ["commit-tree", tree, "-p", "HEAD", "-p", state.base, "-m", flags[2]], cwd).trim()
      merging.delete(cwd)
      return git.run(["reset", "--hard", commit], { cwd })
    }
    if (command === "worktree" && flags[0] === "remove") merging.delete(flags.at(-1)!)
    if (command === "push" && flags[0] === "--no-verify") return git.run(["push", ...flags.slice(1)], { ...opts, cwd })
    return git.run(args, opts)
  }
}
