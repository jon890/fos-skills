import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { fire } from "../lib/coordinator/events.ts"
import { main as orch } from "../../bin/orch.ts"
import { freshReference, SCRIPTS, startScript } from "../../tests/helpers/entry-start.ts"
import { main } from "./migrate-hooks.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import type { Done, HookFake } from "../../tests/helpers/queue-world.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"

const done = (code: number, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
type OldCommand = { argv: string[]; input: string; env: NodeJS.ProcessEnv; cwd?: string }

function setup(t: TestContext, name = "repo") {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "migrate-hooks-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, name)
  mkdirSync(join(repo, ".git"), { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(tmp, "home"), ORCA: "orca", ORCH_SCRIPTS_DIR: SCRIPTS }
  for (const key of ["ORCH_DIR", "ORCH_ENTRY_HOP", "ORCH_CONTEXT", "ORCH_OUTPUT", "ORCH_REAL_ORCA", "GIT", "PGREP", "FAKE_PS", "FAKE_PGREP_FAILS"]) delete env[key]
  const tracked = new Set<string>()
  const gitCalls: string[][] = []
  const commands: OldCommand[] = []
  let commandResult: { status: number; error?: NodeJS.ErrnoException; stdout?: string } = { status: 0 }
  let beforeProbe = () => {}
  const git = (argv: string[], opts: RunOptions) => {
    gitCalls.push(argv.slice(1))
    if (argv[3] === "ls-files") return done(0, tracked.has(argv[5]) ? argv[5] + "\n" : "")
    return repoGit((unknown) => {
      throw new Error(`모르는 git 호출: ${unknown.join(" ")}`)
    })(argv, opts)
  }
  const pgrep = (argv: string[]) => {
    beforeProbe()
    if (process.env.FAKE_PGREP_FAILS === "1") return done(3)
    const pattern = new RegExp(argv.at(-1)!)
    const found = (process.env.FAKE_PS ?? "").split("\n").filter((line) => pattern.test(line))
    return found.length ? done(0, found.join("\n") + "\n") : done(1)
  }
  const write = (rel: string, text: string): string => {
    const target = join(repo, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
    return target
  }
  const migrate = async (args: string[], opts: { code?: number; env?: Record<string, string> } = {}): Promise<Done> => {
    const result = await callIn(() => main(["--repo", repo, ...args]), { ...env, ...opts.env }, { git, pgrep })
    assert.equal(result.code, opts.code ?? 0, `종료 코드가 다르다\n${result.stdout}${result.stderr}`)
    return result
  }
  // 생성된 핸들러에 실제로 쓰인 코드를 평가한다. 옛 명령의 실행 결과와 입출력만 가짜로 준다.
  const handler =
    (event: string): HookFake =>
    (input, hookEnv, cwd) => {
      const file = join(repo, ".orch", "hooks", `${event}.ts`)
      const source = stripTypeScriptTypes(readFileSync(file, "utf8")).replace(
        /^import \{ (.+) \} from '([^']+)'$/gm,
        (_line, names: string, module: string) => `const { ${names} } = require(${JSON.stringify(module)})`,
      )
      let stdout = ""
      const result = runBody(
        source,
        [file],
        { input, env: hookEnv, cwd },
        {
          "node:child_process": {
            spawnSync: (command: string, args: string[], opts: { input: string; env: NodeJS.ProcessEnv; cwd?: string }) => {
              commands.push({ argv: [command, ...args], input: opts.input, env: opts.env, cwd: opts.cwd })
              stdout += commandResult.stdout ?? ""
              return commandResult
            },
          },
        },
      )
      return { ...result, stdout: result.stdout + stdout }
    }
  const fireIn = async (event: string, input: Record<string, unknown>, cwd?: string, checkout = repo) => {
    const lines: string[] = []
    const exec = handler(event)
    const hooks = { [`${event}.ts`]: (raw: string, env: NodeJS.ProcessEnv, dir: string) => exec(raw, env, dir) }
    const results: Awaited<ReturnType<typeof fire>>[] = []
    const call = await callIn(
      async () => {
        results.push(await fire(event, input, { repo: checkout, base: "main", run: null, cwd, out: (line) => lines.push(line) }))
        return 0
      },
      env,
      { git },
      { hooks },
    )
    assert.equal(call.code, 0, call.stderr)
    return { result: results[0]!, lines }
  }
  return {
    tmp,
    repo,
    write,
    migrate,
    fireIn,
    commands,
    tracked,
    gitCalls,
    throughOrch: () =>
      callIn(
        () => orch(["doctor", "migrate-hooks", "--repo", repo], startScript),
        env,
        {
          git,
          orca: () => done(127),
        },
        { cwd: repo },
      ),
    onProbe: (action: () => void) => {
      beforeProbe = action
    },
    oldResult: (result: typeof commandResult) => {
      commandResult = result
    },
  }
}

type Ctx = ReturnType<typeof setup>

test("설정을 읽은 뒤 추가된 값도 이관할 때 보존한다", async (t) => {
  const c = setup(t)
  const old = { queue: { before: "echo old" } }
  const config = writeConfig(c, old)
  c.onProbe(() => writeFileSync(config, JSON.stringify({ ...old, routing: { review_author: "new" }, pipeline: { tick_sec: 60 } })))
  await c.migrate(["--apply"])
  assert.deepEqual(readJson(config), { queue: {}, routing: { review_author: "new" }, pipeline: { tick_sec: 60 } })
})

function readJson(target: string): unknown {
  return JSON.parse(readFileSync(target, "utf8"))
}

function writeConfig(c: Ctx, config: unknown): string {
  return c.write(".orch/config.json", `${JSON.stringify(config, null, 2)}\n`)
}

function hookPath(c: Ctx, event: string): string {
  return join(c.repo, ".orch/hooks", `${event}.ts`)
}

const PR = {
  number: 101,
  title: "[PROJ-123] 기능",
  branch: "feat/x",
  head: "a".repeat(40),
  author: "me",
  draft: false,
  url: "https://github.example.com/owner/repo/pull/101",
}

describe("migrate-hooks", () => {
  test("orch doctor migrate-hooks 는 훅 이관 미리보기와 종료 코드를 전달한다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    freshReference(dirname(config))
    const r = await c.throughOrch()
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^WOULD-HANDLER \.orch\/hooks\/before-merge\.ts$/m)
    assert.deepEqual(readJson(config), { queue: { before: "echo hi" } })
  })
  test("미리보기는 핸들러를 쓰지 않고 설정을 바꾸지 않는다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi", after_merged: "./bin/deploy.sh" } })
    const before = readFileSync(config, "utf8")
    const { stdout } = await c.migrate([])
    assert.ok(stdout.includes("만들 핸들러 .orch/hooks/before-merge.ts <- queue.before"), stdout)
    assert.ok(stdout.includes("만들 핸들러 .orch/hooks/after-queue.ts <- queue.after_merged"), stdout)
    assert.ok(stdout.includes("설정에서 지울 키 queue.before"), stdout)
    assert.equal(readFileSync(config, "utf8"), before)
    assert.ok(!existsSync(join(c.repo, ".orch/hooks")))
  })

  test("queue.before 를 옮긴 before-merge.ts 는 옛 명령에 PR 과 BRANCH 를 넘기고 설정에서 그 키를 지운다", async (t) => {
    const c = setup(t)
    const command = "기존 머지 전 명령"
    const config = writeConfig(c, { queue: { required: ["test"], before: command, verify_merged_when: "code" }, finish: { run: "run_x" } })
    const { stdout } = await c.migrate(["--apply"])
    assert.ok(stdout.includes("핸들러를 만듦 .orch/hooks/before-merge.ts <- queue.before"), stdout)
    assert.ok(readFileSync(hookPath(c, "before-merge"), "utf8").startsWith("// orch doctor migrate-hooks 가 `queue.before` 에서 만들었다."))
    assert.deepEqual(readJson(config), { queue: { required: ["test"], verify_merged_when: "code" }, finish: { run: "run_x" } })

    const { result } = await c.fireIn("before-merge", { pr: PR, owner: "owner", name: "repo", last_of_task: false })
    assert.equal(result.result, "pass", result.reason)
    const [call] = c.commands
    assert.deepEqual(call.argv, ["bash", "-c", command])
    assert.deepEqual([call.env.PR, call.env.BRANCH, call.env.OWNER, call.env.REPO, call.env.GH_HOST], ["101", "feat/x", "owner", "repo", "github.example.com"])
    assert.deepEqual(JSON.parse(call.input).pr, PR)
  })

  test("옮긴 queue.before 는 PR별 명령이 있는 입력이면 기본 명령을 건너뛴다", async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: "기본 명령" } })
    await c.migrate(["--apply"])
    for (const has_pr_command of [true, false, true]) {
      const { result } = await c.fireIn("before-merge", { pr: PR, has_pr_command })
      assert.equal(result.result, "pass", result.reason)
    }
    assert.deepEqual(
      c.commands.map((call) => call.argv),
      [["bash", "-c", "기본 명령"]],
    )
  })

  test("만든 핸들러는 연결된 워크트리를 repo 로 받으면 옛 명령을 그 워크트리에서 부른다", async (t) => {
    const c = setup(t)
    const wt = join(c.tmp, "wt")
    linkedWorktree(c.repo, wt)
    writeConfig(c, {
      queue: { before: "before", after_merged: "after" },
      finish: { task_pattern: "(PROJ-[0-9]+)", complete_cmd: "task-cli {number}" },
    })
    await c.migrate(["--apply"])
    const fireWt = (event: string, input: Record<string, unknown>) => c.fireIn(event, input, undefined, wt)
    assert.equal((await fireWt("before-merge", { pr: PR, owner: "owner", name: "repo", last_of_task: false })).result.result, "pass")
    assert.equal((await fireWt("after-queue", { merged_prs: [101], code_prs: [101], held_prs: [] })).result.result, "pass")
    assert.equal((await fireWt("after-deploy", { pr: PR, merge_commit: "c".repeat(40), deploy: "success", last_of_task: true })).result.result, "pass")
    assert.deepEqual(
      c.commands.map((call) => call.cwd),
      [wt, wt, wt],
    )
  })

  test("옛 명령이 stdin 을 읽지 않고 끝나도 그 종료 코드로 끝난다", async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: "exit 0" } })
    await c.migrate(["--apply"])
    c.oldResult({ status: 0, error: Object.assign(new Error("write EPIPE"), { code: "EPIPE" }) })
    const pr = PR
    const { result } = await c.fireIn("before-merge", { pr, owner: "owner", name: "repo", last_of_task: false })
    assert.equal(result.result, "pass", result.reason)
  })

  test("옛 명령의 종료 코드를 그대로 낸다", async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: "echo 백업할 DB 가 없다; exit 10" } })
    await c.migrate(["--apply"])
    c.oldResult({ status: 10, stdout: "백업할 DB 가 없다\n" })
    const { result, lines } = await c.fireIn("before-merge", { pr: PR, owner: "owner", name: "repo", last_of_task: false })
    assert.equal(result.result, "reject")
    assert.ok(lines.includes("HOOK-REJECT before-merge 백업할 DB 가 없다"), lines.join("\n"))
  })

  test("verify-merged.ts 는 사본에서 사본 경로와 파일 목록을 받고, after-queue.ts 는 머지한 PR 을 받는다", async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { verify_merged: "verify", after_merged: "after" } })
    await c.migrate(["--apply"])
    const copy = join(c.tmp, "copy")
    mkdirSync(copy)
    const input = { pr: PR, copy, base_head: "b".repeat(40), changed_files: ["a.ts", "b.ts"], overlap_files: ["a.ts"] }
    const verify = await c.fireIn("verify-merged", input, copy)
    assert.equal(verify.result.result, "pass")
    const [checked] = c.commands
    assert.deepEqual(checked.argv, ["bash", "-c", "verify", "verify-merged", copy])
    assert.equal(checked.cwd, copy)
    assert.deepEqual([checked.env.MERGE_COPY, checked.env.PR_HEAD, checked.env.BASE_HEAD, checked.env.CHANGED_FILES, checked.env.OVERLAP_FILES], [copy, PR.head, input.base_head, "a.ts\nb.ts", "a.ts"])
    const queue = await c.fireIn("after-queue", { merged_prs: [101, 102], code_prs: [102], held_prs: [] })
    assert.equal(queue.result.result, "pass")
    const [, after] = c.commands
    assert.deepEqual(after.argv, ["bash", "-c", "after"])
    assert.deepEqual([after.env.MERGED_PRS, after.env.CODE_PRS], ["101 102", "102"])
  })

  test("after-deploy.ts 는 마지막 PR 의 배포가 성공했을 때만 번호를 바꾼 인자로 옛 명령을 부른다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { finish: { run: "run_x", task_pattern: "(?P<n>PROJ-[0-9]+)", complete_cmd: `task-cli complete {number} 'note {number}'` } })
    await c.migrate(["--apply"])
    // task_pattern 은 마지막 PR 판정이 읽어 남는다
    assert.deepEqual(readJson(config), { finish: { run: "run_x", task_pattern: "(?P<n>PROJ-[0-9]+)" } })

    const done = await c.fireIn("after-deploy", { pr: PR, merge_commit: "c".repeat(40), deploy: "success", last_of_task: true })
    assert.equal(done.result.result, "pass")
    assert.deepEqual(
      c.commands.map((call) => call.argv),
      [["task-cli", "complete", "PROJ-123", "note PROJ-123"]],
    )

    const failed = await c.fireIn("after-deploy", { pr: PR, merge_commit: "c".repeat(40), deploy: "failure", last_of_task: true })
    assert.equal(failed.result.result, "pass")
    const middle = await c.fireIn("after-deploy", { pr: PR, merge_commit: "c".repeat(40), deploy: "none", last_of_task: false })
    assert.equal(middle.result.result, "pass")
    assert.equal(c.commands.map((call) => call.argv).length, 1, "배포 실패와 중간 PR 에서는 부르지 않아야 한다")
  })

  test("after-deploy.ts 는 번호가 없거나 안전하지 않으면 부르지 않고 1 로 끝난다", async (t) => {
    const c = setup(t)
    writeConfig(c, { finish: { task_pattern: "(PROJ-\\S+)", complete_cmd: `task-cli complete {number}` } })
    await c.migrate(["--apply"])
    for (const title of ["PROJ-1;rm 기능", "번호 없는 제목"]) {
      const { result, lines } = await c.fireIn("after-deploy", { pr: { ...PR, title }, merge_commit: null, deploy: "none", last_of_task: true })
      assert.equal(result.result, "fail", title)
      assert.equal(result.code, 1, title)
      assert.ok(lines.includes("HOOK-FAIL after-deploy 1"), lines.join("\n"))
    }
    assert.deepEqual(
      c.commands.map((call) => call.argv),
      [],
    )
  })

  test("JS 정규식으로 바꿀 수 없는 task_pattern 은 옮기지 않고 설정에 남긴다", async (t) => {
    const c = setup(t)
    const finish = { task_pattern: "(?i)proj-(\\d+)", complete_cmd: "task-cli complete {number}" }
    const config = writeConfig(c, { queue: { before: "echo hi" }, finish })
    const { stdout } = await c.migrate(["--apply"], { code: 1 })
    assert.ok(stdout.includes("옮기지 못함 finish.complete_cmd, finish.task_pattern"), stdout)
    assert.ok(stdout.includes('"(?i)proj-(\\\\d+)"'), stdout)
    assert.ok(stdout.includes("JS 정규식으로 고쳐 task_pattern 에 다시 적고 다시 돌린다"), stdout)
    assert.ok(!existsSync(hookPath(c, "after-deploy")))
    assert.deepEqual(readJson(config), { queue: {}, finish })
    assert.ok(existsSync(hookPath(c, "before-merge")), "옮길 수 있는 칸은 옮긴다")
  })

  test("핸들러 파일이 이미 있으면 덮지 않고 1 이다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    const mine = c.write(".orch/hooks/before-merge.ts", "// 저장소가 쓴 핸들러\n")
    const { stdout } = await c.migrate(["--apply"], { code: 1 })
    assert.ok(stdout.includes("겹침 .orch/hooks/before-merge.ts 이 이미 있다. queue.before 를 옮기지 않았다"), stdout)
    assert.equal(readFileSync(mine, "utf8"), "// 저장소가 쓴 핸들러\n")
    assert.deepEqual(readJson(config), { queue: { before: "echo hi" } })
  })

  test("dispatch 와 worker 가 살아 있어도 --apply 는 적용한다", async (t) => {
    const c = setup(t)
    const spec = c.write(".orch/specs/spec-a.md", "작업 중\n")
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    await c.migrate(["--apply"], {
      env: {
        FAKE_TASKS: JSON.stringify([{ id: "t1", status: "running", spec: `지시서 ${spec} 를 읽는다.` }]),
        FAKE_WORKERS: JSON.stringify([{ dispatchId: "ctx_1", dispatchStatus: "running", terminalState: "active", resource: { ownershipState: "owned", worktreeId: `wt::${c.repo}` } }]),
      },
    })
    assert.ok(existsSync(hookPath(c, "before-merge")))
    assert.deepEqual(readJson(config), { queue: {} })
    assert.equal(readFileSync(spec, "utf8"), "작업 중\n")
  })

  test("orca 를 실행할 수 없어도 --apply 는 적용한다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    await c.migrate(["--apply"], { env: { ORCA: join(c.tmp, "missing-orca") } })
    assert.ok(existsSync(hookPath(c, "before-merge")))
    assert.deepEqual(readJson(config), { queue: {} })
  })

  test("pgrep 을 돌리지 못하면 --apply 를 막는다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    const { stderr } = await c.migrate(["--apply"], { code: 3, env: { FAKE_PGREP_FAILS: "1" } })
    assert.ok(stderr.includes("pgrep 으로 머지 큐와 마무리 프로세스를 확인하지 못했다"), stderr)
    assert.ok(!existsSync(hookPath(c, "before-merge")))
    assert.deepEqual(readJson(config), { queue: { before: "echo hi" } })
  })

  test("머지 큐가 돌면 --apply 도 막는다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    const line = "11 node --disable-warning=ExperimentalWarning /skill/scripts/merge_queue.ts 101"
    const { stderr } = await c.migrate(["--apply"], { code: 3, env: { FAKE_PS: line } })
    assert.ok(stderr.includes(`막음 머지 큐나 마무리가 돌고 있다: ${line}`), stderr)
    assert.ok(!existsSync(hookPath(c, "before-merge")))
    assert.deepEqual(readJson(config), { queue: { before: "echo hi" } })
  })

  test("다른 저장소의 머지 큐만 돌면 막지 않는다", async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: "echo hi" } })
    const other = join(c.tmp, "other")
    mkdirSync(join(other, ".git"), { recursive: true })
    const { stderr } = await c.migrate(["--apply"], { env: { FAKE_PS: `11 node /skill/scripts/merge_queue.ts --repo ${other} 101` } })
    assert.match(stderr, /다른 저장소의 머지 큐나 마무리는 막지 않는다/)
  })

  // pgrep 은 인자를 따옴표 없이 빈칸으로 이어 보인다
  test("이 저장소의 큐인데 명령줄만으로 다른 저장소처럼 보이면 막는다", async (t) => {
    const c = setup(t, "my repo")
    const other = join(c.tmp, "other")
    mkdirSync(join(other, ".git"), { recursive: true })
    mkdirSync(join(c.tmp, "my"))
    writeConfig(c, { queue: { before: "echo hi" } })
    for (const args of [`--repo ${c.repo} 101`, `--repo=${c.repo} 101`, `--repo ${c.repo} 101:gh pr view --repo ${other}`, `--repo ${join(c.tmp, "gone")} 101`]) {
      const line = `11 node /skill/scripts/merge_queue.ts ${args}`
      const { stderr } = await c.migrate(["--apply"], { code: 3, env: { FAKE_PS: line } })
      assert.ok(stderr.includes(`막음 머지 큐나 마무리가 돌고 있다: ${line}`), stderr)
      assert.ok(!existsSync(hookPath(c, "before-merge")))
    }
  })

  test("짝이 맞지 않는 따옴표가 든 명령줄에도 예외로 끝나지 않는다", async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: "echo hi" } })
    const line = `11 node /skill/scripts/merge_queue.ts --repo ${c.repo} 101:echo it's done`
    const { stderr } = await c.migrate(["--apply"], { code: 3, env: { FAKE_PS: line } })
    assert.ok(stderr.includes(`막음 머지 큐나 마무리가 돌고 있다: ${line}`), stderr)
  })

  test("없는 폴더를 --repo 로 주면 옮길 칸이 없다고 하지 않고 2 다", async (t) => {
    const c = setup(t)
    const { stdout, stderr } = await c.migrate(["--repo", join(c.tmp, "nope")], { code: 2 })
    assert.equal(stdout, "")
    assert.match(stderr, /--repo 가 디렉터리가 아니다/)
  })

  test("설정 자리가 대상 없는 링크나 폴더면 옮길 칸이 없다고 하지 않고 2 다", async (t) => {
    const c = setup(t)
    const config = join(c.repo, ".orch", "config.json")
    mkdirSync(dirname(config), { recursive: true })
    symlinkSync(join(c.tmp, "gone.json"), config)
    assert.match((await c.migrate([], { code: 2 })).stderr, /설정 파일을 읽지 못했다/)
    rmSync(config)
    mkdirSync(config)
    assert.match((await c.migrate([], { code: 2 })).stderr, /설정 파일을 읽지 못했다/)
  })

  test("hooks 자리가 파일이면 미리보기도 옮기지 못한다고 알린다", async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: "echo hi" } })
    writeFileSync(join(c.repo, ".orch", "hooks"), "")
    for (const args of [[], ["--apply"]]) {
      const { stdout } = await c.migrate(args, { code: 1 })
      assert.match(stdout, /옮기지 못함 queue\.before: .*hooks 가 폴더가 아니다/)
    }
  })

  test("설정을 쓰지 못해 핸들러만 남으면 이유를 내고, 다시 돌리면 이어서 끝낸다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    c.onProbe(() => writeFileSync(config, "{"))
    const failed = await c.migrate(["--apply"], { code: 1 })
    assert.match(failed.stderr, /^migrate-hooks: 핸들러는 만들었지만 설정에서 키를 지우지 못했다: /m)
    assert.doesNotMatch(failed.stderr, /\n\s+at /)
    c.onProbe(() => {})
    writeFileSync(config, JSON.stringify({ queue: { before: "echo hi" } }))
    const again = await c.migrate(["--apply"])
    assert.match(again.stdout, /설정에서 지움 queue\.before/)
    assert.deepEqual(readJson(config), { queue: {} })
  })

  test("옮기는 사이 값이 바뀐 칸은 지우지 않는다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo old" } })
    c.onProbe(() => writeFileSync(config, JSON.stringify({ queue: { before: "echo new" } })))
    const { stdout } = await c.migrate(["--apply"], { code: 1 })
    assert.match(stdout, /옮기지 못함 queue\.before: /)
    assert.doesNotMatch(stdout, /설정에서 지움/)
    assert.deepEqual(readJson(config), { queue: { before: "echo new" } })
    // 새 값은 설정에만, 옛 값은 핸들러에만 있다. 어느 쪽도 지우라고 하지 않는다
    assert.match(stdout, /둘을 비교해 하나만 남긴/)
    assert.doesNotMatch(stdout, /지우고 다시/)
  })

  test("옮기는 사이 task_pattern 만 바뀌어도 옛 정규식으로 옮긴 것으로 끝내지 않는다", async (t) => {
    const c = setup(t)
    const finish = { task_pattern: "OLD-(\\d+)", complete_cmd: "task-cli {number}" }
    const config = writeConfig(c, { finish })
    const changed = { finish: { ...finish, task_pattern: "NEW-(\\d+)" } }
    c.onProbe(() => writeFileSync(config, JSON.stringify(changed)))
    const { stdout } = await c.migrate(["--apply"], { code: 1 })
    assert.match(stdout, /옮기지 못함 finish\.complete_cmd: /)
    assert.deepEqual(readJson(config), changed)
  })

  test("다른 실행이 같은 이관을 먼저 끝냈으면 실패로 내지 않는다", async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: "echo hi" } })
    c.onProbe(() => writeFileSync(config, JSON.stringify({ queue: {} })))
    const { stdout } = await c.migrate(["--apply"])
    assert.doesNotMatch(stdout, /옮기지 못함/)
    assert.ok(existsSync(hookPath(c, "before-merge")))
  })

  test("git 작업 트리가 아닌 폴더의 설정도 옮긴다", async (t) => {
    const c = setup(t)
    const plain = join(c.tmp, "plain")
    mkdirSync(join(plain, ".orch"), { recursive: true })
    writeFileSync(join(plain, ".orch", "config.json"), JSON.stringify({ queue: { before: "echo hi" } }))
    assert.match((await c.migrate(["--repo", plain])).stdout, /만들 핸들러 \.orch\/hooks\/before-merge\.ts/)
  })

  test("빈칸이 든 저장소 경로는 git add -f 명령에서 따옴표로 감싼다", async (t) => {
    const c = setup(t, "my repo")
    c.tracked.add(writeConfig(c, { queue: { after_merged: "./bin/deploy.sh" } }))
    const { stdout } = await c.migrate(["--apply"])
    assert.ok(stdout.includes(`추적 파일 git -C '${c.repo}' add -f .orch/hooks/after-queue.ts .orch/config.json`), stdout)
  })

  test("설정이나 hooks 를 git 이 추적하면 git add -f 명령을 보인다", async (t) => {
    const c = setup(t)
    c.tracked.add(writeConfig(c, { queue: { after_merged: "./bin/deploy.sh" } }))
    const { stdout } = await c.migrate(["--apply"])
    assert.ok(stdout.includes(`추적 파일 git -C ${c.repo} add -f .orch/hooks/after-queue.ts .orch/config.json`), stdout)
    assert.ok(!c.gitCalls.some((args) => args.includes("add")), "스테이징하지 않아야 한다")
  })

  test("옮길 칸이 없으면 0 이다", async (t) => {
    const c = setup(t)
    assert.equal((await c.migrate([])).stdout, "옮길 칸이 없다\n")
    writeConfig(c, { queue: { required: ["test"], verify_merged_when: "code" } })
    assert.equal((await c.migrate(["--apply"])).stdout, "옮길 칸이 없다\n")
  })
})
