// reserve-migration.ts 진입점에 git 과 GitHub 메모리 모델을 끼워 확인한다.
// 저장소의 main 에는 db/api/V2__a.sql 이 있고 설정의 migrations.dirs 는 {"api": "db/api"} 다.
// 메모리 모델은 열린 PR 조회에 open 행을,
// 브랜치의 PR 조회(head 조건)에 heads 의 답을 낸다. 그 밖의 목록 조회는 빈 목록이다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { memoryCalls, withMemorySpec, type ListAnswer, type MemorySpec } from "../../tests/fixtures/github-spec.ts"
import { MemoryGitHub, portCallLine } from "../../tests/fixtures/github-memory-model.ts"
import { inProcess, type InProcessOptions } from "../../tests/helpers/in-process.ts"
import { tagFirst } from "../../tests/helpers/tag-first-git.ts"
import { main } from "./reserve-migration.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { RunResult } from "../lib/proc.ts"
import { localDateDigits } from "../lib/pr/reservations.ts"
import { GITHUB_PR_FILES_MAX } from "../lib/pr/pr-files.ts"

const OLD = "2020-01-01T00:00:00Z"
const LATER = "2099-01-01T00:00:00Z"

type Json = Record<string, unknown>
type Result = { status: number | null; stdout: string; stderr: string }

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let memoryGit: MemoryGit
let diffGit: { stdout?: string; code?: number } | undefined
// 메모리 모델의 꾸밈(github 도우미가 쓴다)과 받은 호출(`<메서드> <인자>` 줄)
let memory: MemorySpec
const gh = { calls: () => memoryCalls(join(tmp, "memory-calls")).map(portCallLine) }

function git(args: string[], cwd = repo): string {
  const done = memoryGit.run(args, { cwd, env })
  assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
  return done.stdout
}

function checkoutAtHead(branch: string): void {
  git(["update-ref", `refs/heads/${branch}`, "HEAD"])
  git(["checkout", "-q", branch])
}

function porcelain(paths: string[], cwd = repo): string {
  return (
    git(["status", "--porcelain"], cwd)
      .split("\n")
      .filter((line) => paths.includes(line.slice(3)))
      .join("\n") + "\n"
  )
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function stateFile(name: string): string {
  return join(repo, ".orch", "state", name)
}

function reservations(): Json[] {
  return (JSON.parse(readFileSync(stateFile("migration-reservations.json"), "utf8")) as { reservations: Json[] }).reservations
}

function seed(list: Json[]): void {
  write(stateFile("migration-reservations.json"), JSON.stringify({ reservations: list }))
}

function entry(branch: string, label: string, at: string): Json {
  return { module: "api", version: [Number(label.slice(1))], label, branch, name: "old", path: `db/api/${label}__old.sql`, at }
}

function openPr(number: number, branch: string, ...paths: string[]): Json {
  return { number, headRefName: branch, baseRefName: "main", files: paths.map((path) => ({ path, changeType: "ADDED" })) }
}

type Answer = Omit<ListAnswer, "query">
// 바뀐 파일을 다시 읽는 사례의 꾸밈. url 은 저장소 주소, files 는 PR 7 의 REST 파일 목록(실패면 failure), view 는 PR 7 의 브랜치 사실이다
type Extra = { url?: string; files?: Json[]; filesFailure?: MemorySpec["failures"]; view?: Json }

// open 은 열린 PR 조회의 답(openRule 은 그 실패), heads 는 브랜치마다 head 조회의 답이다. extra 는 바뀐 파일을 다시 읽는 사례의 꾸밈이다
function github(opts: { open?: Json[]; openRule?: Answer; heads?: Record<string, Answer>; extra?: Extra } = {}): void {
  const extra = opts.extra ?? {}
  memory = {
    state: {
      repo: extra.url ? { url: extra.url } : {},
      prs: extra.view ? { 7: extra.view } : {},
      files: extra.files ? { 7: extra.files } : {},
    },
    lists: [
      { query: { state: "open", fields: "number,headRefName,baseRefName,files" }, rows: opts.open ?? [], ...opts.openRule },
      ...Object.entries(opts.heads ?? {}).map(([head, answer]) => ({ query: { head }, ...answer })),
      { query: {}, rows: [] },
    ],
    failures: extra.filesFailure ?? {},
  }
}

function prs(...rows: Json[]): Answer {
  return { rows }
}

function fails(stderr: string): Answer {
  return { failure: { kind: "exit", code: 1, stderr } }
}

// REST 응답이 잘렸을 때만 git diff 응답을 직접 넣는다.
function useDiffGit(diff: { stdout?: string; code?: number }): void {
  diffGit = diff
}

function cappedRest(count: number): Json[] {
  return Array.from({ length: count }, (_, i) => ({ filename: `notes/${i}.md`, status: "added" }))
}

function cappedDiff(count: number, extra: string): string {
  return [...Array.from({ length: count }, (_, i) => `M\tnotes/${i}.md`), extra].join("\n") + "\n"
}

const REF_VIEW = { baseRefName: "main", headRefOid: "a".repeat(40), headRefName: "feat-b", isCrossRepository: false }
const ACME = "https://github.example/acme/repo"

// 지금의 메모리 모델 꾸밈을 파일로 쓴다. 실행마다 받은 호출 기록을 새로 쓴다
function writeMemory(): void {
  writeFileSync(join(tmp, "memory.json"), JSON.stringify(memory))
  rmSync(join(tmp, "memory-calls"), { force: true })
}

async function reserve(
  args: string[],
  opts: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    afterGit?: (args: string[], env?: NodeJS.ProcessEnv) => void
    fetch?: () => RunResult | null
    answer?: (verb: string, flags: string[]) => RunResult | null
    github?: MemoryGitHub
  } = {},
): Promise<Result> {
  writeMemory()
  const runner: InProcessOptions["runner"] = (argv, options, refuse) => {
    if (argv[0] !== "git") return refuse(argv, options)
    const gitArgs = argv.slice(1)
    if (diffGit && gitArgs.includes("diff") && gitArgs.includes("--name-status") && gitArgs.includes("-M")) {
      return { code: diffGit.code ?? 0, stdout: diffGit.stdout ?? "", stderr: "", timedOut: false }
    }
    if (diffGit && gitArgs.includes("cat-file") && gitArgs.includes("-e")) return { code: 0, stdout: "", stderr: "", timedOut: false }
    const cwd = gitArgs[0] === "-C" ? gitArgs[1] : (options.cwd ?? process.cwd())
    const [verb, ...flags] = gitArgs[0] === "-C" ? gitArgs.slice(2) : gitArgs
    // answer 는 고른 git 명령의 결과를 대신한다(실패를 꾸민다). null 이면 메모리 git 이 답한다
    const failed = opts.answer?.(verb, flags) ?? (verb === "fetch" ? opts.fetch?.() : null)
    if (failed) return failed
    const gitOptions = { ...options, cwd }
    let result
    // 메모리 git 은 경로 앞의 -- 없이 색인 조회, 추가, 파일 이동을 받는다.
    if (verb === "ls-files" && flags[0] === "--error-unmatch" && flags[1] === "--") {
      result = memoryGit.run([verb, flags[0], flags[2]], gitOptions)
    } else if (verb === "add" && flags[0] === "--") {
      result = memoryGit.run([verb, ...flags.slice(1)], gitOptions)
    } else if (verb === "mv" && flags[0] === "--") {
      const [, from, to] = flags
      if (statSync(join(cwd, from)).isDirectory()) {
        // 리소스 폴더 고정 입력에는 추적 파일이 하나 들었다. 파일을 옮겨 색인까지 바꾼다.
        const file = "PLAYBOOK.md"
        result = memoryGit.run([verb, join(from, file), join(to, file)], gitOptions)
        if (result.code === 0) rmdirSync(join(cwd, from))
      } else result = memoryGit.run([verb, from, to], gitOptions)
    } else if (verb === "grep" && flags.join(" ").startsWith("-n -I -F -e ")) {
      const needle = flags[4]
      const matches = memoryGit.run(["grep", "-l", "-F", "-e", needle], gitOptions)
      const lines = matches.stdout
        .split("\n")
        .filter(Boolean)
        .flatMap((file) =>
          readFileSync(join(cwd, file), "utf8")
            .split("\n")
            .flatMap((line, i) => (line.includes(needle) ? [`${file}:${i + 1}:${line}\n`] : [])),
        )
      result = { ...matches, stdout: lines.join("") }
    } else result = memoryGit.run(gitArgs, options)
    opts.afterGit?.(gitArgs, { ...process.env, ...options.env })
    return result
  }
  const givenEnv = { ...env, ...opts.env }
  const run = () => main(["--repo", repo, ...args])
  const result = await inProcess(() => withMemorySpec(givenEnv, () => (opts.github ? withGitHub(opts.github, run) : run())), { env: givenEnv, cwd: opts.cwd ?? tmp, runner })
  assert.deepEqual(result.spawned, [], result.stderr)
  return { status: result.code, stdout: result.stdout, stderr: result.stderr }
}

test("번호 예약의 fetch와 ls-remote는 호출한 워크트리의 SSH 명령을 쓰고 환경에 지정된 값이 우선한다", async () => {
  const worktree = join(tmp, "worker")
  git(["worktree", "add", "-b", "worker", worktree])
  git(["config", "extensions.worktreeConfig", "true"])
  const command = "ssh -o IdentityAgent=/tmp/worker.sock"
  git(["config", "--worktree", "core.sshCommand", command], worktree)
  const observe = async (gitSshCommand: string | undefined, expected: string | undefined, cwd = worktree) => {
    seed([entry("old-branch", "V5", OLD)])
    const calls = new Map<string, string | undefined>()
    const done = await reserve(["--module", "api", "--name", "new_index", "--branch", "worker"], {
      cwd,
      env: { GIT_SSH_COMMAND: gitSshCommand },
      afterGit: (args, env) => {
        const verb = args[2]
        if (verb === "fetch" || verb === "ls-remote") calls.set(verb, env?.GIT_SSH_COMMAND)
      },
    })
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.deepEqual(
      calls,
      new Map([
        ["ls-remote", expected],
        ["fetch", expected],
      ]),
    )
  }
  await observe(undefined, command)
  await observe("ssh -F /tmp/override", "ssh -F /tmp/override")
  await observe(undefined, undefined, repo)
})

test("번호 예약의 fetch 가 ref 잠금 충돌이면 다시 받고, 끝까지 풀리지 않으면 조회 실패로 알린다", async () => {
  const stderr = `error: cannot lock ref 'refs/remotes/origin/main': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}`
  const reserveAfter = async (failures: number) => {
    let fetches = 0
    const fetch = () => (++fetches <= failures ? { code: 1, stdout: "", stderr, timedOut: false } : null)
    const done = await reserve(["--module", "api", "--name", "new_index", "--branch", "worker"], { fetch })
    return { ...done, fetches }
  }
  const stuck = await reserveAfter(Infinity)
  assert.notEqual(stuck.status, 0)
  assert.equal(stuck.fetches, 4)
  assert.match(stuck.stdout, /^LOOKUP-FAIL origin main 를 받지 못했다.*cannot lock ref/)
  const again = await reserveAfter(2)
  assert.equal(again.status, 0, again.stdout + again.stderr)
  assert.equal(again.fetches, 3)
})

