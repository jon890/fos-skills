import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { test } from "../../../tests/helpers/lock-test.ts"
import { withRepoPathGit } from "../../../tests/helpers/repo-path-test.ts"
import { realPath } from "../fs.ts"
import {
  assignedWorkId,
  claimAssignment,
  hashDocument,
  inputBucket,
  measureInput,
  reconcileWaitingAssignments,
  recoverAssignment,
  releaseStalePending,
  rememberAssignmentReceipt,
  sameSpecKey,
  restoreFirstInput,
  settleAssignment,
  STALE_START_MS,
  type AssignmentClaim,
  workAssignments,
} from "./work-assignment.ts"
import { currentRunner, withRun } from "../proc.ts"
import { launch } from "../../../tests/fixtures/routing-fakes.ts"
import { workSpec } from "../../../tests/fixtures/verification-specs.ts"
import type { PendingStart, RoutingAllocation } from "./work-assignments.schema.ts"
import { launchHistory, recordHistory } from "./launch-history.ts"
import { recordLaunch } from "./launched.ts"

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

test("폴더를 담당으로 적은 지시서는 할 일 4개까지 작음, 6개까지 중간, 7개부터 큼이고 근거를 남긴다", () => {
  const measure = (todos: number) => measureInput("/tmp/work-assignment-size", "spec.md", sample(["src/group/"], todos), undefined, () => "directory")
  assert.deepEqual(
    [4, 5, 6, 7].map((todos) => measure(todos).bucket),
    ["small", "medium", "medium", "large"],
  )
  const size = measure(6)
  assert.deepEqual([size.bucket_basis, size.reason, size.todo_count, size.owned_file_count], ["todos", "scope_unverified", 6, null])
})

test("파일 수를 아는 지시서의 등급은 그대로이고 할 일 수로 정했다는 근거가 없다", () => {
  const size = measureInput("/tmp/work-assignment-size", "spec.md", sample(["src/a.ts"], 6), undefined, () => "file")
  assert.deepEqual([size.owned_file_count, size.bucket, size.bucket_basis, size.reason], [1, "large", undefined, undefined])
})

test("할 일 수를 모르거나 계획이 둘 이상인 지시서는 등급이 없다", () => {
  const measure = (text: string) => measureInput("/tmp/work-assignment-size", "spec.md", text, undefined, () => "directory")
  const plans = sample(["src/group/"], 2, "계획 `tasks/a/`와 `tasks/b/`")
  for (const [text, reason] of [
    [sample(["src/group/"]).replace("## 할 일", "참고"), "scope_unverified"],
    // 소제목이나 문단으로 적은 할 일은 0개로 센다
    [sample(["src/group/"], 0), "scope_unverified"],
    [plans, "plan_ambiguous"],
  ]) {
    const size = measure(text)
    assert.deepEqual([size.reason, size.bucket, size.bucket_basis], [reason, null, undefined], reason)
  }
})

test("계획이나 담당 파일을 끝까지 확인하지 못하면 파일 수를 비우고 할 일 수만으로 등급을 정한다", () => {
  const dir = "/tmp/orch/data/sample/plan/pr-1"
  const changes = (file: string) => `## 변경 파일\n| 파일 | 변경 |\n| --- | --- |\n| \`${file}\` | 신규 |`
  const measure = (text: string, plan: { total?: number; phases?: string[]; second?: string } = {}) => {
    const phases = plan.phases ?? ["phase-01.md", "phase-02.md"]
    const documents: Record<string, string> = {
      "index.json": JSON.stringify({ total_phases: plan.total ?? phases.length, phases: phases.map((file) => ({ file })) }),
      "phase-01.md": changes("src/group/a.ts"),
      "phase-02.md": plan.second ?? changes("src/b.ts"),
    }
    return measureInput(
      "/tmp/work-assignment-size",
      "spec.md",
      text,
      (path) => documents[path.slice(dir.length + 1)],
      (path) => (path === "src/folder" ? "directory" : undefined),
    )
  }
  const linked = (file: string) => sample([file], 1, `계획은 [인계본](${dir}/index.json) 과 [첫 단계](${dir}/phase-01.md) 에서 읽는다.`)
  // 같은 계획을 두 번 가리켜도 계획 하나로 센다
  assert.equal(measure(linked("src/group/")).bucket, "small")
  for (const [name, plan] of [
    ["단계 수가 목록과 다르다", { total: 3 }],
    ["같은 단계가 두 번 있다", { phases: ["phase-01.md", "phase-01.md"] }],
    ["변경 파일 절이 없는 단계가 있다", { second: "# 둘째 단계" }],
    ["변경 파일을 폴더로만 적었다", { second: changes("src/b/") }],
    ["변경 파일이 저장소 밖이다", { second: changes("../b.ts") }],
  ] as const) {
    const size = measure(linked("src/a.ts"), plan)
    assert.deepEqual([size.reason, size.bucket, size.bucket_basis], ["plan_unverified", "small", "todos"], name)
  }
  // 이름만 비슷한 폴더의 변경 파일을 담당으로 세지 않는다
  for (const file of ["src/gro/", "src/folder", "src/*.ts", "../a.ts"]) {
    const size = measure(linked(file))
    assert.deepEqual([size.reason, size.owned_file_count, size.bucket, size.bucket_basis], ["scope_unverified", null, "small", "todos"], file)
  }
  // push 하지 않는 지시서는 머리에 paths 를 적지 않아도 된다. 형식이 틀린 머리는 담당을 믿지 않는다
  for (const text of [workSpec("feat/a", null), "---\nboard: 틀림\n---\n## 할 일\n1. 작업"]) {
    const headed = measure(text)
    assert.deepEqual([headed.owned_file_count, headed.bucket_basis], [null, "todos"], text)
  }
  const unowned = measure(sample(["src/a.ts"]).replace("담당:", "참고"))
  assert.deepEqual([unowned.reason, unowned.bucket_basis], ["spec_unmeasurable", "todos"])
  assert.equal(measure(sample(["src/a.ts"]).replace("## 할 일", "참고")).bucket, null)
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

type Asked = Parameters<typeof claimAssignment>[1]
const START = "2026-12-16T00:00:00.000Z"

async function claimed(repo: string, request: Asked): Promise<AssignmentClaim> {
  const claim = await claimAssignment(repo, request)
  assert.ok(claim && claim !== "pending", `${request.spec} 의 시작을 받지 못했다`)
  return claim
}

// 저장된 마지막 표시를 고친다. 기본은 띄운 프로세스가 죽은 채 오래 남은 표시다
function leave(repo: string, edit: Partial<PendingStart> = {}): void {
  const rows = workAssignments(repo)
  Object.assign(rows.at(-1)!.pending!, { at: START, owner: { pid: 2 ** 22 + 1, identity: "Thu Dec 24 00:00:00 2026 node" }, ...edit })
  writeFileSync(join(repo, ".orch/state/work-assignments.json"), JSON.stringify(rows))
}

const receiptOf = (request: Asked, dispatch: string, task: string | null) => launch({ dispatch, task, run: "run_a", worktree: request.worktree, spec: request.spec, branch: request.branch, at: START })

// 살아 있는 이 프로세스의 정보를 ps 가 읽지 못한다
function withoutPs<T>(action: () => T): T {
  const rest = currentRunner()
  return withRun((argv, opts) => (argv.includes("lstart=") ? { code: 1, stdout: "", stderr: "ps: 실패", timedOut: false } : rest(argv, opts)), action)
}

// worker-show, terminal read, terminal list 에 정한 답을 하는 가짜 orca. 답이 문자열이면 그 코드로 거절하고, 답이 없으면 연결 실패다.
// terminals 를 주지 않으면 터미널 목록은 모두 에이전트가 없는 셸이다. Orca 1.4.323 은 셸이면 agentIdentity 칸을 빼고 답한다
type OrcaReply = Record<string, unknown> | string | undefined
const terminalsOf = (agentIdentity?: string | null) => ({ terminals: ["term_1", "term_2", "term_3"].map((handle) => ({ handle, agentIdentity, connected: true })) })

function withOrca<T>(replies: { show?: OrcaReply; screen?: OrcaReply; terminals?: OrcaReply }, action: () => T): T {
  const rest = currentRunner()
  const listed = "terminals" in replies ? replies.terminals : terminalsOf()
  return withRun((argv, opts) => {
    const terminal = argv[1] === "terminal" ? argv[2] : null
    const reply = argv[2] === "worker-show" ? replies.show : terminal === "read" ? replies.screen : terminal === "list" ? listed : null
    if (reply === null) return rest(argv, opts)
    if (reply === undefined) return { code: 1, stdout: "", stderr: "연결 실패", timedOut: false }
    const body = typeof reply === "string" ? { ok: false, error: { code: reply, message: "거절" } } : { ok: true, result: reply }
    return { code: body.ok ? 0 : 1, stdout: JSON.stringify(body), stderr: "", timedOut: false }
  }, action)
}

const screenOf = (...tail: string[]) => ({ terminal: { tail } })

test("처음 시작을 확인하지 못한 작업도 실패하지 않은 실행이 하나라도 있으면 같은 지시서를 다시 띄우지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    recordHistory(repo, receiptOf(request, "ctx_old", "task_old"))
    await settleAssignment(repo, await claimed(repo, request), { task: "task_1", dispatch: "ctx_1", startedAt: null })
    await settleAssignment(repo, await claimed(repo, request), { task: "task_1", dispatch: "ctx_2", startedAt: START })
    const [row] = workAssignments(repo)
    assert.deepEqual([row.input_size.reason, row.input_size.bucket, row.first_started_at], ["first_dispatch_unverified", null, undefined])
    assert.equal(await claimAssignment(repo, request), "pending")
  })
})

