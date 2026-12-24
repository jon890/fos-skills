// worker 가 열린 PR 을 맡은 동안 보내는 worker_done 을 훅(block-worker-done.ts)이 막는지 본다. 프로세스를 띄우지 않는다.
// 훅의 main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) stdin 대신 입력 글을 넘긴다.
// GitHub 은 포트의 메모리 모델(withGitHub), 가짜 orca 실행 파일은 이 프로세스에서 평가한다(modules/testkit/inproc-bin.ts).
// 저장소 위치를 묻는 git 은 가벼운 가짜(tests/helpers/repo-git.ts)가 저장소 밖으로 답한다. 그 밖의 자식 실행(포트를 거치지 않은 gh 같은 것)은 거절되어 spawned 에 남으므로, spawned 가 비었는지로 함께 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { evalNodeBin } from "../../../modules/testkit/inproc-bin.ts"
import { withGitHub } from "../scripts/lib/github/port.ts"
import { fakeBin } from "../tests/fixtures/fake-bin.ts"
import { portCallLine } from "../tests/fixtures/github-memory-model.ts"
import type { MemoryGitHub } from "../tests/fixtures/github-memory-model.ts"
import { memoryOf } from "../tests/fixtures/github-spec.ts"
import { inProcess } from "../tests/helpers/in-process.ts"
import { repoRunner } from "../tests/helpers/repo-git.ts"
import { main } from "./block-worker-done.ts"

const handle = "term_test"
const dispatch = "ctx_test"
const branch = "fix/worker"
const command = `orca orchestration send --from ${handle} --type="worker_done" --dispatch-id ${dispatch} --task-id task_test`

function fixture(t: TestContext, options: { instruction?: string; state?: string; ghFailure?: boolean; orcaFailure?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "block-worker-done-"))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const spec = join(cwd, "spec.md")
  writeFileSync(spec, options.instruction ?? "허락: PR 을 연다.")
  const launches = join(cwd, "state", "launched-workers")
  mkdirSync(launches, { recursive: true })
  writeFileSync(
    join(launches, `${dispatch}.json`),
    JSON.stringify({
      dispatch,
      task: "task_test",
      terminal: handle,
      branch,
      spec,
      worktree: cwd,
    }),
  )
  const orca = fakeBin(
    cwd,
    "orca",
    options.orcaFailure
      ? [{ args: [], code: 1 }]
      : [
          {
            args: ["worker-list"],
            stdout: JSON.stringify({ result: { workers: [{ agentTerminalHandle: handle, dispatchId: dispatch }], scope: { source: "all" } } }),
          },
        ],
  )
  // GitHub 은 메모리 모델이다. PR 42 가 맡은 브랜치의 PR 이다. 호출마다 새 모델을 만든다
  let memory: MemoryGitHub | null = null
  // 마지막 실행에서 메모리 모델이 받은 GitHub 호출(`<메서드> <인자>` 줄)
  const gh = { calls: () => (memory ? memory.calls.map((call) => portCallLine(call)) : []) }
  async function invoke(shell = command, agent: "claude" | "codex" = "claude") {
    const input = { cwd, tool_name: "Bash", tool_input: { command: shell } }
    // Codex CLI 0.177.3 의 exec_command 호출에서 받은 PreToolUse 필드다.
    const payload =
      agent === "codex"
        ? {
            ...input,
            hook_event_name: "PreToolUse",
            session_id: "session_test",
            turn_id: "turn_test",
            tool_use_id: "call_test",
            transcript_path: join(cwd, "rollout.jsonl"),
            model: "test",
            permission_mode: "default",
          }
        : input
    const model = memoryOf({
      state: { prs: { 42: { state: options.state ?? "OPEN", headRefName: branch, isCrossRepository: false } } },
      failures: options.ghFailure ? { "pulls.list": [{ kind: "exit", code: 1 }] } : {},
    })
    memory = model
    const result = await inProcess(() => withGitHub(model, () => main(() => JSON.stringify(payload))), {
      cwd,
      env: { ORCH_DIR: cwd, ORCA: orca.path, ORCA_TERMINAL_HANDLE: "" },
      runner: (argv, opts, refuse) => (argv[0] === orca.path ? evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input }) : repoRunner(argv, opts, refuse)),
    })
    assert.equal(result.code, 0, result.stderr)
    // 포트를 거치지 않은 gh 호출이나 다른 자식 실행은 없어야 한다
    assert.deepEqual(result.spawned, [])
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null
  }
  return { invoke, orca, gh }
}

