import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "../../../tests/helpers/lock-test.ts"
import { withRepoPathGit } from "../../../tests/helpers/repo-path-test.ts"
import {
  assignedWorkId,
  claimAssignment,
  hashDocument,
  inputBucket,
  measureInput,
  recoverAssignment,
  releaseStalePending,
  restoreFirstInput,
  settleAssignment,
  STALE_START_MS,
  workAssignments,
} from "./work-assignment.ts"
import { currentRunner, withRun } from "../proc.ts"
import { launch } from "../../../tests/fixtures/routing-fakes.ts"
import type { RoutingAllocation } from "./work-assignments.schema.ts"

function sample(files: string[], todos = 1, extra = ""): string {
  return [
    "# 시나리오",
    `담당: ${files.map((file) => `\`${file}\``).join(", ")}`,
    extra,
    "## 할 일",
    ...Array.from({ length: todos }, (_, i) => `${i + 1}. 작업`),
    "   - 하위 참고",
    "참고 [설명](docs/other.md)",
    "~~~",
    "1. 예제",
    "~~~",
    "## 완료 기준",
  ].join("\n")
}

test("할 일과 예상 파일의 경계값으로 작음, 중간, 큼을 구분한다", () => {
  assert.deepEqual(
    [
      [4, 8],
      [4, 9],
      [5, 12],
      [5, 13],
      [6, 2],
    ].map(([todos, files]) => inputBucket(todos, files)),
    ["small", "medium", "medium", "large", "large"],
  )
})

test("중복과 하위 참고를 빼고 인계 계획의 모든 단계에서 서로 다른 변경 파일을 센다", () => {
  const root = "/tmp/work-assignment-size"
  const dir = "/tmp/orch/data/sample/plan/pr-1"
  const text = sample(["src/a.ts:10", "./src/a.ts", "src/group/"], 4, `계획은 [인계본](${dir}/index.json) 에서 읽는다.`).replace("src/group/`", "src/group/` [참고](`other.ts`)")
  const table = (files: string[]) => ["## 변경 파일", "| 파일 | 변경 |", "| --- | --- |", ...files.map((file) => `| \`${file}\` | 신규 |`)].join("\n")
  const documents = new Map([
    [join(dir, "index.json"), JSON.stringify({ total_phases: 2, phases: [{ file: "phase-01.md" }, { file: "phase-02.md" }] })],
    [join(dir, "phase-01.md"), table(["src/group/a.ts", "src/group/a.ts:1"])],
    [join(dir, "phase-02.md"), table(Array.from({ length: 8 }, (_, i) => `lib/file-${i}.ts`))],
  ])
  const read = (name: string) => {
    if (!documents.has(name)) throw new Error("없는 문서")
    return documents.get(name)!
  }
  const size = measureInput(root, "spec.md", text, read, () => undefined)
  assert.deepEqual([size.todo_count, size.owned_file_count, size.planned_file_count, size.bucket], [4, 2, 9, "medium"])
  assert.equal(size.sources.spec?.sha256, hashDocument(text))
  assert.equal(size.sources.plan?.length, documents.size)
  documents.delete(join(dir, "phase-02.md"))
  assert.equal(measureInput(root, "spec.md", text, read).reason, "plan_unverified")
  assert.equal(measureInput(root, "spec.md", sample(["src/group/"])).reason, "scope_unverified")
  assert.deepEqual(measureInput(root, "spec.md", sample([], 0)).bucket, "small")
  assert.equal(measureInput(root, "spec.md", sample([], 0, "계획 `tasks/a/`와 `tasks/b/`")).reason, "plan_ambiguous")
})

