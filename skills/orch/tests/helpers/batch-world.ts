// 묶어서 머지하기(scripts/queue/steps/batch*.ts)를 큐 하나로 끝까지 돌려 보는 작은 세계.
// git 은 메모리 모델(modules/testkit/git-memory.ts)이 실제 커밋으로 답하고, GitHub 메모리 모델을 같은 원격에 잇는다. 프로세스를 띄우지 않는다.
//   - PR n 은 main 에서 갈라진 feat/<n> 이고 modules/m<n>/a.ts 하나를 더한다
//   - 묶음 PR 을 열면 원격 임시 브랜치의 커밋이 HEAD 가 된다. checks 가 그 PR 의 체크를 정한다
//   - 묶음 PR 을 머지하면 main 에 머지 커밋이 생기고, 그 안에 HEAD 가 든 구성 PR 이 실제 GitHub 처럼 머지됨이 된다. 머지 커밋 값은 임시 브랜치에서 그 PR 을 합친 커밋이다
//   - killAt 은 그 자리에서 큐가 죽은 것을 흉내 낸다. 그 뒤의 git, GitHub, 핸들러 호출은 모두 실패하고 상태 파일은 죽은 순간으로 되돌린다
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { parseBatch, type Batch } from "../../scripts/core/batches.schema.ts"
import { withGitHub } from "../../scripts/lib/github/port.ts"
import type { GitHub, PrFacts } from "../../scripts/lib/github/types.ts"
import { main } from "../../scripts/queue/merge_queue.ts"
import { MemoryGitHub, type MemoryMethod, type MemoryState } from "../fixtures/github-memory-model.ts"
import { choice, putRecord } from "../fixtures/verification-events.ts"
import { memoryLoopRepo, must } from "./loop-tick.ts"
import { callIn, shell, type Done, type HookFake } from "./queue-world.ts"