test("맡은 PR 이 열려 있으면 완료 보고를 거부하고 준비 보고 방법을 안내한다", async (t) => {
  const result = await fixture(t).invoke()
  assert.equal(result.permissionDecision, "deny")
  assert.match(result.permissionDecisionReason, /PR #42.*orch worker report --ready 42/)
})

test("제어문, 괄호, 명령 치환으로 감싼 완료 보고도 거부한다", async (t) => {
  const { invoke } = fixture(t)
  for (const shell of [`if ${command}; then echo ok; fi`, `(${command})`, `{ ${command}; }`, `x=$(${command})`, `A=$(pwd) ${command}`, `# don't\n${command}\necho 'x'`])
    assert.equal((await invoke(shell))?.permissionDecision, "deny", shell)
})

test("맡은 PR 이 머지되거나 닫히면 완료 보고를 통과시킨다", async (t) => {
  for (const state of ["MERGED", "CLOSED"]) {
    const { invoke, gh } = fixture(t, { state })
    assert.equal(await invoke(), null)
    assert.equal(gh.calls().length, 1)
  }
})

test("지시서가 머지를 사람에게 맡기거나 PR 을 열지 않도록 하면 통과시킨다", async (t) => {
  for (const instruction of ["머지는 사람이 한다.\n## 완료 기준\n준비됨을 보낸다.", "허락: PR 은 열지 않는다."]) {
    const { invoke, gh } = fixture(t, { instruction })
    assert.equal(await invoke(), null)
    assert.deepEqual(gh.calls(), [])
  }
})

test("Orca 또는 GitHub 조회에 실패하면 완료 보고를 통과시킨다", async (t) => {
  assert.equal(await fixture(t, { orcaFailure: true }).invoke(), null)
  const { invoke, gh } = fixture(t, { ghFailure: true })
  assert.equal(await invoke(), null)
  assert.equal(gh.calls().length, 1)
})

test("맡은 PR 이 열려 있어도 실패 종료 보고는 조회 없이 통과시킨다", async (t) => {
  const { invoke, orca } = fixture(t)
  assert.equal(await invoke(`${command} --outcome failed`), null)
  assert.deepEqual(orca.calls(), [])
})

test("본문에 완료 명령을 인용하거나 준비 보고를 보내면 조회 없이 통과시킨다", async (t) => {
  const { invoke, orca } = fixture(t)
  assert.equal(await invoke(`echo '${command}'`), null)
  assert.equal(await invoke("orch worker report --ready 42"), null)
  assert.deepEqual(orca.calls(), [])
})

test("Codex 에서 맡은 PR 이 열려 있으면 준비 보고 방법을 안내하고 완료 보고를 거부한다", async (t) => {
  const result = await fixture(t).invoke(command, "codex")
  assert.equal(result.hookEventName, "PreToolUse")
  assert.equal(result.permissionDecision, "deny")
  assert.match(result.permissionDecisionReason, /PR #42.*orch worker report --ready 42/)
})

test("Codex 에서 맡은 PR 이 머지되면 완료 보고를 통과시킨다", async (t) => {
  const { invoke, gh } = fixture(t, { state: "MERGED" })
  assert.equal(await invoke(command, "codex"), null)
  assert.equal(gh.calls().length, 1)
})

test("Codex 에서 GitHub 조회가 실패하면 완료 보고를 통과시킨다", async (t) => {
  const { invoke, gh } = fixture(t, { ghFailure: true })
  assert.equal(await invoke(command, "codex"), null)
  assert.equal(gh.calls().length, 1)
})
