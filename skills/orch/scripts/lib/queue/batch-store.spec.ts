// 묶음 기록의 읽기, 쓰기, 잠금을 임시 저장소에서 본다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import type { Batch, BatchMember, BatchPull } from "../../core/batches.schema.ts"
import { withRun } from "../proc.ts"
import { batchFile, createBatch, readBatch, readBatches, withBatchLock } from "./batch-store.ts"

const AT = "2026-12-01T00:00:00.000Z"
const sha = (letter: string) => letter.repeat(40)

const refuse = (argv: string[]): never => {
  throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
}

const batchTest = (name: string, body: (repo: string) => void) =>
  test(name, (t: TestContext) => {
    const repo = tempDir("batch-store-", t)
    mkdirSync(join(repo, ".git"))
    const saved = process.env.ORCH_DIR
    delete process.env.ORCH_DIR
    t.after(() => {
      if (saved !== undefined) process.env.ORCH_DIR = saved
    })
    withRun(repoGit(refuse), () => body(repo))
  })

const member = (pr: number, over: Partial<BatchMember> = {}): BatchMember => ({
  pr,
  branch: `feat/${pr}`,
  head: sha("a"),
  draft: true,
  finishArgs: [],
  finishSince: null,
  removed: null,
  failedAlone: null,
  beforeMerge: null,
  merged: null,
  openNotifiedAt: null,
  closedAt: null,
  afterMerge: null,
  branchCleanedAt: null,
  ...over,
})

const pull = (over: Partial<BatchPull> = {}): BatchPull => ({
  branch: "orch/batch/b1-1",
  pr: 90,
  prs: [1, 2],
  head: sha("b"),
  tree: sha("c"),
  baseCommit: sha("d"),
  createdAt: AT,
  rerun: null,
  merged: null,
  cleanup: { ciCancelledAt: null, closedAt: null, branchDeletedAt: null },
  ...over,
})

const batch = (over: Partial<Batch> = {}): Batch => ({
  version: 1,
  id: "b1",
  repository: "github.com/owner/repo",
  base: "main",
  createdAt: AT,
  run: null,
  owner: null,
  resumeNotifiedAt: null,
  phase: "waiting",
  phaseSince: AT,
  members: [member(1), member(2)],
  pending: [[1, 2]],
  current: null,
  past: [],
  evidence: [],
  stopped: null,
  ...over,
})

// 모든 칸에 값이 있는 기록
const everything = batch({
  run: "run_1",
  owner: { pid: 42, identity: "Mon Dec  1 00:00:00 2026 node merge_queue.ts" },
  resumeNotifiedAt: AT,
  phase: "merged",
  members: [
    member(1, {
      draft: false,
      finishArgs: ["--run", "run_1"],
      finishSince: AT,
      beforeMerge: { head: sha("a"), batchHead: sha("b"), at: AT },
      merged: { commit: sha("e"), at: AT },
      openNotifiedAt: AT,
      afterMerge: { startedAt: AT, endedAt: AT },
      branchCleanedAt: AT,
    }),
    member(2, { removed: { reason: "Lint 가 실패했다", at: AT, notifiedAt: null, cause: "ci", after: [1] }, failedAlone: { checks: ["Lint"], baseCommit: sha("d"), at: AT } }),
    member(3, { closedAt: AT, merged: { commit: null, at: AT } }),
    member(4),
  ],
  pending: [[4]],
  current: pull({ prs: [1, 3], merged: { commit: sha("f"), at: AT }, rerun: { runs: [7], at: AT } }),
  past: [pull({ branch: "orch/batch/b1-0", pr: null, cleanup: { ciCancelledAt: AT, closedAt: AT, branchDeletedAt: AT } })],
  evidence: [{ kind: "base-check", baseCommit: sha("d"), checks: ["Lint"], pr: null, at: AT }],
  stopped: { reason: "기본 브랜치가 깨졌다", at: AT, notifiedAt: AT },
})

