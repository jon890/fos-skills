// 묶음 기록의 형식 검사. 칸마다 빠지거나 틀린 값을 거절하는지 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { parseBatch } from "./batches.schema.ts"

const AT = "2026-12-01T00:00:00.000Z"
const COMMIT = "a".repeat(40)
type Json = Record<string, unknown>

const pull = (): Json => ({
  branch: "orch/batch/b1-1",
  pr: 9,
  prs: [1, 2],
  head: COMMIT,
  tree: COMMIT,
  baseCommit: COMMIT,
  createdAt: AT,
  rerun: { runs: [1], at: AT },
  merged: { commit: COMMIT, at: AT },
  cleanup: { ciCancelledAt: AT, closedAt: AT, branchDeletedAt: AT },
})

const member = (pr: number): Json => ({
  pr,
  branch: "feat",
  head: COMMIT,
  draft: true,
  finishArgs: ["--run", "r"],
  finishSince: AT,
  removed: { reason: "이유", at: AT, notifiedAt: AT, cause: "ci", after: [2] },
  failedAlone: { checks: ["Lint"], baseCommit: COMMIT, at: AT },
  beforeMerge: { head: COMMIT, batchHead: COMMIT, at: AT },
  merged: { commit: COMMIT, at: AT },
  openNotifiedAt: AT,
  closedAt: AT,
  afterMerge: { startedAt: AT, endedAt: AT },
  branchCleanedAt: AT,
})

const record = (): Json => ({
  version: 1,
  id: "b1",
  repository: "github.com/owner/repo",
  base: "main",
  createdAt: AT,
  run: "r",
  owner: { pid: 1, identity: "x" },
  resumeNotifiedAt: AT,
  phase: "checking",
  phaseSince: AT,
  members: [member(1), member(2), member(3)],
  pending: [[3]],
  current: pull(),
  past: [pull()],
  evidence: [{ kind: "batch", baseCommit: COMMIT, checks: ["Lint"], pr: 9, at: AT }],
  stopped: { reason: "이유", at: AT, notifiedAt: AT },
})

const parse = (value: unknown, id = "b1") => parseBatch(JSON.stringify(value), id)

// 객체와 목록 안까지 모든 칸의 경로
function paths(value: unknown, at: (string | number)[] = []): (string | number)[][] {
  if (typeof value !== "object" || value === null) return []
  const keys = Array.isArray(value) ? (value.length > 0 ? [0] : []) : Object.keys(value)
  return keys.flatMap((key) => [[...at, key], ...paths((value as Json)[key], [...at, key])])
}

test("맞는 기록은 그대로 읽는다", () => assert.deepEqual(parse(record()), { ok: true, batch: record() }))

test("어느 칸이든 빠지거나 다른 꼴이면 그 칸을 알리고 읽지 않는다", () => {
  for (const path of paths(record())) {
    for (const wrong of [undefined, { wrong: true }, "", -1]) {
      const value = record()
      const last = path.at(-1)!
      const parent = path.slice(0, -1).reduce<Json>((found, key) => found[key] as Json, value)
      // JSON 에서 목록의 undefined 는 null 로 바뀐다. 빠진 칸은 객체에서만 본다
      if (wrong === undefined && typeof last === "number") continue
      // 마무리 인자는 빈 문자열도 값이다
      if (wrong === "" && path.includes("finishArgs") && typeof last === "number") continue
      parent[last] = wrong
      const read = parse(value)
      assert.ok(!read.ok, `${path.join(".")} = ${JSON.stringify(wrong)}`)
      assert.ok(read.error.includes(String(path[0])), `${path.join(".")}: ${read.error}`)
    }
  }
})

test("칸끼리 맞지 않는 기록은 읽지 않는다", () => {
  const error = (over: Json, id?: string) => {
    const read = parse({ ...record(), ...over }, id)
    return read.ok ? null : read.error
  }
  assert.match(error({}, "b2") ?? "", /다른 묶음의 기록이다/)
  assert.match(error({ version: 2 }) ?? "", /version/)
  assert.match(error({ current: null }) ?? "", /단계\(checking\)와 current 가 맞지 않는다/)
  assert.match(error({ phase: "waiting" }) ?? "", /단계\(waiting\)와 current 가 맞지 않는다/)
  assert.match(error({ members: [member(1), member(1), member(2), member(3)] }) ?? "", /members 에 같은 PR 이 둘이다/)
  assert.match(error({ pending: [[4]] }) ?? "", /members 에 없는 PR 이다: 4/)
  assert.match(error({ pending: [[3], [1]] }) ?? "", /검사할 순서에 같은 PR 이 둘이다/)
  assert.match(parseBatch("[]", "b1").ok ? "" : (parseBatch("[]", "b1") as { error: string }).error, /기록 칸이 틀렸다/)
})
