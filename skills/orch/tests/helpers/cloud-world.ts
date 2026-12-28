// 클라우드 세션 테스트가 함께 쓰는 임시 환경. 머신 폴더, 머신 설정, 저장소, 계정과 한도, GitHub 응답을 가짜로 준다.
// 실제 orca, claude, git, gh 를 띄우지 않는다. 답하지 않은 명령은 거절하고 refused 에 남긴다.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { CLOUD_ACCOUNT, accountList } from "../fixtures/cloud-accounts.ts"
import { memoryOf } from "../fixtures/github-spec.ts"
import { withProbe } from "../../scripts/lib/distribution/multi-mac-policy.ts"
import { withGitHub } from "../../scripts/lib/github/port.ts"
import type { LaunchWait } from "../../scripts/lib/launch/launch-queue.ts"
import { withRun, type RunOptions, type RunResult } from "../../scripts/lib/proc.ts"
import { newCloudRecord, type CloudRecord } from "../../scripts/lib/cloud/records.ts"
import { fakePs } from "./fake-ps.ts"
import { repoGit } from "./repo-git.ts"

export const PUBLIC_REPO = { visibility: "public", private: false, owner: { login: "octo", type: "User" }, default_branch: "main" }
const answer = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: code ? "거절" : "", timedOut: false })

export type CloudWorld = ReturnType<typeof cloudWorld>

export function cloudWorld() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-world-")))
  const saved = { ...process.env }
  const repo = join(root, "repo")
  const world = {
    root,
    repo,
    now: 1_800_000_000_000,
    remote: "git@github.com:octo/app.git" as string | null,
    // 로컬의 origin/HEAD 가 가리키는 브랜치. null 이면 없다
    originHead: null as string | null,
    // 원격의 지금 기본 브랜치. null 이면 원격을 읽지 못한다
    remoteHead: null as string | null,
    // repos.info 의 답. null 이면 GitHub 가 답하지 않는다
    facts: PUBLIC_REPO as Record<string, unknown> | null,
    accounts: null as unknown,
    refused: [] as string[][],
    // 저장소와 origin 의 브랜치, 살아 있는 worker 의 지시서 경로. null 이면 조회가 실패한다
    localBranches: [] as string[] | null,
    remoteBranches: [] as string[] | null,
    live: [] as string[] | null,
    // 테스트가 더하는 답. null 이면 아래 기본 답으로 간다
    extra: null as ((argv: string[], opts: RunOptions) => RunResult | null) | null,
    github: memoryOf({ state: {} }),
    addRepo(name: string): string {
      const dir = join(root, name)
      mkdirSync(join(dir, ".git"), { recursive: true })
      mkdirSync(join(dir, ".orch"), { recursive: true })
      return dir
    },
    config(value: unknown, at = repo): void {
      writeFileSync(join(at, ".orch/config.json"), JSON.stringify(value))
    },
    machine(value: unknown): void {
      writeFileSync(join(root, "machine.json"), JSON.stringify(value))
    },
    run<T>(action: () => T): T {
      const refuse = (argv: string[]): RunResult => {
        world.refused.push(argv)
        return answer("", 127)
      }
      const macWork = (argv: string[]): RunResult | null => {
        const reply = (result: unknown) => (world.live === null ? answer("", 1) : answer(JSON.stringify({ ok: true, result })))
        const refs = (names: string[]) => names.map((name) => `refs/heads/${name}\n`).join("")
        if (argv.includes("for-each-ref")) return world.localBranches === null ? answer("", 128) : answer(refs(world.localBranches))
        if (argv.includes("ls-remote")) {
          if (world.remoteBranches === null) return answer("", 128)
          return world.remoteBranches.some((name) => argv.at(-1) === `refs/heads/${name}`) ? answer("0\tref\n") : answer("", 2)
        }
        const scope = { source: argv.includes("--run") ? "flag" : "all" }
        if (argv.includes("worker-list")) return reply({ workers: (world.live ?? []).map((_, at) => ({ taskId: `t${at}`, dispatchStatus: "running" })), scope, page: {} })
        if (argv.includes("task-list")) return reply({ tasks: (world.live ?? []).map((path, at) => ({ id: `t${at}`, spec: path })), scope, page: {} })
        return null
      }
      const runner = fakePs((argv, opts = {}) => {
        const own = world.extra?.(argv, opts)
        if (own) return own
        if (argv.includes("--symref")) return world.remoteHead === null ? answer("", 128) : answer(`ref: refs/heads/${world.remoteHead}\tHEAD\n0\tHEAD\n`)
        if (argv.at(-1) === "refs/remotes/origin/HEAD") return world.originHead === null ? answer("", 128) : answer(`origin/${world.originHead}\n`)
        if (basename(argv[0]) === "orca" && argv[1] === "account") return answer(JSON.stringify({ ok: true, result: world.accounts }))
        return macWork(argv) ?? repoGit(refuse)(argv, opts)
      })
      world.github.state.repo.api = world.facts ?? undefined
      const probe = (command: string, args: string[]) => (command === "git" && args[0] === "remote" && world.remote ? { status: 0, stdout: `${world.remote}\n` } : { status: 1, stdout: "" })
      return withRun(runner, () => withProbe(probe, () => withGitHub(world.github, action)))
    },
    close(): void {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
      rmSync(root, { recursive: true, force: true })
    },
  }
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  process.env.ORCH_MULTI_MAC_POLICY = join(root, "policy.json")
  process.env.GIT_CEILING_DIRECTORIES = root
  process.env.ORCA = "orca"
  delete process.env.ORCH_DIR
  world.addRepo("repo")
  world.config({ cloud: { enabled: true } })
  world.machine({ cloud: { account: CLOUD_ACCOUNT } })
  world.accounts = accountList(join(root, "account"), { now: world.now })
  return world
}