test("같은 지시서와 브랜치라도 보드 항목이나 단계, PR 줄이 다르면 다른 작업이라 앞 작업이 막지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const text = (id: string, step: number, row: number) => `보드 항목 id: \`${id}\`\n자동 진행 단계: ${step}\nPR 줄: ${row}\n${sample(["src/a.ts"])}`
    const requests = [text("item-1", 1, 1), text("item-1", 2, 1), text("item-1", 1, 2), text("item-2", 1, 1)].map((body) => asked(repo, { text: body }))
    // 지시서에 항목이 없으면 띄우기가 찾은 보드 항목으로 가린다
    requests.push(asked(repo), asked(repo, { boardItem: "item-3" }))
    for (const [index, request] of requests.entries()) {
      await settleAssignment(repo, await claimed(repo, request), { task: `task_${index}`, dispatch: `ctx_${index}`, startedAt: START })
      assert.equal(await claimAssignment(repo, request), "pending", String(index))
    }
    assert.equal(workAssignments(repo).length, requests.length)
  })
})

test("띄우기가 끝나 결과를 기다리는 표시와 원격에서 시작하는 표시는 같은 워크트리 경로의 다른 지시서를 막지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    for (const [name, first, second] of [
      ["receipt", {}, {}],
      ["remote", { remote: true }, {}],
      ["local", {}, { remote: true }],
    ] as const) {
      const worktree = join(repo, name)
      const request = asked(repo, { spec: join(repo, `${name}.md`), worktree, ...first })
      const claim = await claimed(repo, request)
      if (name === "receipt") await rememberAssignmentReceipt(repo, claim, receiptOf(request, "ctx_1", "task_1"))
      await claimed(repo, asked(repo, { spec: join(repo, `${name}-other.md`), worktree, ...second }))
    }
  })
})

test("워크트리를 링크로 가리켜도 지금 띄우는 중인 같은 폴더의 다른 지시서를 막는다", async (t) => {
  await inAssignments(t, async (repo) => {
    for (const [name, first, second] of [
      ["a", "link", "real"],
      ["b", "real", "link"],
    ]) {
      mkdirSync(join(repo, `${name}-real`))
      symlinkSync(join(repo, `${name}-real`), join(repo, `${name}-link`))
      await claimed(repo, asked(repo, { spec: join(repo, `${name}.md`), worktree: join(repo, `${name}-${first}`) }))
      assert.equal(await claimAssignment(repo, asked(repo, { spec: join(repo, `${name}-other.md`), worktree: join(repo, `${name}-${second}`) })), "pending", `${first} 다음 ${second}`)
    }
  })
})

test("띄운 프로세스의 정보를 읽지 못하면 살아 있는 것으로 보고 다른 지시서를 막고 오래된 표시도 풀지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    // 자기 정보를 읽지 못해도 배정은 기록한다
    await withoutPs(() => claimed(repo, asked(repo)))
    assert.deepEqual(workAssignments(repo)[0].pending?.owner, { pid: process.pid, identity: null })
    leave(repo, { owner: { pid: process.pid, identity: "Mon Dec 14 00:00:00 2026 node launch-worker.ts" } })
    await withoutPs(async () => {
      assert.equal(await claimAssignment(repo, asked(repo, { spec: join(repo, "other.md") })), "pending")
      const held = await releaseStalePending(repo, asked(repo), async () => assert.fail("주인을 확인하지 못했으면 조회하지 않는다"))
      assert.match(JSON.stringify(held), /아직 돈다/)
    })
  })
})

test("다른 띄우기가 배정 기록의 잠금을 놓지 않으면 시작을 허락하지 않고 실패로 알린다", async (t) => {
  await inAssignments(t, async (repo) => {
    await claimed(repo, asked(repo))
    const lock = join(repo, ".orch/state/work-assignments.lock")
    writeFileSync(lock, `${process.pid}\n`)
    // 시각을 부를 때마다 기한을 넘겨 실제로 기다리지 않는다
    let now = Date.parse(START)
    const clock = t.mock.method(Date, "now", () => (now += 60_000))
    try {
      await assert.rejects(claimAssignment(repo, asked(repo, { spec: join(repo, "other.md"), worktree: join(repo, "wt2") })), /잠금 시간 초과/)
    } finally {
      clock.mock.restore()
    }
    assert.equal(workAssignments(repo).length, 1)
  })
})

