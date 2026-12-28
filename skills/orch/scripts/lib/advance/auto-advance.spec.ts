// 자동 진행 확인(checkAdvance)이 항목에서 제외한 PR 을 다루는 규칙. 나머지 판정은 board/board-auto-check.spec.ts 가 명령으로 본다.
// git 과 GitHub 는 메모리 가짜, Orca 는 빈 worker 목록으로 답하고 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withMemorySpec, writeMemorySpec } from "../../../tests/fixtures/github-spec.ts"
import { callIn } from "../../../tests/helpers/queue-world.ts"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { setRecord, updateFollowState } from "../board/board-follow-state.ts"
import { main as boardEdit } from "../../board/board-edit.ts"
import { main as autoCheck } from "../../board/auto-check.ts"
import { checkAdvance } from "./auto-advance.ts"
import { boardReadySteps } from "./step-ready.ts"

function setup(t: TestContext) {
  const root = tempDir("lib-auto-advance-", t)
  const repo = join(root, "repo")
  mkdirSync(join(repo, "plan"), { recursive: true })
  mkdirSync(join(repo, ".orch"))
  const git = new MemoryGit()
  git.run(["init", "-q", "-b", "main", repo])
  const memory = join(root, "github.json")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCH_DIR: join(repo, ".orch"),
    ORCH_MACHINE_DIR: join(root, "machine"),
    ORCA: "orca",
    GH: join(root, "no-gh"),
    ORCH_GH_CACHE: "0",
    GITHUB_MEMORY: memory,
  }
  const bins = {
    orca: `require('node:fs').writeSync(1, JSON.stringify({ ok: true, result: { workers: [] } }))`,
    git: (argv: string[], opts: { cwd?: string }) => git.run(argv.slice(1), opts),
  }
  const inside = async <T>(work: () => T): Promise<T> => {
    let got: { value: T } | undefined
    const result = await callIn(
      () =>
        withMemorySpec(env, () => {
          got = { value: work() }
          return 0
        }),
      env,
      bins,
      { cwd: repo },
    )
    assert.ok(got, result.stderr)
    return got.value
  }
  const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, status: "doing", branch: "feat/a", pr: 12, details: ["1. [auto] 다음 (계획: plan)"], ...extra })
  return {
    put: (...items: unknown[]) => writeFileSync(join(repo, ".orch/board.json"), JSON.stringify({ items })),
    item,
    open: (...prs: { number: number; headRefName: string }[]) => writeMemorySpec(memory, { state: {}, lists: [{ query: { state: "open" }, rows: prs }] }),
    ignore: (id: string, pr: string) => inside(() => updateFollowState(repo, (state) => setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null }))),
    // orch board 의 명령을 부르고 첫 줄을 낸다
    board: async (...args: string[]) => {
      const result = await callIn(() => withMemorySpec(env, () => (args[0] === "auto-check" ? autoCheck(args.slice(1)) : boardEdit(args))), env, bins, { cwd: repo })
      return result.stdout.split("\n")[0] || result.stderr
    },
    // 다음 단계 알림이 본 바쁨
    busy: (id: string) =>
      inside(() => boardReadySteps(repo, { paths: new Set(), dispatches: new Set() }, new Map(), [{ number: "12", branch: "feat/a" }]).find((row) => row.id === id && row.key === undefined)?.busy),
    // 다음 단계 알림이 고른 줄
    ready: (id: string) => inside(() => boardReadySteps(repo, { paths: new Set(), dispatches: new Set() }, new Map(), []).find((row) => row.id === id && row.key === undefined)),
    verdict: (id: string) =>
      inside(() => {
        const { verdict } = checkAdvance(repo, id, { run: "R" })
        return verdict.ok ? "ok" : verdict.reason
      }),
  }
}

const BUSY = "worker 나 열린 PR 이 있다"

test("항목에서 제외한 PR 이 열려 있어도 바쁘다고 보지 않고, 같은 PR 이 걸린 다른 항목은 전처럼 막는다", async (t) => {
  const c = setup(t)
  c.put(c.item("a"), c.item("b"))
  c.open({ number: 12, headRefName: "feat/a" })
  assert.equal(await c.verdict("a"), BUSY)
  await c.ignore("a", "12")
  assert.equal(await c.verdict("a"), "ok")
  assert.equal(await c.verdict("b"), BUSY)
  c.open({ number: 12, headRefName: "feat/a" }, { number: 13, headRefName: "feat/a" })
  assert.equal(await c.verdict("a"), BUSY, "제외하지 않은 PR 은 그대로 막는다")
})

test("되돌린 PR 의 연결 기록은 제외로 보지 않는다", async (t) => {
  const c = setup(t)
  c.put(c.item("a", { "auto-undone": ["12"] }))
  c.open({ number: 12, headRefName: "feat/a" })
  await c.ignore("a", "12")
  assert.equal(await c.verdict("a"), BUSY)
})

for (const [name, command, extra] of [
  ["pr-row --move", ["pr-row", "a", "1", "--move", "12"], { "pr-rows": [{ id: "r1", number: 1, name: "저장", requirements: [], after: [], status: "계획 전", prs: [] }] }],
  ["step text --on", ["step", "a", "2", "text", "2. 화면 반영", "--on", "12 merge"], {}],
  ["add-step --on", ["add-step", "a", "화면 반영", "--on", "12 merge"], {}],
] as const) {
  test(`orch board ignore 로 뺀 PR 을 ${name} 로 다시 걸면 항목이 다시 바쁘다`, async (t) => {
    const c = setup(t)
    c.put(c.item("a", { details: ["1. [auto] 다음 (계획: plan)", "2. 화면 확인"], ...extra }))
    c.open({ number: 12, headRefName: "feat/a" })
    const check = () => c.board("auto-check", "a", "--run", "R")
    assert.equal(await check(), `AUTO-REJECT a 1 ${BUSY}`)
    assert.equal(await c.busy("a"), true)
    assert.equal(await c.board("ignore", "a", "12"), "BOARD-IGNORE a PR #12")
    assert.match(await check(), /^AUTO-OK a 1 /)
    assert.equal(await c.busy("a"), false)
    assert.match(await c.board(...command), /PR #12 의 제외를 풀었다$/)
    assert.equal(await check(), `AUTO-REJECT a 1 ${BUSY}`)
    assert.equal(await c.busy("a"), true)
  })
}

test("남은 구현 때문에 열린 verify 줄 뒤의 다음 차수 줄을 자동 진행이 알린다", async (t) => {
  const c = setup(t)
  c.put(c.item("a", { details: ["1. 기능 verify", "2. [auto] 기능 implementation 2/2"] }))
  c.open()
  const got = await c.ready("a")
  assert.equal(got?.step, "2. [auto] 기능 implementation 2/2")
})
