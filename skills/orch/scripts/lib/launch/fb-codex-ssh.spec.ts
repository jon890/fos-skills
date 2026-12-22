// Codex worker 셸에서 빠진 ssh-agent 소켓을 일반 ssh 에 넘기는 설정과, launch-worker 가 그 안내를 첫 지시에 넣는지 본다.
// git 은 메모리 가짜, orca 와 ps 는 가짜 답으로 대신하고 launch-worker 는 같은 프로세스에서 부른다. 프로세스를 띄우지 않는다.
// 안내 줄의 셸 꼴(SSH_AUTH_SOCK 이 비었을 때만 git 설정 값으로 채운다)을 셸이 그렇게 푸는 것은 셸의 동작으로 본다.

import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { workerPathWithOrch } from "../../../tests/fixtures/worker-orch.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { main as launchWorker } from "../../worker/launch-worker.ts"
import { withRun, type RunOptions, type RunResult, type Runner } from "../proc.ts"
import { ownMark } from "../spec/common-document.ts"
import { fileHash } from "../../worker/launch-worker.ts"
import { configureShellSshAgent } from "./ssh-agent.ts"

const key = "orch.sshAgentSocket"

// 가짜는 설정 값을 하나씩만 두므로 --replace-all 과 --unset-all 은 값 하나를 쓰고 지우는 꼴로 넘긴다
function gitArgs(args: string[]): string[] {
  if (!args.includes("config")) return args
  return args.flatMap((a) => (a === "--replace-all" ? [] : a === "--unset-all" ? ["--unset"] : [a]))
}

function setupWorktree(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fb-codex-ssh-")))
  const repo = join(root, "main")
  const worktree = join(root, "worker")
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mem = new MemoryGit()
  const git = (cwd: string, ...args: string[]) => mem.run(["-C", cwd, ...args])
  assert.equal(mem.run(["init", "-q", "-b", "main", repo]).code, 0)
  assert.equal(git(repo, "commit", "-q", "--allow-empty", "-m", "init").code, 0)
  assert.equal(git(repo, "worktree", "add", "-q", "-b", "worker", worktree).code, 0)
  const gitRunner = (argv: string[], opts: RunOptions = {}): RunResult | null => (argv[0] === "git" ? mem.run(gitArgs(argv.slice(1)), { cwd: opts.cwd }) : null)
  return { root, repo, worktree, git, gitRunner }
}

test("Codex 셸에서 빠진 소켓을 일반 ssh 에 전달한다", (t) => {
  const { root, repo, worktree, git, gitRunner } = setupWorktree(t)
  const configure = (dir: string, sock: string | undefined) =>
    withRun(
      (argv, opts) => gitRunner(argv, opts) ?? assert.fail(`모르는 명령: ${argv.join(" ")}`),
      () => configureShellSshAgent(dir, sock),
    )
  assert.equal(git(repo, "config", "--local", "core.sshCommand", "ssh -i /my/key").code, 0)

  const socket = '/tmp/agent with space and "quote".sock'
  const setup = configure(worktree, socket)
  assert.equal(setup.status, "set")
  // 셸의 SSH_AUTH_SOCK 이 있으면 그대로, 비었으면 이 워크트리 설정의 소켓을 쓰는 한 줄이다
  assert.equal(setup.status === "set" && setup.command, `SSH_AUTH_SOCK="\${SSH_AUTH_SOCK:-$(git config --worktree --get ${key})}"`)
  assert.equal(git(worktree, "config", "--worktree", "--get", key).stdout, `${socket}\n`)
  assert.equal(git(worktree, "config", "--get", "core.sshCommand").stdout.trim(), "ssh -i /my/key")
  assert.equal(git(repo, "config", "--get", key).code, 1)

  assert.equal(configure(worktree, "/tmp/updated.sock").status, "set")
  assert.equal(git(worktree, "config", "--worktree", "--get", key).stdout.trim(), "/tmp/updated.sock")
  assert.equal(configure(worktree, undefined).status, "skipped")
  assert.equal(git(worktree, "config", "--worktree", "--get", key).code, 1)
  assert.equal(configure(root, socket).status, "skipped")
})