test("dispatch 를 받은 표시는 그 실행을 조회하지 못하거나 확인하는 사이 받았으면 풀지 않고, Task 를 모르는 영수증만 온 표시는 시간이 지나면 푼다", async (t) => {
  await inAssignments(t, async (repo) => {
    const clear = async () => ({ clear: true }) as const
    for (const [name, task, during] of [
      ["early", "task_1", false],
      ["during", "task_2", true],
      ["taskless", null, false],
    ] as const) {
      const request = asked(repo, { spec: join(repo, `${name}.md`), worktree: join(repo, name) })
      const claim = await claimed(repo, request)
      leave(repo)
      const answer = () => rememberAssignmentReceipt(repo, claim, receiptOf(request, `ctx_${name}`, task))
      if (!during) await answer()
      const check = await withOrca({}, () =>
        releaseStalePending(repo, request, async () => {
          if (during) await answer()
          return clear()
        }),
      )
      assert.equal(check.released, task === null, `${name}: ${JSON.stringify(check)}`)
      if (name === "early") assert.match(JSON.stringify(check), /ctx_early 의 결과를 상주 루프가 정리할 때까지/)
      assert.equal(workAssignments(repo).at(-1)!.pending?.receipt?.dispatch, task === null ? undefined : `ctx_${name}`, name)
    }
  })
})

test("표시가 풀린 뒤 늦게 돌아온 옛 띄우기의 결과는 새로 띄우는 중인 표시를 지우거나 바꾸지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    const late = await claimed(repo, request)
    leave(repo)
    assert.deepEqual(await releaseStalePending(repo, request, async () => ({ clear: true })), { released: true })
    const current = await claimed(repo, request)
    await rememberAssignmentReceipt(repo, late, receiptOf(request, "ctx_late", "task_late"))
    assert.equal(await settleAssignment(repo, late, { task: "task_late", dispatch: "ctx_late", startedAt: START }), undefined)
    const [row] = workAssignments(repo)
    assert.deepEqual([row.pending?.token, row.pending?.receipt, row.dispatches], [current.token, undefined, []])
  })
})

for (const [name, worker, started] of [
  ["이미 끝까지 일했으면", { dispatchStatus: "completed" }, true],
  ["일하고 있으면", { dispatchStatus: "dispatched", workerState: "working" }, true],
  ["지시를 받을 준비가 됐으면", { dispatchStatus: "dispatched", workerState: "ready" }, true],
  ["일을 마친 상태만 보이면", { dispatchStatus: "dispatched", workerState: "succeeded" }, true],
  ["취소됐으면", { dispatchStatus: "canceled" }, false],
] as const) {
  test(`결과를 기다리던 실행이 ${name} 표시를 정리하고 ${started ? "같은 작업을 다시 띄우지 않는다" : "다시 띄울 수 있게 한다"}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await rememberAssignmentReceipt(repo, await claimed(repo, request), { ...receiptOf(request, "ctx_1", "task_1"), run: null })
      await reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [{ dispatchId: "ctx_1", taskId: "task_1", ...worker }] }))
      const [row] = workAssignments(repo)
      assert.deepEqual([row.pending, row.first_dispatch], [undefined, started ? "ctx_1" : undefined])
      assert.equal(launchHistory(repo).length, started ? 1 : 0)
      assert.equal((await claimAssignment(repo, request)) === "pending", started)
    })
  })
}

const LOST = { dispatchId: "ctx_1", taskId: "task_1", dispatchStatus: "dispatched", workerState: "abandoned" }
const BUSY = screenOf("• Working (3s • esc to interrupt)")

for (const [name, worker, screen, kept, started] of [
  ["버려진 채 끊겼으면", {}, undefined, false, false],
  ["멈춘 채 끊겼으면", { workerState: "stopped" }, undefined, false, false],
  ["끊겼고 터미널도 없으면", { agentTerminalHandle: "term_1" }, "terminal_not_found", false, false],
  ["끊겼고 화면도 일하고 있지 않으면", { agentTerminalHandle: "term_1" }, screenOf("$ "), false, false],
  ["끊긴 것으로 보여도 일하는 상태면", { dispatchStatus: "running" }, undefined, false, true],
  ["끊긴 것으로 보여도 성공으로 끝났으면", { projection: { outcome: "succeeded" } }, undefined, false, true],
  ["끊긴 것으로 보여도 화면이 작업 중이면", { resource: { terminalHandle: "term_1" } }, BUSY, false, true],
  ["끊긴 것으로 보여도 화면이 사람의 선택을 기다리면", { agentTerminalHandle: "term_1" }, screenOf("Do you want to proceed?", "❯ 1. Yes"), true, false],
  ["끊긴 것으로 보여도 화면을 읽지 못하면", { agentTerminalHandle: "term_1" }, undefined, true, false],
  ["아직 살아 있으면", { workerState: "starting" }, undefined, true, false],
  ["상태를 모르면", { workerState: "새 상태" }, undefined, true, false],
  ["dispatch 상태가 없으면", { dispatchStatus: undefined }, undefined, true, false],
  ["다른 Task 의 것이면", { taskId: "task_other" }, undefined, true, false],
] as const) {
  test(`결과를 기다리던 실행이 ${name} ${kept ? "표시를 풀지 않는다" : started ? "시작한 것으로 적고 다시 띄우지 않는다" : "표시를 풀어 다시 띄울 수 있게 한다"}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
      await withOrca({ screen }, () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [{ ...LOST, ...worker }] })))
      const [row] = workAssignments(repo)
      assert.deepEqual([!!row.pending, row.first_dispatch, launchHistory(repo).length], [kept, started ? "ctx_1" : undefined, started ? 1 : 0])
      assert.equal((await claimAssignment(repo, request)) === "pending", kept || started)
    })
  })
}

// Orca 의 worker-abandon 은 dispatch 를 failed 로 함께 닫지만 에이전트는 멈추지 않는다
const ABANDONED = { ...LOST, dispatchStatus: "failed", agentTerminalHandle: "term_1" }
const INPUT = (footer: string) => screenOf("⏺ 빌드를 돌렸다.", "─".repeat(20), "❯", "─".repeat(20), `  ⏵⏵ ${footer}`)
const DEAD = { dispatch: { id: "ctx_1", taskId: "task_1", status: "failed" }, observation: { status: "exited" } }