test("동시 요청은 한 번만 시작하고 실패와 복구, 재시도에도 처음의 입력을 유지한다", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "work-assignment-"))
  const prior = process.env.ORCH_DIR
  process.env.ORCH_DIR = join(repo, ".orch")
  t.after(() => {
    if (prior === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = prior
    rmSync(repo, { recursive: true, force: true })
  })
  await withRepoPathGit(async () => {
    const at = "2026-12-16T00:00:00Z"
    const request = { spec: join(repo, "spec.md"), text: sample(["src/a.ts"]), worktree: repo, branch: "feat/a", task: null, previous: null, at }
    const baseline = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
    const challenger = { ...baseline, effort: "high" }
    const allocation: RoutingAllocation = { kind: "challenger", default: baseline, selected: challenger, reason: "challenger_draw", policy_version: 1, approval_version: "old-version" }
    let picks = 0
    const allocate = () => {
      picks++
      return allocation
    }
    const claims = await Promise.all([claimAssignment(repo, request, allocate), claimAssignment(repo, request, allocate)])
    const accepted = claims.find((claim) => claim && claim !== "pending")
    assert.ok(accepted && accepted !== "pending")
    assert.equal(claims.filter((claim) => claim === "pending").length, 1)
    assert.equal(picks, 1)
    assert.deepEqual(workAssignments(repo)[0].allocation, allocation)
    await settleAssignment(repo, accepted, { task: null, dispatch: null, startedAt: null })
    const rejected = await claimAssignment(repo, request, () => assert.fail("거절 뒤 새로 뽑지 않아야 한다"))
    assert.ok(rejected && rejected !== "pending")
    assert.deepEqual(rejected.allocation, allocation)
    assert.equal(workAssignments(repo)[0].first_started_at, undefined)
    await settleAssignment(repo, rejected, { task: "task_a", dispatch: "ctx_failed", startedAt: null })
    assert.equal(workAssignments(repo)[0].first_started_at, undefined)
    const retried = await claimAssignment(repo, { ...request, task: "task_a", previous: "ctx_failed", text: sample(["a.ts"], 6) })
    assert.ok(retried && retried !== "pending")
    assert.equal(retried.work_id, accepted.work_id)
    assert.deepEqual(retried.allocation, allocation)
    assert.equal(await recoverAssignment(repo, { ...request, task: "task_other", dispatch: "ctx_other", at }), undefined)
    const key = await recoverAssignment(repo, { ...request, task: "task_a", dispatch: "ctx_started", at })
    assert.equal(key, accepted.work_id)
    assert.equal(assignedWorkId(repo, null, "task_a"), key)
    assert.equal(workAssignments(repo)[0].first_started_at, at)
    assert.equal(workAssignments(repo)[0].input_size.bucket, "small")
    assert.equal(await claimAssignment(repo, { ...request, at: "2026-12-17T00:00:00Z" }, allocate), "pending")
    assert.equal(picks, 1)
    const next = await claimAssignment(repo, { ...request, spec: join(repo, "another.md") })
    assert.ok(next && next !== "pending" && next.work_id !== key)
  })
})

test("오래된 시작 표시는 시간대만 다른 살아 있는 주인이면 두고, 명령줄이 다른 프로세스가 pid 를 받았으면 푼다", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "work-assignment-owner-"))
  const prior = process.env.ORCH_DIR
  process.env.ORCH_DIR = join(repo, ".orch")
  t.after(() => {
    if (prior === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = prior
    rmSync(repo, { recursive: true, force: true })
  })
  // 이 프로세스의 시작 시각과 명령줄만 바꿔 답한다
  const seenAs = <T>(line: string, action: () => T): T => {
    const rest = currentRunner()
    return withRun((argv, opts) => (argv.includes("lstart=") && argv.includes(String(process.pid)) ? { code: 0, stdout: `${line}\n`, stderr: "", timedOut: false } : rest(argv, opts)), action)
  }
  await withRepoPathGit(async () => {
    const at = "2026-12-16T00:00:00Z"
    const request = { spec: join(repo, "spec.md"), text: sample(["src/a.ts"]), worktree: repo, branch: "feat/a", task: null, previous: null, at }
    const later = Date.parse(at) + 2 * STALE_START_MS
    const claim = await seenAs("Mon Dec 14 09:00:00 2026 node launch-worker.ts", () => claimAssignment(repo, request))
    assert.ok(claim && claim !== "pending")
    const kept = await seenAs("Mon Dec 14 00:00:00 2026 node launch-worker.ts", () => releaseStalePending(repo, request, async () => assert.fail("주인이 살아 있으면 조회하지 않아야 한다"), later))
    assert.match(JSON.stringify(kept), /아직 돈다/)
    assert.equal(workAssignments(repo)[0].pending?.token, claim.token)
    const released = await seenAs("Mon Dec 14 00:00:00 2026 node other.ts", () => releaseStalePending(repo, request, async () => ({ clear: true }), later))
    assert.deepEqual(released, { released: true })
    assert.equal(workAssignments(repo)[0].pending, undefined)
  })
})

