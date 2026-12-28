// 틱 하나가 회사 저장소의 판정이 읽은 원격을 그 틱 안에서만 다시 쓰는지, 틱의 진입점으로 본다. Orca, git, GitHub 는 가짜다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { cloudSpec, waitRow } from "../../tests/helpers/cloud-world.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { chain, fakeOrca, loopCall, QUIET_DISK } from "../../tests/helpers/loop-inproc.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { remoteAnswer } from "../../tests/helpers/ssh-answer.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { Runner } from "../lib/proc.ts"

test("기다리는 요청이 여럿이어도 틱마다 저장소의 원격을 한 번만 읽고, 다음 틱은 새로 읽는다", async (t) => {
  const root = tempDir("orch-loop-work-repo-", t)
  const repo = join(root, "repo")
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
  }
  mkdirSync(join(repo, ".git"), { recursive: true })
  const env = {
    ORCH_DIR: undefined,
    ORCH_MACHINE_DIR: join(root, "machine"),
    ORCH_MACHINE_CONFIG: join(root, "machine.json"),
    ORCH_CAPACITY_FORCE: "memory",
    CODEX_BIN: join(root, "no-codex"),
    CLAUDE_CONFIG_DIR: join(root, "cfg"),
    ORCA_CLAUDE_PROFILES: join(root, "profiles"),
    ORCA: "orca",
    GH: join(root, "no-gh"),
    GIT_CEILING_DIRECTORIES: root,
    ORCA_TERMINAL_HANDLE: undefined,
  }
  const now = Date.now()
  write(env.ORCH_MACHINE_CONFIG, { ...QUIET_DISK, work: { hosts: ["git.example.com"] } })
  write(join(env.ORCH_MACHINE_DIR, "work-mode.json"), { at: now - 1000, until: now + 3_600_000, repo })
  write(join(repo, ".orch/config.json"), {})
  write(
    join(repo, ".orch/queue/launch-wait.json"),
    ["a", "b", "c"].map((id) => waitRow(id, repo, { spec: cloudSpec(repo, id, { lines: [] }), registeredAt: now, notifiedAt: now })),
  )
  let reads = 0
  const git = (refuse: Runner): Runner =>
    repoGit((argv, opts) => {
      if (!argv.includes("remote")) return refuse(argv, opts)
      if (argv.at(-1) === "remote") reads++
      return remoteAnswer(argv, { origin: "https://github.com/octo/app.git" })
    })
  for (const [number, seen] of [
    ["1", 1],
    ["2", 2],
  ] as const) {
    const done = await withGitHub(new MemoryGitHub({ user: "me" }), () =>
      loopCall(["--repo", repo, "--run", "r", "--tick", "--tick-number", number, "--fast"], { env, cwd: root, runner: chain(fakeOrca().runner, fakePs, git) }),
    )
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.equal(reads, seen, done.stdout + done.stderr)
  }
})