for (const [name, worker, replies, kept, started] of [
  ["배정만 버려지고 화면이 작업 중이면", {}, { screen: BUSY }, false, true],
  ["취소됐어도 화면이 작업 중이면", { dispatchStatus: "canceled" }, { screen: BUSY }, false, true],
  ["배정만 버려지고 화면이 사람의 선택을 기다리면", {}, { screen: screenOf("Do you want to proceed?", "❯ 1. Yes") }, true, false],
  ["배정만 버려지고 화면이 일하고 있지 않으면", {}, { screen: screenOf("$ ") }, false, false],
  ["버려졌고 터미널 응답이 낡았지만 에이전트가 끝난 것이 확인되면", {}, { screen: "terminal_handle_stale", show: DEAD }, false, false],
  ["버려졌고 터미널 응답이 낡았는데 에이전트가 끝난 근거가 없으면", {}, { screen: "terminal_handle_stale", show: { ...DEAD, observation: { status: "running" } } }, true, false],
  ["버려졌고 터미널 응답이 낡았는데 그 실행을 조회하지 못하면", {}, { screen: "terminal_handle_stale" }, true, false],
  ["입력란이 비었어도 백그라운드 작업의 끝을 기다리면", {}, { screen: INPUT("auto mode on · 2 shells · ← 1 agent") }, true, false],
  ["입력란이 비었고 기다리는 작업도 없으면", {}, { screen: INPUT("auto mode on · ← 1 agent") }, false, false],
  ["폴더를 믿을지 묻는 창이 떠 있으면", {}, { screen: screenOf("Do you trust the files in this folder?", "❯ 1. Yes, proceed", "  2. No, exit", "Enter to confirm · Esc to exit") }, true, false],
  ["버려졌고 터미널이 남았는데 어느 터미널인지 모르면", { agentTerminalHandle: null, terminalState: "active" }, {}, true, false],
  ["화면을 그리지 못했다는 답이면", { dispatchStatus: "dispatched" }, { screen: { ...screenOf("$ "), source: "screen-unavailable" } }, true, false],
  ["화면 대신 출력 기록을 답하면", { dispatchStatus: "dispatched" }, { screen: { terminal: { tail: ["$ "], source: "stream" } } }, true, false],
  ["화면 줄이 비었으면", { dispatchStatus: "dispatched" }, { screen: screenOf("", " ") }, true, false],
  ["화면 답에 터미널이 없으면", { dispatchStatus: "dispatched" }, { screen: {} }, true, false],
] as const) {
  test(`결과를 기다리던 실행의 배정이 끊겼을 때 ${name} ${kept ? "표시를 풀지 않는다" : started ? "시작한 것으로 적는다" : "표시를 푼다"}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
      await withOrca(replies, () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [{ ...ABANDONED, ...worker }] })))
      const [row] = workAssignments(repo)
      assert.deepEqual([!!row.pending, row.first_dispatch], [kept, started ? "ctx_1" : undefined])
      assert.equal((await claimAssignment(repo, request)) === "pending", kept || started)
    })
  })
}

// Orca 1.4.323 은 사라진 터미널에 terminal_handle_stale 을, 그 관찰에 missing 을 답한다(버려진 실행 35건 실측). 끝난 근거는 행의 projection 에 있다
for (const [name, terminalState, handle, projection, released] of [
  ["반납되고 끝난 것으로 판정됐으면", "released", "term_1", { liveness: { verdict: "exited" }, stage: { detail: "abandoned" } }, true],
  ["확인할 수 없다는 판정이라도 복구 때 터미널을 잃은 것이면", "retained", "term_1", { liveness: { verdict: "unverifiable" }, stage: { detail: "terminal_missing" } }, true],
  ["터미널 칸이 비었어도 복구 때 터미널을 잃은 것이면", "retained", null, { liveness: { verdict: "unverifiable" }, stage: { detail: "terminal_missing" } }, true],
  ["확인할 수 없다는 판정이고 다른 근거도 없으면", "retained", "term_1", { liveness: { verdict: "unverifiable" }, stage: { detail: "abandoned" } }, false],
] as const) {
  const replies = {
    screen: "terminal_handle_stale",
    show: {
      dispatch: { id: "ctx_1", taskId: "task_1", status: "failed" },
      worker: { state: "abandoned", agentTerminalHandle: handle },
      terminal: { handle, state: terminalState },
      projection,
      observation: { status: "missing" },
    },
  }

  test(`버려진 실행의 터미널이 사라졌고 ${name} 루프가 표시를 ${released ? "푼다" : "풀지 않는다"}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
      const row = { ...ABANDONED, agentTerminalHandle: handle, terminalState, projection }
      await withOrca(replies, () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [row] })))
      assert.equal(!!workAssignments(repo)[0].pending, !released)
      assert.equal((await claimAssignment(repo, request)) === "pending", !released)
    })
  })

  test(`버려진 실행의 터미널이 사라졌고 ${name} 다시 띄울 때 ${released ? "표시를 푼다" : "막고 어느 실행을 어떻게 확인할지 알린다"}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
      leave(repo)
      const check = await withOrca(replies, () => releaseStalePending(repo, request, () => assert.fail("그 실행만 조회한다")))
      assert.equal(check.released, released, JSON.stringify(check))
      if (!check.released) for (const command of ["worker-show", "worker-release"]) assert.match(check.reason, new RegExp(`orca orchestration ${command} --dispatch ctx_1`))
      assert.equal((await claimAssignment(repo, request)) === "pending", !released)
    })
  })
}

// 하위 에이전트 목록이 길어 입력란이 판정하는 줄 밖으로 밀린 화면
const PUSHED = screenOf("⏺ 하위 에이전트에게 맡겼다.", "❯", "─".repeat(20), ...Array.from({ length: 14 }, (_, i) => `  ◯ general-purpose  조사 ${i + 1}`))
const JUST_STARTED = screenOf("$ claude --model opus")

for (const [name, replies, released] of [
  ["하위 에이전트 목록이 길어 입력란이 밀렸고 에이전트 터미널이면", { screen: PUSHED, terminals: terminalsOf("claude") }, false],
  ["띄우는 명령만 보이고 에이전트 터미널이면", { screen: JUST_STARTED, terminals: terminalsOf("claude") }, false],
  ["프롬프트가 ❯ 인 셸에서 띄우는 명령만 보이고 에이전트 터미널이면", { screen: screenOf("❯ claude --model opus"), terminals: terminalsOf("claude") }, false],
  ["화면을 알아보지 못했고 터미널 목록을 읽지 못하면", { screen: PUSHED, terminals: undefined }, false],
  ["화면을 알아보지 못했고 터미널이 목록에 없으면", { screen: PUSHED, terminals: { terminals: [] } }, false],
  ["화면을 알아보지 못했고 터미널 목록이 잘렸으면", { screen: PUSHED, terminals: { ...terminalsOf(), truncated: true } }, false],
  ["화면을 알아보지 못했지만 목록에 에이전트 칸이 없으면", { screen: PUSHED, terminals: terminalsOf() }, true],
  ["화면을 알아보지 못했지만 에이전트 칸이 null 이면", { screen: PUSHED, terminals: terminalsOf(null) }, true],
  ["화면을 알아보지 못했지만 에이전트 칸이 빈 글이면", { screen: PUSHED, terminals: terminalsOf("") }, true],
  ["에이전트가 끝나 셸만 남았으면", { screen: screenOf("$ claude --model opus", "Resume this session with:", "claude --resume 1", "$ "), terminals: terminalsOf() }, true],
  ["터미널이 사라졌으면", { screen: "terminal_not_found", terminals: { terminals: [] } }, true],
] as const) {
  test(`버려진 실행이 ${name} 루프와 다시 띄우기 모두 표시를 ${released ? "푼다" : "풀지 않는다"}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const show = { dispatch: { id: "ctx_1", taskId: "task_1", status: "failed" }, worker: { state: "abandoned", agentTerminalHandle: "term_1" } }
      for (const [spec, settle] of [
        ["loop", () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [ABANDONED] }))],
        ["again", (request: Asked) => releaseStalePending(repo, request, () => assert.fail("그 실행만 조회한다"))],
      ] as const) {
        const request = asked(repo, { spec: join(repo, `${spec}.md`), worktree: join(repo, spec) })
        await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
        leave(repo)
        await withOrca({ ...replies, show }, () => settle(request))
        const row = workAssignments(repo).at(-1)!
        assert.deepEqual([!!row.pending, row.first_dispatch], [!released, undefined], spec)
        assert.equal((await claimAssignment(repo, request)) === "pending", !released, spec)
      }
    })
  })
}