test("최초 실행에 묶인 내용 해시로만 보존 지시서를 복원한다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "work-assignment-source-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const path = join(repo, "archive/spec.md")
  mkdirSync(dirname(path))
  const text = sample(["first.ts"])
  writeFileSync(path, text)
  const first = launch({ first_input: { source: "documents", version: 1, dispatch: "ctx_a", plan_linked: false, spec: { path, sha256: hashDocument(text) }, plan: [] } })
  assert.equal(restoreFirstInput(repo, first).bucket, "small")
  writeFileSync(path, sample(["changed.ts"], 6))
  assert.equal(restoreFirstInput(repo, first).reason, "document_version_unverified")
  assert.equal(restoreFirstInput(repo, launch({ spec_todos: 1, spec_files: 1 })).reason, "initial_version_missing")
})

// 배정 기록만 쓰는 임시 저장소에서 부른다
async function inAssignments(t: { after(fn: () => void): void }, body: (repo: string) => Promise<void>): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), "work-assignment-"))
  const prior = process.env.ORCH_DIR
  process.env.ORCH_DIR = join(repo, ".orch")
  t.after(() => {
    if (prior === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = prior
    rmSync(repo, { recursive: true, force: true })
  })
  await withRepoPathGit(() => body(repo))
}
const asked = (repo: string, extra: Partial<Parameters<typeof claimAssignment>[1]> = {}) => ({
  spec: join(repo, "spec.md"),
  text: sample(["src/a.ts"]),
  worktree: join(repo, "wt"),
  branch: "feat/a",
  task: null,
  previous: null,
  at: new Date().toISOString(),
  ...extra,
})

test("작업 id 없는 옛 기록의 Task 를 다시 띄우는 요청도 앞 시작이 확인 중이면 막고, 그 시작을 정리하면 다시 받는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo, { task: "task_1", previous: "ctx_old" })
    const first = await claimAssignment(repo, request)
    assert.ok(first && first !== "pending")
    assert.equal(await claimAssignment(repo, request), "pending")
    const held = await releaseStalePending(repo, request, () => assert.fail("방금 시작한 표시는 조회하지 않는다"))
    assert.match(held.released ? "" : held.reason, /확인 중이다/)
    assert.equal(workAssignments(repo).length, 1)
    // 다른 Task 는 막지 않는다
    assert.notEqual(await claimAssignment(repo, asked(repo, { task: "task_2", previous: "ctx_x", worktree: join(repo, "wt2") })), "pending")
    await settleAssignment(repo, first, { task: null, dispatch: null, startedAt: null })
    assert.notEqual(await claimAssignment(repo, request), "pending")
  })
})

test("다른 지시서라도 같은 워크트리에 지금 띄우는 중이면 막고, 그 띄우기가 죽었거나 다른 워크트리면 받는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const other = asked(repo, { spec: join(repo, "other.md") })
    const first = await claimAssignment(repo, asked(repo))
    assert.ok(first && first !== "pending")
    assert.equal(await claimAssignment(repo, other), "pending")
    const held = await releaseStalePending(repo, other, () => assert.fail("남의 시작은 조회해서 풀지 않는다"))
    assert.match(held.released ? "" : held.reason, /spec\.md.*이 워크트리.*띄우는 중/)
    assert.notEqual(await claimAssignment(repo, asked(repo, { spec: join(repo, "third.md"), worktree: join(repo, "wt2") })), "pending")
    // 확인하지 못한 표시만 남기고 끝난 띄우기는 다른 지시서를 막지 않는다
    const file = join(repo, ".orch/state/work-assignments.json")
    const rows = workAssignments(repo)
    rows[0].pending!.owner = { pid: 2 ** 22 + 1, identity: "Thu Dec 24 00:00:00 2026 node" }
    writeFileSync(file, JSON.stringify(rows))
    assert.notEqual(await claimAssignment(repo, other), "pending")
  })
})
