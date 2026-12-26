// 틱 12 의 완료 보고와 끊긴 worker 확인에서 한 확인의 실패가 나머지 확인과 다른 Run 을 멈추지 않는지 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import type { Runner, RunResult } from "../../lib/proc.ts"
import type { StepContext, StepState } from "./context.ts"
import { checkReports } from "./reports.ts"

test("끊김 기록이 깨져도 두 Run 의 완료 보고 확인은 끝내고, 끊김 확인의 실패만 Run 마다 남긴다", async (t) => {
  const repo = tempDir("reports-", t)
  const state = join(repo, ".orch", "state")
  mkdirSync(join(state, "done-seen"), { recursive: true })
  const lost = join(state, "wait-important-lost.json")
  writeFileSync(lost, "{")
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
  const runner = (argv: string[], opts: Parameters<Runner>[1], refuse: Runner): RunResult => {
    if (argv[0] !== "orca") return repoGit(refuse)(argv, opts)
    return reply({ message: { id: "notice" }, messages: [], workers: [], tasks: [], terminals: [], page: {} })
  }
  const runs = ["R1", "R2"]
  const ctx = {
    repo,
    runs: runs.map((run) => ({ run, specsDir: null })),
    primary: "R1",
    previous: {},
    digestSec: 1800,
    lookup: { runs, rows: new Map(runs.map((run) => [run, { ok: true, rows: [] }])) },
    completions: new Map(runs.map((run) => [run, []])),
  } as unknown as StepContext
  let errors: Record<string, string | null> | undefined
  const env = { ORCH_DIR: join(repo, ".orch"), GIT_CEILING_DIRECTORIES: repo, ORCA: "orca", ORCH_MACHINE_DIR: join(repo, "machine"), ORCA_TERMINAL_HANDLE: undefined }
  const done = await inProcess(
    async () => {
      errors = (await checkReports(ctx, { waiting: new Map() } as unknown as StepState)).errors
      return 0
    },
    { cwd: repo, env, runner },
  )
  assert.equal(done.code, 0, done.stderr)
  assert.ok(errors)
  for (const run of runs) {
    assert.equal(errors[`done@${run}`], null)
    assert.match(String(errors[`lost@${run}`]), /끊김 기록을 읽지 못했다: .*wait-important-lost\.json/)
  }
  assert.equal(readFileSync(lost, "utf8"), "{")
})