test("끝났는지 확인하지 못해 막을 때 남은 터미널을 누가 쓰는지 확인한 뒤 닫고 반납하게 하고, retained 여도 다시 불러 본 뒤에 새 워크트리로 띄우라고 알린다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
    leave(repo)
    const why = async (handle: string | null) => {
      const show = { dispatch: { id: "ctx_1", taskId: "task_1", status: "failed" }, worker: { state: "abandoned", agentTerminalHandle: handle }, terminal: { state: "active" } }
      const check = await withOrca({ show, screen: PUSHED, terminals: terminalsOf("claude") }, () => releaseStalePending(repo, request, () => assert.fail("그 실행만 조회한다")))
      return check.released ? "" : check.reason
    }
    assert.match(
      await why("term_1"),
      /다른 실행이 다시 쓰거나 사용자가 남긴 터미널이 아닌지 먼저 확인.*orca terminal close --terminal term_1`.*orca orchestration worker-release --dispatch ctx_1`.*`retained` 여도 같은 명령을 한 번 다시.*그래도 막히면 새 워크트리와 새 브랜치/,
    )
    assert.match(await why(null), /worker-show --dispatch ctx_1 --full`.*orca terminal close --terminal <터미널>`.*worker-release/)
  })
})

test("한 터미널의 확인이 틱마다 시간을 넘겨도 다음 틱은 뒤의 표시를 먼저 확인한다", async (t) => {
  await inAssignments(t, async (repo) => {
    for (const id of ["1", "2", "3"]) {
      const request = asked(repo, { spec: join(repo, `spec${id}.md`), branch: `feat/${id}`, worktree: join(repo, `wt${id}`) })
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, `ctx_${id}`, `task_${id}`))
    }
    const rows = ["1", "2", "3"].map((id) => ({ ...ABANDONED, dispatchId: `ctx_${id}`, taskId: `task_${id}`, agentTerminalHandle: `term_${id}` }))
    // slow 의 터미널만 늘 시간을 넘기고 나머지는 셸만 남았다. 확인한 터미널을 순서대로 돌려준다
    const tick = async (...slow: string[]): Promise<string[]> => {
      const reads: string[] = []
      await withOrca({ screen: screenOf("$ ") }, () => {
        const rest = currentRunner()
        return withRun(
          (argv, opts) => {
            if (argv[1] !== "terminal" || argv[2] !== "read") return rest(argv, opts)
            const handle = argv[argv.indexOf("--terminal") + 1]
            reads.push(handle)
            return slow.includes(handle) ? { code: 124, stdout: "", stderr: "", timedOut: true } : rest(argv, opts)
          },
          () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows })),
        )
      })
      return reads
    }
    const held = () => workAssignments(repo).flatMap((row) => (row.pending ? [row.pending.receipt?.dispatch] : []))
    // 둘이 느려도 그 뒤의 셋째는 세 번째 틱 안에 확인하고, 느린 것끼리는 번갈아 확인한다
    assert.deepEqual([await tick("term_1", "term_2"), await tick("term_1", "term_2")], [["term_1"], ["term_2"]])
    assert.deepEqual(
      [await tick("term_1", "term_2"), held()],
      [
        ["term_3", "term_1"],
        ["ctx_1", "ctx_2"],
      ],
    )
    assert.deepEqual(await tick("term_1", "term_2"), ["term_2"])
    assert.deepEqual([await tick(), held()], [["term_1", "term_2"], []])
  })
})

test("터미널 목록이 시간을 넘겨도 나머지 확인을 다음 틱으로 미루고 그 표시를 뒤로 보낸다", async (t) => {
  await inAssignments(t, async (repo) => {
    for (const id of ["1", "2"]) {
      const request = asked(repo, { spec: join(repo, `spec${id}.md`), branch: `feat/${id}`, worktree: join(repo, `wt${id}`) })
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, `ctx_${id}`, `task_${id}`))
    }
    const rows = ["1", "2"].map((id) => ({ ...ABANDONED, dispatchId: `ctx_${id}`, taskId: `task_${id}`, agentTerminalHandle: `term_${id}` }))
    const calls: string[] = []
    await withOrca({ screen: PUSHED }, () => {
      const rest = currentRunner()
      return withRun(
        (argv, opts) => {
          if (argv[1] === "terminal") calls.push(argv[2])
          return argv[1] === "terminal" && argv[2] === "list" ? { code: 124, stdout: "", stderr: "", timedOut: true } : rest(argv, opts)
        },
        () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows })),
      )
    })
    assert.deepEqual(calls, ["read", "list"])
    assert.deepEqual(
      workAssignments(repo).map((row) => !!row.pending?.lookup_timed_out_at),
      [true, false],
    )
  })
})

test("이력에 같은 dispatch 가 있어도 다른 작업의 것이면 이 작업이 시작한 것으로 보지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    const receipt = receiptOf(request, "ctx_1", "task_1")
    await rememberAssignmentReceipt(repo, await claimed(repo, request), receipt)
    recordHistory(repo, { ...receipt, work_id: "다른 작업" })
    await reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [{ ...ABANDONED, workerState: "failed" }] }))
    const [row] = workAssignments(repo)
    assert.deepEqual([row.pending, row.first_dispatch, row.failed_dispatches], [undefined, undefined, ["ctx_1"]])
  })
})