export const waitRow = (id: string, repo: string, extra: Partial<LaunchWait> = {}): LaunchWait =>
  ({ id, registeredAt: 1_799_999_000_000, command: "launch", spec: join(repo, `${id}.md`), args: ["--spec", `${id}.md`], cwd: repo, ...extra }) as LaunchWait

export function cloudRow(id: string, repo: string, edit: Partial<CloudRecord> = {}): CloudRecord {
  const row = waitRow(id, repo)
  const record = newCloudRecord(row, { path: row.spec!, title: `${id} 작업`, branch: `feat/${id}`, model: "claude-opus-5-6", effort: "medium" }, 1_800_000_000_000)
  return Object.assign(record, edit)
}

// 새 형식 지시서를 쓰고 경로를 돌려준다. lines 는 프론트매터에 더하는 줄이다. 같은 키의 기본 줄은 뺀다
export function cloudSpec(repo: string, name: string, { lines = ["cloud: true"], body = "" }: { lines?: string[]; body?: string } = {}): string {
  const base = [
    "version: 1",
    "kind: work",
    `branch: feat/${name}`,
    "common: spec-common.md",
    `paths: [ "src/${name}/" ]`,
    "worker: { agent: claude, model: claude-opus-5-6, effort: medium, row: small-fix, reason: 작은 변경, outside: 클라우드 세션은 Claude 만 실행한다 }",
    "board: { none: 보드에 두지 않는다 }",
    "loop: { none: 작은 변경 }",
    "permissions: [ push, pr-create ]",
  ]
  const key = (line: string) => line.split(":")[0]
  const kept = base.filter((line) => !lines.some((own) => key(own) === key(line)))
  const file = join(repo, `${name}.md`)
  writeFileSync(file, `---\n${[...kept, ...lines].join("\n")}\n---\n# ${name} 작업\n\n## 할 일\n\n- 한 줄을 고친다.\n${body}`)
  return file
}

// Codex 클라우드를 켠 저장소와 실행 계정. 주간 사용량은 used, 맥의 Codex 상한은 cap 이다. 계정 홈은 임시 폴더라 시험한 뒤 world.close 가 환경 변수를 되돌린다
export function openCodex(
  world: CloudWorld,
  { used = 1, cap = 70, max = 3, account = "system-default", repos }: { used?: number; cap?: number; max?: number; account?: string; repos?: unknown } = {},
) {
  world.config({ cloud: { enabled: true, codex: { enabled: true } } })
  world.machine({ cloud: { codex: { max, repos: repos ?? { "octo/app": { env: "fixture", account } } } }, limits: { codex_weekly: cap } })
  process.env.ORCH_SYSTEM_CODEX_HOME = world.root
  const weekly = { windowMinutes: 10080, usedPercent: used, resetsAt: world.now + 60_000 }
  world.accounts = {
    codex: { activeAccountId: null, systemDefault: { providerAccountId: "sample" } },
    rateLimits: { codex: { status: "ok", updatedAt: world.now, usageMetadata: { readingAccount: { runtime: "host", accountId: null } }, weekly } },
  }
  return weekly
}

export const CODEX_WORKER = "worker: { agent: codex, model: gpt-5.6, effort: medium, row: small-fix, reason: 작은 변경, outside: 테스트용 모델 }"