function ok(done: Result): string {
  assert.equal(done.status, 0, `종료 코드 ${done.status}\n${done.stdout}${done.stderr}`)
  return done.stdout
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "reserve-migration-")))
  repo = join(tmp, "repo")
  mkdirSync(repo)
  memoryGit = new MemoryGit()
  diffGit = undefined
  memory = { state: {}, lists: [{ query: {}, rows: [] }] }
  env = {
    ...process.env,
    GITHUB_MEMORY: join(tmp, "memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "memory-calls"),
    // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
    GIT_CEILING_DIRECTORIES: tmp,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  }
  env.ORCH_DIR = undefined
  env.RESERVE_LOCK_WAIT_MS = undefined
  git(["init", "-q", "-b", "main"])
  write(join(repo, ".git", "info", "exclude"), "/.orch/\n")
  write(join(repo, "db", "api", "V2__a.sql"), "select 1;\n")
  git(["add", "."])
  git(["commit", "-q", "-m", "init"])
  git(["init", "-q", "--bare", "-b", "main", join(tmp, "origin.git")], tmp)
  git(["remote", "add", "origin", join(tmp, "origin.git")])
  git(["push", "-q", "origin", "main"])
  // 예약한 브랜치가 로컬에 있어야 다음 호출의 정리가 그 예약을 남긴다
  git(["branch", "feat-a"])
  git(["branch", "feat-c"])
  write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" } } }))
  github({ open: [openPr(7, "feat-b", "db/api/V3__b.sql")] })
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

for (const { scenario, kind, modules } of [
  { scenario: "SQL 예약에서 알 수 없는 모듈을 주면 모듈 이름과 폴더를 보여준다", kind: "sql", modules: "api=db/api, common=db/common" },
  { scenario: "Java 예약에서 알 수 없는 모듈을 주면 모듈에 연결된 폴더를 모두 보여준다", kind: "java", modules: "api=java/api, api=java/legacy" },
  { scenario: "ADR 예약에서 알 수 없는 모듈을 주면 모듈 이름과 폴더를 보여준다", kind: "adr", modules: "common=common/docs/adr, root=docs/adr" },
]) {
  test(scenario, async () => {
    write(
      join(repo, ".orch", "config.json"),
      JSON.stringify({
        migrations: { dirs: { common: "db/common", api: "db/api" }, watch: { api: ["java/api", "java/legacy"] } },
        adr: { dirs: { root: "docs/adr", common: "common/docs/adr" } },
      }),
    )
    const done = await reserve(["--kind", kind, "--module", "missing", "--name", "a"])
    assert.equal(done.status, 2)
    assert.ok(done.stderr.endsWith(`있는 모듈: ${modules}\n`))
  })
}

describe("예약", () => {
  test("watch 전용 Java 폴더의 번호도 피하지만 예약 파일 경로는 dirs 에 둔다", async () => {
    write(join(repo, "src", "main", "java", "db", "migration", "V10__old.java"), "class Old {}\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "java migration"])
    git(["push", "-q", "origin", "main"])
    write(
      join(repo, ".orch", "config.json"),
      JSON.stringify({
        migrations: {
          dirs: { api: "db/api" },
          watch: { api: ["src/main/java/db/migration"] },
        },
      }),
    )
    github({ open: [] })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V11 db/api/V11__add_index.sql\n")
  })

  test("--kind java 는 watch 폴더에 대소문자를 지킨 .java 경로를 내고 SQL 과 같은 번호 공간을 쓴다", async () => {
    write(
      join(repo, ".orch", "config.json"),
      JSON.stringify({
        migrations: {
          dirs: { api: "db/api" },
          watch: { api: ["src/main/java/db/migration"] },
        },
      }),
    )
    const java = ["--module", "api", "--name", "GroupSettingBackfill", "--kind", "java", "--branch", "feat-a"]
    assert.equal(ok(await reserve(java)), "RESERVED api V4 src/main/java/db/migration/V4__GroupSettingBackfill.java\n")
    assert.equal(ok(await reserve(java)), "RESERVED api V4 src/main/java/db/migration/V4__GroupSettingBackfill.java reused\n")
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-c"])), "RESERVED api V5 db/api/V5__add_index.sql\n")
    assert.deepEqual(
      reservations().map((r) => r.name),
      ["GroupSettingBackfill", "add_index"],
    )
  })

  test("--kind java 는 watch 폴더가 여럿이면 --dir 로 고르고 dirs 에 없는 모듈도 받는다", async () => {
    write(
      join(repo, ".orch", "config.json"),
      JSON.stringify({
        migrations: {
          dirs: { api: "db/api" },
          watch: { batch: ["batch/java/db/migration", "batch/legacy/db/migration"] },
        },
      }),
    )
    const args = ["--module", "batch", "--name", "Backfill", "--kind", "java", "--branch", "feat-a"]
    const missing = await reserve(args)
    assert.equal(missing.status, 2, missing.stdout + missing.stderr)
    assert.match(missing.stderr, /여럿이라 --dir 로 고른다/)
    const wrong = await reserve([...args, "--dir", "db/api"])
    assert.equal(wrong.status, 2, wrong.stdout + wrong.stderr)
    assert.match(wrong.stderr, /migrations\.watch 에 없다/)
    assert.equal(ok(await reserve([...args, "--dir", "batch/legacy/db/migration/"])), "RESERVED batch V1 batch/legacy/db/migration/V1__Backfill.java\n")
  })

  test("--kind java 의 설명만 바꾼 --again --rename 은 번호를 유지하고 클래스 이름을 고친다", async () => {
    checkoutAtHead("feat-a")
    write(
      join(repo, ".orch", "config.json"),
      JSON.stringify({
        migrations: {
          dirs: { api: "db/api" },
          watch: { api: ["src/main/java/db/migration"] },
        },
      }),
    )
    const args = ["--module", "api", "--name", "OldTitle", "--kind", "java", "--branch", "feat-a"]
    const oldPath = "src/main/java/db/migration/V4__OldTitle.java"
    const newPath = "src/main/java/db/migration/V4__NewTitle.java"
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED api V4 ${oldPath}\n`)
    write(join(repo, oldPath), "public class V4__OldTitle {}\n// V4__OldTitleExtra\n")
    assert.equal(
      ok(await reserve(["--module", "api", "--name", "NewTitle", "--kind", "java", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })),
      `RESERVED api V4 ${newPath} same\nRENAMED ${oldPath} ${newPath}\n`,
    )
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "public class V4__NewTitle {}\n// V4__OldTitleExtra\n")
    assert.deepEqual(
      reservations().map((r) => [r.label, r.name, r.path]),
      [["V4", "NewTitle", newPath]],
    )
  })

  test("base 최고와 다른 브랜치의 열린 PR 을 넘는 번호를 작업 디렉터리의 브랜치로 예약한다", async () => {
    checkoutAtHead("feat-a")
    const out = ok(await reserve(["--module", "api", "--name", "Add index"], { cwd: repo }))
    assert.equal(out, "RESERVED api V4 db/api/V4__add_index.sql\n")
    const [saved, ...rest] = reservations()
    assert.deepEqual(rest, [])
    assert.deepEqual(
      { ...saved, at: typeof saved.at },
      {
        module: "api",
        version: [4],
        label: "V4",
        branch: "feat-a",
        name: "add_index",
        path: "db/api/V4__add_index.sql",
        at: "string",
      },
    )
    assert.ok(!Number.isNaN(Date.parse(saved.at as string)), `at 이 시각이 아니다: ${saved.at}`)
    assert.equal(existsSync(stateFile("migration-reservations.lock")), false, "잠금이 남았다")
  })

  test("base 에 한글 이름으로 든 마이그레이션과 ADR 의 번호도 피한다", async () => {
    write(join(repo, "db", "api", "V5__주문.sql"), "select 5;\n")
    write(join(repo, "docs", "adr", "ADR-084-주문-처리.md"), "# 주문\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "한글 이름"])
    git(["push", "-q", "origin", "main"])
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" } }, adr: { dirs: { core: "docs/adr" } } }))
    github({ open: [] })
    assert.equal(ok(await reserve(["--module", "api", "--name", "new", "--branch", "feat-a"])), "RESERVED api V6 db/api/V6__new.sql\n")
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "core", "--name", "new", "--branch", "feat-a"])), "RESERVED core ADR-085 docs/adr/ADR-085-new.md\n")
  })

  test("base 를 받은 직후 다른 PR 이 머지돼 열린 PR 목록에서 빠져도 그 번호를 다시 주지 않는다", async () => {
    // 열린 PR V3 이 base 를 받은 직후 머지된다. 받은 base 에도, 그 뒤에 읽는 열린 PR 목록에도 V3 이 없다
    const merging = new MemoryGitHub({ prs: { 7: { ...openPr(7, "feat-b", "db/api/V3__b.sql"), state: "OPEN" } } })
    const done = await reserve(["--module", "api", "--name", "new", "--branch", "feat-a"], {
      github: merging,
      afterGit: (args) => {
        if (args.includes("fetch")) merging.state.prs[7].state = "MERGED"
      },
    })
    assert.equal(ok(done), "RESERVED api V4 db/api/V4__new.sql\n")
  })

  test("다른 모듈의 번호가 더 높아도 이 모듈의 기준 브랜치 최고 다음 번호를 준다", async () => {
    write(join(repo, "db", "common", "V50__c.sql"), "select 50;\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "common"])
    git(["push", "-q", "origin", "main"])
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api", common: "db/common" } } }))
    github()
    assert.equal(ok(await reserve(["--module", "api", "--name", "new", "--branch", "feat-a"])), "RESERVED api V3 db/api/V3__new.sql\n")
    assert.equal(ok(await reserve(["--module", "common", "--name", "new", "--branch", "feat-a"])), "RESERVED common V51 db/common/V51__new.sql\n")
  })

  test("예약한 번호의 파일을 이 브랜치의 열린 PR 에 올린 뒤 다시 불러도 같은 번호를 준다", async () => {
    const args = ["--module", "api", "--name", "add index", "--branch", "feat-a"]
    assert.equal(ok(await reserve(args)), "RESERVED api V4 db/api/V4__add_index.sql\n")
    github({ open: [openPr(7, "feat-b", "db/api/V3__b.sql"), openPr(8, "feat-a", "db/api/V4__add_index.sql")] })
    assert.equal(ok(await reserve(args)), "RESERVED api V4 db/api/V4__add_index.sql reused\n")
  })

  test("바꿀 것이 없으면 형식이 틀린 예약이 있어도 예약 파일을 다시 쓰지 않는다", async () => {
    // 이 프로그램이 쓰는 꼴과 달라 다시 쓰면 글자가 바뀐다
    seed([{ ...entry("feat-a", "V5", OLD), name: "add_index", path: "db/api/V5__add_index.sql" }, { module: "api" }])
    const before = readFileSync(stateFile("migration-reservations.json"), "utf8")
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V5 db/api/V5__add_index.sql reused\n")
    assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), before)
    seed([entry("feat-a", "V5", OLD)])
    const valid = readFileSync(stateFile("migration-reservations.json"), "utf8")
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), valid)
  })

  test("base 를 받는 사이 다른 worker 가 예약한 번호를 다시 주거나 그 예약을 지우지 않는다", async () => {
    seed([entry("feat-c", "V4", OLD)])
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"], {
      // 아직 만들지 않은 브랜치의 예약이 정리 판정 뒤에 더해진다
      afterGit: (args) => {
        if (args.includes("fetch")) seed([entry("feat-c", "V4", OLD), entry("feat-new", "V5", OLD)])
      },
    })
    assert.equal(ok(done), "RESERVED api V6 db/api/V6__add_index.sql\n")
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [
        ["feat-c", "V4"],
        ["feat-new", "V5"],
        ["feat-a", "V6"],
      ],
    )
  })

  test("다른 base 로 가는 열린 PR 의 번호도 피한다", async () => {
    github({ open: [{ ...openPr(7, "feat-b", "db/api/V3__b.sql"), baseRefName: "release" }] })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V4 db/api/V4__add_index.sql\n")
  })

  test("예약 기록이 없어도 이 브랜치의 열린 PR 에 올린 번호를 새 설명에 다시 주지 않는다", async () => {
    github({ open: [openPr(8, "feat-a", "db/api/V3__first.sql")] })
    assert.equal(ok(await reserve(["--module", "api", "--name", "second", "--branch", "feat-a"])), "RESERVED api V4 db/api/V4__second.sql\n")
  })

  test("--base 를 주지 않으면 저장소의 기본 브랜치에 머지된 번호를 피한다", async () => {
    write(join(repo, "db", "api", "V8__develop.sql"), "select 8;\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "develop"])
    git(["push", "-q", "origin", "HEAD:refs/heads/develop"])
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"])
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V9 db/api/V9__add_index.sql\n")
  })

  test("쓰기 직전에 잠금을 다른 실행이 가져갔으면 LOCK-LOST 와 4 를 내고 예약 파일과 그 잠금을 그대로 둔다", async () => {
    const lock = stateFile("migration-reservations.lock")
    seed([entry("feat-old", "V4", OLD)])
    const before = readFileSync(stateFile("migration-reservations.json"), "utf8")
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"], {
      // 잠금 안에서 로컬 브랜치를 다시 볼 때 잠금의 주인이 바뀐다
      afterGit: (args) => {
        if (args.includes("show-ref") && existsSync(lock)) writeFileSync(lock, "1")
      },
    })
    assert.equal(done.status, 4, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOCK-LOST /)
    assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), before)
    assert.equal(readFileSync(lock, "utf8"), "1", "남의 잠금을 지웠다")
  })

  test("원격에 기준 브랜치와 이름이 같은 태그가 있어도 방금 머지된 번호를 다시 주지 않는다", async (t) => {
    const dev = join(tmp, "dev")
    git(["clone", "-q", join(tmp, "origin.git"), dev], tmp)
    git(["push", "-q", "origin", "HEAD:refs/tags/main"], dev)
    write(join(dev, "db", "api", "V5__merged.sql"), "select 1;\n")
    git(["add", "."], dev)
    git(["commit", "-q", "-m", "merged"], dev)
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], dev)
    tagFirst(t, memoryGit, "main")
    assert.equal(ok(await reserve(["--module", "api", "--name", "new", "--branch", "feat-a"])), "RESERVED api V6 db/api/V6__new.sql\n")
    assert.equal(git(["rev-parse", "refs/remotes/origin/main"]), git(["rev-parse", "HEAD"], dev))
  })

  test("같은 인자로 다시 부르면 같은 예약을 reused 로 준다. --again 이면 새 번호다", async () => {
    const args = ["--module", "api", "--name", "add index", "--branch", "feat-a"]
    assert.equal(ok(await reserve(args)), "RESERVED api V4 db/api/V4__add_index.sql\n")
    const first = reservations()
    assert.equal(ok(await reserve(args)), "RESERVED api V4 db/api/V4__add_index.sql reused\n")
    assert.deepEqual(reservations(), first)
    // 다른 브랜치가 V5 를 예약한 뒤 --again 이면 자기 V4 를 버리고 V6 을 받는다
    assert.equal(ok(await reserve(["--module", "api", "--name", "other", "--branch", "feat-c"])), "RESERVED api V5 db/api/V5__other.sql\n")
    assert.equal(ok(await reserve([...args, "--again"])), "RESERVED api V6 db/api/V6__add_index.sql new V4\n")
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [
        ["feat-c", "V5"],
        ["feat-a", "V6"],
      ],
    )
  })

  test("먼저 예약한 번호를 다음 브랜치에 다시 주지 않는다", async () => {
    git(["branch", "feat-x"])
    git(["branch", "feat-y"])
    const done = [await reserve(["--module", "api", "--name", "add index", "--branch", "feat-x"]), await reserve(["--module", "api", "--name", "add index", "--branch", "feat-y"])]
    const labels = done.map((d) => ok(d).trim().split(" ")[2]).sort()
    assert.deepEqual(labels, ["V4", "V5"])
    assert.deepEqual(
      reservations()
        .map((r) => r.label)
        .sort(),
      ["V4", "V5"],
    )
  })

  test("잠금 대기 시간이 끝나면 LOCK-TIMEOUT 과 4 를 내고 기존 잠금을 남긴다", async () => {
    const lock = stateFile("migration-reservations.lock")
    write(lock, String(process.pid))
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"], { env: { RESERVE_LOCK_WAIT_MS: "0" } })
    assert.equal(done.status, 4, done.stdout + done.stderr)
    assert.equal(done.stdout, `LOCK-TIMEOUT ${lock}. 다음: 다른 예약이 끝난 뒤 같은 명령을 다시 실행한다\n`)
    assert.equal(readFileSync(lock, "utf8"), String(process.pid), "남의 잠금을 지웠다")
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })

  test("다시 줄 예약의 번호가 base 최고 이하가 되면 새 번호와 renewed 다", async () => {
    const args = ["--module", "api", "--name", "add index", "--branch", "feat-a"]
    assert.equal(ok(await reserve(args)), "RESERVED api V4 db/api/V4__add_index.sql\n")
    // 다른 PC 에서 같은 번호가 머지됐다
    write(join(repo, "db", "api", "V4__elsewhere.sql"), "select 4;\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "V4"])
    git(["push", "-q", "origin", "main"])
    assert.equal(ok(await reserve(args)), "RESERVED api V5 db/api/V5__add_index.sql renewed\n")
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [["feat-a", "V5"]],
    )
  })

  test("migrations.out_of_order 면 SQL 과 Java 예약은 base 최고보다 낮아도 다시 주고, 같은 번호가 있으면 새로 정한다. ADR 은 그대로다", async () => {
    const config = { migrations: { dirs: { api: "db/api" }, watch: { api: ["src/java"] }, out_of_order: true }, adr: { dirs: { root: "docs/adr" } } }
    write(join(repo, ".orch", "config.json"), JSON.stringify(config))
    const sql = ["--module", "api", "--name", "add index", "--branch", "feat-a"]
    const java = ["--module", "api", "--name", "Backfill", "--kind", "java", "--branch", "feat-a"]
    const adr = ["--module", "root", "--name", "choose", "--kind", "adr", "--branch", "feat-a"]
    const land = (...files: string[]) => {
      for (const file of files) write(join(repo, file), "x\n")
      git(["add", "."])
      git(["commit", "-q", "-m", "base"])
      git(["push", "-q", "origin", "main"])
    }
    land("docs/adr/001-a.md")
    assert.equal(ok(await reserve(sql)), "RESERVED api V4 db/api/V4__add_index.sql\n")
    assert.equal(ok(await reserve(java)), "RESERVED api V5 src/java/V5__Backfill.java\n")
    assert.equal(ok(await reserve(adr)), "RESERVED root ADR-002 docs/adr/002-choose.md\n")
    land("db/api/V9__later.sql", "docs/adr/009-later.md")
    assert.equal(ok(await reserve(sql)), "RESERVED api V4 db/api/V4__add_index.sql reused\n")
    assert.equal(ok(await reserve(java)), "RESERVED api V5 src/java/V5__Backfill.java reused\n")
    assert.equal(ok(await reserve(adr)), "RESERVED root ADR-010 docs/adr/010-choose.md renewed\n")
    land("db/api/V5__taken.sql")
    assert.equal(ok(await reserve(java)), "RESERVED api V10 src/java/V10__Backfill.java renewed\n")
  })
})

describe("정리", () => {
  test("예약 뒤에 머지된 PR 이 있으면 원격 브랜치가 남아도 다음 호출이 PRUNED 로 지우고 그 번호를 다시 쓴다", async () => {
    git(["push", "-q", "origin", "main:refs/heads/feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    github({ open: [openPr(7, "feat-b", "db/api/V3__b.sql")], heads: { "feat-old": prs({ state: "MERGED", mergedAt: LATER, closedAt: LATER }) } })
    const out = ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"]))
    assert.equal(out, "PRUNED api V4 feat-old\nRESERVED api V4 db/api/V4__add_index.sql\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-a"],
    )
  })

  test("예약 뒤에 머지된 PR 이 있으면 로컬 브랜치가 남아도 지운다", async () => {
    git(["branch", "feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    github({ open: [openPr(7, "feat-b", "db/api/V3__b.sql")], heads: { "feat-old": prs({ state: "MERGED", mergedAt: LATER, closedAt: LATER }) } })
    assert.equal(ok(await reserve(["--prune"])), "PRUNED api V4 feat-old\nPRUNE-DONE 1\n")
    assert.deepEqual(reservations(), [])
  })

  test("브랜치 없음으로 판정한 뒤 잠금을 기다리는 사이 로컬 브랜치가 생기면 남긴다", async () => {
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    let localChecks = 0
    const done = await reserve(["--prune"], {
      afterGit: (args) => {
        if (!args.includes("show-ref") || !args.includes("refs/heads/feat-old")) return
        assert.equal(existsSync(stateFile("migration-reservations.lock")), localChecks > 0)
        // 첫 조회 결과는 브랜치 없음이다. 다음 조회부터는 그 사이에 생긴 브랜치를 본다.
        if (++localChecks === 1) git(["branch", "feat-old"])
      },
    })
    assert.equal(localChecks, 2)
    assert.equal(ok(done), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("예약 뒤에 머지된 PR 이 있어도 같은 브랜치에 열린 PR 이 남았으면 예약을 남긴다", async () => {
    git(["branch", "feat-old"])
    seed([entry("feat-old", "V4", OLD)])
    github({ heads: { "feat-old": prs({ state: "MERGED", mergedAt: LATER, closedAt: LATER }, { state: "OPEN", mergedAt: null, closedAt: null }) } })
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("원격에 브랜치가 없어도 로컬 브랜치를 확인하지 못하면 예약을 남긴다", async () => {
    seed([entry("feat-old", "V4", OLD)])
    const done = await reserve(["--prune"], { answer: (verb) => (verb === "show-ref" ? { code: 128, stdout: "", stderr: "fatal: bad ref\n", timedOut: false } : null) })
    assert.equal(ok(done), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("브랜치 없음으로 판정했어도 잠금 안에서 로컬 브랜치를 확인하지 못하면 예약을 남긴다", async () => {
    seed([entry("feat-old", "V4", OLD)])
    let localChecks = 0
    const done = await reserve(["--prune"], {
      // 잠금 밖의 첫 조회는 메모리 git 이 브랜치 없음(1)으로 답하고, 잠금 안의 두 번째 조회만 실패한다
      answer: (verb) => (verb === "show-ref" && ++localChecks === 2 ? { code: 128, stdout: "", stderr: "fatal: bad ref\n", timedOut: false } : null),
    })
    assert.equal(localChecks, 2)
    assert.equal(ok(done), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("예약 뒤에 머지 없이 닫힌 PR 만 있고 로컬 브랜치가 있으면 남긴다", async () => {
    git(["branch", "feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    github({ heads: { "feat-old": prs({ state: "CLOSED", mergedAt: null, closedAt: LATER }) } })
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("예약 뒤에 머지 없이 닫힌 PR 은 세지 않고 원격 브랜치가 있으면 남긴다", async () => {
    git(["push", "-q", "origin", "main:refs/heads/feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    github({ heads: { "feat-old": prs({ state: "CLOSED", mergedAt: null, closedAt: LATER }) } })
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("예약 전에 머지된 옛 PR 만 있고 로컬 브랜치가 있으면 남긴다", async () => {
    git(["branch", "feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    github({ open: [openPr(7, "feat-b", "db/api/V3__b.sql")], heads: { "feat-old": prs({ state: "MERGED", mergedAt: OLD, closedAt: OLD }) } })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V5 db/api/V5__add_index.sql\n")
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [
        ["feat-old", "V4"],
        ["feat-a", "V5"],
      ],
    )
  })

  test("그 브랜치의 PR 조회가 실패하면 브랜치가 없어도 남긴다", async () => {
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    github({ open: [openPr(7, "feat-b", "db/api/V3__b.sql")], heads: { "feat-old": fails("HTTP 502\n") } })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V5 db/api/V5__add_index.sql\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old", "feat-a"],
    )
  })

  test("PR 이 없고 로컬 브랜치만 있으면 남긴다", async () => {
    git(["branch", "feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("PR 이 없고 원격과 로컬에 모두 없으면 PRUNED 다", async () => {
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    const out = ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"]))
    assert.equal(out, "PRUNED api V4 feat-old\nRESERVED api V4 db/api/V4__add_index.sql\n")
  })

  test("예약 뒤 유예 안이면 아직 만들지 않은 브랜치의 예약을 지우지 않고 같은 번호를 또 주지 않는다", async () => {
    // 코디네이터가 worker 를 띄우기 전에 --branch 로 아직 없는 브랜치의 번호를 받아 둔다
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-new"])), "RESERVED api V4 db/api/V4__add_index.sql\n")
    const out = ok(await reserve(["--module", "api", "--name", "add col", "--branch", "feat-a"]))
    assert.equal(out, "RESERVED api V5 db/api/V5__add_col.sql\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-new", "feat-a"],
    )
  })

  test("유예가 지난 뒤에도 브랜치가 없으면 지운다", async () => {
    seed([entry("feat-old", "V4", new Date(Date.now() - 60_000).toISOString())])
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.equal(ok(await reserve(["--prune"], { env: { RESERVE_GONE_GRACE_MS: "1000" } })), "PRUNED api V4 feat-old\nPRUNE-DONE 1\n")
    assert.deepEqual(reservations(), [])
  })

  test("유예를 주지 않으면 예약한 지 하루가 되기 전까지 브랜치가 없는 예약을 남긴다", async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
    seed([entry("feat-late", "V4", hoursAgo(25)), entry("feat-new", "V5", hoursAgo(23))])
    assert.equal(ok(await reserve(["--prune"])), "PRUNED api V4 feat-late\nPRUNE-DONE 1\n")
  })

  test("유예를 24h 처럼 숫자가 아닌 값으로 줘도 방금 한 예약을 지우지 않는다", async () => {
    seed([entry("feat-new", "V4", new Date(Date.now() - 60_000).toISOString())])
    assert.equal(ok(await reserve(["--prune"], { env: { RESERVE_GONE_GRACE_MS: "24h" } })), "PRUNE-DONE 0\n")
    assert.equal(reservations().length, 1)
  })

  test("이름 끝이 같은 다른 원격 브랜치가 있어도 사라진 브랜치의 예약을 지운다", async () => {
    git(["push", "-q", "origin", "main:refs/heads/team/feat-old"])
    seed([entry("feat-old", "V4", OLD)])
    assert.equal(ok(await reserve(["--prune"])), "PRUNED api V4 feat-old\nPRUNE-DONE 1\n")
  })

  test("한 브랜치의 머지나 삭제를 다른 브랜치의 예약에 적용하지 않는다", async () => {
    git(["push", "-q", "origin", "main:refs/heads/feat-remote"])
    seed([entry("feat-merged", "V4", OLD), entry("feat-gone", "V5", OLD), entry("feat-remote", "V6", OLD), entry("feat-gone-too", "V7", OLD)])
    github({ heads: { "feat-merged": prs({ state: "MERGED", mergedAt: LATER, closedAt: LATER }) } })
    assert.equal(ok(await reserve(["--prune"])), "PRUNED api V4 feat-merged\nPRUNED api V5 feat-gone\nPRUNED api V7 feat-gone-too\nPRUNE-DONE 3\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-remote"],
    )
  })

  test("같은 브랜치에 닫힌 PR 과 예약 전에 머지된 PR 이 섞여 있어도 예약 뒤에 머지된 PR 을 찾아 지운다", async () => {
    git(["branch", "feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    const rows = [
      { state: "CLOSED", mergedAt: null, closedAt: LATER },
      { state: "MERGED", mergedAt: LATER, closedAt: LATER },
      { state: "MERGED", mergedAt: OLD, closedAt: OLD },
    ]
    github({ heads: { "feat-old": prs(...rows) } })
    assert.equal(ok(await reserve(["--prune"])), "PRUNED api V4 feat-old\nPRUNE-DONE 1\n")
  })

  test("열린 PR 만이 아니라 머지된 PR 까지 조회해, 로컬 브랜치가 남은 머지된 예약을 지운다", async () => {
    git(["branch", "feat-old"])
    seed([entry("feat-old", "V4", OLD)])
    const merged = new MemoryGitHub({ prs: { 8: { ...openPr(8, "feat-old"), state: "MERGED", mergedAt: LATER, closedAt: LATER } } })
    assert.equal(ok(await reserve(["--prune"], { github: merged })), "PRUNED api V4 feat-old\nPRUNE-DONE 1\n")
  })

  test("머지된 것으로 판정한 뒤 같은 브랜치가 번호를 다시 받았으면 새 예약을 지우지 않는다", async () => {
    seed([entry("feat-old", "V4", OLD)])
    github({ heads: { "feat-old": prs({ state: "MERGED", mergedAt: "2026-10-27T00:00:00Z", closedAt: "2026-10-27T00:00:00Z" }) } })
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"], {
      afterGit: (args) => {
        if (args.includes("fetch")) seed([entry("feat-old", "V6", "2026-10-28T00:00:00Z")])
      },
    })
    assert.equal(ok(done), "RESERVED api V7 db/api/V7__add_index.sql\n")
    assert.deepEqual(
      reservations().map((r) => [r.branch, r.label]),
      [
        ["feat-old", "V6"],
        ["feat-a", "V7"],
      ],
    )
  })

  test("있던 예약을 다시 줄 때도 PRUNED 로 알린 예약은 파일에서 뺀다", async () => {
    seed([entry("feat-gone", "V4", OLD), { ...entry("feat-a", "V5", OLD), name: "add_index", path: "db/api/V5__add_index.sql" }])
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "PRUNED api V4 feat-gone\nRESERVED api V5 db/api/V5__add_index.sql reused\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-a"],
    )
  })

  test("원격에만 브랜치가 있으면 남긴다", async () => {
    git(["push", "-q", "origin", "main:refs/heads/feat-old"])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("PR 이 없고 ls-remote 가 실패하면 남긴다", async () => {
    git(["remote", "set-url", "origin", join(tmp, "missing.git")])
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z")])
    assert.equal(ok(await reserve(["--prune"])), "PRUNE-DONE 0\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-old"],
    )
  })

  test("--prune 은 지운 것을 파일에 쓰고 PRUNE-DONE 1 과 0 이다", async () => {
    seed([entry("feat-old", "V4", "2026-10-27T00:00:00Z"), entry("feat-a", "V5", "2026-10-27T00:00:00Z")])
    assert.equal(ok(await reserve(["--prune"])), "PRUNED api V4 feat-old\nPRUNE-DONE 1\n")
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-a"],
    )
  })

  test("--prune 은 지울 항목이 없어도 형식이 틀린 예약을 빼고 PRUNED-INVALID 를 낸다", async () => {
    const valid = entry("feat-a", "V5", "2026-10-27T00:00:00Z")
    seed([valid, { module: "api" }])
    const done = await reserve(["--prune"])
    assert.equal(ok(done), "PRUNED-INVALID 1\nPRUNE-DONE 0\n")
    assert.deepEqual(reservations(), [valid])
  })

  test("형식이 틀린 예약은 stderr 로 알리고 다음 쓰기에서 뺀다", async () => {
    seed([entry("feat-a", "V5", "2026-10-27T00:00:00Z"), { module: "api" }])
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-c"])
    assert.equal(ok(done), "RESERVED api V6 db/api/V6__add_index.sql\n")
    assert.match(done.stderr, /경고: 형식이 틀린 예약 1 개를 건너뛴다/)
    assert.deepEqual(
      reservations().map((r) => r.label),
      ["V5", "V6"],
    )
  })
})

describe("실패", () => {
  test("--name 이 한글뿐이면 사용법 오류 2 다", async () => {
    const done = await reserve(["--module", "api", "--name", "인덱스 추가", "--branch", "feat-a"])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.equal(done.stdout, "")
  })

  test("--kind java 의 이름이 Java 식별자가 아니면 사용법 오류 2 다", async () => {
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" }, watch: { api: ["src/main/java/db/migration"] } } }))
    const done = await reserve(["--module", "api", "--name", "group setting", "--kind", "java", "--branch", "feat-a"])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /Java 식별자/)
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })

  test("--kind java 인데 그 모듈의 watch 폴더가 없거나, --kind 가 틀리거나, sql 에 --dir 를 주면 사용법 오류 2 다", async () => {
    for (const extra of [
      ["--kind", "java"],
      ["--kind", "kotlin"],
      ["--dir", "db/api"],
    ]) {
      const done = await reserve(["--module", "api", "--name", "Backfill", "--branch", "feat-a", ...extra])
      assert.equal(done.status, 2, `${extra.join(" ")}: ${done.stdout}${done.stderr}`)
      assert.equal(done.stdout, "")
    }
  })

  test("설정에 없는 모듈은 사용법 오류 2 다", async () => {
    const done = await reserve(["--module", "web", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /모듈 web 이 없다/)
  })

  test("설정 파일이 틀리면 2 다", async () => {
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "" } } }))
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 2, done.stdout + done.stderr)
  })

  test("열린 PR 조회가 실패하면 LOOKUP-FAIL 과 1 이고 예약 파일이 바뀌지 않는다", async () => {
    ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"]))
    const before = readFileSync(stateFile("migration-reservations.json"), "utf8")
    github({ openRule: fails("HTTP 502\n") })
    const done = await reserve(["--module", "api", "--name", "other", "--branch", "feat-c"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), before)
  })

  test("열린 PR 조회가 GitHub 한도 초과면 다시 시도할 시각을 RATE-LIMITED 줄로 LOOKUP-FAIL 앞에 낸다", async () => {
    github({ openRule: fails("RATE-LIMITED 2026-12-14T02:30:49.000Z graphql: API rate limit already exceeded\n") })
    const done = await reserve(["--module", "api", "--name", "other", "--branch", "feat-c"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^RATE-LIMITED 2026-12-14T02:30:49\.000Z\nLOOKUP-FAIL /)
  })

  test("열린 PR 이 200 개면 잘렸을 수 있어 LOOKUP-FAIL 과 1 이다", async () => {
    const open = Array.from({ length: 200 }, (_, i) => openPr(100 + i, `feat-${i}`))
    github({ open })
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.equal(done.stdout, "LOOKUP-FAIL 열린 PR 이 200 개 이상이라 목록이 잘렸을 수 있다. 다음: gh 와 `git fetch origin` 이 되는지 확인하고 다시 실행한다\n")
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })

  test("시각형 base 다음은 1초 뒤이고 같은 예약 파일을 본 다음 예약은 그 시각을 넘긴다", async () => {
    write(join(repo, "db", "api", "V20261201234859__a.sql"), "select 1;\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "timestamp"])
    git(["push", "-q", "origin", "main"])
    github({ open: [] })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V20261201234900 db/api/V20261201234900__add_index.sql\n")
    assert.equal(ok(await reserve(["--module", "api", "--name", "other", "--branch", "feat-c"])), "RESERVED api V20261201234901 db/api/V20261201234901__other.sql\n")
  })

  test("열린 PR 파일이 100개면 다시 읽어 그 뒤의 마이그레이션 번호를 피한다", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    const rest = [...filler.map((filename) => ({ filename, status: "added" })), { filename: "db/api/V9__hidden.sql", status: "added" }]
    github({
      open: [openPr(7, "feat-b", ...filler)],
      extra: { url: ACME, files: rest },
    })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V10 db/api/V10__add_index.sql\n")
    const apiCall = gh.calls().find((call) => call.startsWith("pulls.files "))
    assert.ok(apiCall)
    assert.match(apiCall, /"host":"github\.example"/)
  })

  test("잘린 파일 목록을 다시 읽지 못하면 LOOKUP-FAIL 과 1 이다", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    github({
      open: [openPr(7, "feat-b", ...filler)],
      extra: { url: ACME, filesFailure: { "pulls.files": [{ kind: "exit", code: 1, stderr: "HTTP 502\n" }] } },
    })
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.match(done.stdout, /HTTP 502/)
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })

  test("저장소 주소에서 호스트를 읽지 못하면 예약하지 않는다", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    github({
      open: [openPr(7, "feat-b", ...filler)],
      extra: { url: "not-a-url" },
    })
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.match(done.stdout, /저장소 주소/)
    assert.equal(
      gh.calls().some((call) => call.startsWith("pulls.files ")),
      false,
    )
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })

  test("열린 PR 파일이 99개면 파일 목록을 다시 읽지 않는다", async () => {
    const filler = Array.from({ length: 99 }, (_, i) => `notes/${i}.md`)
    github({ open: [openPr(7, "feat-b", ...filler)] })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V3 db/api/V3__add_index.sql\n")
    assert.equal(
      gh.calls().some((call) => call.startsWith("pulls.files ") || call.startsWith("repos.info ")),
      false,
    )
  })

  test("열린 PR 파일이 3000개에서 잘리면 git diff 의 마이그레이션 번호를 피한다", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    useDiffGit({ stdout: cappedDiff(GITHUB_PR_FILES_MAX, "A\tdb/api/V9__hidden.sql") })
    github({
      open: [openPr(7, "feat-b", ...filler)],
      extra: { url: ACME, files: cappedRest(GITHUB_PR_FILES_MAX), view: REF_VIEW },
    })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V10 db/api/V10__add_index.sql\n")
  })

  test("3000개에서 git diff 를 구하지 못하면 예약하지 않는다", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => `notes/${i}.md`)
    useDiffGit({ code: 1 })
    github({
      open: [openPr(7, "feat-b", ...filler)],
      extra: { url: ACME, files: cappedRest(GITHUB_PR_FILES_MAX), view: REF_VIEW },
    })
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL /)
    assert.match(done.stdout, /3000개에서 잘려/)
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })

  test("열린 PR 이 199 개면 예약한다", async () => {
    const open = Array.from({ length: 199 }, (_, i) => openPr(100 + i, `feat-${i}`))
    github({ open })
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V3 db/api/V3__add_index.sql\n")
  })

  test("잡지 않은 예외도 LOOKUP-FAIL 한 줄과 1 이다", async () => {
    // 잠금 자리에 폴더가 있으면 잠금 내용을 읽다 EISDIR 로 던진다
    mkdirSync(stateFile("migration-reservations.lock"), { recursive: true })
    const done = await reserve(["--prune"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL [^\n]*EISDIR[^\n]*\n$/)
  })

  test("예약 파일이 JSON 이 아니면 LOOKUP-FAIL 과 1 이다", async () => {
    write(stateFile("migration-reservations.json"), "{")
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL 예약 파일을 읽지 못했다/)
    assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), "{")
  })

  test("잠금 안에서 예약 파일을 읽지 못하면 남은 예약을 빈 목록으로 덮어쓰지 않고 LOOKUP-FAIL 과 1 이다", async () => {
    const file = stateFile("migration-reservations.json")
    seed([entry("feat-c", "V4", OLD)])
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"], {
      afterGit: (args) => {
        if (args.includes("fetch")) writeFileSync(file, "{")
      },
    })
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL 예약 파일을 읽지 못했다/)
    assert.equal(readFileSync(file, "utf8"), "{")
  })

  test("예약 파일에 쓰지 못하면 번호를 줬다고 하지 않고 LOOKUP-FAIL 과 1 이다", async () => {
    // 쓰기에 쓰는 임시 파일 자리에 폴더가 있어 쓰지 못한다
    mkdirSync(stateFile(`migration-reservations.json.${process.pid}.tmp`), { recursive: true })
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL 예약 파일에 쓰지 못했다[^\n]*\n$/)
    assert.equal(existsSync(stateFile("migration-reservations.lock")), false, "잠금이 남았다")
  })

  test("잠금 대기 시간을 10s 처럼 숫자가 아닌 값으로 줘도 끝없이 기다리지 않고 LOCK-TIMEOUT 을 낸다", async (t) => {
    write(stateFile("migration-reservations.lock"), String(process.pid))
    const now = Date.now
    // 잠금을 기다리기 시작한 뒤로는 시각을 읽을 때마다 20초씩 흐른다. 끝나지 않으면 예외로 멈춘다
    let reads = -1
    t.mock.method(Date, "now", () => {
      if (reads >= 0 && ++reads > 10) throw new Error("잠금을 끝없이 기다린다")
      return now() + Math.max(reads, 0) * 20_000
    })
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"], {
      env: { RESERVE_LOCK_WAIT_MS: "10s" },
      afterGit: (args) => {
        if (args.includes("ls-tree")) reads = 0
      },
    })
    assert.equal(done.status, 4, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOCK-TIMEOUT /)
  })

  test("--base 에 origin/ 을 붙여 줘도 브랜치 이름으로 받는다", async () => {
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a", "--base", "origin/main"])), "RESERVED api V4 db/api/V4__add_index.sql\n")
  })

  test("받은 기준 브랜치의 파일 목록을 읽지 못하면 LOOKUP-FAIL 과 1 이고 예약하지 않는다", async () => {
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"], {
      answer: (verb) => (verb === "ls-tree" ? { code: 128, stdout: "", stderr: "fatal: bad object\n", timedOut: false } : null),
    })
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL origin\/main 의 db\/api 를 읽지 못했다/)
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })

  test("브랜치를 모르거나 우회 이유가 비었거나 저장소가 아니거나 --again 의 옛 번호가 비었거나 --prune 에 다른 옵션을 주면 예약 파일을 바꾸지 않고 2 다", async () => {
    seed([entry("feat-old", "V4", OLD)])
    const before = readFileSync(stateFile("migration-reservations.json"), "utf8")
    for (const [args, reason] of [
      [["--module", "api", "--name", "add index"], /현재 브랜치도 읽지 못했다/],
      [["--module", "api", "--name", "add index", "--branch", "feat-a", "--not-main", ""], /NOT-MAIN-REASON/],
      [["--prune", "--again"], /--prune 은 --repo 와만/],
      [["--prune", "--rename"], /--prune 은 --repo 와만/],
      ...["--module", "--name", "--kind", "--dir", "--branch", "--base"].map((option) => [["--prune", option, "api"], /--prune 은 --repo 와만/]),
      [["--module", "api", "--name", "old", "--branch", "feat-old", "--again", ""], /옛 번호가 비었다/],
      // 뒤에 준 --repo 가 이긴다
      [["--prune", "--repo", join(tmp, "missing")], /reserve-migration: .*missing/],
    ] as [string[], RegExp][]) {
      const done = await reserve(args)
      assert.equal(done.status, 2, `${args.join(" ")}\n${done.stdout}${done.stderr}`)
      assert.match(done.stderr, reason)
      assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), before)
    }
  })

  test("base 를 받지 못하면 LOOKUP-FAIL 과 1 이다", async () => {
    const done = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a", "--base", "nope"])
    assert.equal(done.status, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^LOOKUP-FAIL origin nope 를 받지 못했다/)
    assert.equal(existsSync(stateFile("migration-reservations.json")), false)
  })
})

// main 에 docs/adr/017-a.md, docs/adr/INDEX.md, modules/api/docs/adr/003-b.md 를 더하고 adr.dirs 를 둔다.
// 열린 PR 은 feat-b 가 docs/adr/018-x.md 와 db/api/V3__b.sql 을 더한 것이다
describe("ADR 예약", () => {
  function adrReservations(): Json[] {
    return (JSON.parse(readFileSync(stateFile("adr-reservations.json"), "utf8")) as { reservations: Json[] }).reservations
  }

  function adrEntry(branch: string, label: string, at: string): Json {
    return { module: "root", version: [Number(label.slice(4))], label, branch, name: "old", path: `docs/adr/${label.slice(4)}-old.md`, at }
  }

  beforeEach(() => {
    write(join(repo, "docs", "adr", "017-a.md"), "# a\n")
    write(join(repo, "docs", "adr", "INDEX.md"), "# 목록\n")
    write(join(repo, "modules", "api", "docs", "adr", "003-b.md"), "# b\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "adr"])
    git(["push", "-q", "origin", "main"])
    write(
      join(repo, ".orch", "config.json"),
      JSON.stringify({
        migrations: { dirs: { api: "db/api" } },
        adr: { dirs: { root: "docs/adr", api: "modules/api/docs/adr/", empty: "empty/docs/adr" } },
      }),
    )
    github({ open: [openPr(7, "feat-b", "docs/adr/018-x.md", "db/api/V3__b.sql")] })
  })

  test("그 폴더의 base 최고와 열린 PR 을 넘는 번호를 ADR 예약 파일에만 둔다", async () => {
    const args = ["--kind", "adr", "--module", "root", "--name", "Reserve ADR number", "--branch", "feat-a"]
    assert.equal(ok(await reserve(args)), "RESERVED root ADR-019 docs/adr/019-reserve-adr-number.md\n")
    assert.equal(ok(await reserve(args)), "RESERVED root ADR-019 docs/adr/019-reserve-adr-number.md reused\n")
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "root", "--name", "other", "--branch", "feat-c"])), "RESERVED root ADR-020 docs/adr/020-other.md\n")
    assert.deepEqual(
      adrReservations().map((r) => [r.branch, r.label, r.name]),
      [
        ["feat-a", "ADR-019", "reserve-adr-number"],
        ["feat-c", "ADR-020", "other"],
      ],
    )
    assert.equal(existsSync(stateFile("migration-reservations.json")), false, "ADR 예약이 마이그레이션 예약 파일에 들어갔다")
  })

  test("폴더마다 번호가 따로다", async () => {
    ok(await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a"]))
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "api", "--name", "b", "--branch", "feat-a"])), "RESERVED api ADR-004 modules/api/docs/adr/004-b.md\n")
  })

  test("기준 브랜치와 열린 PR 에서 접두사를 읽고 재예약 시 파일과 본문 번호를 바꾼다", async () => {
    write(join(repo, "docs/adr/ADR-B29-base.md"), "# ADR-B29\n")
    git(["add", "docs/adr"])
    git(["commit", "-q", "-m", "prefixed adr"])
    git(["push", "-q", "origin", "main"])
    checkoutAtHead("feat-a")
    github({ open: [openPr(7, "feat-b", "docs/adr/ADR-B30-other.md")] })

    const args = ["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a"]
    const oldPath = "docs/adr/ADR-B31-a.md"
    const newPath = "docs/adr/ADR-B33-a.md"
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED root ADR-B31 ${oldPath}\n`)
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED root ADR-B31 ${oldPath} reused\n`)
    write(join(repo, oldPath), "# ADR-B31\n\nADR-B31-a.md, ADR-B310, ADR-B29, ADR\n")
    github({ open: [openPr(7, "feat-b", "docs/adr/ADR-B32-other.md"), openPr(8, "feat-a", oldPath)] })

    assert.equal(ok(await reserve([...args, "--again", "--rename"], { cwd: repo })), `RESERVED root ADR-B33 ${newPath} new ADR-B31\nRENAMED ${oldPath} ${newPath}\n`)
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "# ADR-B33\n\nADR-B33-a.md, ADR-B310, ADR-B29, ADR\n")
    assert.deepEqual(
      adrReservations().map(({ version, label, path }) => [version, label, path]),
      [[[33], "ADR-B33", newPath]],
    )
  })

  test("빈 ADR 폴더는 001 부터 예약한다", async () => {
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "empty", "--name", "a", "--branch", "feat-a"])), "RESERVED empty ADR-001 empty/docs/adr/001-a.md\n")
  })

  test("마이그레이션 예약과 ADR 예약은 서로의 번호를 세지 않는다", async () => {
    seed([entry("feat-c", "V20", "2026-10-27T00:00:00Z")])
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "api", "--name", "b", "--branch", "feat-a"])), "RESERVED api ADR-004 modules/api/docs/adr/004-b.md\n")
    assert.equal(ok(await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a"])), "RESERVED api V21 db/api/V21__add_index.sql\n")
    assert.deepEqual(
      reservations().map((r) => r.label),
      ["V20", "V21"],
    )
    assert.deepEqual(
      adrReservations().map((r) => r.label),
      ["ADR-004"],
    )
  })

  test("ADR 예약은 마이그레이션 예약 파일이 깨져도 받는다", async () => {
    write(stateFile("migration-reservations.json"), "{")
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a"])), "RESERVED root ADR-019 docs/adr/019-a.md\n")
  })

  test("ADR 예약도 브랜치가 사라지면 다음 ADR 예약이 지운다", async () => {
    write(stateFile("adr-reservations.json"), JSON.stringify({ reservations: [adrEntry("feat-old", "ADR-019", OLD)] }))
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a"])), "PRUNED root ADR-019 feat-old\nRESERVED root ADR-019 docs/adr/019-a.md\n")
  })

  test("--prune 은 두 예약 파일을 모두 정리하고 수를 합친다", async () => {
    seed([entry("feat-old", "V4", OLD), entry("feat-a", "V5", OLD)])
    write(stateFile("adr-reservations.json"), JSON.stringify({ reservations: [adrEntry("feat-old", "ADR-019", OLD), { module: "root" }] }))
    const done = await reserve(["--prune"])
    assert.equal(ok(done), "PRUNED api V4 feat-old\nPRUNED root ADR-019 feat-old\nPRUNED-INVALID 1\nPRUNE-DONE 2\n")
    assert.match(done.stderr, /경고: 형식이 틀린 ADR 예약 1 개를 건너뛴다/)
    assert.deepEqual(
      reservations().map((r) => r.branch),
      ["feat-a"],
    )
    assert.deepEqual(adrReservations(), [])
  })

  test("ADR 예약에 --dir 을 주거나 설정에 adr 절이 없으면 사용법 오류 2 다", async () => {
    const dir = await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a", "--dir", "docs/adr"])
    assert.equal(dir.status, 2, dir.stdout + dir.stderr)
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" } } }))
    const none = await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a"])
    assert.equal(none.status, 2, none.stdout + none.stderr)
    assert.match(none.stderr, /adr\.dirs 가 비었다/)
    assert.equal(existsSync(stateFile("adr-reservations.json")), false)
  })

  test("--again --rename 으로 ADR 설명만 바꾸면 번호를 유지하고 파일 이름만 바꾼다", async () => {
    checkoutAtHead("feat-a")
    const args = ["--kind", "adr", "--module", "root", "--name", "old title", "--branch", "feat-a"]
    const oldPath = "docs/adr/019-old-title.md"
    const newPath = "docs/adr/019-new-title.md"
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED root ADR-019 ${oldPath}\n`)
    write(join(repo, oldPath), "# ADR-019 old\n")
    assert.equal(
      ok(await reserve(["--kind", "adr", "--module", "root", "--name", "new title", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })),
      `RESERVED root ADR-019 ${newPath} same\nRENAMED ${oldPath} ${newPath}\n`,
    )
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "# ADR-019 old\n")
    assert.deepEqual(
      adrReservations().map((r) => [r.label, r.name, r.path]),
      [["ADR-019", "new-title", newPath]],
    )
  })

  function commitDated(): void {
    write(join(repo, "docs/adr/ADR-20261208-cache-key.md"), "# a\n")
    write(join(repo, "docs/adr/ADR-20261209-other.md"), "# b\n")
    git(["add", "docs/adr"])
    git(["commit", "-q", "-m", "dated adr"])
    git(["push", "-q", "origin", "main"])
  }

  test("날짜 꼴은 --date 의 결정한 날을 유지하고 같은 설명은 거부한다", async () => {
    commitDated()
    const first = await reserve(["--kind", "adr", "--module", "root", "--name", "new decision", "--branch", "feat-a", "--date", "2026-12-08"])
    assert.equal(ok(first), "RESERVED root ADR-20261208 docs/adr/ADR-20261208-new-decision.md\n")
    const second = await reserve(["--kind", "adr", "--module", "root", "--name", "another one", "--branch", "feat-c", "--date", "2026-12-08"])
    assert.equal(ok(second), "RESERVED root ADR-20261208 docs/adr/ADR-20261208-another-one.md\n")
    const clash = await reserve(["--kind", "adr", "--module", "root", "--name", "cache key", "--branch", "feat-d", "--date", "2026-12-08"])
    assert.equal(clash.status, 2, clash.stdout + clash.stderr)
    assert.match(clash.stderr, /ADR-20261208 \/ cache-key/)
    assert.equal(clash.stdout, "")
    assert.deepEqual(
      adrReservations().map((r) => r.name),
      ["new-decision", "another-one"],
    )
    assert.equal(
      ok(await reserve(["--kind", "adr", "--module", "root", "--name", "after reject", "--branch", "feat-e", "--date", "2026-12-08"])),
      "RESERVED root ADR-20261208 docs/adr/ADR-20261208-after-reject.md\n",
    )
  })

  test("날짜 꼴에서 결정한 날을 생략하면 두 설명이 같은 로컬 날짜다", async () => {
    write(join(repo, "docs/adr/ADR-20261201-old.md"), "# old\n")
    git(["add", "docs/adr"])
    git(["commit", "-q", "-m", "old dated adr"])
    git(["push", "-q", "origin", "main"])
    const label = `ADR-${localDateDigits(new Date().toISOString())}`
    const alpha = ok(await reserve(["--kind", "adr", "--module", "root", "--name", "alpha", "--branch", "feat-a"]))
    const beta = ok(await reserve(["--kind", "adr", "--module", "root", "--name", "beta", "--branch", "feat-c"]))
    assert.equal(alpha, `RESERVED root ${label} docs/adr/${label}-alpha.md\n`)
    assert.equal(beta, `RESERVED root ${label} docs/adr/${label}-beta.md\n`)
  })

  test("번호 꼴 폴더에 --date 를 주면 사용법 오류 2 다", async () => {
    const done = await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a", "--date", "2026-12-08"])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /번호로 이름을 짓는다/)
    assert.equal(existsSync(stateFile("adr-reservations.json")), false)
    const empty = await reserve(["--kind", "adr", "--module", "empty", "--name", "a", "--branch", "feat-a", "--date", "2026-12-08"])
    assert.equal(empty.status, 2, empty.stdout + empty.stderr)
    assert.match(empty.stderr, /번호로 이름을 짓는다/)
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "api", "--name", "b", "--branch", "feat-a"])), "RESERVED api ADR-004 modules/api/docs/adr/004-b.md\n")
    const api = await reserve(["--kind", "adr", "--module", "api", "--name", "c", "--branch", "feat-c", "--date", "2026-12-08"])
    assert.equal(api.status, 2, api.stdout + api.stderr)
    assert.match(api.stderr, /번호로 이름을 짓는다/)
  })

  test("--date 는 adr 이 아니거나 없는 날이면 사용법 오류 2 다", async () => {
    const sql = await reserve(["--module", "api", "--name", "add index", "--branch", "feat-a", "--date", "2026-12-08"])
    assert.equal(sql.status, 2, sql.stdout + sql.stderr)
    assert.match(sql.stderr, /--date 는 --kind adr/)
    for (const value of ["2026/12/08", "20261208", "2026-02-29", "2026-13-01", "2026-00-10"]) {
      const done = await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a", "--date", value])
      assert.equal(done.status, 2, `${value}\n${done.stderr}`)
      assert.match(done.stderr, value === "2026-02-29" || value === "2026-13-01" || value === "2026-00-10" ? /없는 날/ : /YYYY-MM-DD/)
    }
    const leap = await reserve(["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a", "--date", "2024-02-29"])
    assert.equal(leap.status, 2, leap.stdout + leap.stderr)
    assert.match(leap.stderr, /번호로 이름을 짓는다/)
    const prune = await reserve(["--prune", "--date", "2026-12-08"])
    assert.equal(prune.status, 2, prune.stdout + prune.stderr)
    assert.match(prune.stderr, /--prune 은 --repo 와만/)
  })

  test("날짜 꼴 예약을 다시 부르면 저장된 날짜를 유지한다", async () => {
    commitDated()
    const args = ["--kind", "adr", "--module", "root", "--name", "new decision", "--branch", "feat-a", "--date", "2026-12-08"]
    assert.equal(ok(await reserve(args)), "RESERVED root ADR-20261208 docs/adr/ADR-20261208-new-decision.md\n")
    assert.equal(ok(await reserve(["--kind", "adr", "--module", "root", "--name", "new decision", "--branch", "feat-a"])), "RESERVED root ADR-20261208 docs/adr/ADR-20261208-new-decision.md reused\n")
  })

  test("날짜 꼴에서 설명만 바꾼 --again 은 날짜를 유지한다", async () => {
    commitDated()
    checkoutAtHead("feat-a")
    const oldPath = "docs/adr/ADR-20261208-old-title.md"
    const newPath = "docs/adr/ADR-20261208-new-title.md"
    assert.equal(
      ok(await reserve(["--kind", "adr", "--module", "root", "--name", "old title", "--branch", "feat-a", "--date", "2026-12-08"], { cwd: repo })),
      `RESERVED root ADR-20261208 ${oldPath}\n`,
    )
    write(join(repo, oldPath), "# ADR-20261208 old\n")
    assert.equal(
      ok(await reserve(["--kind", "adr", "--module", "root", "--name", "new title", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })),
      `RESERVED root ADR-20261208 ${newPath} same\nRENAMED ${oldPath} ${newPath}\n`,
    )
    assert.equal(existsSync(join(repo, oldPath)), false)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "# ADR-20261208 old\n")
  })

  test("날짜 꼴에서 그 날의 설명으로 --again 하면 예약을 밀지 않는다", async () => {
    commitDated()
    assert.equal(
      ok(await reserve(["--kind", "adr", "--module", "root", "--name", "old title", "--branch", "feat-a", "--date", "2026-12-08"])),
      "RESERVED root ADR-20261208 docs/adr/ADR-20261208-old-title.md\n",
    )
    const done = await reserve(["--kind", "adr", "--module", "root", "--name", "cache key", "--branch", "feat-a", "--again"])
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /cache-key/)
    assert.deepEqual(
      adrReservations().map((r) => [r.label, r.name]),
      [["ADR-20261208", "old-title"]],
    )
  })

  test("열린 PR 의 같은 날 다른 설명은 받고 같은 설명은 거부한다", async () => {
    commitDated()
    github({ open: [openPr(7, "feat-b", "docs/adr/ADR-20261208-from-pr.md")] })
    assert.equal(
      ok(await reserve(["--kind", "adr", "--module", "root", "--name", "another", "--branch", "feat-a", "--date", "2026-12-08"])),
      "RESERVED root ADR-20261208 docs/adr/ADR-20261208-another.md\n",
    )
    const clash = await reserve(["--kind", "adr", "--module", "root", "--name", "from pr", "--branch", "feat-c", "--date", "2026-12-08"])
    assert.equal(clash.status, 2, clash.stdout + clash.stderr)
    assert.match(clash.stderr, /from-pr/)
  })

  test("ADR 예약이 여럿이면 옛 번호 없는 --again 은 새 번호를 잡지 않고 2 로 후보를 보인다", async () => {
    checkoutAtHead("feat-a")
    ok(await reserve(["--kind", "adr", "--module", "root", "--name", "old title", "--branch", "feat-a"], { cwd: repo }))
    ok(await reserve(["--kind", "adr", "--module", "root", "--name", "other", "--branch", "feat-a"], { cwd: repo }))
    const before = adrReservations()
    const done = await reserve(["--kind", "adr", "--module", "root", "--name", "new title", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /--again <옛 번호> 로 고른다\. 후보: ADR-019 docs\/adr\/019-old-title\.md, ADR-020 docs\/adr\/020-other\.md/)
    assert.deepEqual(adrReservations(), before)
  })

  test("예약이 여럿이어도 --again <옛 번호> --rename 은 그 예약만 바꾸고 파일 이름을 고친다", async () => {
    github()
    checkoutAtHead("feat-a")
    assert.equal(ok(await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a"], { cwd: repo })), "RESERVED api V3 db/api/V3__add_index.sql\n")
    assert.equal(ok(await reserve(["--module", "api", "--name", "other", "--branch", "feat-a"], { cwd: repo })), "RESERVED api V4 db/api/V4__other.sql\n")
    write(join(repo, "db", "api", "V3__add_index.sql"), "create index i on t(c);\n")
    const done = await reserve(["--module", "api", "--name", "add_unique_index", "--branch", "feat-a", "--again", "V3", "--rename"], { cwd: repo })
    assert.equal(ok(done), "RESERVED api V3 db/api/V3__add_unique_index.sql same\nRENAMED db/api/V3__add_index.sql db/api/V3__add_unique_index.sql\n")
    assert.deepEqual(
      reservations()
        .map((r) => `${r.label} ${r.name}`)
        .sort(),
      ["V3 add_unique_index", "V4 other"],
    )
    // 없는 번호는 2 이고 예약을 바꾸지 않는다
    const missing = await reserve(["--module", "api", "--name", "x", "--branch", "feat-a", "--again=V9"], { cwd: repo })
    assert.equal(missing.status, 2, missing.stdout + missing.stderr)
    assert.match(missing.stderr, /V9 이 없다\. 후보: V3 db\/api\/V3__add_unique_index\.sql, V4 db\/api\/V4__other\.sql/)
    assert.equal(reservations().length, 2)
  })

  test("--again --rename 은 이 브랜치가 만든 옛 예약 파일만 새 번호 이름으로 바꾼다", async () => {
    github()
    checkoutAtHead("feat-a")
    const args = ["--module", "api", "--name", "add_index", "--branch", "feat-a"]
    assert.equal(ok(await reserve(args, { cwd: repo })), "RESERVED api V3 db/api/V3__add_index.sql\n")
    write(join(repo, "db", "api", "V3__add_index.sql"), "create index i on t(c);\n")
    assert.equal(ok(await reserve(["--module", "api", "--name", "other", "--branch", "feat-c"], { cwd: repo })), "RESERVED api V4 db/api/V4__other.sql\n")
    const done = await reserve([...args, "--again", "--rename"], { cwd: repo })
    assert.equal(ok(done), "RESERVED api V5 db/api/V5__add_index.sql new V3\nRENAMED db/api/V3__add_index.sql db/api/V5__add_index.sql\n")
    assert.equal(existsSync(join(repo, "db", "api", "V3__add_index.sql")), false)
    assert.equal(readFileSync(join(repo, "db", "api", "V5__add_index.sql"), "utf8"), "create index i on t(c);\n")
    assert.equal(porcelain(["db/api/V3__add_index.sql", "db/api/V5__add_index.sql"], repo), "?? db/api/V5__add_index.sql\n")
    // 같은 번호를 다시 받으면 바꿀 것이 없다
    assert.match(ok(await reserve([...args, "--again", "--rename"], { cwd: repo })), /^RESERVED api V5 db\/api\/V5__add_index\.sql same\nRENAME-NONE /)
    const bad = await reserve([...args, "--rename"], { cwd: repo })
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /--rename 은 --again 과 함께/)
  })

  test("--again --rename 은 추적 중인 파일을 git mv 로 스테이징한다", async () => {
    github()
    checkoutAtHead("feat-a")
    const args = ["--module", "api", "--name", "add_index", "--branch", "feat-a"]
    const oldPath = "db/api/V3__add_index.sql"
    const newPath = "db/api/V5__add_index.sql"
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED api V3 ${oldPath}\n`)
    write(join(repo, oldPath), "create index i on t(c);\n")
    git(["add", oldPath])
    git(["commit", "-q", "-m", "migration"])
    assert.equal(ok(await reserve(["--module", "api", "--name", "other", "--branch", "feat-c"], { cwd: repo })), "RESERVED api V4 db/api/V4__other.sql\n")
    assert.equal(ok(await reserve([...args, "--again", "--rename"], { cwd: repo })), `RESERVED api V5 ${newPath} new V3\nRENAMED ${oldPath} ${newPath}\n`)
    assert.equal(git(["ls-files", "--", oldPath, newPath]), `${newPath}\n`)
    assert.equal(git(["show", `:${newPath}`]), "create index i on t(c);\n")
  })

  test("--kind java 의 번호를 바꾼 --again --rename 은 옛 번호를 이름에 가진 리소스 폴더도 옮기고 파일 안에 남은 옛 번호를 경고한다", async () => {
    checkoutAtHead("feat-a")
    write(
      join(repo, ".orch", "config.json"),
      JSON.stringify({
        migrations: {
          dirs: { api: "db/api" },
          watch: { api: ["src/main/java/db/migration"] },
        },
      }),
    )
    github({ open: [openPr(7, "feat-b", "db/api/V20261206142822__b.sql")] })
    const args = ["--module", "api", "--name", "PaymentPlaybook", "--kind", "java", "--branch", "feat-a"]
    const oldPath = "src/main/java/db/migration/V20261206142823__PaymentPlaybook.java"
    const newPath = "src/main/java/db/migration/V20261206142824__PaymentPlaybook.java"
    const oldDir = "src/main/resources/playbooks/payment-20261206142823"
    const newDir = "src/main/resources/playbooks/payment-20261206142824"
    const unrelated = "src/main/resources/playbooks/payment-202612061428239/PLAYBOOK.md"
    const otherModule = "db/billing/V20261206142823__billing.sql"
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED api V20261206142823 ${oldPath}\n`)
    write(join(repo, oldPath), 'public class V20261206142823__PaymentPlaybook {\n  static final String SUFFIX = "-20261206142823";\n}\n')
    write(join(repo, oldDir, "PLAYBOOK.md"), "# playbook\n")
    write(join(repo, unrelated), "# other\n")
    write(join(repo, otherModule), "select 1;\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "java migration with resources"])
    // 다른 브랜치의 열린 PR 이 같은 번호를 써서 --again 이 새 번호를 받는다
    github({ open: [openPr(7, "feat-b", "db/api/V20261206142823__b.sql"), openPr(8, "feat-a", oldPath)] })

    const done = await reserve([...args, "--again", "--rename"], { cwd: repo })
    assert.equal(ok(done), `RESERVED api V20261206142824 ${newPath} new V20261206142823\nRENAMED ${oldPath} ${newPath}\nRENAMED ${oldDir} ${newDir}\n`)
    assert.equal(existsSync(join(repo, newDir, "PLAYBOOK.md")), true)
    assert.equal(existsSync(join(repo, oldDir)), false)
    assert.equal(existsSync(join(repo, unrelated)), true, "번호 뒤에 숫자가 더 붙은 경로는 같은 번호가 아니라 옮기지 않는다")
    assert.equal(existsSync(join(repo, otherModule)), true, "같은 번호를 쓰는 다른 모듈의 마이그레이션은 그 모듈의 예약이라 옮기지 않는다")
    assert.equal(git(["ls-files", "--", oldDir, newDir]), `${newDir}/PLAYBOOK.md\n`)
    assert.equal(git(["show", `:${newDir}/PLAYBOOK.md`]), "# playbook\n")
    assert.equal(readFileSync(join(repo, newPath), "utf8"), 'public class V20261206142824__PaymentPlaybook {\n  static final String SUFFIX = "-20261206142823";\n}\n')
    assert.match(done.stderr, /옛 번호 20261206142823 가 파일 안에 남았다/)
    assert.match(done.stderr, new RegExp(`^  ${newPath.replace(/\./g, "\\.")}:2$`, "m"))
  })

  test("--again --rename 은 추적 중인 ADR 의 본문 수정까지 인덱스에 둔다", async () => {
    write(join(repo, "docs/adr/ADR-B29-base.md"), "# ADR-B29\n")
    git(["add", "docs/adr"])
    git(["commit", "-q", "-m", "prefixed adr"])
    git(["push", "-q", "origin", "main"])
    checkoutAtHead("feat-a")
    github({ open: [openPr(7, "feat-b", "docs/adr/ADR-B30-other.md")] })

    const args = ["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a"]
    const oldPath = "docs/adr/ADR-B31-a.md"
    const newPath = "docs/adr/ADR-B33-a.md"
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED root ADR-B31 ${oldPath}\n`)
    write(join(repo, oldPath), "# ADR-B31\n")
    git(["add", oldPath])
    git(["commit", "-q", "-m", "adr file"])
    github({ open: [openPr(7, "feat-b", "docs/adr/ADR-B32-other.md"), openPr(8, "feat-a", oldPath)] })

    assert.equal(ok(await reserve([...args, "--again", "--rename"], { cwd: repo })), `RESERVED root ADR-B33 ${newPath} new ADR-B31\nRENAMED ${oldPath} ${newPath}\n`)
    assert.equal(git(["show", `:${newPath}`]), "# ADR-B33\n")
    assert.equal(git(["ls-files", "--", oldPath, newPath]), `${newPath}\n`)
    const status = porcelain([oldPath, newPath], repo)
    assert.doesNotMatch(status, /^\?\?/m)
    assert.doesNotMatch(status, /^ /m)
    assert.doesNotMatch(status, /^.M/m)
  })

  test("--again --rename 이 고친 본문을 인덱스에 올리지 못하면 경고해, 옛 이름이 든 채 커밋하지 않게 한다", async () => {
    checkoutAtHead("feat-a")
    const args = ["--kind", "adr", "--module", "root", "--name", "a", "--branch", "feat-a"]
    const oldPath = "docs/adr/019-a.md"
    const newPath = "docs/adr/020-a.md"
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED root ADR-019 ${oldPath}\n`)
    write(join(repo, oldPath), "# ADR-019\n")
    git(["add", oldPath])
    git(["commit", "-q", "-m", "adr file"])
    github({ open: [openPr(7, "feat-b", "docs/adr/019-x.md"), openPr(8, "feat-a", oldPath)] })
    const done = await reserve([...args, "--again", "--rename"], {
      cwd: repo,
      answer: (verb) => (verb === "add" ? { code: 128, stdout: "", stderr: "fatal: index.lock\n", timedOut: false } : null),
    })
    assert.equal(ok(done), `RESERVED root ADR-020 ${newPath} new ADR-019\nRENAMED ${oldPath} ${newPath}\n`)
    assert.match(done.stderr, /본문 수정은 올리지 못했다: fatal: index\.lock/)
  })

  test("날짜 여덟 자리 번호를 --rename 해도 옛 번호를 이름에 가진 파일을 함께 옮긴다", async () => {
    checkoutAtHead("feat-a")
    const [was, now] = ["20261206", "20261207"]
    const [oldPath, newPath] = [`db/api/V${was}__add_index.sql`, `db/api/V${now}__add_index.sql`]
    seed([{ ...entry("feat-a", `V${was}`, OLD), name: "add_index", path: oldPath }])
    write(join(repo, oldPath), "select 1;\n")
    write(join(repo, "notes", `seed-${was}.csv`), "1\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "migration"])
    github({ open: [openPr(7, "feat-b", `db/api/V${was}__b.sql`)] })
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(ok(done), `RESERVED api V${now} ${newPath} new V${was}\nRENAMED ${oldPath} ${newPath}\nRENAMED notes/seed-${was}.csv notes/seed-${now}.csv\n`)
  })

  test("--rename 은 기준 브랜치에 있는 파일, 다른 브랜치, 다른 저장소의 파일을 바꾸지 않는다", async () => {
    github()
    checkoutAtHead("feat-b")
    // 기준 브랜치(origin/main)에 이미 있는 V2__a.sql 을 이 브랜치의 옛 예약으로 심는다
    seed([{ module: "api", version: [2], label: "V2", branch: "feat-b", name: "a", path: "db/api/V2__a.sql", at: LATER }])
    const args = ["--module", "api", "--name", "a", "--branch", "feat-b", "--again", "--rename"]
    const merged = ok(await reserve(args, { cwd: repo }))
    assert.match(merged, /RENAME-NONE db\/api\/V2__a\.sql 는 origin\/main 에 이미 있어/)
    assert.equal(existsSync(join(repo, "db", "api", "V2__a.sql")), true)
    // 부른 브랜치가 예약 브랜치와 다르다
    git(["checkout", "-q", "main"])
    write(join(repo, "db", "api", "V9__a.sql"), "select 9;\n")
    seed([{ module: "api", version: [9], label: "V9", branch: "feat-b", name: "a", path: "db/api/V9__a.sql", at: LATER }])
    assert.match(ok(await reserve(args, { cwd: repo })), /RENAME-NONE 부른 디렉터리의 브랜치\(main\)/)
    assert.equal(existsSync(join(repo, "db", "api", "V9__a.sql")), true)
    // --repo 와 다른 저장소에서 부른다
    const other = join(tmp, "other")
    write(join(other, "db", "api", "V9__a.sql"), "select 9;\n")
    git(["init", "-q", "-b", "feat-b"], other)
    assert.match(ok(await reserve(args, { cwd: other })), /RENAME-NONE 부른 디렉터리가 --repo 와 다른 저장소다/)
    assert.equal(existsSync(join(other, "db", "api", "V9__a.sql")), true)
  })

  // feat-a 의 V3 예약을 V5 로 다시 정한다. V4 는 feat-c 의 예약이다
  const again = ["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"]
  const v3 = "db/api/V3__add_index.sql"
  const v5 = "db/api/V5__add_index.sql"
  function renameSetup(own = true): void {
    github()
    checkoutAtHead("feat-a")
    seed([...(own ? [{ ...entry("feat-a", "V3", OLD), name: "add_index", path: v3 }] : []), entry("feat-c", "V4", OLD)])
    write(join(repo, v3), "-- V3__add_index\n")
  }

  for (const { name, reason, own, prepare, cwd, answer } of [
    { name: "새 이름의 파일이 이미 있으면", reason: `새 이름의 파일이 이미 있다: ${v5}`, prepare: () => write(join(repo, v5), "select 5;\n") },
    { name: "옛 예약이 없으면", reason: "이 브랜치의 옛 예약이 없어", own: false },
    { name: "부른 디렉터리가 git 작업 트리가 아니면", reason: "부른 디렉터리가 git 작업 트리가 아니다", cwd: () => tmp },
    {
      name: "git mv 가 실패하면",
      reason: "git mv 가 실패했다: fatal: locked",
      prepare: () => git(["add", v3]),
      answer: (verb: string) => (verb === "mv" ? { code: 128, stdout: "", stderr: "fatal: locked\n", timedOut: false } : null),
    },
  ] as { name: string; reason: string; own?: boolean; prepare?: () => unknown; cwd?: () => string; answer?: (verb: string) => RunResult | null }[])
    test(`--again --rename 은 ${name} 옛 파일을 그대로 두고 RENAME-NONE 으로 이유를 낸다`, async () => {
      renameSetup(own)
      prepare?.()
      const taken = existsSync(join(repo, v5))
      const out = ok(await reserve(again, { cwd: cwd?.() ?? repo, answer }))
      assert.ok(out.startsWith(`RESERVED api V5 ${v5}${own === false ? "" : " new V3"}\nRENAME-NONE ${reason}`), out)
      assert.ok(!out.includes("RENAMED"), out)
      assert.equal(readFileSync(join(repo, v3), "utf8"), "-- V3__add_index\n")
      assert.equal(existsSync(join(repo, v5)), taken)
      if (taken) assert.equal(readFileSync(join(repo, v5), "utf8"), "select 5;\n")
    })

  test("--again --rename 은 옛 파일이 없으면 새 번호만 예약하고 RENAME-NONE 을 낸다", async () => {
    renameSetup()
    rmSync(join(repo, v3))
    assert.match(ok(await reserve(again, { cwd: repo })), new RegExp(`^RESERVED api V5 ${v5} new V3\nRENAME-NONE 옛 파일이 없다: ${v3}\\. `))
  })

  test("짧은 번호의 SQL 을 --rename 하면 SQL 본문과 같은 숫자가 든 상관없는 경로를 바꾸지 않는다", async () => {
    renameSetup()
    write(join(repo, "notes", "step-3.md"), "# 3\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "migration"])
    assert.equal(ok(await reserve(again, { cwd: repo })), `RESERVED api V5 ${v5} new V3\nRENAMED ${v3} ${v5}\n`)
    assert.equal(readFileSync(join(repo, v5), "utf8"), "-- V3__add_index\n")
    assert.equal(git(["ls-files", "--", "notes"]), "notes/step-3.md\n")
  })

  test("--rename 은 옛 번호가 든 경로라도 기준 브랜치에 있거나 새 이름이 있거나 git mv 가 실패하면 옮기지 않고 RENAMED 를 내지 않는다", async () => {
    const [was, now] = ["20261206142823", "20261206142824"]
    write(join(repo, "notes", `landed-${was}.md`), "landed\n")
    git(["add", "notes"])
    git(["commit", "-q", "-m", "landed"])
    git(["push", "-q", "origin", "main"])
    checkoutAtHead("feat-a")
    const [oldPath, newPath] = [`db/api/V${was}__add_index.sql`, `db/api/V${now}__add_index.sql`]
    seed([{ ...entry("feat-a", `V${was}`, OLD), name: "add_index", path: oldPath }])
    write(join(repo, oldPath), "select 1;\n")
    // 새 이름의 폴더가 있는데 옮기면 두 폴더가 합쳐진다
    write(join(repo, "notes", `taken-${was}`, "PLAYBOOK.md"), "old\n")
    write(join(repo, "notes", `taken-${now}`, "other.md"), "new\n")
    for (const file of [`stuck-${was}`, `free-${was}`]) write(join(repo, "notes", `${file}.md`), `${file}\n`)
    git(["add", "."])
    git(["commit", "-q", "-m", "migration"])
    github({ open: [openPr(7, "feat-b", `db/api/V${was}__b.sql`)] })
    const done = await reserve(again, {
      cwd: repo,
      answer: (verb, flags) => (verb === "mv" && flags[1].includes("stuck") ? { code: 128, stdout: "", stderr: "fatal: locked\n", timedOut: false } : null),
    })
    assert.equal(ok(done), `RESERVED api V${now} ${newPath} new V${was}\nRENAMED ${oldPath} ${newPath}\nRENAMED notes/free-${was}.md notes/free-${now}.md\n`)
    assert.equal(
      git(["ls-files", "--", "notes"]),
      [`free-${now}.md`, `landed-${was}.md`, `stuck-${was}.md`, `taken-${was}/PLAYBOOK.md`, `taken-${now}/other.md`].map((file) => `notes/${file}\n`).join(""),
    )
  })

  test("--rename 은 옮긴 SQL 의 짝인 .sql.conf 를 함께 옮기고 다른 예약의 파일은 그대로 둔다", async () => {
    checkoutAtHead("feat-a")
    const [was, now] = ["20261206142823", "20261206142824"]
    const [oldPath, newPath] = [`db/api/V${was}__add_index.sql`, `db/api/V${now}__add_index.sql`]
    const otherSql = `db/billing/V${was}__billing.sql`
    seed([{ ...entry("feat-a", `V${was}`, OLD), name: "add_index", path: oldPath }])
    write(join(repo, oldPath), "select 1;\n")
    write(join(repo, `${oldPath}.conf`), "executeInTransaction=false\n")
    write(join(repo, otherSql), "select 2;\n")
    write(join(repo, `${otherSql}.conf`), "other\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "migration"])
    github({ open: [openPr(7, "feat-b", `db/api/V${was}__b.sql`)] })
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(done.stderr, "", done.stdout)
    assert.equal(ok(done), `RESERVED api V${now} ${newPath} new V${was}\nRENAMED ${oldPath} ${newPath}\nRENAMED ${oldPath}.conf ${newPath}.conf\n`)
    assert.equal(readFileSync(join(repo, `${newPath}.conf`), "utf8"), "executeInTransaction=false\n")
    assert.equal(existsSync(join(repo, `${oldPath}.conf`)), false)
    assert.equal(readFileSync(join(repo, otherSql), "utf8"), "select 2;\n")
    assert.equal(readFileSync(join(repo, `${otherSql}.conf`), "utf8"), "other\n")
    assert.deepEqual(git(["ls-files", "--", "db"]).trim().split("\n").sort(), ["db/api/V2__a.sql", newPath, `${newPath}.conf`, otherSql, `${otherSql}.conf`].sort())
  })

  test("짧은 번호의 SQL 을 --rename 해도 짝인 .sql.conf 를 함께 옮기고 다른 예약의 파일은 그대로 둔다", async () => {
    github()
    checkoutAtHead("feat-a")
    const [oldPath, newPath] = ["db/api/V3__add_index.sql", "db/api/V5__add_index.sql"]
    assert.equal(ok(await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a"], { cwd: repo })), `RESERVED api V3 ${oldPath}\n`)
    write(join(repo, oldPath), "select 1;\n")
    write(join(repo, `${oldPath}.conf`), "executeInTransaction=false\n")
    write(join(repo, "db/billing/V3__billing.sql"), "select 2;\n")
    write(join(repo, "notes/step-3.md"), "# 3\n")
    assert.equal(ok(await reserve(["--module", "api", "--name", "other", "--branch", "feat-c"], { cwd: repo })), "RESERVED api V4 db/api/V4__other.sql\n")
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(done.stderr, "")
    assert.equal(ok(done), `RESERVED api V5 ${newPath} new V3\nRENAMED ${oldPath} ${newPath}\nRENAMED ${oldPath}.conf ${newPath}.conf\n`)
    assert.equal(existsSync(join(repo, `${oldPath}.conf`)), false)
    assert.equal(readFileSync(join(repo, `${newPath}.conf`), "utf8"), "executeInTransaction=false\n")
    assert.equal(readFileSync(join(repo, "db/billing/V3__billing.sql"), "utf8"), "select 2;\n")
    assert.equal(readFileSync(join(repo, "notes/step-3.md"), "utf8"), "# 3\n")
  })

  test("끝난 예약이 파일에 남아도 정리 뒤 하나면 --again --rename 은 남은 예약의 파일만 바꾼다", async () => {
    checkoutAtHead("feat-a")
    const mergedAt = "2026-06-01T00:00:00Z"
    const oldPath = "db/api/V4__old.sql"
    const livePath = "db/api/V6__keep.sql"
    const newPath = "db/api/V6__add_index.sql"
    seed([
      { ...entry("feat-a", "V4", OLD), path: oldPath },
      { ...entry("feat-a", "V6", "2026-07-01T00:00:00Z"), name: "keep", path: livePath },
    ])
    write(join(repo, oldPath), "-- V4\n")
    write(join(repo, livePath), "-- V6\n")
    git(["add", oldPath, livePath])
    git(["commit", "-q", "-m", "migrations"])
    github({ heads: { "feat-a": prs({ state: "MERGED", mergedAt, closedAt: mergedAt }) } })
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(ok(done), `PRUNED api V4 feat-a\nRESERVED api V6 ${newPath} same\nRENAMED ${livePath} ${newPath}\n`)
    assert.equal(readFileSync(join(repo, oldPath), "utf8"), "-- V4\n")
    assert.equal(existsSync(join(repo, livePath)), false)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "-- V6\n")
    assert.deepEqual(
      reservations().map((r) => `${r.label} ${r.name}`),
      ["V6 add_index"],
    )
  })

  test("정리로 빠지는 예약이 하나뿐이면 --again --rename 은 그 파일을 새 경로로 바꾼다", async () => {
    checkoutAtHead("feat-a")
    const oldPath = "db/api/V4__old.sql"
    const newPath = "db/api/V3__add_index.sql"
    seed([{ ...entry("feat-a", "V4", OLD), path: oldPath }])
    write(join(repo, oldPath), "-- V4\n")
    git(["add", oldPath])
    git(["commit", "-q", "-m", "migration"])
    github({ heads: { "feat-a": prs({ state: "MERGED", mergedAt: "2026-06-01T00:00:00Z", closedAt: "2026-06-01T00:00:00Z" }) } })
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(ok(done), `PRUNED api V4 feat-a\nRESERVED api V3 ${newPath} new V4\nRENAMED ${oldPath} ${newPath}\n`)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "-- V4\n")
    assert.equal(existsSync(join(repo, oldPath)), false)
  })

  test("종류를 바꿔 --again --rename 하면 확장자가 달라 파일을 옮기지 않고 예약은 성공으로 끝난다", async () => {
    checkoutAtHead("feat-a")
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" }, watch: { api: ["src/main/java/db/migration"] } } }))
    github()
    const oldPath = "db/api/V3__add_index.sql"
    const newPath = "src/main/java/db/migration/V3__Backfill.java"
    assert.equal(ok(await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a"], { cwd: repo })), `RESERVED api V3 ${oldPath}\n`)
    write(join(repo, oldPath), "select 1;\n")
    mkdirSync(join(repo, "src/main/java/db/migration"), { recursive: true })
    const done = await reserve(["--module", "api", "--name", "Backfill", "--kind", "java", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    const out = ok(done)
    assert.ok(out.startsWith(`RESERVED api V3 ${newPath} same\nRENAME-NONE 옛 경로와 새 경로의 확장자가 달라 옮기지 않는다: ${oldPath} ${newPath}`), out)
    assert.equal(out.includes("RENAMED"), false)
    assert.equal(readFileSync(join(repo, oldPath), "utf8"), "select 1;\n")
    assert.equal(existsSync(join(repo, newPath)), false)
    assert.deepEqual(
      reservations().map((r) => r.path),
      [newPath],
    )
  })

  test("Java 폴더가 없어도 종류를 바꾼 --again --rename 은 LOOKUP-FAIL 없이 예약만 남긴다", async () => {
    checkoutAtHead("feat-a")
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" }, watch: { api: ["src/main/java/db/migration"] } } }))
    github()
    const oldPath = "db/api/V3__add_index.sql"
    const newPath = "src/main/java/db/migration/V3__Backfill.java"
    assert.equal(ok(await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a"], { cwd: repo })), `RESERVED api V3 ${oldPath}\n`)
    write(join(repo, oldPath), "select 1;\n")
    const done = await reserve(["--module", "api", "--name", "Backfill", "--kind", "java", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(done.stdout.includes("LOOKUP-FAIL"), false, done.stdout)
    const out = ok(done)
    assert.ok(out.startsWith(`RESERVED api V3 ${newPath} same\nRENAME-NONE `), out)
    assert.equal(readFileSync(join(repo, oldPath), "utf8"), "select 1;\n")
    assert.equal(existsSync(join(repo, newPath)), false)
    assert.deepEqual(
      reservations().map((r) => r.path),
      [newPath],
    )
  })

  test("같은 확장자여도 이름 바꾸기가 실패하면 예약을 유지한 채 RENAME-NONE 과 종료 코드 0 이다", async () => {
    checkoutAtHead("feat-a")
    github()
    const oldPath = "db/api/V3__add_index.sql"
    assert.equal(ok(await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a"], { cwd: repo })), `RESERVED api V3 ${oldPath}\n`)
    write(join(repo, oldPath), "select 1;\n")
    write(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/missing" } } }))
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(done.stdout.includes("LOOKUP-FAIL"), false, done.stdout)
    assert.ok(ok(done).startsWith("RESERVED api V1 db/missing/V1__add_index.sql new V3\nRENAME-NONE 이름을 바꾸지 못했다: ENOENT"), done.stdout)
    assert.equal(readFileSync(join(repo, oldPath), "utf8"), "select 1;\n")
    assert.equal(existsSync(join(repo, "db/missing/V1__add_index.sql")), false)
    assert.deepEqual(
      reservations().map((r) => r.path),
      ["db/missing/V1__add_index.sql"],
    )
  })

  test("끝난 SQL 예약만 정리되고 Java 예약이 남으면 SQL --again 은 Java 예약을 지우지 않는다", async () => {
    checkoutAtHead("feat-a")
    const mergedAt = "2026-06-01T00:00:00Z"
    const sqlPath = "db/api/V4__old.sql"
    const javaPath = "src/main/java/db/migration/V6__Keep.java"
    const newPath = "db/api/V7__add_index.sql"
    seed([
      { ...entry("feat-a", "V4", OLD), path: sqlPath },
      { ...entry("feat-a", "V6", "2026-07-01T00:00:00Z"), name: "Keep", path: javaPath },
    ])
    write(join(repo, sqlPath), "-- V4\n")
    write(join(repo, javaPath), "// keep\n")
    git(["add", sqlPath, javaPath])
    git(["commit", "-q", "-m", "migrations"])
    github({ heads: { "feat-a": prs({ state: "MERGED", mergedAt, closedAt: mergedAt }) } })
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(ok(done), `PRUNED api V4 feat-a\nRESERVED api V7 ${newPath} new V4\nRENAMED ${sqlPath} ${newPath}\n`)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "-- V4\n")
    assert.equal(existsSync(join(repo, sqlPath)), false)
    assert.equal(readFileSync(join(repo, javaPath), "utf8"), "// keep\n")
    assert.deepEqual(
      reservations()
        .map((r) => `${r.label} ${r.path}`)
        .sort(),
      [`V6 ${javaPath}`, `V7 ${newPath}`].sort(),
    )
  })

  test("끝난 SQL 예약만 정리되고 같은 이름의 Java 예약이 남으면 SQL --again 은 Java 예약을 지우지 않는다", async () => {
    checkoutAtHead("feat-a")
    const mergedAt = "2026-06-01T00:00:00Z"
    const sqlPath = "db/api/V4__old.sql"
    const javaPath = "src/main/java/db/migration/V6__add_index.java"
    const newPath = "db/api/V7__add_index.sql"
    seed([
      { ...entry("feat-a", "V4", OLD), path: sqlPath },
      { ...entry("feat-a", "V6", "2026-07-01T00:00:00Z"), name: "add_index", path: javaPath },
    ])
    write(join(repo, sqlPath), "-- V4\n")
    write(join(repo, javaPath), "// keep\n")
    git(["add", sqlPath, javaPath])
    git(["commit", "-q", "-m", "migrations"])
    github({ heads: { "feat-a": prs({ state: "MERGED", mergedAt, closedAt: mergedAt }) } })
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(ok(done), `PRUNED api V4 feat-a\nRESERVED api V7 ${newPath} new V4\nRENAMED ${sqlPath} ${newPath}\n`)
    assert.equal(readFileSync(join(repo, newPath), "utf8"), "-- V4\n")
    assert.equal(existsSync(join(repo, sqlPath)), false)
    assert.equal(readFileSync(join(repo, javaPath), "utf8"), "// keep\n")
    assert.deepEqual(
      reservations()
        .map((r) => `${r.label} ${r.name} ${r.path}`)
        .sort(),
      [`V6 add_index ${javaPath}`, `V7 add_index ${newPath}`].sort(),
    )
  })

  test("같은 이름의 Java 예약이 남은 뒤 같은 SQL 명령을 다시 불러도 Java 예약은 남는다", async () => {
    checkoutAtHead("feat-a")
    const mergedAt = "2026-06-01T00:00:00Z"
    const sqlPath = "db/api/V4__old.sql"
    const javaPath = "src/main/java/db/migration/V6__add_index.java"
    const sqlKept = "db/api/V7__add_index.sql"
    seed([
      { ...entry("feat-a", "V4", OLD), path: sqlPath },
      { ...entry("feat-a", "V6", "2026-07-01T00:00:00Z"), name: "add_index", path: javaPath },
    ])
    write(join(repo, sqlPath), "-- V4\n")
    write(join(repo, javaPath), "// keep\n")
    git(["add", sqlPath, javaPath])
    git(["commit", "-q", "-m", "migrations"])
    github({ heads: { "feat-a": prs({ state: "MERGED", mergedAt, closedAt: mergedAt }) } })
    const args = ["--module", "api", "--name", "add_index", "--branch", "feat-a"]
    assert.equal(ok(await reserve([...args, "--again", "--rename"], { cwd: repo })), `PRUNED api V4 feat-a\nRESERVED api V7 ${sqlKept} new V4\nRENAMED ${sqlPath} ${sqlKept}\n`)
    assert.equal(ok(await reserve(args, { cwd: repo })), `RESERVED api V7 ${sqlKept} reused\n`)
    assert.equal(ok(await reserve([...args, "--again", "--rename"], { cwd: repo })), `RESERVED api V7 ${sqlKept} same\nRENAME-NONE 같은 번호를 다시 받아 바꿀 것이 없다\n`)
    assert.equal(readFileSync(join(repo, javaPath), "utf8"), "// keep\n")
    assert.equal(readFileSync(join(repo, sqlKept), "utf8"), "-- V4\n")
    assert.deepEqual(
      reservations()
        .map((r) => `${r.label} ${r.name} ${r.path}`)
        .sort(),
      [`V6 add_index ${javaPath}`, `V7 add_index ${sqlKept}`].sort(),
    )
  })

  test("Java 예약만 있을 때 --again 에 그 설명을 주면 그 예약을 SQL 로 바꾼다", async () => {
    checkoutAtHead("feat-a")
    github()
    const javaPath = "src/main/java/db/migration/V6__add_index.java"
    seed([{ ...entry("feat-a", "V6", LATER), name: "add_index", path: javaPath }])
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "add_index"], { cwd: repo })
    assert.equal(ok(done), "RESERVED api V3 db/api/V3__add_index.sql new V6\n")
    assert.deepEqual(
      reservations().map((r) => `${r.label} ${r.name} ${r.path}`),
      ["V3 add_index db/api/V3__add_index.sql"],
    )
  })

  test("다른 이름의 SQL 이 있어도 --again 에 Java 설명을 주면 그 Java 예약을 SQL 로 바꾼다", async () => {
    checkoutAtHead("feat-a")
    github()
    const javaPath = "src/main/java/db/migration/V6__add_index.java"
    seed([
      { ...entry("feat-a", "V4", LATER), name: "other", path: "db/api/V4__other.sql" },
      { ...entry("feat-a", "V6", LATER), name: "add_index", path: javaPath },
    ])
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "add_index"], { cwd: repo })
    assert.equal(ok(done), "RESERVED api V5 db/api/V5__add_index.sql new V6\n")
    assert.deepEqual(
      reservations()
        .map((r) => `${r.label} ${r.name} ${r.path}`)
        .sort(),
      ["V4 other db/api/V4__other.sql", "V5 add_index db/api/V5__add_index.sql"].sort(),
    )
  })

  test("같은 브랜치에 살아 있는 SQL 과 Java 예약이 있으면 --again 은 여럿으로 거절하고 둘 다 남긴다", async () => {
    checkoutAtHead("feat-a")
    const sqlPath = "db/api/V4__old.sql"
    const javaPath = "src/main/java/db/migration/V6__Keep.java"
    seed([
      { ...entry("feat-a", "V4", LATER), name: "old_sql", path: sqlPath },
      { ...entry("feat-a", "V6", LATER), name: "Keep", path: javaPath },
    ])
    const before = readFileSync(stateFile("migration-reservations.json"), "utf8")
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again", "--rename"], { cwd: repo })
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /이 브랜치의 api 예약이 여럿이라/)
    assert.match(done.stderr, /후보: V4 db\/api\/V4__old\.sql, V6 src\/main\/java\/db\/migration\/V6__Keep\.java/)
    assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), before)
  })

  test("Java 예약만 있을 때 --again 없이 부르면 Java 예약은 남고 SQL 번호를 새로 받는다", async () => {
    checkoutAtHead("feat-a")
    github()
    const javaPath = "src/main/java/db/migration/V6__add_index.java"
    seed([{ ...entry("feat-a", "V6", LATER), name: "add_index", path: javaPath }])
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a"], { cwd: repo })
    assert.equal(ok(done), "RESERVED api V7 db/api/V7__add_index.sql\n")
    assert.deepEqual(
      reservations()
        .map((r) => `${r.label} ${r.name} ${r.path}`)
        .sort(),
      [`V6 add_index ${javaPath}`, "V7 add_index db/api/V7__add_index.sql"].sort(),
    )
  })

  test("다른 이름의 SQL 이 있을 때 값 없는 --again 은 여럿으로 거절하고 Java 예약을 남긴다", async () => {
    checkoutAtHead("feat-a")
    github()
    const javaPath = "src/main/java/db/migration/V6__add_index.java"
    const sqlPath = "db/api/V4__other.sql"
    seed([
      { ...entry("feat-a", "V4", LATER), name: "other", path: sqlPath },
      { ...entry("feat-a", "V6", LATER), name: "add_index", path: javaPath },
    ])
    const before = readFileSync(stateFile("migration-reservations.json"), "utf8")
    const done = await reserve(["--module", "api", "--name", "add_index", "--branch", "feat-a", "--again"], { cwd: repo })
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /이 브랜치의 api 예약이 여럿이라/)
    assert.equal(readFileSync(stateFile("migration-reservations.json"), "utf8"), before)
  })
})