test("시간을 넘긴 표시라도 시간 안에 확인하면 뒤로 보내는 표지를 지우고, 조회 없이 정할 수 있으면 미루지 않고 정리한다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
    const marked = () => workAssignments(repo)[0].pending?.lookup_timed_out_at
    leave(repo, { lookup_timed_out_at: START })
    // 이번 틱에 이미 시간을 넘겼으면 확인하지 않았으니 표지를 그대로 둔다
    await withOrca({ screen: BUSY }, () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [ABANDONED] }), { timedOut: true }))
    assert.equal(marked(), START)
    await withOrca({ screen: PUSHED, terminals: terminalsOf("claude") }, () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [ABANDONED] })))
    assert.deepEqual([!!workAssignments(repo)[0].pending, marked()], [true, undefined])
    leave(repo, { lookup_timed_out_at: START })
    await reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [{ ...ABANDONED, workerState: "failed" }] }), { timedOut: true })
    assert.equal(workAssignments(repo)[0].pending, undefined)
  })
})

for (const [name, status, state, recorded, released, reason] of [
  ["끝났으면 표시를 푼다", "failed", "failed", false, true, null],
  ["일하고 있으면 시작한 것으로 적는다", "dispatched", "working", false, false, /dispatch ctx_1 가 이미 시작한 작업이다/],
  ["실패했어도 이력에 시작이 있으면 시작한 것으로 적는다", "failed", "failed", true, false, /dispatch ctx_1 가 이미 시작한 작업이다/],
  ["끝났는지 모르면 막고 그 실행을 알린다", "dispatched", "starting", false, false, /dispatch ctx_1 가 끝났는지 확인하지 못해 막는다/],
] as const) {
  test(`Task 번호가 없는 영수증만 남은 시작은 그 dispatch 를 조회해 ${name}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      const { work_id } = await claimed(repo, request)
      const receipt = { ...receiptOf(request, "ctx_1", null), work_id }
      leave(repo, { receipt })
      if (recorded) recordHistory(repo, receipt)
      const check = await withOrca({ show: shownAs(status, state) }, () => releaseStalePending(repo, request, async () => ({ clear: true })))
      if (reason) assert.match(check.released ? "" : check.reason, reason)
      const [row] = workAssignments(repo)
      const started = !released && state !== "starting"
      assert.deepEqual([check.released, !!row.pending, row.first_dispatch], [released, !released && !started, started ? "ctx_1" : undefined])
      if (!row.pending) assert.deepEqual([row.tasks, launchHistory(repo).length], [["task_1"], started ? 1 : 0])
    })
  })
}

for (const [name, show, released] of [
  ["Orca 에 없으면 푼다", "dispatch_not_found", true],
  ["조회하지 못하면 막는다", undefined, false],
  ["Task 를 답하지 않으면 막는다", { dispatch: { id: "ctx_1", status: "failed" }, worker: { state: "failed" } }, false],
] as const) {
  test(`Task 번호가 없는 영수증의 dispatch 를 ${name}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await claimed(repo, request)
      leave(repo, { receipt: receiptOf(request, "ctx_1", null) })
      const check = await withOrca({ show }, () => releaseStalePending(repo, request, async () => ({ clear: true })))
      assert.deepEqual([check.released, !!workAssignments(repo)[0].pending], [released, !released])
      assert.doesNotMatch(JSON.stringify(check), /다른 띄우기/)
    })
  })
}

for (const slow of ["terminal", "worker-show"]) {
  test(`끊긴 실행을 확인하다 ${slow} 응답이 한 번 시간을 넘기면 같은 틱의 나머지 조회는 미루고, 조회 없이 정할 수 있는 것은 정리한다`, async (t) => {
    await inAssignments(t, async (repo) => {
      const ids = ["1", "2", "3"]
      for (const id of ids) {
        const request = asked(repo, { spec: join(repo, `spec${id}.md`), branch: `feat/${id}`, worktree: join(repo, `wt${id}`) })
        await rememberAssignmentReceipt(repo, await claimed(repo, request), { ...receiptOf(request, `ctx_${id}`, `task_${id}`), run: id === "3" ? "run_b" : "run_a" })
      }
      const row = (id: string) => ({ ...ABANDONED, dispatchId: `ctx_${id}`, taskId: `task_${id}`, agentTerminalHandle: `term_${id}` })
      const rest = currentRunner()
      const calls: string[] = []
      const round = { timedOut: false }
      const tick = async (rows: Record<string, unknown>[], lookups: typeof round) => {
        for (const run of ["run_a", "run_b"]) await reconcileWaitingAssignments(repo, run, () => ({ ok: true, rows }), lookups)
      }
      await withRun(
        (argv, opts) => {
          const kind = argv[1] === "terminal" ? "terminal" : argv[2]
          if (kind !== "terminal" && kind !== "worker-show") return rest(argv, opts)
          calls.push(kind)
          if (kind === slow) return { code: 124, stdout: "", stderr: "", timedOut: true }
          return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "terminal_handle_stale", message: "거절" } }), stderr: "", timedOut: false }
        },
        () => tick([row("1"), { ...row("2"), workerState: "failed" }, row("3")], round),
      )
      assert.deepEqual(calls, slow === "terminal" ? ["terminal"] : ["terminal", "worker-show"])
      assert.deepEqual(
        workAssignments(repo).map((entry) => !!entry.pending),
        [true, false, true],
      )
      // 다음 틱은 미룬 확인을 다시 한다
      await withOrca({ screen: screenOf("$ ") }, () => tick([row("1"), row("3")], { timedOut: false }))
      assert.ok(workAssignments(repo).every((entry) => !entry.pending))
    })
  })
}

for (const [name, remote, worker] of [
  ["원격에서 시작한 실행이", true, { ...LOST, agentTerminalHandle: null, resource: null }],
  ["원격에서 시작해 실패로 닫힌 실행이", true, { ...ABANDONED, agentTerminalHandle: null, resource: null }],
  ["다른 컴퓨터의 행으로 온 실행이", false, { ...LOST, server: "mac-b", agentTerminalHandle: null, resource: null }],
] as const) {
  test(`${name} 터미널 칸 없이 버려진 것으로 와도 여기서 확인하지 못하므로 표시를 풀지 않는다`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo, { remote })
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
      await withOrca({ show: DEAD }, () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [worker] })))
      assert.ok(workAssignments(repo)[0].pending)
    })
  })
}

test("끊긴 실행의 화면은 10초까지만 기다린다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
    const rest = currentRunner()
    const limits: unknown[] = []
    await withRun(
      (argv, opts) => {
        if (argv[1] !== "terminal") return rest(argv, opts)
        limits.push(opts?.timeoutMs)
        return { code: 124, stdout: "", stderr: "", timedOut: true }
      },
      () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [{ ...LOST, agentTerminalHandle: "term_1" }] })),
    )
    assert.deepEqual(limits, [10_000])
    assert.ok(workAssignments(repo)[0].pending)
  })
})