const REPO = "repos/owner/repo"
export const PASSED = [{ __typename: "CheckRun", name: "Tests", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:00Z" }]
export const FAILED = [{ ...PASSED[0], conclusion: "FAILURE" }]

export type BatchWorld = {
  prs: number[]
  config?: Record<string, unknown>
  // PR 이 바꾸는 파일. 기본은 modules/m<번호>/a.ts 하나다
  files?: Record<number, Record<string, string>>
  facts?: Record<number, Partial<PrFacts>>
  state?: Partial<MemoryState>
}

class Killed extends Error {}

export function batchWorld(t: TestContext, given: BatchWorld) {
  const dir = tempDir("queue-batch-", t)
  const repo = join(dir, "repo")
  const orch = join(repo, ".orch")
  const model = new MemoryGit()
  const { origin } = memoryLoopRepo(model, repo, { "README.md": "처음\n", "src/base.ts": "1\n" })
  const url = "https://github.com/owner/repo.git"
  model.route(url, origin)
  const git = (...args: string[]) => must(model, args, repo).trim()
  git("remote", "set-url", "origin", url)
  mkdirSync(join(orch, "hooks"), { recursive: true })
  mkdirSync(join(orch, "state"), { recursive: true })
  // 핸들러가 있는지는 파일로 찾는다. 추적하지 않는 파일이라 큐가 바꾼 것으로 보지 않는다
  writeFileSync(join(orch, "config.json"), JSON.stringify({ queue: { batch: { enabled: true, risky_paths: ["src/auth/**"] }, required: ["Tests"] }, ...given.config }))
  const commit = (branch: string, from: string, files: Record<string, string>, message: string): string => {
    git("checkout", "-q", "--detach", from)
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true })
      writeFileSync(join(repo, file), text)
      git("add", file)
    }
    git("commit", "-q", "-m", message)
    git("push", "-q", "origin", `HEAD:refs/heads/${branch}`)
    const sha = git("rev-parse", "HEAD")
    git("checkout", "-q", "main")
    return sha
  }
  const prs: Record<string, PrFacts> = {}
  const changed: Record<string, unknown[]> = {}
  for (const n of given.prs) {
    const files = given.files?.[n] ?? { [`modules/m${n}/a.ts`]: `${n}\n` }
    const head = commit(`feat/${n}`, "main", files, `feat: 기능 ${n}`)
    changed[n] = Object.keys(files).map((filename) => ({ filename, status: "modified" }))
    prs[n] = {
      state: "OPEN",
      headRefOid: head,
      headRefName: `feat/${n}`,
      baseRefName: "main",
      url: `https://github.com/owner/repo/pull/${n}`,
      isCrossRepository: false,
      isDraft: false,
      title: `기능 ${n}`,
      author: { login: "me" },
      mergeable: "MERGEABLE",
      statusCheckRollup: [],
      body: "",
      labels: [],
      ...given.facts?.[n],
    }
    putRecord(orch, `feat/${n}`, [choice(n)])
  }
  const github = new MemoryGitHub({
    prs,
    threads: Object.fromEntries(given.prs.map((n) => [n, "0"])),
    files: changed,
    requiredChecks: { main: ["Tests"], release: ["Tests"] },
    ...given.state,
    rest: {
      [REPO]: { default_branch: "main", allow_merge_commit: true },
      [`${REPO}/rules/branches/main?per_page=100`]: [[]],
      [`${REPO}/branches/main`]: { protected: false },
      ...given.state?.rest,
    },
  })
  const remote = (branch: string): string => git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0]
  const isBatch = (branch: unknown): boolean => String(branch).startsWith("orch/batch/")
  let dead = false
  let killer: ((method: string, args: unknown[], when: "before" | "after") => boolean) | null = null
  // 죽을 때마다 다른 폴더를 쓴다. 이어 간 큐도 죽을 수 있다
  let deaths = 0
  let saved = ""
  const die = (): never => {
    if (!dead) {
      saved = join(dir, `saved-${++deaths}`)
      cpSync(orch, saved, { recursive: true })
    }
    dead = true
    throw new Killed("큐가 죽었다")
  }
  const watch = (method: string, args: unknown[], when: "before" | "after"): void => {
    if (dead || killer?.(method, args, when)) die()
  }

  const w = {
    enter: (work: () => Promise<number>) => work(),
    dir,
    repo,
    orch,
    git,
    github,
    model,
    remote,
    // 묶음 PR 이 열릴 때마다 그 체크를 정한다. 기본은 통과다
    checks: (_pr: PrFacts, _index: number): unknown[] => PASSED,
    // 합친 사본에서 `git merge` 가 낼 종료 코드. 메모리 git 은 한 파일을 양쪽이 바꾸면 내용이 같아도 합치지 못해 대신 답한다
    mergeCopy: () => 0,
    // 구성 PR 이 머지됨이 되지 않고 열려 있게 한다
    stayOpen: new Set<number>(),
    hooks: {} as Record<string, HookFake>,
    env: {} as Record<string, string>,
    // orca 호출. 코디네이터에게 보낸 알림을 본다
    orca: [] as string[][],
    // 열린 묶음 PR 의 번호. 연 차례대로다
    opened: [] as number[],
    calls: (method: MemoryMethod) => github.calls.filter((call) => call.method === method).map((call) => call.args),
    hook(event: string, fake: HookFake): void {
      writeFileSync(join(orch, "hooks", `${event}.ts`), "")
      w.hooks[`${event}.ts`] = fake
    },
    pr: (n: number): PrFacts => github.state.prs[String(n)],
    // PR 브랜치에 새 커밋을 올린다
    push(n: number, files: Record<string, string>): string {
      const head = commit(`feat/${n}`, `origin/feat/${n}`, files, `fix: 기능 ${n} 을 고친다`)
      w.pr(n).headRefOid = head
      return head
    },
    // 큐 밖에서 기준 브랜치에 커밋을 올린다
    pushMain: (files: Record<string, string>): string => {
      git("fetch", "-q", "origin")
      const head = commit("outside", "origin/main", files, "chore: 다른 머지")
      git("push", "-q", "origin", `${head}:refs/heads/main`)
      return head
    },
    records: (): Batch[] => {
      const folder = join(orch, "state", "batches")
      if (!existsSync(folder)) return []
      return readdirSync(folder)
        .filter((name) => name.endsWith(".json"))
        .map((name) => {
          const read = parseBatch(readFileSync(join(folder, name), "utf8"), name.slice(0, -".json".length))
          if (!read.ok) throw new Error(read.error)
          return read.batch
        })
    },
    // 원격에 남은 임시 브랜치
    batchBranches: (): string[] =>
      git("ls-remote", "--heads", "origin")
        .split("\n")
        .map((line) => line.split("refs/heads/")[1] ?? "")
        .filter(isBatch),
    killAt(when: (method: string, args: unknown[], when: "before" | "after") => boolean): void {
      killer = when
    },
    async run(...args: string[]): Promise<Done & { text: string }> {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TMPDIR: dir,
        MERGE_QUEUE_SLEEP_SCALE: "0",
        ORCH_GH_CACHE: "0",
        MERGE_QUEUE_GH_RETRIES: "1",
        MERGE_QUEUE_GH_RETRY_SECONDS: "0",
        ORCA: "orca",
        ...w.env,
      }
      for (const name of ["GH", "ORCH_DIR", "GH_REPO", "GH_HOST"]) delete env[name]
      const hooks = Object.fromEntries(
        Object.entries(w.hooks).map(([file, fake]): [string, HookFake] => [
          file,
          async (input, hookEnv, cwd) => {
            watch(file, [JSON.parse(input)], "before")
            const done = await fake(input, hookEnv, cwd)
            watch(file, [JSON.parse(input)], "after")
            return done
          },
        ]),
      )
      const runGit = (argv: string[], opts: Parameters<MemoryGit["run"]>[1]) => {
        watch("git", argv.slice(1), "before")
        const done = argv.includes("merge") && argv.includes("--no-edit") ? { code: w.mergeCopy(), stdout: "", stderr: "", timedOut: false } : model.run(argv.slice(1), opts)
        watch("git", argv.slice(1), "after")
        return done
      }
      const runOrca = (argv: string[]) => {
        w.orca.push(argv.slice(1))
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: "msg_1" } } }), stderr: "", timedOut: false }
      }
      let done: Done
      try {
        done = await callIn(() => withGitHub(github, () => w.enter(() => main(["--repo", repo, "--no-sweep", ...args]))), env, { git: runGit, bash: shell(), orca: runOrca }, { cwd: repo, hooks })
      } catch (error) {
        if (!dead) throw error
        done = { code: null, stdout: "", stderr: (error as Error).message }
      }
      if (dead) {
        // 죽은 큐는 그 뒤의 정리를 하지 못한다. 상태 파일을 죽은 순간으로 되돌린다. 잠금은 주인이 죽어 다음 큐가 치우므로 두지 않는다
        for (const folder of ["state", "queue"]) {
          if (existsSync(join(orch, folder))) renameSync(join(orch, folder), join(dir, `after-death-${deaths}-${folder}`))
          if (existsSync(join(saved, folder))) cpSync(join(saved, folder), join(orch, folder), { recursive: true, filter: (path) => !/lock|claims?/.test(path.slice(saved.length)) })
        }
        dead = false
        killer = null
      }
      return { ...done, text: `종료 코드 ${done.code}\n--- stdout\n${done.stdout}\n--- stderr\n${done.stderr}` }
    },
  }

  const wrap = <A extends unknown[], R>(method: MemoryMethod, call: (...args: A) => R, after?: (result: R, args: A) => void) => {
    return (...args: A): R => {
      watch(method, args, "before")
      const result = call(...args)
      after?.(result, args)
      watch(method, args, "after")
      return result
    }
  }
  const ok = (result: unknown): boolean => (result as { ok?: boolean }).ok === true
  github.onEveryCall((method, args) => watch(method, args, "before"))
  const pulls = github.pulls
  github.pulls = {
    ...pulls,
    create: wrap("pulls.create", pulls.create, (result, [, asked]) => {
      if (!ok(result)) return
      const [n, pr] = Object.entries(github.state.prs).at(-1) as [string, PrFacts]
      Object.assign(pr, { headRefOid: remote(asked.head), isCrossRepository: false, isDraft: false, author: { login: "me" }, mergeable: "MERGEABLE" })
      pr.statusCheckRollup = w.checks(pr, w.opened.length)
      github.state.threads[n] = "0"
      github.state.headRuns[String(pr.headRefOid)] ??= { total_count: 0, workflow_runs: [] }
      w.opened.push(Number(n))
    }),
    merge: wrap("pulls.merge", pulls.merge, (result, [n]) => {
      if (ok(result)) land(Number(n))
    }),
    updateBranch: wrap("pulls.updateBranch", pulls.updateBranch, (result, [, n]) => {
      if (!ok(result)) return
      const pr = w.pr(Number(n))
      pr.headRefOid = mergeInto(String(pr.headRefName), String(pr.headRefOid), remote("main"), "기준 브랜치를 합친다")
      pr.statusCheckRollup = w.checks(pr, w.opened.length)
    }),
  } as GitHub["pulls"]
  const { deleteBatchBranch } = github.repos
  github.repos = {
    ...github.repos,
    deleteBatchBranch: ((ref, branch, read) => {
      github.state.heads[branch] = remote(branch)
      if (!github.state.heads[branch]) delete github.state.heads[branch]
      const result = deleteBatchBranch(ref, branch, read)
      if (result.ok) git("push", "-q", "origin", `:refs/heads/${branch}`)
      watch("repos.deleteBatchBranch", [ref, branch], "after")
      return result
    }) as GitHub["repos"]["deleteBatchBranch"],
  }
  // 원격 브랜치의 끝(tip)에 other 를 합친 머지 커밋을 올린다
  const mergeInto = (branch: string, tip: string, other: string, message: string): string => {
    git("fetch", "-q", "origin")
    const tree = git("merge-tree", "--write-tree", "--name-only", "--no-messages", tip, other)
    const made = git("commit-tree", tree, "-p", tip, "-p", other, "-m", message)
    git("push", "-q", "origin", `${made}:refs/heads/${branch}`)
    return made
  }
  // GitHub 가 PR 을 머지 커밋으로 머지한다. 기준 브랜치에 HEAD 가 들어간 다른 열린 PR 도 머지됨이 된다
  function land(n: number): void {
    const pr = w.pr(n)
    const made = mergeInto("main", remote("main"), String(pr.headRefOid), `Merge pull request #${n} from owner/${String(pr.headRefName)}`)
    pr.mergeCommit = { oid: made }
    git("fetch", "-q", "origin")
    for (const [other, facts] of Object.entries(github.state.prs)) {
      if (facts.state !== "OPEN" || w.stayOpen.has(Number(other))) continue
      if (model.run(["merge-base", "--is-ancestor", String(facts.headRefOid), "origin/main"], { cwd: repo }).code !== 0) continue
      facts.state = "MERGED"
      facts.mergeCommit = { oid: memberCommit(String(facts.headRefOid)) }
    }
  }
  const memberCommit = (head: string): string =>
    git("log", "--format=%H %P", "origin/main")
      .split("\n")
      .find((line) => line.split(" ")[2] === head)
      ?.split(" ")[0] ?? ""
  return w
}
