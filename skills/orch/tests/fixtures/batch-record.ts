// 묶음 기록(core/batches.schema.ts)을 쓰는 테스트가 함께 쓰는 값. 필요한 칸만 바꿔 쓴다.
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { renderBatch, type Batch, type BatchMember, type BatchPull } from "../../scripts/core/batches.schema.ts"

const AT = "2026-12-01T00:00:00.000Z"

export const batchMember = (pr: number, head: string, over: Partial<BatchMember> = {}): BatchMember => ({
  pr,
  branch: `feat/${pr}`,
  head,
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

export const batchPull = (prs: number[], over: Partial<BatchPull> = {}): BatchPull => ({
  branch: "orch/batch/b1-1",
  pr: 90,
  prs,
  head: "e".repeat(40),
  tree: "e".repeat(40),
  baseCommit: "f".repeat(40),
  createdAt: AT,
  rerun: null,
  merged: null,
  cleanup: { ciCancelledAt: null, closedAt: null, branchDeletedAt: null },
  ...over,
})

// 기다리는 묶음. 구성 PR 이 모두 남은 검사 순서에 있다
export const batchRecord = (members: BatchMember[], over: Partial<Batch> = {}): Batch => ({
  version: 1,
  id: "b1",
  repository: "github.com/o/r",
  base: "main",
  createdAt: AT,
  run: null,
  owner: null,
  resumeNotifiedAt: null,
  phase: "waiting",
  phaseSince: AT,
  members,
  pending: [members.map((one) => one.pr)],
  current: null,
  past: [],
  evidence: [],
  stopped: null,
  ...over,
})

// 기록 파일을 바로 쓴다. 글이면 그대로 적어 깨진 기록을 만든다. 경로를 준다
export function putBatch(orch: string, value: Batch | string): string {
  const dir = join(orch, "state", "batches")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${typeof value === "string" ? "broken" : value.id}.json`)
  writeFileSync(file, typeof value === "string" ? value : renderBatch(value))
  return file
}