test("원격에서 시작한 실행이 끊긴 것으로 보여도 그 터미널은 이 컴퓨터에서 확인하지 못하므로 표시를 풀지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo, { remote: true })
    await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
    await withOrca({ screen: "terminal_not_found" }, () => reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [{ ...LOST, agentTerminalHandle: "term_1" }] })))
    assert.ok(workAssignments(repo)[0].pending)
  })
})

const shownAs = (status: string, state?: string, id = "ctx_1") => ({ dispatch: { id, taskId: "task_1", status }, worker: { state } })

for (const [name, observation, screen, released] of [
  ["화면이 작업 중이면 시작한 것으로 적고 막는다", undefined, BUSY, false],
  ["터미널 응답이 낡았고 끝난 것이 확인되면 푼다", { status: "exited" }, "terminal_handle_stale", true],
  ["터미널 응답이 낡았고 끝난 근거가 없으면 막는다", { status: "running" }, "terminal_handle_stale", false],
] as const) {
  test(`목록에서 사라진 실행을 조회했을 때 배정만 버려졌고 ${name}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
      leave(repo)
      const show = { ...shownAs("failed", "abandoned"), worker: { state: "abandoned", agentTerminalHandle: "term_1" }, observation }
      const check = await withOrca({ show, screen }, () => releaseStalePending(repo, request, () => assert.fail("그 실행만 조회한다")))
      assert.equal(check.released, released, JSON.stringify(check))
      assert.equal(workAssignments(repo)[0].first_dispatch, screen === BUSY ? "ctx_1" : undefined)
    })
  })
}

for (const [name, show, released, started] of [
  ["없다고 확인되면", "dispatch_not_found", true, false],
  ["실패로 끝났으면", shownAs("failed", "failed"), true, false],
  ["취소됐으면", shownAs("canceled"), true, false],
  ["끊긴 상태면", shownAs("dispatched", "abandoned"), true, false],
  ["끝까지 일했으면", shownAs("completed", "succeeded"), false, true],
  ["일하고 있으면", shownAs("dispatched", "working"), false, true],
  ["아직 시작하는 중이면", shownAs("dispatched", "starting"), false, false],
  ["다른 실행의 답이면", shownAs("failed", "failed", "ctx_2"), false, false],
  ["Orca 가 바빠 거절하면", "runtime_busy", false, false],
  ["조회에 실패하면", undefined, false, false],
] as const) {
  test(`worker 목록에서 사라진 실행을 기준 시간 뒤 따로 조회해 ${name} ${released ? "표시를 풀어 다시 띄울 수 있게 한다" : started ? "시작한 것으로 적고 다시 띄우지 않는다" : "표시를 풀지 않는다"}`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      const claim = await claimed(repo, request)
      await rememberAssignmentReceipt(repo, claim, receiptOf(request, "ctx_1", "task_1"))
      leave(repo)
      // 목록에 없다는 것만으로는 풀지 않는다
      await reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [] }))
      assert.equal(workAssignments(repo)[0].pending?.token, claim.token)
      const check = await withOrca({ show }, () => releaseStalePending(repo, request, () => assert.fail("dispatch 를 아는 시작은 그 실행만 조회한다")))
      assert.equal(check.released, released, JSON.stringify(check))
      const [row] = workAssignments(repo)
      assert.deepEqual([!!row.pending, row.first_dispatch, launchHistory(repo).length], [!released && !started, started ? "ctx_1" : undefined, started ? 1 : 0])
      assert.equal((await claimAssignment(repo, request)) === "pending", !released)
    })
  })
}

for (const [name, edit, remoteOrca] of [
  ["기준 시간이 지나지 않았으면", { at: new Date(Date.now() - STALE_START_MS + 60_000).toISOString() }, false],
  ["원격에서 시작했으면", { remote: true }, false],
  ["환경 변수가 원격 Orca 를 고르면", {}, true],
] as const) {
  test(`dispatch 를 받은 표시라도 ${name} 그 실행이 없다는 답으로 풀지 않는다`, async (t) => {
    await inAssignments(t, async (repo) => {
      const request = asked(repo)
      await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
      leave(repo, edit)
      const old = process.env.ORCA_ENVIRONMENT
      if (remoteOrca) process.env.ORCA_ENVIRONMENT = "remote"
      try {
        const check = await withOrca({ show: "dispatch_not_found" }, () => releaseStalePending(repo, request, async () => ({ clear: true })))
        assert.equal(check.released, false)
      } finally {
        if (old === undefined) delete process.env.ORCA_ENVIRONMENT
        else process.env.ORCA_ENVIRONMENT = old
      }
      assert.ok(workAssignments(repo)[0].pending)
    })
  })
}

test("시작 실패로 적은 실행이 돌고 있는 것을 찾으면 시작한 것으로 고쳐 적어 같은 지시서를 다시 띄우지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    const { work_id } = await claimed(repo, request)
    await settleAssignment(repo, { work_id, token: workAssignments(repo)[0].pending!.token }, { task: "task_1", dispatch: "ctx_1", startedAt: null })
    assert.deepEqual(workAssignments(repo)[0].failed_dispatches, ["ctx_1"])
    const found = { spec: request.spec, branch: request.branch, worktree: request.worktree, task: "task_1", dispatch: "ctx_1", at: START }
    assert.equal(await recoverAssignment(repo, found), work_id)
    const [row] = workAssignments(repo)
    assert.deepEqual([row.failed_dispatches, row.first_dispatch, row.first_started_at], [undefined, "ctx_1", START])
    assert.equal(await claimAssignment(repo, request), "pending")
  })
})

test("실패로 적은 실행을 찾았을 때 이미 다시 띄우는 중이면 새 표시를 남기고 다른 실패 기록도 지우지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    for (const dispatch of ["ctx_1", "ctx_2"]) await settleAssignment(repo, await claimed(repo, request), { task: "task_1", dispatch, startedAt: null })
    const next = await claimed(repo, request)
    // 지시서나 브랜치를 읽지 못한 실행도 dispatch 로 작업을 찾는다
    const found = { spec: null, branch: null, worktree: request.worktree, task: null, dispatch: "ctx_1", at: new Date().toISOString() }
    assert.equal(await recoverAssignment(repo, found), next.work_id)
    const [row] = workAssignments(repo)
    assert.deepEqual([row.pending?.token, row.failed_dispatches, row.first_dispatch], [next.token, ["ctx_2"], "ctx_1"])
    // 다시 띄운 실행이 시작하지 못해도 돌고 있는 실행이 계속 막는다
    await settleAssignment(repo, next, { task: null, dispatch: null, startedAt: null })
    assert.equal(await claimAssignment(repo, request), "pending")
  })
})

test("기다리던 실행이 worker 목록에서 사라져도 이력에 시작이 남아 있으면 표시를 정리하고 이력을 두 번 적지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    const claim = await claimed(repo, request)
    const receipt = receiptOf(request, "ctx_1", "task_1")
    await rememberAssignmentReceipt(repo, claim, receipt)
    await assert.rejects(
      reconcileWaitingAssignments(repo, "run_a", () => ({ ok: false, error: "Orca 조회 실패" })),
      /Orca 조회 실패/,
    )
    recordHistory(repo, { ...receipt, work_id: claim.work_id })
    await reconcileWaitingAssignments(repo, "run_a", () => ({ ok: true, rows: [] }))
    const [row] = workAssignments(repo)
    assert.deepEqual([row.pending, row.first_dispatch], [undefined, "ctx_1"])
    assert.equal(launchHistory(repo).length, 1)
  })
})

test("worker 목록을 읽는 사이 다른 띄우기가 새 표시를 적었으면 앞 실행의 결과로 그 표시를 지우지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    await rememberAssignmentReceipt(repo, await claimed(repo, request), receiptOf(request, "ctx_1", "task_1"))
    await reconcileWaitingAssignments(repo, "run_a", () => {
      leave(repo, { token: "새 표시", receipt: undefined })
      return { ok: true, rows: [{ dispatchId: "ctx_1", taskId: "task_1", dispatchStatus: "failed" }] }
    })
    assert.equal(workAssignments(repo)[0].pending?.token, "새 표시")
  })
})

test("찾은 실행이 기다리던 시작과 맞지 않으면 그 작업을 시작한 것으로 적지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo, { at: START })
    // 표시를 적기 전에 그 워크트리에 있던 실행. 하나는 정리용 기록에만, 하나는 영구 이력에만 있다
    recordLaunch(repo, { ...receiptOf(request, "ctx_launch", "task_x"), branch: "feat/z" })
    recordHistory(repo, { ...receiptOf(request, "ctx_history", "task_y"), branch: "feat/z" })
    const claim = await claimed(repo, request)
    const found = { spec: request.spec, branch: request.branch, worktree: request.worktree, task: "task_1", dispatch: "ctx_1", at: "2026-12-16T00:01:00.000Z" }
    for (const [name, wrong] of [
      ["다른 브랜치", { branch: "feat/b" }],
      ["다른 지시서", { spec: join(repo, "other.md") }],
      ["다른 워크트리", { worktree: join(repo, "wt2") }],
      ["표시보다 앞선 실행", { at: "2026-12-15T23:59:00.000Z" }],
      ["정리용 기록에 있던 실행", { dispatch: "ctx_launch" }],
      ["이력에 있던 실행", { dispatch: "ctx_history" }],
    ] as const) {
      assert.equal(await recoverAssignment(repo, { ...found, ...wrong }), undefined, name)
      assert.equal(workAssignments(repo)[0].pending?.token, claim.token, name)
    }
    await rememberAssignmentReceipt(repo, claim, receiptOf(request, "ctx_1", "task_1"))
    assert.equal(await recoverAssignment(repo, { ...found, dispatch: "ctx_2" }), undefined, "영수증과 다른 실행")
    assert.equal(await recoverAssignment(repo, found), claim.work_id)
    assert.equal(workAssignments(repo)[0].first_dispatch, "ctx_1")
    assert.equal(await recoverAssignment(repo, found), claim.work_id, "이미 정리한 실행도 작업을 찾는다")
  })
})

test("한 워크트리에 확인하지 못한 시작이 둘이면 찾은 실행을 아무 작업에나 붙이지 않는다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo, { at: START })
    for (const boardItem of ["item-1", "item-2"]) {
      await claimed(repo, { ...request, boardItem })
      leave(repo)
    }
    const found = { spec: request.spec, branch: request.branch, worktree: request.worktree, task: "task_1", dispatch: "ctx_1", at: "2026-12-16T00:01:00.000Z" }
    assert.equal(await recoverAssignment(repo, found), undefined)
    assert.deepEqual(
      workAssignments(repo).map((row) => [!!row.pending, row.dispatches]),
      [
        [true, []],
        [true, []],
      ],
    )
  })
})

test("앞 dispatch 나 Task 하나만 줘도 같은 작업을 찾아, 결과를 기다리는 동안은 막고 시작한 뒤에는 이어 띄운다", async (t) => {
  await inAssignments(t, async (repo) => {
    const request = asked(repo)
    const first = await claimed(repo, request)
    await rememberAssignmentReceipt(repo, first, receiptOf(request, "ctx_1", "task_1"))
    const links = [{ previous: "ctx_1" }, { task: "task_1" }]
    for (const link of links) assert.equal(await claimAssignment(repo, { ...request, ...link }), "pending", JSON.stringify(link))
    await settleAssignment(repo, first, { task: "task_1", dispatch: "ctx_1", startedAt: START })
    // 살아 있는 worker 에게 이어 맡긴 dispatch 는 띄우기 이력으로만 이어진다
    recordHistory(repo, { ...receiptOf(request, "ctx_follow", "task_follow"), work_id: first.work_id })
    for (const [index, link] of [...links, { previous: "ctx_follow" }].entries()) {
      const next = await claimed(repo, { ...request, ...link })
      assert.equal(next.work_id, first.work_id, JSON.stringify(link))
      await settleAssignment(repo, next, { task: null, dispatch: `ctx_next_${index}`, startedAt: "2026-12-17T00:00:00.000Z" })
    }
    const rows = workAssignments(repo)
    assert.equal(rows.length, 1)
    assert.deepEqual([rows[0].first_dispatch, rows[0].first_started_at], ["ctx_1", START])
  })
})

test("지시서 키 비교는 정규화한 상대 경로에서 실경로를 붙인 비교와 같다", () => {
  const repo = mkdtempSync(join(tmpdir(), "spec-key-"))
  try {
    const dir = join(repo, ".orch", "specs")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "a.md")
    writeFileSync(file, "본문")
    const root = realPath(repo)
    const stored = relative(root, realPath(file))
    const joined = (spec: string) => resolve(root, spec) === realPath(file)
    assert.equal(sameSpecKey(repo, stored, file), true)
    assert.equal(sameSpecKey(repo, stored, file), joined(stored))
    assert.equal(sameSpecKey(repo, `./${stored}`, file), joined(`./${stored}`))
    const link = join(repo, "link.md")
    symlinkSync(file, link)
    assert.equal(sameSpecKey(repo, stored, link), resolve(root, stored) === realPath(link))
    const other = join(repo, "other.md")
    writeFileSync(other, "다른 지시서")
    assert.equal(sameSpecKey(repo, stored, other), false)
    const top = join(repo, "spec.md")
    writeFileSync(top, "루트")
    const topStored = relative(root, realPath(top))
    assert.equal(sameSpecKey(repo, topStored, top), resolve(root, topStored) === realPath(top))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
