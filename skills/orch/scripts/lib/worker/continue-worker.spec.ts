// 이어 맡기는 지시를 보낸 결과를 continueWorker 가 어떻게 나누는지 본다. 갔는지 모르면 unsure 를 붙이고, 보내지 못한 것이 분명하면 붙이지 않는다.
// 대상 판정과 보내는 글은 worker/continue-worker.spec.ts 가, 루프가 이 결과로 하는 일은 loop/completion-watch.spec.ts 가 본다.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withGitHub } from "../github/port.ts"
import { recordLaunch } from "../launch/launched.ts"
import type { RunResult, Runner } from "../proc.ts"
import { ownMark } from "../spec/common-document.ts"
import { continueWorker, type Continued } from "./continue-worker.ts"

const reply = (body: unknown, code = 0): RunResult => ({ code, stdout: JSON.stringify(body), stderr: "", timedOut: false })
const failed = (code: string, message: string) => reply({ ok: false, error: { code, message } }, 1)

const cases: { name: string; send: RunResult; launch?: RunResult; unsure: string | null }[] = [
  { name: "보내기가 시간을 넘겼다", send: { code: 124, stdout: "", stderr: "", timedOut: true }, unsure: "종료 코드 4" },
  { name: "이미 반영됐을 수 있다고 답했다", send: failed("runtime_unavailable", "the request may already have taken effect"), unsure: "종료 코드 4" },
  { name: "응답을 읽지 못했다", send: { code: 0, stdout: "깨진 응답", stderr: "", timedOut: false }, unsure: "보내기 응답을 읽지 못함, 종료 코드 5" },
  {
    name: "거절돼 다시 띄웠지만 뜬 뒤에 실패했다",
    send: failed("send_failed", "거절"),
    launch: { code: 1, stdout: "LAUNCHED d2 task2 term2\n", stderr: "", timedOut: false },
    unsure: "다시 띄운 뒤 종료 코드 1",
  },
  { name: "거절됐고 다시 띄우지도 못했다", send: failed("send_failed", "거절"), launch: { code: 1, stdout: "", stderr: "", timedOut: false }, unsure: null },
]
for (const one of cases)
  test(`${one.name}: 갔는지 ${one.unsure ? "모른다고 알린다" : "모른다고 하지 않는다"}`, async (t) => {
    const repo = tempDir("continue-result-", t)
    const spec = join(repo, "spec-x.md")
    writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n`)
    writeFileSync(spec, "# 작업\n\n브랜치: `feat/x`\n허락: PR 생성까지 허락했다.\nworker 선택: `claude` `claude-sonnet-5-5` effort `high`. 행: impl-planned. 이유: 이어 간다.\n")
    const runner = (argv: string[], opts: Parameters<Runner>[1], refuse: Runner): RunResult => {
      if (argv.some((arg) => arg.endsWith("launch-worker.ts")) && one.launch) return one.launch
      if (argv[0] !== "orca") return repoGit(refuse)(argv, opts)
      if (argv.includes("worker-show"))
        return reply({ ok: true, result: { dispatch: { id: "d1", status: "completed", runId: "R" }, worker: { worktreeId: `ws::${repo}`, agentTerminalHandle: "worker" } } })
      if (argv.includes("send") && argv.includes("dispatch:d1")) return one.send
      return reply({ ok: true, result: { messages: [], terminals: [], workers: [], page: {} } })
    }
    const env = {
      ORCH_DIR: join(repo, ".orch"),
      GIT_CEILING_DIRECTORIES: repo,
      ORCA: "orca",
      ORCH_MACHINE_DIR: join(repo, "machine"),
      ORCA_TERMINAL_HANDLE: undefined,
      LAUNCH_WORKER: join(repo, "launch-worker.ts"),
    }
    const github = new MemoryGitHub({ prs: { 7: { state: "OPEN", title: "제목", url: "https://x/7", headRefName: "feat/x" } } })
    let got: Continued | undefined
    const done = await inProcess(
      async () => {
        recordLaunch(repo, { dispatch: "d1", terminal: "worker", worktree: repo, run: "R", spec, branch: "feat/x" })
        got = await withGitHub(github, () => continueWorker(repo, "d1"))
        return 0
      },
      { cwd: repo, env, runner },
    )
    assert.equal(done.code, 0, done.stderr)
    assert.ok(got?.kind === "fail", JSON.stringify(got))
    assert.equal(got.unsure ?? null, one.unsure, got.reason)
    if (one.unsure) assert.match(got.reason, /갔는지 모른다.*다시 보내기 전에 worker 화면을 확인한다/)
    else assert.doesNotMatch(got.reason, /갔는지 모른다/)
  })