for (const { agent, socket, environment, applies } of [
  { agent: "codex", socket: "/tmp/agent.sock", environment: undefined, applies: true },
  { agent: "codex", socket: undefined, environment: undefined, applies: false },
  { agent: "claude", socket: "/tmp/agent.sock", environment: undefined, applies: false },
  { agent: "codex", socket: "/tmp/agent.sock", environment: "remote-test", applies: false },
])
  test(`${environment ? "원격" : "로컬"} ${agent} 소켓 ${socket ? "있음" : "없음"} 으로 띄울 때의 ssh 안내`, async (t) => {
    const { root, repo, worktree, git, gitRunner } = setupWorktree(t)
    const spec = join(root, "spec.md")
    const orca = join(root, "orca")
    writeFileSync(spec, `# 테스트\n\n허락: 읽기 전용 작업이다.\nworker 선택: \`${agent}\` \`m\` effort \`기본\`. 행: impl-planned. 이유: 테스트. 후보 밖: 가짜 모델.\n`)
    writeFileSync(join(root, "spec-common.md"), `${ownMark()}\n`)
    let started: string[] | null = null
    let probe = ""
    // orca 가짜. 빈 터미널과 Run 목록, 이 워크트리를 알고, worker-start 의 인자를 남긴다
    const answerOrca = (args: string[]): RunResult => {
      const [group, action, ...rest] = args
      const result: Record<string, unknown> = {}
      if (group === "terminal" && action === "list") result.terminals = []
      // 원격 확인 터미널에는 같은 파일이 있는 것으로 답한다
      if (group === "terminal" && action === "create") {
        probe = args[args.indexOf("--command") + 1]
        result.terminal = { handle: "term_probe" }
      }
      if (group === "terminal" && action === "read") {
        const hashes = [...probe.matchAll(/sha256sum ('[^']+'|\S+)/g)].map((m) => fileHash(m[1].replaceAll("'", "")))
        result.terminal = { tail: ["__ORCH_PROBE__ orch=/r/orch node=/r/node", `__ORCH_HASH__ ${hashes.join(",")}`] }
      }
      if (group === "worktree" && action === "list") result.worktrees = [{ path: worktree }]
      if (group === "orchestration" && action === "run-list") result.runs = []
      if (group === "orchestration" && action === "worker-start") {
        started = rest
        result.dispatch = { id: "ctx_test", taskId: "task_test" }
      }
      return { code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false }
    }
    const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
      const answered = gitRunner(argv, opts)
      if (answered) return answered
      if (argv[0] === orca) return answerOrca(argv.slice(1))
      // 실행 슬롯 잠금이 자기 pid 의 시작 시각과 명령줄을 읽는다
      if (argv[0] === "ps") return { code: 0, stdout: "Mon Dec 15 10:00:00 2026 node test\n", stderr: "", timedOut: false }
      return refuse(argv, opts)
    }
    // 지시서 검사는 이 테스트의 관심 밖이라 발견 없음으로 둔다
    const launch = await inProcess(() => launchWorker(["--spec", spec, "--worktree", worktree, "--watch", "0", "--", "--agent", agent, "--model", "m"], undefined, undefined, () => []), {
      cwd: repo,
      runner,
      env: {
        HOME: root,
        ORCA: orca,
        ORCA_ENVIRONMENT: environment,
        ORCA_PAIRING_CODE: undefined,
        ORCH_DIR: undefined,
        CODEX_BIN: join(root, "no-codex"),
        ORCH_MACHINE_DIR: join(root, "machine"),
        ORCH_MACHINE_CONFIG: join(root, "machine.json"),
        ORCH_CAPACITY_FORCE: "open",
        ORCH_WORKER_CODEX_HOME: "",
        ORCA_CLAUDE_PROFILES: join(root, "no-profiles"),
        ORCH_WORKER_PATH: workerPathWithOrch(root),
        SSH_AUTH_SOCK: socket,
      },
    })
    assert.equal(launch.code, 0, launch.stdout + launch.stderr)
    assert.ok(started, `worker-start 를 부르지 않았다: ${launch.stdout}${launch.stderr}`)
    const args: string[] = started
    const firstInstruction = args[args.indexOf("--spec") + 1]
    assert.equal(firstInstruction.includes(key), applies)
    if (socket) assert.ok(!firstInstruction.includes(socket))
    assert.equal(launch.stdout.includes("SSH-AGENT-SHELL "), applies)
    assert.doesNotMatch(launch.stderr, /SSH-AGENT-SHELL-FAIL/)
    assert.equal(git(worktree, "config", "--worktree", "--get", key).stdout.trim(), applies ? socket : "")
  })
