// PR 없는 worker 의 완료를 정리가 지시서를 휴지통으로 옮긴 뒤에도 의심 완료로 분류하지 않는다.
// 띄울 때 허락 줄의 PR 없음을 `completion: none` 으로 남기고(launch-worker), 완료 감시는 지시서보다 그 값을 먼저 본다
import assert from "node:assert/strict"
import { beforeEach, afterEach } from "node:test"
import { test } from "../../../tests/helpers/command-test.ts"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeCommandRules, type FakeBin } from "../../../tests/fixtures/fake-bin.ts"
import { watchCompletions } from "../../loop/completion-watch.ts"
import { forgetLaunch, recordLaunch } from "./launched.ts"
import { recordHistory } from "./launch-history.ts"
import { noPrInstruction } from "../../core/completion.ts"
import { skipsPrReady } from "../spec/spec.ts"

let repo: string, bin: FakeBin
const saved = { ...process.env }
const envelope = (messages: unknown[]) => JSON.stringify({ ok: true, result: { messages } })
const done = { id: "m1", type: "worker_done", run_id: "R", task_id: "task", dispatch_id: "d", from_handle: "worker", created_at: "2026-12-06T00:01:00Z" }

beforeEach((t) => {
  repo = tempDir("fb-no-pr-completion-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  bin = fakeCommandRules(repo, "orca", [])
  process.env.ORCA = bin.path
  process.env.GH = fakeCommandRules(repo, "gh", [{ args: ["pr", "list"], stdout: "[]" }]).path
  mkdirSync(join(repo, ".orch", "state", "done-seen"), { recursive: true })
  writeFileSync(join(repo, ".orch", "state", "done-seen", "R.json"), JSON.stringify({ ids: ["old"], last: "2026-12-06T00:00:00Z", suspects: [], events: [] }))
  bin.setRules([
    { args: ["check", "worker_done"], stdout: envelope([done]) },
    { args: ["check", "status,question,merge_ready"], stdout: envelope([]) },
    { args: ["inbox"], stdout: envelope([]) },
    { args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }) },
  ])
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

// 띄우기가 기록하는 값과 같은 규칙으로 기록을 만들고, 정리처럼 띄우기 기록을 지우고 지시서를 휴지통으로 옮긴다
function launchThenSweep(text: string) {
  const spec = join(repo, ".orch", "specs", "spec-x.md")
  mkdirSync(join(repo, ".orch", "specs"), { recursive: true })
  mkdirSync(join(repo, ".orch", "trash"), { recursive: true })
  writeFileSync(spec, text)
  const launch = {
    dispatch: "d",
    task: "task",
    terminal: "worker",
    worktree: repo,
    run: "R",
    spec,
    branch: "ops/x",
    ...(skipsPrReady(text) || noPrInstruction(text) ? { completion: "none" as const } : {}),
  }
  recordLaunch(repo, launch)
  recordHistory(repo, { ...launch, at: "2026-12-06T00:00:10Z", title: null, row: null, retry_of: null })
  forgetLaunch(repo, "d")
  renameSync(spec, join(repo, ".orch", "trash", "spec-x.md"))
}

const notices = () => bin.calls().filter((c) => c.argv.includes("send"))
const suspects = () => JSON.parse(readFileSync(join(repo, ".orch", "state", "done-seen", "R.json"), "utf8")).suspects

test("허락 줄이 PR 을 열지 않는 작업은 지시서를 옮긴 뒤에도 의심 완료가 아니다", async () => {
  launchThenSweep("# 운영 확인\n\n허락: 서버 읽기만 한다. PR 은 열지 않는다.\n\n## 할 일\n\n1. 상태를 확인한다.\n")
  await watchCompletions(repo, "R", "main")
  assert.equal(notices().length, 0)
  assert.deepEqual(suspects(), [])
})

test("PR 을 여는 작업은 지시서를 옮긴 뒤 준비 보고가 없으면 여전히 의심 완료다", async () => {
  launchThenSweep("# 구현\n\n허락: push 와 PR 생성(base main)까지 한다. 머지는 코디네이터가 한다.\n\n## 할 일\n\n1. 고친다.\n")
  await watchCompletions(repo, "R", "main")
  assert.equal(notices().length, 1)
  assert.deepEqual(suspects(), ["d"])
})
