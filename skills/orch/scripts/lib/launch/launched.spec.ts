// launched.ts 가 띄우기 기록을 읽은 결과. 저장한 칸이 빠지지 않는지, 모르는 계정을 새로 쓰지 않는지 본다. 최신순은 launched-order.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { test } from "../../../tests/helpers/command-test.ts"
import { allLaunches, readLaunch, recordLaunch, saveUndelivered } from "./launched.ts"

let repo: string
beforeEach((t) => {
  repo = tempDir("launched-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
})

const fileOf = (dispatch: string) => join(repo, ".orch", "state", "launched-workers", `${dispatch}.json`)
const saved = (dispatch: string) => JSON.parse(readFileSync(fileOf(dispatch), "utf8"))

const put = (dispatch: string, fields: Record<string, unknown>) => {
  mkdirSync(dirname(fileOf(dispatch)), { recursive: true })
  writeFileSync(fileOf(dispatch), JSON.stringify({ dispatch, terminal: "term_w", worktree: repo, run: "run_x", ...fields }))
}

test("띄울 때 고른 계정을 읽는다", () => {
  recordLaunch(repo, { dispatch: "ctx_a", terminal: "term_w", worktree: repo, run: "run_x", account: "acct-a" })
  assert.equal(readLaunch(repo, "ctx_a")?.account, "acct-a")
  assert.deepEqual(
    allLaunches(repo).map((launch) => launch.account),
    ["acct-a"],
  )
})

for (const [name, fields] of [
  ["칸이 없는 옛 기록", {}],
  ["null", { account: null }],
  ["빈 글자", { account: "" }],
  ["글이 아닌 값", { account: 7 }],
] as const)
  test(`계정이 ${name}이면 모르는 것으로 읽어 칸을 두지 않고, 다시 저장해도 칸을 만들지 않는다`, () => {
    put("ctx_a", fields)
    const launch = readLaunch(repo, "ctx_a")!
    assert.ok(!Object.hasOwn(launch, "account"))
    recordLaunch(repo, launch)
    assert.ok(!Object.hasOwn(saved("ctx_a"), "account"))
  })

test("읽은 기록을 고쳐 다시 저장해도 계정이 남는다", () => {
  put("ctx_a", { account: "acct-a" })
  saveUndelivered(repo, readLaunch(repo, "ctx_a")!, { dispatch: "ctx_b", task: null, terminal: null, spec: null })
  assert.equal(saved("ctx_a").account, "acct-a")
})

test("저장하는 칸을 모두 적은 기록은 읽어도 빠지는 칸이 없다", () => {
  const picked = { agent: "claude", model: "claude-sonnet-5-6", effort: "high" }
  const full = {
    main_guard: { version: 1, main: "run_main", caller_repo: repo, target_repo: repo },
    not_main: "급한 수정",
    completion: "none",
    opens_pr: false,
    open_pr_ack: "급한 수정",
    branch: "feat/x",
    base: "main",
    base_commit: "a".repeat(40),
    work_id: "work_1",
    task: "task_1",
    spec: "/specs/x.md",
    lint_ack: "확인함",
    ...picked,
    effective: {
      ...picked,
      candidateOverride: { row: "행", ...picked, reason: "한도", effortLimit: "medium", from: { ...picked, outsideReason: "사용자 지정" } },
      alternation: { grade: "상", agent: "codex", reason: "교대", from: picked },
      generation: { from: "a", to: "b", reason: "새 세대" },
      modelId: "claude-sonnet-5-6",
      requested: picked,
      selection_changes: ["weighted_assignment"],
      model_unverified: true,
    },
    experiment: "exp",
    account: "acct-a",
    verification: "7",
    resumed: { from: "ctx_0", session: "sess-1", at: "2026-12-24T00:00:00Z", notified: ["lookup"] },
    undelivered: [{ dispatch: "ctx_b", task: "task_2", terminal: "term_b", spec: "/specs/y.md", ending: "keep", since: "2026-12-24T00:00:00Z", notified: true }],
  }
  put("ctx_a", full)
  assert.deepEqual(readLaunch(repo, "ctx_a"), { dispatch: "ctx_a", terminal: "term_w", worktree: repo, run: "run_x", ...full })
})