batchTest("쓴 기록을 그대로 읽고, 없는 기록은 null 이다", (repo) => {
  assert.deepEqual(readBatch(repo, "b1"), { ok: true, batch: null })
  createBatch(repo, everything)
  assert.deepEqual(readBatch(repo, "b1"), { ok: true, batch: everything })
  assert.throws(() => createBatch(repo, batch()), /이미 있는 묶음이다: b1/)
  assert.deepEqual(readBatch(repo, "b1"), { ok: true, batch: everything })
})

batchTest("잠근 채 다시 읽은 기록을 바꾸고 지우며, 끝나면 잠금이 남지 않는다", (repo) => {
  createBatch(repo, batch())
  withBatchLock(repo, "b1", (record) => {
    assert.deepEqual(record.batch, batch())
    // 쥐고 있는 동안 다른 쪽은 잡지 못한다
    assert.throws(() => withBatchLock(repo, "b1", () => assert.fail("잠금 안에서 다시 잡았다"), 0))
    const next = batch({ phase: "checking", pending: [], current: pull() })
    record.save(next)
    assert.deepEqual(record.batch, next)
  })
  const read = readBatch(repo, "b1")
  assert.equal(read.ok && read.batch?.phase, "checking")
  withBatchLock(repo, "b1", (record) => record.remove())
  assert.deepEqual(readBatch(repo, "b1"), { ok: true, batch: null })
  assert.deepEqual(readdirSync(dirname(String(batchFile(repo, "b1")))), [])
})

batchTest("work 가 던져도 잠금을 놓는다", (repo) => {
  assert.throws(() => withBatchLock(repo, "b1", () => assert.fail("멈춤")), /멈춤/)
  withBatchLock(repo, "b1", (record) => assert.equal(record.batch, null), 0)
})

batchTest("형식에 맞지 않는 값은 쓰지 않고 앞 기록을 지킨다", (repo) => {
  createBatch(repo, batch())
  for (const wrong of [batch({ id: "b2" }), batch({ phase: "checking" }), batch({ pending: [[9]] })]) {
    assert.throws(() => withBatchLock(repo, "b1", (record) => record.save(wrong)), /묶음 기록을 쓰지 않았다/)
  }
  assert.deepEqual(readBatch(repo, "b1"), { ok: true, batch: batch() })
})

batchTest("깨진 기록은 없는 것으로 보지 않고 오류로 내며 고치지 않는다", (repo) => {
  createBatch(repo, batch())
  const file = String(batchFile(repo, "b1"))
  writeFileSync(file, "{")
  const read = readBatch(repo, "b1")
  assert.ok(!read.ok && read.error.startsWith("묶음 기록이 깨졌다(JSON 이 아니다)"), JSON.stringify(read))
  assert.throws(() => withBatchLock(repo, "b1", () => assert.fail("깨진 기록으로 불렀다")), /묶음 기록이 깨졌다/)
  assert.equal(readFileSync(file, "utf8"), "{")
})

batchTest("목록은 맡긴 순서로 주고 읽지 못한 파일은 따로 알린다", (repo) => {
  assert.deepEqual(readBatches(repo), { batches: [], errors: [] })
  createBatch(repo, batch({ id: "b2", createdAt: "2026-12-02T00:00:00.000Z" }))
  createBatch(repo, batch({ id: "b3" }))
  writeFileSync(String(batchFile(repo, "b4")), "[]")
  const { batches, errors } = readBatches(repo)
  assert.deepEqual(
    batches.map((one) => one.id),
    ["b3", "b2"],
  )
  assert.equal(errors.length, 1)
  assert.match(errors[0], /b4/)
})

batchTest("파일 이름으로 쓸 수 없는 id 는 받지 않는다", (repo) => {
  for (const id of ["", "../x", "a/b", "a.b", "-a"]) assert.throws(() => batchFile(repo, id), /묶음 id 가 아니다/)
})
